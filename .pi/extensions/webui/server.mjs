// Fleet web-UI HTTP server (owner process only). BIND POLICY: loopback
// (127.0.0.1) by default; 0.0.0.0 (LAN-reachable) ONLY while a well-formed
// web-UI password record is set — the whole API surface is then gated by
// it, and the bind re-converges on the ≤1 Hz poll tick when the record is
// set/clear (no restart). No auth beyond a same-origin guard + that
// password gate: /api/* and /events reject requests whose Origin (or,
// failing that, Referer) is not an EXPLICITLY trusted origin —
// http://127.0.0.1:<actualPort> / http://localhost:<actualPort> (the
// loopback forms) or an entry of the operator-configured allowlist
// (WEBUI_ALLOWED_ORIGINS env / little_coder.web_ui_allowed_origins — the
// LAN form when the gated 0.0.0.0 bind is active). The request's own Host
// header is NEVER a trust anchor (DNS rebinding — see originAllowed).
// Requests with NEITHER header (curl, tests, other non-browser clients)
// are allowed — browsers always send Origin on POST/SSE. Plain ESM with
// node:http only: importable from the jiti-loaded webui/index.ts (sibling
// resolution) and from plain scripts/tests.
//
// P1+P2 surface (see plans/webui-implementation-plan-v2.md §3.5/§3.6):
//   GET  /            → www/index.html   (+ /app.js, /style.css)
//   GET  /health      → { ok: true, ownerPid }   (owner self-check)
//   GET  /events      → SSE: fleet.update {owner, members(+slotHeld)} —
//                        sent ONCE per client on connect, then ONLY when
//                        the fleet snapshot actually CHANGES (the ≤1 Hz
//                        poll compares against the last broadcast; an
//                        unchanged tick sends NOTHING — consumers must
//                        treat frames as events, not heartbeats);
//                        entry {pid, entry} — live session entries for
//                        tailed members (all SSE clients; single-user
//                        loopback, the browser filters by the open pane)
//   POST /api/ops     → { op: "tail"|"untail", pid } (owner-level tail set;
//                        tail replies with the bounded last-200 history);
//                        { op: "send", pid, text, deliverAs? }
//                        (queued for the member's 500 ms ops poll — refused
//                        when text starts with `/`, defense-in-depth for
//                        rule 6; refused for web-rpc members, which are
//                        driven via the child_* ops)
//                        { op: "delegation.transcript", path } (owner-only;
//                        bounded sidecar replay, path guarded by the owner)
//
// Owner-level tail state is deliberately minimal: the `tailed` pid set is
// global to the server (single-user loopback). On owner failover the new
// server starts with an empty set and the browser re-POSTs its tails after
// its EventSource auto-reconnects, so failover stays transparent.
//
// Test seams: `createServer` and `pollMs` are injectable (EADDRINUSE /
// snapshot tests bind port 0, never the real dashboard port).

import { createServer } from "node:http";
import { pbkdf2, randomBytes, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import {
  expandHome,
  getWebUiPort,
  isAllowedDir,
  isCredentialRecord, // shared v2 credential-record validator (webui-state.mjs; also used by commands.ts)
  queueOp,
  readWebUiState,
  webUiStatePath,
} from "../_shared/webui-state.mjs";
import {
  concurrencyStatePath,
  degradedPids,
  pidAlive,
} from "../_shared/concurrency.mjs";
import { lostPendingPromptsAsync } from "../_shared/pending-prompt-outbox.mjs";
// Per-session dangerous-scope call flags (see _shared/dangerous-calls.mjs):
// every dangerous-scope bash invocation — approved, auto-allowed, or
// denied — marks its session; the fleet view renders a per-member ⚠ badge
// from the same store the TUI footer reads. Async list = the same
// non-blocking owner probe as the lost-prompts path below.
import { listDangerousCallsAsync } from "../_shared/dangerous-calls.mjs";
import { tailWindowEntries } from "../_shared/entry-stream.mjs";
import { createSessionTailers } from "./fleet-bridge.mjs";
import {
  DEFAULT_MAX_FAN_OUT,
  codeSnippetPalette,
  deleteWorkflow,
  isValidWorkflowName,
  listWorkflows,
  loadWorkflowWithScope,
  sanitizeWorkflowName,
  saveWorkflow,
  starterTemplates,
  validateWorkflow,
  workflowScope,
  workflowsDirs,
} from "../_shared/workflow-def.mjs";
import {
  resolveKey,
  resolveLittleCoderSettings,
} from "../_shared/little-coder-settings.mjs";
import { isProjectTrustedFailClosed } from "../_shared/project-trust.mjs";

const WWW_DIR = join(dirname(fileURLToPath(import.meta.url)), "www");

// Keep in sync with WORKFLOW_WEB_PREFLIGHT_PREFIX in workflow-gates.ts.
// workflow.run uses this internal prompt envelope when validation fails
// before spawn: the child still creates its durable failed run.
const WORKFLOW_WEB_PREFLIGHT_PREFIX = "\u001fwebui-preflight:";

/** Async PBKDF2 (see defaultKdf): the credential derivation must not run
 * on the event loop (a wrong-password flood must not become an
 * event-loop-blocking DoS). */
const pbkdf2Async = promisify(pbkdf2);

// checkjs: with strictNullChecks off, boolean-discriminant narrowing does not
// hold for the .d.mts-declared result unions (validateWorkflow / saveWorkflow
// deleteWorkflow). The `!x.ok` check immediately before each call already pins
// the failure arm, so this hands that arm back with its declared type
// (identity at runtime — the cast is the type-level contract).
/**
 * @template {any} T
 * @param {T} v
 * @returns {Extract<T, { ok: false }>}
 */
const asFailure = (v) => /** @type {Extract<T, { ok: false }>} */ (v);

const CONTENT_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
};
/**
 * L7: strict Content-Security-Policy for the whole static surface (index.html
 * + app.js + esc.js + style.css — all external, NO inline scripts or inline
 * event handlers; verified against www/index.html and app.js). `frame-ancestors
 * 'none'` keeps the existing B1 anti-framing posture (stronger than the
 * 'self' alternative in the review note, paired with X-Frame-Options: DENY).
 * All fetches (fetch/EventSource) are same-origin → `connect-src 'self'`.
 */
const CSP =
  "default-src 'self'; script-src 'self'; style-src 'self'; " +
  "connect-src 'self'; img-src 'self' data:; object-src 'none'; " +
  "base-uri 'self'; frame-ancestors 'none'";

/** Fleet snapshot polling interval (ms) — the ≤1 Hz fan-out cadence. */
export const DEFAULT_FLEET_POLL_MS = 1000;
/** SSE keepalive comment cadence (ms). */
const HEARTBEAT_MS = 15_000;
/** Hard cap on POST /api/ops bodies (bytes). */
const MAX_OP_BODY_BYTES = 256 * 1024;
/**
 * SSE stream-ticket lifetime (ms) — deliberately short-lived: the browser
 * re-mints a ticket on every (re)connect, so a leaked/replayed ticket dies
 * within a minute. Overridable per server via `streamTicketTtlMs` (tests).
 */
const STREAM_TICKET_TTL_MS = 60_000;
/**
 * Bound on PENDING (unredeemed) SSE stream tickets per server instance.
 * Each live SSE connection holds at most ONE pending ticket, so 1000
 * bounds a mint-loop DoS far beyond real usage. Overridable per server
 * via `streamTicketsMax` (tests).
 */
const STREAM_TICKETS_MAX = 1000;
/**
 * Dashboard SESSION cookie lifetime (ms). A browser session survives
 * reloads/restarts of the TAB without re-prompting for the password — the
 * ONE place a web credential may live at all (the browser cookie jar);
 * the client deliberately keeps no password copy anywhere (not even
 * sessionStorage — a same-origin XSS or a settings-reading local helper
 * could otherwise harvest the RAW password forever). 12 h matches a
 * working session; after expiry the next request re-prompts. Overridable
 * per server via `sessionTtlMs` (tests).
 */
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
/** Bound on live session tokens per server instance (mint-loop guard). */
const SESSIONS_MAX = 1000;
/** Session cookie name (Path=/; HttpOnly; SameSite=Lax — see mint). */
const SESSION_COOKIE = "webui_session";

/**
 * Client-facing error sanitizer: absolute path-like tokens are replaced by
 * a single opaque `<path>` marker, whitespace collapsed, length capped —
 * local filesystem layout never leaks to the browser.
 *
 * Contract (L5): any path-like token → `<path>`, with NO recognizable
 * fragment left behind — not a spaced directory ("My Projects") and not the
 * filename. A path is an optional Windows drive letter, then 2+ slash- OR
 * backslash-separated segments; each segment may contain INTERNAL spaces
 * (a segment is one or more word chunks joined by spaces, e.g. `My Projects`),
 * so the whole run — leading separator through the last segment, spaces
 * included — is masked as one unit. Segment chars may be `=`, `+`, `@` and
 * non-ASCII (npm scoped `@scope/pkg+dep` deps, unicode dir names). Over-
 * masking an innocuous trailing word is safe (a sanitizer that masks too
 * much never leaks); under-masking is not, hence the whole-run mask.
 *
 * @param {string} msg the raw error message
 * @param {number} [maxLen] optional length cap applied AFTER masking
 *   (default 300). The plain error paths use the default; `safeOp` callers
 *   pass 2000 for child spawn/resume (the stderr tail must fit), and the
 *   `children` op passes the tail's own length (mask without extra
 *   truncation — the manager already caps it at STDERR_TAIL_MAX).
 */
