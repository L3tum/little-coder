import {
  describe,
  expect,
  it,
  beforeEach,
  afterEach,
  vi,
  type MockInstance,
} from "vitest";
import { spawn } from "node:child_process";
import {
  mkdtempSync,
  writeFileSync,
  rmSync,
  readFileSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  acquireSlot,
  concurrencyStatePath,
  readMaxConcurrency,
  releaseSlot,
  pidAlive,
  DEFAULT_MAX_CONCURRENCY,
  CONCURRENCY_STATE_FILE,
  BYTES_PER_SLOT,
  MIN_EFFECTIVE_CONCURRENCY,
  effectiveMaxConcurrency,
} from "./concurrency.mjs";
import { freemem } from "node:os";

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
    // Give the poll loop a couple of cycles while full.
    await new Promise((r) => setTimeout(r, 40));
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
    await new Promise((r) => setTimeout(r, 20));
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
    const waiting = acquireSlot({ waitMs: 5 });
    await new Promise((r) => setTimeout(r, 20));
    // Bump the cap to 2 — the next poll must register without a release.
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

  it("releaseSlot(null) is a no-op (never throws)", async () => {
    await expect(releaseSlot(null)).resolves.toBeUndefined();
    await expect(releaseSlot(undefined)).resolves.toBeUndefined();
  });

  it("malformed state file degrades to run-anyway (never throws)", async () => {
    writeRaw(concurrencyStatePath(), "{not-json");
    const res = await acquireSlot({ waitMs: 5 });
    expect(res).toEqual({ ok: true, slotId: null, degraded: true });
    // the corrupt file is never clobbered
    expect(readFileSync(concurrencyStatePath(), "utf-8")).toBe("{not-json");
  });

  it("a non-object state root degrades (the writer refuses it)", async () => {
    writeRaw(concurrencyStatePath(), "[1, 2]");
    const res = await acquireSlot({ waitMs: 5 });
    expect(res).toEqual({ ok: true, slotId: null, degraded: true });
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
    await new Promise((r) => setTimeout(r, 20));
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
    expect(res).toEqual({ ok: true, slotId: null, degraded: true });
    expect(Date.now() - started).toBeGreaterThanOrEqual(40);
    // ran anyway: did not register a second slot (only the held one remains)
    expect(readState().slots).toHaveLength(1);
    await releaseSlot(held.slotId);
  });

  it("onWait is throttled while the pool stays full at the same count", async () => {
    writeRaw(
      join(process.env.PI_CODING_AGENT_DIR!, "settings.json"),
      JSON.stringify({ little_coder: { max_concurrency: 1 } }),
    );
    const held = await acquireSlot();
    expect(held.slotId).toBeTruthy();
    const waits: Array<[number, number]> = [];
    // 500 ms throttle with 5 ms polls: fires once immediately, then stays
    // throttled (count unchanged) for the 30 ms window below.
    const resPromise = acquireSlot({
      onWait: (count, max) => waits.push([count, max]),
      waitMs: 5,
      notifyThrottleMs: 500,
      maxWaitMs: 10000,
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(waits.length).toBe(1);
    expect(waits[0]).toEqual([1, 1]);
    // no slot held yet — release the held one and let the waiter finish
    await releaseSlot(held.slotId);
    await resPromise;
  });
});
