import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import {
  buildPiArgs,
  isTransientRemoteFailure,
  mapConcurrent,
  resolveTaskArg,
  runAgent,
  sleepAbortable,
  spawnTranscriptStartAttempt,
  SUBAGENT_MAX_ATTEMPTS,
  SUBAGENT_RETRY_BASE_BACKOFF_MS,
  SUBAGENT_RETRY_JITTER,
  TASK_INLINE_MAX_BYTES,
  transcriptRetryPath,
  withTransientRetry,
  writeTaskToTempFile,
  computeRetryBackoffMs,
} from "./runner.js";
import { emptyUsage, type SingleResult } from "./types.js";

// The node:fs namespace is non-redefinable, so vi.spyOn on writeFileSync
// cannot work; a module mock with a runtime toggle is the seam for
// simulating a task-file write failure (ENOSPC) without affecting the real
// file writes of the other tests in this file.
const fsMockState = { failSubagentTaskWrites: false };
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    writeFileSync: (...args: Parameters<typeof actual.writeFileSync>) => {
      if (
        fsMockState.failSubagentTaskWrites &&
        String(args[0]).includes("pi-subagent-")
      ) {
        throw new Error("ENOSPC: simulated write failure");
      }
      return actual.writeFileSync(...args);
    },
  };
});

// Global concurrency gate seam: runAgent acquires/releases one machine-wide
// slot per run; the tests drive the outcome (slot / aborted / degraded) via
// the mock implementation and assert the acquire/release call order.
vi.mock("../_shared/concurrency.mjs", async (importOriginal) => {
  const real =
    await importOriginal<typeof import("../_shared/concurrency.mjs")>();
  return {
    acquireSlot: vi.fn(),
    releaseSlot: vi.fn(),
    borrowSlot: vi.fn(),
    unborrowSlot: vi.fn(),
    getProcessSlotId: vi.fn(),
    // runner.ts imports isSlotLendable for the lock-free borrow pre-check.
    isSlotLendable: vi.fn(),
    // Use the REAL constant so a rename cannot leave the mock self-
    // consistently green while production chain-borrow silently breaks.
    SUBAGENT_SLOT_ENV: real.SUBAGENT_SLOT_ENV,
  };
});

// Spawn seam for the runAgent gate tests: replace the real `pi` child with a
// fake child that closes 0 immediately, so the tests exercise the
// acquire→spawn→release ordering without launching a full pi process.
const startedSubprocesses: Array<{
  command: string;
  args: string[];
  env: Record<string, string> | undefined;
  child: import("node:events").EventEmitter & Record<string, unknown>;
}> = [];
// Per-test child behavior hook (streaming coalescing tests): when set, the
// mock defers completion to the hook instead of closing immediately.
const spawnMockState: { behavior?: (child: any) => void } = {};
vi.mock("../_shared/subprocess.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../_shared/subprocess.js")>();
  return {
    ...actual,
    startSubprocess: (
      command: string,
      args: readonly string[] = [],
      options: Record<string, unknown> = {},
    ) => {
      const child: import("node:events").EventEmitter &
        Record<string, unknown> = new EventEmitter() as never;
      child.pid = process.pid;
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = vi.fn(() => true);
      startedSubprocesses.push({
        command,
        args: [...args],
        env: options.env as Record<string, string> | undefined,
        child,
      });
      if (spawnMockState.behavior) {
        spawnMockState.behavior(child);
      } else {
        // Complete immediately: exit 0, no output.
        queueMicrotask(() => child.emit("close", 0, null));
      }
      return {
        id: startedSubprocesses.length,
        name: (options.name as string) ?? command,
        command,
        args: [...args],
        startedAt: Date.now(),
        status: "exited",
        child,
      } as never;
    },
  };
});

import {
  acquireSlot,
  releaseSlot,
  borrowSlot,
  unborrowSlot,
  getProcessSlotId,
  isSlotLendable,
  SUBAGENT_SLOT_ENV,
} from "../_shared/concurrency.mjs";
const acquireSlotMock = vi.mocked(acquireSlot);
const releaseSlotMock = vi.mocked(releaseSlot);
const borrowSlotMock = vi.mocked(borrowSlot);
const unborrowSlotMock = vi.mocked(unborrowSlot);
const getProcessSlotIdMock = vi.mocked(getProcessSlotId);
const isSlotLendableMock = vi.mocked(isSlotLendable);

// ---------------------------------------------------------------------------
// resolveTaskArg — the inline vs @file routing decision
// ---------------------------------------------------------------------------
// This is the branch inside runAgent that decides how the task reaches the
// child: an inline `Task: <task>` argv element while under
// TASK_INLINE_MAX_BYTES, otherwise a 0600 temp file referenced as `@<file>`
// (so spawn cannot throw E2BIG and a large task is not exposed on the process
// command line). It is tested here as an exported function because runAgent
// itself spawns a real process.

