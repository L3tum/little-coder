import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import {
  buildPiArgs,
  foldAgentPromptIntoTask,
  isTransientRemoteFailure,
  mapConcurrent,
  resolveChildAgentsMdPath,
  resolveTaskArg,
  runAgent,
  sleepAbortable,
  spawnTranscriptStartAttempt,
  SUBAGENT_MAX_ATTEMPTS,
  SUBAGENT_STDERR_MAX_BYTES,
  SUBAGENT_STDERR_MAX_CHARS,
  SUBAGENT_STDOUT_MAX_BYTES,
  SUBAGENT_RETRY_BASE_BACKOFF_MS,
  SUBAGENT_RETRY_JITTER,
  TASK_INLINE_MAX_BYTES,
  transcriptRetryPath,
  withTransientRetry,
  writeTaskToTempFile,
  computeRetryBackoffMs,
  DEFAULT_SUBAGENT_MAX_TURNS,
} from "../_shared/delegation/runner.js";
import {
  emptyUsage,
  isResultError,
  type SingleResult,
} from "../_shared/delegation/types.js";
import { defaultOldSpaceMb } from "../_shared/process-policy.mjs";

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
    // runner.ts re-exports the canonical helper from this module.
    sleepAbortable: real.sleepAbortable,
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
    SUBAGENT_SLOT_PARENT_ENV: real.SUBAGENT_SLOT_PARENT_ENV,
  };
});

