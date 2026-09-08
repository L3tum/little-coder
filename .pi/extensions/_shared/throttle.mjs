// Shared trailing-edge throttle for high-frequency UI updates
// (subagent streaming: per-child-event progress lines in the parent TUI).
//
// Coalesces calls to `fn` to at most once every `intervalMs` (default 250 ms
// = ≤ 4 Hz) with a TRAILING edge: intermediate calls are dropped, and the
// pending emit always delivers the LATEST state — `fn` re-reads its state at
// fire time, so nothing is stale or lost. `flush()` emits immediately (final
// state); `clear()` drops a pending emit (abort/shutdown).
//
// One implementation for every call site so the timer bookkeeping exists in
// exactly one place. Plain dependency-light ESM (no imports at all):
// importable both from the plain-.mjs launcher and from jiti-loaded TS
// extensions (types in the sibling throttle.d.mts).
//
// LOCATION: _shared/ must stay under .pi/extensions/ so jiti-loaded TS
// extensions can import it (same constraint as concurrency.mjs).

/**
 * Create a trailing-edge throttle around `fn`.
 *
 * @param {() => void} fn  Emits the CURRENT state — must read whatever is
 *   up to date at call time (the throttle never captures per-call args).
 * @param {{intervalMs?: number}} [opts]  Coalesce window in ms (default 250).
 * @returns {{
 *   update: () => void,   // schedule the coalesced trailing emit
 *   flush: () => void,    // emit the pending state immediately (no-op if none)
 *   clear: () => void,    // drop pending state + timer (shutdown)
 *   pending: boolean,     // an emit is currently pending
 * }}
 */
export function createTrailingThrottle(fn, { intervalMs = 250 } = {}) {
  let timer = null;
  let pending = false;
  const emit = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    pending = false;
    try {
      fn();
    } catch {
      // a broken emit must not kill the caller's event path
    }
  };
  return {
    update() {
      if (timer) return; // trailing edge: the pending emit re-reads state
      pending = true;
      timer = setTimeout(emit, intervalMs);
      timer.unref?.();
    },
    flush() {
      if (!pending && !timer) return;
      emit();
    },
    clear() {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      pending = false;
    },
    get pending() {
      return pending;
    },
  };
}
