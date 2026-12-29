// Type declarations for server.mjs (the fleet web-UI HTTP server).
// Sibling `.d.mts` next to the `.mjs` (bundler moduleResolution maps
// `.mjs` → `.d.mts`).

import type { createServer, ServerResponse } from "node:http";
import type { OwnerControls } from "./owner-controls.ts";
import type { RpcChildManager } from "./rpc-children.ts";

/** Fleet snapshot polling interval (ms) — the ≤1 Hz fan-out cadence. */
export const DEFAULT_FLEET_POLL_MS: number;

/** Bounded entry history the `tail` op reply carries (plan §3.5). */
export const TAIL_HISTORY_LIMIT: number;

/**
 * Client-facing error sanitizer: absolute path-like tokens (unix `/a/b`
 * and windows `\a\b` runs) are replaced with `<path>`, whitespace
 * collapsed, length capped — local filesystem layout never leaks to the
 * browser. Path segments may contain `=`, `+`, `@` and non-ASCII chars.
 */
export function sanitizeErrorMessage(msg: string): string;

/** A member row in a `fleet.update` frame (dead pids filtered). */
export interface FleetMember {
  pid: number;
  startedAt: number;
  cwd: string;
  sessionFile: string | null;
  sessionName: string | null;
  mode: "tui" | "web-rpc";
  parentPid?: number;
  /**
   * Per-process instance token (pid-recycling defense). Carried in the
   * snapshot for server-side delivery-time validation only — the browser
   * never sends it (ops carry just the pid).
   */
  token?: string;
  /** True when the member currently holds a concurrency slot (running). */
  slotHeld: boolean;
}

/** A `fleet.update` frame payload. */
export interface FleetSnapshot {
  owner: { pid: number; startedAt: number; claimedAt: string } | null;
  members: FleetMember[];
  /**
   * Prompts that were QUEUED for a concurrency slot when their process
   * crashed and have not been recovered yet (gone owner pid — dead OR
   * recycled — in the shared pending-prompt outbox,
   * plans/pending-prompt-outbox.md). The fleet view renders this as its
   * own section (the operator path; the TUI session_start handler owns
   * restore-to-editor). Empty when nothing is unrecovered.
   */
  lostPrompts: Array<{
    pid: number;
    sessionFile: string | null;
    submittedAt: string;
    prompt: string;
  }>;
}

/**
 * Handle returned by startWebUiServer once the port is bound.
 *
 * `host` is a LIVE getter: the bind re-converges on the ≤1 Hz poll tick
 * whenever the credential state changes (0.0.0.0 only while a well-formed
 * password record is set, 127.0.0.1 otherwise), so it always reports the
 * current bind.
 */
export interface WebUiServerHandle {
  port: number;
  /** Current bind host: `"127.0.0.1"` (loopback) or `"0.0.0.0"` (LAN). */
  host: string;
  close: () => void;
}

export type WebUiWorkflowScope = "project" | "global" | "bundled";
export type WebUiWorkflowAction =
  "open" | "run" | "save" | "duplicate" | "delete";

export interface WebUiWorkflowRunStatusDetail {
  run: Record<string, unknown> | null;
  probe: "ok" | "transient" | "closed";
  sessionId?: string | null;
}

