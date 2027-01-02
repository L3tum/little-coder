import {
  describe,
  expect,
  it,
  beforeEach,
  afterEach,
  vi,
  type MockInstance,
} from "vitest";
import { spawn, spawnSync } from "node:child_process";
import {
  mkdtempSync,
  writeFileSync,
  rmSync,
  readFileSync,
  existsSync,
  chmodSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// type-only: the test's fake child declares a `stdout` channel of this type
// (the runtime value comes from a dynamic import in the test itself)
import type { EventEmitter as NodeEventEmitter } from "node:events";
import {
  acquireSlot,
  concurrencyStatePath,
  readMaxConcurrency,
  readQueueMaxWaitMs,
  readUserWaitTools,
  releaseSlot,
  borrowSlot,
  unborrowSlot,
  recordDegradedRun,
  degradedPids,
  setProcessSlotId,
  getProcessSlotId,
  isSlotLendable,
  isSlotBorrowed,
  pidAlive,
  pidStartedAfter,
  pidStartedAfterAsync,
  parseEtimeSeconds,
  PID_START_MEMO_MAX,
  __resetPidStartMemo,
  DEFAULT_MAX_CONCURRENCY,
  DEFAULT_MAX_WAIT_MS,
  MAX_QUEUE_WAIT_MS,
  CONCURRENCY_STATE_FILE,
  BYTES_PER_SLOT,
  MIN_EFFECTIVE_CONCURRENCY,
  effectiveMaxConcurrency,
} from "./concurrency.mjs";
import { freemem } from "node:os";
import { until } from "../../../scripts/_lib/test-helpers.ts";

// The concurrency module reads os.freemem() to compute the RAM-aware
// effective cap. Mock it with the REAL implementation as the default so the
// rest of the suite behaves exactly as on the host machine; individual tests
// override a single call with mockImplementationOnce (effectiveMaxConcurrency
// reads freemem exactly once per call). This must stay a module mock because
// the node:os namespace is not spy-able in-place.
vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  return { ...actual, freemem: vi.fn(actual.freemem) };
});

// Same pattern for node:child_process: pidStartedAfter probes via
// spawnSync (a real `ps` spawn) — the fail-safe cases below steer it with
// mockImplementationOnce. `spawn` keeps its real implementation (the
// getDeadPid helper and the ASYNC probe need it) but is counted so the
// async probe's memo / in-flight-dedup behavior is observable.
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    spawnSync: vi.fn(actual.spawnSync),
    spawn: vi.fn(actual.spawn as never) as never,
  };
});

const tmpRoots: string[] = [];
const prevAgentDir = process.env.PI_CODING_AGENT_DIR;

function mkTmp(name: string): string {
  const p = mkdtempSync(join(tmpdir(), `lc-conc-${name}-`));
  tmpRoots.push(p);
  return p;
}

function writeRaw(path: string, text: string): void {
  writeFileSync(path, text);
}

function readState(): { slots: unknown[] } {
  return JSON.parse(readFileSync(concurrencyStatePath(), "utf-8"));
}

/** Find a pid that is (almost certainly) dead: spawn a node child and wait. */
function getDeadPid(): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 50)"], {
      stdio: "ignore",
    });
    child.on("exit", () => resolve(child.pid as number));
  });
}

beforeEach(() => {
  process.env.PI_CODING_AGENT_DIR = mkTmp("agent");
});

afterEach(() => {
  vi.restoreAllMocks();
  if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
  while (tmpRoots.length > 0) {
    const p = tmpRoots.pop()!;
    rmSync(p, { recursive: true, force: true });
  }
});

describe("concurrencyStatePath", () => {
  it("is the shared state file in the agent dir", () => {
    expect(concurrencyStatePath()).toBe(
      join(process.env.PI_CODING_AGENT_DIR!, CONCURRENCY_STATE_FILE),
    );
  });
});

describe("readMaxConcurrency", () => {
  const settingsPath = () =>
    join(process.env.PI_CODING_AGENT_DIR!, "settings.json");

  it("defaults to 8 when the settings file is missing", () => {
    expect(readMaxConcurrency()).toBe(DEFAULT_MAX_CONCURRENCY);
  });

  it("returns a valid positive integer", () => {
    writeRaw(
      settingsPath(),
      JSON.stringify({ little_coder: { max_concurrency: 3 } }),
    );
    expect(readMaxConcurrency()).toBe(3);
  });

  it("falls back to the default for invalid values", () => {
    for (const bad of [0, -1, "eight", null, "3"]) {
      writeRaw(
        settingsPath(),
        JSON.stringify({ little_coder: { max_concurrency: bad } }),
      );
      expect(readMaxConcurrency()).toBe(DEFAULT_MAX_CONCURRENCY);
    }
  });

  it("ignores non-object settings roots and a non-object little_coder", () => {
    writeRaw(settingsPath(), "[1, 2]");
    expect(readMaxConcurrency()).toBe(DEFAULT_MAX_CONCURRENCY);
    writeRaw(settingsPath(), JSON.stringify({ little_coder: "oops" }));
    expect(readMaxConcurrency()).toBe(DEFAULT_MAX_CONCURRENCY);
    writeRaw(settingsPath(), "{not json");
    expect(readMaxConcurrency()).toBe(DEFAULT_MAX_CONCURRENCY);
  });

  it("floors a fractional value >= 1", () => {
    writeRaw(
      settingsPath(),
      JSON.stringify({ little_coder: { max_concurrency: 7.9 } }),
    );
    expect(readMaxConcurrency()).toBe(7);
  });
});

describe("effectiveMaxConcurrency (RAM-aware cap)", () => {
  it("applies the free-memory budget when it is below the configured max", () => {
    vi.mocked(freemem).mockImplementationOnce(() => BYTES_PER_SLOT * 3);
    expect(effectiveMaxConcurrency(8)).toBe(3);
    // Sub-one-slot free memory floors to the minimum, not 0.
    vi.mocked(freemem).mockImplementationOnce(() => BYTES_PER_SLOT - 1);
    expect(effectiveMaxConcurrency(8)).toBe(MIN_EFFECTIVE_CONCURRENCY);
  });

  it("keeps the configured max when free memory is plentiful", () => {
    vi.mocked(freemem).mockImplementationOnce(() => BYTES_PER_SLOT * 1024);
    expect(effectiveMaxConcurrency(8)).toBe(8);
    expect(effectiveMaxConcurrency(2)).toBe(2);
  });

  it("honors the floor of 2 when free memory is ~0", () => {
    vi.mocked(freemem).mockImplementationOnce(() => 0);
    expect(effectiveMaxConcurrency(8)).toBe(MIN_EFFECTIVE_CONCURRENCY);
  });

  it("fails safe to the configured max when freemem throws", () => {
    vi.mocked(freemem).mockImplementationOnce(() => {
      throw new Error("synthetic freemem failure");
    });
    expect(effectiveMaxConcurrency(6)).toBe(6);
  });

  it("returns a configured max below the floor as-is (explicit settings win)", () => {
    vi.mocked(freemem).mockImplementationOnce(() => 0);
    expect(effectiveMaxConcurrency(1)).toBe(1);
  });

  it("defaults to readMaxConcurrency() when no argument is given", () => {
    writeRaw(
      join(process.env.PI_CODING_AGENT_DIR!, "settings.json"),
      JSON.stringify({ little_coder: { max_concurrency: 4 } }),
    );
    vi.mocked(freemem).mockImplementationOnce(() => BYTES_PER_SLOT * 100);
    expect(effectiveMaxConcurrency()).toBe(4);
  });
});

