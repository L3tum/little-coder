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
// The conversation of a live child is rendered through the SAME session tailer
// as terminal members (the child self-registers as a web-rpc member reporting
// its sessionFile) — RPC message events are NOT separately relayed here in v1.
//
// This module is a thin, stdio-only client. It never reads/writes the session
// file and never imports the (jiti-only) extension runtime.

import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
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
  status: ChildStatus;
  createdAt: number;
  /**
   * Count of unanswered extension_ui_requests (B8) — the browser shows a
   * badge for children whose UI dialog has no pending answer.
   */
  pendingExt: number;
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
  status: ChildStatus;
  createdAt: number;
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
  closed: boolean;
  exitNotified: boolean;
  /** B8: ms until an unanswered extension_ui_request auto-cancels. */
  extRequestTimeoutMs: number;
  /** B8: writes the auto-cancel line (closed/dead-aware, manager-provided). */
  onExtRequestCancel: (reqId: string) => void;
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
 * line, not complete lines (a complete line is bounded only by what a
 * well-behaved child emits — a single huge complete line still allocates
 * in full when decoded; known bound, accepted). A runaway / broken-
 * protocol child spewing non-newline bytes would otherwise grow the
 * OWNER's memory without bound — feedStdout kills the child once the
 * buffer exceeds this cap.
 */
export const STDOUT_BUF_MAX = 1_048_576;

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
 * Consume one stdout chunk: append the RAW BYTES, dispatch any complete
 * lines (split on the 0x0a byte, decoding each line to UTF-8 only at the
 * boundary), then enforce the buffer cap on the RESIDUAL partial line in
 * REAL BYTES (kill the child on overflow). Extracted from wireChild's
 * data handler so the cap logic is directly testable with a fake record —
 * behavior-preserving.
 *
 * Decoding happens ONLY at line boundaries, never per chunk: when a
 * multibyte UTF-8 sequence straddles a chunk boundary, per-chunk
 * replacement-mode decoding injected U+FFFD into the assembled line,
 * breaking JSON.parse — a dropped `response` meant a 60 s command
 * timeout, and a dropped `extension_ui_request` meant the child's agent
 * turn blocked forever (the B8 timer is only armed on parse).
 *
 * The cap check runs AFTER line draining, not on the raw chunk: a well-
 * behaved child emits newline-delimited JSONL, so outBuf only ever holds
 * the current partial line — a multi-MB chunk of complete lines must not
 * trip the cap. A runaway / broken-protocol child spewing non-newline
 * bytes has no lines to drain, so its partial line grows without bound.
 */
