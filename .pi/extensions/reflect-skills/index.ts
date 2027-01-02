import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  outlineText,
  discoverSessionsAsync,
} from "../_shared/session-history.ts";
import { listSkillCatalog } from "../_shared/skill-catalog.ts";

export interface Proposal {
  name: string;
  content: string;
  createdAt: string;
}

/** Maximum queued drafts. Oldest drafts are evicted when a new one arrives. */
export const REFLECTION_QUEUE_MAX = 32;
/** Maximum persisted reflection records and bytes read from the history file. */
export const REFLECTION_HISTORY_MAX_ENTRIES = 200;
export const REFLECTION_HISTORY_MAX_BYTES = 1024 * 1024;

const queue: Proposal[] = [];
type HistoryCountState = { count: number; size: number; mtimeMs: number };
const historyCounts = new Map<string, HistoryCountState>();
const HISTORY_COUNT_PATHS_MAX = 8;

export const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 80);

function userSkillsRoot(): string {
  return (
    process.env.LITTLE_CODER_USER_SKILLS_DIR || join(homedir(), ".pi", "skills")
  );
}

function historyPath(): string {
  return (
    process.env.LITTLE_CODER_REFLECT_HISTORY ||
    join(homedir(), ".pi", "agent", "reflect-skills", "history.jsonl")
  );
}

/**
 * Read only a bounded tail of the JSONL history. The first partial line is
 * dropped when the window starts in the middle of a record; a huge final
 * record is retained as a bounded raw fragment rather than causing a
 * whole-file read. Null means the file could not be read.
 */
function readHistoryTail(file: string, limit: number): string[] | null {
  const requested = Number.isFinite(limit)
    ? Math.max(0, Math.floor(limit))
    : REFLECTION_HISTORY_MAX_ENTRIES;
  if (requested === 0) return [];
  let size: number;
  try {
    size = statSync(file).size;
  } catch {
    return null;
  }
  if (size === 0) return [];

  // Read backwards in bounded chunks, stopping after one extra delimiter so
  // the partial first line can be discarded without losing a requested tail.
  // Small files are read in full (still capped); large files never are.
  const minimumStart = Math.max(0, size - REFLECTION_HISTORY_MAX_BYTES);
  const readAll = size <= REFLECTION_HISTORY_MAX_BYTES;
  const chunks: Buffer[] = [];
  let end = size;
  let total = 0;
  let newlines = 0;
  let fd: number | undefined;
  try {
    fd = openSync(file, "r");
    while (end > minimumStart && (readAll || newlines <= requested)) {
      const length = Math.min(64 * 1024, end - minimumStart);
      const start = end - length;
      const buffer = Buffer.alloc(length);
      let done = 0;
      while (done < length) {
        const read = readSync(fd, buffer, done, length - done, start + done);
        if (read === 0) break;
        done += read;
      }
      if (done !== length) return null;
      chunks.push(buffer);
      total += length;
      for (let i = 0; i < length; i++) {
        if (buffer[i] === 0x0a) newlines++;
      }
      end = start;
    }
    let startsAtLineBoundary = false;
    if (end > 0) {
      const previous = Buffer.alloc(1);
      const read = readSync(fd, previous, 0, 1, end - 1);
      startsAtLineBoundary = read === 1 && previous[0] === 0x0a;
    }
    chunks.reverse();
    let text = Buffer.concat(chunks, total).toString("utf8");
    if (end > 0 && !startsAtLineBoundary) {
      const newline = text.indexOf("\n");
      if (newline >= 0) text = text.slice(newline + 1);
    }
    const lines = text.split("\n").filter((line) => line.length > 0);
    return lines.slice(-requested);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // The read result is already determined; close is best-effort.
      }
    }
  }
}