describe("pidAlive", () => {
  it("keeps a live pid (our own)", () => {
    expect(pidAlive(process.pid)).toBe(true);
  });

  it("drops a dead pid", async () => {
    const deadPid = await getDeadPid();
    expect(pidAlive(deadPid)).toBe(false);
  });

  it("keeps an EPERM pid (alive, but not ours)", () => {
    const fakePid = 2 ** 22;
    const spy = vi.spyOn(process, "kill") as unknown as MockInstance;
    spy.mockImplementation(((pid: number) => {
      if (pid === fakePid) {
        const err: NodeJS.ErrnoException = new Error("operation not permitted");
        err.code = "EPERM";
        throw err;
      }
      return true;
    }) as typeof process.kill);
    expect(pidAlive(fakePid)).toBe(true);
  });

  it("treats non-numeric / non-positive pids as dead", () => {
    expect(pidAlive("123")).toBe(false);
    expect(pidAlive(null)).toBe(false);
    expect(pidAlive(0)).toBe(false);
    expect(pidAlive(-5)).toBe(false);
    expect(pidAlive(NaN)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// parseEtimeSeconds — the parse table the deleted inspect suite pinned
// (migrated here when the function moved private into this module and its
// blast radius widened: it now gates pending-prompt RECOVERY via
// pidStartedAfter, not just the SIGKILL escalation).
// ---------------------------------------------------------------------------
describe("parseEtimeSeconds", () => {
  const cases: Array<[string, number | null]> = [
    ["00:00:02", 2],
    ["05:11", 311],
    ["02:05:11", 7511],
    ["1-02:05:11", 93911],
    ["23:59:59", 86399],
    ["abc", null],
    ["", null],
    ["1:2:3:4", null],
    ["99:00:00", 356400],
    // A days prefix on a 2-part shape is not producible by ps(1) (days
    // always imply "dd-hh:mm:ss") — rejected, not silently dropped.
    ["1-05:11", null],
  ];
  it.each(cases)("parses %j", (input, expected) => {
    expect(parseEtimeSeconds(input)).toBe(expected);
  });
});

describe("pidStartedAfter", () => {
  const DAY_MS = 24 * 60 * 60 * 1000;
  const HOUR_MS = 60 * 60 * 1000;

  beforeEach(() => {
    __resetPidStartMemo();
  });

  it("flags a live pid whose holder started after `sinceMs` (recycled pid)", () => {
    // The test process cannot have been alive 24 h: a pid held by a
    // process started before `sinceMs` is NOT flagged — the positive case
    // here is that the current (young) holder IS flagged for a 24 h-old
    // reference time, i.e. the recycled-pid signal the outbox needs.
    expect(pidStartedAfter(process.pid, Date.now() - DAY_MS)).toBe(true);
  });

  it("keeps a live pid whose holder predates `sinceMs` (the original owner)", () => {
    // A `sinceMs` in the future is after any real start time: the current
    // holder necessarily started before it (sound one-directional check).
    expect(pidStartedAfter(process.pid, Date.now() + 60 * 60 * 1000)).toBe(
      false,
    );
    // And within the tolerance window the probe is skipped entirely.
    expect(pidStartedAfter(process.pid, Date.now() - 1000)).toBe(false);
  });

  it("returns false for dead pids and bad inputs", async () => {
    const deadPid = await getDeadPid();
    expect(pidStartedAfter(deadPid, Date.now() - DAY_MS)).toBe(false);
    expect(pidStartedAfter("123", Date.now() - DAY_MS)).toBe(false);
    expect(pidStartedAfter(0, Date.now() - DAY_MS)).toBe(false);
    expect(pidStartedAfter(process.pid, NaN)).toBe(false);
    expect(pidStartedAfter(process.pid, "x")).toBe(false);
  });

  // ------------------------------------------------------------------
  // Probe fail-safe cases — the SIGKILL-escalation fail-safe table the
  // deleted inspect suite pinned ("never flag an unverified pid"), now
  // exercised against pidStartedAfter: every probe failure mode resolves
  // to false (degrade to plain liveness), never to a false "recycled".
  // ------------------------------------------------------------------
  const HOUR_OLD = Date.now() - HOUR_MS; // older than the 5 s tolerance

  it("flags a holder whose probed start is younger than `sinceMs` (recycled pid)", () => {
    vi.mocked(spawnSync).mockImplementationOnce(((cmd: string) => {
      if (String(cmd) === "ps")
        return { stdout: "00:00:02", stderr: "", status: 0 };
      return {};
    }) as never);
    expect(pidStartedAfter(process.pid, HOUR_OLD)).toBe(true);
  });

  it("keeps a holder whose probed start predates `sinceMs` (the original owner)", () => {
    vi.mocked(spawnSync).mockImplementationOnce(((cmd: string) => {
      if (String(cmd) === "ps")
        return { stdout: "99-00:00:00", stderr: "", status: 0 };
      return {};
    }) as never);
    expect(pidStartedAfter(process.pid, HOUR_OLD)).toBe(false);
  });

  it("false: the pid is already gone (empty ps stdout)", () => {
    vi.mocked(spawnSync).mockImplementationOnce(((cmd: string) => {
      if (String(cmd) === "ps") return { stdout: "", stderr: "", status: 1 };
      return {};
    }) as never);
    expect(pidStartedAfter(process.pid, HOUR_OLD)).toBe(false);
  });

  it("false: ps is missing (spawn error, null stdout)", () => {
    const err: NodeJS.ErrnoException = new Error("spawn ps ENOENT");
    err.code = "ENOENT";
    vi.mocked(spawnSync).mockImplementationOnce(((cmd: string) => {
      if (String(cmd) === "ps")
        return {
          stdout: null,
          stderr: "",
          status: null,
          error: err,
        };
      return {};
    }) as never);
    expect(pidStartedAfter(process.pid, HOUR_OLD)).toBe(false);
  });

  it("false: unparseable etime output (degrades to liveness)", () => {
    vi.mocked(spawnSync).mockImplementationOnce(((cmd: string) => {
      if (String(cmd) === "ps")
        return { stdout: "garbage", stderr: "", status: 0 };
      return {};
    }) as never);
    expect(pidStartedAfter(process.pid, HOUR_OLD)).toBe(false);
  });

  it("false: the ps invocation itself throws (degrades to liveness)", () => {
    vi.mocked(spawnSync).mockImplementationOnce(((cmd: string) => {
      if (String(cmd) === "ps") throw new Error("boom");
      return {};
    }) as never);
    expect(pidStartedAfter(process.pid, HOUR_OLD)).toBe(false);
  });

  it("memoizes the probe verdict per (pid, sinceMs): same pair within the TTL spawns once", () => {
    const impl = ((cmd: string) => {
      if (String(cmd) === "ps")
        return { stdout: "00:00:02", stderr: "", status: 0 };
      return {};
    }) as unknown as typeof spawnSync;
    const spy = vi.mocked(spawnSync).mockImplementation(impl);
    const sinceMs = Date.now() - HOUR_MS; // a FIXED value (stable memo key)
    expect(pidStartedAfter(process.pid, sinceMs)).toBe(true);
    expect(pidStartedAfter(process.pid, sinceMs)).toBe(true);
    expect(pidStartedAfter(process.pid, sinceMs)).toBe(true);
    // Three calls, one spawn — the 1 Hz fleet snapshot / SSE initial frame
    // / locked reaper asking about the same entry share the verdict.
    expect(spy.mock.calls.filter((c) => String(c[0]) === "ps")).toHaveLength(1);
    // A different recorded-at time is a different key → re-probe.
    expect(pidStartedAfter(process.pid, sinceMs - 1)).toBe(true);
    expect(spy.mock.calls.filter((c) => String(c[0]) === "ps")).toHaveLength(2);
    // The test helper forces a re-probe of the SAME key (a mocked ps that
    // changed its answer in the meantime must be honored).
    spy.mockReset();
    spy.mockImplementation(impl);
    __resetPidStartMemo();
    expect(pidStartedAfter(process.pid, sinceMs)).toBe(true);
    expect(spy.mock.calls.filter((c) => String(c[0]) === "ps")).toHaveLength(1);
  });

  it("memo eviction is oldest-first (LRU), not all-or-nothing", () => {
    // A hostile state file with many distinct (pid, recorded-at) pairs
    // must cost at most ONE evicted entry per insert at the cap — the
    // old all-or-nothing clear() would have re-probed EVERY key after
    // each insert (clear-per-entry thrash on the 1 Hz snapshot path).
    const impl = ((cmd: string) => {
      if (String(cmd) === "ps")
        return { stdout: "99-00:00:00", stderr: "", status: 0 };
      return {};
    }) as unknown as typeof spawnSync;
    const spy = vi.mocked(spawnSync).mockImplementation(impl);
    const psCalls = () =>
      spy.mock.calls.filter((c) => String(c[0]) === "ps").length;
    const sinceBase = Date.now() - HOUR_MS; // a FIXED value (stable keys)
    // Fill the memo to the cap (one probe per distinct pair).
    for (let i = 0; i < PID_START_MEMO_MAX; i++) {
      pidStartedAfter(process.pid, sinceBase + i);
    }
    expect(psCalls()).toBe(PID_START_MEMO_MAX);
    // One more pair evicts exactly the OLDEST entry...
    pidStartedAfter(process.pid, sinceBase + PID_START_MEMO_MAX);
    expect(psCalls()).toBe(PID_START_MEMO_MAX + 1);
    // ...so the evicted (first) pair re-probes...
    pidStartedAfter(process.pid, sinceBase);
    expect(psCalls()).toBe(PID_START_MEMO_MAX + 2);
    // ...while a key inserted late in the fill loop is still memoized
    // (no re-probe — the all-or-nothing clear() would have wiped it).
    pidStartedAfter(process.pid, sinceBase + PID_START_MEMO_MAX - 1);
    expect(psCalls()).toBe(PID_START_MEMO_MAX + 2);
  });
});

describe("pidStartedAfterAsync (non-blocking probe)", () => {
  const DAY_MS = 24 * 60 * 60 * 1000;
  const HOUR_MS = 60 * 60 * 1000;

  beforeEach(() => {
    __resetPidStartMemo();
    vi.mocked(spawn).mockClear();
  });

  /** Count of async probe spawns (the `ps` command, not node children). */
  function probeCalls(): number {
    return vi.mocked(spawn).mock.calls.filter((c) => String(c[0]) === "ps")
      .length;
  }

  it("flags a live pid whose holder started after `sinceMs` (recycled pid)", async () => {
    // Same positive-case logic as the sync twin: the (young) test process
    // demonstrably started less than 24 h ago, so a 24 h-old reference
    // time is "after" its start → recycled.
    expect(await pidStartedAfterAsync(process.pid, Date.now() - DAY_MS)).toBe(
      true,
    );
    expect(probeCalls()).toBe(1);
  });

  it("false: future `sinceMs`, tolerance window, dead pid, bad inputs — and those paths never spawn", async () => {
    const deadPid = await getDeadPid(); // node spawn, not a ps probe
    expect(probeCalls()).toBe(0);
    expect(await pidStartedAfterAsync(process.pid, Date.now() - 1000)).toBe(
      false,
    ); // tolerance window
    expect(await pidStartedAfterAsync(process.pid, Date.now() + HOUR_MS)).toBe(
      false,
    ); // future reference
    expect(await pidStartedAfterAsync(deadPid, Date.now() - HOUR_MS)).toBe(
      false,
    ); // dead — liveness short-circuits before the probe
    expect(await pidStartedAfterAsync("123", Date.now() - HOUR_MS)).toBe(false);
    expect(await pidStartedAfterAsync(0, Date.now() - HOUR_MS)).toBe(false);
    expect(await pidStartedAfterAsync(process.pid, NaN)).toBe(false);
    expect(await pidStartedAfterAsync(process.pid, "x")).toBe(false);
    expect(probeCalls()).toBe(0); // none of the false paths probed
  });

  it("shares the memo with the sync variant: a verdict the sync probe just paid for is free async", async () => {
    const sinceMs = Date.now() - HOUR_MS; // a FIXED value (stable memo key)
    expect(pidStartedAfter(process.pid, sinceMs)).toBe(true); // sync probe
    expect(await pidStartedAfterAsync(process.pid, sinceMs)).toBe(true);
    expect(probeCalls()).toBe(0); // async call hit the shared memo
  });

  it("dedupes in-flight callers: two concurrent probes for the same pair share ONE spawn", async () => {
    const sinceMs = Date.now() - HOUR_MS;
    const [a, b] = await Promise.all([
      pidStartedAfterAsync(process.pid, sinceMs),
      pidStartedAfterAsync(process.pid, sinceMs),
    ]);
    expect(a).toBe(true);
    expect(b).toBe(true);
    expect(probeCalls()).toBe(1);
  });

  it("degrades to liveness (false) when the async probe child errors", async () => {
    const { EventEmitter } = await import("node:events");
    const fake = new EventEmitter() as unknown as {
      stdout: NodeEventEmitter;
      kill: () => boolean;
      on: (ev: string, fn: () => void) => unknown;
      emit: (ev: string, err: Error) => boolean;
    };
    fake.stdout = new EventEmitter() as unknown as typeof fake.stdout;
    fake.kill = () => true;
    // The probe's child fails to spawn — the never-reject contract:
    // resolve false (degrade to plain liveness), never throw.
    vi.mocked(spawn).mockImplementationOnce(() => fake as never);
    setTimeout(() => fake.emit("error", new Error("boom")), 5);
    expect(await pidStartedAfterAsync(process.pid, Date.now() - HOUR_MS)).toBe(
      false,
    );
  });
});

describe("acquireSlot / releaseSlot", () => {
  it("registers an entry under the cap", async () => {
    const res = await acquireSlot();
    expect(res.ok).toBe(true);
    expect(res.slotId).toBeTruthy();
    const { slots } = readState();
    const entry = slots.find((s) => (s as any).slotId === res.slotId);
    expect(entry).toBeTruthy();
    expect((entry as any).pid).toBe(process.pid);
    await releaseSlot(res.slotId);
    expect(readState().slots).toEqual([]);
  });

  it("reaps dead-pid entries on acquire and keeps live ones", async () => {
    const deadPid = await getDeadPid();
    writeRaw(
      concurrencyStatePath(),
      JSON.stringify({
        slots: [
          { slotId: "dead-1", pid: deadPid, startedAt: "t0" },
          { slotId: "dead-2", pid: deadPid, startedAt: "t0" },
          { slotId: "live-1", pid: process.pid, startedAt: "t0" },
          { slotId: "bogus", startedAt: "t0" },
        ],
      }),
    );
    const res = await acquireSlot();
    expect(res.ok).toBe(true);
    expect(res.slotId).toBeTruthy();
    const ids = readState().slots.map((s) => (s as any).slotId);
    expect(ids).not.toContain("dead-1");
    expect(ids).not.toContain("dead-2");
    expect(ids).not.toContain("bogus");
    expect(ids).toContain("live-1");
    expect(ids).toContain(res.slotId);
    await releaseSlot(res.slotId);
  });

  it("reaps a slot whose live pid was recycled", async () => {
    writeRaw(
      join(process.env.PI_CODING_AGENT_DIR!, "settings.json"),
      JSON.stringify({ little_coder: { max_concurrency: 1 } }),
    );
    writeRaw(
      concurrencyStatePath(),
      JSON.stringify({
        slots: [
          {
            slotId: "recycled",
            pid: process.pid,
            startedAt: new Date(Date.now() - 86_400_000).toISOString(),
          },
        ],
      }),
    );
    __resetPidStartMemo();
    const res = await acquireSlot({
      waitMs: 5,
      maxWaitMs: 100,
      onTimeout: "fail",
    });
    expect(res.slotId).toBeTruthy();
    if (!res.slotId) throw new Error("expected a replacement slot");
    expect(res.slotId).not.toBe("recycled");
    expect(readState().slots.map((slot) => (slot as any).slotId)).toEqual([
      res.slotId,
    ]);
    await releaseSlot(res.slotId);
  });

  it("when full, calls onWait and succeeds after a release", async () => {
    writeRaw(
      join(process.env.PI_CODING_AGENT_DIR!, "settings.json"),
      JSON.stringify({ little_coder: { max_concurrency: 1 } }),
    );
    const first = await acquireSlot();
    expect(first.slotId).toBeTruthy();

    const waits: Array<[number, number]> = [];
    const second = acquireSlot({
      onWait: (count, max) => waits.push([count, max]),
      waitMs: 0,
      notifyThrottleMs: 0,
    });
    // Wait for the full-pool notification instead of assuming a fixed number
    // of poll cycles will fit in a loaded machine's scheduling window.
    await until("the first full-pool notification", () => waits.length > 0);
    expect(waits.length).toBeGreaterThan(0);
    expect(waits[0]).toEqual([1, 1]);

    await releaseSlot(first.slotId);
    const secondRes = await second;
    expect(secondRes.ok).toBe(true);
    expect(secondRes.slotId).toBeTruthy();
    expect(readState().slots).toHaveLength(1);
    await releaseSlot(secondRes.slotId);
  });

  it("onWait reports the REAPED count, not the raw count, when the state file holds dead-pid slots", async () => {
    writeRaw(
      join(process.env.PI_CODING_AGENT_DIR!, "settings.json"),
      JSON.stringify({ little_coder: { max_concurrency: 1 } }),
    );
    const deadPid = await getDeadPid();
    // Raw count 3, reaped count 1 (only the live slot survives) — the pool
    // is still full (1 >= max 1), so the waiter must queue and be told "1
    // running", not "3 running".
    writeRaw(
      concurrencyStatePath(),
      JSON.stringify({
        slots: [
          { slotId: "dead-1", pid: deadPid, startedAt: "t0" },
          { slotId: "dead-2", pid: deadPid, startedAt: "t0" },
          { slotId: "live-1", pid: process.pid, startedAt: "t0" },
        ],
      }),
    );
    const waits: Array<[number, number]> = [];
    const waiter = acquireSlot({
      onWait: (count, max) => waits.push([count, max]),
      waitMs: 5,
      notifyThrottleMs: 0,
      maxWaitMs: 10_000,
    });
    await until("the reaped full-pool notification", () => waits.length > 0);
    expect(waits.length).toBeGreaterThan(0);
    // Reaped count: only live-1 is alive (raw document had 3 slots).
    expect(waits[0]).toEqual([1, 1]);
    // Finish: free the live slot so the waiter can register, then release it.
    await releaseSlot("live-1");
    const res = await waiter;
    expect(res.ok).toBe(true);
    expect(res.slotId).toBeTruthy();
    await releaseSlot(res.slotId);
  });

  it("a live /max-concurrency bump unblocks a waiter without a release", async () => {
    writeRaw(
      join(process.env.PI_CODING_AGENT_DIR!, "settings.json"),
      JSON.stringify({ little_coder: { max_concurrency: 1 } }),
    );
    const first = await acquireSlot();
    expect(first.slotId).toBeTruthy();
    let observedFullPool = false;
    const waiting = acquireSlot({
      waitMs: 5,
      onWait: () => {
        observedFullPool = true;
      },
    });
    await until("the waiter to observe the full pool", () => observedFullPool);
    // Bump the cap after a full-pool poll — the next poll must register
    // without a release.
    writeRaw(
      join(process.env.PI_CODING_AGENT_DIR!, "settings.json"),
      JSON.stringify({ little_coder: { max_concurrency: 2 } }),
    );
    const res = await waiting;
    expect(res.slotId).toBeTruthy();
    await releaseSlot(first.slotId);
    if (res.slotId) await releaseSlot(res.slotId);
  });

  it("releaseSlot removes only the matching entry", async () => {
    const a = await acquireSlot();
    const b = await acquireSlot();
    expect(a.slotId).toBeTruthy();
    expect(b.slotId).toBeTruthy();
    await releaseSlot(a.slotId);
    const ids = readState().slots.map((s) => (s as any).slotId);
    expect(ids).not.toContain(a.slotId);
    expect(ids).toContain(b.slotId);
    await releaseSlot(b.slotId);
  });

  it("releaseSlot reaps recycled-pid slots even when the target is absent", async () => {
    writeRaw(
      concurrencyStatePath(),
      JSON.stringify({
        slots: [
          {
            slotId: "recycled",
            pid: process.pid,
            startedAt: new Date(Date.now() - 86_400_000).toISOString(),
          },
        ],
      }),
    );
    __resetPidStartMemo();
    await expect(releaseSlot("missing")).resolves.toBe(true);
    expect(readState().slots).toEqual([]);
  });

  it("releaseSlot(null) is a no-op (never throws) and reports RELEASED", async () => {
    await expect(releaseSlot(null)).resolves.toBe(true);
    await expect(releaseSlot(undefined)).resolves.toBe(true);
  });

  it("releaseSlot REPORTS the release: true on removal (and on an already-absent entry), false on a failed write — a live pid's orphaned entry has no other recovery and callers must retry", async () => {
    const a = await acquireSlot();
    expect(a.slotId).toBeTruthy();
    expect(await releaseSlot(a.slotId)).toBe(true);
    // releasing an entry that is gone IS the released state
    expect(await releaseSlot(a.slotId)).toBe(true);
    // failure injection: the state dir unwritable → the locked RMW fails
    // (lockfile cannot be created) → the caller learns the entry may still
    // be on disk instead of it silently leaking for the life of the pid.
    const b = await acquireSlot();
    expect(b.slotId).toBeTruthy();
    const dir = concurrencyStatePath().slice(
      0,
      concurrencyStatePath().lastIndexOf("/"),
    );
    chmodSync(dir, 0o500);
    let reported;
    try {
      reported = await releaseSlot(b.slotId);
    } finally {
      chmodSync(dir, 0o700);
    }
    expect(reported).toBe(false);
    // and the same release succeeds once the failure clears (retry works)
    expect(await releaseSlot(b.slotId)).toBe(true);
  }, 15000);

  it("malformed state file SELF-HEALS: the acquire succeeds and rewrites valid state (a truncated file must never brick the feature)", async () => {
    writeRaw(concurrencyStatePath(), "{not-json");
    const res = await acquireSlot({ waitMs: 5 });
    expect(res.ok).toBe(true);
    expect(res.slotId).toBeTruthy();
    expect((res as any).degraded as any).toBeUndefined();
    const doc = readState();
    expect(doc.slots.map((s) => (s as any).slotId)).toContain(res.slotId);
    await releaseSlot(res.slotId);
  });

  it("repair retains a live lease and does not over-admit at the cap", async () => {
    writeRaw(
      join(process.env.PI_CODING_AGENT_DIR!, "settings.json"),
      JSON.stringify({ little_coder: { max_concurrency: 1 } }),
    );
    const live = {
      slotId: "live",
      pid: process.pid,
      startedAt: new Date().toISOString(),
    };
    const raw = JSON.stringify({ slots: [live] }, null, 2);
    writeRaw(concurrencyStatePath(), raw.slice(0, -1));

    const res = await acquireSlot({
      waitMs: 5,
      maxWaitMs: 40,
      onTimeout: "fail",
    });
    expect(res).toMatchObject({ expired: true });
    // The failed acquire was a no-op, so the damaged file is still present;
    // release repairs it and removes the retained live lease.
    await releaseSlot("live");
    expect(readState().slots).toEqual([]);
  });

  it("zero-length state file (the observed corruption) also self-heals on acquire", async () => {
    writeRaw(concurrencyStatePath(), "");
    const res = await acquireSlot({ waitMs: 5 });
    expect(res.slotId).toBeTruthy();
    expect(
      readFileSync(concurrencyStatePath(), "utf-8").length,
    ).toBeGreaterThan(0);
    await releaseSlot(res.slotId);
  });

  it("a non-object state root self-heals the same way", async () => {
    writeRaw(concurrencyStatePath(), "[1, 2]");
    const res = await acquireSlot({ waitMs: 5 });
    expect(res.ok).toBe(true);
    expect(res.slotId).toBeTruthy();
    await releaseSlot(res.slotId);
  });

  it("an already-aborted signal returns aborted without registering", async () => {
    const controller = new AbortController();
    controller.abort();
    const res = await acquireSlot({ signal: controller.signal });
    expect(res).toEqual({ ok: true, slotId: null, aborted: true });
    expect(existsSync(concurrencyStatePath())).toBe(false);
  });

  it("aborting while queued ends the wait (no slot held)", async () => {
    writeRaw(
      join(process.env.PI_CODING_AGENT_DIR!, "settings.json"),
      JSON.stringify({ little_coder: { max_concurrency: 1 } }),
    );
    const held = await acquireSlot();
    expect(held.slotId).toBeTruthy();
    const controller = new AbortController();
    const waits: number[] = [];
    const resPromise = acquireSlot({
      onWait: (count) => waits.push(count),
      signal: controller.signal,
      waitMs: 5,
      notifyThrottleMs: 0,
    });
    await until("the queued abort waiter to notify", () => waits.length > 0);
    expect(waits.length).toBeGreaterThan(0);
    controller.abort();
    const res = await resPromise;
    expect(res).toEqual({ ok: true, slotId: null, aborted: true });
    expect(readState().slots).toHaveLength(1); // only the held entry
    await releaseSlot(held.slotId);
  });

  it("times out the bounded queue wait → degraded (run-anyway, no slot)", async () => {
    // Pool starts empty → set cap to 1 and hold the only slot so the second
    // acquire must queue, then times out.
    writeRaw(
      join(process.env.PI_CODING_AGENT_DIR!, "settings.json"),
      JSON.stringify({ little_coder: { max_concurrency: 1 } }),
    );
    const held = await acquireSlot();
    expect(held.slotId).toBeTruthy();
    const started = Date.now();
    const res = await acquireSlot({
      waitMs: 5,
      maxWaitMs: 40,
    });
    expect(res).toEqual({
      ok: true,
      slotId: null,
      degraded: true,
      reason: "queue-timeout",
    });
    expect(Date.now() - started).toBeGreaterThanOrEqual(40);
    expect(Date.now() - started).toBeLessThan(5000);
    // ran anyway: did not register a second slot (only the held one remains)
    expect(readState().slots).toHaveLength(1);
    await releaseSlot(held.slotId);
  });

  it("onWait is throttled while the pool stays full at the same count", async () => {
    vi.useFakeTimers();
    try {
      writeRaw(
        join(process.env.PI_CODING_AGENT_DIR!, "settings.json"),
        JSON.stringify({ little_coder: { max_concurrency: 1 } }),
      );
      const held = await acquireSlot();
      expect(held.slotId).toBeTruthy();
      const waits: Array<[number, number]> = [];
      // 500 ms throttle with 5 ms polls: fires once immediately, then stays
      // throttled (count unchanged) for the 30 ms fake-timer window below.
      const resPromise = acquireSlot({
        onWait: (count, max) => waits.push([count, max]),
        waitMs: 5,
        notifyThrottleMs: 500,
        maxWaitMs: 10000,
      });
      await vi.waitFor(() => expect(waits).toHaveLength(1));
      expect(waits[0]).toEqual([1, 1]);
      // Advance through several polls without reaching the throttle deadline.
      await vi.advanceTimersByTimeAsync(30);
      expect(waits).toHaveLength(1);
      // no slot held yet — release the held one and let the waiter finish
      await releaseSlot(held.slotId);
      await vi.advanceTimersByTimeAsync(5);
      await resPromise;
    } finally {
      vi.useRealTimers();
    }
  });

  it("a queue-timeout degrade is MARKED in the state file (degraded array)", async () => {
    writeRaw(
      join(process.env.PI_CODING_AGENT_DIR!, "settings.json"),
      JSON.stringify({ little_coder: { max_concurrency: 1 } }),
    );
    const held = await acquireSlot();
    expect(held.slotId).toBeTruthy();
    const res = await acquireSlot({ waitMs: 5, maxWaitMs: 40 });
    // the pool is full and the queue wait timed out → degraded run-anyway
    if (!("degraded" in res))
      throw new Error(
        `expected the degraded outcome, got ${JSON.stringify(res)}`,
      );
    expect(res.degraded).toBe(true);
    const doc = JSON.parse(readFileSync(concurrencyStatePath(), "utf-8"));
    expect(Array.isArray(doc.degraded)).toBe(true);
    expect(doc.degraded).toEqual([
      expect.objectContaining({ pid: process.pid, reason: "queue-timeout" }),
    ]);
    expect(degradedPids()).toContain(process.pid);
    // a re-degrade of the same pid UPDATES the entry instead of appending
    await recordDegradedRun("state-error");
    const doc2 = JSON.parse(readFileSync(concurrencyStatePath(), "utf-8"));
    expect(doc2.degraded).toHaveLength(1);
    expect(doc2.degraded[0].reason).toBe("state-error");
    await releaseSlot(held.slotId);
  });

  it('onTimeout: "fail" refuses at the deadline — expired result, NOTHING marked degraded', async () => {
    // The fan-out rule: the queue deadline must NOT open an uncounted
    // stampede past the cap. Same full pool as the degrade test above, but
    // the waiter carries onTimeout: "fail" — it comes back refused, with
    // nothing held and, critically, NO degraded marker (this pid never ran
    // uncounted; a stampede of these costs zero memory).
    writeRaw(
      join(process.env.PI_CODING_AGENT_DIR!, "settings.json"),
      JSON.stringify({ little_coder: { max_concurrency: 1 } }),
    );
    const held = await acquireSlot();
    expect(held.slotId).toBeTruthy();
    const started = Date.now();
    const res = await acquireSlot({
      waitMs: 5,
      maxWaitMs: 40,
      onTimeout: "fail",
    });
    if (!("expired" in res))
      throw new Error(
        `expected the expired outcome, got ${JSON.stringify(res)}`,
      );
    expect(res.slotId).toBe(null);
    expect(res.waitedMs).toBeGreaterThanOrEqual(40);
    expect(Date.now() - started).toBeGreaterThanOrEqual(40);
    // the pool was observed full (the onWait-side count the caller reports)
    expect(res.count).toBe(1);
    // a refusal is NOT a degrade: no degraded entry, no extra slot
    const doc = JSON.parse(readFileSync(concurrencyStatePath(), "utf-8"));
    expect(doc.degraded ?? []).toEqual([]);
    expect(degradedPids()).not.toContain(process.pid);
    expect(readState().slots).toHaveLength(1);
    await releaseSlot(held.slotId);
  });

  it("a successful acquire clears this process's degraded record (M4) and no longer reaps dead-pid records (m10)", async () => {
    const deadPid = await getDeadPid();
    writeRaw(
      concurrencyStatePath(),
      JSON.stringify({
        slots: [],
        degraded: [
          { pid: deadPid, at: "t0", reason: "queue-timeout" },
          { pid: process.pid, at: "t0", reason: "queue-timeout" },
        ],
      }),
    );
    const res = await acquireSlot();
    expect(res.slotId).toBeTruthy();
    const doc = JSON.parse(readFileSync(concurrencyStatePath(), "utf-8"));
    // M4: this process's degraded record is cleared in the same locked write.
    expect(doc.degraded).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ pid: process.pid })]),
    );
    // m10: the dead-pid record is NO LONGER reaped on acquire — it stays in
    // the file but is filtered out at read time by degradedPids().
    expect(doc.degraded).toEqual([expect.objectContaining({ pid: deadPid })]);
    expect(degradedPids().has(process.pid)).toBe(false);
    expect(degradedPids().has(deadPid)).toBe(false);
    await releaseSlot(res.slotId);
  });

  it("a successful acquire clears a recordDegradedRun flag (M4)", async () => {
    await recordDegradedRun("state-error");
    expect(degradedPids()).toContain(process.pid);
    // Pool has room (empty, default cap) → the acquire succeeds and un-marks.
    const res = await acquireSlot();
    expect(res.slotId).toBeTruthy();
    expect(degradedPids()).not.toContain(process.pid);
    await releaseSlot(res.slotId);
  });
});

