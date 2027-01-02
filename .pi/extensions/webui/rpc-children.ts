// RPC child manager (P3) — spawns and drives headless `little-coder --mode rpc`
// children over their stdio, per plans/webui-implementation-plan-v2.md §2.
//
//   spawn  → spawn the launcher with `--mode rpc` (cwd = an allow-listed dir),
//            track the child by its pid, capture sessionFile via get_state.
//   resume → spawn `--mode rpc --session <file>` (file under that cwd's session
//            dir, and the cwd allow-listed) — "the dead row" path.
//   close  → end the child's stdin (pi's RPC mode treats EOF as a graceful
//            shutdown) + a kill fallback.
//
// Dead-child diagnostics: when a child exits (crash, kill, clean close) its
// record is RETAINED in the manager's map with status "dead" + exitCode /
// exitSignal / stderrTail, so the `children` op (and the browser's dead-row
// UI) can surface WHY it died. The store is capped at MAX_CHILD_RECORDS:
// when over the cap the OLDEST dead record is evicted first; live records
// are never evicted. A new spawn and every exit run the eviction pass.
//
// The conversation of a live child is rendered through the SAME session tailer
// as terminal members (the child self-registers as a web-rpc member reporting
// its sessionFile) — RPC message events are NOT separately relayed here in v1.
//
// This module is a thin, stdio-only client. It never reads/writes the session
// file and never imports the (jiti-only) extension runtime.

import { spawn, type ChildProcess } from "node:child_process";
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  openSync,
  realpathSync,
  statSync,
} from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ensureSpawnDir,
  expandHome,
  isAllowedDir,
  sessionDirForCwd,
} from "../_shared/webui-state.mjs";
import { pidAlive } from "../_shared/concurrency.mjs";
import { buildPalette, type SlashPaletteEntry } from "./slash-palette.ts";

/** A session file entry for the resume picker (matches listSessionsForCwd). */
export interface SessionFileMeta {
  path: string;
  mtimeMs: number;
  name: string | null;
}

const HERE = dirname(fileURLToPath(import.meta.url));
// .pi/extensions/webui → <pkgRoot>/bin/little-coder.mjs
const DEFAULT_LAUNCHER = join(
  HERE,
  "..",
  "..",
  "..",
  "bin",
  "little-coder.mjs",
);

export type ChildStatus = "starting" | "ready" | "closing" | "dead";

export interface RpcChildRecord {
  id: number;
  pid: number;
  /**
   * The pi-runtime GRANDCHILD pid (the process the launcher drives), joined
   * from the fleet via noteRuntimePid (exact child-id match, B6). Null
   * until the child's own extension self-registers it. Only meaningful
   * while the launcher is alive.
   */
  runtimePid: number | null;
  cwd: string;
  sessionFile: string | null;
  /** Cached current session identity (additive; older managers may omit). */
  sessionId?: string | null;
  /** Incremented whenever a session-changing command invalidates the cache. */
  sessionRevision?: number;
  /** True after closeChild requested closure (dead is also confirmed). */
  closed?: boolean;
  status: ChildStatus;
  createdAt: number;
  /**
   * Epoch ms when the child was marked dead. Dead records are RETAINED in
   * the manager's store (see MAX_CHILD_RECORDS) so the `children` op can
   * surface their diagnostics (exitCode/exitSignal/stderrTail) — this
   * timestamp is the eviction ordering key (oldest dead evicted first).
   */
  deadAt?: number;
  /**
   * Count of unanswered extension_ui_requests (B8) — the browser shows a
   * badge for children whose UI dialog has no pending answer.
   */
  pendingExt: number;
  /**
   * Exit code of the child's launcher process (only when dead). null on a
   * dead record means the process NEVER ran — a spawn failure (ENOENT on
   * the launcher, no pid, failed handshake): the `error` event marks the
   * record dead without an `exit` event, so both codes stay null. The
   * browser's dead-row UI renders that as a bare "dead" row (no code
   * suffix); the stderr tail still carries the post-mortem when present.
   */
  exitCode?: number | null;
  /**
   * True once the child process has exited (only when dead). A spawn
   * failure is also "dead" (see exitCode) — with null exit diagnostics.
   */
  exited?: boolean;
  /**
   * Rolling stderr tail (last ~4 KB) — only included when the child is
   * dead, the exit was non-zero (a signal kill counts), AND the tail is
   * non-empty. A clean exit's stderr is just launcher phase marks (noise),
   * and keeping the field absent keeps the `children` payload small.
   */
  stderrTail?: string;
  /**
   * Termination signal of the child's launcher process ("SIGKILL" from the
   * stdout-flood cap / kill escalation, "SIGTERM" from close, …). null when
   * the child exited with a code (only when dead). Completes the exit
   * diagnostics alongside exitCode — the browser's dead-row UI can show
   * "killed by SIGKILL (stdout flood)" instead of a bare null.
   */
  exitSignal?: NodeJS.Signals | null;
}

/** `get_state` response data (subset used here). */
export interface RpcStateData {
  sessionFile?: string;
  sessionId?: string;
}

export interface SpawnChildOpts {
  cwd: string;
  initialPrompt?: string;
  model?: { provider: string; id: string };
  thinking?: string;
}

export interface ResumeChildOpts {
  cwd: string;
  sessionFile: string;
}

/** A pending extension_ui_request forwarded from a child to the browser. */
export interface PendingExtRequest {
  id: string;
  method: string;
  [key: string]: unknown;
}

/**
 * A pending extension_ui_request plus its B8 auto-cancel timer. A child
 * whose dashboard pane is closed has no one to answer, so each request
 * carries an UNREF'd timeout that auto-cancels it (the child's agent
 * continues) instead of sitting in the map forever.
 */
export interface ExtRequestEntry {
  req: PendingExtRequest;
  /** Auto-cancel timer; null when no timeout is armed (unit fakes). */
  timer: NodeJS.Timeout | null;
}

/**
 * Default auto-cancel timeout for an unanswered extension_ui_request (ms).
 * A child whose dashboard pane is closed has no one to answer its UI
 * request; after 5 minutes it is auto-cancelled (a `cancelled: true`
 * response line — exactly the shape pi's RPC dialogs treat as a user
 * cancel) so the child's agent continues (B8).
 */
const EXT_REQUEST_TIMEOUT_MS = 300_000;

/**
 * Cap on the child record store (live + dead). A dead child's diagnostics
 * must SURVIVE its exit so the `children` op can show the "dead (code N)"
 * row with its stderr tail — but a spawn storm must not grow the store
 * without bound. When the cap is hit, the OLDEST dead record is evicted
 * first; live records are never evicted. A new spawn and every exit run
 * the eviction pass (see evictDeadRecords).
 */
export const MAX_CHILD_RECORDS = 32;

/** Maximum number of non-dead children admitted at once. Keeping this
 * separate from the post-mortem history cap makes the backpressure rule
 * explicit: starting/ready/closing all consume an admission slot. */
export const MAX_LIVE_CHILDREN = MAX_CHILD_RECORDS;

/**
 * Evict dead child records until `children.size <= max`, oldest first
 * (by deadAt, then createdAt, then id). LIVE records (starting/ready/
 * closing) are never evicted — the cap only bounds retained post-mortems.
 * Pure: mutates the map in place; no timers, no fs. Exported so the
 * eviction order is unit-testable without spawning real children.
 * @param children the manager's id → child map
 * @param max the store cap (MAX_CHILD_RECORDS by default)
 */
export function evictDeadRecords(
  children: Map<
    number,
    {
      id: number;
      status: ChildStatus;
      createdAt: number;
      deadAt?: number | null;
    }
  >,
  max: number,
): void {
  if (children.size <= max) return;
  const dead = [...children.values()]
    .filter((c) => c.status === "dead")
    .sort(
      (a, b) =>
        (a.deadAt ?? 0) - (b.deadAt ?? 0) ||
        a.createdAt - b.createdAt ||
        a.id - b.id,
    );
  for (const c of dead) {
    if (children.size <= max) return;
    children.delete(c.id);
  }
}

