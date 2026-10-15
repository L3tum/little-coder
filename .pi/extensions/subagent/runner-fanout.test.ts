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
import { mapConcurrent, runAgent, type SingleResult } from "./runner.js";
import {
  acquireSlot,
  releaseSlot,
  setProcessSlotId,
  isSlotLendable,
  concurrencyStatePath,
  SUBAGENT_SLOT_ENV,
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

/** Poll `fn` every 10 ms until truthy; reject after `timeoutMs`. */
async function waitFor(
  fn: () => boolean,
  timeoutMs = 8000,
  what = "condition",
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`);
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
  setProcessSlotId(null);
  startedSubprocesses.length = 0;
  spawnMockState.behavior = undefined;
});

afterEach(() => {
  setProcessSlotId(null);
  delete process.env.LITTLE_CODER_SUBAGENT;
  delete process.env.PI_SUBAGENT_DEPTH;
  delete process.env[SUBAGENT_SLOT_ENV];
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
    await waitFor(
      () => startedSubprocesses.length === N && readState().slots.length === N,
      8000,
      "all fan-out children spawned AND the pool counts all of them",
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
    await waitFor(
      () => startedSubprocesses.length === 1,
      8000,
      "the slot-borrowing child to spawn",
    );
    expect(readState().slots).toHaveLength(3); // still at the cap
    expect(readState().degraded).toEqual([]); // no over-admission yet

    // Free one slot → exactly one waiter acquires it and spawns.
    await releaseSlot(otherA.slotId!);
    await waitFor(
      () => startedSubprocesses.length === 2,
      8000,
      "the first queued child to acquire a freed slot",
    );
    await releaseSlot(otherB.slotId!);
    await waitFor(
      () => startedSubprocesses.length === 3,
      8000,
      "the second queued child to acquire a freed slot",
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

  it("a subagent process borrows the inherited chain slot (env) against the REAL pool; deeper levels cannot re-lend while on loan", async () => {
    // The "parent" (a separate process in production; here just the test)
    // holds the slot that was handed down via LITTLE_CODER_SLOT_ID.
    const owner = await acquireSlot();
    const chainSlot = owner.slotId!;
    // This process plays the CHILD subagent process: no process slot of its
    // own, subagent marker set, chain slot in the env.
    setProcessSlotId(null);
    process.env.LITTLE_CODER_SUBAGENT = "1";
    process.env[SUBAGENT_SLOT_ENV] = chainSlot;

    spawnMockState.behavior = () => {
      /* hold open */
    };
    const run = runTask("nested task");
    await waitFor(
      () => startedSubprocesses.length === 1,
      8000,
      "the nested child to spawn",
    );
    // No second slot was drawn for the waiting pair.
    const slots = readState().slots;
    expect(slots).toHaveLength(1);
    expect(slots[0].slotId).toBe(chainSlot);
    expect(slots[0].borrowedBy).toBe(process.pid);
    // The loan is live: a deeper level's pre-check must not see it lendable.
    expect(isSlotLendable(chainSlot)).toBe(false);
    // The grandchild inherits the same chain slot id.
    expect(startedSubprocesses[0].env![SUBAGENT_SLOT_ENV]).toBe(chainSlot);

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
    await waitFor(() => startedSubprocesses.length === 1, 8000);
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