describe("readQueueMaxWaitMs", () => {
  const settingsPath = () =>
    join(process.env.PI_CODING_AGENT_DIR!, "settings.json");

  it("defaults to the 10-minute constant when the setting is missing", () => {
    expect(readQueueMaxWaitMs()).toBe(DEFAULT_MAX_WAIT_MS);
  });

  it("returns a valid positive value in ms", () => {
    writeRaw(
      settingsPath(),
      JSON.stringify({ little_coder: { concurrency_queue_max_wait_ms: 2500 } }),
    );
    expect(readQueueMaxWaitMs()).toBe(2500);
  });

  it("floors a fractional value", () => {
    writeRaw(
      settingsPath(),
      JSON.stringify({
        little_coder: { concurrency_queue_max_wait_ms: 2500.9 },
      }),
    );
    expect(readQueueMaxWaitMs()).toBe(2500);
  });

  it("falls back to the default for invalid / non-positive values", () => {
    for (const bad of [0, -1, "ten", null, "2500", Infinity]) {
      writeRaw(
        settingsPath(),
        JSON.stringify({
          little_coder: { concurrency_queue_max_wait_ms: bad },
        }),
      );
      expect(readQueueMaxWaitMs()).toBe(DEFAULT_MAX_WAIT_MS);
    }
  });

  it("acquireSlot honors the setting as the queue-wait bound", async () => {
    writeRaw(
      join(process.env.PI_CODING_AGENT_DIR!, "settings.json"),
      JSON.stringify({
        little_coder: { max_concurrency: 1, concurrency_queue_max_wait_ms: 40 },
      }),
    );
    const held = await acquireSlot();
    expect(held.slotId).toBeTruthy();
    // No explicit maxWaitMs: the 40 ms from settings must bind (not the
    // 10-minute default).
    const started = Date.now();
    const res = await acquireSlot({ waitMs: 5 });
    expect(res).toEqual({
      ok: true,
      slotId: null,
      degraded: true,
      reason: "queue-timeout",
    });
    expect(Date.now() - started).toBeGreaterThanOrEqual(40);
    expect(Date.now() - started).toBeLessThan(5000);
    await releaseSlot(held.slotId);
  });

  it("clamps an oversized value to MAX_QUEUE_WAIT_MS (M2)", () => {
    writeRaw(
      settingsPath(),
      JSON.stringify({
        little_coder: { concurrency_queue_max_wait_ms: 1e18 },
      }),
    );
    expect(readQueueMaxWaitMs()).toBe(MAX_QUEUE_WAIT_MS);
  });

  it("returns a valid mid value below the cap as-is (M2)", () => {
    writeRaw(
      settingsPath(),
      JSON.stringify({
        little_coder: { concurrency_queue_max_wait_ms: 5 * 60 * 1000 },
      }),
    );
    expect(readQueueMaxWaitMs()).toBe(5 * 60 * 1000);
  });
});