export function sanitizeErrorMessage(msg, maxLen = 300) {
  return msg
    .replace(
      /(?:[A-Za-z]:)?(?:[\\/](?:[A-Za-z0-9._=@+\u00C0-\uFFFF-]+(?:[ \t]+[A-Za-z0-9._=@+\u00C0-\uFFFF-]+)*)){2,}/g,
      "<path>",
    )
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

/**
 * Per-key usage errors for ops with missing/blank arguments. Each key gets
 * a message that names the FIELD and the fix (the old single template only
 * made sense for the `path` key and rendered garbage — e.g.
 * `` `<dir>` /web-ui-dirs add `<dir>` `` — for `dir`).
 * @param {string} key argument name
 */
function usageError(key) {
  switch (key) {
    case "dir":
      return new Error(
        "dir: a spawn directory under an allowed dir is required (see /web-ui-dirs list)",
      );
    case "path":
      return new Error("path: a filesystem path is required");
    default:
      return new Error(`${key}: this argument is required`);
  }
}

// isCredentialRecord is the SHARED v2 credential-record validator, imported
// from ../_shared/webui-state.mjs (single source of truth — the /web-ui
// command in commands.ts uses the same function; the hex rules live there).

/**
 * Default credential KDF: PBKDF2-SHA256, 32-byte output, 32-byte salt decoded
 * from its hex form. Injectable per server via `opts.kdf` (tests) so the
 * 100k-iteration derivation can be counted without waiting on real crypto.
 *
 * ASYNC on purpose (availability fix): the stored format + iteration cost
 * are unchanged, but the derivation runs through the ASYNC crypto API (libuv
 * thread pool) instead of pbkdf2Sync. A synchronous 100k-iteration PBKDF2
 * burns tens of ms of the EVENT LOOP per auth attempt, so a cheap flood of
 * wrong passwords used to be a denial-of-service against the whole owner
 * process: the loop stall trips the fleet's ownership renewal + the members'
 * 500 ms ops polls, and stalls SIGTERM the web-UI RPC children. The async
 * form keeps the brute-force COST per attempt while removing the
 * event-loop block entirely.
 *
 * @param {string} password raw password from the `X-Web-UI-Password` header
 * @param {string} saltHex  64-hex (32-byte) salt from the stored record
 * @param {number} iter     PBKDF2 iteration count from the stored record
 * @returns {Promise<Buffer>} 32-byte derived digest
 */
async function defaultKdf(password, saltHex, iter) {
  return pbkdf2Async(password, Buffer.from(saltHex, "hex"), iter, 32, "sha256");
}

/**
 * Dispatch table for the `child_*` ops (web-UI child manager). Each
 * handler returns the result object `safeOp` wraps, preserving the exact
 * legacy shapes: child_get_commands → { commands }, child_ext_response →
 * { ok } (throws when the request id is unknown), child_close → { closed },
 * everything else → { data }.
 *
 * @type {Record<string, (body: any, mgr: any, snap: any) => Promise<Record<string, unknown>>>}
 */
const CHILD_OPS = {
  child_spawn: async (b, m) =>
    m.spawnChild({
      cwd: b.cwd,
      initialPrompt: b.initialPrompt,
      model: b.model,
      thinking: b.thinking,
    }),
  child_resume: async (b, m) =>
    m.resumeChild({ cwd: b.cwd, sessionFile: b.sessionFile }),
  child_prompt: async (b, m) => ({
    data: await m.prompt(b.id, b.message, b.behavior),
  }),
  child_steer: async (b, m) => ({ data: await m.steer(b.id, b.message) }),
  child_follow_up: async (b, m) => ({
    data: await m.followUp(b.id, b.message),
  }),
  child_abort: async (b, m) => ({ data: await m.abort(b.id) }),
  child_abort_bash: async (b, m) => ({ data: await m.abortBash(b.id) }),
  child_compact: async (b, m) => ({
    data: await m.compact(b.id, b.customInstructions),
  }),
  child_set_model: async (b, m) => ({
    data: await m.setModel(b.id, b.provider, b.modelId),
  }),
  child_cycle_model: async (b, m) => ({ data: await m.cycleModel(b.id) }),
  child_set_thinking: async (b, m) => ({
    data: await m.setThinkingLevel(b.id, b.level),
  }),
  child_new_session: async (b, m) => ({
    data: await m.newSession(b.id, b.parentSession),
  }),
  child_switch_session: async (b, m) => ({
    data: await m.switchSession(b.id, b.sessionPath),
  }),
  child_fork: async (b, m) => ({ data: await m.fork(b.id, b.entryId) }),
  child_clone: async (b, m) => ({ data: await m.clone(b.id) }),
  child_export_html: async (b, m) => ({
    data: await m.exportHtml(b.id, b.outputPath),
  }),
  child_get_entries: async (b, m) => ({
    data: await m.getEntries(b.id, b.since),
  }),
  child_get_tree: async (b, m) => ({ data: await m.getTree(b.id) }),
  child_get_session_stats: async (b, m) => ({
    data: await m.getSessionStats(b.id),
  }),
  child_set_session_name: async (b, m) => ({
    data: await m.setSessionName(b.id, b.name),
  }),
  child_get_session_id: async (b, m) => ({ data: await m.getSessionId(b.id) }),
  child_get_commands: async (b, m) => ({ commands: await m.getCommands(b.id) }),
  child_ext_pending: async (b, m) => ({ requests: m.pendingExtRequests(b.id) }),
  child_ext_response: async (b, m) => {
    // Type guard BEFORE touching the manager: a string/array `response`
    // would spread garbage (string → index keys) into the child's stdin
    // line even though `type`/`id` are pinned. Sibling handlers throw →
    // safeOp wraps into a 400.
    const resp = b.response ?? {};
    if (
      typeof b.reqId !== "string" ||
      b.reqId.length === 0 ||
      typeof resp !== "object" ||
      resp === null ||
      Array.isArray(resp)
    )
      throw new Error(
        "child_ext_response requires a string reqId and an object response",
      );
    const ok = m.respondExtension(b.id, b.reqId, resp);
    if (!ok) throw new Error("no such web-UI child or request");
    return { ok: true };
  },
  child_close: async (b, m) => ({ closed: m.closeChild(b.id) }),
};

/**
 * One fleet snapshot: the live owner, live members (dead pids filtered)
 * with `slotHeld`/`slotDegraded`/instance `token` merged from the
 * concurrency file, and `lostPrompts` — the pending-prompt outbox entries
 * whose owner is gone (dead OR recycled pid).
 * @typedef {{
 *   owner: { pid: number, [k: string]: unknown } | null,
 *   members: Array<{
 *     pid: number,
 *     startedAt: unknown,
 *     cwd: unknown,
 *     sessionFile: string | null,
 *     sessionName: string | null,
 *     mode: unknown,
 *     parentPid: unknown,
 *     subagent: boolean,
 *     slotHeld: boolean,
 *     slotDegraded: boolean,
 *     token: string
 *   }>,
 *   lostPrompts: Array<{
 *     pid: number,
 *     sessionFile: string | null,
 *     submittedAt: string,
 *     prompt: string
 *   }>,
 *   dangerous: Array<{
 *     sessionId: string,
 *     pid: number,
 *     count: number,
 *     lastCommand: string,
 *     lastDecision: string,
 *     lastSeen: string
 *   }>
 * }} FleetSnapshot
 */

/**
 * Build the current fleet snapshot for `fleet.update`: the live owner +
 * live members (dead pids filtered) with `slotHeld` merged in from the
 * concurrency file (running/idle display — read-only, no separate state
 * channel), plus `lostPrompts` — the pending-prompt outbox entries whose
 * owner is GONE (dead pid OR recycled pid — the non-blocking probe;
 * plans/pending-prompt-outbox.md): prompts that were queued for a
 * concurrency slot when their process crashed and have not been recovered
 * yet (the fleet view is the operator path; the TUI session_start handler
 * owns restore-to-editor). Read once per snapshot, like the other state
 * files. ASYNC (the lost-prompts verdict is the non-blocking probe); never
 * rejects (every failure degrades — liveness-only lost set, members/owner
 * intact).
 * @returns {Promise<FleetSnapshot>}
 */
export async function buildFleetSnapshot() {
  const state = readWebUiState();
  const owner = state && state.owner ? { ...state.owner } : null;
  // Read each state file ONCE per snapshot, not once per member: N members
  // must not mean N reads+parses of the concurrency file.
  const holding = slotsHolding();
  const degraded = degradedPids();
  const members = (state ? state.members : [])
    .filter((m) => pidAlive(m.pid))
    .map((m) => ({
      pid: m.pid,
      startedAt: m.startedAt,
      cwd: m.cwd,
      sessionFile: m.sessionFile ?? null,
      sessionName: m.sessionName ?? null,
      mode: m.mode,
      parentPid: m.parentPid,
      // Subagent flag (UI grouping under the parent's screen): pass
      // through the stored boolean only (the store keeps it as literal
      // true; absent for TUI/web-rpc members).
      subagent: m.subagent === true,
      slotHeld: holding.has(m.pid),
      // Degraded-run marker: this process ran (or is running) at least one
      // request WITHOUT a slot (queue-wait timeout / state failure). The
      // fleet view flags it "uncounted" instead of showing it misleadingly
      // idle while such a run is in flight. Reaped by pid liveness.
      slotDegraded: degraded.has(m.pid),
      // Per-process instance token (pid-recycling defense): carried in the
      // snapshot so the ops/tail handlers validate against it under the
      // shared lock at delivery time (the browser never sends it). It rides
      // the fleet.update frame too — harmless: the browser is loopback-only
      // and any local process can already read the state file.
      token: m.token,
    }));
  // Lost-while-queued prompts (gone owner pids — dead OR recycled — the
  // crash-recovery set). One shared read + one NON-BLOCKING verdict pass
  // per snapshot (the probe is memoized / in-flight-deduped process-wide:
  // at most one ps per distinct crashed owner per second); the fleet view
  // renders it as its own section so an operator can see/re-copy a lost
  // prompt even when no TUI reopens the crashed session. Live-owner
  // entries are excluded (the owner is still holding them in preflight —
  // not lost).
  const lostPrompts = (await lostPendingPromptsAsync()).map((e) => ({
    pid: e.pid,
    sessionFile: e.sessionFile,
    submittedAt: e.submittedAt,
    prompt: e.prompt,
  }));
  // Dangerous-scope flags (whatever the outcome): one record per session
  // that ran a dangerous-scope bash command this window (dead/aged ones
  // reaped by the same async probe pass). The browser keys these to
  // member cards by pid for the ⚠ badge.
  const dangerous = (await listDangerousCallsAsync()).map((r) => ({
    sessionId: r.sessionId,
    pid: r.pid,
    count: r.count,
    lastCommand: r.lastCommand,
    lastDecision: r.lastDecision,
    lastSeen: r.lastSeen,
  }));
  return { owner, members, lostPrompts, dangerous };
}

/** Pids currently holding a concurrency slot (never throws). */
function slotsHolding() {
  const out = new Set();
  try {
    const doc = JSON.parse(readFileSync(concurrencyStatePath(), "utf-8"));
    if (doc && Array.isArray(doc.slots)) {
      for (const s of doc.slots) {
        if (s && typeof s === "object" && pidAlive(s.pid)) out.add(s.pid);
      }
    }
  } catch {
    // no concurrency file / malformed → nobody marked running
  }
  return out;
}

/** Bounded entry history the tail reply carries (plan §3.5). */
export const TAIL_HISTORY_LIMIT = 200;
/**
 * Bounded read window for the ONE-SHOT dead-member replay (a late tail
 * re-attach after the member closed) — mirrors fleet-bridge's 512 KB
 * tail window: only the LAST ≤512 KB of the (frozen) session file is
 * ever read, never the whole file.
 */
const TAIL_REPLAY_BYTES = 512 * 1024;

/**
 * The sessionFile of a RECENTLY DEAD fleet member (raw state read).
 * readWebUiState() normalizes (reaps) dead pids out of the snapshot, so a
 * late tail re-attach after child close must look at the RAW file: a
 * closed member's entry lingers there until any live member's next tick
 * reaps it. Returns null when no raw member entry with that pid carries
 * a sessionFile. Never throws.
 * @param {number} pid
 * @returns {string | null}
 */
function deadMemberSessionFile(pid) {
  try {
    const raw = JSON.parse(readFileSync(webUiStatePath(), "utf-8"));
    const members = Array.isArray(raw?.members) ? raw.members : [];
    const m = members.find((x) => x && x.pid === pid);
    return m && typeof m.sessionFile === "string" ? m.sessionFile : null;
  } catch {
    return null;
  }
}

/**
 * SSE connection tracked by the backpressure registry.
 *
 * @typedef {{
 *   res: import("node:http").ServerResponse,
 *   pending: number,
 *   dropped: boolean
 * }} SseConn
 */

/**
 * SSE backpressure registry: tracks per-connection pending bytes and drops
 * consumers that buffer beyond `maxBufferedBytes`.
 *
 * Rationale: loopback-only dashboard; the browser's EventSource
 * auto-reconnects and the client re-fetches full state on reconnect, so
 * dropping a stalled consumer is safe and self-healing.
 *
 * @param {{ maxBufferedBytes?: number }} [opts]
 * @returns {{
 *   add: (res: import("node:http").ServerResponse) => SseConn,
 *   send: (conn: SseConn, text: string) => void,
 *   remove: (conn: SseConn) => void,
 *   closeAll: () => void,
 *   size: () => number,
 *   conns: Set<SseConn>
 * }}
 */
export function createSseRegistry({ maxBufferedBytes = 1_048_576 } = {}) {
  /** @type {Set<SseConn>} */
  const conns = new Set();

  /**
   * @param {import("node:http").ServerResponse} res
   * @returns {SseConn}
   */
  function add(res) {
    /** @type {SseConn} */
    const conn = { res, pending: 0, dropped: false };
    res.on("drain", () => {
      conn.pending = 0;
    });
    conns.add(conn);
    return conn;
  }

  /**
   * @param {SseConn} conn
   * @param {string} text
   */
  function send(conn, text) {
    if (conn.dropped) return;
    try {
      const ok = conn.res.write(text);
      if (ok === false) {
        conn.pending += Buffer.byteLength(text);
        if (conn.pending > maxBufferedBytes) drop(conn);
      }
    } catch {
      // write error (socket destroyed) — the req "close" handler cleans up
    }
  }

  /** @param {SseConn} conn */
  function drop(conn) {
    conn.dropped = true;
    remove(conn);
    try {
      conn.res.end();
    } catch {
      // already closed
    }
  }

  /** @param {SseConn} conn */
  function remove(conn) {
    conns.delete(conn);
  }

  /** Drop all tracked connections. */
  function closeAll() {
    for (const conn of [...conns]) drop(conn);
  }

  /** @returns {number} */
  function size() {
    return conns.size;
  }

  return { add, send, remove, closeAll, size, conns };
}

/**
 * Failed-auth allowance per peer before lockout, and the fixed window the
 * failure streak is measured in. 8 free guesses per minute per peer is far
 * beyond a legitimate user's typo rate (the dashboard remembers the
 * password for the tab) while bounding BOTH the credential-brute-force
 * rate and — more importantly pre-async-KDF — the per-window KDF work an
 * attacker can force the server to do.
 */
export const AUTH_FAIL_LIMIT = 8;
export const AUTH_FAIL_WINDOW_MS = 60_000;
/** Cap on simultaneously tracked peers: bounded memory under a flood. */
const AUTH_THROTTLE_MAX_PEERS = 4096;

/**
 * Side-table key for the SHARED throttle registry (repo idiom: see
 * `__littleCoderSubprocessRegistry` in _shared/subprocess.ts and
 * `__littleCoderSessionOutlineCache` in _shared/session-history.ts). jiti
 * gives every importing extension its OWN instance of this module, so a
 * module-scope Set would be invisible to a reset reached through a
 * different module copy — the registry lives on globalThis and every
 * instance shares it. Shape: `Set<AuthThrottleInstance>`.
 */
const AUTH_THROTTLE_REGISTRY_KEY = "__littleCoderWebUiAuthThrottles";

/**
 * The throttle instance shape returned by createAuthThrottle (also the
 * element type of the shared registry).
 * @typedef {{
 *   isThrottled: (peer: string) => boolean,
 *   recordFailure: (peer: string) => void,
 *   clear: (peer: string) => void,
 *   reset: () => void,
 * }} AuthThrottleInstance
 */

/** Lazily seed + fetch the shared throttle registry (globalThis side table). */
/** @returns {Set<AuthThrottleInstance>} */
function authThrottleRegistry() {
  const g = /** @type {Record<string, unknown>} */ (globalThis);
  if (!(g[AUTH_THROTTLE_REGISTRY_KEY] instanceof Set)) {
    g[AUTH_THROTTLE_REGISTRY_KEY] = new Set();
  }
  return /** @type {Set<AuthThrottleInstance>} */ (
    g[AUTH_THROTTLE_REGISTRY_KEY]
  );
}

/**
 * Test hook: the shared throttle registry itself — the identical Set
 * stored on `globalThis.__littleCoderWebUiAuthThrottles` (seed/assert the
 * dedup; same convention as `__getSubprocessRegistry`).
 * @returns {Set<AuthThrottleInstance>}
 */
export function __getWebUiAuthThrottleRegistry() {
  return authThrottleRegistry();
}

/**
 * Test seam: wipe the streak state of EVERY throttle created by ANY module
 * instance of this file, so each test starts with a fresh (un-throttled)
 * peer budget. The lockout itself keeps standard semantics — the CORRECT
 * password does NOT bypass an active lockout — so the legitimate way for
 * a test to start clean is this reset, never an auth-path bypass: nothing
 * in the request path ever calls it.
 */
export function resetWebUiAuthThrottles() {
  for (const t of authThrottleRegistry()) {
    try {
      t.reset();
    } catch {
      // a foreign Set member installed under our key must not break the
      // sweep (defensive: the registry is a globalThis side table)
    }
  }
}

/**
 * Per-peer failed-auth throttle: a fixed-window count-then-lockout.
 *
 * Granularity + trust: keyed by the SOCKET PEER address the kernel
 * accepted, never a request header — same reasoning as originAllowed
 * (DNS rebinding): X-Forwarded-For / Host / any in-band value is
 * attacker-chosen bytes, and there is no trusted proxy in front of this
 * server; the TCP peer address is the only non-forgeable connection
 * identity (full source spoofing cannot complete a TCP handshake). On the
 * loopback bind EVERY peer is 127.0.0.1, so the throttle degrades to
 * per-server there — accepted: the loopback threat is one local user,
 * and the lockout is short (window expiry, or ANY successful auth clears
 * the streak). On the password-gated 0.0.0.0 bind the per-IP granularity
 * is what keeps one flooded address from locking out the rest of the LAN.
 *
 * Semantics: `recordFailure` starts/extends a streak; once the streak
 * reaches `limit`, `isThrottled` is true until `windowMs` after the
 * streak's FIRST failure (fixed window — an attacker who keeps trying
 * does NOT slide their own lockout). After expiry the peer gets a fresh
 * `limit`-attempt budget, so worst-case forced KDF work is
 * `limit × windowMs` — bounded. `clear` (a successful auth) wipes the
 * streak: legitimate use never accumulates lockout.
 *
 * Injectable `now` keeps tests hermetic (no real sleeps); production uses
 * Date.now.
 *
 * @param {{limit?: number, windowMs?: number, maxPeers?: number, now?: () => number}} [opts]
 */
export function createAuthThrottle(opts = {}) {
  const limit =
    typeof opts.limit === "number" && opts.limit > 0
      ? opts.limit
      : AUTH_FAIL_LIMIT;
  const windowMs =
    typeof opts.windowMs === "number" && opts.windowMs > 0
      ? opts.windowMs
      : AUTH_FAIL_WINDOW_MS;
  const maxPeers =
    typeof opts.maxPeers === "number" && opts.maxPeers > 0
      ? opts.maxPeers
      : AUTH_THROTTLE_MAX_PEERS;
  const now = typeof opts.now === "function" ? opts.now : () => Date.now();
  /** @type {Map<string, {count: number, windowStart: number}>} */
  const streaks = new Map();

  function isThrottled(peer) {
    const e = streaks.get(peer);
    if (!e) return false;
    if (now() - e.windowStart > windowMs) {
      streaks.delete(peer); // stale streak: freed, and reaped on touch
      return false;
    }
    return e.count >= limit;
  }

  function recordFailure(peer) {
    const t = now();
    const e = streaks.get(peer);
    if (!e || t - e.windowStart > windowMs) {
      streaks.set(peer, { count: 1, windowStart: t });
    } else {
      e.count += 1;
    }
    if (streaks.size > maxPeers) {
      // Evict the OLDEST streak (the nearest to expiring anyway): a flood
      // of distinct peers must not grow this Map without bound. Dropping
      // an entry only ever frees a peer whose window was nearly over.
      let oldestKey = null;
      let oldest = Infinity;
      for (const [k, v] of streaks) {
        if (v.windowStart < oldest) {
          oldest = v.windowStart;
          oldestKey = k;
        }
      }
      if (oldestKey !== null) streaks.delete(oldestKey);
    }
  }

  function clear(peer) {
    streaks.delete(peer);
  }

  /** Wipe ALL tracked peers (test seam — see resetWebUiAuthThrottles). */
  function reset() {
    streaks.clear();
  }

  /** @type {AuthThrottleInstance} */
  const throttle = { isThrottled, recordFailure, clear, reset };
  // Register on the SHARED side table so resetWebUiAuthThrottles reaches
  // this instance even when it was created through a different module copy
  // of this file (jiti per-extension instances — see the registry key).
  authThrottleRegistry().add(throttle);
  return throttle;
}

/**
 * Start the web-UI server. Resolves to the handle once the port is bound;
 * REJECTS with the listen error (EADDRINUSE included) — the caller (index.ts)
 * must treat a failed bind as "not claiming ownership". Bind host: 127.0.0.1
 * unless a well-formed web-UI password record is set (via getPasswordHash),
 * in which case 0.0.0.0 — and the bind re-converges on the ≤1 Hz poll tick
 * whenever the record is set/clear, so a /web-ui-password set/clear moves the
 * bind within one tick WITHOUT a restart (handle.host tracks the LIVE bind).
 *
 * @param {{port?: number, staticDir?: string, pollMs?: number, createServer?: typeof createServer, ownerPid?: number, tailPollMs?: number, enqueueOp?: (pid: number, op: Record<string, unknown>, opts?: {token?: string}) => Promise<{ok: boolean, error?: string}>, sseMaxBufferedBytes?: number, getPasswordHash?: () => unknown, getAllowedOrigins?: () => unknown, authFailLimit?: number, authFailWindowMs?: number, kdf?: (password: string, saltHex: string, iter: number) => import("node:buffer").Buffer | Promise<import("node:buffer").Buffer>, streamTicketTtlMs?: number, streamTicketsMax?: number, sessionTtlMs?: number, sessionsMax?: number, ownerControls?: import("./owner-controls.ts").OwnerControls | null, rpcMgr?: import("./rpc-children.ts").RpcChildManager | null, addAllowedDir?: (dir: string) => Promise<{ok: boolean, error?: string}>, removeAllowedDir?: (dir: string) => Promise<{ok: boolean, error?: string}>, workflowAgents?: (cwd: string) => Array<Record<string, unknown>> | Promise<Array<Record<string, unknown>>>, workflowRunStatus?: (childId: number) => Record<string, unknown> | {run: Record<string, unknown> | null, probe: "ok" | "transient" | "closed", sessionId?: string | null} | null | Promise<Record<string, unknown> | {run: Record<string, unknown> | null, probe: "ok" | "transient" | "closed", sessionId?: string | null} | null>, readDelegationTranscript?: (path: unknown) => {history: Array<Record<string, unknown>>, historyLimit: number, truncated: boolean} | null | Promise<{history: Array<Record<string, unknown>>, historyLimit: number, truncated: boolean} | null>, workflowSessionChanged?: (childId: number, options?: {preserveMarker?: boolean}) => void | Promise<void>, workflowList?: (cwd: string) => Array<Record<string, unknown>> | {visible: Array<Record<string, unknown>>} | Promise<Array<Record<string, unknown>> | {visible: Array<Record<string, unknown>>}>, workflowGateRefusal?: (cwd: string, name: string, scope: string, action?: string) => string | null | Promise<string | null>, workflowSettings?: (cwd: string) => {maxFanOut?: number} | Promise<{maxFanOut?: number}>, workflowVisible?: (cwd: string) => Array<Record<string, unknown>> | {visible: Array<Record<string, unknown>>} | Promise<Array<Record<string, unknown>> | {visible: Array<Record<string, unknown>>}>, workflowGate?: (cwd: string, name: string, scope: string, action?: string) => string | null | Promise<string | null>, resolveWorkflowSettings?: (cwd: string) => {maxFanOut?: number} | Promise<{maxFanOut?: number}>, workflowMaxFanOut?: (cwd: string) => number | Promise<number>}} [opts]
 * @returns {Promise<{port: number, host: string, close: () => void}>}
 */
export function startWebUiServer(opts = {}) {
  // Default to the RESOLVED port (WEBUI_PORT env / little_coder.web_ui_port
  // override / 15151) so a caller that omits `port` binds where the banner,
  // commands, and health probes say it binds (index.ts passes it explicitly).
  const port = opts.port ?? getWebUiPort();
  // The actually-bound port (port 0 → ephemeral): captured in the listen
  // callback, read by originAllowed().
  let actualPort = port;
  const staticDir = opts.staticDir ?? WWW_DIR;
  const pollMs =
    typeof opts.pollMs === "number" && opts.pollMs > 0
      ? opts.pollMs
      : DEFAULT_FLEET_POLL_MS;
  const createHttpServer = opts.createServer ?? createServer;
  const ownerPid =
    typeof opts.ownerPid === "number" ? opts.ownerPid : process.pid;
  const enqueueOp =
    typeof opts.enqueueOp === "function" ? opts.enqueueOp : queueOp;
  const tailPollMs =
    typeof opts.tailPollMs === "number" && opts.tailPollMs > 0
      ? opts.tailPollMs
      : 2000;
  // P3 owner control surface + RPC child manager (owner process only).
  const ownerControls = opts.ownerControls ?? null;
  const rpcMgr = opts.rpcMgr ?? null;
  const addAllowedDir =
    typeof opts.addAllowedDir === "function" ? opts.addAllowedDir : null;
  const removeAllowedDir =
    typeof opts.removeAllowedDir === "function" ? opts.removeAllowedDir : null;
  // Workflow op callbacks (the workflow.* ops' disk-touching halves that
  // live in the TS extension tree — server.mjs stays plain ESM and cannot
  // import .ts files):
  //   workflowAgents(cwd)   → the agent catalog for the editor's subagent
  //                           node inspector (discoverAgentCatalog).
  //   workflowRunStatus(id) → the NEWEST workflow run-state marker for web-UI
  //                           child `id` (child session id → delegation dir
  //                           → newest `<runId>/state.json`), or null.
  //   workflowList(cwd)     → the TUI's trust-filtered visible listing.
  //   workflowGateRefusal(…)→ the TUI's open/save/delete/run policy decision.
  //   workflowSettings(cwd) → resolveWorkflowSettings(cwd), including maxFanOut.
  const workflowAgents =
    typeof opts.workflowAgents === "function" ? opts.workflowAgents : null;
  const workflowRunStatus =
    typeof opts.workflowRunStatus === "function"
      ? opts.workflowRunStatus
      : null;
  const readDelegationTranscript =
    typeof opts.readDelegationTranscript === "function"
      ? opts.readDelegationTranscript
      : null;
  const workflowSessionChanged =
    typeof opts.workflowSessionChanged === "function"
      ? opts.workflowSessionChanged
      : null;
  // Coalesce concurrent status requests for the same child. The browser's
  // single-flight poll prevents the common case; this also covers reloads
  // and two tabs without issuing duplicate getSessionId RPCs.
  const workflowStatusInFlight = new Map();
  const workflowStatusGeneration = new Map();
  const workflowList =
    typeof opts.workflowList === "function"
      ? opts.workflowList
      : typeof opts.workflowVisible === "function"
        ? opts.workflowVisible
        : null;
  const workflowGate =
    typeof opts.workflowGateRefusal === "function"
      ? opts.workflowGateRefusal
      : typeof opts.workflowGate === "function"
        ? opts.workflowGate
        : null;
  const workflowSettings =
    typeof opts.workflowSettings === "function"
      ? opts.workflowSettings
      : typeof opts.resolveWorkflowSettings === "function"
        ? opts.resolveWorkflowSettings
        : null;
  const workflowMaxFanOut =
    typeof opts.workflowMaxFanOut === "function"
      ? opts.workflowMaxFanOut
      : null;
  const sseMaxBufferedBytes =
    typeof opts.sseMaxBufferedBytes === "number" && opts.sseMaxBufferedBytes > 0
      ? opts.sseMaxBufferedBytes
      : 1_048_576;
  // Lazy credential-record callback (see WebUiServerOpts.getPasswordHash):
  // consulted PER REQUEST so a /web-ui-password set/clear applies WITHOUT
  // a server restart. index.ts always provides one, so even the no-
  // password path performs a cheap settings read per request (accepted);
  // the malformed-record fail-closed check (see readPasswordHash) rides
  // that same read.
  const getPasswordHash =
    typeof opts.getPasswordHash === "function" ? opts.getPasswordHash : null;
  // Non-loopback origin allowlist for the same-origin gate (see
  // originAllowed): a LAZY callback (same contract as getPasswordHash, so
  // a settings edit applies without a restart). index.ts wires
  // getWebUiAllowedOrigins (WEBUI_ALLOWED_ORIGINS env /
  // little_coder.web_ui_allowed_origins). Absent → loopback forms ONLY:
  // a caller that never configures origins can never be reached under a
  // non-loopback Origin, which is the fail-closed default.
  const getAllowedOrigins =
    typeof opts.getAllowedOrigins === "function"
      ? opts.getAllowedOrigins
      : null;
  // Failed-auth throttle (see createAuthThrottle): per-socket-peer
  // count-then-lockout over the password gate. Test knobs mirror the
  // scalar opts style of streamTicketTtlMs above.
  const authThrottle = createAuthThrottle({
    limit: opts.authFailLimit,
    windowMs: opts.authFailWindowMs,
  });
  // Credential KDF (see defaultKdf): injectable for tests.
  const kdf = typeof opts.kdf === "function" ? opts.kdf : defaultKdf;
  // Single-slot KDF cache, SERVER-INSTANCE scope: the 100k-iteration
  // derivation runs once per (record, password) pair, not per request. The
  // candidate password lives in this one in-memory slot (loopback-only,
  // single-user) so a repeated submission skips the re-derive; any change to
  // the stored record or to the password re-derives. Never logged.
  let kdfCache = null;
  // SSE stream tickets (B3): ticket → expiresAt. Server-INSTANCE scope (NOT
  // module scope) so two servers in tests never share tickets. Short-lived
  // ONE-SHOT credentials exchanged for a single /events connection — the
  // durable credential (the stored KDF record) is verified via the
  // `X-Web-UI-Password` header on /api/* and never sits in a URL
  // (history/logs/referrers).
  const streamTickets = new Map();
  const streamTicketTtlMs =
    typeof opts.streamTicketTtlMs === "number" && opts.streamTicketTtlMs > 0
      ? opts.streamTicketTtlMs
      : STREAM_TICKET_TTL_MS;
  const streamTicketsMax =
    typeof opts.streamTicketsMax === "number" && opts.streamTicketsMax > 0
      ? opts.streamTicketsMax
      : STREAM_TICKETS_MAX;
  // One-time console.warn guard for a malformed stored hash (see
  // readPasswordHash).
  let warnedInvalidHash = false;

  /**
   * Drop expired stream tickets. Shared by BOTH auth gates and the
   * `stream_ticket` mint op: with no password set the /events gate never
   * reaches the ticket lookup, so minting must sweep too or unredeemed
   * tickets accumulate forever (S1).
   */
  function sweepStreamTickets() {
    const now = Date.now();
    for (const [t, exp] of streamTickets) {
      if (exp <= now) streamTickets.delete(t);
    }
  }

  // ── Dashboard session cookies (raw-password custody) ──────────────────
  // token → { expiresAt, credKey }. Server-INSTANCE scope (restart drops
  // every session — the browser just re-prompts). The token is a random
  // 32-byte handle: NOTHING about the credential is derivable from it.
  // credKey binds the token to the credential GENERATION (salt:iter:hash):
  // setting a new password invalidates every outstanding session, because
  // an old cookie must not outlive the password it was earned with.
  //
  // Why a cookie AND the header: the header keeps working for scripted
  // local clients (curl has no cookie jar); the cookie exists because a
  // BROWSER must not store the raw password — sessionStorage/localStorage
  // are readable by any same-origin script (XSS) and by every local
  // process that can read browser state, so the client now authenticates
  // ONCE, holds the password in memory only for the duration of that one
  // request, and thereafter rides this HttpOnly cookie (invisible to
  // JavaScript). Residual (accepted): the dashboard is plain HTTP, so on
  // the password-gated LAN bind the session cookie — like the raw header
  // before it — travels in cleartext (SSH tunnel is the documented answer);
  // `Secure` is therefore impossible here (a Secure cookie over http is
  // simply dropped). SameSite=Lax + the strict origin gate cover forced
  // cross-site POSTs; the cookie never attaches cross-origin (jar is
  // keyed by host, and DNS-rebound hosts are rejected by the origin gate
  // anyway). A 401 clears the cookie server-side, so a wrong/rotated/
  // expired session can never wedge the client in a 401 loop.
  const sessions = new Map();
  const sessionTtlMs =
    typeof opts.sessionTtlMs === "number" && opts.sessionTtlMs > 0
      ? opts.sessionTtlMs
      : SESSION_TTL_MS;
  const sessionsMax =
    typeof opts.sessionsMax === "number" && opts.sessionsMax > 0
      ? opts.sessionsMax
      : SESSIONS_MAX;

  /** The credential generation a session token is bound to. */
  function credKeyOf(record) {
    return `${record.salt}:${record.iter}:${record.hash}`;
  }

  /** The session cookie's token value on this request, or "". */
  function sessionTokenOf(req) {
    const raw = req.headers.cookie;
    if (typeof raw !== "string" || raw.length === 0) return "";
    for (const part of raw.split(";")) {
      const eq = part.indexOf("=");
      if (eq < 0) continue;
      if (part.slice(0, eq).trim() === SESSION_COOKIE) {
        return part.slice(eq + 1).trim();
      }
    }
    return "";
  }

  /**
   * Does this request carry a LIVE session token for the CURRENT credential
   * generation? Expired/unknown/rotated-out tokens are dropped (they must
   * not linger in the map) and count as no-session (the caller then falls
   * through to the header credential / failure accounting).
   */
  function sessionAuthOk(req, record) {
    sweepSessions();
    const token = sessionTokenOf(req);
    if (!token) return false;
    const entry = sessions.get(token);
    if (!entry) return false;
    if (entry.expiresAt <= Date.now() || entry.credKey !== credKeyOf(record)) {
      sessions.delete(token);
      return false;
    }
    return true;
  }

  function sweepSessions() {
    const now = Date.now();
    for (const [t, e] of sessions) {
      if (e.expiresAt <= now) sessions.delete(t);
    }
  }

  /**
   * Mint a session token and return its Set-Cookie header value. At the
   * cap the mint SILENTLY no-ops (no Set-Cookie) — the header credential
   * still works; this only degrades the cookie convenience.
   */
  function mintSessionCookie(record) {
    sweepSessions();
    if (sessions.size >= sessionsMax) return "";
    const token = randomBytes(32).toString("hex");
    sessions.set(token, {
      expiresAt: Date.now() + sessionTtlMs,
      credKey: credKeyOf(record),
    });
    return (
      `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; ` +
      `Max-Age=${Math.floor(sessionTtlMs / 1000)}`
    );
  }

  /** Expire the client's session cookie (sent with every 401 that carried
   * one, so stale credentials cannot loop the client through 401s). */
  function clearSessionCookie() {
    return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;
  }

  /**
   * Is `ownerPid` the recorded live owner within `snap`? The per-request
   * snapshot is built ONCE at the top of the ops request path (B4) and
   * shared — ownership is decided from that same read.
   * @param {FleetSnapshot} snap
   */
  function isOwnerNow(snap) {
    return snap.owner !== null && snap.owner.pid === ownerPid;
  }
  function requireOwner(snap) {
    if (!isOwnerNow(snap)) throw new Error("owner only");
  }
  function requireControls() {
    if (!ownerControls) throw new Error("owner controls unavailable");
  }
  function requireMgr() {
    if (!rpcMgr) throw new Error("web-UI child manager unavailable");
  }
  /**
   * Expand + allowlist-check a workflow op's `cwd` (the B5 dir policy for
   * workflow files: the browser must not read/write workflow JSON in
   * arbitrary local dirs). Throws 400 on a missing/foreign dir.
   * @param {FleetSnapshot} snap
   * @param {unknown} raw the raw `body.cwd` value
   * @returns {string} the expanded, allowlist-verified cwd
   */
  function requireWorkflowCwd(snap, raw) {
    requireMgr();
    if (typeof raw !== "string" || raw.trim() === "")
      throw new Error("cwd: a workflow directory is required");
    const cwd = expandHome(raw.trim());
    if (!isAllowedDir(cwd, rpcMgr.listAllowedDirs()))
      throw new Error("directory is not on the web-UI spawn allowlist");
    return cwd;
  }
  /**
   * Sanitize + validate a workflow op's `body.name`. Throws 400 when the
   * sanitized name is not a valid workflow name.
   * @param {any} body the parsed op body
   * @returns {string} the valid workflow name
   */
  function requireWorkflowName(body) {
    const name = sanitizeWorkflowName(body.name);
    if (!isValidWorkflowName(name))
      throw new Error(
        "workflow name is invalid (a-z0-9_-, starts with a-z0-9)",
      );
    return name;
  }

  // The production owner always injects the workflow-gates.ts policy from
  // index.ts. These plain-ESM fallbacks keep startWebUiServer useful to
  // standalone callers/tests without importing TS, while preserving the
  // same fail-closed trust matrix. Do not replace the injected callbacks
  // with these fallbacks in the owner wiring: workflow-gates.ts remains the
  // single policy implementation used by the TUI.
  function fallbackProjectTrusted(cwd) {
    try {
      const resolved = resolveLittleCoderSettings(cwd);
      return isProjectTrustedFailClosed(cwd, resolved.defaultProjectTrust);
    } catch {
      return false;
    }
  }

  function fallbackVisibleWorkflows(cwd) {
    const trusted = fallbackProjectTrusted(cwd);
    return listWorkflows(cwd).filter((w) => w.scope !== "project" || trusted);
  }

  async function visibleWorkflowList(cwd) {
    if (!workflowList) return fallbackVisibleWorkflows(cwd);
    const result = await workflowList(cwd);
    // Accept both the listing array and visibleWorkflows()'s envelope so
    // small test/standalone adapters can use either shape.
    return Array.isArray(result) ? result : result?.visible || [];
  }

  function workflowRefusalMessage(name, action, scope) {
    if (action === "delete" && scope === "bundled")
      return `cannot delete — bundled workflow "${name}" is read-only`;
    if (action === "open")
      return `Workflow "${name}" is project-scoped and this project is not trusted — trust the project (/trust) to open project workflows.`;
    if (action === "run")
      return `Workflow "${name}" is project-scoped and this project is not trusted — trust the project (/trust) to run project workflows.`;
    if (action === "delete")
      return "cannot delete — this project is not trusted (project workflows are fail-closed)";
    return "cannot save — this project is not trusted (project workflows are fail-closed)";
  }

  async function workflowActionRefusal(cwd, name, scope, action) {
    if (workflowGate) {
      // Preserve the canonical gate's two run call shapes: unresolved names
      // use (cwd, name, "run"), while a loaded document uses its scope plus
      // the explicit run action.
      const refusal =
        action === "run" && !scope
          ? await workflowGate(cwd, name, "run")
          : await workflowGate(cwd, name, scope || "project", action);
      if (refusal) return refusal;
      // The shared gate intentionally treats bundled as visible for open;
      // storage itself is read-only, so the web surface refuses delete even
      // when an injected policy callback allows the action.
      if (action === "delete" && scope === "bundled")
        return `cannot delete — bundled workflow "${name}" is read-only`;
      return null;
    }
    if (action === "delete" && scope === "bundled")
      return workflowRefusalMessage(name, action, scope);
    const trusted = fallbackProjectTrusted(cwd);
    if (trusted) return null;
    if (action === "run") {
      const resolvedScope = scope || workflowScope(cwd, name);
      if (resolvedScope)
        return resolvedScope === "project"
          ? workflowRefusalMessage(name, action, resolvedScope)
          : null;
      // No loadable document: a malformed project-only file still fails
      // closed; an actually absent name retains the normal not-found path.
      return existsSync(join(workflowsDirs(cwd).project, `${name}.json`))
        ? workflowRefusalMessage(name, action, "project")
        : null;
    }
    if (action === "open" || action === "delete") {
      if (scope === "project")
        return workflowRefusalMessage(name, action, scope);
      return null; // global + bundled open; global delete remains allowed
    }
    // Saving always writes a project override, even for a global/bundled
    // source, so an untrusted project may not save any of them.
    return workflowRefusalMessage(name, action, scope);
  }

  /** A cheap, filesystem-backed revision for the browser's wfDocFor memo.
   *  It covers external edits as well as saves made by another tab, and the
   *  trust bit covers a /trust change without requiring a server restart. */
  function workflowFileRevision(dir, name) {
    try {
      const st = statSync(join(dir, `${name}.json`));
      return `${st.mtimeMs}:${st.size}:${st.ino}:${st.ctimeMs}`;
    } catch {
      return "missing";
    }
  }

  function workflowDocVersion(cwd, name) {
    const dirs = workflowsDirs(cwd);
    let trusted = "0";
    try {
      trusted = fallbackProjectTrusted(cwd) ? "1" : "0";
    } catch {
      trusted = "0";
    }
    return [
      trusted,
      workflowFileRevision(dirs.project, name),
      workflowFileRevision(dirs.global, name),
      workflowFileRevision(dirs.bundled, name),
    ].join("|");
  }

  function workflowTreeVersion(cwd) {
    const dirs = workflowsDirs(cwd);
    let trusted = "0";
    try {
      trusted = fallbackProjectTrusted(cwd) ? "1" : "0";
    } catch {
      trusted = "0";
    }
    const scopes = [];
    for (const dir of [dirs.project, dirs.global, dirs.bundled]) {
      try {
        const files = readdirSync(dir).sort();
        scopes.push(
          files
            .map((file) => {
              try {
                const st = statSync(join(dir, file));
                return `${file}:${st.mtimeMs}:${st.size}:${st.ino}:${st.ctimeMs}`;
              } catch {
                return `${file}:missing`;
              }
            })
            .join(","),
        );
      } catch {
        scopes.push("missing");
      }
    }
    return [trusted, ...scopes].join("|");
  }

  function projectWorkflowFileExists(cwd, name) {
    if (!isValidWorkflowName(name)) return false;
    return existsSync(join(workflowsDirs(cwd).project, `${name}.json`));
  }

  function projectWorkflowFileLoadable(cwd, name) {
    if (!projectWorkflowFileExists(cwd, name)) return false;
    try {
      const doc = JSON.parse(
        readFileSync(join(workflowsDirs(cwd).project, `${name}.json`), "utf8"),
      );
      return doc !== null && typeof doc === "object" && !Array.isArray(doc);
    } catch {
      return false;
    }
  }

  function workflowRunName(run) {
    if (!run || typeof run !== "object") return null;
    let raw = run.commandArgs ?? run.prompt ?? run.name;
    if (typeof raw !== "string") return null;
    raw = raw.trim();
    if (/^\/workflow(?:\s|$)/.test(raw))
      raw = raw.slice("/workflow".length).trim();
    if (!raw || raw.startsWith("{") || raw.startsWith("/")) return null;
    const match = raw.match(/^([a-z0-9][a-z0-9_-]*)(?:\s|$)/i);
    return match?.[1] ?? null;
  }

  function positiveFanOut(value) {
    if (typeof value === "number" && Number.isFinite(value) && value > 0)
      return Math.trunc(value);
    if (typeof value === "string") {
      const n = Number.parseInt(value, 10);
      if (Number.isFinite(n) && n > 0) return n;
    }
    return null;
  }

  function fallbackWorkflowMaxFanOut(cwd) {
    try {
      const resolved = resolveLittleCoderSettings(cwd);
      const trusted = isProjectTrustedFailClosed(
        cwd,
        resolved.defaultProjectTrust,
      );
      const workflows =
        /** @type {any} */ (resolveKey(resolved, "workflows", trusted)) || {};
      return positiveFanOut(workflows?.maxFanOut) ?? DEFAULT_MAX_FAN_OUT;
    } catch {
      return DEFAULT_MAX_FAN_OUT;
    }
  }

  async function maxFanOutFor(cwd, body) {
    // Validation without cwd is deliberately pure: no settings/disk read.
    if (!cwd) {
      return typeof body?.maxFanOut === "number"
        ? body.maxFanOut
        : DEFAULT_MAX_FAN_OUT;
    }
    if (workflowSettings) {
      const settings = await workflowSettings(cwd);
      const configured = positiveFanOut(settings?.maxFanOut);
      if (configured !== null) return configured;
    }
    if (workflowMaxFanOut) {
      const configured = positiveFanOut(await workflowMaxFanOut(cwd));
      if (configured !== null) return configured;
    }
    return fallbackWorkflowMaxFanOut(cwd);
  }

  /**
   * Run a guarded op; `fn` returns a plain result object or throws.
   * "owner only" → 403; other errors → 400. Never lets a rejection escape
   * the async request handler.
   * @param {import("node:http").ServerResponse} res
   * @param {() => Promise<unknown> | unknown} fn
   * @param {number} [errorMaxLen] cap for sanitizeErrorMessage when the op
   *   rejects (default 300); child spawn/resume pass 2000 so the stderr
   *   tail in a failed-spawn error survives the mask.
   */
  async function safeOp(res, fn, errorMaxLen) {
    try {
      const out = await fn();
      sendJson(res, 200, {
        ok: true,
        ...(out && typeof out === "object" ? out : { value: out }),
      });
    } catch (err) {
      const msg = String(err && err.message ? err.message : err);
      sendJson(res, msg === "owner only" ? 403 : 400, {
        ok: false,
        error: sanitizeErrorMessage(msg, errorMaxLen),
      });
    }
  }

  /**
   * The operator-configured non-loopback origin allowlist, read lazily for
   * THIS request. Fail-closed on ambiguity: absent callback, a non-array
   * return, or a THROW (settings unreadable) all collapse to `[]` — the
   * loopback forms below are unaffected, but every non-loopback origin is
   * rejected until the configuration reads cleanly again. Entry shape
   * validation (exact `http(s)://host[:port]` origins) lives in the
   * resolver (getWebUiAllowedOrigins, _shared/webui-state.mjs).
   * @returns {string[]}
   */
  function currentAllowedOrigins() {
    if (!getAllowedOrigins) return [];
    try {
      const v = getAllowedOrigins();
      if (!Array.isArray(v)) return [];
      return v.filter((o) => typeof o === "string");
    } catch {
      return []; // unknown allowlist → loopback-only (deny is the safe direction)
    }
  }

  /**
   * Same-origin CSRF guard (see file header): absent Origin+Referer →
   * allow (non-browser clients); unparseable Referer → treated as absent;
   * present → must be an EXPLICITLY trusted origin: the loopback forms
   * (127.0.0.1 / localhost on the actual bound port) or an entry of the
   * operator-configured allowlist (currentAllowedOrigins). Nothing else —
   * and ABOVE ALL not the request's own Host header.
   *
   * WHY the Host echo is gone (DNS-rebinding, the blocker this replaces):
   * the old gate also accepted `http://<Host header>`, reasoning a
   * cross-origin page's Origin can never equal the host it was addressed
   * to. That is false: a hostile DNS zone with TTL 0 re-resolves
   * attacker.tld to 127.0.0.1 inside the victim's browser, and the page at
   * http://attacker.tld then sends `Origin: http://attacker.tld` WITH
   * `Host: attacker.tld` — the echo matched, the gate opened, and the
   * whole control plane (child_spawn, workflow.run, owner_control,
   * /events transcript reads) fell to a hostile page; with the DEFAULT
   * no-password posture that is arbitrary-bash-class compromise from a
   * drive-by visit. Chromium's Private Network Access blocks part of the
   * pattern but only for Chromium clients — a server must never outsource
   * its CSRF posture to the victim's browser. Any header (Host included)
   * is attacker-chosen bytes on the wire and can never be a trust anchor;
   * only server-side configuration can, hence the explicit allowlist.
   *
   * Residual trade-off, stated honestly: the LAN / 0.0.0.0 bind is
   * PLAINTEXT HTTP — an allowlisted origin is the operator declaring the
   * network segment trusted (password + traffic readable in-band, and any
   * attacker on-segment could itself bind that hostname via ARP/DNS to
   * serve the page). What makes a non-loopback origin acceptable is the
   * explicit opt-in, not anything the request asserts.
   */
  function originAllowed(req) {
    let origin = req.headers.origin;
    if (typeof origin !== "string") {
      const referer = req.headers.referer;
      if (typeof referer === "string") {
        try {
          origin = new URL(referer).origin;
        } catch {
          // unparseable referer — treat as absent
        }
      }
    }
    if (typeof origin !== "string") return true;
    if (
      origin === `http://127.0.0.1:${actualPort}` ||
      origin === `http://localhost:${actualPort}`
    ) {
      return true;
    }
    // Exact string match against the configured set — never a substring,
    // suffix, or wildcard, and never anything derived from req.headers.
    return currentAllowedOrigins().includes(origin);
  }

  const registry = createSseRegistry({ maxBufferedBytes: sseMaxBufferedBytes });
  let pollTimer = null;
  let lastSnapshotJson = "";
  // P6: server-INSTANCE-scoped fleet-snapshot freshness cache, shared by the
  // ≤1 Hz poll loop AND the per-request ops path (one cache, not two — the
  // poll's snapshot is what a request reuses, and vice-versa). A request reuses
  // the last built snapshot when it is younger than SNAPSHOT_FRESH_MS; otherwise
  // it rebuilds. 250 ms bounds ops-path staleness to a quarter of the ≤1 Hz
  // poll tick while collapsing bursty request bursts (N near-simultaneous
  // /api/ops reads the state file once, not N times). The initial SSE
  // fleet.update frame stays FRESH (its call site builds directly, never from
  // the cache); this cache dedupes the per-request read + the poll's read of
  // the SAME underlying state. The rebuild is ASYNC (the non-blocking
  // recycled-pid probe) and in-flight deduped: concurrent callers in the same
  // tick share ONE build instead of stacking state reads + probes.
  const SNAPSHOT_FRESH_MS = 250;
  /** @type {{at: number, snap: FleetSnapshot} | null} */
  let snapshotCache = null;
  /** @type {Promise<FleetSnapshot> | null} */
  let snapshotBuildInFlight = null;
  /**
   * The fleet snapshot, reusing the last build when it is still fresh
   * (< SNAPSHOT_FRESH_MS old), otherwise rebuilding — the rebuild is
   * NON-BLOCKING (the lost-prompts verdict awaits the recycled-pid probe)
   * and in-flight deduped (concurrent callers share one build). Never
   * rejects (the poll caller keeps its own guard; the per-request caller
   * is wrapped by the ops handler).
   * @returns {Promise<FleetSnapshot>}
   */
  async function getFleetSnapshot() {
    const now = Date.now();
    if (snapshotCache !== null && now - snapshotCache.at <= SNAPSHOT_FRESH_MS) {
      return snapshotCache.snap;
    }
    if (snapshotBuildInFlight) return snapshotBuildInFlight;
    snapshotBuildInFlight = (async () => {
      try {
        const snap = await buildFleetSnapshot();
        snapshotCache = { at: Date.now(), snap };
        return snap;
      } finally {
        snapshotBuildInFlight = null;
      }
    })();
    return snapshotBuildInFlight;
  }
  // Session tailers (P2): live entry stream for the tailed set. Entries
  // are broadcast to ALL SSE clients (single-user loopback; the browser
  // filters by the open pane).
  /** @type {import("./fleet-bridge.mjs").SessionTailerHandle} */
  const tailers = createSessionTailers({
    pollMs: tailPollMs,
    onEntry: (pid, entry) => broadcast("entry", { pid, entry }),
  });

  function sendJson(res, status, obj) {
    const body = JSON.stringify(obj);
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": Buffer.byteLength(body),
    });
    res.end(body);
  }

  /**
   * The current credential record, read LAZILY (the callback runs per
   * request — /web-ui-password set/clear applies without a restart, and the
   * malformed-record check below rides that same read). Returns one of:
   *   - `null` when legitimately UNSET (callback absent, or it returned
   *     null for an absent key) — the gates stay OPEN;
   *   - `undefined` when the read THREW, returned undefined for unknown /
   *     malformed settings, or the stored value is not a well-formed v2 KDF record (a legacy bare 64-hex
   *     sha256, a hand-edited/truncated object, wrong type, …) — the gates
   *     FAIL CLOSED (a one-time console.warn fires for the malformed case);
   *   - the v2 record object otherwise.
   * @returns {{v: number, salt: string, iter: number, hash: string} | null | undefined}
   */
  function readPasswordHash() {
    if (!getPasswordHash) return null;
    let v;
    try {
      v =
        /** @type {{v: number, salt: string, iter: number, hash: string} | null | undefined} */ (
          getPasswordHash()
        );
    } catch {
      // B2 + S3: a throw means "credential unknown" — distinct from the
      // legitimate no-password null. Throw and malformed both converge on
      // undefined = fail closed; deny is the safe direction for a control
      // plane.
      return undefined;
    }
    if (v === null) return null; // legitimately absent key → open
    if (v === undefined) return undefined; // unknown settings → fail closed
    if (!isCredentialRecord(v)) {
      if (!warnedInvalidHash) {
        warnedInvalidHash = true;
        console.warn(
          "web-UI: stored web_ui_password_hash is malformed (must be a v2 KDF record {v:2, salt, iter, hash}; a legacy bare 64-hex sha256 value is unsupported); authentication is disabled (fail-closed) until it is re-set with /web-ui-password <password>",
        );
      }
      return undefined; // malformed → fail closed, like an unreadable read
    }
    return v;
  }

  /**
   * The host the listen socket SHOULD be bound to right now: 0.0.0.0 (LAN
   * reachable) while a well-formed v2 credential record is set, 127.0.0.1
   * (loopback) otherwise — a legitimate null (no password) AND the
   * fail-closed undefined (malformed/unreadable) both fall back to
   * loopback, so the LAN surface exists ONLY in the fully-gated state.
   * Consulted at initial bind and on every poll tick (see the bind host
   * policy note above the listen call).
   * @returns {"0.0.0.0"|"127.0.0.1"}
   */
  function desiredBindHost() {
    return readPasswordHash() ? "0.0.0.0" : "127.0.0.1";
  }

  /**
   * Derive the PBKDF2 digest for a request password against `record`,
   * reusing the single-slot cache so the 100k-iteration KDF runs once per
   * (record, password) pair rather than per request. The KDF is ASYNC (see
   * defaultKdf) and MUST BE AWAITED here — an un-awaited digest is a
   * Promise, and timingSafeEqual(Promise, Buffer) throws → every correct
   * password would 401. The cache stores the IN-FLIGHT derivation so
   * concurrent requests for the same pair SHARE one KDF run; a rejected
   * derivation is evicted so a transient KDF error cannot poison the slot
   * forever.
   * @param {{v: number, salt: string, iter: number, hash: string}} record
   * @param {string} password
   * @returns {Promise<Buffer>}
   */
  async function derivedDigest(record, password) {
    const key = JSON.stringify(record);
    if (kdfCache && kdfCache.key === key && kdfCache.password === password) {
      return kdfCache.digest;
    }
    // Promise.resolve flattens a sync test kdf and an async one alike.
    const pending = Promise.resolve(kdf(password, record.salt, record.iter));
    kdfCache = { key, password, digest: pending };
    try {
      return await pending;
    } catch (err) {
      if (kdfCache && kdfCache.digest === pending) kdfCache = null;
      throw err;
    }
  }

  /**
   * Throttle key for a request: the SOCKET PEER address the kernel
   * accepted, NEVER a header (see createAuthThrottle — headers are
   * attacker-chosen bytes). "" on transports without an IP address (all
   * such requests then share one bucket — the conservative direction).
   * @param {import("node:http").IncomingMessage} req
   * @returns {string}
   */
  function authPeer(req) {
    return (req.socket && req.socket.remoteAddress) || "";
  }

  /**
   * Local-process auth gate for the /api/* surface: when a web-UI password
   * is set, requests must carry the RAW password as the `X-Web-UI-Password`
   * header (browser fetch over the loopback connection — it is no longer a
   * client-computed digest). The server re-derives the PBKDF2 digest from
   * the password + the stored salt/iter (ASYNC — awaited, so a wrong-
   * password flood cannot stall the event loop; see defaultKdf) and
   * compares it to the stored hash in constant time. No query-param form —
   * a credential must never sit in a URL (B3; /events uses one-shot stream
   * tickets instead). An absent/empty password header is rejected. A
   * settings-read throw FAILS CLOSED (B2); a legitimate null (no password)
   * keeps the API open, exactly as before. The password is never logged.
   *
   * Failed-auth throttle (see createAuthThrottle): consulted BEFORE any
   * KDF work, so a locked-out peer forces ZERO derivation (the bound on
   * attacker-forced KDF work) — and the correct password does NOT bypass
   * the lockout (standard lockout semantics; tests start un-throttled via
   * resetWebUiAuthThrottles, never via an auth-path bypass). A rejected
   * attempt records a failure; a successful one clears the peer's streak,
   * so legitimate typos never accumulate. The throttled response is the
   * SAME 401 body as a wrong password — the lockout is not an oracle.
   * Session cookie (see `sessions`): a live token for the CURRENT
   * credential generation satisfies the gate with ZERO KDF work, exactly
   * like a correct header (and, like it, does NOT bypass an active peer
   * lockout — the lockout check runs FIRST, so a flooded 127.0.0.1 cannot
   * ride a stolen-but-fresh cookie through the lockout either; every
   * local process shares the one loopback peer, and the fail-closed order
   * keeps the lockout meaningful). On SUCCESSFUL HEADER auth the result
   * carries a `setCookie` for the router to attach — the browser is
   * upgraded from the raw-password header to the HttpOnly session cookie
   * at the moment it proves the password, and the raw password is then
   * forgotten by the client entirely.
   * @param {import("node:http").IncomingMessage} req
   * @returns {Promise<{ok: boolean, setCookie?: string}>} ok + optional Set-Cookie
   */
  async function passwordAuthOk(req) {
    const record = readPasswordHash();
    if (record === null) return { ok: true }; // no password set → open
    if (record === undefined) return { ok: false }; // unknown/malformed → fail closed
    const peer = authPeer(req);
    if (authThrottle.isThrottled(peer)) return { ok: false }; // locked out: no KDF, no compare, no cookie ride
    if (sessionAuthOk(req, record)) {
      authThrottle.clear(peer); // a live session is a correct credential
      return { ok: true };
    }
    const password = req.headers["x-web-ui-password"];
    if (typeof password !== "string" || password.length === 0) {
      authThrottle.recordFailure(peer); // a credential-less probe still counts
      return { ok: false };
    }
    let digest;
    try {
      digest = await derivedDigest(record, password);
    } catch {
      authThrottle.recordFailure(peer); // a failed derivation is a failed auth
      return { ok: false };
    }
    const expected = Buffer.from(record.hash, "hex");
    let ok = false;
    try {
      ok =
        digest.length === expected.length && timingSafeEqual(digest, expected);
    } catch {
      ok = false; // non-Buffer digest (broken injected KDF) → deny
    }
    if (!ok) {
      authThrottle.recordFailure(peer);
      return { ok: false };
    }
    authThrottle.clear(peer);
    const setCookie = mintSessionCookie(record);
    return setCookie ? { ok: true, setCookie } : { ok: true };
  }

  /**
   * /events credential gate (B3): with a password set, the ONLY credential
   * is a `?ticket=` one-shot stream ticket minted via the `stream_ticket`
   * op (EventSource cannot set headers, and a credential must not sit in a
   * URL — history, logs, referrers). A valid ticket is deleted on
   * validation (one-shot: the browser re-mints on every (re)connect).
   * With NO password set, /events stays open exactly as before (there is
   * no credential to protect). Expired entries are swept lazily on use.
   * @returns {boolean} true when the request may proceed
   */
  function eventsAuthOk(url) {
    const record = readPasswordHash();
    if (record === null) return true; // no password → open, as before
    if (record === undefined) return false; // unknown → fail closed
    sweepStreamTickets(); // lazy expiry sweep (shared with the mint op)
    const now = Date.now();
    const ticket = url.searchParams.get("ticket");
    if (typeof ticket !== "string") return false;
    const exp = streamTickets.get(ticket);
    if (typeof exp !== "number" || exp <= now) return false;
    streamTickets.delete(ticket); // one-shot: consumed on validation
    return true;
  }

  function broadcast(event, data) {
    // Skip the format + fan-out loop entirely when nobody is listening
    // (avoids work on every ≤1 Hz fleet poll and every entry emit).
    if (registry.size() === 0) return;
    const text = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const conn of registry.conns) registry.send(conn, text);
  }

  /**
   * Strong-compare the request's `If-None-Match` against `etag` (P4).
   * Handles the `*` wildcard and comma-separated lists (a client may send
   * several candidate tags); a `W/` weak prefix is tolerated (we emit strong
   * tags, so this only ever loosens toward a safe 304). Returns true when
   * the entity is unchanged and a 304 (empty body) may be sent.
   * @param {string} inm If-None-Match header value
   * @param {string} etag the strong ETag of the current entity
   */
  function etagMatches(inm, etag) {
    if (inm === "*") return true;
    for (const raw of inm.split(",")) {
      let t = raw.trim();
      if (t.startsWith("W/")) t = t.slice(2);
      if (t === etag) return true;
    }
    return false;
  }

  function serveStatic(res, req, pathname) {
    const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
    // Static allow-list: only known www/ filenames, no traversal.
    const safe = normalize(rel);
    if (safe !== rel || safe.includes("..") || !CONTENT_TYPES[extOf(safe)]) {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("not found");
      return;
    }
    const file = join(staticDir, safe);
    let st;
    try {
      st = statSync(file);
    } catch {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("not found");
      return;
    }
    // P4: strong opaque ETag from (mtimeMs, size, ctimeMs, ino) — no hashing,
    // no content read on a cache hit. ctime/inode also change for a same-size
    // rewrite with a restored mtime (or a file replacement). `Cache-Control:
    // no-cache` forces revalidation via If-None-Match: never serves a stale
    // dashboard after an update, but an unchanged file is a 304 (no full
    // retransfer).
    const etag = `"${st.mtimeMs}-${st.size}-${st.ctimeMs}-${st.ino}"`;
    const inm = req.headers["if-none-match"];
    if (typeof inm === "string" && inm.length > 0 && etagMatches(inm, etag)) {
      res.writeHead(304, {
        ETag: etag,
        "Cache-Control": "no-cache",
        "Content-Security-Policy": CSP,
        "X-Frame-Options": "DENY",
      });
      res.end();
      return;
    }
    let body;
    try {
      body = readFileSync(file);
    } catch {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("not found");
      return;
    }
    res.writeHead(200, {
      "Content-Type": CONTENT_TYPES[extOf(safe)],
      "Content-Length": body.length,
      ETag: etag,
      // P4: revalidate via ETag (see above).
      "Cache-Control": "no-cache",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      // L7 (strict, see CSP) + B1 anti-framing: a hostile local page must not
      // be able to iframe the loopback dashboard (fake password input over
      // #authOverlay, click-through onto real controls — the same-origin CSRF
      // check passes for the framed page).
      "Content-Security-Policy": CSP,
      "X-Frame-Options": "DENY",
    });
    res.end(body);
  }

  function handleSse(req, res) {
    // Same-origin is enforced ONCE at the router gate (S10) before this
    // handler is reached — no duplicate check here.
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
      // B1 anti-framing (see serveStatic): the SSE stream is part of the
      // same dashboard surface a framing page could ride on.
      "Content-Security-Policy": "frame-ancestors 'none'",
      "X-Frame-Options": "DENY",
    });
    const conn = registry.add(res);
    registry.send(conn, ": ok\n\n");
    // Initial frame: built ASYNC (the lost-prompts verdict is the
    // non-blocking recycled-pid probe) and sent as soon as it settles —
    // still the FIRST event on the stream (": ok" is an SSE comment, not
    // an event). If the client disconnects before it settles, the send is
    // a safe no-op (the conn was removed/dropped by the "close" handler).
    buildFleetSnapshot()
      .then((snap) => {
        registry.send(
          conn,
          `event: fleet.update\ndata: ${JSON.stringify(snap)}\n\n`,
        );
      })
      .catch(() => {
        // buildFleetSnapshot never rejects — belt and braces.
      });
    const heartbeat = setInterval(() => {
      registry.send(conn, ": ping\n\n");
    }, HEARTBEAT_MS);
    req.on("close", () => {
      clearInterval(heartbeat);
      registry.remove(conn);
    });
  }

  function handleOps(req, res) {
    // Same-origin is enforced ONCE at the router gate (S10) BEFORE this
    // handler is reached — a rejected cross-origin request never drains
    // the body or executes any op (the router answers before dispatch).
    let size = 0;
    const chunks = [];
    let rejected = false;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_OP_BODY_BYTES) {
        // Oversize: answer a proper 413 BEFORE tearing the connection down
        // (a bare destroy left the client staring at a dropped stream), then
        // stop reading. Guarded so a late data burst can't double-respond.
        if (!rejected) {
          rejected = true;
          try {
            sendJson(res, 413, { ok: false, error: "payload too large" });
          } catch {
            // response already started
          }
          req.destroy();
        }
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", async () => {
      try {
        await handleOpsBody(chunks, res);
      } catch {
        // A malformed/oversized body or any handler error must never become
        // an unhandled rejection that would CRASH the owner process.
        try {
          sendJson(res, 400, { ok: false, error: "bad request body" });
        } catch {
          // response already started
        }
      }
    });
    req.on("error", () => {
      // client error — nothing to answer
    });
  }

  /**
   * Build the single /api/ops registry. Every operation is declared
   * here with an explicit authorization scope; the dispatcher below
   * is the only place that applies those scopes.
   */
  function buildOpRegistry() {
    const registry = new Map();
    const scopes = new Set(["public", "owner", "manager"]);
    const add = (op, scope, handle, opts = {}) => {
      if (!scopes.has(scope))
        throw new Error(`op ${op}: missing or invalid authorization scope`);
      if (typeof handle !== "function")
        throw new Error(`op ${op}: handler must be a function`);
      if (registry.has(op)) throw new Error(`duplicate op: ${op}`);
      if (opts.direct && scope !== "public")
        throw new Error(`op ${op}: direct responses require public scope`);
      registry.set(op, {
        scope,
        handle,
        direct: opts.direct === true,
        guard: opts.guard,
        errorMaxLen: opts.errorMaxLen,
      });
    };

    const sessionChangingChildOps = new Set([
      "child_resume",
      "child_new_session",
      "child_switch_session",
      "child_fork",
      "child_clone",
      "child_close",
    ]);
    const childOpMayChangeSession = (op, body) => {
      if (sessionChangingChildOps.has(op)) return true;
      if (["child_prompt", "child_steer", "child_follow_up"].includes(op)) {
        return /^\s*\/(?:new|resume|fork|clone|workflow|workflow-resume)(?:\s|$)/.test(
          typeof body?.message === "string" ? body.message : "",
        );
      }
      return false;
    };
    const beginChildSessionChange = (body) => {
      const id = Number(body.id);
      // Invalidate only the in-flight generation here. The session/marker
      // cache is invalidated after a successful op below, so a validation
      // failure does not discard the last known good session identity.
      workflowStatusInFlight.delete(id);
      workflowStatusGeneration.set(
        id,
        (workflowStatusGeneration.get(id) ?? 0) + 1,
      );
    };
    const invalidateChildSession = async (body, preserveMarker = false) => {
      beginChildSessionChange(body);
      try {
        if (workflowSessionChanged) {
          await workflowSessionChanged(body.id, { preserveMarker });
        } else {
          rpcMgr?.invalidateSessionId?.(body.id);
        }
      } catch {
        // Session invalidation is best-effort; the manager's own revision
        // still protects the next status probe.
      }
    };

    // RPC child operations share the same manager gate and error
    // envelope as the hand-written operations. Spawn/resume retain
    // their larger stderr-tail error cap.
    for (const [op, childOp] of Object.entries(CHILD_OPS)) {
      add(
        op,
        "manager",
        async (body, snap) => {
          const changesSession = childOpMayChangeSession(op, body);
          if (changesSession) beginChildSessionChange(body);
          const result = await childOp(body, rpcMgr, snap);
          if (
            ["child_prompt", "child_steer", "child_follow_up"].includes(op) &&
            result &&
            typeof result === "object" &&
            result.sent === false
          )
            throw new Error("child prompt was not sent");
          if (changesSession) {
            await invalidateChildSession(body, op === "child_close");
          }
          return result;
        },
        {
          errorMaxLen:
            op === "child_spawn" || op === "child_resume" ? 2000 : undefined,
        },
      );
    }

    const handle_untail = async (body, snap, res) => {
      const pid = body.pid;
      if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) {
        sendJson(res, 400, {
          ok: false,
          error: "pid must be a positive integer",
        });
        return;
      }
      if (body.op === "untail") {
        tailers.untail(pid);
        sendJson(res, 200, { ok: true, tailed: tailers.tailedPids() });
        return;
      }
      // tail: the member must be live; reply with bounded history
      // (last 200 entries) when its session file already exists.
      const member = snap.members.find((m) => m.pid === pid);
      if (!member) {
        // Late re-attach after child close: a closed member's entry
        // lingers in the RAW state file until dead-pid reaping, and its
        // transcript is frozen — answer with a one-shot bounded file
        // replay (last ≤512 KB window, last 200 entries) instead of a
        // 400, so the pane shows the final transcript. NO live tailer
        // is started (the file will not grow; sync() would stop it
        // anyway). A pid with no raw entry at all stays a 400.
        const deadFile = deadMemberSessionFile(pid);
        if (deadFile) {
          let history = [];
          try {
            const st = statSync(deadFile);
            const entries = tailWindowEntries(
              deadFile,
              st.size,
              TAIL_REPLAY_BYTES,
            );
            history = (entries ?? []).slice(-TAIL_HISTORY_LIMIT);
          } catch {
            // file vanished in the meantime → empty history
          }
          sendJson(res, 200, {
            ok: true,
            history,
            ready: true,
            historyLimit: TAIL_HISTORY_LIMIT,
            tailed: tailers.tailedPids(),
          });
          return;
        }
        sendJson(res, 400, {
          ok: false,
          error: "pid is not a live fleet member",
        });
        return;
      }
      const { history, ready } = tailers.tail(
        pid,
        member.sessionFile,
        member.token,
      );
      sendJson(res, 200, {
        ok: true,
        history,
        ready,
        historyLimit: TAIL_HISTORY_LIMIT,
        tailed: tailers.tailedPids(),
      });
      return;
    };

    add("tail", "public", handle_untail, { direct: true });
    add("untail", "public", handle_untail, { direct: true });
    // ── P3: abort / compact an ATTACHED TUI member (via its ops queue —
    //    index.ts pops these and applies them on that member's own retained
    //    ctx). The owner has first-class owner_control stop/compact instead. ──
    const handle_compact = async (body, snap, res) => {
      const pid = body.pid;
      if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) {
        sendJson(res, 400, {
          ok: false,
          error: "pid must be a positive integer",
        });
        return;
      }
      const member = snap.members.find((m) => m.pid === pid);
      if (!member) {
        sendJson(res, 400, {
          ok: false,
          error: "pid is not a live fleet member",
        });
        return;
      }
      // Non-TUI members never consume the ops queue — child_* ops only
      // (web-rpc) / no ops path (print subagents).
      if (member.mode !== "tui") {
        sendJson(res, 400, {
          ok: false,
          error:
            "only attached TUI members can be driven via the web-UI ops queue (web-rpc children use the child_* ops; subagents have no ops path)",
        });
        return;
      }
      // Same snapshot-sourced instance-token validation as send (see
      // there): delivery-time check under the lock, not browser trust.
      const queued = await enqueueOp(
        pid,
        { op: body.op },
        {
          token: member.token,
        },
      );
      if (!queued.ok) {
        sendJson(res, 400, {
          ok: false,
          error: sanitizeErrorMessage(queued.error ?? "enqueue failed"),
        });
        return;
      }
      sendJson(res, 200, { ok: true });
      return;
    };

    add("abort", "public", handle_compact, { direct: true });
    add("compact", "public", handle_compact, { direct: true });
    const handle_send = async (body, snap, res) => {
      const pid = body.pid;
      const text = body.text;
      if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) {
        sendJson(res, 400, {
          ok: false,
          error: "pid must be a positive integer",
        });
        return;
      }
      if (typeof text !== "string" || text.length === 0) {
        sendJson(res, 400, {
          ok: false,
          error: "text must be a non-empty string",
        });
        return;
      }
      // Rule 6, defense-in-depth: a slash command is never silently
      // delivered to an attached TUI member (the client pre-refuses too).
      if (text.trimStart().startsWith("/")) {
        sendJson(res, 400, {
          ok: false,
          error:
            "slash commands can't be sent to a TUI member — run it in that terminal",
        });
        return;
      }
      // The owner's own session is prompted in its terminal (the UI hides
      // the composer for the owner; owner controls are the owner_* ops) —
      // never queue a send against the owner's own pid. Checked BEFORE
      // the live-member lookup: the owner is not necessarily in the
      // members list, and the owner refusal must not masquerade as a
      // "not a live fleet member" error.
      if (pid === process.pid) {
        sendJson(res, 400, {
          ok: false,
          error:
            "the owner's own session is prompted in its terminal — use the owner controls",
        });
        return;
      }
      const member = snap.members.find((m) => m.pid === pid);
      if (!member) {
        sendJson(res, 400, {
          ok: false,
          error: "pid is not a live fleet member",
        });
        return;
      }
      // Non-TUI members never consume the ops queue (web-rpc: unbounded
      // state-file growth — drive them via the child_* ops; print/
      // subagent: no ops path at all).
      if (member.mode !== "tui") {
        sendJson(res, 400, {
          ok: false,
          error:
            "only attached TUI members can be driven via the web-UI ops queue (web-rpc children use the child_* ops; subagents have no ops path)",
        });
        return;
      }
      const deliverAs =
        body.deliverAs === "steer" || body.deliverAs === "followUp"
          ? body.deliverAs
          : undefined;
      // The token comes FROM THIS SNAPSHOT (the server's own state read —
      // the browser sends only the pid) and is re-validated under the
      // shared lock at delivery time: a recycled pid that re-registered
      // with a new token between the snapshot and the locked write is
      // refused ("member token mismatch"), not misdelivered.
      const queued = await enqueueOp(
        pid,
        {
          op: "send",
          text,
          ...(deliverAs ? { deliverAs } : {}),
        },
        { token: member.token },
      );
      if (!queued.ok) {
        sendJson(res, 400, {
          ok: false,
          error: sanitizeErrorMessage(queued.error ?? "enqueue failed"),
        });
        return;
      }
      sendJson(res, 200, { ok: true });
      return;
    };

    add("send", "public", handle_send, { direct: true });
    // ── B3: SSE stream ticket — mint a short-lived ONE-SHOT ticket the
    //    browser exchanges for a single /events connection (EventSource
    //    cannot set headers; a credential must not sit in a URL).
    //    No owner/mgr gate: any authenticated API client may mint — the
    //    server only runs in the owner process anyway. The browser
    //    re-mints on every (re)connect, so the ticket is consumed.
    //    S1: sweep expired tickets here (not only in the gates — with
    //    no password set the gate never reaches the sweep) and cap the
    //    pending count; each live SSE connection holds at most one
    //    pending ticket, so a 429 only fires on a mint-loop DoS. ──
    const handle_stream_ticket = async (_body, _snap, res) => {
      sweepStreamTickets();
      if (streamTickets.size >= streamTicketsMax) {
        sendJson(res, 429, {
          ok: false,
          error: "too many pending stream tickets",
        });
        return;
      }
      const ticket = randomBytes(32).toString("hex");
      streamTickets.set(ticket, Date.now() + streamTicketTtlMs);
      // `passwordSet` is the TRUST-MODEL fact the dashboard banner needs
      // (replacing the old "did I ever type a password" guess — the
      // client no longer stores anything to guess from). Leaking it here
      // is nothing new: reaching this op already proves whether the
      // password gate is open (any caller could learn it by probing for
      // a 401). Paths readable only post-auth / post-open-gate.
      sendJson(res, 200, {
        ok: true,
        ticket,
        ttlMs: streamTicketTtlMs,
        // undefined means credential state is unknown/malformed, not that
        // no password is set. Never advertise the open (false) trust model
        // for that state; a valid record and an unknown state both require
        // authentication.
        passwordSet: readPasswordHash() !== null,
      });
      return;
    };

    add("stream_ticket", "public", handle_stream_ticket, { direct: true });
    // ── P3: owner controls (model / thinking / tools / rename / compact / stop) ──
    const handle_owner_control = async (body) => {
      const name = body.name;
      switch (name) {
        case "stop":
          return ownerControls.stop();
        case "compact":
          return ownerControls.compact();
        case "set_model":
          return await ownerControls.setModel(body.provider, body.modelId);
        case "set_thinking":
          return ownerControls.setThinking(body.level);
        case "set_tools":
          return ownerControls.setTools(body.tools);
        case "rename":
          // `sessionName`, NOT `name`: `name` is the discriminator this
          // op already consumed (the client used to send it twice and
          // the second value won, so rename always fell through to
          // "unknown control"). Args get their own field, exactly like
          // set_model's provider/modelId and set_thinking's level.
          return ownerControls.rename(body.sessionName);
        case "quit":
          return ownerControls.quit();
        default:
          throw new Error(`unknown control: ${name}`);
      }
    };

    add("owner_control", "owner", handle_owner_control, {
      guard: requireControls,
    });
    const handle_owner_models = async () => {
      return await ownerControls.listModels();
    };

    add("owner_models", "owner", handle_owner_models, {
      guard: requireControls,
    });
    const handle_owner_thinking = async () => {
      return ownerControls.getThinking();
    };

    add("owner_thinking", "owner", handle_owner_thinking, {
      guard: requireControls,
    });
    const handle_owner_tools = async () => {
      return ownerControls.getTools();
    };

    add("owner_tools", "owner", handle_owner_tools, { guard: requireControls });
    const handle_owner_usage = async () => {
      return {
        usage: ownerControls.usage(),
        isIdle: ownerControls.isIdle(),
      };
    };

    add("owner_usage", "owner", handle_owner_usage, { guard: requireControls });
    const handle_owner_commands = async () => {
      return { commands: ownerControls.commands() };
    };

    add("owner_commands", "owner", handle_owner_commands, {
      guard: requireControls,
    });
    // ── P3: spawn whitelist + session resume picker ──
    const handle_dirs = async () => {
      return { dirs: rpcMgr.listAllowedDirs() };
    };

    add("dirs", "manager", handle_dirs);
    const handle_add_dir = async (body) => {
      if (!addAllowedDir) throw new Error("dir management unavailable");
      if (typeof body.dir !== "string" || !body.dir.trim())
        throw usageError("dir");
      // Over-broad allow roots: with NO dashboard password the loopback
      // API is open, so allowlisting `/` or `/home` would extend spawn
      // access to OTHER users' home dirs — refuse those two roots
      // unless a password is set (an explicit, authenticated owner
      // choice authorizes the broad scope). A specific user dir
      // (/home/<user>, ~) is unaffected: it is the owner's own space.
      if (readPasswordHash() === null) {
        const d = expandHome(body.dir.trim()).replace(/\/+$/, "") || "/";
        if (d === "/" || d === "/home") {
          throw new Error(
            "refusing to allowlist / or /home without a dashboard password — that would subsume other users' home dirs; set one with /web-ui-password first (a specific dir like /home/<user> is fine without one)",
          );
        }
      }
      const r = await addAllowedDir(body.dir);
      if (!r.ok) throw new Error(r.error);
      return { ok: true };
    };

    add("add_dir", "manager", handle_add_dir);
    const handle_remove_dir = async (body) => {
      if (!removeAllowedDir) throw new Error("dir management unavailable");
      if (typeof body.dir !== "string" || !body.dir.trim())
        throw usageError("dir");
      const r = await removeAllowedDir(body.dir);
      if (!r.ok) throw new Error(r.error);
      return { ok: true };
    };

    add("remove_dir", "manager", handle_remove_dir);
    const handle_sessions = async (body) => {
      // B5 (L1): refuse a session-file listing for a cwd outside the
      // spawn allowlist — the browser must not be a session indexer
      // for arbitrary local directories. listSessions receives the
      // already-expanded cwd (its internal expandHome is a no-op on
      // an absolute path). Awaited: the wired manager lists sessions
      // via fs/promises, so the capped I/O never blocks the owner
      // event loop.
      const cwd = expandHome(body.cwd);
      if (!isAllowedDir(cwd, rpcMgr.listAllowedDirs())) {
        throw new Error("directory is not on the web-UI spawn allowlist");
      }
      return { sessions: await rpcMgr.listSessions(cwd) };
    };

    add("sessions", "manager", handle_sessions);
    // ── Workflows (user-defined agent pipelines — docs/workflows.md) ──
    // All owner-gated. The dir-touching ops (list/get/save/delete/
    // agents/run) route cwd through requireWorkflowCwd (allowlist-
    // verified). Validation without cwd stays pure; with cwd it resolves
    // the same trust-gated workflow settings as the TUI. Status resolves
    // the newest run-state marker for a web-UI child via the injected
    // callback.
    const handle_workflow_list = async (body, snap) => {
      const cwd = requireWorkflowCwd(snap, body.cwd);
      return {
        workflows: await visibleWorkflowList(cwd),
        workflowVersion: workflowTreeVersion(cwd),
      };
    };

    add("workflow.list", "manager", handle_workflow_list);
    const handle_workflow_get = async (body, snap) => {
      const cwd = requireWorkflowCwd(snap, body.cwd);
      const name = requireWorkflowName(body);
      const resolved = loadWorkflowWithScope(cwd, name);
      if (!resolved) {
        // A malformed project-only file is still a real, explicitly
        // deletable project entry. Apply the open trust gate before
        // returning the empty document; an untrusted project must not turn
        // that entry into a silent global/bundled fallback.
        if (projectWorkflowFileExists(cwd, name)) {
          const refusal = await workflowActionRefusal(
            cwd,
            name,
            "project",
            "open",
          );
          if (refusal) throw new Error(refusal);
        }
        return {
          workflow: null,
          scope: null,
          workflowVersion: workflowDocVersion(cwd, name),
        };
      }
      const refusal = await workflowActionRefusal(
        cwd,
        name,
        resolved.scope,
        "open",
      );
      if (refusal) throw new Error(refusal);
      return {
        workflow: resolved.doc,
        scope: resolved.scope,
        workflowVersion: workflowDocVersion(cwd, name),
      };
    };

    add("workflow.get", "manager", handle_workflow_get);
    const handle_workflow_validate = async (body, snap) => {
      // No cwd = pure validation (the original standalone API). The web
      // editor sends cwd, which both allowlists the project and resolves
      // its trust-gated maxFanOut through workflow-gates.ts.
      const cwd =
        typeof body.cwd === "string" && body.cwd.trim()
          ? requireWorkflowCwd(snap, body.cwd)
          : null;
      const v = validateWorkflow(body.doc, {
        maxFanOut: await maxFanOutFor(cwd, body),
      });
      if (!v.ok) throw new Error(asFailure(v).errors.join("; "));
      return { ok: true, workflow: v.workflow };
    };

    add("workflow.validate", "owner", handle_workflow_validate);
    const handle_workflow_save = async (body, snap) => {
      const cwd = requireWorkflowCwd(snap, body.cwd);
      const name = requireWorkflowName(body);
      // A web save always creates/updates the PROJECT override. Resolve
      // the source scope for the trust gate (global/bundled remain visible
      // in an untrusted project, but saving still writes project scope).
      const existing = loadWorkflowWithScope(cwd, name);
      const scope = existing?.scope || "project";
      // Validate FIRST (the shared validator is the single source of
      // truth with the runner): an invalid doc never touches disk.
      const v = validateWorkflow(body.doc, {
        maxFanOut: await maxFanOutFor(cwd, body),
      });
      if (!v.ok) throw new Error(asFailure(v).errors.join("; "));
      const refusal = await workflowActionRefusal(cwd, name, scope, "save");
      if (refusal) throw new Error(refusal);
      // Explicit project scope also makes a bundled source a project
      // override; bundled package files are never modified.
      const saved = saveWorkflow(cwd, { ...body.doc, name }, "project");
      if (!saved.ok) throw new Error(asFailure(saved).error);
      return {
        ok: true,
        path: saved.path,
        workflowVersion: workflowDocVersion(cwd, name),
      };
    };

    add("workflow.save", "manager", handle_workflow_save);
    const handle_workflow_delete = async (body, snap) => {
      const cwd = requireWorkflowCwd(snap, body.cwd);
      const name = requireWorkflowName(body);
      const resolved = loadWorkflowWithScope(cwd, name);
      const projectFileExists = projectWorkflowFileExists(cwd, name);
      // A malformed project override still owns the name in the listing,
      // even when a global/bundled fallback loads. Delete that override
      // first instead of accidentally deleting the fallback document.
      const scope =
        projectFileExists && !projectWorkflowFileLoadable(cwd, name)
          ? "project"
          : (resolved?.scope ?? (projectFileExists ? "project" : null));
      if (!scope) throw new Error("not found");
      const refusal = await workflowActionRefusal(cwd, name, scope, "delete");
      if (refusal) throw new Error(refusal);
      // Delete exactly the governing file. A malformed project-only file
      // has no loaded document but still has an explicit project target;
      // bundled package files remain read-only.
      const del = deleteWorkflow(cwd, name, scope);
      if (!del.ok) throw new Error(asFailure(del).error);
      return { ok: true, workflowVersion: workflowDocVersion(cwd, name) };
    };

    add("workflow.delete", "manager", handle_workflow_delete);
    const handle_workflow_agents = async (body, snap) => {
      const cwd = requireWorkflowCwd(snap, body.cwd);
      if (!workflowAgents)
        throw new Error("workflow agent catalog unavailable");
      const agents = await workflowAgents(cwd);
      return { agents: Array.isArray(agents) ? agents : [] };
    };

    add("workflow.agents", "manager", handle_workflow_agents);
    const handle_workflow_templates = async () => {
      // Pure: the bundled starter templates + code-snippet palette (the
      // editor needs them without duplicating the shared core into the
      // browser).
      return {
        templates: starterTemplates(),
        snippets: codeSnippetPalette(),
      };
    };

    add("workflow.templates", "owner", handle_workflow_templates);
    const handle_workflow_run = async (body, snap) => {
      const cwd = requireWorkflowCwd(snap, body.cwd);
      const name = requireWorkflowName(body);
      let resolved = null;
      let preflightError = null;
      let argsJson = "";
      try {
        resolved = loadWorkflowWithScope(cwd, name);
        // Keep the canonical trust gate, but do not reject before spawn:
        // the child carries this failure through the durable preflight
        // wrapper and therefore gets a runId + start/end/failed marker.
        const refusal = await workflowActionRefusal(
          cwd,
          name,
          resolved?.scope || null,
          "run",
        );
        if (refusal) {
          preflightError = { error: refusal, level: "warning" };
        } else {
          if (!resolved) throw new Error(`workflow "${name}" not found`);
          const valid = validateWorkflow(resolved.doc, {
            maxFanOut: await maxFanOutFor(cwd, body),
          });
          if (!valid.ok) throw new Error(asFailure(valid).errors.join("; "));
          // Args: a plain string → string object (or absent). JSON is
          // embedded in the run prompt verbatim — no whitespace in
          // JSON.stringify output, so the prompt's single-token JSON parse
          // in the /workflow command stays unambiguous.
          if (body.args !== undefined) {
            if (
              !body.args ||
              typeof body.args !== "object" ||
              Array.isArray(body.args)
            )
              throw new Error('args must be a JSON object, e.g. {"q":"..."}');
            const flat = Object.create(null);
            for (const [k, val] of Object.entries(body.args)) {
              if (typeof val !== "string")
                throw new Error(`arg ${k}: value must be a string`);
              flat[k] = val;
            }
            argsJson = ` ${JSON.stringify(flat)}`;
          }
        }
      } catch (err) {
        preflightError = {
          error: err instanceof Error ? err.message : String(err),
          level: "error",
        };
      }
      if (preflightError) {
        argsJson = ` ${WORKFLOW_WEB_PREFLIGHT_PREFIX}${JSON.stringify(preflightError)}`;
      }
      // Spawn a web-UI child whose INITIAL PROMPT runs the workflow (or
      // records the validation failure). The child pane shows the
      // transcript; workflow.status reads its durable marker.
      const child = await rpcMgr.spawnChild({
        cwd,
        initialPrompt: `/workflow ${name}${argsJson}`,
      });
      return {
        ok: true,
        childId: child.id,
        pid: child.pid,
        sessionFile: child.sessionFile ?? null,
        workflowVersion: workflowDocVersion(cwd, name),
        ...(preflightError ? { preflightError: preflightError.error } : {}),
      };
    };

    add("workflow.run", "manager", handle_workflow_run);
    const handle_workflow_status = async (body) => {
      if (!workflowRunStatus) throw new Error("workflow status unavailable");
      const childId = Number(body.child);
      if (!Number.isInteger(childId) || childId <= 0)
        throw new Error("child: a valid child id is required");

      let raw;
      let callbackFailed = false;
      for (;;) {
        const generation = workflowStatusGeneration.get(childId) ?? 0;
        let pending = workflowStatusInFlight.get(childId);
        if (!pending) {
          pending = Promise.resolve().then(() => workflowRunStatus(childId));
          workflowStatusInFlight.set(childId, pending);
          // Settle-based cleanup keeps the entry alive for every waiter.
          // Deleting it in each waiter's finally would let a third request
          // start a duplicate probe before the other waiters resume.
          pending
            .finally(() => {
              if (workflowStatusInFlight.get(childId) === pending) {
                workflowStatusInFlight.delete(childId);
              }
            })
            .catch(() => {});
        }
        try {
          raw = await pending;
          callbackFailed = false;
        } catch {
          // A rejected probe is transient, not proof that the child exited.
          // Keep the response envelope successful so the browser schedules
          // its next poll; listChildren below can still confirm closure.
          raw = null;
          callbackFailed = true;
        }
        if (generation !== (workflowStatusGeneration.get(childId) ?? 0)) {
          // A session/run-changing child op superseded this callback. Join
          // the new generation instead of returning the old session's marker.
          callbackFailed = false;
          continue;
        }
        break;
      }

      // Older embedders return the marker directly. The owner additionally
      // returns {run, probe, sessionId}; accept both without changing the
      // legacy callback contract.
      const detailed =
        raw &&
        typeof raw === "object" &&
        Object.prototype.hasOwnProperty.call(raw, "run") &&
        (Object.prototype.hasOwnProperty.call(raw, "probe") ||
          Object.prototype.hasOwnProperty.call(raw, "sessionId"));
      const run = detailed ? raw.run : raw;
      const hasDetailedSession =
        detailed && Object.prototype.hasOwnProperty.call(raw, "sessionId");
      let records = [];
      try {
        records = rpcMgr?.listChildren?.() ?? [];
      } catch {
        records = [];
      }
      const child =
        (Array.isArray(records) ? records : []).find(
          (c) => c && Number(c.id) === childId,
        ) ?? null;
      const closing = child?.status === "closing";
      const closed = Boolean(
        child &&
        (child.status === "dead" ||
          child.exited === true ||
          (child.closed === true && !closing) ||
          child.status === "closed"),
      );
      const callbackProbe = callbackFailed
        ? "transient"
        : detailed
          ? ["ok", "transient", "closed"].includes(raw.probe)
            ? raw.probe
            : "transient"
          : "ok";
      // A close request is still in flight until the exit event. Do not let
      // an older callback's closed result stop polling prematurely.
      const probe = closed
        ? "closed"
        : closing && callbackProbe === "closed"
          ? "transient"
          : callbackProbe;
      const sessionId = hasDetailedSession
        ? typeof raw.sessionId === "string" && raw.sessionId
          ? raw.sessionId
          : null
        : (child?.sessionId ?? null);
      const runCwd =
        typeof run?.cwd === "string"
          ? run.cwd
          : typeof child?.cwd === "string"
            ? child.cwd
            : null;
      const runName = workflowRunName(run);
      let workflowVersion = null;
      if (runCwd) {
        try {
          workflowVersion = runName
            ? workflowDocVersion(runCwd, runName)
            : workflowTreeVersion(runCwd);
        } catch {
          workflowVersion = null;
        }
      }
      return {
        run: run ?? null,
        probe,
        ...(hasDetailedSession || sessionId || child
          ? { sessionId: sessionId ?? null }
          : {}),
        ...(child
          ? {
              childStatus: child.status,
              childPid: child.pid,
              childCreatedAt: child.createdAt,
              childSessionFile: child.sessionFile ?? null,
              childSessionRevision:
                typeof child.sessionRevision === "number"
                  ? child.sessionRevision
                  : null,
            }
          : {}),
        ...(closed || (probe === "closed" && !closing) ? { exited: true } : {}),
        ...(runCwd ? { workflowVersion } : {}),
      };
    };

    add("workflow.status", "owner", handle_workflow_status);

    // A delegation/workflow ledger entry points at a persisted subagent
    // sidecar. The owner injects the path validator + bounded reader so the
    // browser can open that transcript without receiving an arbitrary-file
    // read API (and without reading a multi-GB session whole).
    const handle_delegation_transcript = async (body) => {
      if (!readDelegationTranscript)
        throw new Error("delegation transcript reader unavailable");
      const transcript = await readDelegationTranscript(body.path);
      if (!transcript) throw new Error("delegation transcript not found");
      return transcript;
    };
    add("delegation.transcript", "owner", handle_delegation_transcript);

    // ── P3: web-UI child lifecycle ──
    const handle_children = async () => {
      // SECURITY: the rolling stderrTail is arbitrary CHILD output —
      // run it through the SAME sanitizeErrorMessage as the error
      // paths before it is surfaced (path-like tokens → <path>).
      // The sanitizer's whitespace collapse turns the tail's newlines
      // into single spaces — INTENTIONAL (the browser renders the
      // tail as one line; pinned by the children-op test). It is
      // already length-capped at the manager (STDERR_TAIL_MAX), so
      // sanitize with the tail's own length as the cap: mask, don't
      // truncate.
      const children = rpcMgr.listChildren().map((c) =>
        typeof c.stderrTail === "string" && c.stderrTail.length > 0
          ? {
              ...c,
              stderrTail: sanitizeErrorMessage(
                c.stderrTail,
                c.stderrTail.length,
              ),
            }
          : c,
      );
      return {
        children,
        allowedDirs: rpcMgr.listAllowedDirs(),
      };
    };

    add("children", "manager", handle_children);
    return registry;
  }

  const opRegistry = buildOpRegistry();

  /** Apply the registry scope before every guarded operation. */
  function authorizeOp(scope, snap) {
    if (scope === "public") return;
    if (scope !== "owner" && scope !== "manager") {
      throw new Error(`invalid op scope: ${scope}`);
    }
    requireOwner(snap);
    if (scope === "manager") requireMgr();
  }

  /**
   * Parse + dispatch a fully-read /api/ops body. Extracted so the "end"
   * handler can wrap it in one try/catch (an unhandled rejection here would
   * crash the owner process). `res` is a ServerResponse.
   * @param {Buffer[]} chunks
   * @param {import("node:http").ServerResponse} res
   */
  async function handleOpsBody(chunks, res) {
    let body;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString("utf-8") || "{}");
    } catch {
      sendJson(res, 400, { ok: false, error: "invalid JSON body" });
      return;
    }
    if (!body || typeof body !== "object" || typeof body.op !== "string") {
      sendJson(res, 400, { ok: false, error: "op must be a string" });
      return;
    }
    // B4: ONE snapshot per ops request, shared by every registry handler.
    const snap = await getFleetSnapshot();
    const entry = opRegistry.get(body.op);
    if (!entry) {
      sendJson(res, 400, {
        ok: false,
        error: `unsupported op: ${body.op}`,
      });
      return;
    }
    const run = async () => {
      authorizeOp(entry.scope, snap);
      if (entry.guard) entry.guard();
      return await entry.handle(body, snap, res);
    };
    if (entry.direct) {
      // Public handlers own their response, including validation 400s and
      // the stream-ticket 429. Do not wrap those responses in safeOp's 200
      // result envelope.
      return await run();
    }
    return safeOp(res, run, entry.errorMaxLen);
  }

  const server = createHttpServer(async (req, res) => {
    let url;
    try {
      url = new URL(req.url ?? "/", "http://127.0.0.1");
    } catch {
      sendJson(res, 400, { ok: false, error: "bad request url" });
      return;
    }
    try {
      // Same-origin guard for the ENTIRE API surface — not just /api/ops and
      // /events: a hostile page must not enumerate local sessions/children
      // via the read endpoints either. Static files + /health stay open
      // (no secrets; /health is polled by non-browser tooling). Absent
      // Origin/Referer is allowed (curl, scripts). S10: this router gate
      // is the ONLY same-origin layer — it runs for every method on
      // /events + all /api/* BEFORE any handler is reached, so
      // handleSse/handleOps carry no duplicate check.
      if (
        (url.pathname === "/events" || url.pathname.startsWith("/api/")) &&
        !originAllowed(req)
      ) {
        sendJson(res, 403, {
          ok: false,
          error: "cross-origin requests are rejected",
        });
        return;
      }
      // Password gate for the SAME API path set. The same-origin guard
      // stops cross-origin browser pages (CSRF) but is NOT a local-process
      // boundary — this is that boundary. Two explicit per-path helpers
      // (B3): /api/* uses the `X-Web-UI-Password` header only (raw password
      // over loopback, verified server-side — ASYNC KDF, awaited; failed
      // attempts feed the per-peer auth throttle, whose lockout answers
      // with the SAME 401), /events uses one-shot stream tickets
      // (`?ticket=`, minted via the `stream_ticket` op) so a credential
      // never sits in a URL. A 401 on /events
      // also stops the browser's EventSource retry loop by design (the
      // app re-mints a fresh ticket after a successful password entry).
      if (url.pathname === "/events" || url.pathname.startsWith("/api/")) {
        const isEvents = url.pathname === "/events";
        const auth = isEvents
          ? { ok: eventsAuthOk(url) }
          : await passwordAuthOk(req);
        if (!auth.ok) {
          // A 401 on a request carrying a session cookie EXPIRES it (see
          // clearSessionCookie): the client must not keep riding a dead
          // credential — wrong password, rotated password, expired TTL, or
          // server restart all land back at a clean prompt. /events never
          // carries a session cookie (one-shot tickets only).
          if (!isEvents && sessionTokenOf(req)) {
            res.setHeader("Set-Cookie", clearSessionCookie());
          }
          sendJson(res, 401, { ok: false, error: "password required" });
          return;
        }
        // Header-auth success upgrades the caller to the HttpOnly session
        // cookie (see passwordAuthOk / mintSessionCookie).
        if (auth.setCookie) res.setHeader("Set-Cookie", auth.setCookie);
      }
      if (req.method === "GET") {
        if (url.pathname === "/health") {
          // Prove ownership, not just liveness: `owner` is whether the
          // state file's live owner pid is THIS process. Cheap single read.
          const healthState = readWebUiState();
          sendJson(res, 200, {
            ok: true,
            ownerPid,
            owner:
              healthState !== null &&
              healthState.owner !== null &&
              healthState.owner.pid === process.pid,
          });
          return;
        }
        if (url.pathname === "/events") {
          handleSse(req, res);
          return;
        }
        serveStatic(res, req, url.pathname);
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/ops") {
        handleOps(req, res);
        return;
      }
      sendJson(res, 404, { ok: false, error: "not found" });
    } catch {
      try {
        // Never leak the raw error string to the client.
        sendJson(res, 500, { ok: false, error: "internal error" });
      } catch {
        // response already started
      }
    }
  });
  server.on("clientError", (err, socket) => {
    try {
      socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
    } catch {
      try {
        socket.destroy(err);
      } catch {
        // socket already dead
      }
    }
  });

  // ── Bind host: loopback by default, 0.0.0.0 only while a well-formed
  //    web-UI password record is set (the whole API surface is then
  //    gated by it). Absent (null) OR malformed/unknown (undefined — the
  //    fail-closed lock) both → loopback, the pre-LAN posture. The state
  //    is re-evaluated on EVERY poll tick below: a /web-ui-password
  //    set/clear (or a direct settings-file edit) converges the bind
  //    within one tick WITHOUT a server restart, in BOTH directions —
  //    clearing the password closes the LAN exposure even when no
  //    traffic has arrived since (the safe direction).
  let boundHost = desiredBindHost();
  let rebinding = false;
  // Set by the handle's close(): a rebind whose re-listen callback fires
  // AFTER close() must not restart the socket (close() is idempotent in
  // Node, so without this flag the pending server.listen() would leave a
  // "closed" handle behind a live server squatting the port).
  let closed = false;
  /**
   * Re-bind the SAME server instance (hence the SAME actual port) on a
   * new host after a credential-state change (see desiredBindHost).
   * closeAllConnections() severs the live SSE/static connections
   * (EventSource clients auto-reconnect; with a password set they re-mint
   * a stream ticket, without one they just re-attach), close() stops
   * accepting, then listen() restarts on the same port — the gap is
   * milliseconds. A failed re-listen logs and leaves rebinding=false so
   * the next poll tick retries. Must never throw: it runs from the poll
   * tick.
   * @param {"0.0.0.0"|"127.0.0.1"} newHost
   */
  function rebindTo(newHost) {
    if (rebinding || newHost === boundHost) return;
    rebinding = true;
    const portToBind = actualPort;
    const onListening = () => {
      server.removeListener("error", onError);
      const addr = server.address();
      actualPort =
        typeof addr === "object" && addr !== null ? addr.port : portToBind;
      boundHost = newHost;
      rebinding = false;
    };
    const onError = (err) => {
      server.removeListener("listening", onListening);
      rebinding = false; // retry on the next poll tick
      try {
        console.warn(
          `web-UI: rebind to ${newHost}:${portToBind} failed (${String(
            err && err.message,
          )}); retrying on the next poll tick`,
        );
      } catch {
        // warn must never break the loop
      }
    };
    try {
      server.once("listening", onListening);
      server.once("error", onError);
      // Node ≥ 18.2: destroy all live connections so close() completes
      // immediately (SSE connections are long-lived). Absent on a mock
      // createServer — close() alone still works, just slower.
      if (typeof server.closeAllConnections === "function") {
        server.closeAllConnections();
      }
      server.close(() => {
        if (!closed) server.listen(portToBind, newHost);
      });
    } catch (err) {
      server.removeListener("listening", onListening);
      server.removeListener("error", onError);
      rebinding = false;
      try {
        console.warn(
          `web-UI: rebind to ${newHost} failed (${String(err && err.message)})`,
        );
      } catch {
        // warn must never break the loop
      }
    }
  }

  return new Promise((resolveP, rejectP) => {
    let settled = false;
    // The first error (typically EADDRINUSE during listen) rejects the start
    // promise; a later error means the server is broken — nothing safe to
    // do but record it (per-client errors go through clientError above).
    server.on("error", (err) => {
      if (!settled) {
        settled = true;
        rejectP(err);
      }
    });
    server.listen(port, boundHost, () => {
      const addr = server.address();
      actualPort = typeof addr === "object" && addr !== null ? addr.port : port;
      lastSnapshotJson = "";
      pollTimer = setInterval(async () => {
        // Bind-host convergence FIRST (before snapshot work): the listen
        // socket tracks the credential state (see the bind host policy
        // above) — a /web-ui-password set/clear re-binds within one tick,
        // in BOTH directions. Must never throw into the interval.
        try {
          const want = desiredBindHost();
          if (want !== boundHost) rebindTo(want);
        } catch {
          // rebind decision must never kill the loop
        }
        let snap;
        try {
          // P6: share the per-request freshness cache — a recent request
          // snapshot is reused here rather than re-read (the rebuild is
          // async + in-flight deduped, so a burst of requests in the same
          // tick costs ONE build).
          snap = await getFleetSnapshot();
        } catch {
          return; // snapshot read must never kill the fan-out loop
        }
        // Keep the tailers aligned with the live fleet (dead members
        // reaped, sessionFile changes re-keyed, a re-registered member at a
        // recycled pid — different instance token — STOPS its tailer
        // instead of being silently retargeted; see fleet-bridge.mjs).
        try {
          tailers.sync(
            snap.members.map((m) => ({
              pid: m.pid,
              sessionFile: m.sessionFile,
              token: m.token,
            })),
          );
        } catch {
          // tailer sync must never kill the fan-out loop
        }
        // CHANGE-ONLY fan-out: a frame goes out when the snapshot differs
        // from the last one broadcast — never on every poll tick (clients
        // treat frames as events, not heartbeats; see the /events header).
        const json = JSON.stringify(snap);
        if (json !== lastSnapshotJson) {
          lastSnapshotJson = json;
          broadcast("fleet.update", snap);
        }
      }, pollMs);
      pollTimer.unref?.();
      settled = true;
      resolveP({
        port: actualPort,
        // LIVE bind host: the rebind updates `boundHost` in place, so the
        // getter reports whether the dashboard is LAN-reachable right now
        // ("0.0.0.0") or loopback-only ("127.0.0.1").
        get host() {
          return boundHost;
        },
        close: () => {
          closed = true;
          if (pollTimer) clearInterval(pollTimer);
          registry.closeAll();
          tailers.close();
          // drop this server's throttle from the shared registry (bounds
          // the side table; see authThrottleRegistry)
          authThrottleRegistry().delete(authThrottle);
          try {
            server.close();
          } catch {
            // already closed
          }
        },
      });
    });
  });
}

function extOf(p) {
  const i = p.lastIndexOf(".");
  return i >= 0 ? p.slice(i) : "";
}
