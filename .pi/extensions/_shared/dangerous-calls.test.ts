import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { performance } from "node:perf_hooks";
import {
  existsSync,
  mkdtempSync,
  writeFileSync,
  rmSync,
  readFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  recordDangerousCall,
  drainDangerousCallWrites,
  redactDangerousCommand,
  listDangerousCalls,
  listDangerousCallsAsync,
  reapDangerousCalls,
  reapDangerousCallsAsync,
  readDangerousCall,
  isDangerousCallOwnerGone,
  isDangerousCallOwnerGoneAsync,
  dangerousCallsStatePath,
  DANGEROUS_CALLS_STATE_FILE,
  DANGEROUS_CALL_TTL_MS,
  DANGEROUS_DEAD_GRACE_MS,
  DANGEROUS_COMMAND_MAX_CHARS,
  DANGEROUS_RECENT_MAX,
  DANGEROUS_SECRET_REDACTION,
  DANGEROUS_CALL_MAX_RECORDS,
} from "./dangerous-calls.mjs";
import {
  PID_START_BATCH_CONCURRENCY,
  PID_START_BATCH_MAX,
  __resetPidStartMemo,
} from "./concurrency.mjs";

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

// Unit tests for the shared dangerous-call store (per-session flags for
// dangerous-scope bash invocations). Hermetic: PI_CODING_AGENT_DIR points
// at a scratch dir (same pattern as pending-prompt-outbox.test.ts).

const tmpRoots: string[] = [];
const prevAgentDir = process.env.PI_CODING_AGENT_DIR;

function mkTmp(name: string): string {
  const p = mkdtempSync(join(tmpdir(), `lc-dangerous-${name}-`));
  tmpRoots.push(p);
  return p;
}