describe("borrowSlot / unborrowSlot", () => {
  it("borrows a live slot (sets borrowedBy) and refuses a second loan", async () => {
    const a = await acquireSlot();
    expect(a.slotId).toBeTruthy();
    const b1 = await borrowSlot(a.slotId!, 4242);
    expect(b1).toEqual({ ok: true, borrowed: true });
    const doc = JSON.parse(readFileSync(concurrencyStatePath(), "utf-8"));
    expect(doc.slots[0].borrowedBy).toBe(4242);
    // the slot stays in the pool — borrowing adds nothing, so it never
    // over-admits: the entry count is unchanged
    expect(doc.slots).toHaveLength(1);
    // a second loan of the same slot fails (first-writer-wins)
    const b2 = await borrowSlot(a.slotId!, 4343);
    expect(b2).toEqual({ ok: true, borrowed: false });
    const doc2 = JSON.parse(readFileSync(concurrencyStatePath(), "utf-8"));
    expect(doc2.slots[0].borrowedBy).toBe(4242);
    await releaseSlot(a.slotId);
  });

  it("hands off only the expected parent's loan", async () => {
    const a = await acquireSlot();
    expect(a.slotId).toBeTruthy();
    expect(await borrowSlot(a.slotId!, 4242)).toEqual({
      ok: true,
      borrowed: true,
    });

    // The child takes over its parent's loan atomically, without consuming
    // another pool slot.
    expect(await borrowSlot(a.slotId!, 5353, 4242)).toEqual({
      ok: true,
      borrowed: true,
    });
    let doc = JSON.parse(readFileSync(concurrencyStatePath(), "utf-8"));
    expect(doc.slots).toHaveLength(1);
    expect(doc.slots[0].borrowedBy).toBe(5353);

    // A same-pid handoff is not a re-entrant borrow.
    expect(await borrowSlot(a.slotId!, 5353, 5353)).toEqual({
      ok: true,
      borrowed: false,
    });

    // A stale parent pid must not steal a loan now held by somebody else.
    expect(await borrowSlot(a.slotId!, 6464, 4242)).toEqual({
      ok: true,
      borrowed: false,
    });
    doc = JSON.parse(readFileSync(concurrencyStatePath(), "utf-8"));
    expect(doc.slots[0].borrowedBy).toBe(5353);

    await unborrowSlot(a.slotId!, 5353);
    await releaseSlot(a.slotId);
  });

  it("owner cleanup clears a dead deeper handoff borrower", async () => {
    const a = await acquireSlot();
    const deadPid = await getDeadPid();
    expect(await borrowSlot(a.slotId!, process.pid)).toEqual({
      ok: true,
      borrowed: true,
    });
    expect(await borrowSlot(a.slotId!, deadPid, process.pid)).toEqual({
      ok: true,
      borrowed: true,
    });

    // The owner is finalizing after its child tree closed. It must not leave
    // the loan stranded on a descendant that exited without running finally.
    await unborrowSlot(a.slotId!, process.pid);
    const doc = JSON.parse(readFileSync(concurrencyStatePath(), "utf-8"));
    expect(doc.slots[0].borrowedBy).toBeUndefined();
    await releaseSlot(a.slotId);
  });

  it("returns {borrowed:false} for an unknown slot id", async () => {
    expect(await borrowSlot("does-not-exist", 1)).toEqual({
      ok: true,
      borrowed: false,
    });
  });

  it("returns {borrowed:false} for a genuinely missing state file", async () => {
    const path = concurrencyStatePath();
    if (existsSync(path)) rmSync(path);
    expect(await borrowSlot("does-not-exist", 1)).toEqual({
      ok: true,
      borrowed: false,
    });
  });

  it("borrowSlot input guards (empty / null id) → {borrowed:false}", async () => {
    expect(await borrowSlot("", 1)).toEqual({ ok: true, borrowed: false });
    expect(await borrowSlot(null as any, 1)).toEqual({
      ok: true,
      borrowed: false,
    });
  });

  it("concurrent borrows of the same live slot: exactly ONE wins (first-writer-wins)", async () => {
    const a = await acquireSlot();
    expect(a.slotId).toBeTruthy();
    const [r1, r2, r3] = await Promise.all([
      borrowSlot(a.slotId!, 4242),
      borrowSlot(a.slotId!, 4343),
      borrowSlot(a.slotId!, 4444),
    ]);
    const winners = [r1, r2, r3].filter((r) => r.borrowed);
    expect(winners).toHaveLength(1);
    // the winning pid is recorded on-disk; still exactly one pool entry
    const doc = JSON.parse(readFileSync(concurrencyStatePath(), "utf-8"));
    expect(doc.slots).toHaveLength(1);
    expect([4242, 4343, 4444]).toContain(doc.slots[0].borrowedBy);
    // clean up: unborrow the winner, then release the slot
    await unborrowSlot(a.slotId!, doc.slots[0].borrowedBy);
    await releaseSlot(a.slotId);
  });

  it("concurrent borrows from the SAME pid (parallel fan-out from one process): exactly ONE wins", async () => {
    const a = await acquireSlot();
    expect(a.slotId).toBeTruthy();
    // The parallel `tasks` subagent path runs every runAgent in the SAME
    // parent process, so every sibling passes the same pid. The win must be
    // attributed to the call that actually wrote the loan, not to "the loan
    // currently names my pid" — which EVERY same-pid sibling would satisfy
    // and which made a whole fan-out run against one pool slot.
    const results = await Promise.all(
      Array.from({ length: 8 }, () => borrowSlot(a.slotId!, process.pid)),
    );
    const winners = results.filter((r) => r.borrowed);
    expect(winners).toHaveLength(1);
    const doc = JSON.parse(readFileSync(concurrencyStatePath(), "utf-8"));
    expect(doc.slots).toHaveLength(1);
    expect(doc.slots[0].borrowedBy).toBe(process.pid);
    await unborrowSlot(a.slotId!, process.pid);
    await releaseSlot(a.slotId);
  });

  it("a same-pid re-borrow while the loan is live loses (the loan is not re-entrant)", async () => {
    const a = await acquireSlot();
    expect(await borrowSlot(a.slotId!, process.pid)).toEqual({
      ok: true,
      borrowed: true,
    });
    // While the loan is held, a second borrow by the same pid (a sibling
    // runAgent of a parallel fan-out) must lose — otherwise parallel
    // siblings would all share one pool slot.
    expect(await borrowSlot(a.slotId!, process.pid)).toEqual({
      ok: true,
      borrowed: false,
    });
    const doc = JSON.parse(readFileSync(concurrencyStatePath(), "utf-8"));
    expect(doc.slots[0].borrowedBy).toBe(process.pid);
    // After the loan is returned, the same pid may borrow again.
    await unborrowSlot(a.slotId!, process.pid);
    expect(await borrowSlot(a.slotId!, process.pid)).toEqual({
      ok: true,
      borrowed: true,
    });
    await unborrowSlot(a.slotId!, process.pid);
    await releaseSlot(a.slotId);
  });

  it("re-borrow after unborrow: a new borrower can take the freed loan", async () => {
    const a = await acquireSlot();
    expect(a.slotId).toBeTruthy();
    expect(await borrowSlot(a.slotId!, 4242)).toEqual({
      ok: true,
      borrowed: true,
    });
    await unborrowSlot(a.slotId!, 4242);
    expect(await borrowSlot(a.slotId!, 4343)).toEqual({
      ok: true,
      borrowed: true,
    });
    const doc = JSON.parse(readFileSync(concurrencyStatePath(), "utf-8"));
    expect(doc.slots).toHaveLength(1);
    expect(doc.slots[0].borrowedBy).toBe(4343);
    await unborrowSlot(a.slotId!, 4343);
    await releaseSlot(a.slotId);
  });

  it("borrowSlot on a slot owned by a dead pid → {borrowed:false} and reaps the entry", async () => {
    const deadPid = await getDeadPid();
    writeRaw(
      concurrencyStatePath(),
      JSON.stringify({
        slots: [{ slotId: "dead-owner", pid: deadPid, startedAt: "t0" }],
      }),
    );
    const res = await borrowSlot("dead-owner", 4242);
    expect(res).toEqual({ ok: true, borrowed: false });
    const doc = JSON.parse(readFileSync(concurrencyStatePath(), "utf-8"));
    expect(doc.slots).toHaveLength(0);
  });

  it("borrowSlot refuses and reaps a slot with a recycled owner pid", async () => {
    writeRaw(
      concurrencyStatePath(),
      JSON.stringify({
        slots: [
          {
            slotId: "recycled",
            pid: process.pid,
            startedAt: new Date(Date.now() - 86_400_000).toISOString(),
          },
        ],
      }),
    );
    __resetPidStartMemo();
    await expect(borrowSlot("recycled", 4242)).resolves.toEqual({
      ok: true,
      borrowed: false,
    });
    expect(readState().slots).toEqual([]);
  });

  it("unborrowSlot clears the loan only for the matching borrower pid", async () => {
    const a = await acquireSlot();
    expect(a.slotId).toBeTruthy();
    expect(await borrowSlot(a.slotId!, 4242)).toEqual({
      ok: true,
      borrowed: true,
    });
    // a foreign pid (a deeper chain level that re-borrowed it) must not be
    // clobbered: the loan is untouched
    await unborrowSlot(a.slotId!, 9999);
    let doc = JSON.parse(readFileSync(concurrencyStatePath(), "utf-8"));
    expect(doc.slots[0].borrowedBy).toBe(4242);
    await unborrowSlot(a.slotId!, 4242);
    doc = JSON.parse(readFileSync(concurrencyStatePath(), "utf-8"));
    expect(doc.slots[0].borrowedBy).toBeUndefined();
    // unborrowing a gone slot is a no-op (never throws)
    await expect(unborrowSlot("gone", 4242)).resolves.toBeUndefined();
    await releaseSlot(a.slotId);
  });

  it("a released slot cannot be borrowed (the entry is gone)", async () => {
    const a = await acquireSlot();
    expect(a.slotId).toBeTruthy();
    await releaseSlot(a.slotId);
    expect(await borrowSlot(a.slotId!, 4242)).toEqual({
      ok: true,
      borrowed: false,
    });
  });

  it("isSlotLendable: true fresh, false after borrow, false unknown, false no-file", async () => {
    const a = await acquireSlot();
    expect(a.slotId).toBeTruthy();
    expect(isSlotLendable(a.slotId!)).toBe(true); // fresh, live owner, unborrowed
    expect(await borrowSlot(a.slotId!, 4242)).toEqual({
      ok: true,
      borrowed: true,
    });
    expect(isSlotLendable(a.slotId!)).toBe(false); // now borrowed
    expect(isSlotLendable("does-not-exist")).toBe(false); // unknown id
    await unborrowSlot(a.slotId!, 4242);
    expect(isSlotLendable(a.slotId!)).toBe(true); // lendable again
    await releaseSlot(a.slotId);
    rmSync(concurrencyStatePath(), { force: true });
    expect(isSlotLendable(a.slotId!)).toBe(false); // missing state file
  });
});

