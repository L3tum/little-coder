// Type declarations for webui-state.mjs (the shared fleet web-UI state +
// election FACADE). Sibling `.d.mts` next to the `.mjs`: under the repo's
// `moduleResolution: "bundler"`, a `../_shared/webui-state.mjs` import from
// TS resolves to this declaration (TS maps `.mjs` → `.d.mts`).
//
// SPLIT (behavior unchanged): webui-state.mjs is now a thin facade that
// re-exports the ENTIRE public API below from focused submodules, each
// with its own sibling `.d.mts`:
//
//   webui-state-core.d.mts — state file (path, locked RMW, normalization,
//                            reaping) + the shared state-file types
//   webui-owner.d.mts      — owner election + renewal cadence
//   webui-members.d.mts    — member entries + ops queue
//   webui-tokens.d.mts     — instance-token rules (internal, NOT re-exported
//                            by the facade)
//   webui-sessions.d.mts   — session-file listing/scanning
//   webui-dir-policy.d.mts — spawn whitelist / dir allowlist
//   webui-password.d.mts   — password credential-record validation + readers
//
// This consolidated declaration covers the facade API exactly (same
// names, same signatures as before the split) so importers of
// webui-state.mjs need zero changes. The module itself is plain
// dependency-light ESM (node:fs + proper-lockfile transitively via
// settings-write.mjs) so jiti-loaded TS extensions can import it with
// these types.

/**
 * DEFAULT loopback port for the fleet web-UI (overridable — see
 * getWebUiPort; the server enforces same-origin checks against the actual
 * bound port).
 */
export const WEBUI_PORT: number;
/** State file name (sibling of settings.json in the agent dir). */
export const WEBUI_STATE_FILE: string;

/**
 * Resolve the fleet web-UI port: `WEBUI_PORT` env var → global settings
 * `little_coder.web_ui_port` → the default WEBUI_PORT (15151). Each source
 * must be an integer 0 <= p <= 65535 (0 = ephemeral); a present-but-invalid
 * source is silently skipped, with a one-time console.warn per invalid
 * source. Never throws.
 */
export function getWebUiPort(): number;

/**
 * Loopback URL of the fleet web-UI at the RESOLVED port (see getWebUiPort):
 * `http://127.0.0.1:<port>`. Shown in the banner, commands, and status.
 */
export function getWebUiUrl(): string;

/**
 * Max age (ms) of an owner entry's `renewedAt` stamp before the owner is
 * treated as stale (dead, re-claimable) regardless of pid liveness. The 5 s
 * owner tick renews via assertOwner, so 30 s = 6 ticks of slack.
 */
export const MAX_OWNER_AGE_MS: number;

/**
 * Owner renewal write-cadence (P3): renew at most every this many owner
 * ticks. See webui-state.mjs for the derivation (K * TICK_MS).
 */
export const OWNER_RENEWAL_EVERY_TICKS: number;

/**
 * Age (ms) after which assertOwner bumps+writes `renewedAt` again (renew at
 * most every K ticks). = K * TICK_MS = (K/GRACE) * MAX_OWNER_AGE_MS =
 * 15 000 ms for the current constants. Worst-case live staleness is
 * (K+1)*TICK_MS = 20 000 ms, well under the 30 000 ms reap threshold.
 */
export const OWNER_RENEWAL_THRESHOLD_MS: number;

/** Cap on how many session files listSessionsForCwd stats + tail-reads. */
export const SESSIONS_LIST_MAX: number;

/**
 * Is `v` a well-formed v2 web-UI credential record — the salted PBKDF2
 * record `/web-ui-password` stores (`{v:2, salt, iter, hash}`)? Pure shape
 * check: non-array object with `v === 2`, a 64-hex (32-byte) `salt`, a
 * positive-integer `iter`, and a 64-hex (32-byte) `hash`. A legacy bare
 * 64-hex sha256 (or any other shape) is malformed, not a credential.
 * Single source of truth shared by webui/server.mjs (readPasswordHash,
 * the fail-closed gate) and webui/commands.ts (/web-ui). Never throws.
 */
export function isCredentialRecord(v: unknown): boolean;

/** A live owner entry (dead owners normalize to null). */
export interface WebUiOwnerEntry {
  pid: number;
  /** Process start time (ms epoch) — the owner tie-break key. */
  startedAt: number;
  /** ISO timestamp of the last claim/re-assert. */
  claimedAt: string;
  /** Epoch ms of the last owner-tick renewal (absent in pre-renewal files). */
  renewedAt?: number;
  /**
   * Per-process instance token (absent in pre-token files): minted by the
   * claiming process and re-stamped on the pid-recycling takeover path.
   */
  token?: string;
}

/** One op queued for a member by the owner (ops queue, §3.4a of the plan). */
export interface WebUiMemberOp {
  id: string;
  op: string;
  text?: string;
  deliverAs?: "steer" | "followUp";
}