function readRaw(): { records: unknown[] } {
  return JSON.parse(readFileSync(dangerousCallsStatePath(), "utf-8"));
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

/** A valid record whose live pid is RECYCLED: holder (this test process)
 *  demonstrably started 24 h after the recorded `lastSeen`. */
function recycledRecord(overrides: Record<string, unknown> = {}) {
  return {
    sessionId: "recycled-1",
    pid: process.pid, // live — but the holder predates nothing 24 h old
    count: 3,
    lastCommand: "rm -rf /",
    lastDecision: "denied",
    firstSeen: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString(),
    lastSeen: new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString(),
    recent: [],
    ...overrides,
  };
}

/** A record with an explicit lastSeen age (ms ago), live own pid. */
function agedRecord(
  ageMs: number,
  sessionId = "aged",
): Record<string, unknown> {
  return {
    sessionId,
    pid: process.pid,
    count: 1,
    lastCommand: "curl http://x",
    lastDecision: "approved",
    firstSeen: new Date(Date.now() - ageMs).toISOString(),
    lastSeen: new Date(Date.now() - ageMs).toISOString(),
    recent: [],
  };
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

/** Count ps children and observe whether the state sidecar lock is held. */
function installDangerousProbeDouble() {
  const calls: Array<{ lockHeld: boolean; pids: number[] }> = [];
  let active = 0;
  let maxActive = 0;
  vi.mocked(spawn).mockImplementation(((cmd: string, args: string[]) => {
    if (cmd !== "ps") return childProcessMock.actualSpawn(cmd, args);
    const pidText = String(args?.at(-1) ?? "");
    const pids = pidText.split(",").map(Number);
    calls.push({
      lockHeld: existsSync(`${dangerousCallsStatePath()}.lock`),
      pids,
    });
    active += 1;
    maxActive = Math.max(maxActive, active);
    const child = fakeProbeChild(probeOutput(args));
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

afterEach(async () => {
  await drainDangerousCallWrites();
  vi.restoreAllMocks();
  vi.mocked(spawn).mockReset();
  vi.mocked(spawnSync).mockReset();
  vi.mocked(spawn).mockImplementation(childProcessMock.actualSpawn);
  vi.mocked(spawnSync).mockImplementation(childProcessMock.actualSpawnSync);
  __resetPidStartMemo();
  if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
  for (const p of tmpRoots.splice(0))
    rmSync(p, { recursive: true, force: true });
});

describe("recordDangerousCall", () => {
  it("writes a record with this process's pid and the given fields", async () => {
    const res = await recordDangerousCall({
      sessionId: "s1",
      command: "rm -rf ./build",
      decision: "approved",
    });
    expect(res.ok).toBe(true);
    const records = readRaw().records;
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      sessionId: "s1",
      pid: process.pid,
      count: 1,
      lastCommand: "rm -rf ./build",
      lastDecision: "approved",
    });
    const rec = records[0] as Record<string, unknown>;
    expect(typeof rec.firstSeen).toBe("string");
    expect(typeof rec.lastSeen).toBe("string");
    expect(rec.recent).toHaveLength(1);
  });

  it("a second call for the SAME session accumulates count + ring and keeps firstSeen", async () => {
    await recordDangerousCall({
      sessionId: "s1",
      command: "kill 123",
      decision: "denied",
    });
    const first = readRaw().records[0] as Record<string, unknown>;
    const firstSeen = first.firstSeen as string;
    await recordDangerousCall({
      sessionId: "s1",
      command: "kill 456",
      decision: "auto-allowed",
    });
    const records = readRaw().records;
    expect(records).toHaveLength(1); // still ONE record per session
    const rec = records[0] as Record<string, unknown>;
    expect(rec.count).toBe(2);
    expect(rec.lastCommand).toBe("kill 456");
    expect(rec.lastDecision).toBe("auto-allowed");
    expect(rec.firstSeen).toBe(firstSeen);
    expect(
      (rec.recent as unknown[]).map((r) => (r as { command: string }).command),
    ).toEqual(["kill 123", "kill 456"]);
  });

  it("keeps one record per sessionId (no cross-session interference)", async () => {
    await recordDangerousCall({
      sessionId: "a",
      command: "x",
      decision: "denied",
    });
    await recordDangerousCall({
      sessionId: "b",
      command: "y",
      decision: "approved",
    });
    const records = readRaw().records as Array<Record<string, unknown>>;
    expect(records.map((r) => r.sessionId).sort()).toEqual(["a", "b"]);
  });

  it("falls back to a pid key for sessions without an id (in-memory)", async () => {
    await recordDangerousCall({
      sessionId: null,
      command: "x",
      decision: "denied",
    });
    await recordDangerousCall({ command: "y", decision: "denied" } as any);
    const records = readRaw().records;
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      sessionId: `pid:${process.pid}`,
      count: 2,
    });
  });

  it("truncates commands to DANGEROUS_COMMAND_MAX_CHARS", async () => {
    // A long path sweep: redaction-neutral, so the assertion below is about
    // the CAP alone (see the redaction suite for what the text becomes).
    await recordDangerousCall({
      sessionId: "s1",
      command: "rm -rf build/".repeat(
        Math.ceil((DANGEROUS_COMMAND_MAX_CHARS + 100) / 13),
      ),
      decision: "denied",
    });
    const rec = readRaw().records[0] as Record<string, unknown>;
    expect((rec.lastCommand as string).length).toBe(
      DANGEROUS_COMMAND_MAX_CHARS,
    );
    expect(
      ((rec.recent as Array<Record<string, unknown>>)[0].command as string)
        .length,
    ).toBe(DANGEROUS_COMMAND_MAX_CHARS);
  });

  it("caps the recent ring at DANGEROUS_RECENT_MAX (newest kept)", async () => {
    for (let i = 0; i < DANGEROUS_RECENT_MAX + 3; i++) {
      await recordDangerousCall({
        sessionId: "s1",
        command: `c${i}`,
        decision: "denied",
      });
    }
    const rec = readRaw().records[0] as Record<string, unknown>;
    const recent = rec.recent as Array<Record<string, unknown>>;
    expect(rec.count).toBe(DANGEROUS_RECENT_MAX + 3);
    expect(recent).toHaveLength(DANGEROUS_RECENT_MAX);
    // Oldest three were dropped from the ring; newest is last.
    expect(recent[0].command).toBe("c3");
    expect(recent[recent.length - 1].command).toBe(
      `c${DANGEROUS_RECENT_MAX + 2}`,
    );
  });

  it("repairs a malformed state file and records the call", async () => {
    writeFileSync(dangerousCallsStatePath(), "{not json");
    const res = await recordDangerousCall({
      sessionId: "s1",
      command: "rm -rf /",
      decision: "denied",
    });
    expect(res.ok).toBe(true);
    expect(readRaw().records).toHaveLength(1);
    expect(readRaw().records[0]).toMatchObject({ sessionId: "s1" });
  });

  it("repairs a truncated file without losing a live record", async () => {
    const live = agedRecord(0, "live");
    const raw = JSON.stringify({ records: [live] }, null, 2);
    writeFileSync(dangerousCallsStatePath(), raw.slice(0, -1));

    const res = await recordDangerousCall({
      sessionId: "new-session",
      command: "rm -rf /",
      decision: "denied",
    });
    expect(res.ok).toBe(true);
    const records = readRaw().records as Array<Record<string, unknown>>;
    expect(records.map((record) => record.sessionId).sort()).toEqual([
      "live",
      "new-session",
    ]);
    expect(records.find((record) => record.sessionId === "live")?.count).toBe(
      1,
    );
  });

  it("concurrent marks for DIFFERENT sessions merge (no clobber)", async () => {
    await Promise.all([
      recordDangerousCall({ sessionId: "a", command: "x", decision: "denied" }),
      recordDangerousCall({
        sessionId: "b",
        command: "y",
        decision: "approved",
      }),
      recordDangerousCall({
        sessionId: "c",
        command: "z",
        decision: "auto-allowed",
      }),
    ]);
    const ids = (readRaw().records as Array<Record<string, unknown>>)
      .map((r) => r.sessionId)
      .sort();
    expect(ids).toEqual(["a", "b", "c"]);
  });

  it("concurrent marks for the SAME session accumulate without clobbering", async () => {
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, index) =>
        recordDangerousCall({
          sessionId: "shared-session",
          command: `command-${index}`,
          decision: "denied",
        }),
      ),
    );
    expect(results.every((result) => result.ok)).toBe(true);
    const records = readRaw().records as Array<Record<string, unknown>>;
    expect(records).toHaveLength(1);
    expect(records[0].count).toBe(12);
    const recent = records[0].recent as Array<Record<string, unknown>>;
    expect(recent).toHaveLength(12);
    expect(new Set(recent.map((r) => r.command)).size).toBe(12);
  });
});