describe("process session slot id", () => {
  afterEach(() => setProcessSlotId(null));

  it("set/get round-trip, and null on invalid values", () => {
    expect(getProcessSlotId()).toBeNull();
    setProcessSlotId("abc123");
    expect(getProcessSlotId()).toBe("abc123");
    setProcessSlotId(null);
    expect(getProcessSlotId()).toBeNull();
    setProcessSlotId("" as never);
    expect(getProcessSlotId()).toBeNull();
  });
});

describe("degradedPids", () => {
  it("returns live pids only (dead pids filtered)", async () => {
    const deadPid = await getDeadPid();
    writeRaw(
      concurrencyStatePath(),
      JSON.stringify({
        slots: [],
        degraded: [
          { pid: deadPid, at: "t0", reason: "queue-timeout" },
          { pid: process.pid, at: "t0", reason: "state-error" },
        ],
      }),
    );
    const pids = degradedPids();
    expect(pids.has(process.pid)).toBe(true);
    expect(pids.has(deadPid)).toBe(false);
  });

  it("returns an empty set with no state file", () => {
    expect(degradedPids().size).toBe(0);
  });

  it("degradedPids returns an empty Set on a malformed state file", () => {
    writeRaw(concurrencyStatePath(), "{not-json");
    expect(degradedPids().size).toBe(0);
  });

  it("recordDegradedRun never throws / repairs a corrupt state file with its marker", async () => {
    const path = concurrencyStatePath();
    writeRaw(path, "{not-json");
    await expect(recordDegradedRun("state-error")).resolves.toBeUndefined();
    // self-heal: the corrupt file is replaced by a valid document carrying
    // this process's degraded marker (the degraded-queue path still works
    // after a one-off truncation instead of staying bricked).
    const doc = JSON.parse(readFileSync(path, "utf-8"));
    expect(doc.degraded).toHaveLength(1);
    expect(doc.degraded[0]).toMatchObject({
      pid: process.pid,
      reason: "state-error",
    });
  });
});

