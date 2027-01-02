import {
  closeSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
} from "node:fs";
import { lstat, open, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, relative } from "node:path";
import {
  listSessionFiles,
  listSessionFilesAsync,
  type SessionFileInfo,
} from "./session-files.mjs";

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

/**
 * Outlines are a search/display index, not a second copy of the session
 * transcript. Keep a bounded, normalized prefix of every event and a bounded
 * amount of text per outline. Turn metadata is still retained so cursor-based
 * consumers keep their existing shape; the oldest text is trimmed first when
 * the per-outline budget is exceeded.
 */
export const SESSION_EVENT_TEXT_MAX_CHARS = 4096;
export const SESSION_OUTLINE_TEXT_MAX_CHARS = 64 * 1024;

const OUTLINE_TEXT_BOUNDED_KEY = "__littleCoderOutlineTextBounded";
type OutlineWithRetentionMarker = SessionOutline & {
  __littleCoderOutlineTextBounded?: boolean;
};

function markOutlineTextBounded(outline: SessionOutline): void {
  Object.defineProperty(outline, OUTLINE_TEXT_BOUNDED_KEY, {
    value: true,
    configurable: true,
    enumerable: false,
  });
}

function outlineTextIsBounded(outline: SessionOutline): boolean {
  return (
    (outline as OutlineWithRetentionMarker)[OUTLINE_TEXT_BOUNDED_KEY] === true
  );
}

function walkJsonl(agentDir: string): SessionFileInfo[] {
  // Shared listing primitive (sorted-name DFS, *.jsonl filter, fail-soft);
  // the parse/sort post-processing below stays local. Takes the AGENT dir —
  // the primitive appends `/sessions` itself.
  return listSessionFiles(agentDir, { recursive: true });
}

async function walkJsonlAsync(agentDir: string): Promise<SessionFileInfo[]> {
  // The async discovery API must not pay the synchronous recursive walk.
  return listSessionFilesAsync(agentDir, { recursive: true });
}

function infoFreshnessKey(info: SessionFileInfo): string {
  return `${info.mtimeMs}:${info.size}`;
}

/**
 * Freshness includes the link itself and, for symlinks, its target. The
 * ordinary-file key remains the original `${mtimeMs}:${size}` shape, while
 * target edits and symlink retargeting both invalidate cached outlines.
 */
function fileFreshnessKey(path: string): string | null {
  try {
    const link = lstatSync(path);
    if (!link.isSymbolicLink()) return `${link.mtimeMs}:${link.size}`;
    const target = statSync(path);
    return `link:${link.mtimeMs}:${link.size}:target:${target.mtimeMs}:${target.size}`;
  } catch {
    return null;
  }
}

async function fileFreshnessKeyAsync(path: string): Promise<string | null> {
  try {
    const link = await lstat(path);
    if (!link.isSymbolicLink()) return `${link.mtimeMs}:${link.size}`;
    const target = await stat(path);
    return `link:${link.mtimeMs}:${link.size}:target:${target.mtimeMs}:${target.size}`;
  } catch {
    return null;
  }
}

const WHITESPACE_CHAR = /\s/;

/**
 * Normalize whitespace and trim while retaining at most `maxChars` output
 * characters. Unlike `text.replace(...).trim().slice(...)`, this stops at the
 * cap for a huge event instead of materializing another full-size string.
 * `parts` are joined with their existing separators by the caller; pending
 * whitespace is emitted only when another non-whitespace character arrives,
 * which gives the same leading/trailing trim semantics.
 */
function normalizeTextPrefix(
  parts: Iterable<string>,
  maxChars: number,
): string {
  if (maxChars <= 0) return "";
  const output: string[] = [];
  let length = 0;
  let pendingSpace = false;
  let done = false;
  for (const part of parts) {
    for (let i = 0; i < part.length; i++) {
      if (length >= maxChars) {
        done = true;
        break;
      }
      const ch = part[i];
      if (WHITESPACE_CHAR.test(ch)) {
        if (length > 0) pendingSpace = true;
        continue;
      }
      if (pendingSpace) {
        if (length >= maxChars) {
          done = true;
          break;
        }
        output.push(" ");
        length++;
        pendingSpace = false;
      }
      if (length >= maxChars) {
        done = true;
        break;
      }
      output.push(ch);
      length++;
    }
    if (done) break;
  }
  return output.join("");
}

function normalizeStringPrefix(text: string, maxChars: number): string {
  // Avoid the character-by-character path for normal-sized events.
  if (text.length <= maxChars) return text.replace(/\s+/g, " ").trim();
  return normalizeTextPrefix([text], maxChars);
}