function rememberHistoryCount(file: string, count: number): void {
  if (
    !historyCounts.has(file) &&
    historyCounts.size >= HISTORY_COUNT_PATHS_MAX
  ) {
    const oldest = historyCounts.keys().next().value;
    if (oldest !== undefined) historyCounts.delete(oldest);
  }
  let size = -1;
  let mtimeMs = -1;
  try {
    const stat = statSync(file);
    size = stat.size;
    mtimeMs = stat.mtimeMs;
  } catch {
    // The next record will retry the bounded read if the file is unavailable.
  }
  historyCounts.set(file, { count, size, mtimeMs });
}

function cachedHistoryCount(file: string): number {
  const cached = historyCounts.get(file);
  if (cached) {
    try {
      const stat = statSync(file);
      if (stat.size === cached.size && stat.mtimeMs === cached.mtimeMs) {
        return cached.count;
      }
    } catch {
      // Fall through and rebuild from the current file.
    }
  }
  // This is needed only on the first record for a path (or after an external
  // rewrite/eviction). Thereafter compaction uses the bounded tail reader.
  const lines = readHistoryTail(file, REFLECTION_HISTORY_MAX_ENTRIES + 1);
  const count = lines?.length ?? 0;
  rememberHistoryCount(file, count);
  return count;
}

function compactHistory(file: string): number {
  const lines = readHistoryTail(file, REFLECTION_HISTORY_MAX_ENTRIES);
  if (!lines) return -1;

  // Pack whole newest records into the byte budget instead of slicing the
  // joined output in the middle of a line. This keeps subsequent tail reads
  // from mistaking a truncated first record for a complete JSONL entry.
  const retained: string[] = [];
  let bytes = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    const lineBytes = Buffer.byteLength(lines[i], "utf8");
    const candidateBytes = bytes + lineBytes + 1;
    if (candidateBytes > REFLECTION_HISTORY_MAX_BYTES) {
      if (retained.length > 0) break;
      // A single record can exceed the whole budget. Retain a bounded raw
      // fragment; it remains readable through readHistory's raw-line fallback.
      const fragment = Buffer.from(lines[i], "utf8").subarray(
        Math.max(0, lineBytes - (REFLECTION_HISTORY_MAX_BYTES - 1)),
      );
      writeFileSync(file, Buffer.concat([fragment, Buffer.from("\n", "utf8")]));
      return 1;
    }
    retained.push(lines[i]);
    bytes = candidateBytes;
  }
  retained.reverse();
  writeFileSync(file, retained.length > 0 ? `${retained.join("\n")}\n` : "");
  return retained.length;
}

export function recordHistory(
  action: string,
  detail: Record<string, unknown> = {},
): void {
  const file = historyPath();
  mkdirSync(dirname(file), { recursive: true });
  let count = cachedHistoryCount(file);
  const line =
    JSON.stringify({ timestamp: new Date().toISOString(), action, ...detail }) +
    "\n";
  appendFileSync(file, line);
  count += 1;

  let shouldCompact = count > REFLECTION_HISTORY_MAX_ENTRIES;
  try {
    shouldCompact ||= statSync(file).size > REFLECTION_HISTORY_MAX_BYTES;
  } catch {
    shouldCompact = true;
  }
  if (shouldCompact) {
    const retained = compactHistory(file);
    if (retained >= 0) count = retained;
  }
  rememberHistoryCount(file, count);
}

export function readHistory(limit = 20): string {
  try {
    const requested = Number.isFinite(limit)
      ? Math.min(REFLECTION_HISTORY_MAX_ENTRIES, Math.max(0, Math.floor(limit)))
      : REFLECTION_HISTORY_MAX_ENTRIES;
    const lines = readHistoryTail(historyPath(), requested);
    if (!lines || lines.length === 0) {
      return "No reflection history recorded.";
    }
    return lines
      .map((line) => {
        try {
          const e = JSON.parse(line);
          return `${e.timestamp} ${e.action}${e.name ? ` ${e.name}` : ""}${e.file ? ` -> ${e.file}` : ""}`;
        } catch {
          return line;
        }
      })
      .join("\n");
  } catch {
    return "No reflection history recorded.";
  }
}