export interface RpcChildManagerOpts {
  listAllowedDirs?: () => string[];
  /**
   * Session-listing for the resume picker. May be SYNC or ASYNC: the real
   * wiring passes the fs/promises-backed listSessionsForCwd, and the RPC
   * dispatch below awaits it so the capped I/O never blocks the owner
   * event loop (sync fakes are still accepted by the await).
   */
  listSessionsForCwd?: (
    cwd: string,
  ) => SessionFileMeta[] | Promise<SessionFileMeta[]>;
  execPath?: string;
  launcherPath?: string;
  env?: Record<string, string | undefined>;
  /** Per-command response timeout (ms). Default 60_000. */
  commandTimeoutMs?: number;
  /**
   * B8: auto-cancel timeout for an unanswered extension_ui_request (ms).
   * Default EXT_REQUEST_TIMEOUT_MS (5 min). Inject smaller values in tests.
   */
  extRequestTimeoutMs?: number;
  /**
   * Dead-history/record-store cap. Default MAX_CHILD_RECORDS (32); the
   * oldest dead record is evicted first when the cap is hit (live records
   * are never evicted and have their own admission cap below). Inject
   * smaller values in tests.
   */
  maxRecords?: number;
  /** Maximum live (starting/ready/closing) children. Defaults to
   * MAX_LIVE_CHILDREN (32), independently of maxRecords; dead history remains
   * bounded by maxRecords. */
  maxLiveChildren?: number;
  /** Freshness backstop for cached entry snapshots (default 30 s). Entry
   * events, session commands, and session-file changes invalidate sooner. */
  entriesCacheTtlMs?: number;
  onChildExit?: (rec: RpcChildRecord) => void;
  /**
   * The owner's per-process instance token. Passed to spawned children via
   * LITTLE_CODER_OWNER_TOKEN so a child's owner-liveness check can tell
   * "my owner renewed late" from "my owner's pid was recycled by ANOTHER
   * little-coder instance" (pid match alone cannot see it — see the
   * instance-token rule in _shared/webui-state.mjs). Absent for children
   * spawned by legacy owners: the check falls back to the pid-only rule.
   */
  ownerToken?: string;
}

interface Child {
  id: number;
  proc: ChildProcess;
  pid: number;
  /** pi-runtime grandchild pid (joined via noteRuntimePid); null until known. */
  runtimePid: number | null;
  cwd: string;
  sessionFile: string | null;
  /** Last session id returned by get_state, and its revision-generation. */
  sessionId: string | null;
  sessionIdAt: number;
  sessionIdPromise: Promise<unknown> | null;
  sessionRevision: number;
  status: ChildStatus;
  createdAt: number;
  /** Epoch ms when marked dead (null while alive); eviction ordering key. */
  deadAt: number | null;
  cmdSeq: number;
  pending: Map<
    string,
    {
      resolve: (d: unknown) => void;
      reject: (e: Error) => void;
      timer: NodeJS.Timeout;
    }
  >;
  extRequests: Map<string, ExtRequestEntry>;
  /** Raw byte buffer (see ChildStdoutState.outBuf); length is bytes. */
  outBuf: Buffer;
  /** Set after the first stdout overflow; later chunks are ignored. */
  stdoutOverflow: boolean;
  entriesCacheTtlMs?: number;
  closed: boolean;
  exitNotified: boolean;
  /** B8: ms until an unanswered extension_ui_request auto-cancels. */
  extRequestTimeoutMs: number;
  /** B8: writes the auto-cancel line (closed/dead-aware, manager-provided). */
  onExtRequestCancel: (reqId: string) => void;
  /**
   * Rolling stderr tail (last ~STDERR_TAIL_MAX chars). A per-chunk UTF-8
   * decode can in theory mangle a multibyte sequence split across chunk
   * boundaries — acceptable for a diagnostic tail.
   */
  stderrBuf: string;
  /** Exit code of the child's launcher process (null while alive). */
  exitCode: number | null;
  /** Termination signal (null when the child exited with a code). */
  exitSignal: NodeJS.Signals | null;
}

export interface RpcChildManager {
  spawnChild(
    opts: SpawnChildOpts,
  ): Promise<{ id: number; pid: number; sessionFile: string | null }>;
  resumeChild(
    opts: ResumeChildOpts,
  ): Promise<{ id: number; pid: number; sessionFile: string | null }>;
  prompt(
    id: number,
    message: string,
    behavior?: "steer" | "followUp",
  ): Promise<unknown>;
  steer(id: number, message: string): Promise<unknown>;
  followUp(id: number, message: string): Promise<unknown>;
  abort(id: number): Promise<unknown>;
  abortBash(id: number): Promise<unknown>;
  compact(id: number, customInstructions?: string): Promise<unknown>;
  setModel(id: number, provider: string, modelId: string): Promise<unknown>;
  cycleModel(id: number): Promise<unknown>;
  setThinkingLevel(id: number, level: string): Promise<unknown>;
  newSession(id: number, parentSession?: string): Promise<unknown>;
  switchSession(id: number, sessionPath: string): Promise<unknown>;
  fork(id: number, entryId: string): Promise<unknown>;
  clone(id: number): Promise<unknown>;
  exportHtml(id: number, outputPath?: string): Promise<unknown>;
  getEntries(id: number, since?: string): Promise<unknown>;
  getTree(id: number): Promise<unknown>;
  getSessionStats(id: number): Promise<unknown>;
  setSessionName(id: number, name: string): Promise<unknown>;
  getSessionId(id: number): Promise<unknown>;
  /** Forget the cached session identity after a session replacement. */
  invalidateSessionId?(id: number): void;
  getCommands(id: number): Promise<SlashPaletteEntry[]>;
  pendingExtRequests(id: number): PendingExtRequest[];
  /**
   * Forward a browser response to the child for the pending
   * extension_ui_request with `reqId`. Returns false (→ the server's 400
   * "no such web-UI child or request") when the child is unknown /
   * closed / dead OR when `reqId` matches no pending request — the line
   * is then NOT written (junk responses are pure noise on the child's
   * stdin).
   */
  respondExtension(
    id: number,
    reqId: string,
    response: Record<string, unknown>,
  ): boolean;
  closeChild(id: number): boolean;
  /**
   * B6: register the pi-runtime GRANDCHILD pid for the manager child with
   * the UNIQUE id `childId` (first registration wins; exact child-id
   * match — no realpath, no cwd). `childId === null` is a documented
   * no-op: mixed-version children without a webChildId are not joinable.
   */
  noteRuntimePid(childId: number | null, runtimePid: number): void;
  listChildren(): RpcChildRecord[];
  listAllowedDirs(): string[];
  /**
   * Resume-picker session listing. Async-capable (returns a Promise when
   * the wired listSessionsForCwd is async — the server's "sessions" RPC
   * awaits it); sync implementations stay accepted.
   */
  listSessions(cwd: string): SessionFileMeta[] | Promise<SessionFileMeta[]>;
  close(): void;
}

/**
 * Hard cap on a child's un-consumed stdout buffer (BYTES — outBuf is a
 * raw byte buffer, and `outBuf.length` is literally bytes). A well-behaved
 * RPC child emits newline-delimited JSONL, so outBuf only ever holds the
 * current partial line — the cap therefore bounds the RESIDUAL partial
 * line, not the total size of a chunk containing many small lines. A runaway
 * / broken-protocol child spewing non-newline bytes would otherwise grow the
 * OWNER's memory without bound — feedStdout kills the child once the residual
 * buffer exceeds this cap. Complete JSONL lines are checked too, so a single
 * oversized line cannot bypass the cap by arriving with a newline.
 */
export const STDOUT_BUF_MAX = 1_048_576;

/**
 * Rolling per-child stderr tail kept for post-mortem diagnostics (~4 KB).
 * A spawn failure is otherwise invisible — pi RPC exits 1 at startup on
 * extension load errors / an unresolvable model, and the child's stderr is
 * the only trace. Capped: a chatty launcher must not grow the owner.
 */
export const STDERR_TAIL_MAX = 4096;

/**
 * The slice of a Child that the stdout path (feedStdout / handleStdoutLine /
 * rejectAllPending) actually touches. Exported so the buffer cap is
 * directly unit-testable with a minimal fake record (no real child needed).
 */
export interface ChildStdoutState {
  /** Raw byte buffer — decode happens ONLY at line boundaries, so a
   *  multibyte UTF-8 sequence straddling a chunk boundary is always
   *  complete when decoded (no U+FFFD corruption). Length is bytes. */
  outBuf: Buffer;
  pending: Map<
    string,
    {
      resolve: (d: unknown) => void;
      reject: (e: Error) => void;
      timer: NodeJS.Timeout;
    }
  >;
  extRequests: Map<string, ExtRequestEntry>;
  proc: { kill: (signal?: NodeJS.Signals | number) => boolean };
  /** B8: ms until an unanswered ext request auto-cancels (omit → no timer). */
  extRequestTimeoutMs?: number;
  /** B8: writes the auto-cancel line to the child's stdin (manager-provided). */
  onExtRequestCancel?: (reqId: string) => void;
  /** Internal latch set by feedStdout after the first overflow. */
  stdoutOverflow?: boolean;
  /** Optional cache seams used by the manager; unit fakes may omit them. */
  sessionFile?: string | null;
  cwd?: string;
  entriesCacheTtlMs?: number;
}

