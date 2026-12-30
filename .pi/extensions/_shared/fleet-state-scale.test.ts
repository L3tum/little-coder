import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PID_START_BATCH_CONCURRENCY,
  PID_START_BATCH_MAX,
  __resetPidStartMemo,
  acquireSlot,
  concurrencyStatePath,
  pidStartedAfterBatch,
  releaseSlot,
} from "./concurrency.mjs";
import {
  pendingPromptStatePath,
  recordPendingPrompt,
} from "./pending-prompt-outbox.mjs";
import {
  registerMember,
  webUiStatePath,
  WEBUI_MEMBER_MAX,
} from "./webui-state.mjs";

// Keep the real child_process implementation for non-ps calls, while making
// probe children deterministic and observable. The fake children complete on
// a microtask, after the probe has attached its stdout/close listeners.
const childProcessMock = vi.hoisted(() => ({
  actualSpawn: null as any,
  actualSpawnSync: null as any,
}));
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  childProcessMock.actualSpawn = actual.spawn;
  childProcessMock.actualSpawnSync = actual.spawnSync;
  return {
    ...actual,
    spawn: vi.fn(actual.spawn),
    spawnSync: vi.fn(actual.spawnSync),
  };
});

const tmpRoots: string[] = [];
const prevAgentDir = process.env.PI_CODING_AGENT_DIR;

function mkTmp(name: string): string {
  const path = mkdtempSync(join(tmpdir(), `lc-fleet-scale-${name}-`));
  tmpRoots.push(path);
  return path;
}

function allowFakePids() {
  const realKill = process.kill.bind(process);
  return vi.spyOn(process, "kill").mockImplementation(((pid: number) => {
    if (pid >= 100_000) return true;
    return realKill(pid);
  }) as typeof process.kill);
}

function fakeProbeChild(output: string): any {
  const child = new EventEmitter() as any;
  child.stdout = new EventEmitter();
  child.kill = vi.fn(() => true);
  queueMicrotask(() => {
    child.stdout.emit("data", Buffer.from(output));
    child.emit("close", 0);
  });
  return child;
}

function probeOutput(args: string[]): string {
  const pidText = String(args?.at(-1) ?? "");
  const pids = pidText.split(",").map(Number);
  return pids.length > 1
    ? pids.map((pid) => `${pid} 00:00:02`).join("\n")
    : "00:00:02";
}

/** Install a counted ps double; return probe/lock-boundary observations. */
function installProbeDouble(lockPath = pendingPromptStatePath()) {
  const calls: Array<{ lockHeld: boolean; pids: number[] }> = [];
  let active = 0;
  let maxActive = 0;
  vi.mocked(spawn).mockImplementation(((cmd: string, args: string[]) => {
    if (cmd !== "ps") return childProcessMock.actualSpawn(cmd, args);
    const pidText = String(args?.at(-1) ?? "");
    const pids = pidText.split(",").map(Number);
    const output = probeOutput(args);
    calls.push({
      lockHeld: existsSync(`${lockPath}.lock`),
      pids,
    });
    active += 1;
    maxActive = Math.max(maxActive, active);
    const child = fakeProbeChild(output);
    child.on("close", () => {
      active -= 1;
    });
    return child;
  }) as never);
  return {
    calls,
    get maxActive() {
      return maxActive;
    },
  };
}

beforeEach(() => {
  process.env.PI_CODING_AGENT_DIR = mkTmp("agent");
  __resetPidStartMemo();
  vi.mocked(spawn).mockImplementation(childProcessMock.actualSpawn);
  vi.mocked(spawnSync).mockImplementation(childProcessMock.actualSpawnSync);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(spawn).mockReset();
  vi.mocked(spawnSync).mockReset();
  vi.mocked(spawn).mockImplementation(childProcessMock.actualSpawn);
  vi.mocked(spawnSync).mockImplementation(childProcessMock.actualSpawnSync);
  if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
  while (tmpRoots.length > 0) {
    rmSync(tmpRoots.pop()!, { recursive: true, force: true });
  }
});

