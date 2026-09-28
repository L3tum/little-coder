import { describe, expect, it, beforeEach, afterAll, vi } from "vitest";

vi.mock("../_shared/concurrency.mjs", () => ({
  acquireSlot: vi.fn(),
  releaseSlot: vi.fn(),
  setProcessSlotId: vi.fn(),
  getProcessSlotId: vi.fn(() => null),
  isSlotBorrowed: vi.fn(() => false),
  readUserWaitTools: vi.fn(() => ["ask_user", "plannotator_submit_plan"]),
  DEFAULT_MAX_WAIT_MS: 10 * 60 * 1000,
}));

import extension from "./index.ts";
import {
  acquireSlot,
  releaseSlot,
  setProcessSlotId,
  getProcessSlotId,
  isSlotBorrowed,
  readUserWaitTools,
} from "../_shared/concurrency.mjs";
import { createMockPi } from "../_shared/test-mock.ts";

const acquireMock = vi.mocked(acquireSlot);
const releaseMock = vi.mocked(releaseSlot);
const setProcessSlotIdMock = vi.mocked(setProcessSlotId);
const getProcessSlotIdMock = vi.mocked(getProcessSlotId);
const isSlotBorrowedMock = vi.mocked(isSlotBorrowed);
const readUserWaitToolsMock = vi.mocked(readUserWaitTools);

type BeforeAgentStartHandler = (
  event: unknown,
  ctx: Record<string, unknown>,
) => Promise<unknown>;

type ToolEventHandler = (
  event: { toolCallId: string; toolName?: string },
  ctx: Record<string, unknown>,
) => Promise<unknown>;