/** A fleet member entry in the state file. */
export interface WebUiMemberEntry {
  pid: number;
  /** Process start time (ms epoch) — preserved across re-registration. */
  startedAt: number;
  cwd: string;
  sessionFile: string | null;
  sessionName: string | null;
  mode: "tui" | "web-rpc";
  parentPid?: number;
  /** Unique RPC-child id (set by the child from LITTLE_CODER_WEB_CHILD_ID). */
  webChildId?: number;
  /**
   * Per-process instance token (absent in pre-token entries): minted once
   * per process at extension load and registered with it. Validated at op
   * delivery (queueOp/popMyOps) and by the tailer sync; a same-pid
   * re-registration under a FOREIGN token (pid recycling) REPLACES the
   * entry wholesale under the lock, dropping its stale ops.
   */
  token?: string;
  ops: WebUiMemberOp[];
}

/** Normalized state document. */
export interface WebUiState {
  owner: WebUiOwnerEntry | null;
  members: WebUiMemberEntry[];
}

export interface WebUiLockOpts {
  staleMs?: number;
  maxRetries?: number;
  retryDelayMs?: number;
}

/**
 * Path of the shared web-UI state file:
 * `$PI_CODING_AGENT_DIR/little-coder-webui.json` or
 * `~/.pi/agent/little-coder-webui.json`.
 */
export function webUiStatePath(): string;

/**
 * Read-modify-write the web-UI state file under the shared lock (delegate
 * over updateSettingsFile). `mutate` returning `false` skips the write.
 * Never rejects.
 */
export function updateWebUiState(
  mutate: (doc: Record<string, unknown>) => false | void,
  opts?: WebUiLockOpts,
): Promise<{
  ok: boolean;
  path: string;
  value?: Record<string, unknown>;
  error?: string;
}>;

/**
 * Normalize a raw parsed document into the expected shape (dead pids
 * dropped, malformed shapes coerced). null when unusable. Never throws.
 */
export function normalizeState(raw: unknown): WebUiState | null;

/**
 * Read the state file (no lock, no write; live pids only). Missing /
 * malformed → null. Never throws.
 */
export function readWebUiState(): WebUiState | null;

/**
 * Read `little_coder.web_ui` from the GLOBAL settings file only. true only
 * when strictly `true`. Never throws.
 */
export function readWebUiSetting(): boolean;

/**
 * Read the web-UI password hash (`little_coder.web_ui_password_hash`) from
 * the GLOBAL settings file only. A stored value is returned AS-IS (valid
 * or not) — format validation and the fail-closed gate live in the
 * server's readPasswordHash (server.mjs), so a present-but-malformed hash
 * locks the dashboard instead of silently opening it. The stored value is
 * the v2 salted-PBKDF2 credential record `{ v: 2, salt, iter, hash }`;
 * the plaintext password is never stored. Never throws.
 */
export function readWebUiPasswordHash(): unknown;

/**
 * Per-request (memoized) web-UI password hash reader: the cached version of
 * readWebUiPasswordHash — reuses the parsed value while the settings file's
 * mtimeMs+size are unchanged and within the TTL backstop, re-reading on a
 * set/clear (mtime change). A throw from the re-read propagates (the server
 * maps it to fail-closed). Never caches a throw.
 */
export function readWebUiPasswordHashCached(): unknown;

/**
 * Banner/`/web-ui status` read: enabled? live owner pid? Never throws.
 */
export function readWebUiStatus(): {
  enabled: boolean;
  ownerPid: number | null;
  url: string;
};

/** Fields accepted by registerMember. */
export interface WebUiMemberFields {
  pid: number;
  startedAt: number;
  cwd: string;
  mode?: "tui" | "web-rpc";
  parentPid?: number;
  sessionFile?: string | null;
  sessionName?: string | null;
  /** Unique RPC-child id; kept only when a positive integer. */
  webChildId?: number;
  /**
   * Per-process instance token (minted once per process); persisted in the
   * member entry and used for delivery-time identity validation. Omit for
   * legacy (token-less) entries — a token-less entry only ever matches a
   * missing token.
   */
  token?: string;
}

/**
 * Upsert this process's member entry. A re-registration by the SAME pid
 * preserves the original `startedAt` (owner tie-break never changes
 * mid-life) and a legacy token-less entry picks up the caller's token.
 * A same-pid re-registration under a FOREIGN token (pid recycling — the
 * original process is dead) REPLACES the entry wholesale under the lock,
 * dropping its stale ops queue and restarting the startedAt tie-break key.
 * Dead-pid members reaped under the same lock. Never throws.
 */
export function registerMember(
  fields: WebUiMemberFields,
  opts?: WebUiLockOpts,
): Promise<{ ok: boolean; error?: string }>;

/**
 * Refresh a member's display fields (sessionFile/sessionName). No-op when
 * the member is not registered. Never throws.
 */
export function refreshMember(
  pid: number,
  fields: { sessionFile?: string | null; sessionName?: string | null },
  opts?: WebUiLockOpts,
): Promise<{ ok: boolean; found: boolean; error?: string }>;

/**
 * Remove a member entry (session_shutdown). No-op when absent. Never throws.
 */