function enqueueProposal(proposal: Proposal): void {
  if (queue.length >= REFLECTION_QUEUE_MAX) {
    queue.splice(0, queue.length - REFLECTION_QUEUE_MAX + 1);
  }
  queue.push(proposal);
}

function missedInjectionSuggestions(context: string): string {
  const text = context.toLowerCase();
  const suggestions: string[] = [];
  for (const skill of listSkillCatalog()) {
    if (skill.keywords.length === 0) continue;
    const hits = skill.keywords.filter((kw) => text.includes(kw.toLowerCase()));
    const reviewLike =
      /review|diff|uncommitted|changes|pr|pull request/.test(text) &&
      /review|code-review|code review/.test(
        skill.name + " " + skill.description,
      );
    if (hits.length > 0 || reviewLike) {
      const extra = reviewLike
        ? ["review uncommitted changes", "review the changes", "diff review"]
        : [];
      suggestions.push(
        `- ${skill.name}: observed cues [${[...new Set([...hits, ...extra])].slice(0, 6).join(", ")}]`,
      );
    }
  }
  return (
    suggestions.slice(0, 8).join("\n") ||
    "- No obvious missed skill injections detected from bounded breadcrumbs."
  );
}

async function proposalFromRecent(guidance = ""): Promise<Proposal> {
  const sessions = await discoverSessionsAsync();
  const recent = sessions.find((s) => s.cwd === process.cwd()) ?? sessions[0];
  const name = slug(
    `session-reflection-${new Date().toISOString().slice(0, 10)}`,
  );
  const context = recent
    ? outlineText(recent, 8)
    : "No recent session history found.";
  const missed = missedInjectionSuggestions(context);
  return {
    name,
    createdAt: new Date().toISOString(),
    content: `---\nname: ${name}\ndescription: User-reviewed reflection skill drafted from recent session patterns.\ntype: workflow\ntoken_cost: 120\nkeywords: [reflection, session, workflow, local]\nuser-invocable: true\n---\nReview this draft before accepting. It was generated from bounded session breadcrumbs, not full transcripts.\n\n${guidance ? `User edit guidance:\n\n${guidance}\n\n` : ""}Recent pattern summary:\n\n${context}\n\nPotential missed skill injections / keyword improvements:\n\n${missed}\n\nIf this pattern is useful, replace this paragraph with concrete reusable guidance before promoting it.\n`,
  };
}

export function writeProposal(p: Proposal): string {
  const dir = join(userSkillsRoot(), p.name);
  if (!/^[a-z0-9-]+$/.test(p.name)) throw new Error("invalid skill slug");
  if (existsSync(dir)) throw new Error(`skill already exists: ${dir}`);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "SKILL.md");
  writeFileSync(file, p.content);
  return file;
}

export function reflectionQueue(): Proposal[] {
  return queue.map((p) => ({ ...p }));
}

export function renderQueue(): string {
  if (queue.length === 0)
    return "No reflection skill proposals queued. Run /reflect to draft one.";
  return queue
    .map((p, i) => `${i + 1}. ${p.name} (${p.createdAt})\n${p.content}`)
    .join("\n\n---\n\n");
}

function proposalIndex(args: string): number {
  const value = args.trim().split(/\s+/)[1] ?? args.trim() ?? "1";
  const n = Number(value || "1");
  return Math.max(0, n - 1);
}

function acceptProposal(idx: number): string {
  const p = queue[idx];
  if (!p) return "No such reflection proposal.";
  const file = writeProposal(p);
  queue.splice(idx, 1);
  recordHistory("accept", { name: p.name, file });
  return `Accepted reflection skill: ${file}`;
}

function denyProposal(idx: number): string {
  const p = queue[idx];
  if (!p) return "No such reflection proposal.";
  queue.splice(idx, 1);
  recordHistory("deny", { name: p.name });
  return "Reflection proposal discarded.";
}