function* eventTextParts(content: unknown[]): Generator<string> {
  for (let i = 0; i < content.length; i++) {
    if (i > 0) yield "\n";
    const item = content[i];
    if (typeof item === "string") {
      yield item;
      continue;
    }
    const value = (item as { text?: unknown } | null | undefined)?.text;
    yield value === null || value === undefined ? "" : String(value);
  }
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

/**
 * Bounded form used only for cached outlines. The exported parser remains
 * full-fidelity for breadcrumbs_read, while cache entries retain just a
 * normalized preview instead of another copy of a complete event.
 */
function boundedEventText(
  obj: RawSessionEvent,
  maxChars = SESSION_EVENT_TEXT_MAX_CHARS,
): string {
  const c =
    obj?.content ?? obj?.message?.content ?? obj?.text ?? obj?.prompt ?? "";
  if (typeof c === "string") return normalizeStringPrefix(c, maxChars);
  if (Array.isArray(c)) return normalizeTextPrefix(eventTextParts(c), maxChars);
  return "";
}

// ---------------------------------------------------------------------------
// Session-outline freshness cache
// ---------------------------------------------------------------------------
// discoverSessions()/discoverSessionsAsync() used to fully re-parse every
// line of every session JSONL on each call (summarizeCosts, /breadcrumbs,
// reflect-skills, searchSessionsWithMode all pay it). The cache keys each
// file by its freshness (walk stat facts on a miss, a fresh target+link
// check on a hit): on hit the parse is skipped entirely.
// Bounded at OUTLINE_CACHE_MAX entries with a TRUE
// LRU: the Map's insertion order doubles as recency order — a hit, a
// re-put (file changed), or the test hook below delete+re-inserts the
// entry to move it to most-recent,
// and an overflow evicts ONLY the least-recently-used entry instead of
// clearing the whole cache (the old full clear was a re-parse storm).
// Outlines are bounded per event/per outline and by an aggregate text
// budget. Cache-hit entries return the SAME
// outline object; all in-repo consumers treat outlines as read-only
// (searchSessions spreads them, summarizeCosts only reads).
const OUTLINE_CACHE_MAX = 2000;
// Async discovery reads a bounded number of large JSONL files at once;
// Promise.all over every path can otherwise retain dozens of GiB transiently.
const ASYNC_SESSION_READ_CONCURRENCY = 4;
// Entry-count bounding alone still permits 2000 multi-megabyte outlines.
// Keep an aggregate text budget as a second, memory-oriented LRU bound.
export const SESSION_OUTLINE_CACHE_MAX_TEXT_CHARS = 8 * 1024 * 1024;

// Cross-instance dedup (Lever 5): pi's per-extension jiti loader creates ONE
// module instance per importing extension (breadcrumbs, reflect-skills and
// costs via cost-history are three instances of this file), and each
// instance used to carry its own copy of the full-turn-text cache. The
// backing Map therefore lives on globalThis under the documented key
// `__littleCoderSessionOutlineCache` (repo idiom: see
// `__littleCoderSubprocessPreloadInstalled` in _shared/subprocess-preload.mjs
// and `__lcLspRejectionGuard` in lsp-core.ts) so every instance shares ONE
// store. Entries keep their enumerable `{key, outline}` shape (accounting
// metadata is non-enumerable) and the 2000-entry LRU bound is unchanged
// (a hit or re-put refreshes recency; an overflow evicts the
// least-recently-used entry); cache-hit entries still return the
// SAME outline object, which is exactly why consumers treat outlines as
// read-only.
const OUTLINE_CACHE_GLOBAL_KEY = "__littleCoderSessionOutlineCache";
type OutlineCacheEntry = {
  key: string;
  outline: SessionOutline;
  textChars?: number;
};
type OutlineCacheAccounting = { size: number; textChars: number };
type OutlineCacheStore = Map<string, OutlineCacheEntry> & {
  __littleCoderAccounting?: OutlineCacheAccounting;
  __littleCoderInstrumented?: boolean;
};

function retainedTextLength(text: unknown): number {
  return typeof text === "string" ? text.length : String(text ?? "").length;
}

function entryTextChars(entry: OutlineCacheEntry): number {
  // Compute from the outline rather than trusting the optional snapshot:
  // callers can mutate a seeded outline in place between cache operations.
  let chars = 0;
  for (const turn of entry.outline.turns)
    chars += retainedTextLength(turn.text);
  return chars;
}

function accountingFor(
  cache: OutlineCacheStore,
  force = false,
): OutlineCacheAccounting {
  const current = cache.__littleCoderAccounting;
  // Tests and cross-instance callers can seed the public Map directly. A
  // size mismatch (or a seed without accounting metadata) invalidates the
  // cached accounting and rebuilds it once.
  if (force || !current || current.size !== cache.size) {
    let textChars = 0;
    for (const entry of cache.values()) textChars += entryTextChars(entry);
    const accounting = { size: cache.size, textChars };
    setAccounting(cache, accounting);
    // Frozen/exotic Maps cannot store metadata; returning the local value
    // keeps the fail-soft cache path usable without throwing.
    return accounting;
  }
  return current;
}

function setAccounting(
  cache: OutlineCacheStore,
  accounting: OutlineCacheAccounting,
): void {
  try {
    Object.defineProperty(cache, "__littleCoderAccounting", {
      value: accounting,
      writable: true,
      configurable: true,
      enumerable: false,
    });
  } catch {
    // Accounting is an optimization; a frozen global Map must not make
    // discovery or cache clearing throw.
  }
}

function storeAccounting(
  cache: OutlineCacheStore,
  accounting: OutlineCacheAccounting,
): void {
  accounting.size = cache.size;
  setAccounting(cache, accounting);
}

function invalidateAccounting(cache: OutlineCacheStore): void {
  // The public test/global cache is a plain Map. Direct set/delete/clear
  // calls must invalidate same-size replacements as well as size changes.
  Reflect.deleteProperty(cache, "__littleCoderAccounting");
}

function cacheSet(
  cache: OutlineCacheStore,
  path: string,
  entry: OutlineCacheEntry,
): void {
  // Bypass the instrumented public method; cachePut maintains accounting
  // explicitly and must not invalidate it after every internal LRU move.
  Map.prototype.set.call(cache, path, entry);
}

function cacheDelete(cache: OutlineCacheStore, path: string): void {
  Map.prototype.delete.call(cache, path);
}

function cacheClear(cache: OutlineCacheStore): void {
  Map.prototype.clear.call(cache);
}

function instrumentOutlineCacheStore(cache: OutlineCacheStore): void {
  if (cache.__littleCoderInstrumented) return;
  try {
    Object.defineProperties(cache, {
      __littleCoderInstrumented: {
        value: true,
        configurable: true,
        enumerable: false,
      },
      set: {
        value: function (
          this: OutlineCacheStore,
          path: string,
          entry: OutlineCacheEntry,
        ) {
          // Direct replacements are also LRU touches. Preserve Map's
          // return value while moving an existing key to most-recent.
          if (Map.prototype.has.call(this, path))
            Map.prototype.delete.call(this, path);
          const result = Map.prototype.set.call(this, path, entry);
          invalidateAccounting(this);
          return result;
        },
        configurable: true,
        writable: true,
      },
      delete: {
        value: function (this: OutlineCacheStore, path: string) {
          const result = Map.prototype.delete.call(this, path);
          invalidateAccounting(this);
          return result;
        },
        configurable: true,
        writable: true,
      },
      clear: {
        value: function (this: OutlineCacheStore) {
          Map.prototype.clear.call(this);
          invalidateAccounting(this);
        },
        configurable: true,
        writable: true,
      },
    });
  } catch {
    // A frozen/exotic global Map remains usable; accountingFor still
    // rebuilds when its size or entry metadata changes.
  }
}

function evictOldestOutline(
  cache: OutlineCacheStore,
  accounting: OutlineCacheAccounting,
): void {
  const next = cache.keys().next();
  if (next.done) return;
  const oldest = next.value;
  const entry = cache.get(oldest);
  if (entry) accounting.textChars -= entryTextChars(entry);
  cacheDelete(cache, oldest);
}

function enforceOutlineCacheBounds(cache: OutlineCacheStore): void {
  const accounting = accountingFor(cache);
  while (
    cache.size > 0 &&
    (cache.size > OUTLINE_CACHE_MAX ||
      accounting.textChars > SESSION_OUTLINE_CACHE_MAX_TEXT_CHARS)
  ) {
    evictOldestOutline(cache, accounting);
    storeAccounting(cache, accounting);
  }
}

function outlineCacheStore(): OutlineCacheStore {
  const g = globalThis as Record<string, unknown>;
  let store = g[OUTLINE_CACHE_GLOBAL_KEY] as OutlineCacheStore | undefined;
  if (!store || !(store instanceof Map)) {
    store = new Map();
    g[OUTLINE_CACHE_GLOBAL_KEY] = store;
  }
  instrumentOutlineCacheStore(store);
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
  const cache = outlineCacheStore();
  cacheClear(cache);
  setAccounting(cache, { size: 0, textChars: 0 });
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
  cacheDelete(cache, path);
  cacheSet(cache, path, hit);
  return true;
}

/**
 * Test hook (test-only): the same cachePut path the real parse seams use —
 * including the LRU overflow eviction — so tests can drive an overflow
 * deterministically without writing OUTLINE_CACHE_MAX+1 session files.
 * Exported directly so tests exercise the exact cachePut path. The optional
 * fourth argument is a raw-seed escape hatch for aggregate-budget fixtures.
 */
export const __outlineCachePutForTests = cachePut;

function cachePut(
  path: string,
  key: string | null,
  outline: SessionOutline,
  boundOutline = true,
): void {
  if (boundOutline) boundOutlineInPlace(outline);
  const cache = outlineCacheStore();
  // Instrumented Map mutations invalidate accounting; normal insertions
  // otherwise update it incrementally instead of rescanning the cache. Raw
  // test seeds opt out of bounding and therefore request a full reconciliation.
  const accounting = accountingFor(cache, !boundOutline);
  if (cache.has(path)) {
    // Re-put after a freshness-key change (file modified → re-parsed):
    // a plain Map.set would update the value IN PLACE, leaving the entry
    // at its stale recency position — delete + re-insert moves it to
    // most-recent, keeping Map iteration order == LRU recency order.
    const previous = cache.get(path);
    if (previous) accounting.textChars -= entryTextChars(previous);
    cacheDelete(cache, path);
  }
  // A caller can seed the exposed Map directly. Evict as many old entries
  // as necessary, rather than assuming it was exactly at capacity.
  while (cache.size >= OUTLINE_CACHE_MAX) {
    evictOldestOutline(cache, accounting);
    storeAccounting(cache, accounting);
  }
  let textChars = 0;
  for (const turn of outline.turns) textChars += retainedTextLength(turn.text);
  const entry: OutlineCacheEntry = { key: key ?? "missing", outline };
  // Keep the documented {key, outline} shape enumerable for existing cache
  // test hooks while storing the accounting metadata out of band.
  Object.defineProperty(entry, "textChars", {
    value: textChars,
    enumerable: false,
  });
  cacheSet(cache, path, entry);
  accounting.textChars += textChars;
  storeAccounting(cache, accounting);
  enforceOutlineCacheBounds(cache);
}

function cachedParseSessionFile(
  path: string,
  walkFreshnessKey?: string | null,
  knownSize?: number,
): SessionOutline | undefined {
  try {
    const cache = outlineCacheStore();
    const hit = cache.get(path);
    // Walk facts avoid a second stat on a miss. On a hit, use a fresh
    // target+link key so post-walk edits and symlink retargeting invalidate.
    const key = hit
      ? fileFreshnessKey(path)
      : walkFreshnessKey === undefined
        ? fileFreshnessKey(path)
        : walkFreshnessKey;
    if (hit && hit.key === key) {
      if (!outlineTextIsBounded(hit.outline)) {
        boundOutlineInPlace(hit.outline);
        invalidateAccounting(cache);
      }
      // Refresh recency (LRU): re-insert to move this entry to the
      // most-recent position. Same object, no copy.
      cacheDelete(cache, path);
      cacheSet(cache, path, hit);
      enforceOutlineCacheBounds(cache);
      return hit.outline;
    }
    const outline = parseSessionFileOutline(path, knownSize);
    if (outline) cachePut(path, key, outline);
    return outline;
  } catch {
    return undefined;
  }
}

async function cachedParseSessionFileAsync(
  path: string,
  walkFreshnessKey?: string | null,
  knownSize?: number,
): Promise<SessionOutline | undefined> {
  try {
    const cache = outlineCacheStore();
    const hit = cache.get(path);
    // Awaited target+link freshness on hits; no synchronous walk or
    // freshness scan is hidden on this hot path.
    let key =
      hit || walkFreshnessKey === undefined
        ? await fileFreshnessKeyAsync(path)
        : walkFreshnessKey;
    if (hit && hit.key === key) {
      // The first lstat may have been deferred while another writer changed
      // the file. Confirm once after the await before reusing the outline.
      const confirmedKey = await fileFreshnessKeyAsync(path);
      if (confirmedKey === key && cache.get(path) === hit) {
        if (!outlineTextIsBounded(hit.outline)) {
          boundOutlineInPlace(hit.outline);
          invalidateAccounting(cache);
        }
        cacheDelete(cache, path);
        cacheSet(cache, path, hit);
        enforceOutlineCacheBounds(cache);
        return hit.outline;
      }
      key = confirmedKey;
    }
    const outline = await parseSessionFileOutlineAsync(path, knownSize);
    if (outline) cachePut(path, key, outline);
    return outline;
  } catch {
    return undefined;
  }
}

type OutlineTextTrimState = { head: number; chars: number };

function trimOutlineText(
  turns: SessionTurn[],
  textTurnIndices: number[],
  state: OutlineTextTrimState,
): void {
  while (
    state.chars > SESSION_OUTLINE_TEXT_MAX_CHARS &&
    state.head < textTurnIndices.length
  ) {
    const oldIndex = textTurnIndices[state.head++];
    const oldText = turns[oldIndex].text;
    if (oldText) {
      turns[oldIndex].text = "";
      state.chars -= oldText.length;
    }
  }
}

/** Bound an outline seeded by an older loader or the public cache hook. */
function boundOutlineInPlace(outline: SessionOutline): void {
  if (outlineTextIsBounded(outline)) return;
  const textTurnIndices: number[] = [];
  const state: OutlineTextTrimState = { head: 0, chars: 0 };
  for (let i = 0; i < outline.turns.length; i++) {
    const turn = outline.turns[i];
    const text =
      typeof turn.text === "string" ? turn.text : String(turn.text ?? "");
    turn.text =
      text.length > SESSION_EVENT_TEXT_MAX_CHARS
        ? text.slice(0, SESSION_EVENT_TEXT_MAX_CHARS)
        : text;
    if (turn.text) {
      textTurnIndices.push(i);
      state.chars += turn.text.length;
    }
  }
  trimOutlineText(outline.turns, textTurnIndices, state);
  markOutlineTextBounded(outline);
}

/**
 * Turn normalization is shared by full transcript reads, cached outlines,
 * and paged reads. Paged reads normalize only the prefix needed for the
 * requested page plus one lookahead turn, keeping cursor and text semantics
 * identical without retaining a whole transcript merely to slice a page.
 */
function sessionTurnFromEvent(
  obj: RawSessionEvent,
  boundedOutline: boolean,
): SessionTurn | undefined {
  const role = obj.role || obj.message?.role || obj.type;
  const toolName = obj.toolName || obj.name || obj.tool?.name;
  const text = boundedOutline
    ? boundedEventText(obj)
    : eventText(obj).replace(/\s+/g, " ").trim();
  if (!role && !toolName && !text) return undefined;
  return {
    role: role || (toolName ? "tool" : "event"),
    toolName,
    text,
    timestamp: obj.timestamp || obj.time,
    cost: obj.cost ?? obj.usage?.cost ?? obj.message?.cost,
    provider: obj.provider ?? obj.modelProvider ?? obj.message?.provider,
    model: obj.model ?? obj.modelName ?? obj.message?.model,
  };
}

class SessionOutlineBuilder {
  readonly turns: SessionTurn[] = [];
  private readonly textTurnIndices: number[] = [];
  private readonly textTrimState: OutlineTextTrimState = { head: 0, chars: 0 };
  private cwd: string | undefined;
  private project: string | undefined;
  private date: string | undefined;

  constructor(
    private readonly path: string,
    private readonly boundedOutline: boolean,
  ) {}

  addLine(line: string): void {
    if (!line.trim()) return;
    let obj: RawSessionEvent | undefined;
    try {
      obj = JSON.parse(line) as RawSessionEvent;
    } catch {
      return;
    }
    if (!obj) return;
    this.cwd ||= obj.cwd || obj.projectCwd || obj.session?.cwd;
    this.project ||=
      obj.project ||
      obj.projectName ||
      (this.cwd ? this.cwd.split(/[\\/]/).pop() : undefined);
    this.date ||= obj.timestamp || obj.time || obj.createdAt;
    const turn = sessionTurnFromEvent(obj, this.boundedOutline);
    if (!turn) return;
    this.turns.push(turn);
    if (this.boundedOutline && turn.text.length > 0) {
      this.textTurnIndices.push(this.turns.length - 1);
      this.textTrimState.chars += turn.text.length;
      trimOutlineText(this.turns, this.textTurnIndices, this.textTrimState);
      // Reclaim the queue's consumed prefix occasionally without doing a
      // splice for every trimmed event.
      if (
        this.textTrimState.head >= 1024 &&
        this.textTrimState.head * 2 >= this.textTurnIndices.length
      ) {
        this.textTurnIndices.splice(0, this.textTrimState.head);
        this.textTrimState.head = 0;
      }
    }
  }

  finish(): SessionOutline {
    const outline: SessionOutline = {
      id: relative(agentDir(), this.path).replace(/\.jsonl$/, ""),
      path: this.path,
      cwd: this.cwd,
      project: this.project,
      date: this.date,
      turns: this.turns,
    };
    if (this.boundedOutline) markOutlineTextBounded(outline);
    return outline;
  }
}

function parseSessionContent(
  content: string,
  path: string,
  boundedOutline: boolean,
): SessionOutline | undefined {
  try {
    const builder = new SessionOutlineBuilder(path, boundedOutline);
    // Scan JSONL lines in place rather than content.split("\n"), which
    // allocates an array containing every complete session line.
    let lineStart = 0;
    while (lineStart <= content.length) {
      const newline = content.indexOf("\n", lineStart);
      const lineEnd = newline < 0 ? content.length : newline;
      builder.addLine(content.slice(lineStart, lineEnd));
      if (newline < 0) break;
      lineStart = newline + 1;
    }
    return builder.finish();
  } catch {
    return undefined;
  }
}

// Small files retain the single-read fast path (and its existing fs test
// seam). Large JSONL files are decoded incrementally, so discovery never
// has to materialize the complete file as one string. The paged APIs below
// always use these readers, regardless of file size.
const JSONL_STREAM_CHUNK_BYTES = 64 * 1024;
const JSONL_STREAM_MIN_BYTES = 128 * 1024;

/**
 * Byte-level JSONL splitter. Newline is ASCII, so it is safe to split before
 * UTF-8 decoding. Partial records are retained as chunks and joined only when
 * their newline arrives; this avoids both whole-file reads and quadratic
 * string/buffer copying for a single multi-megabyte record.
 */
class JsonlLineSplitter {
  private parts: Buffer[] = [];
  private pendingBytes = 0;

  *feed(chunk: Buffer): Generator<string> {
    let start = 0;
    while (true) {
      const newline = chunk.indexOf(0x0a, start);
      if (newline < 0) break;
      const segment = chunk.subarray(start, newline);
      if (this.parts.length === 0) {
        yield segment.toString("utf8");
      } else {
        const line = Buffer.concat(
          [...this.parts, segment],
          this.pendingBytes + segment.length,
        );
        this.parts = [];
        this.pendingBytes = 0;
        yield line.toString("utf8");
      }
      start = newline + 1;
    }
    if (start < chunk.length) {
      // The read buffer is reused, so retain an owned copy of the tail.
      const tail = Buffer.from(chunk.subarray(start));
      this.parts.push(tail);
      this.pendingBytes += tail.length;
    }
  }

  finish(): string | undefined {
    if (this.pendingBytes === 0) return undefined;
    const line = Buffer.concat(this.parts, this.pendingBytes).toString("utf8");
    this.parts = [];
    this.pendingBytes = 0;
    return line;
  }
}

function* streamJsonlLinesSync(path: string): Generator<string> {
  const fd = openSync(path, "r");
  const splitter = new JsonlLineSplitter();
  const buffer = Buffer.alloc(JSONL_STREAM_CHUNK_BYTES);
  let position = 0;
  try {
    while (true) {
      const bytesRead = readSync(fd, buffer, 0, buffer.length, position);
      if (bytesRead === 0) break;
      position += bytesRead;
      for (const line of splitter.feed(buffer.subarray(0, bytesRead)))
        yield line;
    }
    const finalLine = splitter.finish();
    if (finalLine !== undefined) yield finalLine;
  } finally {
    closeSync(fd);
  }
}

async function* streamJsonlLinesAsync(path: string): AsyncGenerator<string> {
  const handle = await open(path, "r");
  const splitter = new JsonlLineSplitter();
  const buffer = Buffer.alloc(JSONL_STREAM_CHUNK_BYTES);
  let position = 0;
  try {
    while (true) {
      const { bytesRead } = await handle.read(
        buffer,
        0,
        buffer.length,
        position,
      );
      if (bytesRead === 0) break;
      position += bytesRead;
      for (const line of splitter.feed(buffer.subarray(0, bytesRead)))
        yield line;
    }
    const finalLine = splitter.finish();
    if (finalLine !== undefined) yield finalLine;
  } finally {
    await handle.close();
  }
}

function parseSessionFileStreaming(
  path: string,
  boundedOutline: boolean,
): SessionOutline | undefined {
  const builder = new SessionOutlineBuilder(path, boundedOutline);
  for (const line of streamJsonlLinesSync(path)) builder.addLine(line);
  return builder.finish();
}

async function parseSessionFileStreamingAsync(
  path: string,
  boundedOutline: boolean,
): Promise<SessionOutline | undefined> {
  const builder = new SessionOutlineBuilder(path, boundedOutline);
  for await (const line of streamJsonlLinesAsync(path)) builder.addLine(line);
  return builder.finish();
}

export function parseSessionFile(path: string): SessionOutline | undefined {
  try {
    // Public transcript reads retain complete event text. Large files are
    // streamed line-by-line; small files keep the original readFileSync seam.
    let size: number | undefined;
    try {
      size = statSync(path).size;
    } catch {
      // Preserve the old readFileSync seam for mocked/unusual filesystems.
    }
    if (size !== undefined && size >= JSONL_STREAM_MIN_BYTES)
      return parseSessionFileStreaming(path, false);
    return parseSessionContent(readFileSync(path, "utf-8"), path, false);
  } catch {
    return undefined;
  }
}

function parseSessionFileOutline(
  path: string,
  knownSize?: number,
): SessionOutline | undefined {
  try {
    let size = knownSize;
    if (size === undefined) {
      try {
        size = statSync(path).size;
      } catch {
        // Fall through to the legacy read path.
      }
    }
    if (size !== undefined && size >= JSONL_STREAM_MIN_BYTES)
      return parseSessionFileStreaming(path, true);
    return parseSessionContent(readFileSync(path, "utf-8"), path, true);
  } catch {
    return undefined;
  }
}

async function parseSessionFileOutlineAsync(
  path: string,
  knownSize?: number,
): Promise<SessionOutline | undefined> {
  try {
    let size = knownSize;
    if (size === undefined) {
      try {
        size = (await stat(path)).size;
      } catch {
        // Fall through to the legacy read path.
      }
    }
    if (size !== undefined && size >= JSONL_STREAM_MIN_BYTES)
      return await parseSessionFileStreamingAsync(path, true);
    const content = await readFile(path, "utf-8");
    return parseSessionContent(content, path, true);
  } catch {
    return undefined;
  }
}

export interface SessionTurnPage {
  turns: SessionTurn[];
  /** Cursor for the following page, or null at the end of the transcript. */
  next: number | null;
}

function turnIsVisible(turn: SessionTurn, includeToolOutput: boolean): boolean {
  return (
    includeToolOutput ||
    (!turn.toolName && turn.role !== "tool" && turn.role !== "tool_result")
  );
}

/** Incremental page collector. It stops at the first lookahead turn. */
class SessionPageCollector {
  readonly turns: SessionTurn[] = [];
  next: number | null = null;
  private visibleIndex = 0;
  private finished = false;

  constructor(
    private readonly start: number,
    private readonly count: number,
    private readonly includeToolOutput: boolean,
  ) {}

  /** Returns false when the caller should stop reading the JSONL stream. */
  addLine(line: string): boolean {
    if (this.finished || !line.trim()) return !this.finished;
    let obj: RawSessionEvent | undefined;
    try {
      obj = JSON.parse(line) as RawSessionEvent;
    } catch {
      return true;
    }
    if (!obj) return true;
    // Normalize at full fidelity even for skipped prefix turns. A bounded
    // preview can disagree with the old parser for a huge string with more
    // than 4 KiB of leading whitespace; those turns still occupy cursors.
    const turn = sessionTurnFromEvent(obj, false);
    if (!turn || !turnIsVisible(turn, this.includeToolOutput)) return true;
    const index = this.visibleIndex++;
    const pageEnd = this.start + this.count;
    if (index >= pageEnd) {
      this.next = pageEnd;
      this.finished = true;
      return false;
    }
    if (index >= this.start) this.turns.push(turn);
    return true;
  }

  result(): SessionTurnPage {
    return { turns: this.turns, next: this.next };
  }
}

/**
 * Read one visible-turn page without parsing the remainder of a JSONL file.
 * The first turn after the requested page is used only as a lookahead to
 * calculate `next`; it is not included in `turns`.
 */
export function readSessionTurnPage(
  path: string,
  start = 0,
  count = 8,
  includeToolOutput = false,
): SessionTurnPage | undefined {
  try {
    const collector = new SessionPageCollector(start, count, includeToolOutput);
    for (const line of streamJsonlLinesSync(path)) {
      if (!collector.addLine(line)) break;
    }
    return collector.result();
  } catch {
    return undefined;
  }
}

export async function readSessionTurnPageAsync(
  path: string,
  start = 0,
  count = 8,
  includeToolOutput = false,
): Promise<SessionTurnPage | undefined> {
  try {
    const collector = new SessionPageCollector(start, count, includeToolOutput);
    for await (const line of streamJsonlLinesAsync(path)) {
      if (!collector.addLine(line)) break;
    }
    return collector.result();
  } catch {
    return undefined;
  }
}

// Descriptive aliases for callers that think in terms of parsing a session
// page rather than reading turns directly.
export const parseSessionFilePage = readSessionTurnPage;
export const parseSessionFilePageAsync = readSessionTurnPageAsync;

function sessionIdForPath(path: string): string {
  return relative(agentDir(), path).replace(/\.jsonl$/, "");
}

function sessionPathMatches(path: string, session: string): boolean {
  const id = sessionIdForPath(path);
  return id === session || path === session || id.endsWith(session);
}

/** Locate a session by the same id/path/suffix rules as breadcrumbs_read. */
export function resolveSessionFile(
  session: string,
  base?: string,
): string | undefined {
  try {
    const root = base ?? agentDir();
    const matches = walkJsonl(root)
      .map((info) => info.path)
      .filter((path) => sessionPathMatches(path, session));
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) {
      // The old discovery path sorted by outline date before applying the
      // suffix match. Preserve that tie-break without paying for discovery
      // in the usual unique-match case.
      return discoverSessions(base).find((sessionOutline) =>
        matches.includes(sessionOutline.path),
      )?.path;
    }
  } catch {}
  return undefined;
}