export interface WebUiServerOpts {
  port?: number;
  staticDir?: string;
  pollMs?: number;
  createServer?: typeof createServer;
  ownerPid?: number;
  /** Session-tailer fallback poll interval (ms, default 2000). */
  tailPollMs?: number;
  /**
   * Max bytes a stalled SSE consumer may buffer before being dropped
   * (default 1 MiB). Local/LAN dashboard; EventSource auto-reconnects and
   * re-fetches state, so dropping is safe and self-healing.
   */
  sseMaxBufferedBytes?: number;
  /**
   * Lifetime of an SSE stream ticket in ms (default 60_000). Tickets are
   * short-lived ONE-SHOT credentials for /events (the browser re-mints via
   * the `stream_ticket` op on every (re)connect); overridable for tests.
   */
  streamTicketTtlMs?: number;
  /**
   * Bound on concurrently PENDING (unredeemed) SSE stream tickets (default
   * STREAM_TICKETS_MAX = 1000). Each live SSE connection holds at most one
   * pending ticket, so 1000 bounds a mint-loop DoS, far beyond real usage.
   */
  streamTicketsMax?: number;
  /**
   * Dashboard session-cookie lifetime in ms (default SESSION_TTL_MS = 12h).
   * Successful `X-Web-UI-Password` header auth upgrades the caller to an
   * HttpOnly SameSite=Lax session cookie so the browser never stores the
   * raw password (see server.mjs `mintSessionCookie`); overridable for
   * tests.
   */
  sessionTtlMs?: number;
  /**
   * Bound on live session tokens per server instance (default SESSIONS_MAX
   * = 1000). At the cap cookie minting silently no-ops — the header
   * credential still works; overridable for tests.
   */
  sessionsMax?: number;
  /**
   * Enqueue an op for a member's 250 ms ops poll (default: queueOp from
   * webui-state.mjs). Injectable for tests. `opts.token` is the target
   * member's instance token taken from the per-request fleet snapshot
   * (delivery-time validation under the lock, not browser trust).
   */
  enqueueOp?: (
    pid: number,
    op: Record<string, unknown>,
    opts?: { token?: string },
  ) => Promise<{ ok: boolean; error?: string }>;
  /**
   * P3 owner control surface (owner process only). When absent, the owner
   * control / model / tool / palette ops return 501.
   */
  ownerControls?: OwnerControls | null;
  /** P3 RPC child manager (owner process only). */
  rpcMgr?: RpcChildManager | null;
  /** P3 spawn-whitelist add (writes global settings). */
  addAllowedDir?: (dir: string) => Promise<{ ok: boolean; error?: string }>;
  /** P3 spawn-whitelist remove (writes global settings). */
  removeAllowedDir?: (dir: string) => Promise<{ ok: boolean; error?: string }>;
  /**
   * Workflow ops: the agent catalog for a workflow dir (the editor's
   * subagent node inspector). Wired in index.ts to
   * `discoverAgentCatalog(cwd)` (the TS extension tree — server.mjs is
   * plain ESM and cannot import .ts). When absent, `workflow.agents`
   * returns 400 "workflow agent catalog unavailable".
   */
  workflowAgents?: (
    cwd: string,
  ) => Array<Record<string, unknown>> | Promise<Array<Record<string, unknown>>>;
  /**
   * Workflow ops: resolve the NEWEST workflow run-state marker for web-UI
   * child `childId` (child session id → per-session delegation sidecar dir
   * → newest `<runId>/state.json` with `command: "workflow"`), or null.
   * Wired in index.ts (child `getSessionId` → `delegationDir` → plain-FS
   * scan). When absent, `workflow.status` returns 400 "workflow status
   * unavailable".
   */
  workflowRunStatus?: (
    childId: number,
  ) =>
    | Record<string, unknown>
    | WebUiWorkflowRunStatusDetail
    | null
    | Promise<Record<string, unknown> | WebUiWorkflowRunStatusDetail | null>;
  /** Read one delegated JSONL sidecar through the owner's path guard. */
  readDelegationTranscript?: (path: unknown) =>
    | {
        history: Array<Record<string, unknown>>;
        historyLimit: number;
        truncated: boolean;
      }
    | null
    | Promise<{
        history: Array<Record<string, unknown>>;
        historyLimit: number;
        truncated: boolean;
      } | null>;
  /** Invalidate cached session/marker identity after a session operation. */
  workflowSessionChanged?: (
    childId: number,
    options?: { preserveMarker?: boolean },
  ) => void | Promise<void>;
  /** Trust-filtered workflow listing, wired to visibleWorkflows(cwd). */
  workflowList?: (
    cwd: string,
  ) =>
    | Array<{ name: string; scope: WebUiWorkflowScope }>
    | { visible: Array<{ name: string; scope: WebUiWorkflowScope }> }
    | Promise<
        | Array<{ name: string; scope: WebUiWorkflowScope }>
        | { visible: Array<{ name: string; scope: WebUiWorkflowScope }> }
      >;
  /** TUI-compatible open/save/delete/run refusal (null when allowed). */
  workflowGateRefusal?: (
    cwd: string,
    name: string,
    scope: WebUiWorkflowScope | "run",
    action?: WebUiWorkflowAction,
  ) => string | null | Promise<string | null>;
  /** Trust-gated workflow settings, wired to resolveWorkflowSettings(cwd). */
  workflowSettings?: (
    cwd: string,
  ) => { maxFanOut?: number } | Promise<{ maxFanOut?: number }>;
  /** Optional scalar maxFanOut adapter for standalone callers. */
  workflowMaxFanOut?: (cwd: string) => number | Promise<number>;
  /** Aliases accepted by the plain-ESM server for small integrations. */
  workflowVisible?: WebUiServerOpts["workflowList"];
  workflowGate?: WebUiServerOpts["workflowGateRefusal"];
  resolveWorkflowSettings?: WebUiServerOpts["workflowSettings"];
  /**
   * Lazy callback returning the stored web-UI credential record.
   * Called per request for /events + /api/* — a LAZY callback so
   * /web-ui-password set/clear applies without a server restart. It is
   * consulted on EVERY request (including the no-password path — a cheap
   * settings read, accepted). The server (readPasswordHash) enforces
   * exactly three states, keyed on the credential record `{v:2, salt,
   * iter, hash}` (a salted PBKDF2-SHA256 record):
   *   - `null`/`undefined` return = no password set → /events + /api/*
   *     are open exactly as without the option;
   *   - a well-formed v2 record = protected: /api/* requests must carry
   *     the RAW password as the `X-Web-UI-Password` header (browser fetch
   *     over the local connection — loopback, or the LAN while the
   *     password-gated 0.0.0.0 bind is active; no query-param form, a
   *     credential never sits in a URL); the server re-derives the PBKDF2
   *     digest and compares it to the stored hash in constant time. A set
   *     record ALSO switches the bind to 0.0.0.0 (LAN-reachable) on the
   *     next poll tick; clearing it returns to 127.0.0.1. /events requires
   *     a `?ticket=` one-shot stream ticket minted via the `stream_ticket`
   *     op (EventSource cannot set headers); otherwise 401
   *     `password required`;
   *   - anything else (a legacy bare 64-hex sha256 value, a hand-edited/
   *     truncated/wrong-type record) = MALFORMED → FAIL CLOSED (401) with a
   *     one-time console.warn, same as a callback that THROWS (treated as
   *     "credential unknown" / settings unreadable) — distinct from the
   *     legitimate no-password null. The reader (readWebUiPasswordHash)
   *     passes the raw stored value through unmodified, so the `unknown`
   *     type is intentional.
   */
  getPasswordHash?: () => unknown;
  /**
   * Lazy callback returning the NON-loopback origin allowlist for the
   * same-origin gate (the current `WEBUI_ALLOWED_ORIGINS` env /
   * `little_coder.web_ui_allowed_origins` value, resolved by
   * getWebUiAllowedOrigins in _shared/webui-state.mjs). Consulted per
   * request (a settings edit applies without a restart). The loopback
   * forms (`http://127.0.0.1:<port>` / `http://localhost:<port>`) are
   * always accepted by the gate and do NOT belong in this list; the
   * request's Host header is NEVER consulted (DNS-rebinding defense).
   * Absent → loopback forms only; a non-array return or a throw fails
   * closed to loopback-only.
   */
  getAllowedOrigins?: () => unknown;
  /**
   * Per-peer failed-auth lockout limit (default AUTH_FAIL_LIMIT = 8).
   * Test knob — see createAuthThrottle.
   */
  authFailLimit?: number;
  /**
   * Failed-auth fixed window in ms (default AUTH_FAIL_WINDOW_MS = 60_000).
   * Test knob — see createAuthThrottle.
   */
  authFailWindowMs?: number;
  /**
   * Credential KDF used to verify a request password against the stored
   * record (default: ASYNC PBKDF2-SHA256 — libuv thread pool, so a
   * wrong-password flood never blocks the event loop — 32-byte output,
   * 32-byte hex-decoded salt). Injectable for tests so the 100k-iteration
   * derivation can be counted; a SYNC return is accepted too (the server
   * awaits either shape). `saltHex` is the record's 64-hex salt; the return
   * must be the 32-byte digest compared against `record.hash`.
   */
  kdf?: (
    password: string,
    saltHex: string,
    iter: number,
  ) => import("node:crypto").Buffer | Promise<import("node:crypto").Buffer>;
}

