import { vi } from "vitest";

/** A HOME value, including the distinction between unset and an empty string. */
export type HomeSnapshot = string | undefined;

/** Restore HOME without turning an intentionally unset value into "undefined". */
export function restoreHome(snapshot: HomeSnapshot): void {
  if (snapshot === undefined) delete process.env.HOME;
  else process.env.HOME = snapshot;
}

/**
 * Create the process-wide cleanup state for one Vitest setup-file instance.
 *
 * The setup file is evaluated before the test module, so `workerHome` is the
 * value to restore when the file/worker finishes. Test modules may intentionally
 * change HOME at module scope; the first beforeEach snapshot therefore preserves
 * that value as the baseline for every test in the file.
 *
 * Context-keyed snapshots avoid one test overwriting another test's snapshot if
 * a suite uses concurrent tests. HOME itself is process-global, so suites that
 * mutate it should still avoid concurrent tests.
 */
export function createTestCleanup() {
  const workerHome = process.env.HOME;
  const testHomes = new WeakMap<object, HomeSnapshot>();

  return {
    beforeEach(context: object): void {
      testHomes.set(context, process.env.HOME);
    },

    afterEach(context: object): void {
      // The fallback is only for a hook that ran without its matching
      // beforeEach (for example, a failed collection). An explicitly captured
      // undefined snapshot must still be restored as an unset HOME.
      const snapshot = testHomes.has(context)
        ? testHomes.get(context)
        : workerHome;
      testHomes.delete(context);
      vi.useRealTimers();
      restoreHome(snapshot);
    },

    afterAll(): void {
      vi.useRealTimers();
      restoreHome(workerHome);
    },
  };
}
