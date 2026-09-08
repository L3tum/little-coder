// Type declarations for throttle.mjs (the shared trailing-edge throttle).
// Sibling `.d.mts` next to the `.mjs`: under the repo's
// `moduleResolution: "bundler"`, a `../_shared/throttle.mjs` import from TS
// resolves to this declaration (TS maps `.mjs` → `.d.mts`).

/** A trailing-edge throttle: coalesces `fn` to ≤ once per window. */
export interface TrailingThrottle {
  /** Schedule the coalesced trailing emit (intermediate calls drop). */
  update: () => void;
  /** Emit the pending state immediately (no-op when nothing is pending). */
  flush: () => void;
  /** Drop pending state + timer (abort/shutdown). */
  clear: () => void;
  /** Whether an emit is currently pending. */
  readonly pending: boolean;
}

/**
 * Create a trailing-edge throttle around `fn`: at most one emit per
 * `intervalMs` (default 250 ms — ≤ 4 Hz), trailing edge, latest state
 * always delivered (`fn` re-reads its state at fire time).
 *
 * @param fn  Emits the CURRENT state — must read whatever is up to date at
 *   call time (the throttle never captures per-call args).
 * @param opts  `intervalMs` coalesce window (default 250).
 */
export function createTrailingThrottle(
  fn: () => void,
  opts?: { intervalMs?: number },
): TrailingThrottle;