/**
 * Build the current fleet snapshot for `fleet.update` (live owner + live
 * members with `slotHeld` merged from the concurrency file, plus
 * `lostPrompts` from the pending-prompt outbox). ASYNC — the lost-prompts
 * verdict uses the non-blocking recycled-pid probe; never rejects (every
 * failure degrades — liveness-only lost set, members/owner intact).
 */
export function buildFleetSnapshot(): Promise<FleetSnapshot>;

/** One SSE connection tracked by the backpressure registry. */
export interface SseConn {
  res: ServerResponse;
  /** Bytes pending in the kernel buffer since the last drain. */
  pending: number;
  /** True once dropped for exceeding the buffer cap. */
  dropped: boolean;
}

/** SSE backpressure registry (one per server). */
export interface SseRegistry {
  add(res: ServerResponse): SseConn;
  send(conn: SseConn, text: string): void;
  remove(conn: SseConn): void;
  closeAll(): void;
  size(): number;
  /** The set of currently-tracked connections. */
  conns: Set<SseConn>;
}

/**
 * Create an SSE backpressure registry. Tracks per-connection pending bytes
 * and drops consumers that buffer beyond `maxBufferedBytes` (default
 * 1 MiB). Loopback-only dashboard; EventSource auto-reconnects and
 * re-fetches state, so dropping is safe.
 */
