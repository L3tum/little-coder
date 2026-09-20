import { describe, expect, it, beforeEach, afterAll, vi } from "vitest";

vi.mock("../_shared/concurrency.mjs", () => ({
  acquireSlot: vi.fn(),
  releaseSlot: vi.fn(),
  setProcessSlotId: vi.fn(),
  getProcessSlotId: vi.fn(() => null),
  DEFAULT_MAX_WAIT_MS: 10 * 60 * 1000,
}));

import extension from "./index.ts";
import {
  acquireSlot,
  releaseSlot,
  setProcessSlotId,
  getProcessSlotId,
} from "../_shared/concurrency.mjs";
import { createMockPi } from "../_shared/test-mock.ts";

const acquireMock = vi.mocked(acquireSlot);
const releaseMock = vi.mocked(releaseSlot);
const setProcessSlotIdMock = vi.mocked(setProcessSlotId);
const getProcessSlotIdMock = vi.mocked(getProcessSlotId);

type BeforeAgentStartHandler = (
  event: unknown,
  ctx: Record<string, unknown>,
) => Promise<unknown>;

function setup() {
  const { pi, handlers } = createMockPi();
  extension(pi as never);
  return {
    before: handlers.before_agent_start[0] as BeforeAgentStartHandler,
    settled: handlers.agent_settled[0] as (e: unknown) => Promise<unknown>,
  };
}

function makeCtx(overrides: Record<string, unknown> = {}) {
  return {
    hasUI: true,
    ui: { notify: vi.fn(), setWorkingMessage: vi.fn() },
    signal: undefined,
    cwd: "/tmp",
    ...overrides,
  };
}

const prevSubagent = process.env.LITTLE_CODER_SUBAGENT;
const prevDepth = process.env.PI_SUBAGENT_DEPTH;

beforeEach(() => {
  // subagent markers must be UNSET unless a test sets them
  delete process.env.LITTLE_CODER_SUBAGENT;
  delete process.env.PI_SUBAGENT_DEPTH;
  acquireMock.mockReset();
  acquireMock.mockResolvedValue({ ok: true, slotId: "session-slot" });
  releaseMock.mockReset();
  releaseMock.mockResolvedValue(undefined);
  setProcessSlotIdMock.mockReset();
  setProcessSlotIdMock.mockResolvedValue(undefined);
  getProcessSlotIdMock.mockReset();
  getProcessSlotIdMock.mockReturnValue(null);
  // Slot state lives inside the extension closure, and each test constructs
  // a FRESH pi mock + fresh extension instance via setup(), so no module-
  // level reset is needed — state is isolated per test.
});

// restore env in a final hook (module scope, runs after all tests)
afterAll(() => {
  if (prevSubagent === undefined) delete process.env.LITTLE_CODER_SUBAGENT;
  else process.env.LITTLE_CODER_SUBAGENT = prevSubagent;
  if (prevDepth === undefined) delete process.env.PI_SUBAGENT_DEPTH;
  else process.env.PI_SUBAGENT_DEPTH = prevDepth;
});