/**
 * Per-child entry snapshot cache. The RPC child still owns the session, but
 * repeated browser polls should not make the owner retain/copy a full
 * transcript for every cursor. A successful response is cached only when it
 * is small; every response with a terminal entry ID also derives a tiny
 * empty-suffix response for that cursor. Thus the next idle poll is answered
 * locally, while a new entry/event invalidates the suffix and causes the
 * ordinary delta RPC. The weak map keeps this bookkeeping out of the public
 * ChildStdoutState test seam and lets it disappear with the child.
 */
interface EntriesCacheEntry {
  value: unknown;
  at: number;
  fileKey: string | null;
  bytes: number;
}
interface EntriesInflightEntry {
  promise: Promise<unknown>;
  /** File identity sampled when this RPC started. */
  fileKey: string | null;
}
interface EntriesCacheState {
  generation: number;
  entries: Map<string, EntriesCacheEntry>;
  inflight: Map<string, EntriesInflightEntry>;
  bytes: number;
}
const entriesCacheStates = new WeakMap<ChildStdoutState, EntriesCacheState>();
const ENTRIES_CACHE_TTL_MS = 30_000;
const ENTRIES_CACHE_MAX = 64;
const ENTRIES_CACHE_BYTES_MAX = 256 * 1024;
const ENTRIES_CACHE_INFLIGHT_MAX = 64;
const ENTRIES_CACHE_ENTRIES_MAX = 256;
const ENTRIES_CACHE_CURSOR_MAX = 4096;

function entriesCacheState(c: ChildStdoutState): EntriesCacheState {
  let state = entriesCacheStates.get(c);
  if (!state) {
    state = {
      generation: 0,
      entries: new Map(),
      inflight: new Map(),
      bytes: 0,
    };
    entriesCacheStates.set(c, state);
  }
  return state;
}

/** Invalidate both cached values and the generation of late RPC replies. */
function invalidateEntriesCache(c: ChildStdoutState): void {
  const state = entriesCacheStates.get(c);
  if (!state) return;
  state.generation += 1;
  state.entries.clear();
  state.inflight.clear();
  state.bytes = 0;
}

function entriesCacheKey(since: string | undefined): string {
  return since ? `since:${since}` : "full";
}

const ENTRY_READ_COMMANDS = new Set([
  "get_entries",
  "get_state",
  "get_session_stats",
  "get_commands",
  "get_tree",
]);

function commandMayChangeEntries(cmd: Record<string, unknown>): boolean {
  return !ENTRY_READ_COMMANDS.has(String(cmd.type));
}

function entriesCacheTtl(c: ChildStdoutState): number {
  const injected = c.entriesCacheTtlMs;
  return typeof injected === "number" && injected >= 0
    ? injected
    : ENTRIES_CACHE_TTL_MS;
}

/** O(1) freshness check for the persisted session file. Events cover
 * in-memory appends; mtime/size/ctime/inode cover a flushed or replaced file. */
function entriesSessionFileKey(c: ChildStdoutState): string | null {
  if (typeof c.sessionFile !== "string" || c.sessionFile.length === 0)
    return null;
  try {
    const st = statSync(resolve(c.cwd ?? process.cwd(), c.sessionFile));
    return `${st.mtimeMs}:${st.size}:${st.ctimeMs}:${st.ino}`;
  } catch {
    return null;
  }
}

function entriesArray(value: unknown): unknown[] | null {
  if (Array.isArray(value)) return value;
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  if (Array.isArray(record.entries)) return record.entries;
  if (Array.isArray(record.messages)) return record.messages;
  return null;
}

/** Preserve the RPC response envelope while replacing only its entry list. */
function emptyEntriesResult(value: unknown): unknown | null {
  if (Array.isArray(value)) return [];
  if (typeof value !== "object" || value === null) return null;
  const out = { ...(value as Record<string, unknown>) };
  let found = false;
  if (Array.isArray(out.entries)) {
    out.entries = [];
    found = true;
  }
  if (Array.isArray(out.messages)) {
    out.messages = [];
    found = true;
  }
  return found ? out : null;
}

