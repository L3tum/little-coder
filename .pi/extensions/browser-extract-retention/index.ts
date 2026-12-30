import type {
  ContextEvent,
  ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { getSessionStore } from "../_shared/evidence-store.ts";

// Post-turn pruning of BrowserExtract tool-result messages.
//
// Why this exists: BrowserExtract returns 2 KB chunks of raw page text,
// and each chunk sits in the agent's message history. On a GAIA trial
// reading several pages, the model accumulates 20-40 KB of raw text in
// context while separately saving the relevant bits via EvidenceAdd.
// The raw text is redundant post-distillation and contaminates context
// for subsequent reasoning.
//
// Policy: the 2 MOST-RECENT BrowserExtract tool-results stay raw (the
// model may still be deciding what to evidence-add from them). Older
// ones get replaced with a compact placeholder that cites:
//   - the URL they came from (found by walking back for the most recent
//     BrowserNavigate toolCall)
//   - the total original size
//   - the Evidence entry IDs whose `source` field matches the URL
//
// Evidence entries themselves are stored out-of-band in the shared leaf
// store (_shared/evidence-store.ts, globalThis-backed so every extension's
// jiti module instance sees ONE store) and are untouched by this pruning —
// the model can EvidenceGet any of them on demand.

const DEFAULT_RETAIN_RAW = 2; // keep this many newest BrowserExtract results raw

// Minimal structural view of the transcript messages this extension reads
// and rewrites. The context event carries pi's full AgentMessage union
// (including pi-coding-agent's custom message types); these helpers only
// touch the fields below. Kept local because pi-agent-core is not a direct
// dependency (same convention as subagent/runner.ts).
type ContentBlock = {
  type?: string;
  text?: string;
  name?: string;
  arguments?: { url?: unknown };
  input?: { url?: unknown };
};

/** Any transcript message. `content` is a plain string for user messages. */
interface TranscriptMessage {
  role?: string;
  toolName?: string;
  content?: string | ContentBlock[];
}

function isToolResult(m: TranscriptMessage): boolean {
  return m?.role === "toolResult";
}

function isBrowserExtractResult(m: TranscriptMessage): boolean {
  if (!isToolResult(m)) return false;
  return m.toolName === "BrowserExtract";
}

function contentText(m: TranscriptMessage): string {
  const content = m?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    // Most tool results contain exactly one text block. Return that string
    // directly instead of allocating filter/map/join arrays for every scan.
    let single = "";
    let haveSingle = false;
    let parts: string[] | undefined;
    for (const block of content) {
      if (block?.type !== "text") continue;
      const text = block.text ?? "";
      if (!haveSingle) {
        single = text;
        haveSingle = true;
      } else if (!parts) {
        parts = [single, text];
      } else {
        parts.push(text);
      }
    }
    return parts ? parts.join("\n") : haveSingle ? single : "";
  }
  return "";
}

/** Return the first usable BrowserNavigate URL in an assistant message. */
function browserNavigateUrl(m: TranscriptMessage): string | undefined {
  if (m?.role !== "assistant" || !Array.isArray(m.content)) return undefined;
  for (const block of m.content) {
    if (block?.type !== "toolCall" || block.name !== "BrowserNavigate") {
      continue;
    }
    const url = block.arguments?.url ?? block.input?.url;
    if (typeof url === "string") return url;
  }
  return undefined;
}

type ExtractRecord = {
  index: number;
  text: string;
  url: string | undefined;
  alreadyPruned: boolean;
};

function urlMatchesEvidenceSource(url: string, source: string): boolean {
  if (!url || !source) return false;
  // Be generous: either contains the other (handles minor URL variants
  // like trailing slash, query params, or the model using a short source
  // tag like "wikipedia" instead of the full URL).
  return source.includes(url) || url.includes(source);
}

interface EvidenceEntry {
  id: string;
  source: string;
  note: string;
  snippet: string;
}