function editProposal(args: string): Promise<string> {
  const parts = args.trim().split(/\s+/);
  const maybeIndex = Number(parts[1]);
  const idx =
    Number.isFinite(maybeIndex) && maybeIndex > 0 ? maybeIndex - 1 : 0;
  const guidance = parts
    .slice(Number.isFinite(maybeIndex) ? 2 : 1)
    .join(" ")
    .trim();
  const current = queue[idx];
  if (!current) return Promise.resolve("No such reflection proposal.");
  if (!guidance)
    return Promise.resolve("Usage: /reflect-review edit [n] <guidance>");
  return (async () => {
    queue[idx] = await proposalFromRecent(guidance);
    recordHistory("edit", { name: queue[idx].name, guidance });
    return `Regenerated reflection proposal ${idx + 1} with edit guidance.`;
  })();
}

export default function (pi: ExtensionAPI) {
  pi.registerCommand("reflect", {
    description:
      "Draft a user-level skill proposal from bounded recent session breadcrumbs",
    handler: async (_args, ctx) => {
      const p = await proposalFromRecent();
      enqueueProposal(p);
      recordHistory("propose", { name: p.name });
      const idx = queue.length;
      ctx.ui?.notify?.(
        `Queued reflection proposal '${p.name}'.\n\n${p.content}`,
        "info",
      );
      if (!ctx.hasUI || typeof ctx.ui?.select !== "function") {
        ctx.ui?.notify?.(
          `Review with /reflect-review accept|deny|edit ${idx}.`,
          "info",
        );
        return;
      }
      const choice = await ctx.ui.select("Reflection proposal", [
        "Accept",
        "Deny",
        "Edit later",
      ]);
      if (choice === "Accept")
        ctx.ui?.notify?.(acceptProposal(idx - 1), "info");
      else if (choice === "Deny")
        ctx.ui?.notify?.(denyProposal(idx - 1), "info");
      else
        ctx.ui?.notify?.(
          `Left proposal queued. Use /reflect-review edit ${idx} <guidance> or /reflect-accept ${idx}.`,
          "info",
        );
    },
  });
  pi.registerCommand("reflect-review", {
    description:
      "Show queued reflection skill proposals, or /reflect-review accept|deny|edit [n]",
    handler: async (args, ctx) => {
      const text = String(args ?? "").trim();
      const action = text.split(/\s+/)[0];
      try {
        if (action === "accept")
          return ctx.ui?.notify?.(acceptProposal(proposalIndex(text)), "info");
        if (action === "deny")
          return ctx.ui?.notify?.(denyProposal(proposalIndex(text)), "info");
        if (action === "edit")
          return ctx.ui?.notify?.(await editProposal(text), "info");
        return ctx.ui?.notify?.(renderQueue(), "info");
      } catch (e) {
        return ctx.ui?.notify?.(
          `Reflection review failed: ${(e as Error).message}`,
          "error",
        );
      }
    },
  });
  pi.registerCommand("reflect-accept", {
    description:
      "Accept queued proposal by number and write it to ~/.pi/skills",
    handler: async (args, ctx) => {
      try {
        ctx.ui?.notify?.(
          acceptProposal(proposalIndex(String(args ?? "1"))),
          "info",
        );
      } catch (e) {
        ctx.ui?.notify?.(
          `Could not accept reflection skill: ${(e as Error).message}`,
          "error",
        );
      }
    },
  });
  pi.registerCommand("reflect-deny", {
    description: "Discard queued proposal by number",
    handler: async (args, ctx) =>
      ctx.ui?.notify?.(
        denyProposal(proposalIndex(String(args ?? "1"))),
        "info",
      ),
  });
  pi.registerCommand("reflect-history", {
    description: "Show reflection run and approval history",
    handler: async (_args, ctx) => ctx.ui?.notify?.(readHistory(), "info"),
  });
  pi.registerCommand("reflect-doctor", {
    description: "Check reflection dependencies",
    handler: async (_args, ctx) =>
      ctx.ui?.notify?.(
        `reflect-skills: using bounded breadcrumbs parser; writes accepted skills to ${userSkillsRoot()}.`,
        "info",
      ),
  });
}
