import {
  describe,
  expect,
  it,
  beforeEach,
  afterEach,
  afterAll,
  vi,
} from "vitest";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

vi.mock("../_shared/concurrency.mjs", () => ({
  acquireSlot: vi.fn(),
  releaseSlot: vi.fn(),
  setProcessSlotId: vi.fn(),
  getProcessSlotId: vi.fn(() => null),
  isSlotBorrowed: vi.fn(() => false),
  readUserWaitTools: vi.fn(() => ["ask_user", "plannotator_submit_plan"]),
  peekPoolFull: vi.fn(() => false),
  DEFAULT_MAX_WAIT_MS: 10 * 60 * 1000,
}));

// Pending-prompt outbox (crash recovery for queued prompts): mocked for
// the handler tests — the module itself is covered by its own suite.
vi.mock("../_shared/pending-prompt-outbox.mjs", () => ({
  recordPendingPrompt: vi.fn(),
  clearPendingPrompt: vi.fn(),
  // The async LOST SET (dead-OR-recycled owner, verdict included) is what
  // the recovery path consumes — the sync probe variants are the module's
  // own concern (covered by its own suite).
  lostPendingPromptsAsync: vi.fn(async () => []),
  PENDING_PROMPT_MAX_ENTRIES: 2000,
  PENDING_PROMPT_TTL_MS: 7 * 24 * 60 * 60 * 1000,
}));

// Locked-writer seam for the REAL slot-wait loop tests below: the whole
// suite keeps the mocked concurrency.mjs (handler tests), but the last
// describe drives the actual acquireSlot tick logic and counts how often
// it performs a locked read-modify-write of the state file.
vi.mock("../_shared/settings-write.mjs", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../_shared/settings-write.mjs")>();
  return {
    ...actual,
    updateSettingsFile: vi.fn(actual.updateSettingsFile),
  };
});

// os.freemem seam: the RAM-aware cap must not make the real-loop tests
// depend on the host machine's free memory (a low-RAM box would clamp the
// effective cap below the test's configured max). The real implementation
// is the default; the real-loop tests override it with a generous value.
vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  return { ...actual, freemem: vi.fn(actual.freemem) };
});

// readFileSync seam: counts the real settings.json reads of the
// freshness-cached readers in the last describe (the node:fs namespace is
// not spy-able in-place, so a module mock with the real implementation as
// the default is the seam — same pattern as runner.test.ts).
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, readFileSync: vi.fn(actual.readFileSync) };
});

import { updateSettingsFile } from "../_shared/settings-write.mjs";
import { freemem } from "node:os";
import { readFileSync as readFileSyncSpy } from "node:fs";
import {
  clearPendingPrompt,
  lostPendingPromptsAsync,
  recordPendingPrompt,
  type PendingPromptEntry,
} from "../_shared/pending-prompt-outbox.mjs";
// The REAL (file-backed, per-pid) human-wait marker: the gate watcher's
// seam. PI_CODING_AGENT_DIR is pointed at a scratch dir per test so the
// marker file is hermetic.
import { beginHumanWait, endHumanWait } from "../_shared/human-wait.mjs";

const rmwMock = vi.mocked(updateSettingsFile);
const freememMock = vi.mocked(freemem);
const readFileSyncMock = vi.mocked(readFileSyncSpy);
const recordPromptMock = vi.mocked(recordPendingPrompt);
const clearPromptMock = vi.mocked(clearPendingPrompt);
const lostPromptsMock = vi.mocked(lostPendingPromptsAsync);

import extension from "./index.ts";
import {
  acquireSlot,
  releaseSlot,
  setProcessSlotId,
  getProcessSlotId,
  isSlotBorrowed,
  peekPoolFull,
  readUserWaitTools,
  type AcquireSlotResult,
} from "../_shared/concurrency.mjs";
import { createMockPi } from "../_shared/test-mock.ts";
import { until } from "../../../scripts/_lib/test-helpers.ts";

const acquireMock = vi.mocked(acquireSlot);
const releaseMock = vi.mocked(releaseSlot);
const setProcessSlotIdMock = vi.mocked(setProcessSlotId);
const getProcessSlotIdMock = vi.mocked(getProcessSlotId);
const isSlotBorrowedMock = vi.mocked(isSlotBorrowed);
const readUserWaitToolsMock = vi.mocked(readUserWaitTools);
const peekPoolFullMock = vi.mocked(peekPoolFull);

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
    sessionStart: handlers.session_start[0] as BeforeAgentStartHandler,
    shutdown: handlers.session_shutdown[0] as () => Promise<unknown>,
  };
}

const SESSION_FILE = "/tmp/sess.jsonl";

