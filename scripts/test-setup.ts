import { afterAll, afterEach, beforeEach } from "vitest";
import { createTestCleanup } from "./_lib/test-cleanup.ts";

// This file is evaluated before each test module. Keep the worker snapshot in
// the cleanup instance, then take per-test snapshots in beforeEach. Test-file
// afterEach/afterAll hooks run before these file-level cleanup hooks with
// Vitest's stack hook order, so their HOME cleanup cannot undo the restoration.
const cleanup = createTestCleanup();

beforeEach((context) => {
  cleanup.beforeEach(context);
});

afterEach((context) => {
  cleanup.afterEach(context);
});

afterAll(() => {
  cleanup.afterAll();
});

// Deliberately do not call vi.restoreAllMocks(): individual suites own their
// mock lifetimes, and restoring all mocks here would break those suites.