export function removeMember(
  pid: number,
  opts?: WebUiLockOpts,
): Promise<{ ok: boolean; error?: string }>;

/**
 * Read the LIVE member list for display (dead pids filtered). Missing /
 * malformed file → []. Never throws.
 */
export function readMembers(): WebUiMemberEntry[];

/**
 * Atomic owner claim under ONE locked read-reap: a live owner blocks
 * (reason "owner-live"); otherwise the winner = min(startedAt, tie → lower
 * pid) over live `mode:"tui"` members plus the caller itself (a
 * register/claim race must never strand the fleet ownerless). The caller
 * writes the owner entry only when it wins (with its instance token).
 * Never throws.
 */
export function claimOwnerIfWinner(
  myPid: number,
  myStartedAt: number,
  myToken?: string,
  opts?: WebUiLockOpts,
): Promise<{
  ok: boolean;
  reason?: "owner-live" | "not-winner" | "bad-args";
  error?: string;
}>;

/**
 * Owner self-heal re-assert: bumps `renewedAt` and writes when I already
 * own it (the 5 s owner tick keeps the staleness guard fresh), claims when
 * no live owner exists, refuses when a different live pid owns it. A
 * same-pid owner entry with a FOREIGN token (pid recycling — the original
 * owner is dead) is TAKEN OVER: re-stamped with the caller's startedAt +
 * token. Never throws.
 */
export function assertOwner(
  myPid: number,
  myStartedAt: number,
  myToken?: string,
  opts?: WebUiLockOpts,
): Promise<{
  ok: boolean;
  claimed?: boolean;
  reason?: "owner-live" | "bad-args";
  error?: string;
}>;

/**
 * Release ownership (only when I am the recorded owner). No-op otherwise.
 * Never throws.
 */
export function releaseOwner(
  myPid: number,
  opts?: WebUiLockOpts,
): Promise<{ ok: boolean; released: boolean; error?: string }>;

/**
 * Force-release ownership regardless of who (or what) holds it — breaks a
 * wedged election (e.g. a dead owner whose pid was reused by an unrelated
 * process). The current live owner re-asserts on its next tick, so it is
 * self-healing, not destructive. Never throws.
 */
export function forceReleaseOwner(
  opts?: WebUiLockOpts,
): Promise<{ ok: boolean; released: boolean; error?: string }>;

/**
 * Enqueue an op for a member (owner → attached TUI). Refused when the
 * member is absent, its pid is dead, or the presented instance token does
 * not agree with the member entry's stored token under the shared lock
 * (a token-less legacy entry matches only a missing token). Never throws.
 */
export function queueOp(
  pid: number,
  op: {
    op: string;
    text?: string;
    deliverAs?: "steer" | "followUp";
  },
  opts?: WebUiLockOpts & {
    /** The TARGET member's instance token (the caller's own snapshot read). */
    token?: string;
  },
): Promise<{ ok: boolean; error?: string }>;

/**
 * Pop (consume) MY ops — fast path is a lock-free read; the lock is only
 * taken when ops are actually pending. `token` is the CALLER's own
 * per-process token: an entry at my pid carrying a DIFFERENT token
 * (recycled pid — the original process is gone) is never consumed. Never
 * throws.
 */
export function popMyOps(
  pid: number,
  token?: string,
  opts?: WebUiLockOpts,
): Promise<{ ok: boolean; ops: WebUiMemberOp[]; error?: string }>;

/**
 * Expand a leading `~` / `~/x` to the user's home dir; otherwise resolve
 * against the process cwd. Empty/invalid input → "".
 */
export function expandHome(p: string): string;

/**
 * Spawn-whitelist check (pure w.r.t. fs state, fail-closed): the candidate
 * must exist and, after realpath on BOTH sides, be equal to an allowed dir
 * or strictly inside one (`+ sep` blocks `~/projects` matching
 * `~/projects-evil`). Empty allowlist allows nothing. Never throws.
 */
export function isAllowedDir(candidate: string, allowedDirs: string[]): boolean;

/**
 * Pure replica of pi's cwd → session-dir encoding: `<agentDir>/sessions/
 * --<encoded cwd>--/` (strip one leading `/` or `\`, map every `/` `\` `:`
 * to `-`).
 */
export function sessionDirForCwd(cwd: string, agentDir?: string): string;

/**
 * List a member's own session files (cwd-scoped /resume picker), newest
 * first (mtime), with the display name when recoverable from the file's
 * latest `session_info` entry (bounded tail read). ASYNC (fs/promises): the
 * owner's HTTP resume-picker path dispatches this, so the capped I/O never
 * blocks the owner event loop. Missing dir → []. Never throws.
 */
export function listSessionsForCwd(
  cwd: string,
  opts?: { agentDir?: string },
): Promise<Array<{ path: string; mtimeMs: number; name: string | null }>>;

/**
 * Read the LATEST `session_info` entry's name from the END of a session
 * file (bounded tail read, SYNC — display-only; the resume-picker path
 * uses an internal async twin inside listSessionsForCwd). null when
 * absent. Never throws.
 */
export function readSessionName(path: string): string | null;