export function feedStdout(c: ChildStdoutState, chunk: Buffer | string): void {
  c.outBuf = Buffer.concat([
    c.outBuf,
    typeof chunk === "string" ? Buffer.from(chunk, "utf-8") : chunk,
  ]);
  let i: number;
  while ((i = c.outBuf.indexOf(0x0a)) >= 0) {
    const raw = c.outBuf.subarray(0, i);
    const line = raw.toString("utf-8").trim();
    c.outBuf = c.outBuf.subarray(i + 1);
    if (line) handleStdoutLine(c, line);
  }
  if (c.outBuf.length > STDOUT_BUF_MAX) {
    // The child is misbehaving (non-newline flood). Reject the in-flight
    // commands and SIGKILL it; the exit handler owns the rest of the
    // lifecycle (status flip, orphan-grandchild sweep, map cleanup).
    rejectAllPending(c, new Error("child stdout buffer overflow"));
    try {
      c.proc.kill("SIGKILL");
    } catch {
      // already gone
    }
  }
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
    let ancReal: string | null = null;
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
    return {
      id: c.id,
      pid: c.pid,
      runtimePid: c.runtimePid,
      cwd: c.cwd,
      sessionFile: c.sessionFile,
      status: c.status,
      createdAt: c.createdAt,
      /** B8: unanswered extension_ui_requests (browser badge). */
      pendingExt: c.extRequests.size,
    };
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
    c.proc.stderr?.on("data", () => {
      // stderr is diagnostics (launcher phase marks, etc.) — not the JSONL
      // protocol stream; keep it out of the child's data path.
    });
    c.proc.on("error", (err) => {
      if (c.status !== "dead") {
        c.status = "dead";
        rejectAllPending(c, new Error(`child spawn failed: ${err.message}`));
      }
      children.delete(c.id);
    });
    c.proc.on("exit", (code, signal) => {
      if (c.status !== "dead") {
        c.status = "dead";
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
      children.delete(c.id);
    });
  }

  /** Send a command and await its response `data` (or reject on error/timeout). */
  function sendCommand(
    c: Child,
    cmd: Record<string, unknown>,
  ): Promise<unknown> {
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
  function sendCommandFire(c: Child, cmd: Record<string, unknown>): void {
    if (c.closed || c.status === "dead") return;
    const id = String(++c.cmdSeq);
    try {
      c.proc.stdin?.write(JSON.stringify({ ...cmd, id }) + "\n");
    } catch {
      // pipe broken — the exit/error handlers mark the child dead
    }
  }

  async function startChild(
    cwd: string,
    extraArgs: string[],
  ): Promise<{ id: number; pid: number; sessionFile: string | null }> {
    // The child id is minted BEFORE spawn: it is passed to the child via
    // LITTLE_CODER_WEB_CHILD_ID so the fleet join (noteRuntimePid) can use
    // it (B6).
    const id = nextId++;
    const proc = spawn(
      execPath,
      [launcherPath, "--mode", "rpc", ...extraArgs],
      {
        cwd,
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
      cwd,
      sessionFile: null,
      status: "starting",
      createdAt: Date.now(),
      cmdSeq: 0,
      pending: new Map(),
      extRequests: new Map(),
      outBuf: Buffer.alloc(0),
      closed: false,
      exitNotified: false,
      extRequestTimeoutMs,
      onExtRequestCancel: (reqId) => writeExtCancel(c, reqId),
    };
    children.set(c.id, c);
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
      c.status = "ready";

      return { id: c.id, pid: c.pid, sessionFile: c.sessionFile };
    } catch (err) {
      try {
        c.proc.kill("SIGKILL");
      } catch {
        // already gone
      }
      children.delete(c.id);
      const reason = err instanceof Error ? err.message : String(err);
      throw new Error(`web-UI child failed to start: ${reason}`);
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

  function prompt(
    id: number,
    message: string,
    behavior?: "steer" | "followUp",
  ): Promise<unknown> {
    const c = byId(id);
    if (typeof message !== "string") throw new Error("message is required");
    const cmd: Record<string, unknown> = { type: "prompt", message };
    if (behavior === "steer" || behavior === "followUp")
      cmd.streamingBehavior = behavior;
    sendCommandFire(c, cmd);
    return Promise.resolve({ sent: true });
  }

  function closeChild(id: number): boolean {
    const c = children.get(id);
    if (!c || c.status === "dead" || c.closed) return false;
    c.closed = true;
    c.status = "closing";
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
    newSession: (id, parentSession) => {
      const c = byId(id);
      const cmd: Record<string, unknown> = { type: "new_session" };
      // parentSession is a filesystem path — same containment as switch_session.
      if (parentSession)
        cmd.parentSession = requireChildSessionFile(c, parentSession);
      return sendCommand(c, cmd);
    },
    switchSession: (id, sessionPath) => {
      const c = byId(id);
      return sendCommand(c, {
        type: "switch_session",
        sessionPath: requireChildSessionFile(c, sessionPath),
      });
    },
    fork: (id, entryId) => sendCommand(byId(id), { type: "fork", entryId }),
    clone: (id) => sendCommand(byId(id), { type: "clone" }),
    exportHtml: async (id, outputPath) => {
      const c = byId(id);
      const cmd: Record<string, unknown> = { type: "export_html" };
      if (outputPath) cmd.outputPath = requireInsideCwd(outputPath, c.cwd);
      return sendCommand(c, cmd);
    },
    getEntries: (id, since) =>
      sendCommand(byId(id), {
        type: "get_entries",
        ...(since ? { since } : {}),
      }),
    getTree: (id) => sendCommand(byId(id), { type: "get_tree" }),
    getSessionStats: (id) =>
      sendCommand(byId(id), { type: "get_session_stats" }),
    setSessionName: (id, name) =>
      sendCommand(byId(id), { type: "set_session_name", name }),
    getSessionId: (id) =>
      sendCommand(byId(id), { type: "get_state" }).then(
        (s) => (s as RpcStateData | undefined)?.sessionId,
      ),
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