describe("readUserWaitTools", () => {
  const settingsPath = () =>
    join(process.env.PI_CODING_AGENT_DIR!, "settings.json");

  it("defaults to ask_user + plannotator_submit_plan + dangerous_tool when the setting is missing", () => {
    expect(readUserWaitTools()).toEqual([
      "ask_user",
      "plannotator_submit_plan",
      "dangerous_tool",
    ]);
  });

  it("returns a valid list as-is (trimmed)", () => {
    writeRaw(
      settingsPath(),
      JSON.stringify({
        little_coder: { concurrency_user_wait_tools: [" ask_user ", "myTool"] },
      }),
    );
    expect(readUserWaitTools()).toEqual(["ask_user", "myTool"]);
  });

  it("honors an EXPLICIT empty array (feature disabled)", () => {
    writeRaw(
      settingsPath(),
      JSON.stringify({ little_coder: { concurrency_user_wait_tools: [] } }),
    );
    expect(readUserWaitTools()).toEqual([]);
  });

  it("drops invalid entries (non-strings, blank strings)", () => {
    writeRaw(
      settingsPath(),
      JSON.stringify({
        little_coder: {
          concurrency_user_wait_tools: ["ask_user", 42, "  ", null],
        },
      }),
    );
    expect(readUserWaitTools()).toEqual(["ask_user"]);
  });

  it("returns [] (feature disabled) when ALL entries are invalid", () => {
    writeRaw(
      settingsPath(),
      JSON.stringify({
        little_coder: { concurrency_user_wait_tools: [42, null, "  "] },
      }),
    );
    expect(readUserWaitTools()).toEqual([]);
  });

  it("falls back to the default for non-array values", () => {
    for (const bad of ["ask_user", 42, null, { ask_user: true }]) {
      writeRaw(
        settingsPath(),
        JSON.stringify({ little_coder: { concurrency_user_wait_tools: bad } }),
      );
      expect(readUserWaitTools()).toEqual([
        "ask_user",
        "plannotator_submit_plan",
        "dangerous_tool",
      ]);
    }
  });

  it("falls back to the default on a malformed settings file", () => {
    writeRaw(settingsPath(), "{not-json");
    expect(readUserWaitTools()).toEqual([
      "ask_user",
      "plannotator_submit_plan",
      "dangerous_tool",
    ]);
  });
});