describe("dangerous-call durable scale and lock boundaries", () => {
  it("batches and dedupes PID probes outside the settings lock", async () => {
    allowFakePids();
    const probe = installDangerousProbeDouble();
    const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString();
    const records: Array<Record<string, unknown>> = Array.from(
      { length: PID_START_BATCH_MAX * 2 + 17 },
      (_, index) => ({
        ...agedRecord(Date.now() - Date.parse(old), `prompt-${index}`),
        pid: 100_000 + index,
      }),
    );
    const first = records[0]!;
    // Different lastSeen values for one PID share a raw probe; exact pairs
    // are deduped as well.
    records.push(
      {
        ...first,
        sessionId: "same-pid-older",
        lastSeen: new Date(Date.parse(old) - 1000).toISOString(),
      },
      {
        ...first,
        sessionId: "same-pid-older-2",
        lastSeen: new Date(Date.parse(old) - 2000).toISOString(),
      },
      { ...first, sessionId: "same-pid-duplicate" },
    );
    writeFileSync(dangerousCallsStatePath(), JSON.stringify({ records }));

    const result = await recordDangerousCall({
      sessionId: "new-session",
      command: "rm -rf /",
      decision: "denied",
    });
    expect(result.ok).toBe(true);
    const expectedBatches = Math.ceil(
      (PID_START_BATCH_MAX * 2 + 17) / PID_START_BATCH_MAX,
    );
    expect(probe.calls).toHaveLength(expectedBatches);
    expect(probe.maxActive).toBeLessThanOrEqual(PID_START_BATCH_CONCURRENCY);
    expect(probe.calls.every((call) => !call.lockHeld)).toBe(true);
    // All preview rows are beyond the TTL and are reaped under the lock;
    // only the newly marked session remains.
    expect(readRaw().records).toHaveLength(1);
    expect(readRaw().records[0]).toMatchObject({ sessionId: "new-session" });
  });

  it("reaps stale rows before counting durable cap overflow", async () => {
    const stale = agedRecord(DANGEROUS_CALL_TTL_MS + 1000, "stale");
    writeFileSync(
      dangerousCallsStatePath(),
      JSON.stringify({
        records: [stale, agedRecord(0, "live-1"), agedRecord(0, "live-2")],
        maxRecords: 2,
      }),
    );

    const first = await recordDangerousCall({
      sessionId: "new-1",
      command: "x",
      decision: "denied",
    });
    expect(first.ok).toBe(true);
    expect(first.overflow).toBe(true);
    let doc = JSON.parse(
      readFileSync(dangerousCallsStatePath(), "utf-8"),
    ) as any;
    expect(doc.records.map((r: any) => r.sessionId)).toEqual([
      "live-2",
      "new-1",
    ]);
    expect(doc.maxRecords).toBe(2);
    expect(doc.maxRecords).toBeLessThanOrEqual(DANGEROUS_CALL_MAX_RECORDS);
    expect(doc.overflow).toBe(true);
    // The stale row was reaped, not counted as cap overflow; only live-1
    // was evicted to make room for new-1.
    expect(doc.overflowDetails.droppedRecords).toBe(1);
    expect(first.overflowDetails?.droppedRecords).toBe(1);

    const second = await recordDangerousCall({
      sessionId: "new-2",
      command: "y",
      decision: "approved",
    });
    expect(second.ok).toBe(true);
    doc = JSON.parse(readFileSync(dangerousCallsStatePath(), "utf-8"));
    expect(doc.records.map((r: any) => r.sessionId)).toEqual([
      "new-1",
      "new-2",
    ]);
    expect(doc.overflowDetails.droppedRecords).toBe(2);
  });

  it("caps legacy documents on reads and direct reaping", async () => {
    const records = Array.from({ length: 4 }, (_, index) =>
      agedRecord(0, `session-${index}`),
    );
    writeFileSync(
      dangerousCallsStatePath(),
      JSON.stringify({ records, maxRecords: 2 }),
    );
    expect(listDangerousCalls().map((r) => r.sessionId)).toEqual([
      "session-2",
      "session-3",
    ]);
    await expect(listDangerousCallsAsync()).resolves.toMatchObject([
      { sessionId: "session-2" },
      { sessionId: "session-3" },
    ]);

    const oversized = Array.from(
      { length: DANGEROUS_CALL_MAX_RECORDS + 1 },
      (_, index) => agedRecord(0, `hard-${index}`),
    );
    const kept = reapDangerousCalls(oversized);
    expect(kept).toHaveLength(DANGEROUS_CALL_MAX_RECORDS);
    expect(kept[0].sessionId).toBe("hard-1");
    expect(kept.at(-1)?.sessionId).toBe(`hard-${DANGEROUS_CALL_MAX_RECORDS}`);
  });
});

describe("listDangerousCalls / readDangerousCall", () => {
  it("missing file → [] and readDangerousCall → null", () => {
    expect(listDangerousCalls()).toEqual([]);
    expect(readDangerousCall("nope")).toBeNull();
    expect(readDangerousCall(null)).toBeNull();
  });

  it("drops malformed records (and malformed state file → [])", async () => {
    await recordDangerousCall({
      sessionId: "good",
      command: "x",
      decision: "denied",
    });
    const raw = readRaw();
    raw.records.push({ sessionId: "no-pid" }, null, 7, { pid: 1 });
    writeFileSync(dangerousCallsStatePath(), JSON.stringify(raw));
    expect(listDangerousCalls().map((r) => r.sessionId)).toEqual(["good"]);
    writeFileSync(dangerousCallsStatePath(), "]]not json");
    expect(listDangerousCalls()).toEqual([]);
  });

  it("readDangerousCall matches the exact sessionId", async () => {
    await recordDangerousCall({
      sessionId: "s1",
      command: "x",
      decision: "denied",
    });
    await recordDangerousCall({
      sessionId: "s2",
      command: "y",
      decision: "approved",
    });
    expect(readDangerousCall("s1")).toMatchObject({
      sessionId: "s1",
      lastCommand: "x",
    });
    expect(readDangerousCall("s2")).toMatchObject({
      sessionId: "s2",
      lastCommand: "y",
    });
    expect(readDangerousCall("s3")).toBeNull();
  });
});