function entriesResultBytes(value: unknown): number {
  try {
    return JSON.stringify(value)?.length ?? 0;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

function putEntriesCache(
  state: EntriesCacheState,
  generation: number,
  key: string,
  value: unknown,
  fileKey: string | null,
): void {
  if (generation !== state.generation) return;
  const entries = entriesArray(value);
  if (entries && entries.length > ENTRIES_CACHE_ENTRIES_MAX) return;
  const bytes = entriesResultBytes(value);
  if (bytes > ENTRIES_CACHE_BYTES_MAX) return;
  // Map insertion order is the small LRU/FIFO bound. A hit does not need to
  // refresh insertion order: freshness is governed by `at`, not by reads.
  const previous = state.entries.get(key);
  if (previous) state.bytes -= previous.bytes;
  const entry = { value, at: Date.now(), fileKey, bytes };
  state.entries.delete(key);
  state.entries.set(key, entry);
  state.bytes += bytes;
  while (
    state.entries.size > ENTRIES_CACHE_MAX ||
    state.bytes > ENTRIES_CACHE_BYTES_MAX
  ) {
    const oldest = state.entries.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    const removed = state.entries.get(oldest);
    if (removed) state.bytes -= removed.bytes;
    state.entries.delete(oldest);
  }
}

function cacheEntriesResult(
  c: ChildStdoutState,
  since: string | undefined,
  value: unknown,
  generation: number,
  fileKey: string | null,
): void {
  const state = entriesCacheStates.get(c);
  if (!state || generation !== state.generation) return;
  // The response was produced for the file identity captured when the RPC
  // started. If the file moved while the RPC was in flight, the response is
  // old data: invalidate the whole generation instead of storing it under
  // the new file identity (where the next poll would incorrectly hit it).
  if (entriesSessionFileKey(c) !== fileKey) {
    invalidateEntriesCache(c);
    return;
  }
  if (entriesCacheTtl(c) <= 0) return;
  const entries = entriesArray(value);
  if (entries) {
    putEntriesCache(state, generation, entriesCacheKey(since), value, fileKey);
    const last = entries[entries.length - 1] as { id?: unknown } | undefined;
    if (entries.length > 0 && typeof last?.id === "string" && last.id) {
      const terminal = emptyEntriesResult(value);
      if (terminal !== null) {
        // The terminal marker is tiny even when the full response was too
        // large to retain. It is invalidated by the next entry event or by
        // the file-freshness check on a subsequent poll.
        putEntriesCache(
          state,
          generation,
          entriesCacheKey(last.id),
          terminal,
          fileKey,
        );
      }
    }
  }
}

function cachedEntriesResult(
  c: ChildStdoutState,
  since: string | undefined,
): { hit: boolean; value?: unknown } {
  const state = entriesCacheStates.get(c);
  if (!state) return { hit: false };
  const key = entriesCacheKey(since);
  const entry = state.entries.get(key);
  if (!entry) return { hit: false };
  const changedFile = entriesSessionFileKey(c) !== entry.fileKey;
  if (
    entriesCacheTtl(c) <= 0 ||
    Date.now() - entry.at >= entriesCacheTtl(c) ||
    changedFile
  ) {
    invalidateEntriesCache(c);
    return { hit: false };
  }
  return { hit: true, value: entry.value };
}

/** Parse one newline-delimited line of the child's JSONL protocol stream. */
function handleStdoutLine(c: ChildStdoutState, line: string) {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return; // not JSON — ignore (should not happen on a clean RPC stream)
  }
  if (typeof parsed !== "object" || parsed === null) return;
  const msg = parsed as Record<string, unknown>;
  if (msg.type === "response") {
    const id = msg.id;
    if (typeof id === "string") {
      const p = c.pending.get(id);
      if (p) {
        c.pending.delete(id);
        clearTimeout(p.timer);
        if (msg.success === false) {
          p.reject(new Error(String(msg.error ?? "command failed")));
        } else {
          p.resolve(msg.data);
        }
      }
    }
    return;
  }
  // Any non-response event may have appended or updated an entry. Invalidate
  // terminal/delta snapshots before dispatching the event; response lines
  // above deliberately do not invalidate the snapshot they just produced.
  invalidateEntriesCache(c);
  if (msg.type === "extension_ui_request") {
    if (typeof msg.id === "string") {
      const reqId = msg.id; // bind so the string narrowing survives calls
      // Re-arm on re-emit: clear the previous request's timer first so a
      // superseded entry can never auto-cancel twice.
      const prev = c.extRequests.get(reqId);
      if (prev) {
        if (prev.timer) clearTimeout(prev.timer);
        c.extRequests.delete(reqId);
      }
      // B8: an unanswered request (pane closed, tab gone) must not block
      // the child forever — UNREF'd auto-cancel timer per request.
      let timer: NodeJS.Timeout | null = null;
      if (c.extRequestTimeoutMs && c.extRequestTimeoutMs > 0) {
        const ms = c.extRequestTimeoutMs;
        timer = setTimeout(() => expireExtRequest(c, reqId), ms);
        timer.unref?.(); // must not hold the owner process open
      }
      c.extRequests.set(reqId, { req: msg as PendingExtRequest, timer });
    }
    return;
  }
  // Other events (agent_start, message, …) are not relayed here — the
  // session tailer renders the child's transcript from its sessionFile.
}

/**
 * B8 auto-cancel fire path: write the cancel line ONLY when the request is
 * still pending (a fired-after-answer timer must not double-respond); the
 * writer itself (onExtRequestCancel) is closed/dead-aware and skips the
 * write when the child is already gone.
 */
function expireExtRequest(c: ChildStdoutState, reqId: string): void {
  const entry = c.extRequests.get(reqId);
  if (!entry) return; // answered (or cleared) in the meantime — do nothing
  c.extRequests.delete(reqId);
  try {
    c.onExtRequestCancel?.(reqId);
  } catch {
    // broken pipe — the exit handler owns the lifecycle
  }
}

/** B8: drop every pending ext request, clearing its auto-cancel timer. */
function clearExtRequests(c: ChildStdoutState): void {
  for (const e of c.extRequests.values()) {
    if (e.timer) clearTimeout(e.timer);
  }
  c.extRequests.clear();
}

/** Reject every pending command (child dying / misbehaving). */
function rejectAllPending(c: ChildStdoutState, err: Error) {
  invalidateEntriesCache(c);
  for (const p of [...c.pending.values()]) {
    clearTimeout(p.timer);
    p.reject(err);
  }
  c.pending.clear();
  // The child is going away — clear the ext requests (and their timers)
  // so a stale request never resurfaces or fires after the exit.
  clearExtRequests(c);
}

/**
 * Consume one stdout chunk: append the RAW BYTES one line segment at a time,
 * dispatch complete lines (splitting on the 0x0a byte and decoding each line
 * to UTF-8 only at the boundary), and enforce the cap on both the projected
 * concatenation and the RESIDUAL partial line in REAL BYTES. Extracted from
 * wireChild's data handler so the cap logic is directly testable with a fake
 * record.
 *
 * Decoding happens ONLY at line boundaries, never per chunk: when a
 * multibyte UTF-8 sequence straddles a chunk boundary, per-chunk
 * replacement-mode decoding injected U+FFFD into the assembled line,
 * breaking JSON.parse — a dropped `response` meant a 60 s command
 * timeout, and a dropped `extension_ui_request` meant the child's agent
 * turn blocked forever (the B8 timer is only armed on parse).
 *
 * The first line is measured while the chunks are being concatenated. Once
 * concatenated, every complete line is checked BEFORE it is decoded or
 * parsed; this closes the huge-complete-line bypass without rejecting a
 * chunk merely because it contains many small, well-formed JSONL lines.
 */
function overflowStdout(c: ChildStdoutState): void {
  if (c.stdoutOverflow) return;
  c.stdoutOverflow = true;
  // Reject the in-flight commands and SIGKILL the child. The exit handler
  // owns the remaining lifecycle (status flip and map cleanup).
  rejectAllPending(c, new Error("child stdout buffer overflow"));
  try {
    c.proc.kill("SIGKILL");
  } catch {
    // already gone
  }
}

export function feedStdout(c: ChildStdoutState, chunk: Buffer | string): void {
  if (c.stdoutOverflow) return;
  const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf-8");

  // Preserve the existing residual-buffer behavior for a no-newline flood:
  // concatenate the bytes, then kill if the projected line exceeds the cap.
  if (incoming.indexOf(0x0a) < 0) {
    const projected = c.outBuf.length + incoming.length;
    if (projected > STDOUT_BUF_MAX) {
      c.outBuf =
        c.outBuf.length === 0 ? incoming : Buffer.concat([c.outBuf, incoming]);
      overflowStdout(c);
      return;
    }
    c.outBuf =
      c.outBuf.length === 0 ? incoming : Buffer.concat([c.outBuf, incoming]);
    return;
  }

  // Walk the incoming chunk by newline instead of concatenating the whole
  // chunk. Only the current line is combined with the prior residual, which
  // bounds temporary allocations even when a chunk contains many JSONL lines.
  let offset = 0;
  let newline = incoming.indexOf(0x0a, offset);
  while (newline >= 0) {
    const segment = incoming.subarray(offset, newline);
    const lineBytes = c.outBuf.length + segment.length;
    if (lineBytes > STDOUT_BUF_MAX) {
      c.outBuf =
        c.outBuf.length === 0 ? segment : Buffer.concat([c.outBuf, segment]);
      overflowStdout(c);
      return;
    }
    const lineBuffer =
      c.outBuf.length === 0 ? segment : Buffer.concat([c.outBuf, segment]);
    const line = lineBuffer.toString("utf-8").trim();
    c.outBuf = Buffer.alloc(0);
    if (line) handleStdoutLine(c, line);
    offset = newline + 1;
    newline = incoming.indexOf(0x0a, offset);
  }

  // The bytes after the final newline are the next residual line. Check the
  // projected size before retaining them; no complete-line parse is skipped.
  const residual = incoming.subarray(offset);
  const projected = c.outBuf.length + residual.length;
  if (projected > STDOUT_BUF_MAX) {
    c.outBuf =
      c.outBuf.length === 0 ? residual : Buffer.concat([c.outBuf, residual]);
    overflowStdout(c);
    return;
  }
  c.outBuf =
    c.outBuf.length === 0 ? residual : Buffer.concat([c.outBuf, residual]);
}

/**
 * Anchor a verified spawn dir to an fd and return the `/proc/self/fd/<n>`
 * path to use as the spawn's `cwd` (Linux) — or `null` on platforms
 * without `/proc/self` (the caller then falls back to the verified path
 * itself; the project is Linux-focused and procfs-based, so the fd anchor
 * is the norm, not the exception).
 *
 * SECURITY: the allowlist check + post-mkdir re-verify and the
 * spawn are two separate kernel operations; an attacker with write access
 * to a parent dir can swap a path component in between (TOCTOU). Opening
 * the verified dir with `O_RDONLY|O_DIRECTORY|O_NOFOLLOW` and spawning
 * with `cwd: /proc/self/fd/<n>` makes the kernel resolve the child's cwd
 * to the EXACT directory we opened — a swap after the open cannot redirect
 * it. `O_DIRECTORY` guarantees the fd is a directory (a file → ENOTDIR) and
 * `O_NOFOLLOW` refuses a symlink at the final component. `ensured.path`
 * is already a realpath, so the open targets a real directory.
 *
 * @param {string} verifiedPath a directory that passed `ensureSpawnDir`
 * @returns {{fd: number, spawnCwd: string} | null} the open fd (the caller
 *   MUST close it, after the spawn has run) + the `/proc/self/fd` path, or
 *   `null` on non-Linux.
 * @throws {Error} when the open fails — the caller must fail closed (no
 *   spawn) rather than fall back to the plain path.
 */
export function openVerifiedCwdPath(
  verifiedPath: string,
): { fd: number; spawnCwd: string } | null {
  if (process.platform !== "linux") return null;
  const fd = openSync(
    verifiedPath,
    fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW,
  );
  return { fd, spawnCwd: `/proc/self/fd/${fd}` };
}

export function createRpcChildManager(
  opts: RpcChildManagerOpts = {},
): RpcChildManager {
  const listAllowedDirs = opts.listAllowedDirs ?? (() => [] as string[]);
  const listSessionsForCwd =
    opts.listSessionsForCwd ?? (() => [] as SessionFileMeta[]);
  const execPath = opts.execPath ?? process.execPath;
  const launcherPath = opts.launcherPath ?? DEFAULT_LAUNCHER;
  const commandTimeoutMs = opts.commandTimeoutMs ?? 60_000;
  const extRequestTimeoutMs =
    opts.extRequestTimeoutMs ?? EXT_REQUEST_TIMEOUT_MS;
  const maxRecords =
    typeof opts.maxRecords === "number" &&
    Number.isFinite(opts.maxRecords) &&
    opts.maxRecords > 0
      ? Math.floor(opts.maxRecords)
      : MAX_CHILD_RECORDS;
  const maxLiveChildren =
    typeof opts.maxLiveChildren === "number" &&
    Number.isFinite(opts.maxLiveChildren) &&
    opts.maxLiveChildren >= 0
      ? Math.floor(opts.maxLiveChildren)
      : MAX_LIVE_CHILDREN;
  const entriesCacheTtlMs =
    typeof opts.entriesCacheTtlMs === "number" &&
    Number.isFinite(opts.entriesCacheTtlMs) &&
    opts.entriesCacheTtlMs >= 0
      ? opts.entriesCacheTtlMs
      : undefined;

  const children = new Map<number, Child>();
  let nextId = 1;

  function allowedDirs(): string[] {
    return (listAllowedDirs() ?? []).map(expandHome);
  }

  function requireAllowedCwd(cwdRaw: string): string {
    if (typeof cwdRaw !== "string" || cwdRaw.length === 0) {
      throw new Error("cwd is required");
    }
    const cwd = expandHome(cwdRaw);
    if (!isAllowedDir(cwd, allowedDirs())) {
      throw new Error(
        `${cwd} is not in the allowed web-UI directory list — add it with /web-ui-dirs add ${cwd}`,
      );
    }
    return cwd;
  }

  function byId(id: number): Child {
    const key = Number(id);
    const c = children.get(key);
    if (!c) throw new Error(`no web-UI child with id ${id}`);
    if (c.status === "dead") throw new Error(`web-UI child ${id} has exited`);
    return c;
  }

  /** Admission is checked synchronously before spawn. startChild installs
   * its starting record before its first await, so concurrent callers cannot
   * both pass this check. Dead records are history, never admission slots. */
  function assertLiveChildAdmission(): void {
    let live = 0;
    for (const c of children.values()) {
      if (c.status !== "dead") live += 1;
    }
    if (live >= maxLiveChildren) {
      throw new Error(
        `web-UI child spawn refused: live child limit ${maxLiveChildren} reached; ` +
          "starting, ready, and closing children count as live. Close a child or wait for it to exit. The independent history cap never admits or evicts a live child.",
      );
    }
  }

  /**
   * export_html containment: the resolved target must equal the child's cwd
   * (realpath) or be strictly inside it. The target may not exist yet (a new
   * export file), so also check the realpath of its deepest existing
   * ancestor. Fail-closed: throws on any violation. Returns the resolved path.
   */
  function requireInsideCwd(target: string, cwd: string): string {
    const msg = "export path must be inside the child's working directory";
    const t = resolve(expandHome(target));
    let cwdReal: string;
    try {
      cwdReal = realpathSync(cwd);
    } catch {
      throw new Error(msg);
    }
    const ok = (p: string) => p === cwdReal || p.startsWith(cwdReal + sep);
    if (!ok(t)) throw new Error(msg);
    let anc = t;
    let ancReal: string | null;
    for (;;) {
      try {
        ancReal = realpathSync(anc);
        break;
      } catch {
        const parent = dirname(anc);
        if (parent === anc) throw new Error(msg); // fs root reached — should not happen
        anc = parent;
      }
    }
    if (!ok(ancReal)) throw new Error(msg);
    return t;
  }

  /** switch_session / new_session parentSession: existing file under the child's OWN session dir. */
  function requireChildSessionFile(c: Child, raw: string): string {
    const p = expandHome(raw);
    if (!existsSync(p)) {
      throw new Error("session file does not exist");
    }
    const sd = sessionDirForCwd(c.cwd);
    if (!isAllowedDir(p, [sd])) {
      throw new Error(`session file is not under ${c.cwd}'s session dir`);
    }
    return p;
  }

  function record(c: Child): RpcChildRecord {
    const rec: RpcChildRecord = {
      id: c.id,
      pid: c.pid,
      runtimePid: c.runtimePid,
      cwd: c.cwd,
      sessionFile: c.sessionFile,
      ...(c.sessionId ? { sessionId: c.sessionId } : {}),
      sessionRevision: c.sessionRevision,
      ...(c.closed ? { closed: true } : {}),
      status: c.status,
      createdAt: c.createdAt,
      ...(c.deadAt !== null ? { deadAt: c.deadAt } : {}),
      /** B8: unanswered extension_ui_requests (browser badge). */
      pendingExt: c.extRequests.size,
    };
    // Diagnostics (spawn-failure visibility): only a DEAD child carries
    // exit info, and stderrTail only when non-empty AND the exit was
    // non-zero (a signal kill counts; a clean exit's stderr is just
    // launcher phase marks — noise, and the field stays absent to keep
    // the children payload small).
    if (c.status === "dead") {
      rec.exitCode = c.exitCode;
      rec.exitSignal = c.exitSignal;
      rec.exited = true;
      const nonZero = c.exitCode !== 0;
      const tail = c.stderrBuf.trimEnd();
      if (nonZero && tail.length > 0) {
        rec.stderrTail = tail.slice(-STDERR_TAIL_MAX);
      }
    }
    return rec;
  }

  /**
   * B8: write the auto-cancel line for a still-pending request — exactly
   * the shape pi's RPC dialogs treat as a user cancel ("cancelled" in r
   * && r.cancelled, verified in pi's rpc-mode.js). No write when the child
   * is already closing/dead (the entry was deleted either way).
   */
  function writeExtCancel(c: Child, reqId: string): void {
    if (c.closed || c.status === "dead") return;
    try {
      c.proc.stdin?.write(
        JSON.stringify({
          type: "extension_ui_response",
          id: reqId,
          cancelled: true,
        }) + "\n",
      );
    } catch {
      // pipe broken — the exit handler owns the lifecycle
    }
  }

  function wireChild(c: Child) {
    c.proc.stdout?.on("data", (d: Buffer) => {
      feedStdout(c, d);
    });
    c.proc.stdin?.on("error", () => {
      // Broken pipe (child died) — the exit handler owns the lifecycle.
    });
    c.proc.stderr?.on("data", (d: Buffer) => {
      // stderr is diagnostics (launcher phase marks, pi startup errors) —
      // not the JSONL protocol stream. Keep a rolling ~4 KB tail: a spawn
      // failure (pi RPC exits 1 at startup on extension load errors / an
      // unresolvable model) leaves ONLY this stderr as a trace, and the
      // tail is what the spawn-timeout error + listChildren surface.
      c.stderrBuf += d.toString("utf-8");
      if (c.stderrBuf.length > STDERR_TAIL_MAX) {
        c.stderrBuf = c.stderrBuf.slice(-STDERR_TAIL_MAX);
      }
    });
    c.proc.on("error", (err) => {
      if (c.status !== "dead") {
        c.status = "dead";
        c.deadAt = Date.now();
        rejectAllPending(c, new Error(`child spawn failed: ${err.message}`));
      }
      // Retain the record (dead) — a spawn failure is a crash too, and its
      // stderr tail is the only post-mortem; the cap evicts oldest dead first.
      evictDeadRecords(children, maxRecords);
    });
    c.proc.on("exit", (code, signal) => {
      c.exitCode = code;
      c.exitSignal = signal;
      if (c.status !== "dead") {
        c.status = "dead";
        c.deadAt = Date.now();
        rejectAllPending(
          c,
          new Error(`child exited (code=${code} signal=${signal})`),
        );
      }
      if (!c.exitNotified) {
        c.exitNotified = true;
        try {
          opts.onChildExit?.(record(c));
        } catch {
          // never let a callback kill the manager
        }
      }
      // Orphaned-grandchild guard (H6): the manager tracks the LAUNCHER pid
      // it spawned, but the pi runtime it drives is a GRANDCHILD whose pid is
      // only known fleet-side (joined via noteRuntimePid from the child's own
      // web-rpc registration). If the launcher dies while the grandchild is
      // still alive (launcher OOM/segfault), the grandchild would leak
      // forever — invisible to the UI and to the owner-death orphan check,
      // which only sees the launcher pid. SIGTERM it now, escalating to
      // SIGKILL after 3 s if it is still alive. Harmless no-op on the normal
      // closeChild path, where the launcher's own SIGTERM-forward has already
      // taken the grandchild down.
      if (c.runtimePid !== null && pidAlive(c.runtimePid)) {
        const runtimePid = c.runtimePid; // narrowed to number; stable in the closure
        try {
          process.kill(runtimePid, "SIGTERM");
        } catch {
          // already gone
        }
        const rt = setTimeout(() => {
          if (pidAlive(runtimePid)) {
            try {
              process.kill(runtimePid, "SIGKILL");
            } catch {
              // already gone
            }
          }
        }, 3000);
        rt.unref?.();
      }
      // RETAIN the record as dead (with exitCode/exitSignal/stderrTail)
      // so the `children` op can surface the post-mortem — deleting it
      // here made dead-child diagnostics inert in production. The store
      // is bounded: evict the oldest dead record when over the cap.
      evictDeadRecords(children, maxRecords);
    });
  }

  /** Send a command and await its response `data` (or reject on error/timeout). */
  function sendCommand(
    c: Child,
    cmd: Record<string, unknown>,
  ): Promise<unknown> {
    if (commandMayChangeEntries(cmd)) invalidateEntriesCache(c);
    if (c.closed || c.status === "dead") {
      return Promise.reject(new Error(`web-UI child ${c.id} is closed`));
    }
    const id = String(++c.cmdSeq);
    const line = JSON.stringify({ ...cmd, id });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (c.pending.delete(id))
          reject(new Error(`command timed out: ${cmd.type}`));
      }, commandTimeoutMs);
      timer.unref?.();
      c.pending.set(id, { resolve, reject, timer });
      try {
        c.proc.stdin?.write(line + "\n");
      } catch (e) {
        c.pending.delete(id);
        clearTimeout(timer);
        reject(e instanceof Error ? e : new Error(String(e)));
      }
    });
  }

  /**
   * Send a command and DO NOT await its response (fire-and-forget). Used for
   * prompt/steer/follow-up, whose response waits for the *full* agent turn to
   * complete — the web UI streams progress via getEntries instead of blocking
   * the composer on a potentially long LLM turn. The child's late response is
   * dropped safely (handleStdoutLine finds no pending for that id).
   */
  function sendCommandFire(c: Child, cmd: Record<string, unknown>): boolean {
    if (c.closed || c.status === "dead" || !c.proc.stdin) return false;
    const id = String(++c.cmdSeq);
    try {
      c.proc.stdin.write(JSON.stringify({ ...cmd, id }) + "\n");
      if (commandMayChangeEntries(cmd)) invalidateEntriesCache(c);
      return true;
    } catch {
      // pipe broken — the exit/error handlers mark the child dead
      return false;
    }
  }

  async function startChild(
    cwd: string,
    extraArgs: string[],
  ): Promise<{ id: number; pid: number; sessionFile: string | null }> {
    assertLiveChildAdmission();
    // Allow check + mkdir -p + post-mkdir realpath RE-VERIFICATION in ONE
    // place (ensureSpawnDir, _shared/webui-dir-policy.mjs): "create only
    // after the allow check" is enforced by the policy module, not by
    // caller ordering across modules, and the post-mkdir re-verify closes
    // the check→create TOCTOU (a symlink swap in that window would resolve
    // outside the allowlist → refused). The requireAllowedCwd call in
    // spawnChild/resumeChild is the pre-spawn gate (clear error message);
    // ensureSpawnDir re-checks the same rules immediately before creating.
    const ensured = ensureSpawnDir(cwd, allowedDirs());
    // `=== false` (not `!ok`): the checkjs tier runs with strictNullChecks
    // off, where negation does NOT narrow a boolean-literal discriminant.
    if (ensured.ok === false) throw new Error(ensured.error);
    // SECURITY: anchor the spawn cwd to an fd (see openVerifiedCwdPath
    // for the TOCTOU rationale). Fail CLOSED on open failure — no
    // fallback to the plain path: a dir we verified but cannot open is
    // exactly the state an attacker wants, so no spawn. (The helper
    // returns null only on non-Linux, where the verified path is used
    // as-is; on Linux it THROWS on open failure.)
    let fdCwd: { fd: number; spawnCwd: string } | null = null;
    try {
      fdCwd = openVerifiedCwdPath(ensured.path);
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      throw new Error(
        `spawn refused (fail-closed): verified dir ${ensured.path} could not be opened for the fd anchor: ${why}`,
      );
    }
    const spawnCwd = fdCwd !== null ? fdCwd.spawnCwd : ensured.path;
    const closeCwdFd = (): void => {
      if (fdCwd !== null) {
        try {
          closeSync(fdCwd.fd);
        } catch {
          // Already closed — nothing to do.
        }
      }
    };
    // The child id is minted BEFORE spawn: it is passed to the child via
    // LITTLE_CODER_WEB_CHILD_ID so the fleet join (noteRuntimePid) can use
    // it (B6).
    const id = nextId++;
    const proc = spawn(
      execPath,
      [launcherPath, "--mode", "rpc", ...extraArgs],
      {
        cwd: spawnCwd,
        stdio: ["pipe", "pipe", "pipe"],
        env: {
          ...process.env,
          // The child's own webui extension self-registers as a "web-rpc"
          // fleet member only when these are set (see webui/index.ts).
          LITTLE_CODER_WEB_CHILD: "1",
          LITTLE_CODER_OWNER_PID: String(process.pid),
          // B6: unique child id for the grandchild-pid join — the child's
          // webui extension registers it as the member's webChildId.
          // Replaces the cwd-based join so two children in the SAME allowed
          // dir can't cross-attribute.
          LITTLE_CODER_WEB_CHILD_ID: String(id),
          // The owner's instance token (minted once per process): the child
          // uses it to validate the owner entry on its owner-liveness
          // check (a pid-recycled owner entry has a foreign token, so the
          // child concludes "owner gone" instead of trusting a same-pid
          // stranger). Undefined when the owner is a legacy process.
          // (undefined value would DELETE the var from the child env).
          ...(typeof opts.ownerToken === "string" && opts.ownerToken.length > 0
            ? { LITTLE_CODER_OWNER_TOKEN: opts.ownerToken }
            : {}),
          ...(opts.env ?? {}),
        },
      },
    );
    const c: Child = {
      id,
      proc,
      pid: proc.pid ?? -1,
      runtimePid: null,
      // The VERIFIED realpath (what the kernel anchored the cwd to), not
      // the raw candidate — sessionDirForCwd/requireChildSessionFile must
      // match the child's actual cwd.
      cwd: ensured.path,
      sessionFile: null,
      sessionId: null,
      sessionIdAt: 0,
      sessionIdPromise: null,
      sessionRevision: 0,
      status: "starting",
      createdAt: Date.now(),
      cmdSeq: 0,
      pending: new Map(),
      extRequests: new Map(),
      outBuf: Buffer.alloc(0),
      stdoutOverflow: false,
      entriesCacheTtlMs,
      closed: false,
      exitNotified: false,
      extRequestTimeoutMs,
      onExtRequestCancel: (reqId) => writeExtCancel(c, reqId),
      stderrBuf: "",
      exitCode: null,
      exitSignal: null,
      deadAt: null,
    };
    children.set(c.id, c);
    // A new spawn triggers a dead-record eviction pass: the store is capped
    // (MAX_CHILD_RECORDS), oldest dead first, live records never evicted.
    evictDeadRecords(children, maxRecords);
    wireChild(c);

    // Wait for pid (spawn is async); capture sessionFile via get_state.
    // On ANY failure (no pid, failed handshake) kill the child and drop it
    // from the map so we never leak a live process stuck in "starting".
    try {
      const pid = await new Promise<number>((resolve) => {
        if (proc.pid) return resolve(proc.pid);
        const t = setTimeout(() => resolve(proc.pid ?? -1), 2000);
        t.unref?.();
        proc.once("spawn", () => {
          clearTimeout(t);
          resolve(proc.pid ?? -1);
        });
      });
      if (pid === -1) throw new Error("child process did not start");
      c.pid = pid;

      // get_state: config-only, no inference — safe on a fresh child.
      const state = (await sendCommand(c, { type: "get_state" })) as
        RpcStateData | undefined;
      c.sessionFile = state?.sessionFile ?? null;
      c.sessionId = state?.sessionId ?? null;
      c.sessionIdAt = Date.now();
      c.status = "ready";

      return { id: c.id, pid: c.pid, sessionFile: c.sessionFile };
    } catch (err) {
      // Release the admission slot immediately, even if a broken launcher
      // never delivers its exit event. The exit handler still fills in the
      // retained post-mortem diagnostics when it does arrive.
      if (c.status !== "dead") {
        c.status = "dead";
        c.deadAt = Date.now();
        rejectAllPending(
          c,
          err instanceof Error ? err : new Error(String(err)),
        );
      }
      invalidateEntriesCache(c);
      try {
        c.proc.kill("SIGKILL");
      } catch {
        // already gone
      }
      // Retain the record as dead: its exitCode/stderr tail are the ONLY
      // post-mortem for a startup crash (the `children` op shows the row);
      // the exit handler (or the pending one) finalizes status/diagnostics,
      // and the cap evicts the oldest dead first.
      evictDeadRecords(children, maxRecords);
      const reason = err instanceof Error ? err.message : String(err);
      // The child's stderr (launch phase marks, pi startup errors — an
      // extension load failure or an unresolvable model exits 1 with ONLY
      // a stderr trace) is the only post-mortem available: include the
      // tail in the error so the browser's spawn dialog can show WHY the
      // spawn died.
      const tail = c.stderrBuf.trim();
      throw new Error(
        tail
          ? `web-UI child failed to start: ${reason}\nstderr: ${tail.slice(-STDERR_TAIL_MAX)}`
          : `web-UI child failed to start: ${reason}`,
      );
    } finally {
      // The fd is only needed while the spawn is in flight (the kernel
      // resolves /proc/self/fd/<n> at exec time) — close it on every
      // path so a spawn storm can't leak fds.
      closeCwdFd();
    }
  }
  async function spawnChild(raw: SpawnChildOpts) {
    const cwd = requireAllowedCwd(raw.cwd);
    const { model, thinking, initialPrompt } = raw;
    const { id, pid, sessionFile } = await startChild(cwd, []);
    const c = children.get(id)!;
    try {
      if (
        model &&
        typeof model.provider === "string" &&
        typeof model.id === "string"
      ) {
        await sendCommand(c, {
          type: "set_model",
          provider: model.provider,
          modelId: model.id,
        });
      }
      if (typeof thinking === "string" && thinking.length > 0) {
        await sendCommand(c, { type: "set_thinking_level", level: thinking });
      }
      if (typeof initialPrompt === "string" && initialPrompt.length > 0) {
        // Fire-and-forget: do not block spawn on the first turn completing.
        sendCommandFire(c, { type: "prompt", message: initialPrompt });
      }
    } catch {
      // A failed set_model / set_thinking_level does not make the child
      // unusable — it boots with the default model and the user can re-pick in
      // the child pane. Swallow so the spawn still succeeds. (initialPrompt is
      // fire-and-forget, so it cannot throw here.)
    }
    return { id, pid, sessionFile };
  }

  async function resumeChild(raw: ResumeChildOpts) {
    const cwd = requireAllowedCwd(raw.cwd);
    const sessionFile = expandHome(raw.sessionFile);
    // Defense-in-depth: the file must exist (pi would either error or
    // silently start a fresh session — both wrong for an explicit resume)
    // and live under this cwd's session dir. Existence first: isAllowedDir
    // realpaths the target and fails closed on missing files.
    const sd = sessionDirForCwd(cwd);
    if (!existsSync(sessionFile)) {
      throw new Error("session file does not exist");
    }
    if (!isAllowedDir(sessionFile, [sd])) {
      throw new Error(`session file is not under ${cwd}'s session dir`);
    }
    const {
      id,
      pid,
      sessionFile: sf,
    } = await startChild(cwd, ["--session", sessionFile]);
    return { id, pid, sessionFile: sf };
  }

  /** Session ids change on /new, /resume, /fork and session replacement.
   *  Keep the last good id for a short revalidation window, but never let a
   *  failed refresh pin that id forever. */
  const SESSION_ID_CACHE_TTL_MS = 30_000;

  function noteSessionState(c: Child, state: RpcStateData | undefined): void {
    const nextFile =
      typeof state?.sessionFile === "string" ? state.sessionFile : null;
    if (
      c.sessionFile !== nextFile ||
      (typeof state?.sessionId === "string" && c.sessionId !== state.sessionId)
    ) {
      invalidateEntriesCache(c);
    }
    c.sessionFile = nextFile;
  }

  function invalidateSessionId(id: number): void {
    const c = children.get(Number(id));
    if (!c) return;
    c.sessionRevision += 1;
    c.sessionId = null;
    c.sessionIdAt = 0;
    c.sessionIdPromise = null;
    invalidateEntriesCache(c);
    // Null is an explicit unknown-session signal to the dashboard. The next
    // get_state repopulates it; the revision also invalidates index.ts's
    // independent marker/session cache.
    c.sessionFile = null;
  }

  function sessionCommandMayReplace(message: unknown): boolean {
    if (typeof message !== "string") return false;
    const command = message.trimStart().split(/\s+/, 1)[0];
    return [
      "/new",
      "/resume",
      "/fork",
      "/clone",
      "/workflow",
      "/workflow-resume",
    ].includes(command);
  }

  function getSessionId(id: number): Promise<unknown> {
    const c = byId(id);
    if (c.closed) {
      return Promise.reject(new Error(`web-UI child ${id} is closed`));
    }
    const now = Date.now();
    if (c.sessionId && now - c.sessionIdAt < SESSION_ID_CACHE_TTL_MS) {
      return Promise.resolve(c.sessionId);
    }
    if (c.sessionIdPromise) return c.sessionIdPromise;
    const revision = c.sessionRevision;
    const promise: Promise<unknown> = sendCommand(c, { type: "get_state" })
      .then((raw) => {
        const state = raw as RpcStateData | undefined;
        const sessionId =
          typeof state?.sessionId === "string" && state.sessionId.length > 0
            ? state.sessionId
            : null;
        if (revision === c.sessionRevision) {
          // A late response for an older session must not overwrite the
          // session file (or id) installed by a newer /new or /resume.
          noteSessionState(c, state);
          c.sessionId = sessionId;
          c.sessionIdAt = sessionId ? Date.now() : 0;
        }
        return sessionId;
      })
      .catch((err) => {
        // A timeout is not an exit. Drop only the refresh freshness marker;
        // the next poll must issue a fresh get_state rather than reuse the
        // old id indefinitely.
        if (revision === c.sessionRevision) {
          c.sessionId = null;
          c.sessionIdAt = 0;
        }
        throw err;
      })
      .finally(() => {
        if (c.sessionIdPromise === promise) c.sessionIdPromise = null;
      });
    c.sessionIdPromise = promise;
    return promise;
  }

  function prompt(
    id: number,
    message: string,
    behavior?: "steer" | "followUp",
  ): Promise<unknown> {
    const c = byId(id);
    if (typeof message !== "string") throw new Error("message is required");
    const replacesSession = sessionCommandMayReplace(message);
    const cmd: Record<string, unknown> = { type: "prompt", message };
    if (behavior === "steer" || behavior === "followUp")
      cmd.streamingBehavior = behavior;
    // Write first: a broken pipe must leave the last known session cache
    // intact. Stdout is asynchronous, so invalidating immediately after
    // the write still rejects any late get_state reply with the old id.
    if (!sendCommandFire(c, cmd))
      throw new Error(`web-UI child ${id} pipe is unavailable`);
    if (replacesSession) invalidateSessionId(id);
    return Promise.resolve({ sent: true });
  }

  function closeChild(id: number): boolean {
    const c = children.get(id);
    if (!c || c.status === "dead" || c.closed) return false;
    c.closed = true;
    c.status = "closing";
    invalidateEntriesCache(c);
    // B8: no auto-cancel write may follow the close — clear the timers
    // now (rejectAllPending clears again on exit, harmlessly).
    clearExtRequests(c);
    try {
      c.proc.stdin?.end(); // EOF → pi RPC graceful shutdown
    } catch {
      // already gone
    }
    // Kill fallback if it doesn't exit promptly.
    const t = setTimeout(() => {
      const cur = children.get(id);
      if (cur && cur.status !== "dead") {
        try {
          c.proc.kill("SIGTERM");
        } catch {
          // gone
        }
      }
    }, 5000);
    t.unref?.();
    // Escalate to SIGKILL if SIGTERM did not do it either.
    const tk = setTimeout(() => {
      const cur = children.get(id);
      if (cur && cur.status !== "dead") {
        try {
          c.proc.kill("SIGKILL");
        } catch {
          // gone
        }
      }
    }, 8000);
    tk.unref?.();
    return true;
  }

  /**
   * Register the pi-runtime GRANDCHILD pid for the manager child with the
   * UNIQUE id `childId` (B6). The manager only knows the launcher pid (the
   * process it spawned); the grandchild pid is known fleet-side, where the
   * child's own webui extension self-registers a web-rpc member carrying
   * that webChildId (LITTLE_CODER_WEB_CHILD_ID). The owner tick
   * (webui/index.ts) calls this each pass to join the two, so the exit
   * handler can reach the grandchild if the launcher crashes (H6).
   *
   * Exact child-id match — no realpath, no cwd: two children in the same
   * allowed dir (legal) can no longer cross-attribute, and the H6 sweep
   * can no longer SIGKILL the wrong live session. First registration
   * wins: an already-set runtimePid is never overwritten. `childId ===
   * null` is a documented no-op: a mixed-version child that reported no
   * webChildId is not joinable, so the H6 sweep simply can't reach that
   * grandchild (accepted).
   */
  function noteRuntimePid(childId: number | null, runtimePid: number): void {
    if (childId === null) return;
    for (const c of children.values()) {
      if (c.status !== "dead" && c.id === childId) {
        if (c.runtimePid === null) c.runtimePid = runtimePid;
        return;
      }
    }
  }

  /** Return the same get_entries envelope as the RPC child, but serve an
   * already-observed cursor (especially its empty terminal suffix) locally.
   * The command sent on a miss is byte-for-byte the legacy command shape. */
  function getEntries(id: number, since?: string): Promise<unknown> {
    const c = byId(id);
    const command: Record<string, unknown> = {
      type: "get_entries",
      ...(since ? { since } : {}),
    };
    if (c.closed || c.status === "dead") return sendCommand(c, command);
    if (since && since.length > ENTRIES_CACHE_CURSOR_MAX)
      return sendCommand(c, command);
    const cached = cachedEntriesResult(c, since);
    if (cached.hit) return Promise.resolve(cached.value);

    const state = entriesCacheState(c);
    const key = entriesCacheKey(since);
    const existing = state.inflight.get(key);
    if (existing) {
      if (entriesSessionFileKey(c) === existing.fileKey) {
        return existing.promise;
      }
      // A poll arriving after the file changed must not join the old RPC.
      // Invalidate it and start a fresh request under the new identity.
      invalidateEntriesCache(c);
    }
    // Arbitrary client cursors must not create an unbounded number of
    // in-flight promises. Preserve the RPC response when the dedupe window
    // is full rather than dropping or changing the command semantics.
    if (state.inflight.size >= ENTRIES_CACHE_INFLIGHT_MAX)
      return sendCommand(c, command);
    const generation = state.generation;
    // Sample the persisted-file identity before sending the RPC. The child
    // may append/flush while this request is in flight; cacheEntriesResult
    // compares this key again on arrival and rejects stale responses.
    const fileKey = entriesSessionFileKey(c);
    const promise: Promise<unknown> = sendCommand(c, command)
      .then((value) => {
        cacheEntriesResult(c, since, value, generation, fileKey);
        return value;
      })
      .catch((err) => {
        // In particular, an unknown cursor must not leave a stale full
        // response behind for the browser's full-refetch fallback.
        if (generation === state.generation) invalidateEntriesCache(c);
        throw err;
      })
      .finally(() => {
        if (state.inflight.get(key)?.promise === promise)
          state.inflight.delete(key);
      });
    state.inflight.set(key, { promise, fileKey });
    return promise;
  }

  return {
    spawnChild,
    resumeChild,

    prompt,
    steer: (id, message) => prompt(id, message, "steer"),
    followUp: (id, message) => prompt(id, message, "followUp"),
    abort: (id) => sendCommand(byId(id), { type: "abort" }),
    abortBash: (id) => sendCommand(byId(id), { type: "abort_bash" }),
    compact: (id, customInstructions) =>
      sendCommand(byId(id), {
        type: "compact",
        ...(customInstructions ? { customInstructions } : {}),
      }),
    setModel: (id, provider, modelId) =>
      sendCommand(byId(id), { type: "set_model", provider, modelId }),
    cycleModel: (id) => sendCommand(byId(id), { type: "cycle_model" }),
    setThinkingLevel: (id, level) =>
      sendCommand(byId(id), { type: "set_thinking_level", level }),
    newSession: async (id, parentSession) => {
      const c = byId(id);
      const cmd: Record<string, unknown> = { type: "new_session" };
      // Validate the explicit path before sending, so a bad path leaves the
      // previous session cache intact.
      if (parentSession)
        cmd.parentSession = requireChildSessionFile(c, parentSession);
      const result = await sendCommand(c, cmd);
      // Invalidate only after the command succeeds. A rejected/closed child
      // must not discard the last known good session identity.
      invalidateSessionId(id);
      return result;
    },
    switchSession: async (id, sessionPath) => {
      const c = byId(id);
      const validatedPath = requireChildSessionFile(c, sessionPath);
      const result = await sendCommand(c, {
        type: "switch_session",
        sessionPath: validatedPath,
      });
      invalidateSessionId(id);
      return result;
    },
    fork: async (id, entryId) => {
      const c = byId(id);
      const result = await sendCommand(c, { type: "fork", entryId });
      invalidateSessionId(id);
      return result;
    },
    clone: async (id) => {
      const c = byId(id);
      const result = await sendCommand(c, { type: "clone" });
      invalidateSessionId(id);
      return result;
    },
    exportHtml: async (id, outputPath) => {
      const c = byId(id);
      const cmd: Record<string, unknown> = { type: "export_html" };
      if (outputPath) cmd.outputPath = requireInsideCwd(outputPath, c.cwd);
      return sendCommand(c, cmd);
    },
    getEntries,
    getTree: (id) => sendCommand(byId(id), { type: "get_tree" }),
    getSessionStats: (id) =>
      sendCommand(byId(id), { type: "get_session_stats" }),
    setSessionName: (id, name) =>
      sendCommand(byId(id), { type: "set_session_name", name }),
    getSessionId,
    invalidateSessionId,
    async getCommands(id) {
      const data = (await sendCommand(byId(id), { type: "get_commands" })) as
        | {
            commands?: Array<{
              name: string;
              description?: string;
              argumentHint?: string;
              source?: string;
            }>;
          }
        | undefined;
      return buildPalette(data?.commands ?? []);
    },

    pendingExtRequests: (id) => {
      const c = children.get(id);
      return c ? [...c.extRequests.values()].map((e) => e.req) : [];
    },

    respondExtension(id, reqId, response) {
      const c = children.get(id);
      if (!c || c.closed || c.status === "dead") return false;
      // Unknown reqId → client bug (no such pending request): do NOT write
      // the line (it is pure noise on the child's stdin — the child
      // ignores unmatched ids anyway) and return false so the server's
      // documented 400 ("no such web-UI child or request") is reachable.
      const entry = c.extRequests.get(reqId);
      if (entry === undefined) return false;
      // B7: protocol fields are AUTHORITATIVE — the client-supplied response
      // is spread FIRST so it can never override `type` or `id` (the child's
      // pi runtime matches responses on `type` + `id`; a last spread would
      // let a malicious/buggy browser client steal another pending request's
      // slot or inject an arbitrary protocol line, e.g. a `prompt` command,
      // into the child's stdin). Payload fields pass through untouched.
      const line = JSON.stringify({
        ...response,
        type: "extension_ui_response",
        id: reqId,
      });
      try {
        c.proc.stdin?.write(line + "\n");
        invalidateEntriesCache(c);
        // B8: a normal answer cancels the auto-cancel timer — a fired-
        // after-answer timer must not double-respond.
        if (entry.timer) clearTimeout(entry.timer);
        c.extRequests.delete(reqId);
        return true;
      } catch {
        return false;
      }
    },

    closeChild,
    noteRuntimePid,
    listChildren: () => [...children.values()].map(record),
    listAllowedDirs: () => allowedDirs(),
    listSessions: async (cwd) => {
      try {
        return await listSessionsForCwd(expandHome(cwd));
      } catch {
        return [];
      }
    },

    close() {
      for (const c of [...children.values()]) {
        closeChild(c.id);
      }
    },
  };
}