describe("isSlotBorrowed", () => {
  it("false for a fresh (unborrowed) slot, true while borrowed", async () => {
    const a = await acquireSlot();
    expect(a.slotId).toBeTruthy();
    expect(isSlotBorrowed(a.slotId!)).toBe(false);
    expect(await borrowSlot(a.slotId!, 4242)).toEqual({
      ok: true,
      borrowed: true,
    });
    expect(isSlotBorrowed(a.slotId!)).toBe(true);
    await unborrowSlot(a.slotId!, 4242);
    expect(isSlotBorrowed(a.slotId!)).toBe(false);
    await releaseSlot(a.slotId);
  });

  it("false for an unknown slot id (valid state, no such entry)", async () => {
    const a = await acquireSlot();
    expect(a.slotId).toBeTruthy();
    expect(isSlotBorrowed("does-not-exist")).toBe(false);
    await releaseSlot(a.slotId);
  });

  it("true on a MISSING state file (fail-safe: keep holding, never orphan a loan)", async () => {
    const a = await acquireSlot();
    expect(a.slotId).toBeTruthy();
    rmSync(concurrencyStatePath(), { force: true });
    expect(isSlotBorrowed(a.slotId!)).toBe(true);
    await releaseSlot(a.slotId);
  });

  it("true on a MALFORMED state file (fail-safe: keep holding)", () => {
    writeRaw(concurrencyStatePath(), "{not-json");
    expect(isSlotBorrowed("anything")).toBe(true);
  });

  it("input guards (empty / non-string id) → false", () => {
    expect(isSlotBorrowed("")).toBe(false);
    expect(isSlotBorrowed(null as never)).toBe(false);
  });
});
