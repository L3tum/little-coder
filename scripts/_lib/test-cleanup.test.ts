import { describe, expect, it, vi } from "vitest";
import { createTestCleanup, restoreHome } from "./test-cleanup.ts";

describe("test cleanup helper", () => {
  it("restores a defined HOME snapshot and real timers after a test", () => {
    const workerHome = process.env.HOME;
    const cleanup = createTestCleanup();
    const context = {};

    // Simulate a test module changing HOME after the setup file was evaluated.
    process.env.HOME = "/module-home";
    cleanup.beforeEach(context);
    process.env.HOME = "/test-body-home";
    vi.useFakeTimers();

    cleanup.afterEach(context);

    expect(process.env.HOME).toBe("/module-home");
    expect(vi.isFakeTimers()).toBe(false);

    cleanup.afterAll();
    expect(process.env.HOME).toBe(workerHome);
  });

  it("distinguishes an unset snapshot from a missing context snapshot", () => {
    const workerHome = process.env.HOME;
    const cleanup = createTestCleanup();
    const context = {};

    delete process.env.HOME;
    cleanup.beforeEach(context);
    process.env.HOME = "/test-body-home";
    cleanup.afterEach(context);
    expect(process.env.HOME).toBeUndefined();

    // A missing beforeEach snapshot falls back to the worker value.
    process.env.HOME = "/leaked-home";
    cleanup.afterEach({});
    expect(process.env.HOME).toBe(workerHome);

    cleanup.afterAll();
  });

  it("restores the worker HOME and real timers after the file", () => {
    const workerHome = process.env.HOME;
    const cleanup = createTestCleanup();

    process.env.HOME = "/file-home";
    vi.useFakeTimers();
    cleanup.afterAll();

    expect(process.env.HOME).toBe(workerHome);
    expect(vi.isFakeTimers()).toBe(false);
  });

  it("preserves an empty HOME value", () => {
    restoreHome("");
    expect(process.env.HOME).toBe("");
  });
});
