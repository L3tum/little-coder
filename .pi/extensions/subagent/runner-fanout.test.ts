/**
 * INTEGRATION tests for the subagent parallel fan-out against the REAL
 * shared slot manager (concurrency.mjs is NOT mocked — only the subprocess
 * seam is). runner.test.ts mocks ../_shared/concurrency.mjs, which is what
 * let the same-pid borrow bug through: the parallel `tasks` tool path runs
 * every runAgent in the SAME parent process, so all siblings call
 * borrowSlot(slotId, process.pid) with one shared pid, and the old
 * post-RMW win check (`borrowedBy === borrowerPid`) made EVERY sibling
 * report borrowed: true — the whole fan-out ran against ONE pool slot.
 *
 * These tests drive mapConcurrent + runAgent with hold-open fake children
 * and assert the POOL STATE on disk (the machine-wide cap's source of
 * truth) while the fan-out is in flight.
 */
import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { mapConcurrent, runAgent } from "../_shared/delegation/runner.js";
import type { SingleResult } from "../_shared/delegation/types.js";
import { until } from "../../../scripts/_lib/test-helpers.ts";
import {
  acquireSlot,
  releaseSlot,
  borrowSlot,
  setProcessSlotId,
  isSlotLendable,
  concurrencyStatePath,
  SUBAGENT_SLOT_ENV,
  SUBAGENT_SLOT_PARENT_ENV,
} from "../_shared/concurrency.mjs";

// Deterministic RAM-aware cap: the real os.freemem() would make the
// effective cap machine-dependent (a loaded CI box could drop it below the
// test's fan-out size and put tasks in the queue instead of the pool).
// 32 GiB → 64 RAM slots, far above any cap used here.
vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  return { ...actual, freemem: vi.fn(() => 32 * 1024 ** 3) };
});

// Spawn seam (same shape as runner.test.ts): fake children that stay OPEN
// until the test emits "close", so the pool state can be observed while
// the fan-out is in flight. `behavior` lets a test hold children open.
const startedSubprocesses: Array<{
  env: Record<string, string> | undefined;
  child: import("node:events").EventEmitter & Record<string, unknown>;
}> = [];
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

const tmpRoots: string[] = [];
const prevAgentDir = process.env.PI_CODING_AGENT_DIR;

function mkTmp(name: string): string {
  const p = mkdtempSync(join(tmpdir(), `lc-fanout-${name}-`));
  tmpRoots.push(p);
  return p;
}

function readState(): {
  slots: Array<{
    slotId: string;
    pid: number;
    startedAt: string;
    borrowedBy?: number;
  }>;
  degraded: Array<{ pid: number; at: string; reason: string }>;
} {
  const doc = JSON.parse(readFileSync(concurrencyStatePath(), "utf-8"));
  return {
    slots: Array.isArray(doc.slots) ? doc.slots : [],
    // The `degraded` key only appears after the first successful acquire /
    // degrade record — normalize its absence to an empty array.
    degraded: Array.isArray(doc.degraded) ? doc.degraded : [],
  };
}