export async function resolveSessionFileAsync(
  session: string,
  base?: string,
): Promise<string | undefined> {
  try {
    const root = base ?? agentDir();
    const matches = (await walkJsonlAsync(root))
      .map((info) => info.path)
      .filter((path) => sessionPathMatches(path, session));
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) {
      const sessions = await discoverSessionsAsync(base);
      return sessions.find((sessionOutline) =>
        matches.includes(sessionOutline.path),
      )?.path;
    }
  } catch {}
  return undefined;
}

function outlineDateForSort(session: SessionOutline): string {
  return typeof session.date === "string" ? session.date : "";
}

export function discoverSessions(base?: string): SessionOutline[] {
  try {
    const root = base ?? agentDir();
    return walkJsonl(root)
      .map((info) =>
        cachedParseSessionFile(info.path, infoFreshnessKey(info), info.size),
      )
      .filter((x): x is SessionOutline => !!x)
      .sort((a, b) =>
        outlineDateForSort(b).localeCompare(outlineDateForSort(a)),
      );
  } catch {
    return [];
  }
}

export async function discoverSessionsAsync(
  base?: string,
): Promise<SessionOutline[]> {
  try {
    const root = base ?? agentDir();
    const files = await walkJsonlAsync(root);
    const results: Array<SessionOutline | undefined> = new Array(files.length);
    let nextIndex = 0;
    const worker = async (): Promise<void> => {
      while (nextIndex < files.length) {
        const index = nextIndex++;
        const info = files[index];
        try {
          results[index] = await cachedParseSessionFileAsync(
            info.path,
            infoFreshnessKey(info),
            info.size,
          );
        } catch {
          results[index] = undefined;
        }
      }
    };
    await Promise.all(
      Array.from(
        { length: Math.min(ASYNC_SESSION_READ_CONCURRENCY, files.length) },
        () => worker(),
      ),
    );
    return results
      .filter((x): x is SessionOutline => !!x)
      .sort((a, b) =>
        outlineDateForSort(b).localeCompare(outlineDateForSort(a)),
      );
  } catch {
    return [];
  }
}

