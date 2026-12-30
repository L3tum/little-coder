import { describe, it, expect } from "vitest";
import { until } from "./test-helpers.ts";

describe("until() shared settle helper", () => {
  it("resolves as soon as the predicate flips true (no fixed sleep)", async () => {
    let flag = false;
    setTimeout(() => {
      flag = true;
    }, 20);
    const t0 = Date.now();
    await until("test flag", () => flag);
    // Settled after the flip (~20ms), not after a fixed ceiling.
    expect(flag).toBe(true);
    expect(Date.now() - t0).toBeLessThan(2_000);
  });

  it("awaits async predicates", async () => {
    const t0 = Date.now();
    await until("async predicate", async () => Date.now() >= t0 + 15);
  });

  it("returns immediately for an already-true predicate", async () => {
    const t0 = Date.now();
    await until("already settled", () => true);
    expect(Date.now() - t0).toBeLessThan(1_000);
  });

  it("rejects at the ceiling with a message naming what it waited for", async () => {
    const err = await until("the thing that never happens", () => false, {
      timeoutMs: 60,
      intervalMs: 10,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain(
      "timed out after 60ms waiting for the thing that never happens",
    );
  });

  it("supports the legacy timeout-message adapter", async () => {
    await expect(
      until("legacy wait", () => false, {
        timeoutMs: 0,
        timeoutMessage: (what) => `timed out waiting for ${what}`,
      }),
    ).rejects.toThrow("timed out waiting for legacy wait");
  });

  it("a predicate throwing propagates (no silent swallow)", async () => {
    await expect(
      until("a throwing predicate", () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
  });
});