describe("concurrency extension: session slot gate", () => {
  it("acquires a slot in before_agent_start and releases it on agent_settled", async () => {
    const { before, settled } = setup();
    const ctx = makeCtx();
    await before({}, ctx);
    expect(acquireMock).toHaveBeenCalledTimes(1);
    // passes through the ctx signal (typically undefined pre-stream)
    expect(acquireMock.mock.calls[0][0]).toEqual(
      expect.objectContaining({ signal: undefined }),
    );
    await settled({});
    expect(releaseMock).toHaveBeenCalledTimes(1);
    expect(releaseMock).toHaveBeenCalledWith("session-slot");
  });

  it("does NOT acquire in a subagent process (LITTLE_CODER_SUBAGENT)", async () => {
    process.env.LITTLE_CODER_SUBAGENT = "1";
    const { before } = setup();
    await before({}, makeCtx());
    expect(acquireMock).not.toHaveBeenCalled();
  });

  it("does NOT acquire in a subagent process (PI_SUBAGENT_DEPTH)", async () => {
    process.env.PI_SUBAGENT_DEPTH = "1";
    const { before } = setup();
    await before({}, makeCtx());
    expect(acquireMock).not.toHaveBeenCalled();
  });

  it("a degraded acquire holds nothing: release is a no-op, never throws", async () => {
    acquireMock.mockResolvedValue({
      ok: true,
      slotId: null,
      degraded: true,
      reason: "queue-timeout",
    });
    const { before, settled } = setup();
    await expect(before({}, makeCtx())).resolves.toBeUndefined();
    await expect(settled({})).resolves.toBeUndefined();
    expect(releaseMock).not.toHaveBeenCalled();
  });

  it("a degraded acquire notifies: the run is UNCOUNTED against the cap", async () => {
    acquireMock.mockResolvedValue({
      ok: true,
      slotId: null,
      degraded: true,
      reason: "queue-timeout",
    });
    const { before } = setup();
    const ctx = makeCtx();
    await before({}, ctx);
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("UNCOUNTED"),
      "warning",
    );
    // a degraded session lends nothing: the process slot id stays unset
    expect(setProcessSlotIdMock).not.toHaveBeenCalledWith("session-slot");
  });

  it("a state-error degraded acquire says state/lock failed (not queue timeout)", async () => {
    acquireMock.mockResolvedValue({
      ok: true,
      slotId: null,
      degraded: true,
      reason: "state-error",
    });
    const { before } = setup();
    const ctx = makeCtx();
    await before({}, ctx);
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("state/lock failed"),
      "warning",
    );
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("UNCOUNTED"),
      "warning",
    );
    expect(ctx.ui.notify).not.toHaveBeenCalledWith(
      expect.stringContaining("queue wait ended"),
      expect.anything(),
    );
  });

  it("a queue-timeout degraded acquire keeps the queue-timed-out wording", async () => {
    acquireMock.mockResolvedValue({
      ok: true,
      slotId: null,
      degraded: true,
      reason: "queue-timeout",
    });
    const { before } = setup();
    const ctx = makeCtx();
    await before({}, ctx);
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("queue wait ended without a slot"),
      "warning",
    );
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("UNCOUNTED"),
      "warning",
    );
  });

  it("a degraded acquire does not crash a no-UI context", async () => {
    acquireMock.mockResolvedValue({
      ok: true,
      slotId: null,
      degraded: true,
      reason: "state-error",
    });
    const { before } = setup();
    await expect(
      before({}, makeCtx({ hasUI: false, ui: {} })),
    ).resolves.toBeUndefined();
  });

  it("an aborted acquire holds nothing", async () => {
    acquireMock.mockResolvedValue({ ok: true, slotId: null, aborted: true });
    const { before, settled } = setup();
    await before({}, makeCtx());
    await settled({});
    expect(releaseMock).not.toHaveBeenCalled();
  });

  it("fires the session-queued notice while waiting (hasUI)", async () => {
    acquireMock.mockImplementation(async (opts) => {
      opts?.onWait?.(8, 8);
      return { ok: true, slotId: "session-slot" };
    });
    const { before } = setup();
    const ctx = makeCtx();
    await before({}, ctx);
    const line = `Max concurrency (8) reached — queued, waiting for a free slot (8/8 running)…`;
    expect(ctx.ui.notify).toHaveBeenCalledWith(line, "info");
    expect(ctx.ui.setWorkingMessage).toHaveBeenCalledWith(line);
  });

  it("a no-UI context does not crash while waiting", async () => {
    acquireMock.mockImplementation(async (opts) => {
      opts?.onWait?.(8, 8);
      return { ok: true, slotId: "session-slot" };
    });
    const { before } = setup();
    const ctx = makeCtx({ hasUI: false, ui: {} });
    await expect(before({}, ctx)).resolves.toBeUndefined();
  });

  it("a broken onWait notice never kills the acquire", async () => {
    acquireMock.mockImplementation(async (opts) => {
      expect(() => opts?.onWait?.(8, 8)).not.toThrow();
      return { ok: true, slotId: "session-slot" };
    });
    const { before } = setup();
    const ctx = makeCtx();
    await before({}, ctx);
    expect(acquireMock).toHaveBeenCalledTimes(1);
  });

  it("releasing after settled is idempotent (second settled is a no-op)", async () => {
    const { before, settled } = setup();
    await before({}, makeCtx());
    await settled({});
    await settled({});
    expect(releaseMock).toHaveBeenCalledTimes(1);
  });

  it("registers the held slot as the lendable process slot id (borrowing)", async () => {
    const { before, settled } = setup();
    // mirror the real registry so the clear-on-release guard can see it
    let currentProcessSlotId: string | null = null;
    setProcessSlotIdMock.mockImplementation((id) => {
      currentProcessSlotId = id;
    });
    getProcessSlotIdMock.mockImplementation(() => currentProcessSlotId);
    await before({}, makeCtx());
    expect(setProcessSlotIdMock).toHaveBeenCalledWith("session-slot");
    await settled({});
    // clearing to null happens on release, so a winding-down runAgent can
    // no longer borrow a slot that is already being freed
    expect(setProcessSlotIdMock).toHaveBeenLastCalledWith(null);
  });

  it("a subagent process registers no lendable slot id", async () => {
    process.env.LITTLE_CODER_SUBAGENT = "1";
    const { before } = setup();
    await before({}, makeCtx());
    expect(setProcessSlotIdMock).not.toHaveBeenCalled();
  });

  it("self-heals a slot whose agent_settled never fired (held > 10 min)", async () => {
    vi.useFakeTimers();
    try {
      const { before } = setup();
      acquireMock
        .mockResolvedValueOnce({ ok: true, slotId: "slot-stale" })
        .mockResolvedValueOnce({ ok: true, slotId: "slot-new" });
      await before({}, makeCtx());
      vi.advanceTimersByTime(11 * 60 * 1000);
      await before({}, makeCtx());
      expect(releaseMock).toHaveBeenCalledWith("slot-stale");
      expect(acquireMock).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("concurrency extension: overlapping runs (sendUserMessage race)", () => {
  // Two fire-and-forget sendUserMessages issued microseconds apart can BOTH
  // pass prompt()'s isStreaming check before the first run starts: two
  // before_agent_start events interleave, both acquire, the loser's
  // agent.prompt() throws immediately and settles first, the winner
  // settles later. The loser always acquires LAST and settles FIRST.
  it("releases BOTH slots — no stale slot leaks (the reported bug)", async () => {
    const { before, settled } = setup();
    acquireMock
      .mockResolvedValueOnce({ ok: true, slotId: "slot-winner" })
      .mockResolvedValueOnce({ ok: true, slotId: "slot-loser" });
    await before({}, makeCtx());
    await before({}, makeCtx());
    // Phantom settles first (its agent.prompt threw); winner still running.
    await settled({});
    expect(releaseMock).toHaveBeenCalledTimes(1);
    expect(releaseMock).toHaveBeenCalledWith("slot-loser");
    // Winner settles later: its own slot is released too.
    await settled({});
    expect(releaseMock).toHaveBeenCalledTimes(2);
    expect(releaseMock).toHaveBeenCalledWith("slot-winner");
    // Stack is empty: further settles are no-ops.
    await settled({});
    expect(releaseMock).toHaveBeenCalledTimes(2);
  });

  it("keeps the winner lending its slot while the phantom settles first", async () => {
    const { before, settled } = setup();
    let currentProcessSlotId: string | null = null;
    setProcessSlotIdMock.mockImplementation((id) => {
      currentProcessSlotId = id;
    });
    getProcessSlotIdMock.mockImplementation(() => currentProcessSlotId);
    acquireMock
      .mockResolvedValueOnce({ ok: true, slotId: "slot-winner" })
      .mockResolvedValueOnce({ ok: true, slotId: "slot-loser" });
    await before({}, makeCtx());
    await before({}, makeCtx());
    expect(currentProcessSlotId).toBe("slot-loser"); // last acquire wins
    await settled({}); // phantom settles first
    expect(releaseMock).toHaveBeenCalledWith("slot-loser");
    // The still-running winner must keep lending ITS slot to subagents
    // (a null here would make every parent+subagent pair draw two pool
    // slots and drain the cap).
    expect(currentProcessSlotId).toBe("slot-winner");
    await settled({});
    expect(currentProcessSlotId).toBeNull();
  });

  it("degraded acquires in the overlap pair hold nothing and never pop a sibling's slot", async () => {
    const { before, settled } = setup();
    acquireMock
      .mockResolvedValueOnce({ ok: true, slotId: "slot-winner" })
      .mockResolvedValueOnce({
        ok: true,
        slotId: null,
        degraded: true,
        reason: "queue-timeout",
      });
    await before({}, makeCtx());
    await before({}, makeCtx());
    // The degraded run's settle must not release the winner's slot.
    await settled({});
    expect(releaseMock).not.toHaveBeenCalled();
    await settled({});
    expect(releaseMock).toHaveBeenCalledTimes(1);
    expect(releaseMock).toHaveBeenCalledWith("slot-winner");
  });
});
