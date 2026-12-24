import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  recordDangerousCall,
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
} from "./dangerous-calls.mjs";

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

beforeEach(() => {
  process.env.PI_CODING_AGENT_DIR = mkTmp("agent");
});

afterEach(() => {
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
    await recordDangerousCall({ command: "y", decision: "denied" });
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

  it("returns {ok:false} WITHOUT clobbering a malformed state file", async () => {
    writeFileSync(dangerousCallsStatePath(), "{not json");
    const res = await recordDangerousCall({
      sessionId: "s1",
      command: "rm -rf /",
      decision: "denied",
    });
    expect(res.ok).toBe(false);
    // no clobber (same fail-safe as the outbox) — the file is left for the
    // operator; the command path proceeds without the flag.
    expect(readFileSync(dangerousCallsStatePath(), "utf-8")).toBe("{not json");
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
    // env assignment + JSON request body.
    [
      "export API_KEY=sk-abcdefghij0123456789 && curl https://x",
      "export API_KEY=[redacted] && curl https://x",
    ],
    [
      `curl -X POST -d '{"token":"abc123","name":"bob"}' https://api/x`,
      `curl -X POST -d '{"token":"[redacted]","name":"bob"}' https://api/x`,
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
    "git commit -m 'update credentials docs'",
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