describe("owner-gone rule + reaping", () => {
  it("own pid with a recent lastSeen is NOT gone (sync and async agree)", async () => {
    await recordDangerousCall({
      sessionId: "s1",
      command: "x",
      decision: "denied",
    });
    const rec = listDangerousCalls()[0];
    expect(isDangerousCallOwnerGone(rec)).toBe(false);
    await expect(isDangerousCallOwnerGoneAsync(rec)).resolves.toBe(false);
    expect(listDangerousCalls().map((r) => r.sessionId)).toEqual(["s1"]);
    await expect(listDangerousCallsAsync()).resolves.toMatchObject([
      { sessionId: "s1" },
    ]);
  });

  it("dead-pid records survive the grace window, then are reaped (sync + async twin)", async () => {
    const dead = await getDeadPid();
    const fresh = {
      sessionId: "dead-fresh",
      pid: dead,
      count: 1,
      lastCommand: "rm x",
      lastDecision: "denied",
      firstSeen: new Date().toISOString(),
      lastSeen: new Date().toISOString(),
      recent: [],
    };
    const expired = {
      ...fresh,
      sessionId: "dead-old",
      lastSeen: new Date(
        Date.now() - DANGEROUS_DEAD_GRACE_MS - 1000,
      ).toISOString(),
    };
    writeFileSync(
      dangerousCallsStatePath(),
      JSON.stringify({ records: [fresh, expired] }),
    );
    // Within the grace: kept (dead-pid tolerance — the record stays
    // readable), and the owner is judged gone.
    expect(listDangerousCalls().map((r) => r.sessionId)).toEqual([
      "dead-fresh",
    ]);
    expect(isDangerousCallOwnerGone(fresh)).toBe(true);
    await expect(isDangerousCallOwnerGoneAsync(fresh)).resolves.toBe(true);
    // Past the grace: reaped by both twins.
    const now = Date.now();
    expect(reapDangerousCalls([expired], now)).toEqual([]);
    await expect(reapDangerousCallsAsync([expired], now)).resolves.toEqual([]);
    expect(reapDangerousCalls([fresh], now).map((r) => r.sessionId)).toEqual([
      "dead-fresh",
    ]);
    await expect(reapDangerousCallsAsync([fresh], now)).resolves.toHaveLength(
      1,
    );
  });

  it("recycled-pid owner counts as gone (past grace reaped); the tolerance window is the documented TTL-backstopped blind spot", () => {
    const recycled = recycledRecord();
    writeFileSync(
      dangerousCallsStatePath(),
      JSON.stringify({ records: [recycled] }),
    );
    // lastSeen is 24 h ago and the current holder of the pid demonstrably
    // started after it → gone, past the 1 h grace → reaped.
    expect(listDangerousCalls()).toEqual([]);
    // TOLERANCE-WINDOW GHOST: a recycled holder that grabbed the pid within
    // the probe's tolerance of the recorded lastSeen can never be proven
    // gone — the verdict stays false and the record is kept. Same
    // documented blind spot as the outbox; the unconditional TTL is the
    // backstop that keeps the file bounded.
    const ghost = recycledRecord({
      lastSeen: new Date().toISOString(),
      firstSeen: new Date().toISOString(),
    });
    expect(isDangerousCallOwnerGone(ghost)).toBe(false);
    expect(reapDangerousCalls([ghost], Date.now())).toHaveLength(1);
  });

  it("TTL reaps past it regardless of the owner verdict", () => {
    const aged = agedRecord(DANGEROUS_CALL_TTL_MS + 1000);
    // The verdict on this record is irrelevant: TTL is unconditional (a
    // long-lived owner reaches TTL with verdict false; a tolerance-window
    // ghost reaches it with verdict false forever — one rule covers both).
    expect(reapDangerousCalls([aged], Date.now())).toEqual([]);
    // Inside the TTL it stays.
    expect(
      reapDangerousCalls([agedRecord(60_000)], Date.now()).map(
        (r) => r.sessionId,
      ),
    ).toEqual(["aged"]);
  });

  it("reap drops malformed input safely (null / non-array / junk)", () => {
    expect(reapDangerousCalls(null)).toEqual([]);
    expect(reapDangerousCalls("x")).toEqual([]);
    expect(reapDangerousCalls([null, {}, { sessionId: "" }])).toEqual([]);
  });
});