describe("hermetic fleet-state scale load", () => {
  it("caps an oversized member document and bounds normalization liveness scans", async () => {
    const killSpy = allowFakePids();
    const members = Array.from(
      { length: WEBUI_MEMBER_MAX + 40 },
      (_, index) => ({
        pid: 100_000 + index,
        startedAt: index + 1,
        cwd: `/fleet/${index}`,
        sessionFile: null,
        sessionName: null,
        mode: "tui",
        ops: [],
      }),
    );
    writeFileSync(
      webUiStatePath(),
      JSON.stringify({ v: 1, owner: null, members }),
    );

    const result = await registerMember({
      pid: 200_000,
      startedAt: Date.now(),
      cwd: "/overflow",
      mode: "tui",
    });
    expect(result).toEqual({
      ok: false,
      error: "fleet member cap reached",
    });
    const saved = JSON.parse(readFileSync(webUiStatePath(), "utf-8"));
    expect(saved.members).toHaveLength(WEBUI_MEMBER_MAX);
    const fakeLivenessChecks = killSpy.mock.calls.filter(
      ([pid]) => typeof pid === "number" && pid >= 100_000,
    );
    expect(fakeLivenessChecks.length).toBeLessThanOrEqual(WEBUI_MEMBER_MAX);
  });

  it("probes recycled slot owners before the concurrency lock", async () => {
    allowFakePids();
    const probe = installProbeDouble(concurrencyStatePath());
    const startedAt = new Date(Date.now() - 60_000).toISOString();
    writeFileSync(
      concurrencyStatePath(),
      JSON.stringify({
        slots: [{ slotId: "stale", pid: 100_000, startedAt }],
        degraded: [],
      }),
    );

    const acquired = await acquireSlot();
    expect(acquired.ok).toBe(true);
    expect(acquired.slotId).toBeTruthy();
    expect(acquired.slotId).not.toBe("stale");
    expect(probe.calls.length).toBeGreaterThan(0);
    expect(probe.calls.every((call) => !call.lockHeld)).toBe(true);
    await releaseSlot(acquired.slotId);
  });

  it("sync batch probes dedupe a PID and respect the batch size", () => {
    allowFakePids();
    const pids = Array.from(
      { length: PID_START_BATCH_MAX + 3 },
      (_, index) => 100_000 + index,
    );
    const sinceMs = Date.now() - 60 * 60 * 1000;
    const calls: string[][] = [];
    vi.mocked(spawnSync).mockImplementation(((cmd: string, args: string[]) => {
      if (cmd !== "ps") return childProcessMock.actualSpawnSync(cmd, args);
      calls.push(args);
      return {
        stdout: Buffer.from(probeOutput(args)),
        stderr: Buffer.alloc(0),
        status: 0,
      };
    }) as never);
    const results = pidStartedAfterBatch([
      ...pids.map((pid) => ({ pid, sinceMs })),
      { pid: pids[0], sinceMs: sinceMs - 1000 },
      { pid: pids[0], sinceMs },
    ]);
    expect(results).toEqual(new Array(pids.length + 2).fill(true));
    expect(calls).toHaveLength(2);
    expect(
      calls.every(
        (args) => String(args.at(-1)).split(",").length <= PID_START_BATCH_MAX,
      ),
    ).toBe(true);
  });

  it("batches/dedupes recycled-PID probes outside the locked outbox RMW", async () => {
    allowFakePids();
    const probe = installProbeDouble();
    // Past the outbox TTL: the locked reaper must remove every old row after
    // the pre-lock batch has supplied its verdicts.
    const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString();
    const entries = Array.from(
      { length: PID_START_BATCH_MAX * 2 + 17 },
      (_, index) => ({
        id: `prompt-${index}`,
        pid: 100_000 + index,
        prompt: `prompt ${index}`,
        sessionFile: null,
        submittedAt: old,
      }),
    );
    // Different recorded-at values for one PID must still share its raw
    // probe; exact duplicate pairs are deduped as well.
    entries.push(
      {
        ...entries[0],
        id: "same-pid-older",
        submittedAt: new Date(Date.parse(old) - 1000).toISOString(),
      },
      {
        ...entries[0],
        id: "same-pid-older-2",
        submittedAt: new Date(Date.parse(old) - 2000).toISOString(),
      },
      { ...entries[0], id: "same-pid-duplicate" },
    );
    writeFileSync(pendingPromptStatePath(), JSON.stringify({ entries }));

    const result = await recordPendingPrompt({ prompt: "new prompt" });
    expect(result.ok).toBe(true);
    const expectedBatches = Math.ceil(
      (PID_START_BATCH_MAX * 2 + 17) / PID_START_BATCH_MAX,
    );
    expect(probe.calls).toHaveLength(expectedBatches);
    expect(probe.maxActive).toBeLessThanOrEqual(PID_START_BATCH_CONCURRENCY);
    expect(probe.calls.every((call) => !call.lockHeld)).toBe(true);
    const saved = JSON.parse(readFileSync(pendingPromptStatePath(), "utf-8"));
    expect(saved.entries).toHaveLength(1);
    expect(saved.entries[0].prompt).toBe("new prompt");
  });
});
