// Type declarations for webui-state.mjs (the shared fleet web-UI state +
// election core). Sibling `.d.mts` next to the `.mjs`: under the repo's
// `moduleResolution: "bundler"`, a `../_shared/webui-state.mjs` import from
// TS resolves to this declaration (TS maps `.mjs` → `.d.mts`).
//
// The module itself is plain dependency-light ESM (node:fs + proper-lockfile
// transitively via settings-write.mjs) so jiti-loaded TS extensions can
// import it with these types.

/** Fixed loopback port for the fleet web-UI (hardcoded, no auth). */
export const WEBUI_PORT: number;
/** State file name (sibling of settings.json in the agent dir). */
export const WEBUI_STATE_FILE: string;
/** Loopback URL shown in the banner, commands, and docs. */
export const WEBUI_URL: string;

/**
 * Max age (ms) of an owner entry's `renewedAt` stamp before the owner is
 * treated as stale (dead, re-claimable) regardless of pid liveness. The 5 s
 * owner tick renews via assertOwner, so 30 s = 6 ticks of slack.
 */
export const MAX_OWNER_AGE_MS: number;

/** Cap on how many session files listSessionsForCwd stats + tail-reads. */
export const SESSIONS_LIST_MAX: number;

/** A live owner entry (dead owners normalize to null). */
export interface WebUiOwnerEntry {
  pid: number;
  /** Process start time (ms epoch) — the owner tie-break key. */
  startedAt: number;
  /** ISO timestamp of the last claim/re-assert. */
  claimedAt: string;
  /** Epoch ms of the last owner-tick renewal (absent in pre-renewal files). */
  renewedAt?: number;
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
 * locks the dashboard instead of silently opening it. Never throws.
 */
export function readWebUiPasswordHash(): unknown;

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
}

/**
 * Upsert this process's member entry. A re-registration by the SAME pid
 * preserves the original `startedAt` (owner tie-break never changes
 * mid-life). Dead-pid members reaped under the same lock. Never throws.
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
 * writes the owner entry only when it wins. Never throws.
 */
export function claimOwnerIfWinner(
  myPid: number,
  myStartedAt: number,
  opts?: WebUiLockOpts,
): Promise<{
  ok: boolean;
  reason?: "owner-live" | "not-winner" | "bad-args";
  error?: string;
}>;

/**
 * Owner self-heal re-assert: bumps `renewedAt` and writes when I already
 * own it (the 5 s owner tick keeps the staleness guard fresh), claims when
 * no live owner exists, refuses when a different live pid owns it. Never
 * throws.
 */
export function assertOwner(
  myPid: number,
  myStartedAt: number,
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
 * member is absent or its pid is dead. Never throws.
 */
export function queueOp(
  pid: number,
  op: {
    op: string;
    text?: string;
    deliverAs?: "steer" | "followUp";
  },
  opts?: WebUiLockOpts,
): Promise<{ ok: boolean; error?: string }>;

/**
 * Pop (consume) MY ops — fast path is a lock-free read; the lock is only
 * taken when ops are actually pending. Never throws.
 */
export function popMyOps(
  pid: number,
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
 * latest `session_info` entry (bounded tail read). Missing dir → [].
 * Never throws.
 */
export function listSessionsForCwd(
  cwd: string,
  opts?: { agentDir?: string },
): Array<{ path: string; mtimeMs: number; name: string | null }>;

/**
 * Read the LATEST `session_info` entry's name from the END of a session
 * file (bounded tail read). null when absent. Never throws.
 */
export function readSessionName(path: string): string | null;
