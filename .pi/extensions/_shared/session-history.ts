import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, relative } from "node:path";
import { fileFreshnessKey } from "./freshness.mjs";
import { listSessionFiles } from "./session-files.mjs";

export interface SessionTurn {
  role: string;
  text: string;
  toolName?: string;
  timestamp?: string;
  cost?: number;
  provider?: string;
  model?: string;
}
export interface SessionOutline {
  id: string;
  path: string;
  project?: string;
  cwd?: string;
  date?: string;
  turns: SessionTurn[];
}

/**
 * Loose shape of one JSONL session event. Every field is read defensively
 * (the files are written by pi versions that disagree on the exact schema),
 * so JSON.parse output is asserted once against this shape and all accesses
 * below are typed.
 */
interface RawSessionEvent {
  cwd?: string;
  projectCwd?: string;
  session?: { cwd?: string };
  project?: string;
  projectName?: string;
  timestamp?: string;
  time?: string;
  createdAt?: string;
  role?: string;
  type?: string;
  toolName?: string;
  name?: string;
  tool?: { name?: string };
  content?: unknown;
  text?: unknown;
  prompt?: unknown;
  cost?: number;
  usage?: { cost?: number };
  provider?: string;
  modelProvider?: string;
  model?: string;
  modelName?: string;
  message?: {
    role?: string;
    cost?: number;
    provider?: string;
    model?: string;
    content?: unknown;
  };
}

export function agentDir(): string {
  return process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
}

function walkJsonl(agentDir: string): string[] {
  // Shared listing primitive (sorted-name DFS, *.jsonl filter, fail-soft);
  // the parse/sort post-processing below stays local. Takes the AGENT dir —
  // the primitive appends `/sessions` itself.
  return listSessionFiles(agentDir, { recursive: true }).map((f) => f.path);
}

function eventText(obj: RawSessionEvent): string {
  const c =
    obj?.content ?? obj?.message?.content ?? obj?.text ?? obj?.prompt ?? "";
  if (typeof c === "string") return c;
  if (Array.isArray(c))
    return c
      .map((x) => (typeof x === "string" ? x : (x?.text ?? "")))
      .join("\n");
  return "";
}

// ---------------------------------------------------------------------------
// Session-outline freshness cache
// ---------------------------------------------------------------------------
// discoverSessions()/discoverSessionsAsync() used to fully re-parse every
// line of every session JSONL on each call (summarizeCosts, /breadcrumbs,
// reflect-skills, searchSessionsWithMode all pay it). The cache keys each
// file by its lstat freshness (one syscall, no open/read): on hit the parse
// is skipped entirely. Bounded at OUTLINE_CACHE_MAX entries with a TRUE
// LRU: the Map's insertion order doubles as recency order — a hit, a
// re-put (file changed), or the test hook below delete+re-inserts the
// entry to move it to most-recent,
// and an overflow evicts ONLY the least-recently-used entry instead of
// clearing the whole cache (the old full clear was a re-parse storm).
// Outlines are small relative to the full JSONL they replace, and the
// overflow check is one lstat per miss. Cache-hit entries return the SAME
// outline object; all in-repo consumers treat outlines as read-only
// (searchSessions spreads them, summarizeCosts only reads).
const OUTLINE_CACHE_MAX = 2000;

// Cross-instance dedup (Lever 5): pi's per-extension jiti loader creates ONE
// module instance per importing extension (breadcrumbs, reflect-skills and
// costs via cost-history are three instances of this file), and each
// instance used to carry its own copy of the full-turn-text cache. The
// backing Map therefore lives on globalThis under the documented key
// `__littleCoderSessionOutlineCache` (repo idiom: see
// `__littleCoderSubprocessPreloadInstalled` in _shared/subprocess-preload.mjs
// and `__lcLspRejectionGuard` in lsp-core.ts) so every instance shares ONE
// store. Entries stay `{key, outline}` and the 2000-entry LRU bound is
// unchanged (a hit or re-put refreshes recency; an overflow evicts the
// single least-recently-used entry); cache-hit entries still return the
// SAME outline object, which is exactly why consumers treat outlines as
// read-only.
const OUTLINE_CACHE_GLOBAL_KEY = "__littleCoderSessionOutlineCache";
type OutlineCacheEntry = { key: string; outline: SessionOutline };
type OutlineCacheStore = Map<string, OutlineCacheEntry>;

function outlineCacheStore(): OutlineCacheStore {
  const g = globalThis as Record<string, unknown>;
  let store = g[OUTLINE_CACHE_GLOBAL_KEY] as OutlineCacheStore | undefined;
  if (!store || !(store instanceof Map)) {
    store = new Map();
    g[OUTLINE_CACHE_GLOBAL_KEY] = store;
  }
  return store;
}

