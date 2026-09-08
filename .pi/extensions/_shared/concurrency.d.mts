// Type declarations for concurrency.mjs (the shared global max-concurrency
// slot manager). Sibling `.d.mts` next to the `.mjs`: under the repo's
// `moduleResolution: "bundler"`, a `../_shared/concurrency.mjs` import from
// TS resolves to this declaration (TS maps `.mjs` → `.d.mts`).
//
// The module itself is plain dependency-light ESM (node:fs + proper-lockfile
// transitively via settings-write.mjs) so the plain-.mjs launcher can import
// it natively and the jiti-loaded TS extensions can import it with these
// types.

/** Default cap when the setting is missing/invalid/non-positive. */
export const DEFAULT_MAX_CONCURRENCY: number;
/** State file name (sibling of settings.json in the agent dir). */
export const CONCURRENCY_STATE_FILE: string;
/** Poll interval (ms) between slot-wait retries while the pool is full. */
export const DEFAULT_SLOT_WAIT_MS: number;
/**
 * Bounded queue wait (ms): after this long of unsuccessful polling, acquire
 * degrades to run-anyway (no slot) rather than waiting forever. Breaks the
 * nested-delegation deadlock; worst case a brief over-admission, never a hang.
 */
export const DEFAULT_MAX_WAIT_MS: number;
/** Default onWait re-notify throttle (ms) while the pool stays full. */
export const NOTIFY_THROTTLE_MS: number;
/**
 * RAM budget per concurrently running agent slot (v1 constant; an optional
 * user setting is a named follow-up). A slot is a FULL pi process
 * (~300–500 MB RSS).
 */
export const BYTES_PER_SLOT: number;
/**
 * Floor for the RAM-limited effective cap (matches the /max-concurrency ≥2
 * self-deadlock floor).
 */
export const MIN_EFFECTIVE_CONCURRENCY: number;

/**
 * Path of the shared slot state file:
 * `$PI_CODING_AGENT_DIR/little-coder-concurrency.json` or
 * `~/.pi/agent/little-coder-concurrency.json`.
 */
export function concurrencyStatePath(): string;

/**
 * Read `little_coder.max_concurrency` from the GLOBAL settings file
 * (default 8; invalid/non-positive → 8). NEVER throws.
 *
 * Cross-reference: subagent/settings.ts getMaxConcurrency() reads the same
 * file + key — keep the two readers in sync.
 */
export function readMaxConcurrency(): number;

/**
 * RAM-aware effective concurrency cap:
 * `max(2, min(configuredMax, floor(os.freemem() / BYTES_PER_SLOT)))`. Free
 * memory only LOWERS the configured cap; the floor guards low-memory
 * machines from starving to 0/1. A configured max below the floor is
 * returned as-is. Any os.freemem() failure falls back to the configured
 * max (fail-safe). NEVER throws.
 */
export function effectiveMaxConcurrency(configuredMax?: number): number;

/**
 * Whether a pid refers to a live process (kill(pid, 0): ESRCH → false,
 * EPERM → true, non-numeric → false).
 */
export function pidAlive(pid: unknown): boolean;

/**
 * Test helper: drop this process's owned-slot tracking without touching the
 * state file.
 */
export function __resetOwnedSlotIds(): void;

export interface AcquireSlotOptions {
  /**
   * Called (throttled) while the pool is full: on the first poll, whenever
   * the count changes, and at most once every `notifyThrottleMs`.
   */
  onWait?: (count: number, max: number) => void;
  /** Abort signal — aborting while queued ends the wait. */
  signal?: AbortSignal;
  /** Poll interval (ms) while waiting. Default DEFAULT_SLOT_WAIT_MS. */
  waitMs?: number;
  /**
   * Bounded queue wait (ms). After this long of unsuccessful polling the
   * acquire degrades to run-anyway (no slot). Default DEFAULT_MAX_WAIT_MS.
   */
  maxWaitMs?: number;
  /**
   * onWait re-notify interval (ms) while the pool stays full at the same
   * count. 0 disables the throttle. Default NOTIFY_THROTTLE_MS.
   */
  notifyThrottleMs?: number;
}

/**
 * Acquire result: a held slot, or a fail-safe "run anyway" (degraded) /
 * aborted-while-waiting outcome (slotId null, nothing held).
 */
export type AcquireSlotResult =
  | { ok: true; slotId: string }
  | { ok: true; slotId: null; degraded: true }
  | { ok: true; slotId: null; aborted: true };

/**
 * Acquire one global slot, waiting (poll + retry under the shared settings
 * lock) while the pool is full. `max` is re-read on every attempt as the
 * RAM-aware effective cap (effectiveMaxConcurrency). The queue wait is
 * bounded (default DEFAULT_MAX_WAIT_MS): on timeout it degrades to
 * `{ ok: true, slotId: null, degraded: true }` (run anyway). NEVER rejects —
 * every failure degrades to run-anyway.
 */
export function acquireSlot(
  opts?: AcquireSlotOptions,
): Promise<AcquireSlotResult>;

/**
 * Release a previously acquired slot. `null`/`undefined` is a no-op.
 * NEVER throws; the dead-pid reaper is the backstop for unreleased slots.
 */
export function releaseSlot(slotId: string | null | undefined): Promise<void>;