const testAgent = {
  name: "FANOUT-AGENT",
  description: "test",
  systemPrompt: "",
  source: "user" as const,
  filePath: "/tmp/fanout-agent.md",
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

function runTask(task: string) {
  return runAgent({
    ...baseOpts,
    agents: [testAgent],
    agentName: "FANOUT-AGENT",
    task,
  });
}

beforeEach(() => {
  process.env.PI_CODING_AGENT_DIR = mkTmp("agent");
  // Top-level process: no subagent markers.
  delete process.env.LITTLE_CODER_SUBAGENT;
  delete process.env.PI_SUBAGENT_DEPTH;
  delete process.env[SUBAGENT_SLOT_ENV];
  delete process.env[SUBAGENT_SLOT_PARENT_ENV];
  setProcessSlotId(null);
  startedSubprocesses.length = 0;
  spawnMockState.behavior = undefined;
});

afterEach(() => {
  setProcessSlotId(null);
  delete process.env.LITTLE_CODER_SUBAGENT;
  delete process.env.PI_SUBAGENT_DEPTH;
  delete process.env[SUBAGENT_SLOT_ENV];
  delete process.env[SUBAGENT_SLOT_PARENT_ENV];
  if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
  while (tmpRoots.length > 0) {
    const p = tmpRoots.pop()!;
    rmSync(p, { recursive: true, force: true });
  }
});

describe("parallel fan-out against the REAL slot pool", () => {
  it("N parallel runAgents from ONE process: one borrows the session slot, the rest each acquire their own (pool counts every running child)", async () => {
    // Simulate the parent session holding its slot (before_agent_start).
    const session = await acquireSlot();
    const sessionSlot = session.slotId!;
    setProcessSlotId(sessionSlot);

    const N = 6;
    spawnMockState.behavior = () => {
      /* hold the child open until the test closes it */
    };
    const fanout = mapConcurrent(
      Array.from({ length: N }, (_, i) => `task ${i}`),
      N,
      runTask,
    );

    // All N children must have spawned — with the same-pid borrow bug, the
    // pool held only the session slot while N children ran.
    await until(
      "all fan-out children spawned AND the pool counts all of them",
      () => startedSubprocesses.length === N && readState().slots.length === N,
    );
    const slots = readState().slots;
    expect(slots).toHaveLength(N);
    const borrowed = slots.filter((s) => s.borrowedBy !== undefined);
    expect(borrowed).toHaveLength(1);
    expect(borrowed[0].slotId).toBe(sessionSlot);
    expect(borrowed[0].borrowedBy).toBe(process.pid);
    const acquired = slots.filter((s) => s.borrowedBy === undefined);
    expect(acquired).toHaveLength(N - 1);

    // Each child inherits exactly ONE distinct lendable slot: the borrower's
    // child carries the session slot, the rest carry their own acquired ids.
    const envSlots = startedSubprocesses.map((c) => c.env![SUBAGENT_SLOT_ENV]);
    expect(envSlots).toHaveLength(N);
    expect(new Set(envSlots).size).toBe(N);
    expect(envSlots.filter((s) => s === sessionSlot)).toHaveLength(1);

    // Children finish → the loan is unborrowed, acquired slots released;
    // only the session's own slot remains (still owned by the parent).
    for (const { child } of startedSubprocesses) child.emit("close", 0, null);
    const results = await fanout;
    expect(results.every((r) => r.exitCode === 0)).toBe(true);
    const remaining = readState().slots;
    expect(remaining.map((s) => s.slotId)).toEqual([sessionSlot]);
    expect(remaining[0].borrowedBy).toBeUndefined();
    expect(isSlotLendable(sessionSlot)).toBe(true);
    await releaseSlot(sessionSlot);
  });

  it("saturated pool: the fan-out losers QUEUE (bounded wait) and acquire as slots free — nothing runs uncounted", async () => {
    // Cap of 3: the parent's session slot + two other sessions fill the
    // pool, so of three parallel fan-out tasks only the slot-borrower can
    // start immediately; the other two must wait their turn.
    writeFileSync(
      join(process.env.PI_CODING_AGENT_DIR!, "settings.json"),
      JSON.stringify({ little_coder: { max_concurrency: 3 } }),
    );
    const session = await acquireSlot(); // 1/3 — the parent session
    const sessionSlot = session.slotId!;
    setProcessSlotId(sessionSlot);
    const otherA = await acquireSlot(); // 2/3
    const otherB = await acquireSlot(); // 3/3 — pool full

    spawnMockState.behavior = () => {
      /* hold open */
    };
    const fanout = mapConcurrent([0, 1, 2], 3, (i) => runTask(`task ${i}`));

    // Only the slot-borrower's child can spawn while the pool is full.
    // (This it() carries a 30 s budget, so the wider 8 s ceiling — above
    // until()'s default — stays meaningful and still fails with a name.)
    await until(
      "the slot-borrowing child to spawn",
      () => startedSubprocesses.length === 1,
      { timeoutMs: 8000 },
    );
    expect(readState().slots).toHaveLength(3); // still at the cap
    expect(readState().degraded).toEqual([]); // no over-admission yet

    // Free one slot → exactly one waiter acquires it and spawns.
    await releaseSlot(otherA.slotId!);
    await until(
      "the first queued child to acquire a freed slot",
      () => startedSubprocesses.length === 2,
      { timeoutMs: 8000 },
    );
    await releaseSlot(otherB.slotId!);
    await until(
      "the second queued child to acquire a freed slot",
      () => startedSubprocesses.length === 3,
      { timeoutMs: 8000 },
    );

    const slots = readState().slots;
    expect(slots).toHaveLength(3); // session (on loan) + 2 acquired
    expect(readState().degraded).toEqual([]); // no degraded over-admission
    const envSlots = startedSubprocesses.map((c) => c.env![SUBAGENT_SLOT_ENV]);
    expect(new Set(envSlots).size).toBe(3);
    expect(envSlots.filter((s) => s === sessionSlot)).toHaveLength(1);

    for (const { child } of startedSubprocesses) child.emit("close", 0, null);
    await fanout;
    expect(readState().slots.map((s) => s.slotId)).toEqual([sessionSlot]);
    expect(readState().slots[0].borrowedBy).toBeUndefined();
    await releaseSlot(sessionSlot);
  }, 30000);

  it("a nested subagent hands off the inherited loan instead of queuing for a second slot", async () => {
    // Fill a two-slot pool: the parent session and one unrelated session.
    // The nested child must reuse the parent's loan rather than queue behind
    // the full pool (the parent cannot release its slot until this child ends).
    writeFileSync(
      join(process.env.PI_CODING_AGENT_DIR!, "settings.json"),
      JSON.stringify({
        little_coder: {
          max_concurrency: 2,
          concurrency_queue_max_wait_ms: 100,
        },
      }),
    );
    const owner = await acquireSlot();
    const chainSlot = owner.slotId!;
    const other = await acquireSlot();
    const parentPid = process.pid + 1;
    await borrowSlot(chainSlot, parentPid);
    // This process plays the CHILD subagent process: no process slot of its
    // own, subagent marker set, chain slot and its parent's pid in the env.
    setProcessSlotId(null);
    process.env.LITTLE_CODER_SUBAGENT = "1";
    process.env[SUBAGENT_SLOT_ENV] = chainSlot;
    process.env[SUBAGENT_SLOT_PARENT_ENV] = String(parentPid);

    spawnMockState.behavior = () => {
      /* hold open */
    };
    const run = runTask("nested task");
    await until(
      "the nested child to spawn",
      () => startedSubprocesses.length === 1,
    );
    // No second slot was drawn for the waiting pair; the unrelated session
    // still occupies the other pool entry.
    const slots = readState().slots;
    expect(slots).toHaveLength(2);
    expect(slots.find((s) => s.slotId === chainSlot)?.borrowedBy).toBe(
      process.pid,
    );
    // The loan has moved to the child and remains live while it waits for
    // its own child; the grandchild inherits both the slot and parent pid.
    expect(isSlotLendable(chainSlot)).toBe(false);
    expect(startedSubprocesses[0].env![SUBAGENT_SLOT_ENV]).toBe(chainSlot);
    expect(startedSubprocesses[0].env![SUBAGENT_SLOT_PARENT_ENV]).toBe(
      String(process.pid),
    );

    // Free the unrelated entry; the chain slot remains the only entry.
    await releaseSlot(other.slotId!);
    expect(readState().slots.map((s) => s.slotId)).toEqual([chainSlot]);

    startedSubprocesses[0].child.emit("close", 0, null);
    await run;
    expect(readState().slots[0].borrowedBy).toBeUndefined();
    expect(isSlotLendable(chainSlot)).toBe(true);
    await releaseSlot(chainSlot);
  });

  it("aborting the fan-out mid-flight releases everything (loan returned, queued runs hold nothing)", async () => {
    const session = await acquireSlot();
    const sessionSlot = session.slotId!;
    setProcessSlotId(sessionSlot);
    // Fill the rest of a small cap so the non-borrowing tasks queue.
    writeFileSync(
      join(process.env.PI_CODING_AGENT_DIR!, "settings.json"),
      JSON.stringify({ little_coder: { max_concurrency: 3 } }),
    );
    const otherA = await acquireSlot();
    const otherB = await acquireSlot();

    const controller = new AbortController();
    spawnMockState.behavior = (child) => {
      // Wire the mocked kill() to a signal exit so the terminated child
      // actually closes (the real pi process would die on SIGTERM).
      let closed = false;
      const realKill = child.kill;
      child.kill = (sig?: NodeJS.Signals | number) => {
        realKill(sig);
        if (!closed) {
          closed = true;
          queueMicrotask(() => child.emit("close", null, "SIGTERM"));
        }
        return true;
      };
    };
    const fanout = mapConcurrent([0, 1, 2], 3, (i) =>
      runAgent({
        ...baseOpts,
        agents: [testAgent],
        agentName: "FANOUT-AGENT",
        task: `task ${i}`,
        signal: controller.signal,
      }),
    );
    // The borrower's child is up and running; the other two are queued.
    await until(
      "the borrower child to spawn while the others queue",
      () => startedSubprocesses.length === 1,
      { timeoutMs: 8000 },
    );
    // Abort: the running child is terminated, the queued runs give up.
    controller.abort();
    const results = await fanout;
    // The borrower was terminated mid-run (signal exit); the two queued
    // runs failed without ever spawning.
    expect(startedSubprocesses).toHaveLength(1);
    expect(results.every((r) => r.exitCode !== 0)).toBe(true);
    // Nothing leaked: the loan is back, the session slot is lendable, the
    // other sessions still hold theirs, and nothing degraded.
    const slots = readState().slots;
    expect(slots.map((s) => s.slotId).sort()).toEqual(
      [sessionSlot, otherA.slotId!, otherB.slotId!].sort(),
    );
    expect(slots[0].borrowedBy).toBeUndefined();
    expect(readState().degraded).toEqual([]);
    expect(isSlotLendable(sessionSlot)).toBe(true);
    await releaseSlot(sessionSlot);
    await releaseSlot(otherA.slotId!);
    await releaseSlot(otherB.slotId!);
  }, 30000);
});
