// Test-only bounded async settle helper. Keep this module out of the runtime
// extension tree: it is imported by Vitest suites and E2E harnesses, not by
// shipped extensions.
//
// `await until("what it waits for", predicate)` polls an (optionally async)
// predicate until it returns truthy, or REJECTS with a message naming what was
// waited for once the ceiling passes. Prefer a real completion signal (await
// the promise/event the production code exposes) and reach for this helper
// only when no such signal exists.
//
// Keep the ceiling BELOW vitest's test timeout (default 5 s) when using the
// default, so a hang fails HERE with the named message instead of as an
// anonymous "Test timed out in 5000ms".

/** Poll interval between predicate checks. */
const DEFAULT_INTERVAL_MS = 10;
/** Ceiling: under vitest's 5 s default so the named-timeout error wins. */
const DEFAULT_TIMEOUT_MS = 4_000;

export async function until(
  what: string,
  predicate: () => boolean | Promise<boolean>,
  opts: {
    timeoutMs?: number;
    intervalMs?: number;
    timeoutMessage?: (what: string) => string;
  } = {},
): Promise<void> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const intervalMs = opts.intervalMs ?? DEFAULT_INTERVAL_MS;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() >= deadline) {
      throw new Error(
        opts.timeoutMessage?.(what) ??
          `until(): timed out after ${timeoutMs}ms waiting for ${what}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}