describe("resolveTaskArg routing", () => {
  it("routes a small task inline as 'Task: <task>'", () => {
    const { dir, arg } = resolveTaskArg("TEST-AGENT", "short task");
    expect(dir).toBeNull();
    expect(arg).toBe("Task: short task");
  });

  it("routes an ASCII task exactly at the threshold inline", () => {
    const task = "a".repeat(TASK_INLINE_MAX_BYTES);
    const { dir, arg } = resolveTaskArg("TEST-AGENT", task);
    expect(dir).toBeNull();
    expect(arg).toBe(`Task: ${task}`);
  });

  it("routes an ASCII task one byte over the threshold to a temp file", () => {
    const task = "a".repeat(TASK_INLINE_MAX_BYTES + 1);
    const { dir, arg } = resolveTaskArg("TEST-AGENT", task);
    try {
      expect(dir).not.toBeNull();
      expect(arg.startsWith("@")).toBe(true);
      expect(path.dirname(arg.slice(1))).toBe(dir);
      expect(path.basename(arg.slice(1))).toMatch(
        /^task-TEST-AGENT-[0-9a-f]{8}\.md$/,
      );
      // The child reads exactly the inline-format content via @file.
      const content = fs.readFileSync(arg.slice(1), "utf-8");
      expect(content).toBe(`Task: ${task}`);
    } finally {
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("routes by UTF-8 BYTES, not UTF-16 code units (CJK case)", () => {
    // 70K CJK characters are ~210 KB in UTF-8 (over the byte threshold) but
    // only 70K in UTF-16 code units — this is exactly the case a
    // task.length-based check would misroute.
    const task = "中".repeat(70_000);
    expect(task.length).toBe(70_000); // UTF-16 code units
    expect(Buffer.byteLength(task, "utf8")).toBe(210_000); // UTF-8 bytes
    const { dir, arg } = resolveTaskArg("TEST-AGENT", task);
    try {
      expect(dir).not.toBeNull();
      expect(arg.startsWith("@")).toBe(true);
      const content = fs.readFileSync(arg.slice(1), "utf-8");
      expect(content).toBe(`Task: ${task}`);
    } finally {
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("routes a multibyte task INSIDE the code-unit budget to a temp file (in-window regression)", () => {
    // Regression for the removed length-based fast path: 50K CJK chars is
    // 50,000 code units (UNDER the 65,536-unit inline budget, so the old
    // fast path inlined it) but 150,000 UTF-8 bytes (over the byte budget,
    // over Linux MAX_ARG_STRLEN). The routing decision must key on bytes,
    // so this routes to the @file temp file, not argv.
    const task = "中".repeat(50_000);
    expect(task.length).toBe(50_000); // code units: under the old fast-path threshold
    expect(Buffer.byteLength(task, "utf8")).toBe(150_000); // bytes: over the budget
    const { dir, arg } = resolveTaskArg("TEST-AGENT", task);
    try {
      expect(dir).not.toBeNull();
      expect(arg.startsWith("@")).toBe(true);
    } finally {
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// writeTaskToTempFile — file layout, permissions, name sanitization
// ---------------------------------------------------------------------------

describe("writeTaskToTempFile", () => {
  it("creates a 0600 file with Task: prefix in a 0700 mkdtemp dir", () => {
    const agent = "TEST-AGENT";
    const task = "some task content";
    const { dir, filePath } = writeTaskToTempFile(agent, task);
    try {
      expect(dir).toContain("pi-subagent-");
      expect(filePath).toContain("task-TEST-AGENT-");
      expect(filePath.endsWith(".md")).toBe(true);

      // File content includes the "Task: " prefix (matches the inline format)
      const content = fs.readFileSync(filePath, "utf-8");
      expect(content).toBe(`Task: ${task}`);

      // Mode bits are ignored on win32, so these assertions are POSIX-only.
      if (process.platform !== "win32") {
        // File mode is 0600 (the task may carry repository content).
        const st = fs.statSync(filePath);
        expect(st.mode & 0o777).toBe(0o600);

        // Directory mode is 0700 (mkdtemp default on most systems).
        const dirSt = fs.statSync(dir);
        expect(dirSt.mode & 0o777).toBe(0o700);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("sanitizes agent name for the file name (crypto-random hex suffix)", () => {
    const agent = "REVIEW/SECURITY?";
    const task = "test";
    const { dir, filePath } = writeTaskToTempFile(agent, task);
    try {
      // [^\w.-]+ is replaced with _, so "REVIEW/SECURITY?" becomes
      // "REVIEW_SECURITY_" (trailing _ kept); the suffix is 4 random hex bytes.
      expect(path.basename(filePath)).toMatch(
        /^task-REVIEW_SECURITY_-[0-9a-f]{8}\.md$/,
      );
      expect(filePath).toBe(path.join(dir, path.basename(filePath)));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("mapConcurrent rejection handling", () => {
  it("records the first rejection, waits out in-flight workers, rethrows after the barrier, and leaks no unhandled rejection", async () => {
    // The pre-fix bug: the fan-out awaited a Promise.all built from promises
    // that no variable referenced, so a single worker rejection settled an
    // unobserved promise (unhandledRejection) before the barrier. The worker
    // now catches, records firstError, and the barrier rethrows it — so this
    // test asserts all three: first-error wins, in-flight workers finish,
    // and the process sees no unhandled rejection.
    const unhandled: unknown[] = [];
    const onUnhandled = (err: unknown) => unhandled.push(err);
    process.on("unhandledRejection", onUnhandled);
    const started: number[] = [];
    const tick = () => new Promise((r) => setTimeout(r, 10));
    try {
      await expect(
        mapConcurrent([0, 1, 2], 3, async (i) => {
          started.push(i);
          await tick();
          if (i === 1) throw new Error("boom");
          return `ok-${i}`;
        }),
      ).rejects.toThrow("boom");
      // Barrier held: every in-flight worker ran to completion despite the
      // rejection (a pre-fix early-exit would have skipped some).
      expect(started.sort((a, b) => a - b)).toEqual([0, 1, 2]);
      await tick(); // let any (buggy) unobserved rejection surface
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("clamps a non-finite concurrency to 1 instead of spawning zero workers", async () => {
    // Number.isFinite(NaN) is false -> safeConcurrency 1 (a NaN limit would
    // have Array.from({length: NaN}) spawn nothing and resolve with holes).
    const results = await mapConcurrent(["a", "b"], NaN, async (x) =>
      x.toUpperCase(),
    );
    expect(results).toEqual(["A", "B"]);
  });

  it("fail-fast: a rejection stops SCHEDULING — not-yet-started items are never spawned", async () => {
    // The pre-fix behavior kept pulling items off the queue until every one
    // had a (pi) process in flight before surfacing the first error. With
    // fail-fast scheduling, only the ≤ concurrency already in flight run;
    // the rest are never started. Item 0 rejects synchronously (a microtask
    // at t0 — before the 50 ms worker's timer can re-enter the loop), so
    // exactly the two in-flight items start. Deterministic.
    const started: number[] = [];
    await expect(
      mapConcurrent([0, 1, 2, 3, 4, 5], 2, async (i) => {
        started.push(i);
        if (i === 0) throw new Error("boom");
        await new Promise((r) => setTimeout(r, 50));
        return i;
      }),
    ).rejects.toThrow("boom");
    expect(started.sort((a, b) => a - b)).toEqual([0, 1]);
  });
});

// ---------------------------------------------------------------------------
// runAgent failure paths (no spawn: unknown agent / prep-sequence write fail)
// ---------------------------------------------------------------------------

describe("runAgent global concurrency gate", () => {
  const baseOpts = {
    cwd: process.cwd(),
    delegationMode: "spawn" as const,
    parentDepth: 0,
    parentAgentStack: [] as string[],
    maxDepth: 3,
    preventCycles: true,
    makeDetails: (results: SingleResult[]) => ({
      mode: "single" as const,
      delegationMode: "spawn" as const,
      projectAgentsDir: null,
      results,
    }),
  };
  const testAgent = {
    name: "GATE-AGENT",
    description: "test",
    systemPrompt: "",
    source: "user" as const,
    filePath: "/tmp/gate-agent.md",
  };

  beforeEach(() => {
    acquireSlotMock.mockReset();
    acquireSlotMock.mockResolvedValue({ ok: true, slotId: "gate-slot" });
    releaseSlotMock.mockReset();
    releaseSlotMock.mockResolvedValue(undefined);
    // Borrowing off by default: no session slot held, env unset, a borrow
    // attempt loses (falls through to acquireSlot).
    getProcessSlotIdMock.mockReset();
    getProcessSlotIdMock.mockReturnValue(null);
    borrowSlotMock.mockReset();
    borrowSlotMock.mockResolvedValue({ ok: true, borrowed: false });
    unborrowSlotMock.mockReset();
    unborrowSlotMock.mockResolvedValue(undefined);
    isSlotLendableMock.mockReset();
    // Lendable by default so the borrow tests still take the borrow path
    // (a pre-check returning false would skip the round-trip and fall
    // straight through to acquireSlot).
    isSlotLendableMock.mockReturnValue(true);
    delete process.env[SUBAGENT_SLOT_ENV];
    // Clear the subagent markers so isSubagent is false unless a test sets
    // them (a top-level process must not borrow a foreign chain slot).
    delete process.env.LITTLE_CODER_SUBAGENT;
    delete process.env.PI_SUBAGENT_DEPTH;
    startedSubprocesses.length = 0;
  });

  it("acquires a slot before spawn and releases it in the outer finally", async () => {
    const result = await runAgent({
      ...baseOpts,
      agents: [testAgent],
      agentName: "GATE-AGENT",
      task: "short task",
    });
    expect(result.exitCode).toBe(0);
    expect(acquireSlotMock).toHaveBeenCalledTimes(1);
    expect(acquireSlotMock.mock.calls[0][0]).toEqual(
      expect.objectContaining({ signal: undefined }),
    );
    expect(startedSubprocesses).toHaveLength(1);
    expect(releaseSlotMock).toHaveBeenCalledTimes(1);
    expect(releaseSlotMock).toHaveBeenCalledWith("gate-slot");
  });

  it("resolves agent names case-insensitively (ToUpper match)", async () => {
    // Small models routinely send "execution" for the built-in "EXECUTION"
    // agent; the lookup must resolve the case variant and run it instead of
    // failing with Unknown agent.
    const result = await runAgent({
      ...baseOpts,
      agents: [testAgent],
      agentName: "gate-agent",
      task: "short task",
    });
    expect(result.exitCode).toBe(0);
    expect(result.errorMessage).toBeUndefined();
    expect(startedSubprocesses).toHaveLength(1);
    expect(releaseSlotMock).toHaveBeenCalledTimes(1);
    // The delegation stack stores the CANONICAL name, not the requested
    // casing — "Current stack" must read consistently whether the run was
    // requested as "gate-agent" or "GATE-AGENT".
    expect(JSON.parse(startedSubprocesses[0].env!.PI_SUBAGENT_STACK)).toEqual([
      "GATE-AGENT",
    ]);
  });

  it("emits the queued line through onUpdate while the pool is full", async () => {
    acquireSlotMock.mockImplementation(async (opts) => {
      opts?.onWait?.(4, 4);
      opts?.onWait?.(4, 4);
      return { ok: true, slotId: "gate-slot" };
    });
    const updates: string[] = [];
    const result = await runAgent({
      ...baseOpts,
      agents: [testAgent],
      agentName: "GATE-AGENT",
      task: "short task",
      onUpdate: (partial) => {
        const part = partial.content?.find((c) => c.type === "text");
        if (part) updates.push(part.text);
      },
    });
    expect(result.exitCode).toBe(0);
    expect(
      updates.some((t) =>
        t.includes("Queued — waiting for a free instance slot (4/4 running)…"),
      ),
    ).toBe(true);
    expect(releaseSlotMock).toHaveBeenCalledWith("gate-slot");
  });

  it("aborted while waiting: failure result, no spawn, no slot held", async () => {
    acquireSlotMock.mockResolvedValue({
      ok: true,
      slotId: null,
      aborted: true,
    });
    const result = await runAgent({
      ...baseOpts,
      agents: [testAgent],
      agentName: "GATE-AGENT",
      task: "short task",
    });
    expect(result.stopReason).toBe("error");
    expect(result.errorMessage).toContain("Aborted while waiting");
    expect(startedSubprocesses).toHaveLength(0);
    expect(releaseSlotMock).not.toHaveBeenCalled();
  });

  it("degraded acquire: still runs, flags the uncounted run, no slot env", async () => {
    acquireSlotMock.mockResolvedValue({
      ok: true,
      slotId: null,
      degraded: true,
      reason: "queue-timeout",
    });
    const updates: string[] = [];
    const result = await runAgent({
      ...baseOpts,
      agents: [testAgent],
      agentName: "GATE-AGENT",
      task: "short task",
      onUpdate: (partial) => {
        const part = partial.content?.find((c) => c.type === "text");
        if (part) updates.push(part.text);
      },
    });
    expect(result.exitCode).toBe(0);
    expect(startedSubprocesses).toHaveLength(1);
    // nothing was acquired → release is a no-op call with null
    expect(releaseSlotMock).toHaveBeenCalledWith(null);
    // the over-admission is VISIBLE through onUpdate (the uncounted run)
    expect(updates.some((t) => t.includes("UNCOUNTED against the cap"))).toBe(
      true,
    );
    // and the child inherits no lendable slot (nothing to lend)
    expect(startedSubprocesses[0].env?.[SUBAGENT_SLOT_ENV]).toBeUndefined();
  });

  it("borrows the session slot instead of acquiring (first subagent)", async () => {
    getProcessSlotIdMock.mockReturnValue("session-slot");
    borrowSlotMock.mockResolvedValue({ ok: true, borrowed: true });
    const result = await runAgent({
      ...baseOpts,
      agents: [testAgent],
      agentName: "GATE-AGENT",
      task: "short task",
    });
    expect(result.exitCode).toBe(0);
    // no second slot was drawn for the pair
    expect(acquireSlotMock).not.toHaveBeenCalled();
    expect(borrowSlotMock).toHaveBeenCalledWith("session-slot", process.pid);
    // the child inherits the lendable slot id for the chain
    expect(startedSubprocesses[0].env?.[SUBAGENT_SLOT_ENV]).toBe(
      "session-slot",
    );
    // the loan is returned in the finally (not released — the session owns it)
    expect(unborrowSlotMock).toHaveBeenCalledWith("session-slot", process.pid);
    expect(releaseSlotMock).not.toHaveBeenCalled();
  });

  it("falls back to acquireSlot when the borrow is lost (sibling already lending)", async () => {
    getProcessSlotIdMock.mockReturnValue("session-slot");
    borrowSlotMock.mockResolvedValue({ ok: true, borrowed: false });
    const result = await runAgent({
      ...baseOpts,
      agents: [testAgent],
      agentName: "GATE-AGENT",
      task: "short task",
    });
    expect(result.exitCode).toBe(0);
    expect(acquireSlotMock).toHaveBeenCalledTimes(1);
    expect(startedSubprocesses[0].env?.[SUBAGENT_SLOT_ENV]).toBe("gate-slot");
    expect(unborrowSlotMock).not.toHaveBeenCalled();
    expect(releaseSlotMock).toHaveBeenCalledWith("gate-slot");
  });

  it("borrows the inherited chain slot (LITTLE_CODER_SLOT_ID) in a subagent process", async () => {
    // This process IS a subagent, so the inherited chain slot is lendable
    // (m3: a top-level process would ignore the foreign env slot).
    process.env.LITTLE_CODER_SUBAGENT = "1";
    process.env[SUBAGENT_SLOT_ENV] = "chain-slot";
    getProcessSlotIdMock.mockReturnValue(null); // subagent process: no own slot
    borrowSlotMock.mockResolvedValue({ ok: true, borrowed: true });
    const result = await runAgent({
      ...baseOpts,
      agents: [testAgent],
      agentName: "GATE-AGENT",
      task: "short task",
    });
    expect(result.exitCode).toBe(0);
    expect(acquireSlotMock).not.toHaveBeenCalled();
    expect(borrowSlotMock).toHaveBeenCalledWith("chain-slot", process.pid);
    expect(startedSubprocesses[0].env?.[SUBAGENT_SLOT_ENV]).toBe("chain-slot");
    expect(unborrowSlotMock).toHaveBeenCalledWith("chain-slot", process.pid);
    expect(releaseSlotMock).not.toHaveBeenCalled();
  });

  it("aborted before the borrow: the loan is returned, no spawn, nothing held", async () => {
    getProcessSlotIdMock.mockReturnValue("session-slot");
    const controller = new AbortController();
    controller.abort();
    borrowSlotMock.mockResolvedValue({ ok: true, borrowed: true });
    const result = await runAgent({
      ...baseOpts,
      agents: [testAgent],
      agentName: "GATE-AGENT",
      task: "short task",
      signal: controller.signal,
    });
    expect(result.stopReason).toBe("error");
    expect(result.errorMessage).toContain("Aborted while waiting");
    expect(startedSubprocesses).toHaveLength(0);
    expect(acquireSlotMock).not.toHaveBeenCalled();
    expect(unborrowSlotMock).toHaveBeenCalledWith("session-slot", process.pid);
    expect(releaseSlotMock).not.toHaveBeenCalled();
  });

  it("aborted before the borrow with a reason: the reason is surfaced", async () => {
    getProcessSlotIdMock.mockReturnValue("session-slot");
    const controller = new AbortController();
    controller.abort(new Error("user cancel"));
    borrowSlotMock.mockResolvedValue({ ok: true, borrowed: true });
    const result = await runAgent({
      ...baseOpts,
      agents: [testAgent],
      agentName: "GATE-AGENT",
      task: "short task",
      signal: controller.signal,
    });
    expect(result.stopReason).toBe("error");
    expect(result.errorMessage).toBe(
      "Aborted while waiting for a global concurrency slot: user cancel",
    );
    expect(startedSubprocesses).toHaveLength(0);
    expect(unborrowSlotMock).toHaveBeenCalledWith("session-slot", process.pid);
  });

  it("early-return failure paths (unknown agent) never touch the slot pool", async () => {
    const result = await runAgent({
      ...baseOpts,
      agents: [testAgent],
      agentName: "NOPE",
      task: "short task",
    });
    expect(result.stopReason).toBe("error");
    expect(acquireSlotMock).not.toHaveBeenCalled();
    expect(releaseSlotMock).not.toHaveBeenCalled();
  });
});

describe("runAgent failure paths", () => {
  const baseOpts = {
    cwd: process.cwd(),
    delegationMode: "spawn" as const,
    parentDepth: 0,
    parentAgentStack: [] as string[],
    maxDepth: 3,
    preventCycles: true,
    makeDetails: (results: SingleResult[]) => ({
      mode: "single" as const,
      delegationMode: "spawn" as const,
      projectAgentsDir: null,
      results,
    }),
  };
  const testAgent = {
    name: "TEST-AGENT",
    description: "test",
    systemPrompt: "",
    source: "user" as const,
    filePath: "/tmp/test-agent.md",
  };

  it("unknown agent returns the canonical failure shape (stopReason + errorMessage set)", async () => {
    // Regression: this path used to hand-build its SingleResult WITHOUT
    // stopReason:"error"/errorMessage, so a classifier keying off stopReason
    // would have silently treated an unknown agent as a non-error.
    const result = await runAgent({
      ...baseOpts,
      agents: [testAgent],
      agentName: "NOPE",
      task: "short task",
    });
    expect(result.exitCode).toBe(1);
    expect(result.stopReason).toBe("error");
    expect(result.errorMessage).toContain('Unknown agent: "NOPE"');
    expect(result.messages).toEqual([]);
  });

  it("a task-file write failure returns a well-formed failure and leaks no pi-subagent-* temp dir", async () => {
    // The prep sequence's catch must clean up every temp dir it created
    // before the early failure return (that return never reaches the
    // post-spawn try/finally). Force the failure by making the task file
    // write throw (ENOSPC simulation); the oversized task guarantees the
    // @file routing actually creates a temp dir first.
    const before = new Set(
      fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith("pi-subagent-")),
    );
    fsMockState.failSubagentTaskWrites = true;
    try {
      const result = await runAgent({
        ...baseOpts,
        agents: [testAgent],
        agentName: "TEST-AGENT",
        task: "x".repeat(TASK_INLINE_MAX_BYTES + 1), // over budget -> @file
      });
      expect(result.exitCode).toBe(1);
      expect(result.stopReason).toBe("error");
      expect(result.errorMessage).toContain("Failed to prepare subagent files");
      expect(result.errorMessage).toContain("ENOSPC");
      // No leaked temp dir: every pi-subagent-* dir present after was present
      // before (the mkdtemp'd dir was removed by the prep-sequence catch).
      const after = fs
        .readdirSync(os.tmpdir())
        .filter((n) => n.startsWith("pi-subagent-"));
      for (const d of after) expect(before.has(d)).toBe(true);
    } finally {
      fsMockState.failSubagentTaskWrites = false;
    }
  });
});

// ---------------------------------------------------------------------------
// Transient-remote-error retry
// ---------------------------------------------------------------------------

/** A finished run whose LAST LLM call errored (the observed failure shape:
 *  child exits 0 after emitting agent_end, error only in stopReason). */
function errorResult(overrides: Partial<SingleResult> = {}): SingleResult {
  return {
    agent: "TEST",
    agentSource: "user",
    task: "t",
    exitCode: 0,
    stopReason: "error",
    messages: [],
    stderr: "",
    usage: emptyUsage(),
    ...overrides,
  };
}

describe("isTransientRemoteFailure", () => {
  it("flags transient provider/transport errors", () => {
    expect(
      isTransientRemoteFailure(
        errorResult({ errorMessage: "503 service unavailable" }),
      ),
    ).toBe(true);
    expect(
      isTransientRemoteFailure(
        errorResult({ errorMessage: "429 rate limit exceeded" }),
      ),
    ).toBe(true);
    expect(
      isTransientRemoteFailure(errorResult({ errorMessage: "socket hang up" })),
    ).toBe(true);
    // "terminated" covers "Response terminated unexpectedly"-style drops.
    expect(
      isTransientRemoteFailure(
        errorResult({ errorMessage: "Response terminated unexpectedly" }),
      ),
    ).toBe(true);
  });

  it("does NOT flag explicit context overflow (a re-spawn overflows again)", () => {
    expect(
      isTransientRemoteFailure(
        errorResult({
          errorMessage: "prompt is too long: 213462 tokens > 200000 maximum",
        }),
      ),
    ).toBe(false);
    // 413 no body can only be size overflow — not ambiguous, fail fast.
    expect(
      isTransientRemoteFailure(
        errorResult({ errorMessage: "413 status code (no body)" }),
      ),
    ).toBe(false);
    // A 400 that DID carry an overflow body is explicit overflow, not the
    // ambiguous bare-400 shape.
    expect(
      isTransientRemoteFailure(
        errorResult({
          errorMessage:
            "400: the request exceeds the available context size, try increasing it",
        }),
      ),
    ).toBe(false);
  });

  it("flags the bare '400 status code (no body)' as transient (ambiguous: overflow vs dropped-body rejection)", () => {
    // Empty body = nothing to confirm overflow; transient server/gateway
    // rejections produce the exact same text, so it gets the retry budget.
    expect(
      isTransientRemoteFailure(
        errorResult({ errorMessage: "400 status code (no body)" }),
      ),
    ).toBe(true);
    expect(
      isTransientRemoteFailure(
        errorResult({
          errorMessage: undefined,
          stderr: "400 status code (no body)",
        }),
      ),
    ).toBe(true);
  });

  it("does NOT flag quota/billing exhaustion", () => {
    expect(
      isTransientRemoteFailure(
        errorResult({ errorMessage: "insufficient_quota" }),
      ),
    ).toBe(false);
  });

  it("does NOT flag non-remote failures (clean stop, abort, empty error, never spawned)", () => {
    expect(
      isTransientRemoteFailure(
        errorResult({ stopReason: "stop", errorMessage: undefined }),
      ),
    ).toBe(false);
    expect(
      isTransientRemoteFailure(
        errorResult({ stopReason: "aborted", errorMessage: undefined }),
      ),
    ).toBe(false);
    expect(
      isTransientRemoteFailure(errorResult({ errorMessage: undefined })),
    ).toBe(false);
    expect(isTransientRemoteFailure(errorResult({ exitCode: -1 }))).toBe(false);
  });

  it("falls back to stderr when errorMessage is missing", () => {
    expect(
      isTransientRemoteFailure(
        errorResult({ errorMessage: undefined, stderr: "502 Bad Gateway" }),
      ),
    ).toBe(true);
  });
});

describe("sleepAbortable", () => {
  it("resolves true when the full sleep elapses", async () => {
    await expect(sleepAbortable(20)).resolves.toBe(true);
  });

  it("resolves false immediately when already aborted", async () => {
    const c = new AbortController();
    c.abort();
    await expect(sleepAbortable(10_000, c.signal)).resolves.toBe(false);
  });

  it("resolves false when aborted mid-sleep (without waiting out the sleep)", async () => {
    const c = new AbortController();
    const started = Date.now();
    const t = setTimeout(() => c.abort(), 30);
    try {
      await expect(sleepAbortable(10_000, c.signal)).resolves.toBe(false);
    } finally {
      clearTimeout(t);
    }
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});

describe("withTransientRetry", () => {
  const fastBackoff = () => 1;
  const transient = () =>
    errorResult({ errorMessage: "503 service unavailable" });
  const ok = (): SingleResult =>
    errorResult({
      stopReason: "stop",
      errorMessage: undefined,
      sawAgentEnd: true,
      messages: [
        { role: "assistant", content: [{ type: "text", text: "done" }] },
      ],
    });

  it("retries transient failures and returns the eventual success", async () => {
    let calls = 0;
    const { result, attempts } = await withTransientRetry(
      async () => {
        calls += 1;
        return calls < 3 ? transient() : ok();
      },
      undefined,
      3,
      fastBackoff,
    );
    expect(calls).toBe(3);
    expect(attempts).toBe(3);
    expect(result.stopReason).toBe("stop");
  });

  it("gives up after maxAttempts on persistent transient failures", async () => {
    let calls = 0;
    const { result, attempts } = await withTransientRetry(
      async () => {
        calls += 1;
        return transient();
      },
      undefined,
      3,
      fastBackoff,
    );
    expect(calls).toBe(3);
    expect(attempts).toBe(3);
    expect(result.stopReason).toBe("error");
  });

  it("does not retry non-transient failures (overflow fails fast)", async () => {
    let calls = 0;
    const { result, attempts } = await withTransientRetry(
      async () => {
        calls += 1;
        return errorResult({
          errorMessage: "prompt is too long: 213462 tokens > 200000 maximum",
        });
      },
      undefined,
      3,
      fastBackoff,
    );
    expect(calls).toBe(1);
    expect(attempts).toBe(1);
    expect(result.errorMessage).toBe(
      "prompt is too long: 213462 tokens > 200000 maximum",
    );
  });

  it("retries the ambiguous bare 400-no-body failure", async () => {
    let calls = 0;
    const { result, attempts } = await withTransientRetry(
      async () => {
        calls += 1;
        return calls < 2
          ? errorResult({ errorMessage: "400 status code (no body)" })
          : ok();
      },
      undefined,
      3,
      fastBackoff,
    );
    expect(calls).toBe(2);
    expect(attempts).toBe(2);
    expect(result.stopReason).toBe("stop");
  });

  it("stops retrying when the signal aborts during backoff", async () => {
    let calls = 0;
    const c = new AbortController();
    const p = withTransientRetry(
      async () => {
        calls += 1;
        return transient();
      },
      c.signal,
      3,
      () => 10_000, // long backoff: only the abort can end this quickly
    );
    const t = setTimeout(() => c.abort(), 20);
    try {
      const { result, attempts } = await p;
      expect(calls).toBe(1);
      expect(attempts).toBe(1);
      expect(result.stopReason).toBe("error");
    } finally {
      clearTimeout(t);
    }
  });

  it("exposes sane defaults (3 attempts, growing exponential backoff)", () => {
    expect(SUBAGENT_MAX_ATTEMPTS).toBe(3);
    // rand() === 0.5 is the jitter midpoint: the exact exponential base.
    const exact = (n: number) => computeRetryBackoffMs(n, () => 0.5);
    expect(exact(1)).toBe(SUBAGENT_RETRY_BASE_BACKOFF_MS);
    expect(exact(2)).toBeGreaterThan(exact(1));
    expect(exact(3)).toBeGreaterThan(exact(2));
    // Jitter stays within ±SUBAGENT_RETRY_JITTER of the base.
    const base = SUBAGENT_RETRY_BASE_BACKOFF_MS;
    expect(computeRetryBackoffMs(1, () => 0)).toBe(
      Math.round(base * (1 - SUBAGENT_RETRY_JITTER)),
    );
    expect(computeRetryBackoffMs(1, () => 1)).toBe(
      Math.round(base * (1 + SUBAGENT_RETRY_JITTER)),
    );
    // Attempt numbering is clamped: never a zero/negative delay.
    expect(computeRetryBackoffMs(0, () => 0)).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// runAgent streaming update coalescing (the shared trailing-edge throttle)
// ---------------------------------------------------------------------------
// A burst of significant child stdout lines previously fired one parent TUI
// re-render per line; the throttle coalesces to ≤ 4 Hz (trailing edge) and
// the FINAL update flushes immediately at finalization. On failure/abort the
// throttle is cleared so no stale "(running...)"-shaped update leaks out.

describe("runAgent streaming update coalescing", () => {
  const baseOpts = {
    cwd: process.cwd(),
    delegationMode: "spawn" as const,
    parentDepth: 0,
    parentAgentStack: [] as string[],
    maxDepth: 3,
    preventCycles: true,
    makeDetails: (results: SingleResult[]) => ({
      mode: "single" as const,
      delegationMode: "spawn" as const,
      projectAgentsDir: null,
      results,
    }),
  };
  const testAgent = {
    name: "COALESCE-AGENT",
    description: "test",
    systemPrompt: "",
    source: "user" as const,
    filePath: "/tmp/coalesce-agent.md",
  };

  /** One significant (message_end) child JSON line with unique content. */
  const line = (n: number) =>
    JSON.stringify({
      type: "message_end",
      message: {
        role: "assistant",
        model: "coalesce-test",
        content: [{ type: "text", text: `step ${n}` }],
      },
    });

  function makeUpdates() {
    const updates: string[] = [];
    return {
      updates,
      onUpdate: (partial: any) => {
        const part = partial.content?.find((c: any) => c.type === "text");
        if (part) updates.push(part.text);
      },
    };
  }

  beforeEach(() => {
    acquireSlotMock.mockReset();
    acquireSlotMock.mockResolvedValue({ ok: true, slotId: "coalesce-slot" });
    releaseSlotMock.mockReset();
    releaseSlotMock.mockResolvedValue(undefined);
    startedSubprocesses.length = 0;
    spawnMockState.behavior = undefined;
  });

  afterEach(() => {
    spawnMockState.behavior = undefined;
  });

  it("coalesces a burst of streaming lines into a single content-complete update", async () => {
    // Emit + close are deferred to a microtask: startSubprocess returns
    // before the runner attaches its stdout/close listeners, so synchronous
    // events inside the hook would be lost (same reason the default mock
    // path defers close).
    spawnMockState.behavior = (child) => {
      queueMicrotask(() => {
        for (let i = 0; i < 8; i++) {
          child.stdout.emit("data", Buffer.from(`${line(i)}\n`));
        }
        child.emit("close", 0, null);
      });
    };
    const { updates, onUpdate } = makeUpdates();
    const result = await runAgent({
      ...baseOpts,
      agents: [testAgent],
      agentName: "COALESCE-AGENT",
      task: "short task",
      onUpdate,
    });
    expect(result.exitCode).toBe(0);
    // 8 significant lines collapsed into the single immediate finalization
    // flush (the un-throttled path emitted 8), and the final state is
    // content-complete (latest step, not "(running...)").
    expect(updates).toHaveLength(1);
    expect(updates[0]).toContain("step 7");
    // The flush consumed the pending trailing emit — nothing leaks after
    // the result is returned.
    await new Promise((r) => setTimeout(r, 350));
    expect(updates).toHaveLength(1);
  });

  it("clears the throttle on failure: no trailing update leaks after a failed child", async () => {
    spawnMockState.behavior = (child) => {
      queueMicrotask(() => {
        for (let i = 0; i < 3; i++) {
          child.stdout.emit("data", Buffer.from(`${line(i)}\n`));
        }
        child.emit("close", 1, null);
      });
    };
    const { updates, onUpdate } = makeUpdates();
    const result = await runAgent({
      ...baseOpts,
      agents: [testAgent],
      agentName: "COALESCE-AGENT",
      task: "short task",
      onUpdate,
    });
    expect(result.exitCode).toBe(1);
    expect(updates).toHaveLength(0);
    // The pending trailing emit was cleared at finalization.
    await new Promise((r) => setTimeout(r, 350));
    expect(updates).toHaveLength(0);
  });

  it("accumulates a multi-chunk stderr stream as the exact concatenated text", async () => {
    // The stderr field is built from a chunk array + single join (the old
    // `+=` per chunk was O(n²)): a multi-chunk stream must end up as the
    // EXACT concatenation — no loss, no duplication.
    spawnMockState.behavior = (child) => {
      queueMicrotask(() => {
        child.stderr.emit("data", Buffer.from("part one — "));
        child.stderr.emit("data", Buffer.from("part two — "));
        child.stderr.emit("data", Buffer.from("part three\n"));
        child.emit("close", 1, null);
      });
    };
    const result = await runAgent({
      ...baseOpts,
      agents: [testAgent],
      agentName: "COALESCE-AGENT",
      task: "short task",
    });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe("part one — part two — part three\n");
  });

  it("appends the signal line with a newline separator when stderr already has content", async () => {
    // The close-by-signal append site keeps the old
    // `(stderr.trim() ? "\n" : "")` prefix semantics on the joined text.
    spawnMockState.behavior = (child) => {
      queueMicrotask(() => {
        child.stderr.emit("data", Buffer.from("output before kill\n"));
        child.emit("close", null, "SIGTERM");
      });
    };
    const result = await runAgent({
      ...baseOpts,
      agents: [testAgent],
      agentName: "COALESCE-AGENT",
      task: "short task",
    });
    expect(result.exitCode).toBe(143);
    expect(result.stderr).toBe(
      "output before kill\n\nProcess killed by signal SIGTERM.",
    );
  });

  it("appends the signal line WITHOUT a leading newline when stderr is empty", async () => {
    // …and the same prefix logic on the empty side (no "\n" prepended when
    // the joined text trims to nothing).
    spawnMockState.behavior = (child) => {
      queueMicrotask(() => {
        child.emit("close", null, "SIGTERM");
      });
    };
    const result = await runAgent({
      ...baseOpts,
      agents: [testAgent],
      agentName: "COALESCE-AGENT",
      task: "short task",
    });
    expect(result.exitCode).toBe(143);
    expect(result.stderr).toBe("Process killed by signal SIGTERM.");
  });
});

// ---------------------------------------------------------------------------
// buildPiArgs — the --session / --no-session matrix (transcript sidecar)
// ---------------------------------------------------------------------------
describe("buildPiArgs", () => {
  const agent = {
    name: "ARG-AGENT",
    description: "test",
    systemPrompt: "",
    source: "user" as const,
    filePath: "/tmp/arg-agent.md",
  };

  it("spawn mode without a transcript sidecar -> --no-session (throwaway child)", () => {
    const args = buildPiArgs(agent, null, "Task: t", "spawn", null, null);
    expect(args).toContain("--no-session");
    expect(args).not.toContain("--session");
  });

  it("spawn mode with a transcript sidecar -> --session <path> (fresh sidecar session, no --no-session)", () => {
    const sidecar = "/h/.little-coder/delegations/s1/ARG-AGENT-123.jsonl";
    const args = buildPiArgs(agent, null, "Task: t", "spawn", null, sidecar);
    expect(args).not.toContain("--no-session");
    const i = args.indexOf("--session");
    expect(i).toBeGreaterThan(-1);
    expect(args[i + 1]).toBe(sidecar);
  });

  it("fork mode is unchanged -> --session <forkSessionPath>", () => {
    const args = buildPiArgs(
      agent,
      null,
      "Task: t",
      "fork",
      "/tmp/fork-session.jsonl",
      null,
    );
    expect(args).not.toContain("--no-session");
    const i = args.indexOf("--session");
    expect(args[i + 1]).toBe("/tmp/fork-session.jsonl");
  });

  it("a transcriptPath is ignored in fork mode (the fork snapshot wins)", () => {
    const args = buildPiArgs(
      agent,
      null,
      "Task: t",
      "fork",
      "/tmp/fork-session.jsonl",
      "/tmp/transcript.jsonl",
    );
    const i = args.indexOf("--session");
    expect(args[i + 1]).toBe("/tmp/fork-session.jsonl");
    expect(args).not.toContain("/tmp/transcript.jsonl");
  });
});

describe("transcriptRetryPath", () => {
  it("replaces the .jsonl extension with -r<N>.jsonl", () => {
    expect(transcriptRetryPath("/d/x.jsonl", 2)).toBe("/d/x-r2.jsonl");
    expect(transcriptRetryPath("/d/x.jsonl", 11)).toBe("/d/x-r11.jsonl");
  });

  it("appends the suffix when the base has no .jsonl extension", () => {
    expect(transcriptRetryPath("/d/x", 2)).toBe("/d/x-r2.jsonl");
  });
});

describe("spawnTranscriptStartAttempt", () => {
  // Real temp dirs: the helper's contract is about what is ACTUALLY on
  // disk — a cross-run re-spawn (e.g. /pipeline-resume) scans the sidecar
  // paths the crashed run's attempts already wrote.
  let tmp: string;
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lc-startattempt-"));
  });
  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const base = () => path.join(tmp, "run-1-PLAN.jsonl");
  const attemptPath = (n: number) =>
    n === 1 ? base() : transcriptRetryPath(base(), n);

  it("returns 1 when the base sidecar is free (fresh run — unchanged behavior)", () => {
    expect(spawnTranscriptStartAttempt(base())).toBe(1);
  });

  it("returns 2 when the base sidecar already exists (the crashed run's attempt-1 transcript)", () => {
    fs.writeFileSync(base(), '{"type":"header"}\n');
    expect(spawnTranscriptStartAttempt(base())).toBe(2);
  });

  it("advances past EVERY existing sidecar (a dead run's base + its own -r2/-r3 retries)", () => {
    for (const n of [1, 2, 3]) fs.writeFileSync(attemptPath(n), "{}\n");
    expect(spawnTranscriptStartAttempt(base())).toBe(4);
  });

  it("returns the first FREE suffix after a contiguous existing prefix", () => {
    fs.writeFileSync(attemptPath(1), "{}\n");
    fs.writeFileSync(attemptPath(2), "{}\n");
    expect(spawnTranscriptStartAttempt(base())).toBe(3);
  });
});

// ---------------------------------------------------------------------------
// runAgent transcript sidecar (spawn mode): the caller-owned file must
// survive the runner's finally-cleanup while the *TmpDir locals are still
// removed, and the LAST attempt's actual path lands on the result.
// ---------------------------------------------------------------------------
describe("runAgent transcript sidecar (spawn mode)", () => {
  const baseOpts = {
    cwd: process.cwd(),
    delegationMode: "spawn" as const,
    parentDepth: 0,
    parentAgentStack: [] as string[],
    maxDepth: 3,
    preventCycles: true,
    makeDetails: (results: SingleResult[]) => ({
      mode: "single" as const,
      delegationMode: "spawn" as const,
      projectAgentsDir: null,
      results,
    }),
  };
  const testAgent = {
    name: "SIDECAR-AGENT",
    description: "test",
    systemPrompt: "",
    source: "user" as const,
    filePath: "/tmp/sidecar-agent.md",
  };

  beforeEach(() => {
    acquireSlotMock.mockReset();
    acquireSlotMock.mockResolvedValue({ ok: true, slotId: "sidecar-slot" });
    releaseSlotMock.mockReset();
    releaseSlotMock.mockResolvedValue(undefined);
    startedSubprocesses.length = 0;
  });

  it("spawns the child with --session <transcriptPath> and returns the sidecar path on the result", async () => {
    const sidecar = "/h/.little-coder/delegations/s1/SIDECAR-AGENT-run.jsonl";
    const result = await runAgent({
      ...baseOpts,
      agents: [testAgent],
      agentName: "SIDECAR-AGENT",
      task: "short task",
      transcriptPath: sidecar,
    });
    expect(result.exitCode).toBe(0);
    expect(result.transcriptPath).toBe(sidecar);
    const args = startedSubprocesses[0].args;
    expect(args).not.toContain("--no-session");
    const i = args.indexOf("--session");
    expect(args[i + 1]).toBe(sidecar);
  });

  it("transient-retry respawn spawns a FRESH sidecar (<base>-r2.jsonl) and returns the LAST attempt's path", async () => {
    // End-to-end 2-attempt retry through runAgent: attempt 1's child emits a
    // transient 503 (the observed shape: exit 0, error only in the final
    // assistant turn's stopReason/errorMessage), the runner backs off and
    // respawns at <base>-r2.jsonl, and attempt 2 succeeds. Fake timers drive
    // the (real) ~30 s backoff — the same seam the plannotator handshake
    // tests use for long waits.
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lc-sidecar-"));
    const sidecar = path.join(tmp, "sess", "SIDECAR-AGENT-run.jsonl");
    fs.mkdirSync(path.dirname(sidecar), { recursive: true });
    vi.useFakeTimers();
    try {
      let spawn = 0;
      spawnMockState.behavior = (child) => {
        spawn += 1;
        const lines =
          spawn === 1
            ? [
                JSON.stringify({
                  type: "message_end",
                  message: {
                    role: "assistant",
                    model: "sidecar-test",
                    stopReason: "error",
                    errorMessage: "503 service unavailable",
                    content: [],
                  },
                }),
                JSON.stringify({ type: "agent_end" }),
              ]
            : [
                JSON.stringify({
                  type: "message_end",
                  message: {
                    role: "assistant",
                    model: "sidecar-test",
                    content: [{ type: "text", text: "done" }],
                  },
                }),
                JSON.stringify({ type: "agent_end" }),
              ];
        // Emit + close deferred to a microtask: startSubprocess returns
        // before the runner attaches its stdout/close listeners.
        queueMicrotask(() => {
          for (const l of lines)
            child.stdout.emit("data", Buffer.from(`${l}\n`));
          child.emit("close", 0, null);
        });
      };
      const pending = runAgent({
        ...baseOpts,
        agents: [testAgent],
        agentName: "SIDECAR-AGENT",
        task: "short task",
        transcriptPath: sidecar,
      });
      // Cover the attempt-1 backoff (base 30 s ±25% jitter = at most 37.5 s),
      // which flushes the attempt-2 close microtask on the way through.
      await vi.advanceTimersByTimeAsync(40_000);
      const result = await pending;
      // The child spawned exactly twice, in order: attempt 1 at the base
      // sidecar, the transient-retry respawn at the FRESH <base>-r2.jsonl.
      expect(startedSubprocesses).toHaveLength(2);
      const sessionArg = (args: string[]) => {
        expect(args).not.toContain("--no-session");
        const i = args.indexOf("--session");
        expect(i).toBeGreaterThan(-1);
        return args[i + 1];
      };
      expect(sessionArg(startedSubprocesses[0].args)).toBe(sidecar);
      const retry = `${sidecar.slice(0, -".jsonl".length)}-r2.jsonl`;
      expect(sessionArg(startedSubprocesses[1].args)).toBe(retry);
      // The final result is the attempt-2 SUCCESS (no exhausted-retry
      // annotation), carrying the LAST attempt's actual path.
      expect(result.exitCode).toBe(0);
      expect(result.stopReason).not.toBe("error");
      expect(result.errorMessage).toBeUndefined();
      expect(result.transcriptPath).toBe(retry);
    } finally {
      spawnMockState.behavior = undefined;
      vi.useRealTimers();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("cross-run re-spawn: an EXISTING base sidecar (the crashed run's transcript) is never --session-ed — the child gets a FRESH -r2 path", async () => {
    // /pipeline-resume re-runs a failed phase through a NEW runAgent call:
    // attemptNo resets to 1, but the ledger's base sidecar path is
    // deterministic per run+phase, and the dead attempt already wrote its
    // transcript at the base. --session-ing that existing file would make
    // the child RESUME the dead attempt's transcript as its context
    // (duplicated task, poisoned context). The runner must start at the
    // first free -r<N> suffix instead.
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lc-sidecar-"));
    const sidecar = path.join(tmp, "sess", "SIDECAR-AGENT-run.jsonl");
    fs.mkdirSync(path.dirname(sidecar), { recursive: true });
    fs.writeFileSync(sidecar, '{"type":"header"}\n'); // the dead attempt
    try {
      const result = await runAgent({
        ...baseOpts,
        agents: [testAgent],
        agentName: "SIDECAR-AGENT",
        task: "short task",
        transcriptPath: sidecar,
      });
      expect(result.exitCode).toBe(0);
      const fresh = `${sidecar.slice(0, -".jsonl".length)}-r2.jsonl`;
      const args = startedSubprocesses[0].args;
      const i = args.indexOf("--session");
      expect(args[i + 1]).toBe(fresh); // NOT the existing base
      expect(result.transcriptPath).toBe(fresh);
      // The dead attempt's transcript is retained, untouched.
      expect(fs.readFileSync(sidecar, "utf-8")).toBe('{"type":"header"}\n');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("cross-run re-spawn advances past EVERY existing sidecar (a dead run's base + its own -r2 retry)", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lc-sidecar-"));
    const sidecar = path.join(tmp, "sess", "SIDECAR-AGENT-run.jsonl");
    fs.mkdirSync(path.dirname(sidecar), { recursive: true });
    fs.writeFileSync(sidecar, "{}\n");
    fs.writeFileSync(`${sidecar.slice(0, -".jsonl".length)}-r2.jsonl`, "{}\n");
    try {
      const result = await runAgent({
        ...baseOpts,
        agents: [testAgent],
        agentName: "SIDECAR-AGENT",
        task: "short task",
        transcriptPath: sidecar,
      });
      expect(result.exitCode).toBe(0);
      const fresh = `${sidecar.slice(0, -".jsonl".length)}-r3.jsonl`;
      const args = startedSubprocesses[0].args;
      const i = args.indexOf("--session");
      expect(args[i + 1]).toBe(fresh);
      expect(result.transcriptPath).toBe(fresh);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("fork mode is exempt: an EXISTING fork source session is --session-ed as-is (even next to an existing spawn sidecar)", async () => {
    // The cross-run fresh-path advancement applies to a SPAWN child's own
    // sidecar only. A fork child's --session IS the fork source transcript
    // (resumed as context BY DESIGN) — and that path always exists at
    // spawn time (runAgent just wrote the snapshot). Even with a
    // pre-existing spawn sidecar that WOULD trigger the advancement in
    // spawn mode, fork mode must pass the fork snapshot path unchanged.
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lc-sidecar-"));
    const existingSidecar = path.join(tmp, "sess", "SIDECAR-AGENT-run.jsonl");
    fs.mkdirSync(path.dirname(existingSidecar), { recursive: true });
    fs.writeFileSync(existingSidecar, '{"type":"header"}\n');
    let sessionArgAtSpawn: string | undefined;
    let sessionArgExistedAtSpawn: boolean | undefined;
    spawnMockState.behavior = (child) => {
      const args = startedSubprocesses[startedSubprocesses.length - 1].args;
      const i = args.indexOf("--session");
      sessionArgAtSpawn = args[i + 1];
      sessionArgExistedAtSpawn = fs.existsSync(sessionArgAtSpawn);
      queueMicrotask(() => child.emit("close", 0, null));
    };
    try {
      const result = await runAgent({
        ...baseOpts,
        agents: [testAgent],
        agentName: "SIDECAR-AGENT",
        task: "short task",
        delegationMode: "fork",
        forkSessionSnapshotJsonl: '{"type":"header","id":"fork-src"}\n',
        transcriptPath: existingSidecar,
      });
      expect(result.exitCode).toBe(0);
      expect(sessionArgAtSpawn).toBeTruthy();
      // The fork snapshot (a fresh temp file), NOT the existing sidecar
      // and NOT an advanced -r<N> sidecar path.
      expect(sessionArgAtSpawn).not.toBe(existingSidecar);
      expect(sessionArgAtSpawn ?? "").not.toContain("-r2.jsonl");
      // ...and it EXISTED at spawn time — exactly the existing-path resume
      // the spawn-sidecar advancement forbids, which fork mode keeps on
      // purpose.
      expect(sessionArgExistedAtSpawn).toBe(true);
    } finally {
      spawnMockState.behavior = undefined;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("no transcriptPath -> --no-session and no result.transcriptPath (default spawn behavior)", async () => {
    const result = await runAgent({
      ...baseOpts,
      agents: [testAgent],
      agentName: "SIDECAR-AGENT",
      task: "short task",
    });
    expect(result.exitCode).toBe(0);
    expect(result.transcriptPath).toBeUndefined();
    expect(startedSubprocesses[0].args).toContain("--no-session");
  });

  it("finally-cleanup: the sidecar file survives while the task temp dir is still removed", async () => {
    // The mock child writes one header line to its OWN --session path
    // (standing in for the child's partial transcript). The pre-created-
    // base trick is no longer available: the runner now advances past an
    // existing base sidecar, so a pre-created file would land the child on
    // the -r2 path instead. The runner must NOT delete the child-written
    // sidecar (it is caller-owned, not a *TmpDir local), while the @file
    // task temp dir (the oversized task guarantees one is created) must
    // still be cleaned.
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lc-sidecar-"));
    const sidecar = path.join(tmp, "sess", "SIDECAR-AGENT-run.jsonl");
    fs.mkdirSync(path.dirname(sidecar), { recursive: true });
    spawnMockState.behavior = (child) => {
      const args = startedSubprocesses[startedSubprocesses.length - 1].args;
      const i = args.indexOf("--session");
      fs.writeFileSync(args[i + 1], '{"type":"header"}\n');
      queueMicrotask(() => child.emit("close", 0, null));
    };
    const before = new Set(
      fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith("pi-subagent-")),
    );
    try {
      const result = await runAgent({
        ...baseOpts,
        agents: [testAgent],
        agentName: "SIDECAR-AGENT",
        task: "x".repeat(TASK_INLINE_MAX_BYTES + 1), // over budget -> @file temp dir
        transcriptPath: sidecar,
      });
      expect(result.exitCode).toBe(0);
      expect(result.transcriptPath).toBe(sidecar);
      // The caller-owned sidecar survived the finally cleanup.
      expect(fs.existsSync(sidecar)).toBe(true);
      // No leaked task temp dir: every pi-subagent-* dir present after was
      // present before.
      const after = fs
        .readdirSync(os.tmpdir())
        .filter((n) => n.startsWith("pi-subagent-"));
      for (const d of after) expect(before.has(d)).toBe(true);
    } finally {
      spawnMockState.behavior = undefined;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