function setup() {
  const { pi, handlers } = createMockPi();
  extension(pi as never);
  return {
    before: handlers.before_agent_start[0] as BeforeAgentStartHandler,
    settled: handlers.agent_settled[0] as (e: unknown) => Promise<unknown>,
    toolStart: handlers.tool_execution_start[0] as ToolEventHandler,
    toolEnd: handlers.tool_execution_end[0] as ToolEventHandler,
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
  isSlotBorrowedMock.mockReset();
  isSlotBorrowedMock.mockReturnValue(false);
  readUserWaitToolsMock.mockReset();
  readUserWaitToolsMock.mockReturnValue([
    "ask_user",
    "plannotator_submit_plan",
  ]);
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
    // the first notice is prominent (a dim info line is easy to miss)
    expect(ctx.ui.notify).toHaveBeenCalledWith(line, "warning");
    expect(ctx.ui.setWorkingMessage).toHaveBeenCalledWith(line);
    // the "queued" working message is cleared once the slot is acquired —
    // no stale "queued" line for the rest of the run
    expect(ctx.ui.setWorkingMessage).toHaveBeenLastCalledWith(undefined);
  });

  it("re-notices while the pool stays full stay dim (no warning spam)", async () => {
    acquireMock.mockImplementation(async (opts) => {
      opts?.onWait?.(8, 8);
      opts?.onWait?.(8, 8);
      return { ok: true, slotId: "session-slot" };
    });
    const { before } = setup();
    const ctx = makeCtx();
    await before({}, ctx);
    const line = `Max concurrency (8) reached — queued, waiting for a free slot (8/8 running)…`;
    // warning lines pile up in the TUI (no in-place merge), so only the
    // FIRST notice of a wait is a Warning line; re-notices are dim status
    // lines that the TUI merges in place
    expect(ctx.ui.notify).toHaveBeenCalledTimes(2);
    expect(ctx.ui.notify).toHaveBeenNthCalledWith(1, line, "warning");
    expect(ctx.ui.notify).toHaveBeenNthCalledWith(2, line, "info");
  });

  it("clears the queued working message when the acquire degrades too", async () => {
    acquireMock.mockImplementation(async (opts) => {
      opts?.onWait?.(8, 8);
      return {
        ok: true,
        slotId: null,
        degraded: true,
        reason: "queue-timeout",
      };
    });
    const { before } = setup();
    const ctx = makeCtx();
    await before({}, ctx);
    expect(ctx.ui.setWorkingMessage).toHaveBeenLastCalledWith(undefined);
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

describe("concurrency extension: user-wait slot release / re-acquire", () => {
  // While a run blocks on a user-wait tool call (human feedback pending —
  // ask_user, plannotator_submit_plan, …) it holds NO slot: the start
  // handler releases it and the end handler re-acquires it (bounded queue
  // wait, same semantics as the initial acquire).

  it("releases the slot when a user-wait tool starts", async () => {
    const { before, toolStart } = setup();
    // mirror the real process-slot registry so the repoint guard can see it
    let currentProcessSlotId: string | null = null;
    setProcessSlotIdMock.mockImplementation((id) => {
      currentProcessSlotId = id;
    });
    getProcessSlotIdMock.mockImplementation(() => currentProcessSlotId);
    await before({}, makeCtx());
    expect(currentProcessSlotId).toBe("session-slot");
    const ctx = makeCtx();
    await toolStart({ toolCallId: "call-1", toolName: "ask_user" }, ctx);
    expect(releaseMock).toHaveBeenCalledTimes(1);
    expect(releaseMock).toHaveBeenCalledWith("session-slot");
    // the released slot is no longer lendable to subagents
    expect(currentProcessSlotId).toBeNull();
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("slot released"),
      "info",
    );
  });

  it("re-acquires the slot (with the ctx signal) when the tool ends", async () => {
    const { before, toolStart, toolEnd, settled } = setup();
    await before({}, makeCtx());
    const ctx = makeCtx({ signal: "run-signal" });
    await toolStart({ toolCallId: "call-1", toolName: "ask_user" }, ctx);
    expect(acquireMock).toHaveBeenCalledTimes(1); // only the initial acquire
    const endCtx = makeCtx({ signal: "run-signal" });
    await toolEnd({ toolCallId: "call-1", toolName: "ask_user" }, endCtx);
    expect(acquireMock).toHaveBeenCalledTimes(2);
    expect(acquireMock.mock.calls[1][0]).toEqual(
      expect.objectContaining({ signal: "run-signal" }),
    );
    // the re-acquired slot is held again: settle releases exactly it
    expect(setProcessSlotIdMock).toHaveBeenLastCalledWith("session-slot");
    await settled({});
    expect(releaseMock).toHaveBeenCalledTimes(2);
    expect(releaseMock).toHaveBeenLastCalledWith("session-slot");
  });

  it("does not touch the slot for non-user-wait tools", async () => {
    const { before, toolStart, toolEnd, settled } = setup();
    await before({}, makeCtx());
    await toolStart({ toolCallId: "call-1", toolName: "bash" }, makeCtx());
    expect(releaseMock).not.toHaveBeenCalled();
    await toolEnd({ toolCallId: "call-1", toolName: "bash" }, makeCtx());
    expect(acquireMock).toHaveBeenCalledTimes(1); // initial acquire only
    await settled({});
    expect(releaseMock).toHaveBeenCalledTimes(1);
    expect(releaseMock).toHaveBeenCalledWith("session-slot");
  });

  it("does not release in a subagent process (no session slot exists)", async () => {
    process.env.LITTLE_CODER_SUBAGENT = "1";
    const { before, toolStart, toolEnd } = setup();
    await before({}, makeCtx()); // subagent: no acquire
    await toolStart({ toolCallId: "call-1", toolName: "ask_user" }, makeCtx());
    expect(releaseMock).not.toHaveBeenCalled();
    await toolEnd({ toolCallId: "call-1", toolName: "ask_user" }, makeCtx());
    expect(acquireMock).not.toHaveBeenCalled();
  });

  it("does NOT release a slot that is on loan to a subagent (keeps the child's accounting)", async () => {
    isSlotBorrowedMock.mockReturnValue(true);
    const { before, toolStart, toolEnd, settled } = setup();
    await before({}, makeCtx());
    await toolStart({ toolCallId: "call-1", toolName: "ask_user" }, makeCtx());
    expect(releaseMock).not.toHaveBeenCalled();
    expect(acquireMock).toHaveBeenCalledTimes(1);
    await toolEnd({ toolCallId: "call-1", toolName: "ask_user" }, makeCtx());
    // the start was skipped → the end is untracked → no re-acquire
    expect(acquireMock).toHaveBeenCalledTimes(1);
    await settled({});
    expect(releaseMock).toHaveBeenCalledTimes(1);
    expect(releaseMock).toHaveBeenCalledWith("session-slot");
  });

  it("honors an explicit empty user-wait list (feature disabled)", async () => {
    readUserWaitToolsMock.mockReturnValue([]);
    const { before, toolStart, settled } = setup();
    await before({}, makeCtx());
    await toolStart({ toolCallId: "call-1", toolName: "ask_user" }, makeCtx());
    expect(releaseMock).not.toHaveBeenCalled();
    await settled({});
    expect(releaseMock).toHaveBeenCalledTimes(1);
  });

  it("honors a custom user-wait tool list", async () => {
    readUserWaitToolsMock.mockReturnValue(["my_review_tool"]);
    const { before, toolStart, settled } = setup();
    await before({}, makeCtx());
    await toolStart({ toolCallId: "call-1", toolName: "ask_user" }, makeCtx());
    expect(releaseMock).not.toHaveBeenCalled(); // default list not active
    await toolStart(
      { toolCallId: "call-2", toolName: "my_review_tool" },
      makeCtx(),
    );
    expect(releaseMock).toHaveBeenCalledTimes(1);
    expect(releaseMock).toHaveBeenCalledWith("session-slot");
    await settled({});
    expect(releaseMock).toHaveBeenCalledTimes(1); // marker is null — settled frees nothing
  });

  it("a degraded run (never held a slot) is untouched by user-wait tools", async () => {
    acquireMock.mockResolvedValue({
      ok: true,
      slotId: null,
      degraded: true,
      reason: "queue-timeout",
    });
    const { before, toolStart, toolEnd, settled } = setup();
    await before({}, makeCtx());
    await toolStart({ toolCallId: "call-1", toolName: "ask_user" }, makeCtx());
    expect(releaseMock).not.toHaveBeenCalled();
    expect(isSlotBorrowedMock).not.toHaveBeenCalled();
    await toolEnd({ toolCallId: "call-1", toolName: "ask_user" }, makeCtx());
    // no re-acquire: the degraded run stays uncounted
    expect(acquireMock).toHaveBeenCalledTimes(1);
    await settled({});
    expect(releaseMock).not.toHaveBeenCalled();
  });

  it("a settle while waiting (abort) → no re-acquire, nothing leaks", async () => {
    const { before, toolStart, toolEnd, settled } = setup();
    await before({}, makeCtx());
    await toolStart({ toolCallId: "call-1", toolName: "ask_user" }, makeCtx());
    expect(releaseMock).toHaveBeenCalledTimes(1);
    await settled({}); // the run was aborted while the tool was in flight
    expect(releaseMock).toHaveBeenCalledTimes(1); // null marker — nothing to free
    await toolEnd({ toolCallId: "call-1", toolName: "ask_user" }, makeCtx());
    // a late end must NOT re-acquire: no settle is left to release it
    expect(acquireMock).toHaveBeenCalledTimes(1);
  });

  it("a settle WHILE the re-acquire is queued drops the freshly-won slot", async () => {
    const { before, toolStart, toolEnd, settled } = setup();
    await before({}, makeCtx());
    await toolStart({ toolCallId: "call-1", toolName: "ask_user" }, makeCtx());
    let resolveAcquire!: (r: unknown) => void;
    acquireMock.mockImplementationOnce(
      () =>
        new Promise((r) => {
          resolveAcquire = r;
        }),
    );
    const endPromise = toolEnd(
      { toolCallId: "call-1", toolName: "ask_user" },
      makeCtx(),
    );
    // an abort lands mid-wait: the run settles while still queued
    await settled({});
    // the re-acquire then wins a slot — with no settle left, it must be dropped
    resolveAcquire!({ ok: true, slotId: "late-slot" });
    await endPromise;
    expect(releaseMock).toHaveBeenCalledTimes(2);
    expect(releaseMock).toHaveBeenLastCalledWith("late-slot");
  });

  it("a degraded re-acquire → UNCOUNTED warning, the run continues uncounted", async () => {
    const { before, toolStart, toolEnd, settled } = setup();
    await before({}, makeCtx());
    await toolStart({ toolCallId: "call-1", toolName: "ask_user" }, makeCtx());
    acquireMock.mockImplementationOnce(() =>
      Promise.resolve({
        ok: true,
        slotId: null,
        degraded: true,
        reason: "queue-timeout",
      } as const),
    );
    const ctx = makeCtx();
    await toolEnd({ toolCallId: "call-1", toolName: "ask_user" }, ctx);
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("UNCOUNTED"),
      "warning",
    );
    // the marker holds nothing: settle releases nothing further
    await settled({});
    expect(releaseMock).toHaveBeenCalledTimes(1);
    expect(releaseMock).toHaveBeenCalledWith("session-slot");
  });

  it("fires the shared queue notice while the re-acquire waits", async () => {
    const { before, toolStart, toolEnd } = setup();
    await before({}, makeCtx());
    await toolStart({ toolCallId: "call-1", toolName: "ask_user" }, makeCtx());
    acquireMock.mockImplementationOnce(async (opts) => {
      opts?.onWait?.(8, 8);
      return { ok: true, slotId: "session-slot" };
    });
    const ctx = makeCtx();
    await toolEnd({ toolCallId: "call-1", toolName: "ask_user" }, ctx);
    const line = `Max concurrency (8) reached — queued, waiting for a free slot (8/8 running)…`;
    // a fresh wait is a fresh prominent notice (the warned flag is per-wait)
    expect(ctx.ui.notify).toHaveBeenCalledWith(line, "warning");
    expect(ctx.ui.setWorkingMessage).toHaveBeenCalledWith(line);
    // …and cleared again once the re-acquire wins the slot (mid-stream)
    expect(ctx.ui.setWorkingMessage).toHaveBeenLastCalledWith(undefined);
  });

  it("a no-UI context survives the release and the re-acquire", async () => {
    const { before, toolStart, toolEnd, settled } = setup();
    const noUi = { hasUI: false, ui: {}, signal: undefined, cwd: "/tmp" };
    await before({}, noUi);
    await toolStart({ toolCallId: "call-1", toolName: "ask_user" }, noUi);
    await toolEnd({ toolCallId: "call-1", toolName: "ask_user" }, noUi);
    await expect(settled({})).resolves.toBeUndefined();
    expect(releaseMock).toHaveBeenCalledTimes(2);
  });

  it("parallel user-wait calls: ONE release, re-acquire only at the LAST end", async () => {
    const { before, toolStart, toolEnd, settled } = setup();
    await before({}, makeCtx());
    await toolStart({ toolCallId: "call-1", toolName: "ask_user" }, makeCtx());
    expect(releaseMock).toHaveBeenCalledTimes(1);
    // a second user-wait tool in the same turn: the slot is already gone
    await toolStart(
      { toolCallId: "call-2", toolName: "plannotator_submit_plan" },
      makeCtx(),
    );
    expect(releaseMock).toHaveBeenCalledTimes(1); // never double-released
    expect(acquireMock).toHaveBeenCalledTimes(1);
    // the first tool returns: the other is still pending → no re-acquire
    await toolEnd({ toolCallId: "call-1", toolName: "ask_user" }, makeCtx());
    expect(acquireMock).toHaveBeenCalledTimes(1);
    // the last one returns: re-acquire
    await toolEnd(
      { toolCallId: "call-2", toolName: "plannotator_submit_plan" },
      makeCtx(),
    );
    expect(acquireMock).toHaveBeenCalledTimes(2);
    await settled({});
    expect(releaseMock).toHaveBeenCalledTimes(2);
  });

  it("an end for an untracked call (stray / unconfigured) never re-acquires", async () => {
    const { before, toolEnd, settled } = setup();
    await before({}, makeCtx());
    await toolEnd({ toolCallId: "call-x", toolName: "ask_user" }, makeCtx());
    expect(acquireMock).toHaveBeenCalledTimes(1); // initial only
    await settled({});
    expect(releaseMock).toHaveBeenCalledTimes(1);
    expect(releaseMock).toHaveBeenCalledWith("session-slot");
  });

  it("in an overlap pair, releases the TOP marker's slot; the loser's settle and a late end are both no-ops (no leak)", async () => {
    let currentProcessSlotId: string | null = null;
    setProcessSlotIdMock.mockImplementation((id) => {
      currentProcessSlotId = id;
    });
    getProcessSlotIdMock.mockImplementation(() => currentProcessSlotId);
    const { before, toolStart, toolEnd, settled } = setup();
    acquireMock
      .mockResolvedValueOnce({ ok: true, slotId: "slot-winner" })
      .mockResolvedValueOnce({ ok: true, slotId: "slot-loser" });
    await before({}, makeCtx());
    await before({}, makeCtx());
    expect(currentProcessSlotId).toBe("slot-loser");
    // The release hits the stack TOP (the loser's slot): while the overlap
    // window is open, an in-flight tool call may belong to the BOTTOM run
    // (the winner), but releasing the top is still leak-free — the loser's
    // marker goes null, so its imminent settle frees nothing.
    await toolStart({ toolCallId: "call-1", toolName: "ask_user" }, makeCtx());
    expect(releaseMock).toHaveBeenCalledTimes(1);
    expect(releaseMock).toHaveBeenCalledWith("slot-loser");
    // the still-running winner keeps lending ITS slot
    expect(currentProcessSlotId).toBe("slot-winner");
    // the loser settles first (its prompt threw): null marker → no-op
    await settled({});
    expect(releaseMock).toHaveBeenCalledTimes(1);
    // a tool end arriving AFTER that settle must NOT re-acquire: no settle
    // is left to release it (it would leak until process death)
    await toolEnd({ toolCallId: "call-1", toolName: "ask_user" }, makeCtx());
    expect(acquireMock).toHaveBeenCalledTimes(2); // no re-acquire
    // the winner settles last: its own slot is released exactly once
    await settled({});
    expect(releaseMock).toHaveBeenCalledTimes(2);
    expect(releaseMock).toHaveBeenLastCalledWith("slot-winner");
  });

  it("settling a run with tracked calls in flight clears the call map (no late re-acquire)", async () => {
    const { before, toolStart, toolEnd, settled } = setup();
    await before({}, makeCtx());
    await toolStart({ toolCallId: "call-1", toolName: "ask_user" }, makeCtx());
    await settled({}); // aborted mid-wait; the end never fired
    // a phantom late end must not re-acquire
    await toolEnd({ toolCallId: "call-1", toolName: "ask_user" }, makeCtx());
    expect(acquireMock).toHaveBeenCalledTimes(1);
  });
});
