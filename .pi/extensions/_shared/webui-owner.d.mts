// Type declarations for webui-owner.mjs (fleet web-UI owner election:
// claim / self-heal re-assert / release / force-release + renewal cadence).
// Sibling `.d.mts` next to the `.mjs`: under the repo's
// `moduleResolution: "bundler"`, a `./webui-owner.mjs` import from TS
// resolves to this declaration (TS maps `.mjs` → `.d.mts`).

import type { WebUiLockOpts } from "./webui-state-core.mjs";

/**
 * Owner renewal write-cadence (P3): renew at most every this many owner
 * ticks. See webui-owner.mjs for the derivation (K * TICK_MS).
 */
export const OWNER_RENEWAL_EVERY_TICKS: number;

/**
 * Age (ms) after which assertOwner bumps+writes `renewedAt` again (renew at
 * most every K ticks). = K * TICK_MS = (K/GRACE) * MAX_OWNER_AGE_MS =
 * 15 000 ms for the current constants. Worst-case live staleness is
 * (K+1)*TICK_MS = 20 000 ms, well under the 30 000 ms reap threshold.
 */
export const OWNER_RENEWAL_THRESHOLD_MS: number;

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
 * Publish this owner's actual listening endpoint. Only the matching live
 * owner row is updated; a late callback after failover is a no-op. Port 0 is
 * rejected because it is a configuration value, not a bound endpoint.
 * Never throws.
 */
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