// Backpressure seam: the tests drive little_coder.max_queued_subagents
// directly. The closure indirection keeps the hoisted mock factory out of
// the const's TDZ (the factory runs before the const is initialized).
const maxQueuedSubagentsMock = vi.fn((): number => 64);
vi.mock("../_shared/delegation/settings.js", async (importOriginal) => {
  const real =
    await importOriginal<typeof import("../_shared/delegation/settings.js")>();
  return {
    ...real,
    getMaxQueuedSubagents: () => maxQueuedSubagentsMock(),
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
  SUBAGENT_SLOT_PARENT_ENV,
} from "../_shared/concurrency.mjs";
const acquireSlotMock = vi.mocked(acquireSlot);
const releaseSlotMock = vi.mocked(releaseSlot);
const borrowSlotMock = vi.mocked(borrowSlot);
const unborrowSlotMock = vi.mocked(unborrowSlot);
const getProcessSlotIdMock = vi.mocked(getProcessSlotId);
const isSlotLendableMock = vi.mocked(isSlotLendable);

/** Decode the same UTF-8 suffix window used by the runner's stderr ring. */
function utf8Tail(text: string, maxBytes: number): string {
  const bytes = Buffer.from(text, "utf8");
  const tail = bytes.subarray(Math.max(0, bytes.length - maxBytes));
  let start = 0;
  while (start < tail.length && (tail[start] & 0xc0) === 0x80) start++;
  return tail.toString("utf8", start);
}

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

  it("routes inline when the FULL message is exactly at the threshold", () => {
    // Routing keys on the full message that goes on argv (`Task: ` prefix
    // included), so the largest inline TASK body is threshold - 6.
    const task = "a".repeat(TASK_INLINE_MAX_BYTES - 6);
    const { dir, arg } = resolveTaskArg("TEST-AGENT", task);
    expect(dir).toBeNull();
    expect(arg).toBe(`Task: ${task}`);
  });

  it("routes to a temp file when the FULL message is one byte over the threshold", () => {
    const task = "a".repeat(TASK_INLINE_MAX_BYTES - 5);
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
// foldAgentPromptIntoTask — the fork-mode "alternative" prompt mode: the
// agent's prompt goes into the task USER MESSAGE (between the forked parent
// context and the task), not into a --append-system-prompt system rewrite.
// ---------------------------------------------------------------------------
describe("foldAgentPromptIntoTask", () => {
  it("no prompt (spawn path) -> plain 'Task: <task>'", () => {
    expect(foldAgentPromptIntoTask("do the thing")).toBe("Task: do the thing");
    expect(foldAgentPromptIntoTask("do the thing", null)).toBe(
      "Task: do the thing",
    );
    expect(foldAgentPromptIntoTask("do the thing", "   ")).toBe(
      "Task: do the thing",
    );
  });

  it("fork prompt is placed between the (implicit) parent context and the task", () => {
    expect(
      foldAgentPromptIntoTask("do the thing", "## EXECUTION\nBe pragmatic."),
    ).toBe("## EXECUTION\nBe pragmatic.\n\n---\n\nTask: do the thing");
  });

  it("trims the prompt's surrounding whitespace", () => {
    expect(foldAgentPromptIntoTask("t", "\n## ROLE\n\n")).toBe(
      "## ROLE\n\n---\n\nTask: t",
    );
  });
});

describe("resolveTaskArg — fork-mode folded prompt routing", () => {
  it("folds the prompt for fork mode and stays inline when under the byte budget", () => {
    const { dir, arg } = resolveTaskArg(
      "TEST-AGENT",
      "short task",
      "## ROLE\nact",
    );
    expect(dir).toBeNull();
    expect(arg).toBe("## ROLE\nact\n\n---\n\nTask: short task");
  });

  it("a small task with a LARGE fork prompt routes to a temp file (budget measured on the folded message)", () => {
    const prompt = "p".repeat(TASK_INLINE_MAX_BYTES); // alone already over budget
    const { dir, arg } = resolveTaskArg("TEST-AGENT", "short task", prompt);
    try {
      expect(dir).not.toBeNull();
      expect(arg.startsWith("@")).toBe(true);
      const content = fs.readFileSync(arg.slice(1), "utf-8");
      expect(content).toBe(`${prompt}\n\n---\n\nTask: short task`);
    } finally {
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("spawn mode (no prompt arg) is unchanged: budget still measured on the full message", () => {
    const task = "a".repeat(TASK_INLINE_MAX_BYTES - 6);
    expect(resolveTaskArg("TEST-AGENT", task).arg).toBe(`Task: ${task}`);
  });
});

// ---------------------------------------------------------------------------
// writeTaskToTempFile — file layout, permissions, name sanitization
// ---------------------------------------------------------------------------

describe("writeTaskToTempFile", () => {
  it("creates a 0600 file with the exact task message in a 0700 mkdtemp dir", () => {
    const agent = "TEST-AGENT";
    const task = "some task content";
    // The caller passes the FULL task message (what the inline path would put
    // on argv, `Task: <task>`), so the @file content matches it exactly.
    const message = `Task: ${task}`;
    const { dir, filePath } = writeTaskToTempFile(agent, message);
    try {
      expect(dir).toContain("pi-subagent-");
      expect(filePath).toContain("task-TEST-AGENT-");
      expect(filePath.endsWith(".md")).toBe(true);

      // File content is the full task message, verbatim (matches the inline
      // format byte-for-byte).
      const content = fs.readFileSync(filePath, "utf-8");
      expect(content).toBe(message);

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
    releaseSlotMock.mockResolvedValue(undefined as any);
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
    maxQueuedSubagentsMock.mockReset();
    maxQueuedSubagentsMock.mockReturnValue(64);
    delete process.env[SUBAGENT_SLOT_ENV];
    delete process.env[SUBAGENT_SLOT_PARENT_ENV];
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

  it("injects a finite default turn cap and preserves an explicit override", async () => {
    const previous = process.env.LITTLE_CODER_MAX_TURNS;
    try {
      delete process.env.LITTLE_CODER_MAX_TURNS;
      await runAgent({
        ...baseOpts,
        agents: [testAgent],
        agentName: "GATE-AGENT",
        task: "short task",
      });
      expect(startedSubprocesses[0].env?.LITTLE_CODER_MAX_TURNS).toBe(
        String(DEFAULT_SUBAGENT_MAX_TURNS),
      );

      process.env.LITTLE_CODER_MAX_TURNS = "0";
      await runAgent({
        ...baseOpts,
        agents: [testAgent],
        agentName: "GATE-AGENT",
        task: "short task",
      });
      expect(startedSubprocesses[1].env?.LITTLE_CODER_MAX_TURNS).toBe("0");
    } finally {
      if (previous === undefined) {
        delete process.env.LITTLE_CODER_MAX_TURNS;
      } else {
        process.env.LITTLE_CODER_MAX_TURNS = previous;
      }
    }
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

  it("queue-wait expiry (onTimeout fail): refuses — no spawn, nothing held", async () => {
    // Subagent waits are fail-type, never degrade-type: N » cap waiters
    // must not all "run anyway" past the cap at the same deadline (the
    // uncounted stampede = OOM). The expired slot result is a refusal.
    acquireSlotMock.mockResolvedValue({
      ok: true,
      slotId: null,
      expired: true,
      waitedMs: 600_000,
      count: 4,
    });
    const result = await runAgent({
      ...baseOpts,
      agents: [testAgent],
      agentName: "GATE-AGENT",
      task: "short task",
    });
    expect(result.stopReason).toBe("error");
    expect(result.errorMessage).toContain("Concurrency queue wait expired");
    expect(result.errorMessage).toContain("~600s");
    expect(result.errorMessage).toContain("4 slots still busy");
    expect(result.errorMessage).toContain("concurrency_queue_max_wait_ms");
    expect(startedSubprocesses).toHaveLength(0);
    expect(releaseSlotMock).not.toHaveBeenCalled();
    // the wait itself is armed as fail-type
    expect(acquireSlotMock.mock.calls[0][0]).toEqual(
      expect.objectContaining({ onTimeout: "fail" }),
    );
  });

  it("backpressure: past the in-process cap, runAgent is refused before queuing", async () => {
    // little_coder.max_queued_subagents = 1: while one run is mid-flight
    // (queued in the slot wait), a second call fails FAST — no prep, no
    // acquire, no spawn. When the first finishes, admission reopens.
    maxQueuedSubagentsMock.mockReturnValue(1);
    let releaseFirst!: (v: { ok: true; slotId: string }) => void;
    acquireSlotMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseFirst = resolve;
        }),
    );
    const first = runAgent({
      ...baseOpts,
      agents: [testAgent],
      agentName: "GATE-AGENT",
      task: "t1",
    });
    await new Promise((r) => setTimeout(r, 5));
    expect(acquireSlotMock).toHaveBeenCalledTimes(1);
    const second = await runAgent({
      ...baseOpts,
      agents: [testAgent],
      agentName: "GATE-AGENT",
      task: "t2",
    });
    expect(second.stopReason).toBe("error");
    expect(second.errorMessage).toContain(
      "Too many subagent runs are already active",
    );
    expect(second.errorMessage).toContain("max_queued_subagents");
    expect(acquireSlotMock).toHaveBeenCalledTimes(1); // refused BEFORE the queue
    expect(startedSubprocesses).toHaveLength(0);
    releaseFirst({ ok: true, slotId: "gate-slot" });
    const firstResult = await first;
    expect(firstResult.exitCode).toBe(0);
    // capacity freed → the next call runs normally
    const third = await runAgent({
      ...baseOpts,
      agents: [testAgent],
      agentName: "GATE-AGENT",
      task: "t3",
    });
    expect(third.exitCode).toBe(0);
    // two children total: the first run's (after its slot resolved) and the
    // third's — the refused second call never spawned anything.
    expect(startedSubprocesses).toHaveLength(2);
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

  it("hands off an inherited parent loan even when the slot is not lendable", async () => {
    process.env.LITTLE_CODER_SUBAGENT = "1";
    process.env[SUBAGENT_SLOT_ENV] = "chain-slot";
    process.env[SUBAGENT_SLOT_PARENT_ENV] = "12345";
    getProcessSlotIdMock.mockReturnValue(null);
    // The inherited slot is already on loan to its parent. The runner must
    // still attempt the atomic handoff rather than skipping straight to the
    // global acquire queue.
    isSlotLendableMock.mockReturnValue(false);
    borrowSlotMock.mockResolvedValue({ ok: true, borrowed: true });

    const result = await runAgent({
      ...baseOpts,
      agents: [testAgent],
      agentName: "GATE-AGENT",
      task: "short task",
    });

    expect(result.exitCode).toBe(0);
    expect(borrowSlotMock).toHaveBeenCalledWith(
      "chain-slot",
      process.pid,
      12345,
    );
    expect(isSlotLendableMock).not.toHaveBeenCalled();
    expect(acquireSlotMock).not.toHaveBeenCalled();
    expect(startedSubprocesses[0].env?.[SUBAGENT_SLOT_ENV]).toBe("chain-slot");
    expect(startedSubprocesses[0].env?.[SUBAGENT_SLOT_PARENT_ENV]).toBe(
      String(process.pid),
    );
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
// runAgent — child system-prompt composition (END-TO-END argv assertions):
//   AGENTS.md (both modes): the child keeps the PARENT's AGENTS.md while it
//          works in the parent's cwd (same project), and gets its own
//          <childCwd>/AGENTS.md in a different cwd — the launcher's dedupe
//          guard applies in both cases.
//   spawn: AGENTS.md (if any) is appended BEFORE the per-agent prompt.
//   fork:  NO --append-system-prompt for the agent prompt (folded into the
//          task message instead — the "alternative" prompt mode).
// ---------------------------------------------------------------------------
describe("runAgent child system-prompt composition", () => {
  let tmp: string;
  const agentWithPrompt = {
    name: "PROMPT-AGENT",
    description: "test",
    systemPrompt: "## PROMPT ROLE\nact fast",
    source: "user" as const,
    filePath: "/tmp/prompt-agent.md",
  };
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
  const appendsOf = (args: string[]): string[] => {
    const out: string[] = [];
    for (let i = 0; i < args.length - 1; i++) {
      if (args[i] === "--append-system-prompt") out.push(args[i + 1]);
    }
    return out;
  };

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lc-childsysprompt-"));
    startedSubprocesses.length = 0;
    acquireSlotMock.mockReset();
    acquireSlotMock.mockResolvedValue({ ok: true, slotId: "gate-slot" });
    releaseSlotMock.mockReset();
    releaseSlotMock.mockResolvedValue(undefined as any);
    getProcessSlotIdMock.mockReset();
    getProcessSlotIdMock.mockReturnValue(null);
    borrowSlotMock.mockReset();
    borrowSlotMock.mockResolvedValue({ ok: true, borrowed: false });
    unborrowSlotMock.mockReset();
  });
  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("spawn: child cwd with an AGENTS.md gets it appended BEFORE the per-agent prompt", async () => {
    const childCwd = path.join(tmp, "child-proj");
    fs.mkdirSync(childCwd);
    fs.writeFileSync(path.join(childCwd, "AGENTS.md"), "project rules\n");

    const result = await runAgent({
      ...baseOpts,
      agents: [agentWithPrompt],
      agentName: "PROMPT-AGENT",
      task: "short task",
      taskCwd: childCwd,
    });
    expect(result.exitCode).toBe(0);
    expect(startedSubprocesses).toHaveLength(1);
    const appends = appendsOf(startedSubprocesses[0].args);
    // [child AGENTS.md, agent prompt] — the launcher's parent order.
    expect(appends[0]).toBe(path.join(childCwd, "AGENTS.md"));
    expect(appends).toHaveLength(2);
    // The task message is plain in spawn mode (prompt is on the system prompt).
    expect(
      startedSubprocesses[0].args[startedSubprocesses[0].args.length - 1],
    ).toBe("Task: short task");
  });

  it("spawn: child cwd without an AGENTS.md gets none (no phantom project context)", async () => {
    const childCwd = path.join(tmp, "bare-child");
    fs.mkdirSync(childCwd);

    const result = await runAgent({
      ...baseOpts,
      agents: [agentWithPrompt],
      agentName: "PROMPT-AGENT",
      task: "short task",
      taskCwd: childCwd,
    });
    expect(result.exitCode).toBe(0);
    const appends = appendsOf(startedSubprocesses[0].args);
    // Only the per-agent prompt — the missing AGENTS.md is not invented.
    expect(appends).toHaveLength(1);
    expect(appends[0]).toContain("PROMPT-AGENT"); // the prompt temp file
  });

  it("fork in the SAME cwd: the PARENT's AGENTS.md is appended (same project), agent prompt folded into the task message", async () => {
    // taskCwd unset -> childCwd = cwd = process.cwd() = parent cwd (the repo
    // root, which HAS an AGENTS.md). Same project -> the child keeps the
    // parent's AGENTS.md in its (rebuilt) system prompt.
    const result = await runAgent({
      ...baseOpts,
      agents: [agentWithPrompt],
      agentName: "PROMPT-AGENT",
      task: "follow up on the last finding",
      delegationMode: "fork",
      forkSessionSnapshotJsonl: '{"type":"header","sessionId":"test"}\n',
    });
    expect(result.exitCode).toBe(0);
    expect(startedSubprocesses).toHaveLength(1);
    const args = startedSubprocesses[0].args;
    // The only --append-system-prompt is the parent's project AGENTS.md.
    const appends: string[] = [];
    for (let i = 0; i < args.length - 1; i++) {
      if (args[i] === "--append-system-prompt") appends.push(args[i + 1]);
    }
    expect(appends).toEqual([path.join(process.cwd(), "AGENTS.md")]);
    // No per-agent system-prompt rewrite: the agent prompt rides the task
    // message, between the forked context and the task.
    expect(args).not.toContain("PROMPT-AGENT.md");
    // The fork snapshot session is still loaded.
    const i = args.indexOf("--session");
    expect(i).toBeGreaterThan(-1);
    expect(args[i + 1]).toMatch(/fork-PROMPT-AGENT\.jsonl$/);
    // The agent prompt rides the task message, between context and task.
    expect(args[args.length - 1]).toBe(
      "## PROMPT ROLE\nact fast\n\n---\n\nTask: follow up on the last finding",
    );
  });

  it("fork in a DIFFERENT cwd: that cwd's AGENTS.md IS appended, agent prompt still folded into the task", async () => {
    const otherCwd = path.join(tmp, "other-proj");
    fs.mkdirSync(otherCwd);
    fs.writeFileSync(path.join(otherCwd, "AGENTS.md"), "other rules\n");

    const result = await runAgent({
      ...baseOpts,
      agents: [agentWithPrompt],
      agentName: "PROMPT-AGENT",
      task: "do it over here",
      delegationMode: "fork",
      taskCwd: otherCwd,
      forkSessionSnapshotJsonl: '{"type":"header","sessionId":"test"}\n',
    });
    expect(result.exitCode).toBe(0);
    const args = startedSubprocesses[0].args;
    const appends = appendsOf(args);
    expect(appends).toEqual([path.join(otherCwd, "AGENTS.md")]);
    expect(args[args.length - 1]).toBe(
      "## PROMPT ROLE\nact fast\n\n---\n\nTask: do it over here",
    );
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
        { role: "assistant", content: [{ type: "text", text: "done" }] } as any,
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
    releaseSlotMock.mockResolvedValue(undefined as any);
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

  it("finishes on agent_settled without waiting for the agent_end grace period", async () => {
    vi.useFakeTimers();
    let pending: ReturnType<typeof runAgent> | undefined;
    let child: any;
    try {
      spawnMockState.behavior = (c) => {
        child = c;
        queueMicrotask(() => {
          child.stdout.emit("data", Buffer.from(`${line(1)}\n`));
          child.stdout.emit(
            "data",
            Buffer.from(`${JSON.stringify({ type: "agent_end" })}\n`),
          );
          child.stdout.emit(
            "data",
            Buffer.from(`${JSON.stringify({ type: "agent_settled" })}\n`),
          );
          // Deliberately never emit close: agent_settled must be enough.
        });
      };

      pending = runAgent({
        ...baseOpts,
        agents: [testAgent],
        agentName: "COALESCE-AGENT",
        task: "short task",
      });
      await vi.advanceTimersByTimeAsync(25);

      // The old path would still be waiting for its 2 s agent_end timer.
      expect(child.kill).toHaveBeenCalledWith("SIGTERM");
      const result = await pending;
      expect(result.exitCode).toBe(0);
    } finally {
      // Also clean up the old implementation when this regression assertion
      // fails: its grace timer is what resolves the pending run.
      await vi.advanceTimersByTimeAsync(2_000);
      if (pending) await pending;
      vi.useRealTimers();
    }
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

  it("bounds stderr to the tail and discards older chunks", async () => {
    // Overflow is exercised across several chunks, including a chunk larger
    // than the whole window. Surrogate pairs also verify code-unit-exact tail
    // trimming. The expected value is the exact suffix of the original stream,
    // not merely a length check.
    const oldChunk = `old-diagnostic-${"🙂".repeat(SUBAGENT_STDERR_MAX_CHARS)}`;
    const recentOne = "recent-one\n".repeat(8);
    const recentTwo = "recent-two\n".repeat(8);
    const fullStream = oldChunk + recentOne + recentTwo;
    spawnMockState.behavior = (child) => {
      queueMicrotask(() => {
        child.stderr.emit("data", Buffer.from(oldChunk));
        child.stderr.emit("data", Buffer.from(recentOne));
        child.stderr.emit("data", Buffer.from(recentTwo));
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
    expect(result.stderr).toBe(utf8Tail(fullStream, SUBAGENT_STDERR_MAX_BYTES));
    expect(result.stderr).not.toContain("old-diagnostic");
    expect(result.stderr).toContain("recent-one");
    expect(result.stderr.endsWith(recentTwo)).toBe(true);
    expect(Buffer.byteLength(result.stderr, "utf8")).toBeLessThanOrEqual(
      SUBAGENT_STDERR_MAX_BYTES,
    );
  });

  it("wraps the stderr ring without losing the newest diagnostics", async () => {
    // Many small chunks force whole-chunk eviction and head wraparound, not
    // just the partial-chunk path used by the oversized-chunk regression above.
    const chunks = Array.from(
      { length: 160 },
      (_, i) => `chunk-${String(i).padStart(3, "0")}-${"z".repeat(1024)}`,
    );
    const recent = "latest-diagnostic\n";
    const fullStream = chunks.join("") + recent;
    spawnMockState.behavior = (child) => {
      queueMicrotask(() => {
        for (const chunk of chunks) {
          child.stderr.emit("data", Buffer.from(chunk));
        }
        child.stderr.emit("data", Buffer.from(recent));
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
    expect(result.stderr).toBe(fullStream.slice(-SUBAGENT_STDERR_MAX_CHARS));
    expect(result.stderr).not.toContain("chunk-000-");
    expect(result.stderr.endsWith(recent)).toBe(true);
  });

  it("retains recent diagnostics and the close signal after stderr overflow", async () => {
    const oldChunk = `old-diagnostic-${"x".repeat(SUBAGENT_STDERR_MAX_CHARS)}`;
    const recent = "recent-diagnostic\n";
    const signalLine = "Process killed by signal SIGTERM.";
    spawnMockState.behavior = (child) => {
      queueMicrotask(() => {
        child.stderr.emit("data", Buffer.from(oldChunk));
        child.stderr.emit("data", Buffer.from(recent));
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
      (oldChunk + recent + `\n${signalLine}`).slice(-SUBAGENT_STDERR_MAX_CHARS),
    );
    expect(result.stderr).toContain(recent);
    expect(result.stderr.endsWith(signalLine)).toBe(true);
    expect(result.stderr).not.toContain("old-diagnostic");
    expect(result.stderr.length).toBeLessThanOrEqual(SUBAGENT_STDERR_MAX_CHARS);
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

  it("assembles stdout JSONL across chunks and split UTF-8 sequences", async () => {
    const text = "before 🙂 and € after";
    const bytes = Buffer.from(
      JSON.stringify({
        type: "message_end",
        message: {
          role: "assistant",
          content: [{ type: "text", text }],
        },
      }) + "\n",
      "utf8",
    );
    const emojiAt = bytes.indexOf(Buffer.from("🙂", "utf8"));
    const euroAt = bytes.indexOf(Buffer.from("€", "utf8"));
    expect(emojiAt).toBeGreaterThan(0);
    expect(euroAt).toBeGreaterThan(emojiAt);
    spawnMockState.behavior = (child) => {
      queueMicrotask(() => {
        // Cut inside both multibyte sequences and at JSON token boundaries.
        child.stdout.emit("data", bytes.subarray(0, emojiAt + 1));
        child.stdout.emit("data", bytes.subarray(emojiAt + 1, euroAt + 1));
        child.stdout.emit("data", bytes.subarray(euroAt + 1));
        child.emit("close", 0, null);
      });
    };
    const result = await runAgent({
      ...baseOpts,
      agents: [testAgent],
      agentName: "COALESCE-AGENT",
      task: "short task",
    });
    expect(result.messages).toHaveLength(1);
    expect((result.messages[0].content as any[])[0].text).toBe(text);
  });

  it("bounds an oversized unterminated stdout line and resumes at the next line", async () => {
    const oversized = Buffer.from(
      JSON.stringify({
        type: "message_end",
        message: {
          role: "assistant",
          content: [
            { type: "text", text: "x".repeat(SUBAGENT_STDOUT_MAX_BYTES) },
          ],
        },
      }),
      "utf8",
    );
    const firstCut = SUBAGENT_STDOUT_MAX_BYTES + 1;
    expect(oversized.length).toBeGreaterThan(firstCut);
    const following = `${JSON.stringify({
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "after overflow" }],
      },
    })}\n`;
    spawnMockState.behavior = (child) => {
      queueMicrotask(() => {
        child.stdout.emit("data", oversized.subarray(0, firstCut));
        child.stdout.emit(
          "data",
          Buffer.concat([
            oversized.subarray(firstCut),
            Buffer.from(`\n${following}`, "utf8"),
          ]),
        );
        child.emit("close", 0, null);
      });
    };
    const result = await runAgent({
      ...baseOpts,
      agents: [testAgent],
      agentName: "COALESCE-AGENT",
      task: "short task",
    });
    expect(result.messages).toHaveLength(1);
    expect((result.messages[0].content as any[])[0].text).toBe(
      "after overflow",
    );
  });

  it("streams a near-cap stdout record through many small fragments", async () => {
    const text = `${"x".repeat(SUBAGENT_STDOUT_MAX_BYTES - 8192)}🙂€end`;
    const record = Buffer.from(
      `${JSON.stringify({
        type: "message_end",
        message: {
          role: "assistant",
          content: [{ type: "text", text }],
        },
      })}\n`,
      "utf8",
    );
    const chunkSize = 997;
    expect(record.length).toBeLessThanOrEqual(SUBAGENT_STDOUT_MAX_BYTES);
    expect(record.length).toBeGreaterThan(chunkSize * 100);
    spawnMockState.behavior = (child) => {
      queueMicrotask(() => {
        for (let offset = 0; offset < record.length; offset += chunkSize) {
          child.stdout.emit(
            "data",
            record.subarray(offset, offset + chunkSize),
          );
        }
        child.emit("close", 0, null);
      });
    };
    const result = await runAgent({
      ...baseOpts,
      agents: [testAgent],
      agentName: "COALESCE-AGENT",
      task: "short task",
    });
    expect(result.messages).toHaveLength(1);
    expect((result.messages[0].content as any[])[0].text).toBe(text);
  });

  it("materializes a complete oversized stdout line only at its delimiter", async () => {
    const text = "y".repeat(SUBAGENT_STDOUT_MAX_BYTES);
    const record = Buffer.from(
      `${JSON.stringify({
        type: "message_end",
        message: {
          role: "assistant",
          content: [{ type: "text", text }],
        },
      })}\n`,
      "utf8",
    );
    const firstCut = SUBAGENT_STDOUT_MAX_BYTES - 100;
    expect(record.length).toBeGreaterThan(SUBAGENT_STDOUT_MAX_BYTES);
    spawnMockState.behavior = (child) => {
      queueMicrotask(() => {
        child.stdout.emit("data", record.subarray(0, firstCut));
        child.stdout.emit("data", record.subarray(firstCut));
        child.emit("close", 0, null);
      });
    };
    const result = await runAgent({
      ...baseOpts,
      agents: [testAgent],
      agentName: "COALESCE-AGENT",
      task: "short task",
    });
    expect(result.messages).toHaveLength(1);
    expect((result.messages[0].content as any[])[0].text).toBe(text);
  });

  it("preserves UTF-8 sequences split across stderr chunks", async () => {
    const text = "left 🙂 and € right";
    const bytes = Buffer.from(text, "utf8");
    const emojiAt = bytes.indexOf(Buffer.from("🙂", "utf8"));
    const euroAt = bytes.indexOf(Buffer.from("€", "utf8"));
    spawnMockState.behavior = (child) => {
      queueMicrotask(() => {
        child.stderr.emit("data", bytes.subarray(0, emojiAt + 1));
        child.stderr.emit("data", bytes.subarray(emojiAt + 1, euroAt + 1));
        child.stderr.emit("data", bytes.subarray(euroAt + 1));
        child.emit("close", 1, null);
      });
    };
    const result = await runAgent({
      ...baseOpts,
      agents: [testAgent],
      agentName: "COALESCE-AGENT",
      task: "short task",
    });
    expect(result.stderr).toBe(text);
  });

  it("caps unterminated stderr by UTF-8 bytes", async () => {
    const old = "x".repeat(SUBAGENT_STDERR_MAX_BYTES + 32);
    const recent = "recent-🙂\n";
    spawnMockState.behavior = (child) => {
      queueMicrotask(() => {
        child.stderr.emit("data", Buffer.from(old, "utf8"));
        child.stderr.emit("data", Buffer.from(`\n${recent}`, "utf8"));
        child.emit("close", 1, null);
      });
    };
    const result = await runAgent({
      ...baseOpts,
      agents: [testAgent],
      agentName: "COALESCE-AGENT",
      task: "short task",
    });
    expect(Buffer.byteLength(result.stderr, "utf8")).toBeLessThanOrEqual(
      SUBAGENT_STDERR_MAX_BYTES,
    );
    expect(result.stderr.endsWith(recent)).toBe(true);
  });

  it("preserves a complete oversized stderr abort record across chunks", async () => {
    const reason = "r".repeat(SUBAGENT_STDERR_MAX_BYTES + 128);
    const record = Buffer.from(
      `${JSON.stringify({
        type: "tool_timeout_abort",
        reason,
      })}\n`,
      "utf8",
    );
    const cut = SUBAGENT_STDERR_MAX_BYTES + 1;
    expect(record.length).toBeGreaterThan(cut);
    spawnMockState.behavior = (child) => {
      queueMicrotask(() => {
        child.stderr.emit("data", record.subarray(0, cut));
        child.stderr.emit("data", record.subarray(cut));
        child.emit("close", 0, null);
      });
    };
    const result = await runAgent({
      ...baseOpts,
      agents: [testAgent],
      agentName: "COALESCE-AGENT",
      task: "short task",
    });
    expect(result.toolTimeoutAbortReason).toBe(reason);
    expect(Buffer.byteLength(result.stderr, "utf8")).toBeLessThanOrEqual(
      SUBAGENT_STDERR_MAX_BYTES,
    );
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

  // --- system-prompt appends: project AGENTS.md + per-agent prompt ---------

  it("spawn mode: project AGENTS.md is appended BEFORE the per-agent prompt (parent order)", () => {
    const args = buildPiArgs(
      agent,
      "/tmp/agent-prompt.md",
      "Task: t",
      "spawn",
      null,
      null,
      "/proj/AGENTS.md",
    );
    const appends: string[] = [];
    for (let i = 0; i < args.length - 1; i++) {
      if (args[i] === "--append-system-prompt") appends.push(args[i + 1]);
    }
    expect(appends).toEqual(["/proj/AGENTS.md", "/tmp/agent-prompt.md"]);
  });

  it("spawn mode without a project AGENTS.md: only the per-agent prompt is appended", () => {
    const args = buildPiArgs(
      agent,
      "/tmp/agent-prompt.md",
      "Task: t",
      "spawn",
      null,
      null,
      null,
    );
    const i = args.indexOf("--append-system-prompt");
    expect(i).toBeGreaterThan(-1);
    expect(args[i + 1]).toBe("/tmp/agent-prompt.md");
    expect(args).not.toContain("/proj/AGENTS.md");
  });

  it("fork mode: the per-agent prompt is NOT appended (folded into the task message) — no system-prompt rewrite", () => {
    const args = buildPiArgs(
      agent,
      "/tmp/agent-prompt.md",
      "## ROLE\n\n---\n\nTask: t",
      "fork",
      "/tmp/fork-session.jsonl",
      null,
      null,
    );
    expect(args).not.toContain("--append-system-prompt");
    expect(args).not.toContain("/tmp/agent-prompt.md");
    // The folded prompt rides on the task message instead.
    expect(args[args.length - 1]).toBe("## ROLE\n\n---\n\nTask: t");
  });

  it("fork mode: the PARENT's AGENTS.md (same cwd) IS appended, agent prompt still folded — no per-agent system-prompt rewrite", () => {
    const args = buildPiArgs(
      agent,
      "/tmp/agent-prompt.md",
      "## ROLE\n\n---\n\nTask: t",
      "fork",
      "/tmp/fork-session.jsonl",
      null,
      "/proj/AGENTS.md",
    );
    const i = args.indexOf("--append-system-prompt");
    expect(i).toBeGreaterThan(-1);
    expect(args[i + 1]).toBe("/proj/AGENTS.md");
    expect(args).not.toContain("/tmp/agent-prompt.md");
    expect(args[args.length - 1]).toBe("## ROLE\n\n---\n\nTask: t");
  });

  it("fork mode in a DIFFERENT cwd: the child project's own AGENTS.md IS appended (instead of the parent's)", () => {
    const args = buildPiArgs(
      agent,
      "/tmp/agent-prompt.md",
      "## ROLE\n\n---\n\nTask: t",
      "fork",
      "/tmp/fork-session.jsonl",
      null,
      "/other/AGENTS.md",
    );
    const i = args.indexOf("--append-system-prompt");
    expect(i).toBeGreaterThan(-1);
    expect(args[i + 1]).toBe("/other/AGENTS.md");
    expect(args).not.toContain("/tmp/agent-prompt.md");
  });
});

// ---------------------------------------------------------------------------
// resolveChildAgentsMdPath — <cwd>/AGENTS.md injection with the SAME
// behaviour as the parent process (launcher's base-vs-project dedupe).
// ---------------------------------------------------------------------------
describe("resolveChildAgentsMdPath", () => {
  let tmp: string;
  let basePromptFile: string;
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lc-agentsmd-"));
    basePromptFile = path.join(tmp, "bundled-AGENTS.md");
    fs.writeFileSync(basePromptFile, "base prompt\n");
  });
  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const mkCwd = (name: string, agentsMd?: string) => {
    const dir = path.join(tmp, name);
    fs.mkdirSync(dir);
    if (agentsMd !== undefined) {
      fs.writeFileSync(path.join(dir, "AGENTS.md"), agentsMd);
    }
    return dir;
  };

  it("spawns-style child in a different cwd: appends the child cwd's AGENTS.md when it exists and differs from the base", () => {
    const cwd = mkCwd("child", "project rules\n");
    expect(
      resolveChildAgentsMdPath({
        childCwd: cwd,
        parentCwd: tmp,
        baseSystemPromptPath: basePromptFile,
      }),
    ).toBe(path.join(cwd, "AGENTS.md"));
  });

  it("null when the child cwd has no AGENTS.md", () => {
    const cwd = mkCwd("empty-child");
    expect(
      resolveChildAgentsMdPath({
        childCwd: cwd,
        parentCwd: tmp,
        baseSystemPromptPath: basePromptFile,
      }),
    ).toBeNull();
  });

  it("null when AGENTS.md is a symlink to the base file (same dedupe as the launcher)", () => {
    const cwd = mkCwd("linked-child", "project rules\n");
    fs.rmSync(path.join(cwd, "AGENTS.md"));
    fs.symlinkSync(basePromptFile, path.join(cwd, "AGENTS.md"));
    expect(
      resolveChildAgentsMdPath({
        childCwd: cwd,
        parentCwd: tmp,
        baseSystemPromptPath: basePromptFile,
      }),
    ).toBeNull();
  });

  it("appends when no base is known (a bare-pi parent — nothing to dedupe against)", () => {
    const cwd = mkCwd("child-nobase", "project rules\n");
    expect(
      resolveChildAgentsMdPath({
        childCwd: cwd,
        parentCwd: tmp,
      }),
    ).toBe(path.join(cwd, "AGENTS.md"));
  });

  it("null when the candidate is a directory, not a file", () => {
    const cwd = path.join(tmp, "dir-child");
    fs.mkdirSync(cwd);
    fs.mkdirSync(path.join(cwd, "AGENTS.md")); // a directory named AGENTS.md
    expect(
      resolveChildAgentsMdPath({
        childCwd: cwd,
        parentCwd: tmp,
        baseSystemPromptPath: basePromptFile,
      }),
    ).toBeNull();
  });

  it("degrades to null when stat throws (delete-race) instead of rejecting out of runAgent", () => {
    const cwd = mkCwd("racy", "project rules\n");
    const spy = vi.spyOn(fs, "statSync").mockImplementation(() => {
      throw new Error("EIO: simulated delete-race");
    });
    try {
      expect(
        resolveChildAgentsMdPath({
          childCwd: cwd,
          parentCwd: tmp,
          baseSystemPromptPath: basePromptFile,
        }),
      ).toBeNull();
    } finally {
      spy.mockRestore();
    }
  });

  it("SAME cwd as the parent: the PARENT's AGENTS.md is used (the same file)", () => {
    // The repo root itself has an AGENTS.md — same-cwd children (fork or
    // spawn) must still get it: they work on the parent's project.
    const same = process.cwd();
    expect(
      resolveChildAgentsMdPath({
        childCwd: same,
        parentCwd: same,
        baseSystemPromptPath: basePromptFile,
      }),
    ).toBe(path.join(same, "AGENTS.md"));
  });

  it("SAME cwd spelled differently (realpath-equal): still the parent's AGENTS.md, parent spelling", () => {
    const same = process.cwd();
    expect(
      resolveChildAgentsMdPath({
        childCwd: path.join(same, "subdir", ".."),
        parentCwd: same,
        baseSystemPromptPath: basePromptFile,
      }),
    ).toBe(path.join(same, "AGENTS.md"));
  });

  it("SAME cwd where AGENTS.md IS the base file: null (the launcher's dedupe, no double-load)", () => {
    // Package-root case: the child's AGENTS.md resolves to the base
    // system-prompt file itself — the parent never appended it, so neither
    // should the child.
    const root = mkCwd("root", "base prompt\n");
    fs.rmSync(path.join(root, "AGENTS.md"));
    fs.symlinkSync(basePromptFile, path.join(root, "AGENTS.md"));
    expect(
      resolveChildAgentsMdPath({
        childCwd: root,
        parentCwd: root,
        baseSystemPromptPath: basePromptFile,
      }),
    ).toBeNull();
  });

  it("DIFFERENT cwd: that cwd's AGENTS.md IS injected (different project)", () => {
    const other = mkCwd("other-project", "other project rules\n");
    expect(
      resolveChildAgentsMdPath({
        childCwd: other,
        parentCwd: process.cwd(),
        baseSystemPromptPath: basePromptFile,
      }),
    ).toBe(path.join(other, "AGENTS.md"));
  });

  it("different cwd with no AGENTS.md: null", () => {
    const other = mkCwd("other-empty");
    expect(
      resolveChildAgentsMdPath({
        childCwd: other,
        parentCwd: process.cwd(),
        baseSystemPromptPath: basePromptFile,
      }),
    ).toBeNull();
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
    releaseSlotMock.mockResolvedValue(undefined as any);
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

// ---------------------------------------------------------------------------
// runAgent: the child's loop_guard_abort line (loop-guard extension, tier 2)
// ---------------------------------------------------------------------------

describe("runAgent loop-guard abort line (loop_guard_abort)", () => {
  const baseOpts: any = {
    cwd: process.cwd(),
    delegationMode: "spawn" as const,
    parentDepth: 0,
    parentAgentStack: [] as string[],
    maxDepth: 3,
    preventCycles: true,
    signal: new AbortController().signal,
    maxConcurrent: 2,
    acquireSlot: acquireSlotMock,
    releaseSlot: releaseSlotMock,
  };
  const testAgent = {
    name: "LOOP-AGENT",
    description: "test",
    systemPrompt: "",
    source: "user" as const,
    filePath: "/tmp/loop-agent.md",
  };

  // The exact reason text the child's loop guard writes (buildLoopAbortReason).
  const LOOP_REASON =
    "loop detected: repeated the same step 2 times in a row (period-2 think→tool-call rhythm) despite a correction nudge — aborted to stop burning turns. Re-delegate with a different approach (different tools or arguments), not the same step.";

  /** A realistic turn_end line: one [thinking] → one [tool call] step. */
  const stepLine = (
    thinking: string,
    name: string,
    args: Record<string, unknown>,
  ) =>
    JSON.stringify({
      type: "turn_end",
      turnIndex: 1,
      message: {
        role: "assistant",
        model: "loop-test-model",
        stopReason: "toolUse",
        content: [
          { type: "thinking", thinking },
          { type: "toolCall", id: "1", name, arguments: args },
        ],
      },
      toolResults: [],
    });

  beforeEach(() => {
    acquireSlotMock.mockReset();
    acquireSlotMock.mockResolvedValue({ ok: true, slotId: "loop-slot" });
    releaseSlotMock.mockReset();
    releaseSlotMock.mockResolvedValue(undefined as any);
    startedSubprocesses.length = 0;
    spawnMockState.behavior = undefined;
  });

  afterEach(() => {
    spawnMockState.behavior = undefined;
  });

  it("period-2 cycle + loop_guard_abort line ⇒ abort outcome carrying the loop reason", async () => {
    spawnMockState.behavior = (child) => {
      queueMicrotask(() => {
        // The child's in-extension loop guard confirmed this A-B-A-B rhythm
        // (two confirmations, one after a correction nudge), wrote the
        // reason line, and self-aborted.
        child.stdout.emit(
          "data",
          Buffer.from(
            stepLine("Let me check the file", "read", { path: "a" }) + "\n",
          ),
        );
        child.stdout.emit(
          "data",
          Buffer.from(
            stepLine("Now let me write the fix", "write", { path: "b" }) + "\n",
          ),
        );
        child.stdout.emit(
          "data",
          Buffer.from(
            stepLine("Let me check that file", "read", { path: "a" }) + "\n",
          ),
        );
        child.stdout.emit(
          "data",
          Buffer.from(
            stepLine("Now let me write that fix", "write", { path: "b" }) +
              "\n",
          ),
        );
        child.stdout.emit(
          "data",
          Buffer.from(
            JSON.stringify({ type: "loop_guard_abort", reason: LOOP_REASON }) +
              "\n",
          ),
        );
        child.emit("close", 1, null);
      });
    };

    const updates: unknown[] = [];
    const result = await runAgent({
      ...baseOpts,
      agents: [testAgent],
      agentName: "LOOP-AGENT",
      task: "short task",
      onUpdate: (u) => updates.push(u),
    });

    expect(result.exitCode).toBe(130);
    expect(result.stopReason).toBe("aborted");
    expect(result.errorMessage).toBe(`Subagent was aborted: ${LOOP_REASON}`);
    expect(isResultError(result)).toBe(true);
    // The runner marks the child as a subagent in its env — the glue the
    // child's loop-guard tier-2 protocol keys its stdout reason line on
    // (alongside the slot/depth plumbing). Without this pin, removing or
    // renaming the env var in runner.ts would not fail any test.
    expect(startedSubprocesses[0].env?.LITTLE_CODER_SUBAGENT).toBe("1");
    // The failure cleared the trailing coalesced streaming update — no
    // stale "in progress" state leaks to the parent UI.
    await new Promise((r) => setTimeout(r, 350));
    expect(updates).toHaveLength(0);
  });

  it("earlier assistant text (semantic completion) does not mask the loop abort", async () => {
    // The child narrated on an earlier turn and even emitted agent_end with
    // that stale text before it started looping. The loop_guard_abort line
    // is authoritative: the result must still be an abort with the loop
    // reason (hasSemanticCompletion's success-clear is deliberately not
    // applied here — that behavior is pinned for non-loop aborts only).
    spawnMockState.behavior = (child) => {
      queueMicrotask(() => {
        const staleText = {
          role: "assistant",
          content: [{ type: "text", text: "I think the work is finished." }],
        };
        child.stdout.emit(
          "data",
          Buffer.from(
            JSON.stringify({ type: "message_end", message: staleText }) + "\n",
          ),
        );
        child.stdout.emit(
          "data",
          Buffer.from(
            JSON.stringify({ type: "agent_end", messages: [staleText] }) + "\n",
          ),
        );
        child.stdout.emit(
          "data",
          Buffer.from(
            JSON.stringify({ type: "loop_guard_abort", reason: LOOP_REASON }) +
              "\n",
          ),
        );
        child.emit("close", 0, null);
      });
    };

    const result = await runAgent({
      ...baseOpts,
      agents: [testAgent],
      agentName: "LOOP-AGENT",
      task: "short task",
    });

    expect(result.exitCode).toBe(130);
    expect(result.stopReason).toBe("aborted");
    expect(result.errorMessage).toBe(`Subagent was aborted: ${LOOP_REASON}`);
    expect(isResultError(result)).toBe(true);
  });

  it("a clean stream without the loop line is unchanged (success)", async () => {
    spawnMockState.behavior = (child) => {
      queueMicrotask(() => {
        for (let i = 0; i < 4; i++) {
          child.stdout.emit(
            "data",
            Buffer.from(
              JSON.stringify({
                type: "message_end",
                message: {
                  role: "assistant",
                  content: [{ type: "text", text: `step ${i} of the work` }],
                },
              }) + "\n",
            ),
          );
        }
        child.stdout.emit(
          "data",
          Buffer.from(
            JSON.stringify({
              type: "agent_end",
              messages: [
                {
                  role: "assistant",
                  content: [{ type: "text", text: "done" }],
                },
              ],
            }) + "\n",
          ),
        );
        child.emit("close", 0, null);
      });
    };

    const result = await runAgent({
      ...baseOpts,
      agents: [testAgent],
      agentName: "LOOP-AGENT",
      task: "short task",
    });

    expect(result.exitCode).toBe(0);
    expect(result.loopAbortReason).toBeUndefined();
    expect(result.errorMessage).toBeUndefined();
    expect(isResultError(result)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// runAgent: the child's tool_timeout_abort line (tool-timeout extension)
// ---------------------------------------------------------------------------

describe("runAgent tool-timeout abort line (tool_timeout_abort)", () => {
  const baseOpts: any = {
    cwd: process.cwd(),
    delegationMode: "spawn" as const,
    parentDepth: 0,
    parentAgentStack: [] as string[],
    maxDepth: 3,
    preventCycles: true,
    signal: new AbortController().signal,
    maxConcurrent: 2,
    acquireSlot: acquireSlotMock,
    releaseSlot: releaseSlotMock,
  };
  const testAgent = {
    name: "TIMEOUT-AGENT",
    description: "test",
    systemPrompt: "",
    source: "user" as const,
    filePath: "/tmp/timeout-agent.md",
  };

  // The exact reason text the child's tool-timeout extension writes.
  const TIMEOUT_REASON =
    'tool call "bash" exceeded the 30-minute tool-call timeout';

  beforeEach(() => {
    acquireSlotMock.mockReset();
    acquireSlotMock.mockResolvedValue({ ok: true, slotId: "timeout-slot" });
    releaseSlotMock.mockReset();
    releaseSlotMock.mockResolvedValue(undefined as any);
    startedSubprocesses.length = 0;
    spawnMockState.behavior = undefined;
  });

  afterEach(() => {
    spawnMockState.behavior = undefined;
  });

  it("self-exited child + tool_timeout_abort line ⇒ abort outcome carrying the timeout reason", async () => {
    spawnMockState.behavior = (child) => {
      queueMicrotask(() => {
        child.stdout.emit(
          "data",
          Buffer.from(
            JSON.stringify({
              type: "message_end",
              message: {
                role: "assistant",
                model: "timeout-test-model",
                stopReason: "toolUse",
                content: [
                  { type: "thinking", thinking: "Let me run it" },
                  {
                    type: "toolCall",
                    id: "1",
                    name: "bash",
                    arguments: { command: "sleep forever" },
                  },
                ],
              },
            }) + "\n",
          ),
        );
        child.stdout.emit(
          "data",
          Buffer.from(
            JSON.stringify({
              type: "tool_timeout_abort",
              reason: TIMEOUT_REASON,
            }) + "\n",
          ),
        );
        child.stdout.emit(
          "data",
          Buffer.from(
            JSON.stringify({
              type: "agent_end",
              messages: [
                {
                  role: "assistant",
                  model: "timeout-test-model",
                  stopReason: "aborted",
                  content: [],
                },
              ],
            }) + "\n",
          ),
        );
        child.emit("close", 0, null);
      });
    };

    const result = await runAgent({
      ...baseOpts,
      agents: [testAgent],
      agentName: "TIMEOUT-AGENT",
      task: "short task",
    });

    expect(result.exitCode).toBe(130);
    expect(result.stopReason).toBe("aborted");
    expect(result.errorMessage).toBe(`Subagent was aborted: ${TIMEOUT_REASON}`);
    expect(isResultError(result)).toBe(true);
  });

  it("reads a fragmented timeout reason from stderr (Pi stdout takeover)", async () => {
    // Pi's non-interactive output guard redirects extension stdout writes to
    // stderr. The runner must recognize the side-channel record there too,
    // including when its JSONL is split across pipe chunks.
    spawnMockState.behavior = (child) => {
      queueMicrotask(() => {
        const staleText = {
          role: "assistant",
          content: [{ type: "text", text: "Earlier partial output" }],
        };
        child.stdout.emit(
          "data",
          Buffer.from(
            JSON.stringify({ type: "agent_end", messages: [staleText] }) + "\n",
          ),
        );
        child.stderr.emit("data", Buffer.from("ordinary diagnostic\n"));
        const reasonLine = `${JSON.stringify({
          type: "tool_timeout_abort",
          reason: TIMEOUT_REASON,
        })}\n`;
        const splitAt = Math.floor(reasonLine.length / 2);
        child.stderr.emit("data", Buffer.from(reasonLine.slice(0, splitAt)));
        child.stderr.emit("data", Buffer.from(reasonLine.slice(splitAt)));
        child.emit("close", 0, null);
      });
    };

    const result = await runAgent({
      ...baseOpts,
      agents: [testAgent],
      agentName: "TIMEOUT-AGENT",
      task: "short task",
    });

    expect(result.exitCode).toBe(130);
    expect(result.stopReason).toBe("aborted");
    expect(result.toolTimeoutAbortReason).toBe(TIMEOUT_REASON);
    expect(result.errorMessage).toBe(`Subagent was aborted: ${TIMEOUT_REASON}`);
    expect(result.stderr).toContain("ordinary diagnostic");
    expect(isResultError(result)).toBe(true);
  });

  it("drains a timeout reason that arrives with agent_settled", async () => {
    spawnMockState.behavior = (child) => {
      queueMicrotask(() => {
        const staleText = {
          role: "assistant",
          content: [{ type: "text", text: "Earlier partial output" }],
        };
        child.stdout.emit(
          "data",
          Buffer.from(
            JSON.stringify({ type: "agent_end", messages: [staleText] }) + "\n",
          ),
        );
        child.stdout.emit(
          "data",
          Buffer.from(`${JSON.stringify({ type: "agent_settled" })}\n`),
        );
        // The reason is written before abort in the child, but independent
        // pipes can deliver it after the settled event. Deliberately do not
        // emit close: the bounded drain must still finalize the run.
        child.stderr.emit(
          "data",
          Buffer.from(
            `late diagnostic\n${JSON.stringify({
              type: "tool_timeout_abort",
              reason: TIMEOUT_REASON,
            })}\n`,
          ),
        );
      });
    };

    const result = await runAgent({
      ...baseOpts,
      agents: [testAgent],
      agentName: "TIMEOUT-AGENT",
      task: "short task",
    });

    expect(result.exitCode).toBe(130);
    expect(result.stopReason).toBe("aborted");
    expect(result.toolTimeoutAbortReason).toBe(TIMEOUT_REASON);
    expect(result.errorMessage).toBe(`Subagent was aborted: ${TIMEOUT_REASON}`);
    expect(result.stderr).toContain("late diagnostic");
  });

  it("earlier assistant text (semantic completion) does not mask the timeout abort", async () => {
    // The child narrated on an earlier turn and emitted agent_end with that
    // stale text before its call hung. The tool_timeout_abort line is
    // authoritative: the result must still be an abort with the timeout
    // reason.
    spawnMockState.behavior = (child) => {
      queueMicrotask(() => {
        const staleText = {
          role: "assistant",
          content: [{ type: "text", text: "I think the work is finished." }],
        };
        child.stdout.emit(
          "data",
          Buffer.from(
            JSON.stringify({ type: "message_end", message: staleText }) + "\n",
          ),
        );
        child.stdout.emit(
          "data",
          Buffer.from(
            JSON.stringify({ type: "agent_end", messages: [staleText] }) + "\n",
          ),
        );
        child.stdout.emit(
          "data",
          Buffer.from(
            JSON.stringify({
              type: "tool_timeout_abort",
              reason: TIMEOUT_REASON,
            }) + "\n",
          ),
        );
        child.emit("close", 0, null);
      });
    };

    const result = await runAgent({
      ...baseOpts,
      agents: [testAgent],
      agentName: "TIMEOUT-AGENT",
      task: "short task",
    });

    expect(result.exitCode).toBe(130);
    expect(result.stopReason).toBe("aborted");
    expect(result.errorMessage).toBe(`Subagent was aborted: ${TIMEOUT_REASON}`);
    expect(isResultError(result)).toBe(true);
  });
  it("turn_cap_abort is authoritative over earlier assistant text", async () => {
    const reason = "the model hit the turn limit (500) — stopping the run.";
    spawnMockState.behavior = (child) => {
      queueMicrotask(() => {
        const staleText = {
          role: "assistant",
          content: [{ type: "text", text: "I think the work is finished." }],
        };
        child.stdout.emit(
          "data",
          Buffer.from(
            JSON.stringify({ type: "message_end", message: staleText }) + "\n",
          ),
        );
        child.stdout.emit(
          "data",
          Buffer.from(
            JSON.stringify({
              type: "agent_end",
              messages: [staleText],
            }) + "\n",
          ),
        );
        child.stdout.emit(
          "data",
          Buffer.from(
            JSON.stringify({ type: "turn_cap_abort", reason }) + "\n",
          ),
        );
        child.emit("close", 0, null);
      });
    };

    const result = await runAgent({
      ...baseOpts,
      agents: [testAgent],
      agentName: "TIMEOUT-AGENT",
      task: "short task",
    });

    expect(result.exitCode).toBe(130);
    expect(result.stopReason).toBe("aborted");
    expect(result.turnCapAbortReason).toBe(reason);
    expect(result.errorMessage).toBe(`Subagent was aborted: ${reason}`);
    expect(isResultError(result)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// runAgent per-process heap cap (LITTLE_CODER_MAX_OLD_SPACE_MB)
// ---------------------------------------------------------------------------
// Subagent children bypass the launcher (resolvePiSpawn() runs
// `node <piEntry>` directly), so the runner must prepend the same
// --max-old-space-size flag itself. The faked startSubprocess seam records
// the FULL argv, so flag position (before the pi entry) and pi-entry
// position are asserted by array equality.
describe("runAgent per-process heap cap (LITTLE_CODER_MAX_OLD_SPACE_MB)", () => {
  const baseOpts: any = {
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
    name: "HEAPCAP-AGENT",
    description: "test",
    systemPrompt: "",
    source: "user" as const,
    filePath: "/tmp/heapcap-agent.md",
  };
  let prevCap: string | undefined;

  beforeEach(() => {
    acquireSlotMock.mockReset();
    acquireSlotMock.mockResolvedValue({ ok: true, slotId: "heapcap-slot" });
    releaseSlotMock.mockReset();
    releaseSlotMock.mockResolvedValue(undefined as any);
    getProcessSlotIdMock.mockReset();
    getProcessSlotIdMock.mockReturnValue(null);
    borrowSlotMock.mockReset();
    borrowSlotMock.mockResolvedValue({ ok: true, borrowed: false });
    unborrowSlotMock.mockReset();
    unborrowSlotMock.mockResolvedValue(undefined);
    isSlotLendableMock.mockReset();
    isSlotLendableMock.mockReturnValue(true);
    delete process.env[SUBAGENT_SLOT_ENV];
    delete process.env[SUBAGENT_SLOT_PARENT_ENV];
    delete process.env.LITTLE_CODER_SUBAGENT;
    delete process.env.PI_SUBAGENT_DEPTH;
    startedSubprocesses.length = 0;
  });

  afterEach(() => {
    if (prevCap === undefined) delete process.env.LITTLE_CODER_MAX_OLD_SPACE_MB;
    else process.env.LITTLE_CODER_MAX_OLD_SPACE_MB = prevCap;
  });

  it("env set: full argv is [--max-old-space-size=3000, <pi entry>, ...piArgs]", async () => {
    prevCap = process.env.LITTLE_CODER_MAX_OLD_SPACE_MB;
    process.env.LITTLE_CODER_MAX_OLD_SPACE_MB = "3000";

    const result = await runAgent({
      ...baseOpts,
      agents: [testAgent],
      agentName: "HEAPCAP-AGENT",
      task: "short task",
    });
    expect(result.exitCode).toBe(0);
    expect(startedSubprocesses).toHaveLength(1);

    const args = startedSubprocesses[0].args;
    const entry = process.argv[1]; // the pi entry script this process runs
    expect(args.length).toBeGreaterThan(2);
    // The flag is the FIRST argv element (a Node V8 option position).
    expect(args[0]).toBe("--max-old-space-size=3000");
    // The pi entry follows immediately, then the pi argv.
    expect(args[1]).toBe(entry);
    expect(args[2]).toBe("--mode");
    expect(args[3]).toBe("json");
    expect(args[args.length - 1]).toBe("Task: short task");
    // The flag appears exactly once.
    expect(
      args.filter((a) => a.startsWith("--max-old-space-size=")).length,
    ).toBe(1);
  });

  it("env 0: full argv is [<pi entry>, ...piArgs] with no flag", async () => {
    prevCap = process.env.LITTLE_CODER_MAX_OLD_SPACE_MB;
    process.env.LITTLE_CODER_MAX_OLD_SPACE_MB = "0";

    const result = await runAgent({
      ...baseOpts,
      agents: [testAgent],
      agentName: "HEAPCAP-AGENT",
      task: "short task",
    });
    expect(result.exitCode).toBe(0);
    expect(startedSubprocesses).toHaveLength(1);

    const args = startedSubprocesses[0].args;
    expect(args[0]).toBe(process.argv[1]);
    expect(args[1]).toBe("--mode");
    expect(args).not.toContain("--max-old-space-size=0");
    expect(args.some((a) => a.startsWith("--max-old-space-size="))).toBe(false);
  });

  it("flag is prepended exactly once and the pi-argv tail is identical to the no-flag spawn", async () => {
    // Capped run (3000).
    prevCap = process.env.LITTLE_CODER_MAX_OLD_SPACE_MB;
    process.env.LITTLE_CODER_MAX_OLD_SPACE_MB = "3000";
    await runAgent({
      ...baseOpts,
      agents: [testAgent],
      agentName: "HEAPCAP-AGENT",
      task: "tail task",
    });
    const capped = [...startedSubprocesses[0].args];
    // Disabled run (0).
    process.env.LITTLE_CODER_MAX_OLD_SPACE_MB = "0";
    await runAgent({
      ...baseOpts,
      agents: [testAgent],
      agentName: "HEAPCAP-AGENT",
      task: "tail task",
    });
    const uncapped = [...startedSubprocesses[1].args];

    expect(capped[0]).toBe("--max-old-space-size=3000");
    expect(capped[1]).toBe(uncapped[0]); // same pi entry in both runs
    // FULL argv equality after the flag/entry prefix: the flag changes
    // nothing about the pi argv itself.
    expect(capped.slice(2)).toEqual(uncapped.slice(1));
  });

  it("invalid value fails safe to the machine-derived default cap", async () => {
    prevCap = process.env.LITTLE_CODER_MAX_OLD_SPACE_MB;
    process.env.LITTLE_CODER_MAX_OLD_SPACE_MB = "not-a-number";

    await runAgent({
      ...baseOpts,
      agents: [testAgent],
      agentName: "HEAPCAP-AGENT",
      task: "short task",
    });
    const args = startedSubprocesses[0].args;
    // Same os.totalmem() as the runner under test (same process).
    expect(args[0]).toBe(`--max-old-space-size=${defaultOldSpaceMb()}`);
  });

  it("out-of-range 1e308 fails safe to the machine-derived default cap (Node exit 9 pre-fix)", async () => {
    prevCap = process.env.LITTLE_CODER_MAX_OLD_SPACE_MB;
    process.env.LITTLE_CODER_MAX_OLD_SPACE_MB = "1e308";

    await runAgent({
      ...baseOpts,
      agents: [testAgent],
      agentName: "HEAPCAP-AGENT",
      task: "short task",
    });
    expect(startedSubprocesses).toHaveLength(1);
    const args = startedSubprocesses[0].args;
    expect(args[0]).toBe(`--max-old-space-size=${defaultOldSpaceMb()}`);
  });

  it("non-node execPath (packaged/bundled runner): heap flag suppressed, no pi-entry prefix", async () => {
    prevCap = process.env.LITTLE_CODER_MAX_OLD_SPACE_MB;
    process.env.LITTLE_CODER_MAX_OLD_SPACE_MB = "3000";
    // Simulate a packaged/bundled runner: execPath is not `node`, so
    // resolvePiSpawn() returns node:false — a V8 flag there would be an
    // unknown argument to the runner binary, and there is no pi entry to
    // prepend it before.
    const originalExecPath = process.execPath;
    Object.defineProperty(process, "execPath", {
      value: "/usr/local/bin/little-coder-bundled",
      configurable: true,
    });
    try {
      await runAgent({
        ...baseOpts,
        agents: [testAgent],
        agentName: "HEAPCAP-AGENT",
        task: "short task",
      });
      expect(startedSubprocesses).toHaveLength(1);
      const args = startedSubprocesses[0].args;
      expect(args.some((a) => a.startsWith("--max-old-space-size="))).toBe(
        false,
      );
      expect(args[0]).toBe("--mode"); // pi argv directly, no entry prefix
    } finally {
      Object.defineProperty(process, "execPath", {
        value: originalExecPath,
        configurable: true,
      });
    }
  });
});