export function outlineText(session: SessionOutline, maxTurns = 8): string {
  const count = Math.trunc(maxTurns);
  if (!Number.isFinite(maxTurns) || count <= 0) {
    // Preserve Array.slice's historical edge semantics for zero/negative,
    // fractional-below-one, and infinite limits.
    return session.turns
      .filter((t) => t.text && t.role !== "tool_result")
      .slice(-maxTurns)
      .map(
        (t) =>
          `${t.role}${t.toolName ? `:${t.toolName}` : ""}: ${t.text.slice(0, 300)}`,
      )
      .join("\n");
  }
  // Select from the end without allocating a filtered copy of every turn.
  // The selected array is bounded by maxTurns in normal callers.
  const selected: SessionTurn[] = [];
  for (
    let i = session.turns.length - 1;
    i >= 0 && selected.length < count;
    i--
  ) {
    const turn = session.turns[i];
    if (turn.text && turn.role !== "tool_result") selected.push(turn);
  }
  selected.reverse();
  return selected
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
  const project =
    typeof session.project === "string" ? session.project.toLowerCase() : "";
  const sessionCwd =
    typeof session.cwd === "string" ? session.cwd.toLowerCase() : "";
  for (const term of terms) {
    if (project.includes(term)) score += 3;
    if (sessionCwd.includes(term)) score += term.includes("/") ? 4 : 2;
  }
  // Score turns in place. This preserves the one-lowercase-per-turn work
  // without allocating a second array of turn/boost records.
  for (const turn of session.turns) {
    const text =
      typeof turn.text === "string" ? turn.text : String(turn.text ?? "");
    const lower = text.toLowerCase();
    const pathBoost = /(?:^|[\s"'`])(?:\.?\.?\/)?[\w.-]+(?:\/[\w.-]+)+/.test(
      text,
    )
      ? 1.5
      : 1;
    const roleBoost = turn.role === "user" ? 3 : turn.role === "tool" ? 1.5 : 1;
    for (const term of terms) {
      const hits = Math.min(termFrequency(lower, term), 5);
      if (hits === 0) continue;
      // Keep malformed JSON fail-soft and avoid lowercasing tool names for
      // turns that cannot match any query term.
      const lowerToolName =
        typeof turn.toolName === "string"
          ? turn.toolName.toLowerCase()
          : undefined;
      const toolBoost = lowerToolName?.includes(term) ? 2 : 1;
      score += hits * roleBoost * pathBoost * toolBoost;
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