/**
 * Test hook: the shared backing store — the identical object stored on
 * `globalThis.__littleCoderSessionOutlineCache` (seed/assert the dedup).
 */
export function __getOutlineCacheStore(): OutlineCacheStore {
  return outlineCacheStore();
}

/** Test helper: drop the session-outline freshness cache. */
export function clearSessionOutlineCache(): void {
  outlineCacheStore().clear();
}

/**
 * Test hook (test-only): refresh the recency of an existing cache entry —
 * the same delete+re-insert the sync/async hit paths perform on a valid
 * hit — so tests can simulate a hit refresh deterministically (no real
 * file needed). Returns true if the entry existed and was moved to the
 * most-recent position; false if `path` was not in the cache.
 */
export function __touchOutlineCacheEntry(path: string): boolean {
  const cache = outlineCacheStore();
  const hit = cache.get(path);
  if (!hit) return false;
  cache.delete(path);
  cache.set(path, hit);
  return true;
}

/**
 * Test hook (test-only): the same cachePut path the real parse seams use —
 * including the LRU overflow eviction — so tests can drive an overflow
 * deterministically without writing OUTLINE_CACHE_MAX+1 session files.
 * Alias (identical signature to cachePut's public shape): a wrapper would
 * just add an indirection the call sites never use.
 */
export const __outlineCachePutForTests = cachePut;

