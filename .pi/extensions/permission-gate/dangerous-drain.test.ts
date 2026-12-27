import { afterEach, describe, expect, it, vi } from "vitest";

const { recordDangerousCallMock } = vi.hoisted(() => ({
  recordDangerousCallMock: vi.fn(),
}));

// Keep the real shared module (including its pending-write tracker), but
// replace the state writer with a controllable promise at the exact seam
// used by markDangerousCall.
vi.mock("../_shared/dangerous-calls.mjs", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../_shared/dangerous-calls.mjs")>();
  return { ...actual, recordDangerousCall: recordDangerousCallMock };
});

import { drainDangerousCallWrites } from "./index.ts";
import { markDangerousCall } from "./session.ts";

describe("dangerous-call write drain", () => {
  afterEach(async () => {
    await drainDangerousCallWrites();
    recordDangerousCallMock.mockReset();
  });

  it("waits for a delayed fire-and-forget write through the facade", async () => {
    recordDangerousCallMock.mockReset();
    let finishWrite: ((result: { ok: boolean }) => void) | undefined;
    let writeFinished = false;
    recordDangerousCallMock.mockReturnValue(
      new Promise<{ ok: boolean }>((resolve) => {
        finishWrite = resolve;
      }).then((result) => {
        writeFinished = true;
        return result;
      }),
    );

    try {
      markDangerousCall("drain-session", "rm -rf /", "approved");
      expect(recordDangerousCallMock).toHaveBeenCalledWith({
        sessionId: "drain-session",
        command: "rm -rf /",
        decision: "approved",
      });

      let drained = false;
      const draining = drainDangerousCallWrites().then(() => {
        drained = true;
      });
      // One microtask is enough to distinguish an already-resolved drain
      // from one still waiting for the deferred write; no wall-clock sleep.
      await Promise.resolve();
      expect(writeFinished).toBe(false);
      expect(drained).toBe(false);

      finishWrite?.({ ok: true });
      await draining;
      expect(writeFinished).toBe(true);
      expect(drained).toBe(true);
    } finally {
      // Also release the deferred write if an assertion above fails.
      finishWrite?.({ ok: true });
      await drainDangerousCallWrites();
    }
  });
});
