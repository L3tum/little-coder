/**
 * mm-placeholder-guard — prompt sanitizer for self-hosted VLM servers.
 *
 * Why this exists
 * ---------------
 * Self-hosted vision-language servers count occurrences of the model's
 * multimodal placeholder token in the rendered prompt and match them
 * against the media items sent with the request (SGLang:
 * BaseMultimodalProcessor.load_mm_data → cnt[IMAGE] vs n_image).
 *
 * When the conversation text contains that token string VERBATIM — e.g. an
 * agent coding a project that uses `<image>` as a placeholder, so the
 * token appears in chat text, tool args, and tool outputs — the server
 * counts more placeholder tokens than media items and the request fails.
 * On SGLang this is:
 *
 *     RuntimeError: An exception occurred while loading multimodal data:
 *
 * (StopIteration in legacy_load_mm_data) — and it keeps failing on every
 * later request of the session, because the offending literal stays in the
 * conversation history next to the image.
 *
 * This module rewrites a small, conservative set of well-known VLM
 * placeholder strings to visually similar, tokenizer-distinct bracket
 * glyphs (⟨ U+27E8 / ⟩ U+27E9), so the server's placeholder count matches
 * the media items actually sent. The rewrite is applied to a PER-REQUEST
 * VIEW of the messages (pi `context` event) plus the system prompt — the
 * stored session transcript is never modified, so the UI and session files
 * keep showing the original text.
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";

export interface TextSanitizeResult {
  text: string;
  count: number;
}

/**
 * Exact, case-sensitive placeholder strings → replacements.
 *
 * The set is deliberately small and conservative: only tokens that are
 * (a) documented multimodal placeholders of common open VLMs and
 * (b) rare in ordinary prose. Adding more requires the same justification.
 *
 *   <image>            LLaVA family, IDEFICS3, Qwen2(-2.5)-VL templates,
 *                      SmolVLM, MiniCPM-V, Molmo, InternVL
 *   <video> / <audio>  video/audio-capable VLM templates (MiniCPM-V,
 *                      Qwen2-Audio, …)
 *   <|image|>          Llama 4
 *   <|image_patch|>    Phi-3.5-Vision
 */
export const PLACEHOLDER_REPLACEMENTS: ReadonlyMap<string, string> = new Map<
  string,
  string
>([
  ["<image>", "⟨image⟩"],
  ["<video>", "⟨video⟩"],
  ["<audio>", "⟨audio⟩"],
  ["<|image|>", "⟨|image|⟩"],
  ["<|image_patch|>", "⟨|image_patch|⟩"],
]);

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const TOKEN_REGEX = new RegExp(
  [...PLACEHOLDER_REPLACEMENTS.keys()]
    .map(escapeRegExp)
    .sort((a, b) => b.length - a.length) // longest first (defensive)
    .join("|"),
  "g",
);

/**
 * Replace known VLM placeholder strings in one text.
 * Exact, case-sensitive matches only; anything else passes through.
 * Idempotent: the replacement strings contain no matchable token.
 */
export function sanitizeText(text: string): TextSanitizeResult {
  // No token can exist without a '<' — the vast majority of texts skip
  // the regex entirely.
  if (text.indexOf("<") === -1) return { text, count: 0 };
  let count = 0;
  const out = text.replace(TOKEN_REGEX, (m) => {
    count += 1;
    return PLACEHOLDER_REPLACEMENTS.get(m) ?? m;
  });
  return { text: out, count };
}

/**
 * Deep-walk a tool-call arguments object (JSON-shaped: objects, arrays,
 * primitives) and sanitize string leaves. Returns the input unchanged
 * (same reference) when nothing inside it matched.
 */
export function sanitizeDeep(
  value: unknown,
  stats: { count: number },
): unknown {
  if (typeof value === "string") {
    const r = sanitizeText(value);
    if (r.count === 0) return value;
    stats.count += r.count;
    return r.text;
  }
  if (Array.isArray(value)) {
    let changed = false;
    const out = value.map((v) => {
      const nv = sanitizeDeep(v, stats);
      if (nv !== v) changed = true;
      return nv;
    });
    return changed ? out : value;
  }
  if (value !== null && typeof value === "object") {
    let changed = false;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const nv = sanitizeDeep(v, stats);
      out[k] = nv;
      if (nv !== v) changed = true;
    }
    return changed ? out : value;
  }
  return value;
}

interface BlockLike {
  type?: string;
  text?: string;
  thinking?: string;
  arguments?: unknown;
}
// Structural view of a pi AgentMessage — deliberately minimal so the
// sanitizer also tolerates custom message types and partial test fixtures.
type AnyMsg = { content?: unknown };

function contentBlocks(msg: AnyMsg): BlockLike[] | null {
  const c = msg.content;
  return Array.isArray(c) ? (c as BlockLike[]) : null;
}

/** True when any message carries a real image content block. */
export function hasImageContent(messages: readonly AgentMessage[]): boolean {
  for (const msg of messages) {
    const blocks = contentBlocks(msg as AnyMsg);
    if (!blocks) continue;
    for (const block of blocks) {
      if (block && typeof block === "object" && block.type === "image")
        return true;
    }
  }
  return false;
}

export interface MessageSanitizeResult {
  /** New array; messages that needed no change keep their reference. */
  messages: AgentMessage[];
  count: number;
}

/**
 * Sanitize every text-bearing surface of a message list:
 *   - user messages with string content
 *   - text / thinking content blocks (user, assistant, toolResult)
 *   - toolCall arguments (deep string walk)
 * Image blocks themselves are never touched.
 *
 * No-op (count 0, input references preserved) when the message list carries
 * no image block: without media the server never runs its multimodal
 * loader, so a literal placeholder string is inert and must not be
 * rewritten (text-only requests keep byte-identical prompts).
 *
 * The input is not mutated; a new array is always returned.
 */
export function sanitizeMessages(
  messages: AgentMessage[],
): MessageSanitizeResult {
  if (!hasImageContent(messages)) return { messages, count: 0 };
  let count = 0;
  const stats = { count: 0 };
  const out = (messages as unknown as AnyMsg[]).map((msg) => {
    if (!msg || typeof msg !== "object") return msg;

    // String content (e.g. plain user messages).
    if (typeof msg.content === "string") {
      const r = sanitizeText(msg.content as string);
      if (r.count === 0) return msg;
      count += r.count;
      return { ...msg, content: r.text };
    }

    const blocks = contentBlocks(msg);
    if (!blocks) return msg;

    let changed = false;
    const newBlocks = (blocks as BlockLike[]).map((block) => {
      if (!block || typeof block !== "object") return block;
      switch (block.type) {
        case "text": {
          const r = sanitizeText(block.text ?? "");
          if (r.count === 0) return block;
          count += r.count;
          changed = true;
          return { ...block, text: r.text };
        }
        case "thinking": {
          const r = sanitizeText(block.thinking ?? "");
          if (r.count === 0) return block;
          count += r.count;
          changed = true;
          return { ...block, thinking: r.text };
        }
        case "toolCall": {
          const args = sanitizeDeep(block.arguments, stats);
          if (args === block.arguments) return block;
          count += stats.count;
          stats.count = 0;
          changed = true;
          return { ...block, arguments: args };
        }
        default:
          return block;
      }
    });
    if (!changed) return msg;
    return { ...msg, content: newBlocks };
  }) as unknown as AgentMessage[];

  return { messages: out, count };
}