describe("redactDangerousCommand (secrets never reach the store)", () => {
  // Exact-match: the KEY NAME (what the operator needs to recognise the
  // call) survives, the VALUE never does.
  const cases: Array<[string, string]> = [
    // curl -H bearer header (a MULTI-WORD value: scheme + credential).
    [
      'curl -H "Authorization: bearer sk-proj-abcdefghijklmnop" https://api.openai.com/v1/models',
      'curl -H "Authorization: [redacted]" https://api.openai.com/v1/models',
    ],
    // gh api with an inline token header.
    [
      'gh api /user -H "Authorization: token gho_1234567890abcdef1234567890abcdef"',
      'gh api /user -H "Authorization: [redacted]"',
    ],
    // single-quoted header (the JSON body below keeps its non-secret keys).
    [
      "curl -H 'X-Api-Key: abc123' https://api/x",
      "curl -H 'X-Api-Key: [redacted]' https://api/x",
    ],
    // query-parameter secret.
    [
      "curl 'https://api.example.com/v1?access_token=secret123&x=1'",
      "curl 'https://api.example.com/v1?access_token=[redacted]'",
    ],
    // --password=p (bare) and the quoted form (spaces included).
    [
      "mysql --password=p@ssw0rd -h db.internal",
      "mysql --password=[redacted] -h db.internal",
    ],
    [
      "mysql --password='p w s' -h db.internal",
      "mysql --password=[redacted] -h db.internal",
    ],
    // A quoted value after a SPACE-separated option is also one credential,
    // including its spaces. Keep the useful option name, not the payload.
    [
      'deploy --token "abc def" --verbose',
      "deploy --token [redacted] --verbose",
    ],
    ["deploy --token 'abc def'", "deploy --token [redacted]"],
    ['deploy --token "abc def', "deploy --token [redacted]"],
    ["deploy --token \"abc\"'def'", "deploy --token [redacted]"],
    [
      "deploy --token abc\\ def --verbose",
      "deploy --token [redacted] --verbose",
    ],
    ['deploy --token="abc def', "deploy --token=[redacted]"],
    ["sh -c 'deploy --token \"abc def\"'", "sh -c 'deploy --token [redacted]'"],
    ["deploy --token \"abc 'def'\"", "deploy --token [redacted]"],
    ['deploy --token "abc \\"def\\" rest"', "deploy --token [redacted]"],
    // curl's short user option and URL userinfo use a different grammar
    // from key=value assignments: mask only the password, retain context.
    [
      "curl -u user:password123 https://api.example.com/v1",
      "curl -u user:[redacted] https://api.example.com/v1",
    ],
    [
      'curl --user "user:password123" https://api.example.com/v1',
      'curl --user "user:[redacted]" https://api.example.com/v1',
    ],
    [
      "curl -uuser:password123 https://api.example.com/v1",
      "curl -uuser:[redacted] https://api.example.com/v1",
    ],
    [
      "curl --user=user:password123 https://api.example.com/v1",
      "curl --user=user:[redacted] https://api.example.com/v1",
    ],
    [
      "curl -HAuthorization:Bearer secret123 https://example.com",
      "curl -HAuthorization:[redacted] https://example.com",
    ],
    [
      'curl -HAuthorization:"Bearer secret123" https://example.com',
      "curl -HAuthorization:[redacted] https://example.com",
    ],
    [
      'curl https://url-user:"urlpass 123"@example.com/v1',
      "curl https://url-user:[redacted]@example.com/v1",
    ],
    [
      "curl https://url-user:urlpass\\ 123@example.com/v1",
      "curl https://url-user:[redacted]@example.com/v1",
    ],
    [
      'curl -u"user:password123" https://api.example.com/v1',
      'curl -u"user:[redacted]" https://api.example.com/v1',
    ],
    [
      "curl -u 'user:pa'\\''ss' https://api.example.com/v1",
      "curl -u 'user:[redacted]' https://api.example.com/v1",
    ],
    [
      "curl -u user:pa\\ ss https://api.example.com/v1",
      "curl -u user:[redacted] https://api.example.com/v1",
    ],
    ['curl -u "user:password123 with spaces', 'curl -u "user:[redacted]"'],
    [
      `sh -c 'curl -uuser:password123 https://example.com'`,
      "sh -c 'curl -uuser:[redacted] https://example.com'",
    ],
    [
      `sh -c 'curl -HAuthorization:Bearer secret123 https://example.com'`,
      "sh -c 'curl -HAuthorization:[redacted] https://example.com'",
    ],
    [
      `sh -c 'curl -H "Authorization: Bearer secret123" https://example.com'`,
      `sh -c 'curl -H "Authorization: [redacted]" https://example.com'`,
    ],
    [
      "eval curl -u user:password123 https://example.com",
      "eval curl -u user:[redacted] https://example.com",
    ],
    [
      "eval curl -HAuthorization:Bearer secret123 https://example.com",
      "eval curl -HAuthorization:[redacted] https://example.com",
    ],
    [
      "curl https://user:password123@example.com/v1",
      "curl https://user:[redacted]@example.com/v1",
    ],
    [
      "sudo curl -u user:password123 https://api.example.com/v1",
      "sudo curl -u user:[redacted] https://api.example.com/v1",
    ],
    [
      "curl 2>&1 -u user:password123 https://api.example.com/v1",
      "curl 2>&1 -u user:[redacted] https://api.example.com/v1",
    ],
    [
      "/usr/bin/curl -u user:password123 https://api.example.com/v1",
      "/usr/bin/curl -u user:[redacted] https://api.example.com/v1",
    ],
    [
      'curl "https://example.com/a;b" -u user:password123',
      'curl "https://example.com/a;b" -u user:[redacted]',
    ],
    // env assignment + JSON request body.
    [
      "export API_KEY=sk-abcdefghij0123456789 && curl https://x",
      "export API_KEY=[redacted] && curl https://x",
    ],
    [
      `curl -X POST -d '{"token":"abc123","name":"bob"}' https://api/x`,
      `curl -X POST -d '{"token":"[redacted]","name":"bob"}' https://api/x`,
    ],
    // Shell operators terminate unquoted values; they must survive so the
    // following command is still recognized as a command boundary.
    [
      "deploy --token abc; curl -u user:password123 https://example.com",
      "deploy --token [redacted]; curl -u user:[redacted] https://example.com",
    ],
    // Shell option spellings and nested command forms.
    [
      "sh -c -- 'deploy --token \"abc def\"'",
      "sh -c -- 'deploy --token [redacted]'",
    ],
    [
      "/bin/sh -c 'deploy --token \"abc def\"'",
      "/bin/sh -c 'deploy --token [redacted]'",
    ],
    [
      "bash -x -c 'deploy --token \"abc def\"'",
      "bash -x -c 'deploy --token [redacted]'",
    ],
    [
      "eval 'echo hi;' 'curl -u user:password123 https://example.com'",
      "eval 'echo hi;' 'curl -u user:[redacted] https://example.com'",
    ],
    ['deploy "--token" "abc def"', "deploy --token [redacted]"],
    [
      'curl "--user=user:password123" https://example.com',
      "curl --user=user:[redacted] https://example.com",
    ],
    // A terminal backslash in a truncated quoted value is still a value.
    ['deploy --token "abc\\', "deploy --token [redacted]"],
    ['curl -u "user:password123\\', 'curl -u "user:[redacted]"'],
    // Command substitutions execute even when enclosed in double quotes.
    [
      'echo "$(curl -u user:password123 https://example.com)"',
      'echo "$(curl -u user:[redacted] https://example.com)"',
    ],
    [
      String.raw`echo "$(deploy --token \"abc def\")"`,
      'echo "$(deploy --token [redacted])"',
    ],
    [
      "result=$(curl -u user:password123 https://example.com)",
      "result=$(curl -u user:[redacted] https://example.com)",
    ],
    [
      "if curl -u user:password123 https://example.com; then echo ok; fi",
      "if curl -u user:[redacted] https://example.com; then echo ok; fi",
    ],
    // Single-quoted backslashes are literal and must not grow on each pass.
    ["curl -u 'u\\s:p' https://x", "curl -u 'u\\s:[redacted]' https://x"],
    // A substitution used as a credential is itself secret material.
    ["deploy --token $(echo s3cr3t)", "deploy --token [redacted]"],
    ["deploy --token `echo s3cr3t`", "deploy --token [redacted]"],
    [
      "curl -u user:$(echo password123) https://example.com",
      "curl -u user:[redacted] https://example.com",
    ],
    [
      "curl https://user:$(echo urlpass123)@example.com/v1",
      "curl https://user:[redacted]@example.com/v1",
    ],
    // Quotes can be concatenated inside an option name, and shell quote
    // removal also applies to backslash and ANSI-C spellings.
    ["deploy --to''ken=s3cr3t", "deploy --token=[redacted]"],
    ["deploy --to''ken=\"abc def\"", "deploy --token=[redacted]"],
    [String.raw`deploy --to\ken abc123`, "deploy --token [redacted]"],
    ["deploy $'--token' abc123", "deploy --token [redacted]"],
    ["deploy $'--to\\x6b''en' abc123", "deploy --token [redacted]"],
    ['export "API_KEY"=abc123', "export API_KEY=[redacted]"],
    [String.raw`export API\_KEY=abc123`, "export API_KEY=[redacted]"],
    [
      'curl "https://user:pass word@example.com/v1"',
      'curl "https://user:[redacted]@example.com/v1"',
    ],
    [
      'echo "x"; curl "https://user:pass word@example.com/v1"',
      'echo "x"; curl "https://user:[redacted]@example.com/v1"',
    ],
    // generic long-token heuristic: 4 chars of identity, nothing readable.
    [
      "deploy --rollout sk-" + "a".repeat(40),
      "deploy --rollout sk-a…[redacted]",
    ],
  ];
  for (const [input, expected] of cases) {
    it(`masks ${input.slice(0, 42)}…`, () => {
      expect(redactDangerousCommand(input)).toBe(expected);
    });
  }

  const untouched = [
    "rm -rf build/",
    "git push origin main",
    "rm -rf /",
    "sleep 0",
    "ls",
    "gh auth token",
    "docker login -u me --password-stdin",
    "echo curl -u user:password123",
    'echo "x; curl -u user:password123"',
    "echo sh -c 'curl -uuser:password123 https://example.com'",
    "echo \"sh -c 'curl -uuser:password123 https://example.com'\"",
    'echo "curl -HAuthorization:Bearer secret123"',
    'git commit -m "see https://user:password@example.com"',
    "git commit -m 'update credentials docs'",
    "git commit -m \"update --token 'abc def' docs\"",
    "rm -rf " + "build/".repeat(40),
  ];
  for (const cmd of untouched) {
    it(`passes "${cmd.slice(0, 40)}" through UNCHANGED`, () => {
      expect(redactDangerousCommand(cmd)).toBe(cmd);
    });
  }

  it("is total (non-strings → '') and idempotent", () => {
    expect(redactDangerousCommand(undefined)).toBe("");
    expect(redactDangerousCommand(null)).toBe("");
    expect(redactDangerousCommand(42)).toBe("");
    expect(redactDangerousCommand("")).toBe("");
    for (const [input] of cases) {
      const once = redactDangerousCommand(input);
      expect(redactDangerousCommand(once)).toBe(once);
    }
  });

  it("stays idempotent when a large malformed command needs another pass", () => {
    const input = '-Hpassword "|" :password123' + " ".repeat(5000);
    const once = redactDangerousCommand(input);
    expect(once).not.toContain("password123");
    expect(redactDangerousCommand(once)).toBe(once);
  });

  it("handles repeated empty quote pairs without changing them", () => {
    const input = '""'.repeat(10000);
    expect(redactDangerousCommand(input)).toBe(input);
  });

  it("does not repeatedly rescan unchanged nested substitutions", () => {
    let input = 'echo "x"';
    for (let i = 0; i < 20; i++) input = `$(${input})`;
    const once = redactDangerousCommand(input);
    expect(once).toBe(input);
    expect(redactDangerousCommand(once)).toBe(once);
  });

  it("benchmarks large nested substitutions without fixed-point rescan storms", () => {
    const unit = '$(echo "x")';
    const input = unit.repeat(Math.ceil((102 * 1024) / unit.length));
    expect(input.length).toBeGreaterThanOrEqual(102 * 1024);
    const start = performance.now();
    const once = redactDangerousCommand(input);
    const elapsed = performance.now() - start;
    expect(once).toBe(input);
    // The old implementation repeatedly restored every placeholder with
    // whole-string scans. Keep a generous ceiling for slow CI while ensuring
    // this 102 KiB case does not regress to the multi-second/quadratic path.
    expect(elapsed).toBeLessThan(2_000);
    expect(redactDangerousCommand(once)).toBe(once);
  });

  it("redacts repeated nested substitutions without losing credentials", () => {
    const input = '$(deploy --token "abc def")'.repeat(100);
    const once = redactDangerousCommand(input);
    expect(once).not.toContain("abc def");
    expect(once).toContain("--token");
    expect(redactDangerousCommand(once)).toBe(once);
  });

  it("does not exponentially re-escape malformed nested substitutions", () => {
    const input =
      'secret123{token:"abc123"}"$(curl sh -c "`password123https://user:pass@example.com$(echo x)"&&then && )|--token ';
    const once = redactDangerousCommand(input);
    expect(once.length).toBeLessThan(1000);
    expect(redactDangerousCommand(once)).toBe(once);
  });

  it("recordDangerousCall stores the REDACTED text in lastCommand AND recent[].command", async () => {
    await recordDangerousCall({
      sessionId: "s1",
      command: 'curl -H "Authorization: bearer sk-secretvalue" https://api/x',
      decision: "approved",
    });
    const rec = readRaw().records[0] as Record<string, unknown>;
    expect(rec.lastCommand).toBe(
      'curl -H "Authorization: [redacted]" https://api/x',
    );
    const recent = rec.recent as Array<Record<string, unknown>>;
    expect(recent[0].command).toBe(
      'curl -H "Authorization: [redacted]" https://api/x',
    );
    // The credential is nowhere in the persisted file (the raw text would
    // also reach the fleet web UI through this same record).
    expect(readFileSync(dangerousCallsStatePath(), "utf-8")).not.toContain(
      "sk-secretvalue",
    );
  });

  it("persists redacted chained, nested, quoted, and substituted credentials", async () => {
    const commands = [
      "deploy --token abc; curl -u user:password123 https://example.com",
      "sh -c -- 'deploy --token \"abc def\"'",
      "eval 'echo hi;' 'curl -u user:password123 https://example.com'",
      'deploy "--token" "quoted-secret value"',
      "deploy --to''ken=s3cr3t",
      "deploy --token $(echo s3cr3t)",
      "curl -u user:$(echo password123) https://example.com",
      "curl https://user:$(echo urlpass123)@example.com/v1",
      'deploy --token "terminal-secret\\',
    ];
    for (let i = 0; i < commands.length; i++) {
      await recordDangerousCall({
        sessionId: `redactor-${i}`,
        command: commands[i],
        decision: "approved",
      });
    }
    const raw = readFileSync(dangerousCallsStatePath(), "utf-8");
    for (const secret of [
      "password123",
      "abc def",
      "quoted-secret",
      "s3cr3t",
      "urlpass123",
      "terminal-secret",
    ])
      expect(raw).not.toContain(secret);
    expect(raw).toContain("--token");
  });

  it("keeps all three new credential forms out of the persisted record", async () => {
    await recordDangerousCall({
      sessionId: "s1",
      command:
        'deploy --token "abc def" && curl -u user:password123 https://url-user:urlpass123@example.com/v1',
      decision: "approved",
    });
    const raw = readFileSync(dangerousCallsStatePath(), "utf-8");
    for (const secret of ["abc def", "password123", "urlpass123"])
      expect(raw).not.toContain(secret);
    expect(raw).toContain("--token");
    expect(raw).toContain("-u user:");
    expect(raw).toContain("https://url-user:");
  });

  it("persists no raw credentials for decoded names and quoted URL userinfo", async () => {
    const commands = [
      [String.raw`deploy --to\ken abc123`, "abc123"],
      ["deploy $'--token' abc456", "abc456"],
      ['export "API_KEY"=abc789', "abc789"],
      ['curl "https://user:pass word@example.com/v1"', "pass word"],
    ] as const;
    for (let i = 0; i < commands.length; i++) {
      const [command] = commands[i];
      const result = await recordDangerousCall({
        sessionId: `decoded-${i}`,
        command,
        decision: "approved",
      });
      expect(result.ok).toBe(true);
    }
    const raw = readFileSync(dangerousCallsStatePath(), "utf-8");
    for (const [, secret] of commands) expect(raw).not.toContain(secret);
    expect(raw).toContain("--token");
    expect(raw).toContain("API_KEY");
    expect(raw).toContain("https://user:");
  });

  it("redacts all three credential forms before the display cap can cut them", async () => {
    const cases = [
      {
        head: "deploy",
        tail: '--token "abc def ghijklmnopqrstuvwxyz"',
        secret: "abc def",
      },
      {
        head: "deploy",
        tail: '--token "abc def ghijklmnopqrstuvwxyz',
        secret: "abc def",
      },
      {
        head: "curl",
        tail: '-u "user:password123 with spaces"',
        secret: "password123",
      },
      {
        head: "curl",
        tail: "https://url-user:urlpass123@example.com/v1",
        secret: "urlpass123",
      },
      {
        head: "curl",
        tail: "-HAuthorization:Bearer secret123 https://example.com",
        secret: "secret123",
      },
      {
        head: "curl",
        tail: 'https://url-user:"urlpass 123"@example.com/v1',
        secret: "urlpass 123",
      },
      {
        head: "curl",
        tail: '"https://user:pass word@example.com/v1"',
        secret: "pass word",
      },
      {
        head: "sh -c",
        tail: `'deploy --token "abc def ghijklmnopqrstuvwxyz"'`,
        secret: "abc def",
      },
    ];
    for (const { head, tail, secret } of cases) {
      // Put the value five characters before the cap. Cap-first would leave
      // an unterminated quote (or no trailing @), exposing those five chars.
      const offset = tail.indexOf(secret);
      const spaces = Math.max(
        0,
        DANGEROUS_COMMAND_MAX_CHARS - 5 - head.length - 1 - offset,
      );
      const command = `${head}${" ".repeat(spaces)} ${tail}`;
      await recordDangerousCall({ sessionId: "s1", command, decision: "x" });
      const raw = readFileSync(dangerousCallsStatePath(), "utf-8");
      expect(raw).not.toContain(secret);
      expect(raw).not.toContain(secret.slice(0, 5));
      const rec = readRaw().records[0] as Record<string, unknown>;
      expect((rec.lastCommand as string).length).toBeLessThanOrEqual(
        DANGEROUS_COMMAND_MAX_CHARS,
      );
    }
  });

  it("truncates before expensive redaction without dropping the dangerous mark", async () => {
    const prefix = 'deploy --token "abc def" ';
    const command = prefix + '$(echo "x")'.repeat(Math.ceil((102 * 1024) / 11));
    const start = performance.now();
    const result = await recordDangerousCall({
      sessionId: "truncate-before-redaction",
      command,
      decision: "denied",
    });
    const elapsed = performance.now() - start;
    expect(result.ok).toBe(true);
    const rec = readRaw().records[0] as Record<string, unknown>;
    expect(rec.count).toBe(1);
    expect(rec.lastDecision).toBe("denied");
    expect(rec.lastCommand).toContain("--token");
    expect(rec.lastCommand).not.toContain("abc def");
    expect((rec.lastCommand as string).length).toBeLessThanOrEqual(
      DANGEROUS_COMMAND_MAX_CHARS,
    );
    expect(elapsed).toBeLessThan(2_000);
  });

  it("redacts a long token split by the display cap", async () => {
    const secret = "s3cr3t".repeat(30);
    const command = `${"x".repeat(DANGEROUS_COMMAND_MAX_CHARS - 10)} ${secret}`;
    await recordDangerousCall({
      sessionId: "split-long-token",
      command,
      decision: "denied",
    });
    const rec = readRaw().records[0] as Record<string, unknown>;
    const stored = rec.lastCommand as string;
    expect(stored.length).toBeLessThanOrEqual(DANGEROUS_COMMAND_MAX_CHARS);
    expect(stored).not.toContain(secret.slice(0, 9));
    expect(stored).toContain(DANGEROUS_SECRET_REDACTION);
  });

  it("redacts a nested value when the display cap cuts its substitution", async () => {
    const command = `echo ${"x ".repeat(95)}$(curl -u user:password123 https://example.com) tail`;
    await recordDangerousCall({
      sessionId: "split-nested-value",
      command,
      decision: "denied",
    });
    const rec = readRaw().records[0] as Record<string, unknown>;
    const stored = rec.lastCommand as string;
    expect(stored.length).toBeLessThanOrEqual(DANGEROUS_COMMAND_MAX_CHARS);
    expect(stored).not.toContain("password123");
    expect(stored).toContain(DANGEROUS_SECRET_REDACTION);
  });

  it("bounds deeply nested substitutions through the real record path", () => {
    const moduleUrl = new URL("./dangerous-calls.mjs", import.meta.url).href;
    const script = [
      `import { recordDangerousCall } from ${JSON.stringify(moduleUrl)};`,
      "const quote = String.fromCharCode(34);",
      "let command = 'deploy --token \"abc def\"';",
      'for (let i = 0; i < 40; i++) command = quote + "$(" + command + ")" + quote;',
      'const result = await recordDangerousCall({ sessionId: "nested-heap", command, decision: "approved" });',
      'if (!result.ok) throw new Error("record failed");',
    ].join("\n");
    const child = spawnSync(
      process.execPath,
      ["--max-old-space-size=512", "--input-type=module", "-e", script],
      {
        env: {
          ...process.env,
          PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
        },
        encoding: "utf8",
        timeout: 30_000,
      },
    );
    expect(child.error).toBeUndefined();
    expect(child.status).toBe(0);
    const raw = readFileSync(dangerousCallsStatePath(), "utf-8");
    expect(raw).not.toContain("abc def");
    const rec = readRaw().records[0] as Record<string, unknown>;
    expect((rec.lastCommand as string).length).toBeLessThanOrEqual(
      DANGEROUS_COMMAND_MAX_CHARS,
    );
  });

  it("keeps the 240-char cap even where redaction GROWS the text", async () => {
    // `--token=ab` (10 chars) becomes `--token=[redacted]` (18), so the
    // capped-and-redacted text can be LONGER than the capped input: the cap
    // is re-applied after redaction (238 → 246 → 240).
    const cmd = "rm -rf " + "b/".repeat(110) + " --token=ab";
    expect(cmd.length).toBeLessThanOrEqual(DANGEROUS_COMMAND_MAX_CHARS);
    await recordDangerousCall({ sessionId: "s1", command: cmd, decision: "x" });
    const rec = readRaw().records[0] as Record<string, unknown>;
    const stored = rec.lastCommand as string;
    expect(stored.length).toBe(DANGEROUS_COMMAND_MAX_CHARS);
    expect(stored).not.toContain(" --token=ab");
  });
});

describe("state path", () => {
  it("lives in the agent dir under the shared file name", () => {
    expect(dangerousCallsStatePath()).toBe(
      join(process.env.PI_CODING_AGENT_DIR!, DANGEROUS_CALLS_STATE_FILE),
    );
  });
});
