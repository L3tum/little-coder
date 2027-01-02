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
//
// The shared state-file TYPES (WebUiOwnerEntry, WebUiMemberOp,
// WebUiMemberEntry, WebUiMemberFields, WebUiState, WebUiLockOpts) are
// RE-EXPORTED from webui-state-core.d.mts — the single source of truth —
// so the facade and core declarations can never drift (a stale local copy
// here once lacked "print" in the member mode union and broke typecheck).
export type {
  WebUiLockOpts,
  WebUiMemberEntry,
  WebUiMemberFields,
  WebUiMemberOp,
  WebUiOwnerEntry,
  WebUiState,
} from "./webui-state-core.mjs";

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
 * URL of the fleet web-UI at the live owner's actual bound port (see
 * getWebUiPort for the configured fallback). The 0.0.0.0 bind wildcard is
 * displayed as loopback; `readWebUiStatus().remote` reports LAN exposure.
 * Shown in the banner, commands, and status; port 0 displays its real port.
 */
export function getWebUiUrl(): string;

/**
 * Resolve the web-UI NON-loopback origin allowlist: `WEBUI_ALLOWED_ORIGINS`
 * env var (comma-separated) → global settings
 * `little_coder.web_ui_allowed_origins` (array of origins, or one
 * comma-separated string) → `[]`. Same precedence + GLOBAL-scope-only rule
 * as getWebUiPort. Entries are exact `http(s)://host[:port]` origins (an
 * entry with a path/query/userinfo, a bare host, a wildcard, or a non-
 * string is REJECTED — dropped with a one-time warn per source). The
 * loopback forms (`http://127.0.0.1:<port>` / `http://localhost:<port>`)
 * are always accepted by the server's same-origin gate and do NOT belong
 * here; the request's own Host header is never trusted (DNS-rebinding —
 * this list is the ONLY way a non-loopback origin becomes acceptable).
 * Never throws.
 */
export function getWebUiAllowedOrigins(): string[];

/**
 * Max age (ms) of an owner entry's `renewedAt` stamp before the owner is
 * treated as stale (dead, re-claimable) regardless of pid liveness. The 5 s
 * owner tick renews via assertOwner, so 30 s = 6 ticks of slack.
 */
export const MAX_OWNER_AGE_MS: number;

/** Hard cap on normalized/persisted fleet member rows (see core module). */
export const WEBUI_MEMBER_MAX: number;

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
 * dropped, malformed shapes coerced, members capped at WEBUI_MEMBER_MAX).
 * null when unusable. Never throws.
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
 * Banner/`/web-ui status` read: enabled? live owner pid? LAN-exposed
 * (`remote`: the live owner's actual bind is 0.0.0.0, with the password
 * policy as the pre-listen fallback))? Never throws.
 */
export function readWebUiStatus(): {
  enabled: boolean;
  ownerPid: number | null;
  url: string;
  /** True while the dashboard's actual bind is 0.0.0.0. */
  remote: boolean;
};

/**
 * Upsert this process's member entry (see the re-exported
 * WebUiMemberFields). A re-registration by the SAME pid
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

/** Publish the actual bound host/port on this process's owner row. */
export function updateWebUiBinding(
  myPid: number,
  host: string,
  port: number,
  opts?: WebUiLockOpts,
): Promise<{
  ok: boolean;
  updated: boolean;
  reason?: "bad-args";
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
 * Spawn-whitelist check (pure w.r.t. fs state, fail-closed): the candidate,
 * after realpath (symlink resolution) on BOTH sides, must be equal to an
 * allowed dir or strictly inside one. A NON-EXISTENT candidate (a new
 * project dir the spawn will create) is accepted by resolving the NEAREST
 * EXISTING ANCESTOR and re-attaching the missing tail; a candidate equal
 * to a missing allowed root is allowed (the spawn will create it). Symlink
 * components are resolved and their TARGETS re-checked (outside target or
 * broken link → refused; hop-bounded). Empty allowlist allows nothing.
 * Never throws.
 */
export function isAllowedDir(candidate: string, allowedDirs: string[]): boolean;

/**
 * Spawn-dir preparation — the ONE place that enforces "create only after
 * the allow check": allow check (fail-closed) → `mkdir -p` → post-mkdir
 * `realpathSync` re-verification (a symlink swap between the check and the
 * mkdir resolves outside the allowlist → refused). Never throws.
 * @returns `path` is the realpath of the created/verified dir.
 */
export function ensureSpawnDir(
  candidate: string,
  allowedDirs: string[],
): { ok: true; path: string } | { ok: false; error: string };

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
