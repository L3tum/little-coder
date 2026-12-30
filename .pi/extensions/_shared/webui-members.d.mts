// Type declarations for webui-members.mjs (fleet web-UI member entries +
// the owner→member ops queue). Sibling `.d.mts` next to the `.mjs`: under
// the repo's `moduleResolution: "bundler"`, a `./webui-members.mjs` import
// from TS resolves to this declaration (TS maps `.mjs` → `.d.mts`).

import type {
  WebUiLockOpts,
  WebUiMemberEntry,
  WebUiMemberFields,
  WebUiMemberOp,
} from "./webui-state-core.mjs";

/**
 * Upsert this process's member entry. A re-registration by the SAME pid
 * preserves the original `startedAt` (owner tie-break never changes
 * mid-life) and a legacy token-less entry picks up the caller's token.
 * A same-pid re-registration under a FOREIGN token (pid recycling — the
 * original process is dead) REPLACES the entry wholesale under the lock,
 * dropping its stale ops queue and restarting the startedAt tie-break key.
 * Dead-pid members reaped under the same lock. When WEBUI_MEMBER_MAX live
 * rows are present, a new pid is refused with `fleet member cap reached`
 * rather than evicting a live member/ops queue. Never throws.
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