export function buildPlaceholder(
  url: string | undefined,
  originalChars: number,
  evidenceFromThisUrl: EvidenceEntry[],
): string {
  const urlLine = url
    ? `URL: ${url}`
    : "URL: (unknown — see conversation above)";
  const evList =
    evidenceFromThisUrl.length > 0
      ? `Evidence saved from this extraction: ${evidenceFromThisUrl
          .map((e) => `${e.id} (${e.note})`)
          .join("; ")}. Use EvidenceGet <id> to recall any snippet.`
      : "No EvidenceAdd calls yet cited this URL — raw text was dropped from context.";
  return [
    `[BrowserExtract tool-result pruned — ${originalChars} chars originally extracted]`,
    urlLine,
    evList,
  ].join("\n");
}

export function pruneMessages(
  messages: TranscriptMessage[],
  retainRaw: number,
  evidenceStore: EvidenceEntry[],
): { messages: TranscriptMessage[]; prunedCount: number } {
  // Collect extract metadata and the nearest preceding navigation in one
  // forward pass. The old implementation walked the suffix for every rank
  // and walked the prefix again for every URL, making a long transcript
  // quadratic. These records also let us read each result's text once.
  const extracts: ExtractRecord[] = [];
  let latestUrl: string | undefined;
  let rawExtractCount = 0;
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    const navigationUrl = browserNavigateUrl(m);
    if (navigationUrl !== undefined) latestUrl = navigationUrl;
    if (!isBrowserExtractResult(m)) continue;
    const text = contentText(m);
    const alreadyPruned = text.startsWith("[BrowserExtract tool-result pruned");
    extracts.push({ index: i, text, url: latestUrl, alreadyPruned });
    if (!alreadyPruned) rawExtractCount++;
  }

  // Evidence and placeholder construction are commonly repeated for chunks
  // from the same page. Memoize both without changing buildPlaceholder's
  // public API.
  const evidenceByUrl = new Map<string, EvidenceEntry[]>();
  const placeholdersByUrl = new Map<string | undefined, Map<number, string>>();
  let result: TranscriptMessage[] | undefined;
  let prunedCount = 0;
  // In forward order, the oldest unpruned extract has rank N-1 and the
  // newest has rank 0. Already-pruned results do not participate in rank.
  let rank = rawExtractCount - 1;

  for (const extract of extracts) {
    if (extract.alreadyPruned) continue;
    const thisRank = rank;
    rank--;
    if (thisRank < retainRaw) continue;

    const url = extract.url;
    let matchingEvidence: EvidenceEntry[] = [];
    if (url) {
      const cached = evidenceByUrl.get(url);
      if (cached) {
        matchingEvidence = cached;
      } else {
        matchingEvidence = evidenceStore.filter((e) =>
          urlMatchesEvidenceSource(url, e.source),
        );
        evidenceByUrl.set(url, matchingEvidence);
      }
    }
    const origChars = extract.text.length;
    let placeholdersForUrl = placeholdersByUrl.get(url);
    if (!placeholdersForUrl) {
      placeholdersForUrl = new Map();
      placeholdersByUrl.set(url, placeholdersForUrl);
    }
    let placeholder = placeholdersForUrl.get(origChars);
    if (placeholder === undefined) {
      placeholder = buildPlaceholder(url, origChars, matchingEvidence);
      placeholdersForUrl.set(origChars, placeholder);
    }

    // Copy-on-write: no-op calls return the original array, and a call that
    // does prune pays for exactly one array copy rather than one per result.
    if (!result) result = messages.slice();
    result[extract.index] = {
      ...messages[extract.index],
      content: [{ type: "text" as const, text: placeholder }],
    };
    prunedCount++;
  }

  return { messages: result ?? messages, prunedCount };
}

export default function (pi: ExtensionAPI) {
  pi.on("context", async (event) => {
    const retainRaw = DEFAULT_RETAIN_RAW;
    const evidenceStore = getSessionStore() as EvidenceEntry[];
    const { messages, prunedCount } = pruneMessages(
      event.messages || [],
      retainRaw,
      evidenceStore,
    );
    if (prunedCount > 0) {
      // Pruning only rewrites a toolResult's content to a single text block
      // (all other fields are spread through), so the array is still pi's
      // AgentMessage[] at runtime; assert that back for the event result.
      return { messages: messages as ContextEvent["messages"] };
    }
  });
}