function makeCtx(overrides: Record<string, unknown> = {}) {
  return {
    hasUI: true,
    mode: "tui",
    ui: {
      notify: vi.fn(),
      setWorkingMessage: vi.fn(),
      getEditorText: vi.fn(() => ""),
      setEditorText: vi.fn(),
    },
    signal: undefined,
    isIdle: vi.fn(() => true),
    cwd: "/tmp",
    sessionManager: {
      getSessionFile: vi.fn(() => SESSION_FILE),
      getEntries: vi.fn(() => []),
    },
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
  releaseMock.mockResolvedValue(undefined as any);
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
  peekPoolFullMock.mockReset();
  peekPoolFullMock.mockReturnValue(false);
  recordPromptMock.mockReset();
  recordPromptMock.mockResolvedValue({ ok: true, id: "outbox-1" });
  clearPromptMock.mockReset();
  clearPromptMock.mockResolvedValue(undefined);
  lostPromptsMock.mockReset();
  lostPromptsMock.mockResolvedValue([]);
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

  it("an aborted acquire pushes NO marker (no agent_settled follows a cancelled preflight)", async () => {
    acquireMock
      .mockResolvedValueOnce({ ok: true, slotId: null, aborted: true })
      .mockResolvedValueOnce({ ok: true, slotId: "late-slot" });
    const { before, settled } = setup();
    const ctx = makeCtx();
    // A preflight cancelled while waiting for a slot (TUI Esc /
    // session.abort() → the pending-prompt signal → acquireSlot resolves
    // `aborted`): the run never starts, so no agent_settled fires for it.
    await before({}, ctx);
    // The "queued" working message is cleared even on the abort path
    expect(ctx.ui.setWorkingMessage).toHaveBeenLastCalledWith(undefined);
    // A later run acquires for real: its settle must release ITS slot — a
    // phantom marker from the cancelled preflight would swallow that
    // settle's pop (slot leak until process death / the 10-min self-heal).
    await before({}, makeCtx());
    await settled({});
    expect(releaseMock).toHaveBeenCalledTimes(1);
    expect(releaseMock).toHaveBeenCalledWith("late-slot");
    // Defensively: a stray settle (there is none for the cancelled
    // preflight) is a no-op, not a release of the next run's slot.
    await settled({});
    expect(releaseMock).toHaveBeenCalledTimes(1);
  });

  it("releases a slot won after the preflight was cancelled (micro-race hardening)", async () => {
    // The abort lands in the gap between the slot win and the bundle's
    // handoff check: ctx.signal (the pending-prompt controller's signal)
    // is already aborted when acquireSlot resolves with a real slot. The
    // handoff observes the same monotonic signal and will skip the run, so
    // no agent_settled will ever fire — the extension must release the
    // just-won slot itself and push no marker (a marker would leak this
    // REAL slot until process death / the 10-minute self-heal).
    const controller = new AbortController();
    acquireMock.mockImplementation(async () => {
      controller.abort();
      return { ok: true, slotId: "won-then-cancelled" };
    });
    const { before, settled } = setup();
    await before({}, makeCtx({ signal: controller.signal }));
    expect(releaseMock).toHaveBeenCalledTimes(1);
    expect(releaseMock).toHaveBeenCalledWith("won-then-cancelled");
    // A later run's settle must release ITS own slot, and a stray settle
    // (none fires for the cancelled preflight) must be a no-op.
    acquireMock.mockResolvedValueOnce({ ok: true, slotId: "late-slot" });
    await before({}, makeCtx());
    await settled({});
    expect(releaseMock).toHaveBeenCalledTimes(2);
    expect(releaseMock).toHaveBeenLastCalledWith("late-slot");
    await settled({});
    expect(releaseMock).toHaveBeenCalledTimes(2);
  });

  it("fires the session-queued notice while waiting (hasUI)", async () => {
    acquireMock.mockImplementation(async (opts) => {
      opts?.onWait?.(8, 8);
      return { ok: true, slotId: "session-slot" };
    });
    const { before } = setup();
    const ctx = makeCtx();
    await before({}, ctx);
    const line = `Max concurrency (8) reached — queued, waiting for a free slot (8/8 running)`;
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
    const line = `Max concurrency (8) reached — queued, waiting for a free slot (8/8 running)`;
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
      await vi.advanceTimersByTimeAsync(11 * 60 * 1000);
      await before({}, makeCtx());
      expect(releaseMock).toHaveBeenCalledWith("slot-stale");
      expect(acquireMock).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not reap a slot held > 10 min while its run is still active", async () => {
    vi.useFakeTimers();
    try {
      const { before } = setup();
      let idle = true;
      const isIdle = vi.fn(() => idle);
      const ctx = makeCtx({ isIdle });
      acquireMock.mockResolvedValueOnce({ ok: true, slotId: "slot-live" });
      // before_agent_start is preflight; the agent loop starts afterwards.
      await before({}, ctx);
      idle = false;
      await vi.advanceTimersByTimeAsync(11 * 60 * 1000);
      // A later sweep must not release the still-running run's slot either.
      await before({}, ctx);
      expect(releaseMock).not.toHaveBeenCalled();
      expect(ctx.ui.notify).not.toHaveBeenCalledWith(
        expect.stringContaining("freed a slot whose run never settled"),
        "info",
      );

      // Once Pi is idle, the missed-settle backstop still recovers it.
      idle = true;
      await before({}, makeCtx());
      expect(releaseMock).toHaveBeenCalledWith("slot-live");
    } finally {
      vi.useRealTimers();
    }
  });

  it("self-heal shift clears the stale marker's outbox entry (the stale run already started)", async () => {
    vi.useFakeTimers();
    try {
      const { before } = setup();
      recordPromptMock
        .mockResolvedValueOnce({ ok: true, id: "outbox-stale" })
        .mockResolvedValueOnce({ ok: true, id: "outbox-new" });
      acquireMock
        .mockResolvedValueOnce({ ok: true, slotId: "slot-stale" })
        .mockResolvedValueOnce({ ok: true, slotId: "slot-new" });
      await before({ prompt: "stale run" }, makeCtx());
      await vi.advanceTimersByTimeAsync(11 * 60 * 1000);
      await before({ prompt: "new run" }, makeCtx());
      // the self-heal shift released the stale slot AND cleared its
      // durable record (no settle will ever fire for that run)
      expect(releaseMock).toHaveBeenCalledWith("slot-stale");
      expect(clearPromptMock).toHaveBeenCalledTimes(1);
      expect(clearPromptMock).toHaveBeenCalledWith("outbox-stale", {
        persisted: true,
      });
      // the NEW run's entry is untouched: only its own settle clears it
      expect(clearPromptMock).not.toHaveBeenCalledWith("outbox-new");
      expect(acquireMock).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("self-heal scans PAST a null marker: a degraded run at the stack bottom must not make every stale slot above it permanent", async () => {
    vi.useFakeTimers();
    try {
      const { before } = setup();
      acquireMock
        .mockResolvedValueOnce({ ok: true, slotId: "slot-stale" })
        .mockResolvedValueOnce({
          ok: true,
          slotId: null,
          degraded: true,
          reason: "queue-timeout",
        })
        .mockResolvedValueOnce({ ok: true, slotId: "slot-new" });
      await before({}, makeCtx()); // stack: [slot-stale]
      await before({}, makeCtx()); // stack: [slot-stale, null]  (degraded)
      await vi.advanceTimersByTimeAsync(11 * 60 * 1000);
      await before({}, makeCtx());
      // the old bottom-anchored while-loop STOPPED at the null and leaked
      // slot-stale for the life of the process — the in-place scan frees it
      expect(releaseMock).toHaveBeenCalledWith("slot-stale");
      expect(acquireMock).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a FAILED release is retried, parked, and drained by a later sweep (no live-pid orphan)", async () => {
    vi.useFakeTimers();
    try {
      const { before, settled } = setup();
      acquireMock.mockResolvedValue({ ok: true, slotId: "slot-x" });
      await before({}, makeCtx());
      // every release attempt fails (locked RMW failure reported as false)
      releaseMock.mockResolvedValue(false);
      const settling = settled({});
      await vi.advanceTimersByTimeAsync(5000); // drain the retry backoffs
      await settling;
      // initial attempt + 3 retries + the settle's own trailing sweep,
      // all failed → parked for a later sweep
      expect(releaseMock).toHaveBeenCalledTimes(5);
      // the next sweep (any settle) retries the parked release — now OK
      releaseMock.mockResolvedValue(true);
      await settled({});
      expect(releaseMock).toHaveBeenLastCalledWith("slot-x");
      // and parked no longer: a third sweep must NOT release it again
      const calls = releaseMock.mock.calls.length;
      await settled({});
      expect(releaseMock).toHaveBeenCalledTimes(calls);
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
    let resolveAcquire!: (r: AcquireSlotResult) => void;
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
    const line = `Max concurrency (8) reached — queued, waiting for a free slot (8/8 running)`;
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

describe("concurrency extension: gate-prompt (dangerous_tool) slot release / re-acquire", () => {
  // The dangerous_tool's user wait lands MID-CALL (the tool prompts, then
  // executes), so the slot handling is marker-driven: a tick watches the
  // per-process human-wait marker (written by the permission-gate prompt
  // under the in-flight toolCallId) and releases the slot only while the
  // prompt is up, re-acquiring when it resolves.
  //
  // GATE_WAIT_TICK_MS (extension-internal): the watcher's tick period.
  const GATE_WAIT_TICK_MS = 1000;
  let agentDir: string;

  beforeEach(() => {
    vi.useFakeTimers();
    agentDir = mkdtempSync(join(tmpdir(), "conc-gate-"));
    vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
    // the gate watcher keys off the real (file-backed) human-wait marker
    readUserWaitToolsMock.mockReturnValue([
      "ask_user",
      "plannotator_submit_plan",
      "dangerous_tool",
    ]);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
    rmSync(agentDir, { recursive: true, force: true });
  });

  function mirrorProcessSlotRegistry() {
    let currentProcessSlotId: string | null = null;
    setProcessSlotIdMock.mockImplementation((id) => {
      currentProcessSlotId = id ?? null;
    });
    getProcessSlotIdMock.mockImplementation(() => currentProcessSlotId);
    return () => currentProcessSlotId;
  }

  it("releases the slot ONLY while the confirm prompt is up, then re-acquires", async () => {
    const { before, toolStart, toolEnd, settled } = setup();
    const getProcessSlotId = mirrorProcessSlotRegistry();
    const ctx = makeCtx();
    await before({}, ctx);
    expect(getProcessSlotId()).toBe("session-slot");

    await toolStart(
      { toolCallId: "call-gate", toolName: "dangerous_tool" },
      ctx,
    );
    // start: the wait is MID-call → the slot is held (the prompt is not up yet)
    expect(releaseMock).not.toHaveBeenCalled();

    // the gate's 'Command not on the allowlist — run it?' prompt goes up
    beginHumanWait("call-gate");
    await vi.advanceTimersByTimeAsync(GATE_WAIT_TICK_MS); // tick: marker seen
    expect(releaseMock).toHaveBeenCalledTimes(1);
    expect(releaseMock).toHaveBeenCalledWith("session-slot");
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("concurrency slot released"),
      "info",
    );
    expect(getProcessSlotId()).toBeNull(); // no longer lendable

    // the human approves; the prompt owner clears the marker in its finally
    endHumanWait("call-gate");
    await vi.advanceTimersByTimeAsync(GATE_WAIT_TICK_MS); // tick: re-acquire
    expect(acquireMock).toHaveBeenCalledTimes(2);
    expect(getProcessSlotId()).toBe("session-slot");

    // the tool's end event arrives: the re-acquire is already in flight /
    // done (claimed state) → no double acquire; settle releases exactly it
    await toolEnd({ toolCallId: "call-gate", toolName: "dangerous_tool" }, ctx);
    expect(acquireMock).toHaveBeenCalledTimes(2);
    await settled({});
    expect(releaseMock).toHaveBeenCalledTimes(2);
    expect(releaseMock).toHaveBeenLastCalledWith("session-slot");
  });

  it("never releases when the prompt never appears (no-UI early-error path)", async () => {
    const { before, toolStart, toolEnd, settled } = setup();
    await before({}, makeCtx());
    const ctx = makeCtx();
    await toolStart(
      { toolCallId: "call-gate", toolName: "dangerous_tool" },
      ctx,
    );
    // several ticks with no marker: holding is the safe direction
    await vi.advanceTimersByTimeAsync(GATE_WAIT_TICK_MS * 3);
    expect(releaseMock).not.toHaveBeenCalled();
    // the call ends (no-UI denial): nothing to re-acquire
    await toolEnd({ toolCallId: "call-gate", toolName: "dangerous_tool" }, ctx);
    expect(acquireMock).toHaveBeenCalledTimes(1); // initial acquire only
    await settled({});
    expect(releaseMock).toHaveBeenCalledTimes(1); // the settle frees the held slot
    expect(releaseMock).toHaveBeenCalledWith("session-slot");
  });

  it("a prompt that resolves before the first tick never releases the slot", async () => {
    const { before, toolStart, toolEnd, settled } = setup();
    await before({}, makeCtx());
    const ctx = makeCtx();
    await toolStart(
      { toolCallId: "call-gate", toolName: "dangerous_tool" },
      ctx,
    );
    beginHumanWait("call-gate");
    endHumanWait("call-gate"); // super-fast resolution, before any tick
    await vi.advanceTimersByTimeAsync(GATE_WAIT_TICK_MS * 2);
    expect(releaseMock).not.toHaveBeenCalled();
    await toolEnd({ toolCallId: "call-gate", toolName: "dangerous_tool" }, ctx);
    expect(acquireMock).toHaveBeenCalledTimes(1);
    await settled({});
    expect(releaseMock).toHaveBeenCalledTimes(1);
  });

  it("piggybacks when an earlier user-wait call already released the slot", async () => {
    const { before, toolStart, toolEnd, settled } = setup();
    await before({}, makeCtx());
    const ctx = makeCtx();
    // an ask_user in the same turn releases the slot first
    await toolStart({ toolCallId: "call-ask", toolName: "ask_user" }, ctx);
    expect(releaseMock).toHaveBeenCalledTimes(1);
    // then the gate-prompt call starts while the slot is already gone
    await toolStart(
      { toolCallId: "call-gate", toolName: "dangerous_tool" },
      ctx,
    );
    beginHumanWait("call-gate");
    await vi.advanceTimersByTimeAsync(GATE_WAIT_TICK_MS); // tick: piggybacked
    expect(releaseMock).toHaveBeenCalledTimes(1); // no double release
    // the gate prompt resolves: still nothing (it rides the ask_user re-acquire)
    endHumanWait("call-gate");
    await vi.advanceTimersByTimeAsync(GATE_WAIT_TICK_MS);
    expect(acquireMock).toHaveBeenCalledTimes(1);
    // the ORIGINAL user-wait call ends → the single re-acquire
    await toolEnd({ toolCallId: "call-ask", toolName: "ask_user" }, ctx);
    expect(acquireMock).toHaveBeenCalledTimes(2);
    // the gate call's end: piggybacked → no second re-acquire
    await toolEnd({ toolCallId: "call-gate", toolName: "dangerous_tool" }, ctx);
    expect(acquireMock).toHaveBeenCalledTimes(2);
    await settled({});
    expect(releaseMock).toHaveBeenCalledTimes(2);
  });

  it("defers the release while the slot is on loan to a subagent", async () => {
    isSlotBorrowedMock.mockReturnValue(true);
    const { before, toolStart, settled } = setup();
    await before({}, makeCtx());
    const ctx = makeCtx();
    await toolStart(
      { toolCallId: "call-gate", toolName: "dangerous_tool" },
      ctx,
    );
    beginHumanWait("call-gate");
    await vi.advanceTimersByTimeAsync(GATE_WAIT_TICK_MS);
    expect(releaseMock).not.toHaveBeenCalled(); // on loan: keep holding
    // the borrow ends (the subagent finished); the next tick releases
    isSlotBorrowedMock.mockReturnValue(false);
    await vi.advanceTimersByTimeAsync(GATE_WAIT_TICK_MS);
    expect(releaseMock).toHaveBeenCalledTimes(1);
    expect(releaseMock).toHaveBeenCalledWith("session-slot");
    await settled({});
    expect(releaseMock).toHaveBeenCalledTimes(1); // marker is null — nothing to free
  });

  it("agent_settled mid-prompt drops the gate entry (no late re-acquire)", async () => {
    const { before, toolStart, settled } = setup();
    await before({}, makeCtx());
    const ctx = makeCtx();
    await toolStart(
      { toolCallId: "call-gate", toolName: "dangerous_tool" },
      ctx,
    );
    beginHumanWait("call-gate");
    await vi.advanceTimersByTimeAsync(GATE_WAIT_TICK_MS); // released for the prompt
    expect(releaseMock).toHaveBeenCalledTimes(1);
    await settled({}); // the run was aborted while the prompt was up
    expect(acquireMock).toHaveBeenCalledTimes(1);
    // the prompt owner finally clears the marker; the watcher is gone
    endHumanWait("call-gate");
    await vi.advanceTimersByTimeAsync(GATE_WAIT_TICK_MS * 2);
    expect(acquireMock).toHaveBeenCalledTimes(1); // no late re-acquire
  });

  it("clears both timers on session_shutdown and restarts them for the next session", async () => {
    const { before, toolStart, sessionStart, shutdown } = setup();
    const ctx = makeCtx();
    await before({}, ctx);
    await toolStart(
      { toolCallId: "call-lifecycle", toolName: "dangerous_tool" },
      ctx,
    );
    // One stale sweep plus one gate-wait interval.
    expect(vi.getTimerCount()).toBe(2);

    await shutdown();
    expect(vi.getTimerCount()).toBe(0);

    await sessionStart({}, ctx);
    expect(vi.getTimerCount()).toBe(1); // stale sweep restarted
    await before({}, ctx);
    await toolStart(
      { toolCallId: "call-next-session", toolName: "dangerous_tool" },
      ctx,
    );
    expect(vi.getTimerCount()).toBe(2); // active-session gate watcher works
    await shutdown();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not stop the stale sweep on an ordinary settled run", async () => {
    const { before, settled, shutdown } = setup();
    await before({}, makeCtx());
    await settled({});
    expect(vi.getTimerCount()).toBe(1);
    await shutdown();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("concurrency extension: pending-prompt outbox (crash recovery)", () => {
  function lostEntry(
    overrides: Partial<PendingPromptEntry> = {},
  ): PendingPromptEntry {
    return {
      id: "dead-1",
      pid: 987654,
      prompt: "recover me",
      sessionFile: SESSION_FILE,
      submittedAt: "2026-01-01T00:00:00.000Z",
      ...overrides,
    };
  }

  function userEntry(text: string): Record<string, unknown> {
    return {
      type: "message",
      message: { role: "user", content: [{ type: "text", text }] },
    };
  }

  /** A small durable-outbox fake for consecutive recovery-pass regressions. */
  function useDurableRecovery(entries: PendingPromptEntry[]): void {
    const durable = entries.map((entry) => ({ ...entry }));
    lostPromptsMock.mockImplementation(async () =>
      durable.map((entry) => ({ ...entry })),
    );
    clearPromptMock.mockImplementation(async (id, opts) => {
      const index = durable.findIndex(
        (entry) => entry.id === id && entry.persisted !== true,
      );
      if (index < 0) return;
      const [entry] = durable.splice(index, 1);
      if (opts?.persisted) {
        durable.push({
          ...entry,
          persisted: true,
          persistedAt: new Date().toISOString(),
        });
      }
    });
  }

  it("records the prompt durably BEFORE the queue wait (the loss window)", async () => {
    const { before } = setup();
    const order: string[] = [];
    recordPromptMock.mockImplementation(async () => {
      order.push("record");
      return { ok: true, id: "outbox-1" };
    });
    acquireMock.mockImplementation(async () => {
      order.push("acquire");
      return { ok: true, slotId: "session-slot" };
    });
    await before({ prompt: "fix the build" }, makeCtx());
    expect(recordPromptMock).toHaveBeenCalledWith({
      prompt: "fix the build",
      sessionFile: SESSION_FILE,
      requestId: expect.any(String),
      id: expect.any(String),
    });
    expect(order).toEqual(["record", "acquire"]);
    const recorded = recordPromptMock.mock.calls[0][0];
    expect(recorded.id).toBe(recorded.requestId);
  });

  it("does NOT record in a subagent process (no session slot, no TUI)", async () => {
    process.env.LITTLE_CODER_SUBAGENT = "1";
    const { before } = setup();
    await before({ prompt: "x" }, makeCtx());
    expect(recordPromptMock).not.toHaveBeenCalled();
  });

  it("an empty / whitespace-only prompt records NOTHING (nothing to recover; no empty-editor restore noise)", async () => {
    const { before, settled } = setup();
    // An image-only submission arrives with prompt "" (whitespace is the
    // same: no recoverable text) — no record, no clear round-trip at all.
    await before({ prompt: "" }, makeCtx());
    await before({ prompt: "   " }, makeCtx());
    expect(recordPromptMock).not.toHaveBeenCalled();
    // the gate is untouched: both runs still proceed and acquire
    expect(acquireMock).toHaveBeenCalledTimes(2);
    // no outboxId rides the markers: each settle clears nothing
    await settled({});
    await settled({});
    expect(clearPromptMock).not.toHaveBeenCalled();
    expect(releaseMock).toHaveBeenCalledTimes(2);
  });

  it("a cancelled preflight clears its entry (no settle follows) and pushes no marker", async () => {
    acquireMock.mockResolvedValue({ ok: true, slotId: null, aborted: true });
    const { before, settled } = setup();
    await before({ prompt: "x" }, makeCtx());
    expect(clearPromptMock).toHaveBeenCalledWith("outbox-1");
    // no marker was pushed: the settle pops nothing, releases nothing
    await settled({});
    expect(releaseMock).not.toHaveBeenCalled();
    expect(clearPromptMock).toHaveBeenCalledTimes(1);
  });

  it("a micro-race abort (slot won, signal aborted) clears the entry AND releases the slot", async () => {
    const controller = new AbortController();
    controller.abort();
    const { before, settled } = setup();
    await before({ prompt: "x" }, makeCtx({ signal: controller.signal }));
    expect(releaseMock).toHaveBeenCalledWith("session-slot");
    expect(clearPromptMock).toHaveBeenCalledWith("outbox-1");
    // no marker: the later settle must not double-release
    await settled({});
    expect(releaseMock).toHaveBeenCalledTimes(1);
  });

  it("agent_settled clears the settled run's entry (acquired path)", async () => {
    const { before, settled } = setup();
    await before({ prompt: "x" }, makeCtx());
    await settled({});
    expect(clearPromptMock).toHaveBeenCalledWith("outbox-1", {
      persisted: true,
    });
    expect(releaseMock).toHaveBeenCalledTimes(1);
  });

  it("agent_settled clears the settled run's entry (degraded path)", async () => {
    acquireMock.mockResolvedValue({
      ok: true,
      slotId: null,
      degraded: true,
      reason: "queue-timeout",
    });
    const { before, settled } = setup();
    await before({ prompt: "x" }, makeCtx());
    await settled({});
    expect(clearPromptMock).toHaveBeenCalledWith("outbox-1", {
      persisted: true,
    });
    expect(releaseMock).not.toHaveBeenCalled(); // degraded holds no slot
  });

  it("a record FAILURE leaves no outboxId: the settle clears nothing", async () => {
    recordPromptMock.mockResolvedValue({ ok: false });
    const { before, settled } = setup();
    await before({ prompt: "x" }, makeCtx());
    expect(acquireMock).toHaveBeenCalledTimes(1); // the run proceeds anyway
    await settled({});
    expect(clearPromptMock).not.toHaveBeenCalled();
  });

  it("recovery: dead-pid entry for this session + empty editor → restored to the editor + warning + entry dropped", async () => {
    lostPromptsMock.mockResolvedValue([lostEntry()]);
    const { sessionStart } = setup();
    const ctx = makeCtx();
    await sessionStart({}, ctx);
    expect(ctx.ui.setEditorText).toHaveBeenCalledWith("recover me");
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("Recovered a prompt"),
      "warning",
    );
    expect(clearPromptMock).toHaveBeenCalledWith("dead-1");
  });

  it("recovery: text already in the transcript → dropped silently (crash after persist), editor untouched", async () => {
    lostPromptsMock.mockResolvedValue([lostEntry()]);
    const { sessionStart } = setup();
    const ctx = makeCtx({
      sessionManager: {
        getSessionFile: vi.fn(() => SESSION_FILE),
        getEntries: vi.fn(() => [userEntry("recover me")]),
      },
    });
    await sessionStart({}, ctx);
    expect(ctx.ui.setEditorText).not.toHaveBeenCalled();
    expect(ctx.ui.notify).not.toHaveBeenCalled();
    expect(clearPromptMock).toHaveBeenCalledWith("dead-1", {
      persisted: true,
    });
  });

  it("recovery: identical text in two requests clears only the persisted occurrence", async () => {
    lostPromptsMock.mockResolvedValue([
      lostEntry({
        id: "request-2",
        requestId: "request-2",
        prompt: "repeat me",
        submittedAt: "2026-01-02T00:00:00.000Z",
      }),
      lostEntry({
        id: "request-1",
        requestId: "request-1",
        prompt: "repeat me",
        submittedAt: "2026-01-01T00:00:00.000Z",
      }),
    ]);
    const { sessionStart } = setup();
    const ctx = makeCtx({
      sessionManager: {
        getSessionFile: vi.fn(() => SESSION_FILE),
        getEntries: vi.fn(() => [userEntry("repeat me")]),
      },
      ui: {
        notify: vi.fn(),
        setWorkingMessage: vi.fn(),
        getEditorText: vi.fn(() => "keep my draft"),
        setEditorText: vi.fn(),
      },
    });
    await sessionStart({}, ctx);
    // The older request owns the one persisted occurrence. The newer
    // same-text request remains durable because the editor cannot clobber
    // the user's existing draft.
    expect(clearPromptMock).toHaveBeenCalledTimes(1);
    expect(clearPromptMock).toHaveBeenCalledWith("request-1", {
      persisted: true,
    });
    expect(clearPromptMock).not.toHaveBeenCalledWith("request-2");
    expect(ctx.ui.setEditorText).not.toHaveBeenCalled();
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("Unrecovered queued prompt"),
      "info",
    );
  });

  it("recovery: consecutive session_start passes do not steal the older tombstone's occurrence", async () => {
    const older = lostEntry({
      id: "request-1",
      requestId: "request-1",
      prompt: "repeat me",
      submittedAt: "2026-01-01T00:00:00.000Z",
    });
    const newer = lostEntry({
      id: "request-2",
      requestId: "request-2",
      prompt: "repeat me",
      submittedAt: "2026-01-02T00:00:00.000Z",
    });
    useDurableRecovery([newer, older]);
    const { sessionStart } = setup();
    const ctx = makeCtx({
      sessionManager: {
        getSessionFile: vi.fn(() => SESSION_FILE),
        getEntries: vi.fn(() => [userEntry("repeat me")]),
      },
      ui: {
        notify: vi.fn(),
        setWorkingMessage: vi.fn(),
        getEditorText: vi.fn(() => "keep my draft"),
        setEditorText: vi.fn(),
      },
    });

    // First pass: the older request owns the only occurrence. The newer
    // request survives because the nonempty editor cannot be clobbered.
    await sessionStart({}, ctx);
    expect(clearPromptMock).toHaveBeenCalledWith("request-1", {
      persisted: true,
    });
    expect(clearPromptMock).not.toHaveBeenCalledWith("request-2");
    expect(ctx.ui.setEditorText).not.toHaveBeenCalled();

    // Second pass: the older waiter is now a durable tombstone. Its occurrence
    // must remain reserved instead of being consumed by the newer request.
    ctx.ui.getEditorText.mockReturnValue("");
    await sessionStart({}, ctx);
    expect(ctx.ui.setEditorText).toHaveBeenCalledWith("repeat me");
    expect(clearPromptMock).toHaveBeenCalledWith("request-2");
  });

  it("recovery: cleared older entry cannot consume the newer identical request's recovery", async () => {
    const olderTombstone = lostEntry({
      id: "request-1",
      requestId: "request-1",
      prompt: "repeat me",
      submittedAt: new Date(Date.now() - 2000).toISOString(),
      persisted: true,
      persistedAt: new Date().toISOString(),
    });
    const newer = lostEntry({
      id: "request-2",
      requestId: "request-2",
      prompt: "repeat me",
      submittedAt: new Date(Date.now() - 1000).toISOString(),
    });
    // This fresh extension instance has no in-memory ledger: the older
    // delivery tombstone must come from the durable outbox snapshot.
    useDurableRecovery([newer, olderTombstone]);
    const { sessionStart } = setup();
    const ctx = makeCtx({
      sessionManager: {
        getSessionFile: vi.fn(() => SESSION_FILE),
        getEntries: vi.fn(() => [userEntry("repeat me")]),
      },
    });

    await sessionStart({}, ctx);
    expect(ctx.ui.setEditorText).toHaveBeenCalledWith("repeat me");
    expect(clearPromptMock).toHaveBeenCalledWith("request-2");
    expect(clearPromptMock).not.toHaveBeenCalledWith("request-2", {
      persisted: true,
    });
    expect(clearPromptMock).not.toHaveBeenCalledWith("request-1");
  });

  it("recovery: two identical persisted occurrences clear both request entries", async () => {
    lostPromptsMock.mockResolvedValue([
      lostEntry({
        id: "request-1",
        requestId: "request-1",
        prompt: "repeat me",
        submittedAt: "2026-01-01T00:00:00.000Z",
      }),
      lostEntry({
        id: "request-2",
        requestId: "request-2",
        prompt: "repeat me",
        submittedAt: "2026-01-02T00:00:00.000Z",
      }),
    ]);
    const { sessionStart } = setup();
    const ctx = makeCtx({
      mode: "rpc",
      sessionManager: {
        getSessionFile: vi.fn(() => SESSION_FILE),
        getEntries: vi.fn(() => [
          userEntry("repeat me"),
          userEntry("repeat me"),
        ]),
      },
    });
    await sessionStart({}, ctx);
    expect(clearPromptMock).toHaveBeenCalledTimes(2);
    expect(clearPromptMock).toHaveBeenCalledWith("request-1", {
      persisted: true,
    });
    expect(clearPromptMock).toHaveBeenCalledWith("request-2", {
      persisted: true,
    });
    expect(ctx.ui.setEditorText).not.toHaveBeenCalled();
  });

  it("recovery: large persisted prompts dedupe by hash without a text copy", async () => {
    const prompt = "x".repeat(1024 * 1024);
    lostPromptsMock.mockResolvedValue([lostEntry({ prompt })]);
    const { sessionStart } = setup();
    const ctx = makeCtx({
      sessionManager: {
        getSessionFile: vi.fn(() => SESSION_FILE),
        getEntries: vi.fn(() => [userEntry(prompt)]),
      },
    });
    await sessionStart({}, ctx);
    expect(ctx.ui.setEditorText).not.toHaveBeenCalled();
    expect(clearPromptMock).toHaveBeenCalledWith("dead-1", {
      persisted: true,
    });
    expect(lostPromptsMock).toHaveBeenCalledWith({ full: true });
  });

  it("recovery: multiple unrecovered entries join oldest-first", async () => {
    lostPromptsMock.mockResolvedValue([
      lostEntry({
        id: "b",
        prompt: "newer",
        requestId: "request-b",
        submittedAt: "2026-01-02T00:00:00.000Z",
      }),
      lostEntry({
        id: "a",
        prompt: "older",
        requestId: "request-a",
        submittedAt: "2026-01-01T00:00:00.000Z",
      }),
    ]);
    const { sessionStart } = setup();
    const ctx = makeCtx();
    await sessionStart({}, ctx);
    expect(ctx.ui.setEditorText).toHaveBeenCalledWith("older\n\nnewer");
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("Recovered 2 prompts"),
      "warning",
    );
    expect(clearPromptMock).toHaveBeenCalledWith("a");
    expect(clearPromptMock).toHaveBeenCalledWith("b");
  });

  it("recovery: editor already has text → entry kept + info notice (no clobber)", async () => {
    lostPromptsMock.mockResolvedValue([lostEntry()]);
    const { sessionStart } = setup();
    const ctx = makeCtx({
      ui: {
        notify: vi.fn(),
        setWorkingMessage: vi.fn(),
        getEditorText: vi.fn(() => "user's own text"),
        setEditorText: vi.fn(),
      },
    });
    await sessionStart({}, ctx);
    expect(ctx.ui.setEditorText).not.toHaveBeenCalled();
    expect(clearPromptMock).not.toHaveBeenCalled();
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("webui fleet view"),
      "info",
    );
  });

  it("recovery: non-TUI mode → no editor restore, entry kept + info notice", async () => {
    lostPromptsMock.mockResolvedValue([lostEntry()]);
    const { sessionStart } = setup();
    const ctx = makeCtx({ mode: "rpc" });
    await sessionStart({}, ctx);
    expect(ctx.ui.setEditorText).not.toHaveBeenCalled();
    expect(clearPromptMock).not.toHaveBeenCalled();
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("webui fleet view"),
      "info",
    );
  });

  it("recovery: LIVE-owner entries are never in the lost set (the owner still holds them)", async () => {
    lostPromptsMock.mockResolvedValue([]);
    const { sessionStart } = setup();
    const ctx = makeCtx();
    await sessionStart({}, ctx);
    expect(ctx.ui.setEditorText).not.toHaveBeenCalled();
    expect(ctx.ui.notify).not.toHaveBeenCalled();
    expect(clearPromptMock).not.toHaveBeenCalled();
  });

  it("recovery: entries for a DIFFERENT session file are ignored", async () => {
    lostPromptsMock.mockResolvedValue([
      lostEntry({ sessionFile: "/other/session.jsonl" }),
    ]);
    const { sessionStart } = setup();
    const ctx = makeCtx();
    await sessionStart({}, ctx);
    expect(ctx.ui.setEditorText).not.toHaveBeenCalled();
    expect(clearPromptMock).not.toHaveBeenCalled();
  });

  it("recovery: subagent process → no outbox interaction at all", async () => {
    process.env.LITTLE_CODER_SUBAGENT = "1";
    lostPromptsMock.mockResolvedValue([lostEntry()]);
    const { sessionStart } = setup();
    await sessionStart({}, makeCtx());
    expect(lostPromptsMock).not.toHaveBeenCalled();
  });

  it("recovery: no file-backed session → no-op", async () => {
    lostPromptsMock.mockResolvedValue([lostEntry()]);
    const { sessionStart } = setup();
    const ctx = makeCtx({
      sessionManager: {
        getSessionFile: vi.fn(() => undefined),
        getEntries: vi.fn(() => []),
      },
    });
    await expect(sessionStart({}, ctx)).resolves.toBeUndefined();
    expect(lostPromptsMock).not.toHaveBeenCalled();
  });

  // ── ORPHAN claim: the brand-new-session crash (option 1) ───────────────
  it("claims a lost prompt from a NEVER-CREATED session in the SAME project dir (an exact match would strand it)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lc-orphan-"));
    const curFile = join(dir, "current.jsonl"); // this session (also not yet on disk)
    const ghostFile = join(dir, "ghost.jsonl"); // sibling path, NEVER created
    lostPromptsMock.mockResolvedValue([
      lostEntry({
        id: "orphan-1",
        prompt: "save the new session",
        sessionFile: ghostFile,
      }),
    ]);
    const { sessionStart } = setup();
    const ctx = makeCtx({
      sessionManager: {
        getSessionFile: vi.fn(() => curFile),
        getEntries: vi.fn(() => []),
      },
    });
    await sessionStart({}, ctx);
    expect(ctx.ui.setEditorText).toHaveBeenCalledWith("save the new session");
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("never started"),
      "warning",
    );
    expect(clearPromptMock).toHaveBeenCalledWith("orphan-1");
    rmSync(dir, { recursive: true, force: true });
  });

  it("does not let a same-text orphan consume the exact session's transcript occurrence", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lc-orphan-dedupe-"));
    const curFile = join(dir, "current.jsonl");
    const ghostFile = join(dir, "ghost.jsonl");
    const text = "repeat me";
    lostPromptsMock.mockResolvedValue([
      lostEntry({
        id: "orphan-same",
        requestId: "orphan-same",
        prompt: text,
        sessionFile: ghostFile,
        submittedAt: "2026-01-01T00:00:00.000Z",
      }),
      lostEntry({
        id: "exact-same",
        requestId: "exact-same",
        prompt: text,
        sessionFile: curFile,
        submittedAt: "2026-01-02T00:00:00.000Z",
      }),
    ]);
    const { sessionStart } = setup();
    const ctx = makeCtx({
      sessionManager: {
        getSessionFile: vi.fn(() => curFile),
        getEntries: vi.fn(() => [userEntry(text)]),
      },
    });
    try {
      await sessionStart({}, ctx);
      // The exact request owns the one transcript occurrence. The orphan is
      // still unrecovered and must be restored rather than deduped away.
      expect(clearPromptMock).toHaveBeenCalledWith("exact-same", {
        persisted: true,
      });
      expect(clearPromptMock).toHaveBeenCalledWith("orphan-same");
      expect(clearPromptMock).not.toHaveBeenCalledWith("orphan-same", {
        persisted: true,
      });
      expect(ctx.ui.setEditorText).toHaveBeenCalledWith(text);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does NOT claim a lost prompt whose session file EXISTS on disk (a real session — resume it, don't steal it)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lc-orphan-keep-"));
    const curFile = join(dir, "current.jsonl");
    const realFile = join(dir, "real.jsonl"); // EXISTS
    writeFileSync(realFile, "");
    lostPromptsMock.mockResolvedValue([
      lostEntry({
        id: "real-1",
        prompt: "belongs to a resumable session",
        sessionFile: realFile,
      }),
    ]);
    const { sessionStart } = setup();
    const ctx = makeCtx({
      sessionManager: {
        getSessionFile: vi.fn(() => curFile),
        getEntries: vi.fn(() => []),
      },
    });
    await sessionStart({}, ctx);
    expect(ctx.ui.setEditorText).not.toHaveBeenCalled();
    expect(clearPromptMock).not.toHaveBeenCalled();
    expect(ctx.ui.notify).not.toHaveBeenCalled();
    rmSync(dir, { recursive: true, force: true });
  });

  it("does NOT claim a never-created session's prompt from a DIFFERENT project dir (leave it for that project)", async () => {
    const here = mkdtempSync(join(tmpdir(), "lc-orphan-here-"));
    const there = mkdtempSync(join(tmpdir(), "lc-orphan-there-"));
    lostPromptsMock.mockResolvedValue([
      lostEntry({
        id: "cross-1",
        prompt: "another project's prompt",
        sessionFile: join(there, "ghost.jsonl"),
      }),
    ]);
    const { sessionStart } = setup();
    const ctx = makeCtx({
      sessionManager: {
        getSessionFile: vi.fn(() => join(here, "current.jsonl")),
        getEntries: vi.fn(() => []),
      },
    });
    await sessionStart({}, ctx);
    expect(ctx.ui.setEditorText).not.toHaveBeenCalled();
    expect(clearPromptMock).not.toHaveBeenCalled();
    expect(ctx.ui.notify).not.toHaveBeenCalled();
    rmSync(here, { recursive: true, force: true });
    rmSync(there, { recursive: true, force: true });
  });
});

// ---------------------------------------------------------------------------
// Slot-wait tick I/O — the REAL _shared/concurrency.mjs loop.
//
// The handler tests above mock the whole module; these drive the actual
// 500 ms tick logic of acquireSlot against a temp agent dir and a spied
// locked writer, proving the saturation fix:
//   (a) the per-tick settings.json reads are freshness-cached (one lstat on
//       a hit, not a readFileSync + JSON.parse);
//   (b) the per-tick LOCKED state-file read-modify-write is skipped entirely
//       while the state file's freshness key is unchanged (nothing else
//       changed → nothing to re-read), and re-arms on any external change.
// ---------------------------------------------------------------------------

describe("concurrency slot-wait loop: tick I/O (real acquireSlot)", () => {
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  let agentDir: string;

  const statePath = () => join(agentDir, "little-coder-concurrency.json");
  const settingsPath = () => join(agentDir, "settings.json");

  function writeSettings(maxConcurrency: number): void {
    writeFileSync(
      settingsPath(),
      JSON.stringify({ little_coder: { max_concurrency: maxConcurrency } }),
    );
  }

  /** N live (this-process) slot entries → a full pool of size N. */
  function writeFullPool(size: number): void {
    writeFileSync(
      statePath(),
      JSON.stringify({
        slots: Array.from({ length: size }, (_, i) => ({
          slotId: `slot-${i}`,
          pid: process.pid, // live: the reaper keeps own-pid entries
          startedAt: new Date().toISOString(),
        })),
        degraded: [],
      }),
    );
  }

  beforeEach(() => {
    agentDir = mkdtempSync(join(tmpdir(), "lc-conc-tick-"));
    process.env.PI_CODING_AGENT_DIR = agentDir;
    rmwMock.mockClear();
    // Generous free memory: the RAM-aware cap equals the configured max
    // (host RAM must not leak into the admission math under test).
    freememMock.mockImplementation(() => 64 * 1024 * 1024 * 1024);
  });

  afterEach(() => {
    rmSync(agentDir, { recursive: true, force: true });
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    freememMock.mockReset();
  });

  it("a saturated tick loop performs ONE locked RMW, then polls without touching the state file", async () => {
    const { acquireSlot } = await vi.importActual<
      typeof import("../_shared/concurrency.mjs")
    >("../_shared/concurrency.mjs");
    writeSettings(2);
    writeFullPool(2); // full: no free slot
    const result = await acquireSlot({
      waitMs: 5,
      maxWaitMs: 300,
      notifyThrottleMs: 0,
    });
    // Timeout semantics preserved: the bounded wait degrades to run-anyway
    // and the degrade is MARKED in the state file.
    expect(result).toEqual({
      ok: true,
      slotId: null,
      degraded: true,
      reason: "queue-timeout",
    });
    // Locked RMW count: exactly the FIRST tick (full pool → no-op write)
    // plus the final degraded-run record — the ~60 intermediate ticks
    // (unchanged freshness key) must not re-read the state file.
    expect(rmwMock).toHaveBeenCalledTimes(2);
    // The state file is unchanged apart from the degrade mark.
    const doc = JSON.parse(readFileSync(statePath(), "utf-8"));
    expect(doc.slots).toHaveLength(2);
    expect(doc.degraded).toEqual([
      expect.objectContaining({ pid: process.pid, reason: "queue-timeout" }),
    ]);
  });

  it("caches the settings read: a stable settings file is read once, not per tick", async () => {
    const { acquireSlot } = await vi.importActual<
      typeof import("../_shared/concurrency.mjs")
    >("../_shared/concurrency.mjs");
    writeSettings(2);
    writeFullPool(2);
    readFileSyncMock.mockClear();
    await acquireSlot({ waitMs: 5, maxWaitMs: 120, notifyThrottleMs: 0 });
    // settings.json is read EXACTLY ONCE (the first tick's cache miss):
    // every later tick serves the cached document (the freshness key is
    // stable, so no readFileSync + JSON.parse per 500 ms tick).
    const settingsReads = readFileSyncMock.mock.calls.filter((c) =>
      String(c[0]).endsWith("settings.json"),
    );
    expect(settingsReads).toHaveLength(1);
  });

  it("picks up an external slot release on the next tick", async () => {
    const { acquireSlot } = await vi.importActual<
      typeof import("../_shared/concurrency.mjs")
    >("../_shared/concurrency.mjs");
    writeSettings(2);
    writeFullPool(2);
    let observedFullPool = false;
    const pending = acquireSlot({
      waitMs: 5,
      maxWaitMs: 5000,
      notifyThrottleMs: 0,
      onWait: () => {
        observedFullPool = true;
      },
    });
    // Wait for the first full-pool tick; the next tick must observe the
    // external writer's changed freshness key.
    await until(
      "the real slot waiter to observe the full pool",
      () => observedFullPool,
    );
    // An external writer frees one slot (a sibling's releaseSlot).
    writeFullPool(1);
    const result = await pending;
    expect(result.ok).toBe(true);
    expect(typeof result.slotId).toBe("string");
    // The next tick re-read (freshness key changed) and acquired under the
    // lock: the file now holds the surviving slot + our new one.
    const doc = JSON.parse(readFileSync(statePath(), "utf-8"));
    expect(doc.slots).toHaveLength(2);
    expect(
      doc.slots.some((s: { slotId?: string }) => s.slotId === result.slotId),
    ).toBe(true);
  });

  it("a live settings bump (state file untouched) unblocks the wait on the next tick", async () => {
    const { acquireSlot } = await vi.importActual<
      typeof import("../_shared/concurrency.mjs")
    >("../_shared/concurrency.mjs");
    writeSettings(2);
    writeFullPool(2);
    let observedFullPool = false;
    const pending = acquireSlot({
      waitMs: 5,
      maxWaitMs: 5000,
      notifyThrottleMs: 0,
      onWait: () => {
        observedFullPool = true;
      },
    });
    await until(
      "the real slot waiter to observe the full pool",
      () => observedFullPool,
    );
    // Bump the cap WITHOUT touching the state file: the freshness-cached
    // settings read must see the new mtime/size (cache miss) and re-parse,
    // so the gated tick falls through to the locked RMW and acquires.
    writeSettings(3);
    const result = await pending;
    expect(typeof result.slotId).toBe("string");
    const doc = JSON.parse(readFileSync(statePath(), "utf-8"));
    expect(doc.slots).toHaveLength(3);
    expect(
      doc.slots.some((s: { slotId?: string }) => s.slotId === result.slotId),
    ).toBe(true);
  });
});

describe("input gate: prompts sent against a full pool are cancellable waits", () => {
  function setupGate() {
    const { pi, handlers } = createMockPi();
    extension(pi as never);
    const cmdCalls = (pi.registerCommand as ReturnType<typeof vi.fn>).mock
      .calls;
    return {
      pi,
      input: handlers.input[0] as (
        e: Record<string, unknown>,
        ctx: Record<string, unknown>,
      ) => Promise<{ action?: string } | undefined>,
      before: handlers.before_agent_start[0] as BeforeAgentStartHandler,
      settled: handlers.agent_settled[0] as (e: unknown) => Promise<unknown>,
      sessionStart: handlers.session_start[0] as BeforeAgentStartHandler,
      shutdown: handlers.session_shutdown[0] as () => Promise<unknown>,
      unqueueHandler: () => {
        const call = cmdCalls.find(([name]) => name === "unqueue");
        if (!call) throw new Error("unqueue command was not registered");
        return (
          call[1] as {
            handler: (a: unknown, c: Record<string, unknown>) => Promise<void>;
          }
        ).handler;
      },
    };
  }
  const interactive = (text: string, extra: Record<string, unknown> = {}) => ({
    type: "input",
    text,
    source: "interactive",
    ...extra,
  });

  it("passes through (pool has room) without touching the slot machinery", async () => {
    const { input } = setupGate();
    const res = await input(interactive("do a thing"), makeCtx());
    expect(res).toBeUndefined();
    expect(acquireMock).not.toHaveBeenCalled();
  });

  it("passes through slash forms, images, steering, non-interactive sources, and blanks even when the pool is full", async () => {
    peekPoolFullMock.mockReturnValue(true);
    const { input } = setupGate();
    const ctx = makeCtx();
    expect(await input(interactive("/skill:x go"), ctx)).toBeUndefined();
    expect(
      await input(
        interactive("look", { images: [{ data: "", mimeType: "image/png" }] }),
        ctx,
      ),
    ).toBeUndefined();
    expect(
      await input(
        interactive("steer this", { streamingBehavior: "steer" }),
        ctx,
      ),
    ).toBeUndefined();
    expect(
      await input({ type: "input", text: "rpc prompt", source: "rpc" }, ctx),
    ).toBeUndefined();
    expect(await input(interactive("   "), ctx)).toBeUndefined();
    expect(acquireMock).not.toHaveBeenCalled();
  });

  it("intercepts when the pool looks full, then hands off its slot to the run it delivers", async () => {
    peekPoolFullMock.mockReturnValue(true);
    let sawOwnSignal = false;
    acquireMock.mockImplementation(async (opts) => {
      // The wait MUST be interruptible by the extension's own controller —
      // ctx.signal is undefined here (the session is idle while queued).
      sawOwnSignal =
        opts?.signal instanceof AbortSignal && opts.signal !== undefined;
      opts?.onWait?.(8, 8);
      return { ok: true, slotId: "gate-slot" };
    });
    const { pi, input, before, settled } = setupGate();
    const gateCtx = makeCtx();
    const res = await input(interactive("queued work"), gateCtx);
    expect(res).toEqual({ action: "handled" });
    await vi.waitFor(() =>
      expect(pi.sendUserMessage).toHaveBeenCalledWith("queued work"),
    );
    expect(sawOwnSignal).toBe(true);
    // durable outbox record before the wait; /unqueue hint, warning first
    expect(recordPromptMock).toHaveBeenCalledWith(
      expect.objectContaining({ prompt: "queued work" }),
    );
    expect(gateCtx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("/unqueue to cancel"),
      "warning",
    );
    // The delivered run's before_agent_start ADOPTS the gate's slot: no
    // second acquire, the slot becomes the process's lendable slot, and the
    // run's settle releases it — the standard marker accounting.
    await before({}, makeCtx());
    expect(acquireMock).toHaveBeenCalledTimes(1);
    expect(setProcessSlotIdMock).toHaveBeenCalledWith("gate-slot");
    await settled({});
    expect(releaseMock).toHaveBeenCalledWith("gate-slot");
  });

  it("cancels via /unqueue while waiting: no delivery, outbox cleared, text restored to the editor", async () => {
    peekPoolFullMock.mockReturnValue(true);
    acquireMock.mockImplementation(
      (opts) =>
        new Promise((resolve) => {
          opts?.signal?.addEventListener("abort", () =>
            resolve({ ok: true, slotId: null, aborted: true }),
          );
        }),
    );
    const { pi, input, unqueueHandler } = setupGate();
    const gateCtx = makeCtx();
    await input(interactive("cancel me"), gateCtx);
    await vi.waitFor(() => expect(acquireMock).toHaveBeenCalledTimes(1));
    await unqueueHandler()(null, makeCtx());
    await vi.waitFor(() =>
      expect(gateCtx.ui.setEditorText).toHaveBeenCalledWith("cancel me"),
    );
    expect(pi.sendUserMessage).not.toHaveBeenCalled();
    expect(clearPromptMock).toHaveBeenCalledWith("outbox-1");
    // The wait never held a slot — nothing to release.
    expect(releaseMock).not.toHaveBeenCalled();
  });

  it("/unqueue says so when nothing is queued", async () => {
    const { unqueueHandler } = setupGate();
    const ctx = makeCtx();
    await unqueueHandler()(null, ctx);
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("No prompt is queued"),
      "info",
    );
  });

  it("hands the slot back and follows up when delivery races a run that started meanwhile", async () => {
    peekPoolFullMock.mockReturnValue(true);
    acquireMock.mockResolvedValue({ ok: true, slotId: "gate-slot" });
    const { pi, input } = setupGate();
    const gateCtx = makeCtx({ isIdle: vi.fn(() => false) });
    await input(interactive("rides the current run"), gateCtx);
    await vi.waitFor(() =>
      expect(pi.sendUserMessage).toHaveBeenCalledWith("rides the current run", {
        deliverAs: "followUp",
      }),
    );
    // The racing run already holds a slot — ours must not double-count.
    expect(releaseMock).toHaveBeenCalledWith("gate-slot");
    expect(setProcessSlotIdMock).not.toHaveBeenCalledWith("gate-slot");
  });

  it("hands the slot back and restores the text when delivery itself fails", async () => {
    peekPoolFullMock.mockReturnValue(true);
    acquireMock.mockResolvedValue({ ok: true, slotId: "gate-slot" });
    const { pi, input } = setupGate();
    pi.sendUserMessage!.mockRejectedValueOnce(new Error("boom"));
    const gateCtx = makeCtx();
    await input(interactive("undeliverable"), gateCtx);
    await vi.waitFor(() =>
      expect(gateCtx.ui.setEditorText).toHaveBeenCalledWith("undeliverable"),
    );
    expect(releaseMock).toHaveBeenCalledWith("gate-slot");
    expect(clearPromptMock).toHaveBeenCalledWith("outbox-1");
  });

  it("keeps the follow-up queue entry and slot until an asynchronous send resolves", async () => {
    peekPoolFullMock.mockReturnValue(true);
    acquireMock.mockResolvedValue({ ok: true, slotId: "gate-slot" });
    const { pi, input } = setupGate();
    let resolveSend!: () => void;
    pi.sendUserMessage!.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveSend = resolve;
        }),
    );
    const gateCtx = makeCtx({ isIdle: vi.fn(() => false) });
    await input(interactive("follow up later"), gateCtx);
    await vi.waitFor(() => expect(pi.sendUserMessage).toHaveBeenCalled());
    expect(releaseMock).not.toHaveBeenCalled();
    resolveSend();
    await vi.waitFor(() =>
      expect(releaseMock).toHaveBeenCalledWith("gate-slot"),
    );
  });

  it("restores follow-up text and rolls back on a synchronous send throw", async () => {
    peekPoolFullMock.mockReturnValue(true);
    acquireMock.mockResolvedValue({ ok: true, slotId: "gate-slot" });
    const { pi, input } = setupGate();
    pi.sendUserMessage!.mockImplementationOnce(() => {
      throw new Error("sync boom");
    });
    const gateCtx = makeCtx({ isIdle: vi.fn(() => false) });
    await input(interactive("sync follow-up"), gateCtx);
    await vi.waitFor(() =>
      expect(gateCtx.ui.setEditorText).toHaveBeenCalledWith("sync follow-up"),
    );
    expect(releaseMock).toHaveBeenCalledWith("gate-slot");
    expect(clearPromptMock).toHaveBeenCalledWith("outbox-1");
  });

  it("restores follow-up text and rolls back on an asynchronous rejection", async () => {
    peekPoolFullMock.mockReturnValue(true);
    acquireMock.mockResolvedValue({ ok: true, slotId: "gate-slot" });
    const { pi, input } = setupGate();
    pi.sendUserMessage!.mockRejectedValueOnce(new Error("async boom"));
    const gateCtx = makeCtx({ isIdle: vi.fn(() => false) });
    await input(interactive("async follow-up"), gateCtx);
    await vi.waitFor(() =>
      expect(gateCtx.ui.setEditorText).toHaveBeenCalledWith("async follow-up"),
    );
    expect(releaseMock).toHaveBeenCalledWith("gate-slot");
    expect(clearPromptMock).toHaveBeenCalledWith("outbox-1");
  });

  it("retains the durable prompt when a stale editor cannot be restored", async () => {
    peekPoolFullMock.mockReturnValue(true);
    acquireMock.mockResolvedValue({ ok: true, slotId: "gate-slot" });
    const { pi, input, unqueueHandler } = setupGate();
    pi.sendUserMessage!.mockRejectedValueOnce(new Error("boom"));
    const gateCtx = makeCtx({ isIdle: vi.fn(() => false) });
    gateCtx.ui.setEditorText.mockImplementation(() => {
      throw new Error("stale context");
    });
    await input(interactive("keep this text"), gateCtx);
    await vi.waitFor(() =>
      expect(releaseMock).toHaveBeenCalledWith("gate-slot"),
    );
    expect(clearPromptMock).not.toHaveBeenCalled();

    // /unqueue remains useful after the wait has finished: repair the stale
    // UI, then retry the terminal cancellation and clear the retained record.
    gateCtx.ui.setEditorText.mockImplementation(() => {});
    await unqueueHandler()(null, gateCtx);
    await vi.waitFor(() =>
      expect(gateCtx.ui.setEditorText).toHaveBeenCalledWith("keep this text"),
    );
    expect(clearPromptMock).toHaveBeenCalledWith("outbox-1");
  });

  it("keeps the preflight Esc hint only where the runtime exposes an abort signal", async () => {
    acquireMock.mockImplementation(async (opts) => {
      opts?.onWait?.(8, 8);
      return { ok: true, slotId: "session-slot" };
    });
    const { before } = setup();
    const abortable = makeCtx({ signal: new AbortController().signal });
    await before({}, abortable);
    expect(abortable.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("Esc to cancel"),
      "warning",
    );
    const { before: before2 } = setup();
    const blind = makeCtx(); // signal: undefined — bolt-style runtime
    await before2({}, blind);
    expect(blind.ui.notify).toHaveBeenCalledWith(
      expect.not.stringContaining("Esc to cancel"),
      "warning",
    );
  });
});