function cachePut(
  path: string,
  key: string | null,
  outline: SessionOutline,
): void {
  const cache = outlineCacheStore();
  if (cache.has(path)) {
    // Re-put after a freshness-key change (file modified → re-parsed):
    // a plain Map.set would update the value IN PLACE, leaving the entry
    // at its stale recency position — delete + re-insert moves it to
    // most-recent, keeping Map iteration order == LRU recency order.
    cache.delete(path);
  } else if (cache.size >= OUTLINE_CACHE_MAX) {
    // LRU overflow: evict ONLY the least-recently-used entry (Map
    // iteration order = insertion order, kept in recency order by the
    // refresh-on-hit delete+re-insert) instead of a full clear.
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(path, { key: key ?? "missing", outline });
}

function cachedParseSessionFile(path: string): SessionOutline | undefined {
  const key = fileFreshnessKey(path);
  const cache = outlineCacheStore();
  const hit = cache.get(path);
  if (hit && hit.key === key) {
    // Refresh recency (LRU): re-insert to move this entry to the
    // most-recent position. Same object, no copy.
    cache.delete(path);
    cache.set(path, hit);
    return hit.outline;
  }
  const outline = parseSessionFile(path);
  if (outline) cachePut(path, key, outline);
  return outline;
}

async function cachedParseSessionFileAsync(
  path: string,
): Promise<SessionOutline | undefined> {
  const key = fileFreshnessKey(path);
  const cache = outlineCacheStore();
  const hit = cache.get(path);
  if (hit && hit.key === key) {
    // Refresh recency (LRU): re-insert to move this entry to the
    // most-recent position. Same object, no copy.
    cache.delete(path);
    cache.set(path, hit);
    return hit.outline;
  }
  const outline = await parseSessionFileAsync(path);
  if (outline) cachePut(path, key, outline);
  return outline;
}

function parseSessionContent(
  content: string,
  path: string,
): SessionOutline | undefined {
  try {
    const turns: SessionTurn[] = [];
    let cwd: string | undefined;
    let project: string | undefined;
    let date: string | undefined;
    for (const line of content.split("\n")) {
      if (!line.trim()) continue;
      let obj: RawSessionEvent;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      cwd ||= obj.cwd || obj.projectCwd || obj.session?.cwd;
      project ||=
        obj.project ||
        obj.projectName ||
        (cwd ? cwd.split(/[\\/]/).pop() : undefined);
      date ||= obj.timestamp || obj.time || obj.createdAt;
      const role = obj.role || obj.message?.role || obj.type;
      const toolName = obj.toolName || obj.name || obj.tool?.name;
      const text = eventText(obj).replace(/\s+/g, " ").trim();
      if (role || toolName || text)
        turns.push({
          role: role || (toolName ? "tool" : "event"),
          toolName,
          text,
          timestamp: obj.timestamp || obj.time,
          cost: obj.cost ?? obj.usage?.cost ?? obj.message?.cost,
          provider: obj.provider ?? obj.modelProvider ?? obj.message?.provider,
          model: obj.model ?? obj.modelName ?? obj.message?.model,
        });
    }
    return {
      id: relative(agentDir(), path).replace(/\.jsonl$/, ""),
      path,
      cwd,
      project,
      date,
      turns,
    };
  } catch {
    return undefined;
  }
}

export function parseSessionFile(path: string): SessionOutline | undefined {
  try {
    return parseSessionContent(readFileSync(path, "utf-8"), path);
  } catch {
    return undefined;
  }
}

export async function parseSessionFileAsync(
  path: string,
): Promise<SessionOutline | undefined> {
  try {
    const content = await readFile(path, "utf-8");
    return parseSessionContent(content, path);
  } catch {
    return undefined;
  }
}

export function discoverSessions(base = agentDir()): SessionOutline[] {
  return walkJsonl(base)
    .map(cachedParseSessionFile)
    .filter((x): x is SessionOutline => !!x)
    .sort((a, b) => (b.date || "").localeCompare(a.date || ""));
}

export async function discoverSessionsAsync(
  base = agentDir(),
): Promise<SessionOutline[]> {
  const paths = walkJsonl(base);
  const results = await Promise.all(
    paths.map((p) => cachedParseSessionFileAsync(p)),
  );
  return results
    .filter((x): x is SessionOutline => !!x)
    .sort((a, b) => (b.date || "").localeCompare(a.date || ""));
}

export function outlineText(session: SessionOutline, maxTurns = 8): string {
  return session.turns
    .filter((t) => t.text && t.role !== "tool_result")
    .slice(-maxTurns)
    .map(
      (t) =>
        `${t.role}${t.toolName ? `:${t.toolName}` : ""}: ${t.text.slice(0, 300)}`,
    )
    .join("\n");
}

function termFrequency(text: string, term: string): number {
  if (!term) return 0;
  let count = 0;
  let i = text.indexOf(term);
  while (i !== -1) {
    count += 1;
    i = text.indexOf(term, i + term.length);
  }
  return count;
}

export function lexicalSessionScore(
  query: string,
  session: SessionOutline,
  cwd = process.cwd(),
): number {
  const terms = query.toLowerCase().split(/\W+/).filter(Boolean);
  if (terms.length === 0) return session.cwd === cwd ? 3 : 1;
  let score = session.cwd === cwd ? 3 : 0;
  const project = (session.project ?? "").toLowerCase();
  const sessionCwd = (session.cwd ?? "").toLowerCase();
  // Precompute lowered text and path boost once per turn
  const loweredTurns = session.turns.map((t) => ({
    lower: t.text.toLowerCase(),
    pathBoost: /(?:^|[\s"'`])(?:\.?\.?\/)?[\w.-]+(?:\/[\w.-]+)+/.test(t.text)
      ? 1.5
      : 1,
    role: t.role,
    toolName: t.toolName,
  }));
  for (const term of terms) {
    if (project.includes(term)) score += 3;
    if (sessionCwd.includes(term)) score += term.includes("/") ? 4 : 2;
    for (const turn of loweredTurns) {
      const hits = Math.min(termFrequency(turn.lower, term), 5);
      if (hits === 0) continue;
      const roleBoost =
        turn.role === "user" ? 3 : turn.role === "tool" ? 1.5 : 1;
      const toolBoost = turn.toolName?.toLowerCase().includes(term) ? 2 : 1;
      score += hits * roleBoost * turn.pathBoost * toolBoost;
    }
  }
  return score;
}

export function searchSessions(
  query: string,
  sessions = discoverSessions(),
  cwd = process.cwd(),
  limit = 5,
): Array<SessionOutline & { score: number; snippet: string; mode: string }> {
  const terms = query.toLowerCase().split(/\W+/).filter(Boolean);
  return sessions
    .map((s) => {
      const score = lexicalSessionScore(query, s, cwd);
      const snippet = outlineText(s, 4).slice(0, 300);
      return { ...s, score, snippet, mode: "lexical" };
    })
    .filter((s) => s.score > 0 || terms.length === 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}

export async function searchSessionsWithMode(
  query: string,
  mode = "lexical",
  sessions?: SessionOutline[],
  cwd = process.cwd(),
  limit = 5,
): Promise<{
  rows: Array<
    SessionOutline & { score: number; snippet: string; mode: string }
  >;
  mode: string;
  note?: string;
}> {
  if (sessions === undefined) sessions = await discoverSessionsAsync();
  if (mode !== "semantic")
    return {
      rows: searchSessions(query, sessions, cwd, limit),
      mode: "lexical",
    };
  try {
    // Widen to a plain string so TS treats this as an unresolvable optional
    // module probe (the package is absent on most installs) instead of a
    // literal import that would not typecheck.
    await import("@tobilu/qmd" as string);
    return {
      rows: searchSessions(query, sessions, cwd, limit).map((r) => ({
        ...r,
        mode: "semantic-fallback",
      })),
      mode: "lexical-fallback",
      note: "QMD is installed, but session semantic indexing is not built yet; using lexical fallback.",
    };
  } catch {
    return {
      rows: searchSessions(query, sessions, cwd, limit),
      mode: "lexical-fallback",
      note: "Semantic session search is unavailable because @tobilu/qmd could not initialize; using lexical fallback.",
    };
  }
}
