// Shared bounded async settle helper: `await until("what it waits for",
// predicate)` polls an (optionally async) predicate until it returns
// truthy, or REJECTS with a message naming what was waited for once the
// ceiling passes. It exists because the extensions tree accumulated
// hand-rolled `while (Date.now() < deadline && !done) await sleep(n)`
// loops: on timeout they fell through to a bare assertion whose failure
// said nothing about WHAT never settled, and budgets tuned near vitest's
// 5 s default test timeout produced mystery timeouts under full-suite
// load. Prefer a real completion signal (await the promise/event the
// production code exposes — e.g. permission-gate's
// _whenBashAllowMigrationSettledForTests()) and reach for this helper
// only when no such signal exists.
//
// Keep the ceiling BELOW vitest's test timeout (default 5 s) when using
// the default, so a hang fails HERE with the named message instead of as
// an anonymous "Test timed out in 5000ms".
//
// NOTE: this dir intentionally has no `index.ts`, so the launcher's
// extension auto-discovery skips it — it is a library, not an extension.

/** Poll interval between predicate checks. Small enough to keep settle
 *  latency low, large enough to not spin on sync-fs predicates. */
const DEFAULT_INTERVAL_MS = 10;
/** Ceiling: under vitest's 5 s default so the named-timeout error wins. */
const DEFAULT_TIMEOUT_MS = 4_000;

export async function until(
  what: string,
  predicate: () => boolean | Promise<boolean>,
  opts: { timeoutMs?: number; intervalMs?: number } = {},
): Promise<void> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const intervalMs = opts.intervalMs ?? DEFAULT_INTERVAL_MS;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() >= deadline) {
      throw new Error(
        `until(): timed out after ${timeoutMs}ms waiting for ${what}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}