export function createSseRegistry(opts?: {
  maxBufferedBytes?: number;
}): SseRegistry;

/**
 * Per-peer failed-auth allowance per peer before lockout (8 free guesses
 * per window) — bounds credential brute-forcing AND the per-window KDF
 * work an attacker can force. See createAuthThrottle.
 */
export const AUTH_FAIL_LIMIT: number;
/** Fixed window (ms, 60 000) the failure streak is measured in. */
export const AUTH_FAIL_WINDOW_MS: number;

/** One per-peer failed-auth throttle instance (see createAuthThrottle). */
export interface AuthThrottle {
  /**
   * True while `peer` is locked out: streak ≥ limit inside the fixed
   * window (an expired streak reports false and is reaped).
   */
  isThrottled(peer: string): boolean;
  /**
   * Start/extend `peer`'s failure streak. Fixed window: the window is
   * anchored at the streak's FIRST failure — later failures never slide
   * an active lockout. Evicts the oldest streak past `maxPeers`.
   */
  recordFailure(peer: string): void;
  /** Wipe `peer`'s streak (a successful auth). */
  clear(peer: string): void;
  /** Wipe ALL tracked peers (test seam — see resetWebUiAuthThrottles). */
  reset(): void;
}

/** createAuthThrottle options (all optional; defaults: AUTH_FAIL_LIMIT /
 * AUTH_FAIL_WINDOW_MS / 4096 peers / Date.now). */
export interface AuthThrottleOpts {
  limit?: number;
  windowMs?: number;
  maxPeers?: number;
  /** Injectable clock (keeps tests hermetic; production uses Date.now). */
  now?: () => number;
}

/**
 * Per-peer failed-auth throttle: a fixed-window count-then-lockout keyed
 * by the SOCKET PEER address the kernel accepted (never a request header —
 * DNS-rebinding reasoning, see the server's originAllowed). On the loopback
 * bind every peer is 127.0.0.1, so the throttle degrades to per-server —
 * an accepted trade-off (short lockout: window expiry, or ANY successful
 * auth clears the streak). Instances self-register on the shared
 * `globalThis.__littleCoderWebUiAuthThrottles` side table.
 */
export function createAuthThrottle(opts?: AuthThrottleOpts): AuthThrottle;

/**
 * Test hook: the shared throttle registry — the identical Set stored on
 * `globalThis.__littleCoderWebUiAuthThrottles` (seed/assert the dedup;
 * repo convention like `__getSubprocessRegistry`).
 */
export function __getWebUiAuthThrottleRegistry(): Set<AuthThrottle>;

/**
 * Test seam: wipe the streak state of EVERY registered throttle so each
 * test starts un-throttled. The lockout itself keeps standard semantics
 * (the correct password does NOT bypass it); nothing in the request path
 * ever calls this.
 */
export function resetWebUiAuthThrottles(): void;

/**
 * Start the web-UI server. Resolves to the handle once the port is bound;
 * REJECTS with the listen error (EADDRINUSE included) — the caller must
 * treat a failed bind as "not claiming ownership". Bind host: 127.0.0.1
 * unless a well-formed web-UI password record is set (via
 * getPasswordHash), in which case 0.0.0.0 — and the bind re-converges on
 * the ≤1 Hz poll tick whenever the record is set/clear (no restart;
 * handle.host tracks the live bind).
 */
export function startWebUiServer(
  opts?: WebUiServerOpts,
): Promise<WebUiServerHandle>;
