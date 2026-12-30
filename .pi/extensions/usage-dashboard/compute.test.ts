import {
  mkdtempSync,
  mkdirSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  accumulateStats,
  addMessagesToUsageData,
  collectUsageData,
  computeInsights,
  computeParallelCostWeight,
  emptyPeriodRawData,
  emptyUsageData,
  getPeriodsForTimestamp,
  parseSessionFile,
} from "./index.ts";
import type {
  GlobalSessionSpan,
  PeriodRawData,
  RawMessage,
  SessionMessage,
  TabName,
} from "./index.ts";

const HOUR = 3_600_000;

function rawMessage(
  partial: Partial<RawMessage> & { sessionId: string },
): RawMessage {
  return {
    timestamp: 0,
    cost: 0,
    input: 0,
    cacheRead: 0,
    cacheWrite: 0,
    ...partial,
  };
}

function sessionMessage(
  partial: Partial<SessionMessage> & {
    provider: string;
    model: string;
    timestamp: number;
  },
): SessionMessage {
  return {
    cost: 0,
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    ...partial,
  };
}

describe("getPeriodsForTimestamp", () => {
  // L < W < T, boundaries inclusive (>=).
  const L = 1_000_000;
  const W = 2_000_000;
  const T = 3_000_000;

  it("attributes today messages to today + thisWeek + allTime", () => {
    // Today is inside the current week, so today messages land in both.
    expect(getPeriodsForTimestamp(T + 100, T, W, L)).toEqual([
      "allTime",
      "today",
      "thisWeek",
    ]);
  });

  it("includes the exact start-of-today boundary in today", () => {
    expect(getPeriodsForTimestamp(T, T, W, L)).toEqual([
      "allTime",
      "today",
      "thisWeek",
    ]);
  });

  it("attributes this-week messages to thisWeek + allTime", () => {
    expect(getPeriodsForTimestamp(W + 100, T, W, L)).toEqual([
      "allTime",
      "thisWeek",
    ]);
  });

  it("attributes last-week messages to lastWeek + allTime", () => {
    expect(getPeriodsForTimestamp(L, T, W, L)).toEqual(["allTime", "lastWeek"]);
  });

  it("attributes older messages to allTime only", () => {
    expect(getPeriodsForTimestamp(L - 1, T, W, L)).toEqual(["allTime"]);
  });
});

describe("accumulateStats", () => {
  it("adds cost and every token bucket", () => {
    const target = {
      messages: 1,
      cost: 0.5,
      tokens: { total: 10, input: 3, output: 2, cacheRead: 1, cacheWrite: 4 },
    };
    accumulateStats(target, 0.25, {
      total: 5,
      input: 2,
      output: 1,
      cacheRead: 1,
      cacheWrite: 1,
    });
    expect(target.messages).toBe(2);
    expect(target.cost).toBeCloseTo(0.75);
    expect(target.tokens).toEqual({
      total: 15,
      input: 5,
      output: 3,
      cacheRead: 2,
      cacheWrite: 5,
    });
  });
});

describe("addMessagesToUsageData", () => {
  const L = 1_000_000; // last week start
  const W = 2_000_000; // this week start
  const T = 3_000_000; // today start

  function setup() {
    const data = emptyUsageData();
    const rawByPeriod: Record<TabName, PeriodRawData> = {
      today: emptyPeriodRawData(),
      thisWeek: emptyPeriodRawData(),
      lastWeek: emptyPeriodRawData(),
      allTime: emptyPeriodRawData(),
    };
    const globalSessionSpans = new Map<string, GlobalSessionSpan>();
    return { data, rawByPeriod, globalSessionSpans };
  }

  const messages = [
    // today
    sessionMessage({
      provider: "p1",
      model: "m1",
      timestamp: T + 100,
      cost: 0.1,
      input: 100,
      output: 50,
      cacheRead: 20,
      cacheWrite: 5,
    }),
    // this week (not today)
    sessionMessage({
      provider: "p1",
      model: "m1",
      timestamp: W + 100,
      cost: 0.2,
      input: 10,
      output: 10,
    }),
    // last week
    sessionMessage({
      provider: "p2",
      model: "m2",
      timestamp: L + 100,
      cost: 0.3,
      input: 1,
      output: 1,
    }),
    // no timestamp — allTime only
    sessionMessage({
      provider: "p1",
      model: "m1",
      timestamp: 0,
      cost: 0.4,
      input: 2,
      output: 2,
    }),
  ];

  it("attributes messages to the right periods", () => {
    const { data } = setup();
    addMessagesToUsageData(
      data,
      "s1",
      messages,
      T,
      W,
      L,
      {
        today: emptyPeriodRawData(),
        thisWeek: emptyPeriodRawData(),
        lastWeek: emptyPeriodRawData(),
        allTime: emptyPeriodRawData(),
      },
      new Map(),
    );

    expect(data.today.totals.messages).toBe(1);
    expect(data.thisWeek.totals.messages).toBe(2);
    expect(data.lastWeek.totals.messages).toBe(1);
    expect(data.allTime.totals.messages).toBe(4);

    expect(data.today.providers.has("p1")).toBe(true);
    expect(data.lastWeek.providers.has("p2")).toBe(true);
    expect(data.lastWeek.providers.has("p1")).toBe(false);
  });

  it("counts a session once per period even when it spans all periods", () => {
    const { data } = setup();
    addMessagesToUsageData(
      data,
      "s1",
      messages,
      T,
      W,
      L,
      {
        today: emptyPeriodRawData(),
        thisWeek: emptyPeriodRawData(),
        lastWeek: emptyPeriodRawData(),
        allTime: emptyPeriodRawData(),
      },
      new Map(),
    );

    for (const period of [
      "today",
      "thisWeek",
      "lastWeek",
      "allTime",
    ] as TabName[]) {
      expect(data[period].totals.sessions).toBe(1);
    }
  });

  it("computes token totals as input + output + cacheWrite (cacheRead excluded)", () => {
    const { data } = setup();
    addMessagesToUsageData(
      data,
      "s1",
      messages,
      T,
      W,
      L,
      {
        today: emptyPeriodRawData(),
        thisWeek: emptyPeriodRawData(),
        lastWeek: emptyPeriodRawData(),
        allTime: emptyPeriodRawData(),
      },
      new Map(),
    );

    // today: one message — 100 + 50 + 5
    expect(data.today.totals.tokens).toEqual({
      total: 155,
      input: 100,
      output: 50,
      cacheRead: 20,
      cacheWrite: 5,
    });
    // allTime: 155 + (10+10) + (1+1) + (2+2)
    expect(data.allTime.totals.tokens.total).toBe(181);
    expect(data.allTime.totals.tokens.input).toBe(113);
    expect(data.allTime.totals.tokens.output).toBe(63);
    expect(data.allTime.totals.tokens.cacheRead).toBe(20);
    expect(data.allTime.totals.tokens.cacheWrite).toBe(5);
    expect(data.allTime.totals.cost).toBeCloseTo(1.0);
  });

  it("accumulates per-model, per-provider, raw messages, and per-session costs", () => {
    const { data, rawByPeriod } = setup();
    addMessagesToUsageData(
      data,
      "s1",
      messages,
      T,
      W,
      L,
      rawByPeriod,
      new Map(),
    );

    const p1 = data.allTime.providers.get("p1")!;
    expect(p1.messages).toBe(3);
    expect(p1.sessions).toEqual(new Set(["s1"]));
    const m1 = p1.models.get("m1")!;
    expect(m1.messages).toBe(3);
    expect(m1.sessions).toEqual(new Set(["s1"]));
    expect(m1.cost).toBeCloseTo(0.7);

    expect(rawByPeriod.allTime.messages).toHaveLength(4);
    expect(rawByPeriod.allTime.sessionCosts.get("s1")).toBeCloseTo(1.0);
    expect(rawByPeriod.today.sessionCosts.get("s1")).toBeCloseTo(0.1);
  });

  it("tracks the global session span from min/max timestamps, ignoring ts=0", () => {
    const { globalSessionSpans } = setup();
    addMessagesToUsageData(
      emptyUsageData(),
      "s1",
      messages,
      T,
      W,
      L,
      {
        today: emptyPeriodRawData(),
        thisWeek: emptyPeriodRawData(),
        lastWeek: emptyPeriodRawData(),
        allTime: emptyPeriodRawData(),
      },
      globalSessionSpans,
    );

    expect(globalSessionSpans.get("s1")).toEqual({
      startMs: L + 100,
      endMs: T + 100,
    });
  });

  it("counts multiple sessions per period", () => {
    const { data } = setup();
    const raw = {
      today: emptyPeriodRawData(),
      thisWeek: emptyPeriodRawData(),
      lastWeek: emptyPeriodRawData(),
      allTime: emptyPeriodRawData(),
    };
    addMessagesToUsageData(data, "s1", [messages[0]!], T, W, L, raw, new Map());
    addMessagesToUsageData(
      data,
      "s2",
      [
        sessionMessage({
          provider: "p9",
          model: "m9",
          timestamp: T + 200,
          cost: 0.1,
        }),
      ],
      T,
      W,
      L,
      raw,
      new Map(),
    );

    expect(data.today.totals.sessions).toBe(2);
    expect(data.thisWeek.totals.sessions).toBe(2);
  });
});

describe("computeParallelCostWeight", () => {
  it("returns null with fewer than 10 timed messages", () => {
    const msgs = Array.from({ length: 9 }, (_, i) =>
      rawMessage({
        sessionId: `s${i % 5}`,
        timestamp: 1_000_000 + i * 1000,
        cost: 1,
      }),
    );
    msgs.push(rawMessage({ sessionId: "s0", timestamp: 0, cost: 5 }));
    expect(computeParallelCostWeight(msgs)).toBeNull();
  });

  it("returns null with fewer than 4 distinct sessions", () => {
    const msgs = Array.from({ length: 10 }, (_, i) =>
      rawMessage({
        sessionId: `s${i % 3}`,
        timestamp: 1_000_000 + i * 1000,
        cost: 1,
      }),
    );
    expect(computeParallelCostWeight(msgs)).toBeNull();
  });

  it("sums costs when 4+ sessions overlap within the ±2 minute window", () => {
    const t = 1_000_000;
    // All 10 messages fit inside a 119.5s span, so every message sees all 4 sessions.
    const msgs = [
      ["s1", 0, 0.1],
      ["s2", 20_000, 0.2],
      ["s3", 40_000, 0.3],
      ["s4", 60_000, 0.4],
      ["s1", 80_000, 0.5],
      ["s2", 100_000, 0.6],
      ["s3", 110_000, 0.7],
      ["s4", 115_000, 0.8],
      ["s1", 119_000, 0.9],
      ["s2", 119_500, 1.0],
    ].map(([sid, offset, cost]) =>
      rawMessage({
        sessionId: String(sid),
        timestamp: t + Number(offset),
        cost: Number(cost),
      }),
    );
    expect(computeParallelCostWeight(msgs)).toBeCloseTo(5.5);
  });

  it("returns 0 when sessions never overlap", () => {
    const msgs = Array.from({ length: 10 }, (_, i) =>
      rawMessage({
        sessionId: `s${i % 4}`,
        timestamp: 600_000 + i * 600_000, // 10 minutes apart — far outside the ±2min window
        cost: 1,
      }),
    );
    expect(computeParallelCostWeight(msgs)).toBe(0);
  });
});

describe("computeInsights", () => {
  it("returns no insights for empty data", () => {
    expect(computeInsights(emptyPeriodRawData(), new Set()).insights).toEqual(
      [],
    );
  });

  it("returns no insights when total cost is zero", () => {
    const raw: PeriodRawData = {
      messages: [rawMessage({ sessionId: "a", cost: 0, input: 200_000 })],
      sessionCosts: new Map([["a", 0]]),
    };
    expect(computeInsights(raw, new Set()).insights).toEqual([]);
  });

  it("computes cost-weighted large-context and uncached-prompt insights", () => {
    const raw: PeriodRawData = {
      messages: [
        rawMessage({ sessionId: "a", cost: 0.6, input: 200_000 }),
        rawMessage({ sessionId: "b", cost: 0.4, input: 10 }),
      ],
      sessionCosts: new Map([
        ["a", 0.6],
        ["b", 0.4],
      ]),
    };
    const { insights } = computeInsights(raw, new Set());
    expect(insights).toHaveLength(2);
    // Stable order for the tie, sorted by percent desc.
    expect(insights[0]).toMatchObject({
      percent: 60,
      headline: "of your cost was at >150k context",
    });
    expect(insights[1]).toMatchObject({
      percent: 60,
      headline: "of your cost came from >100k-token uncached prompts",
    });
  });

  it("filters out insights below 1 percent", () => {
    const raw: PeriodRawData = {
      messages: [
        rawMessage({ sessionId: "a", cost: 0.005, input: 151_000 }),
        rawMessage({ sessionId: "b", cost: 0.995, input: 10 }),
      ],
      sessionCosts: new Map([
        ["a", 0.005],
        ["b", 0.995],
      ]),
    };
    expect(computeInsights(raw, new Set()).insights).toEqual([]);
  });

  it("falls back to sampled category weights when exact counters are absent", () => {
    const raw: PeriodRawData = {
      messages: [
        rawMessage({
          sessionId: "a",
          cost: 1,
          input: 200_000,
          cacheRead: 200_000,
        }),
      ],
      sessionCosts: new Map([["a", 1]]),
      totalCost: 1,
      messageCount: 1,
    };
    const insights = computeInsights(raw, new Set()).insights;
    expect(insights).toHaveLength(2);
    expect(insights.every((insight) => insight.percent === 100)).toBe(true);
  });

  it("reports long-running sessions from the global classification", () => {
    const raw: PeriodRawData = {
      messages: [
        rawMessage({ sessionId: "a", cost: 0.5, input: 10 }),
        rawMessage({ sessionId: "b", cost: 0.5, input: 10 }),
      ],
      sessionCosts: new Map([
        ["a", 0.5],
        ["b", 0.5],
      ]),
    };
    const { insights } = computeInsights(raw, new Set(["a"]));
    expect(insights).toEqual([
      {
        percent: 50,
        headline: "of your cost came from sessions active for 8+ hours",
        advice:
          "These are often background/loop sessions. Continuous usage can add up quickly so make sure it is intentional.",
      },
    ]);
  });

  it("reports top-5 session concentration only when more than 5 sessions exist", () => {
    const sixSessions = new Map([
      ["a", 0.1],
      ["b", 0.1],
      ["c", 0.1],
      ["d", 0.1],
      ["e", 0.1],
      ["f", 0.5],
    ]);
    const raw: PeriodRawData = {
      messages: [rawMessage({ sessionId: "a", cost: 1.0, input: 10 })],
      sessionCosts: sixSessions,
    };
    const { insights } = computeInsights(raw, new Set());
    expect(insights).toHaveLength(1);
    expect(insights[0]!.percent).toBeCloseTo(90);
    expect(insights[0]!.headline).toBe(
      "of your cost came from your top 5 sessions",
    );

    const exactlyFive = new Map(Array.from(sixSessions.entries()).slice(0, 5));
    expect(
      computeInsights(
        { messages: raw.messages, sessionCosts: exactlyFive },
        new Set(),
      ).insights,
    ).toEqual([]);
  });

  it("sorts insights by percent descending", () => {
    const raw: PeriodRawData = {
      messages: [
        // small long-session contribution (10%)
        rawMessage({ sessionId: "long", cost: 0.1, input: 10 }),
        // large uncached contribution (90%)
        rawMessage({ sessionId: "hot", cost: 0.9, input: 101_000 }),
      ],
      sessionCosts: new Map([
        ["long", 0.1],
        ["hot", 0.9],
      ]),
    };
    const { insights } = computeInsights(raw, new Set(["long"]));
    expect(insights.map((i) => i.percent)).toEqual([90, 10]);
  });
});

describe("parseSessionFile", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "usage-dash-parse-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function writeFile(name: string, lines: object[] | string): string {
    const path = join(dir, name);
    writeFileSync(
      path,
      typeof lines === "string"
        ? lines
        : lines.map((l) => JSON.stringify(l)).join("\n"),
    );
    return path;
  }

  it("parses a session id and assistant usage messages", async () => {
    const path = writeFile("s1.jsonl", [
      { type: "session", id: "sess-1" },
      {
        type: "message",
        role: "assistant",
        message: {
          role: "assistant",
          provider: "anthropic",
          model: "claude-opus",
          usage: {
            input: 10,
            output: 5,
            cacheRead: 1,
            cacheWrite: 2,
            cost: { total: 0.01 },
          },
          timestamp: 123,
        },
      },
    ]);
    const parsed = await parseSessionFile(path, new Set());
    expect(parsed).not.toBeNull();
    expect(parsed!.sessionId).toBe("sess-1");
    expect(parsed!.messages).toEqual([
      {
        provider: "anthropic",
        model: "claude-opus",
        cost: 0.01,
        input: 10,
        output: 5,
        cacheRead: 1,
        cacheWrite: 2,
        timestamp: 123,
      },
    ]);
  });

  it("skips malformed lines, non-assistant messages, and messages without usage", async () => {
    const path = writeFile("s2.jsonl", [
      "not json",
      { type: "session", id: "sess-2" },
      { type: "message", role: "user", message: { role: "user" } },
      {
        type: "message",
        role: "assistant",
        message: { role: "assistant", provider: "x" },
      },
      {
        type: "message",
        role: "assistant",
        message: {
          role: "assistant",
          provider: "anthropic",
          model: "m",
          usage: { input: 1, output: 1, cost: { total: 0.02 } },
          timestamp: 9,
        },
      },
    ] as any);
    const parsed = await parseSessionFile(path, new Set());
    expect(parsed!.messages).toHaveLength(1);
    expect(parsed!.messages[0]!.cost).toBe(0.02);
  });

  it("returns null when there is no session entry", async () => {
    const path = writeFile("s3.jsonl", [
      {
        type: "message",
        role: "assistant",
        message: {
          role: "assistant",
          provider: "p",
          model: "m",
          usage: { input: 1, cost: { total: 0 } },
          timestamp: 1,
        },
      },
    ]);
    expect(await parseSessionFile(path, new Set())).toBeNull();
  });

  it("returns null for an empty file", async () => {
    const path = writeFile("s4.jsonl", "");
    expect(await parseSessionFile(path, new Set())).toBeNull();
  });

  it("returns null for a missing file", async () => {
    expect(
      await parseSessionFile(join(dir, "nope.jsonl"), new Set()),
    ).toBeNull();
  });

  it("deduplicates messages by timestamp+total-tokens hash across files", async () => {
    const line = {
      type: "message",
      role: "assistant",
      message: {
        role: "assistant",
        provider: "p",
        model: "m",
        usage: {
          input: 10,
          output: 5,
          cacheRead: 1,
          cacheWrite: 2,
          cost: { total: 0.01 },
        },
        timestamp: 100,
      },
    };
    const seen = new Set<string>();
    const fileA = await parseSessionFile(
      writeFile("a.jsonl", [{ type: "session", id: "A" }, line]),
      seen,
    );
    const fileB = await parseSessionFile(
      writeFile("b.jsonl", [{ type: "session", id: "B" }, line]),
      seen,
    );
    expect(fileA!.messages).toHaveLength(1);
    expect(fileB!.messages).toHaveLength(0);
  });

  it("falls back to the entry timestamp when the message has none", async () => {
    const path = writeFile("s5.jsonl", [
      { type: "session", id: "sess-5" },
      {
        type: "message",
        role: "assistant",
        timestamp: "2024-01-02T03:04:05Z",
        message: {
          role: "assistant",
          provider: "p",
          model: "m",
          usage: { input: 1, cost: { total: 0 } },
        },
      },
    ]);
    const parsed = await parseSessionFile(path, new Set());
    expect(parsed!.messages[0]!.timestamp).toBe(
      Date.parse("2024-01-02T03:04:05Z"),
    );
  });

  it("streams past oversized records and yields between JSONL records", async () => {
    const session = JSON.stringify({ type: "session", id: "streamed" });
    const message = (timestamp: number) =>
      JSON.stringify({
        type: "message",
        message: {
          role: "assistant",
          provider: "p",
          model: "m",
          usage: { input: 1, output: 2, cost: { total: 0.01 } },
          timestamp,
        },
      });
    const path = writeFile(
      "streamed.jsonl",
      [session, "x".repeat(5000), message(100), message(101)].join("\n"),
    );

    const parsed = await parseSessionFile(path, new Set(), undefined, {
      maxLineChars: 1024,
      yieldEvery: 1,
    });
    expect(parsed!.sessionId).toBe("streamed");
    expect(parsed!.messages.map((message) => message.timestamp)).toEqual([
      100, 101,
    ]);
  });

  it("parses valid records beyond the soft line buffer cap", async () => {
    const path = writeFile("large-valid.jsonl", [
      { type: "session", id: "large-valid" },
      {
        type: "message",
        message: {
          role: "assistant",
          provider: "p",
          model: "m",
          content: [{ type: "text", text: "x".repeat(300_000) }],
          usage: { input: 7, output: 2, cost: { total: 0.25 } },
          timestamp: 123,
        },
      },
    ]);
    const parsed = await parseSessionFile(path, new Set(), undefined, {
      maxLineChars: 1024,
    });
    expect(parsed!.messages).toHaveLength(1);
    expect(parsed!.messages[0]).toMatchObject({ cost: 0.25, input: 7 });
  });

  it("caps materialized messages without dropping dedup commits", async () => {
    const header = JSON.stringify({ type: "session", id: "capped" });
    const message = (timestamp: number) =>
      JSON.stringify({
        type: "message",
        message: {
          role: "assistant",
          provider: "p",
          model: "m",
          usage: { input: 1, cost: { total: 1 } },
          timestamp,
        },
      });
    const path = writeFile(
      "materialized-cap.jsonl",
      [header, message(1), message(2), message(3)].join("\n"),
    );
    const seen = new Set<string>();
    const parsed = await parseSessionFile(path, seen, undefined, {
      maxMessages: 1,
    });
    expect(parsed!.messages).toHaveLength(1);
    const duplicate = await parseSessionFile(path, seen);
    expect(duplicate!.messages).toHaveLength(0);
  });

  it("deduplicates hashes evicted from the in-memory LRU", async () => {
    const header = { type: "session", id: "overflow" };
    const message = (timestamp: number) => ({
      type: "message",
      message: {
        role: "assistant",
        provider: "p",
        model: "m",
        usage: { input: 1, cost: { total: 1 } },
        timestamp,
      },
    });
    const first = writeFile("overflow-first.jsonl", [
      header,
      message(1),
      message(2),
      message(3),
    ]);
    const seen = new Set<string>();
    await parseSessionFile(first, seen, undefined, {
      maxDedupHashes: 2,
      maxMessages: 0,
    });
    const duplicate = writeFile("overflow-duplicate.jsonl", [
      header,
      message(1),
    ]);
    const parsed = await parseSessionFile(duplicate, seen, undefined, {
      maxDedupHashes: 2,
    });
    expect(parsed!.messages).toHaveLength(0);
  });

  it("does not poison global dedup hashes when a file is rejected", async () => {
    const message = (timestamp: number) => ({
      type: "message",
      message: {
        role: "assistant",
        provider: "p",
        model: "m",
        usage: { input: 1, output: 2, cost: { total: 0.01 } },
        timestamp,
      },
    });
    const rejected = writeFile("rejected.jsonl", [
      message(100),
      message(101),
      { type: "session", id: "late" },
    ]);
    const accepted = writeFile("accepted.jsonl", [
      { type: "session", id: "accepted" },
      message(100),
      message(101),
    ]);
    const seen = new Set<string>();

    expect(
      await parseSessionFile(rejected, seen, undefined, {
        maxPendingMessages: 1,
      }),
    ).toBeNull();
    const parsed = await parseSessionFile(accepted, seen);
    expect(parsed!.messages).toHaveLength(2);
  });
});

describe("collectUsageData", () => {
  let dir: string;
  let prevAgentDirEnv: string | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "usage-dash-collect-"));
    prevAgentDirEnv = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = dir;
  });

  afterEach(() => {
    if (prevAgentDirEnv === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDirEnv;
    rmSync(dir, { recursive: true, force: true });
  });

  function writeSession(rel: string, lines: object[]): void {
    const path = join(dir, "sessions", rel);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, lines.map((l) => JSON.stringify(l)).join("\n"));
  }

  it("returns all-zero data for an empty agent dir", async () => {
    const data = await collectUsageData();
    expect(data).not.toBeNull();
    for (const period of [
      "today",
      "thisWeek",
      "lastWeek",
      "allTime",
    ] as TabName[]) {
      expect(data![period].totals.messages).toBe(0);
      expect(data![period].totals.sessions).toBe(0);
      expect(data![period].providers.size).toBe(0);
    }
  });

  it("returns null when the signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    expect(await collectUsageData(controller.signal)).toBeNull();
  });

  it("attributes real session files to the right periods end-to-end", async () => {
    // Mirror the extension's own week-start math so the fixture is deterministic.
    const startOfWeek = new Date();
    const dayOfWeek = startOfWeek.getDay();
    const daysSinceMonday = dayOfWeek === 0 ? 6 : dayOfWeek - 1;
    startOfWeek.setDate(startOfWeek.getDate() - daysSinceMonday);
    startOfWeek.setHours(0, 0, 0, 0);
    const weekStartMs = startOfWeek.getTime();

    writeSession("proj/s1.jsonl", [
      { type: "session", id: "s1" },
      {
        type: "message",
        role: "assistant",
        message: {
          role: "assistant",
          provider: "anthropic",
          model: "m",
          usage: {
            input: 10,
            output: 5,
            cacheRead: 1,
            cacheWrite: 2,
            cost: { total: 0.05 },
          },
          timestamp: Date.now(),
        },
      },
      {
        type: "message",
        role: "assistant",
        message: {
          role: "assistant",
          provider: "openai",
          model: "gpt",
          usage: { input: 1, output: 1, cost: { total: 0.1 } },
          // 1h after last week's start: unambiguously in lastWeek.
          timestamp: weekStartMs - HOUR,
        },
      },
    ]);

    const data = await collectUsageData();
    expect(data).not.toBeNull();
    expect(data!.today.totals.messages).toBe(1);
    expect(data!.thisWeek.totals.messages).toBe(1);
    expect(data!.lastWeek.totals.messages).toBe(1);
    expect(data!.allTime.totals.messages).toBe(2);
    expect(data!.allTime.totals.sessions).toBe(1);
    expect(data!.allTime.totals.cost).toBeCloseTo(0.15);
    expect(data!.lastWeek.providers.has("openai")).toBe(true);
    expect(data!.today.providers.has("anthropic")).toBe(true);
  });

  it("keeps exact aggregates while capping insight messages and yielding", async () => {
    const count = 505;
    const now = Date.now();
    const lines: object[] = [{ type: "session", id: "bulk" }];
    for (let i = 0; i < count; i++) {
      lines.push({
        type: "message",
        message: {
          role: "assistant",
          provider: "p",
          model: "m",
          usage: {
            input: 1,
            output: 2,
            cacheRead: 4,
            cacheWrite: 3,
            cost: { total: 0.01 },
          },
          timestamp: now + i,
        },
      });
    }
    writeSession("bulk.jsonl", lines);

    const data = await collectUsageData(undefined, {
      rawMessageCapPerPeriod: 2,
      yieldEvery: 1,
    });
    expect(data).not.toBeNull();
    expect(data!.allTime.totals.messages).toBe(count);
    expect(data!.allTime.totals.sessions).toBe(1);
    expect(data!.allTime.totals.cost).toBeCloseTo(count * 0.01);
    expect(data!.allTime.totals.tokens).toEqual({
      total: count * 6,
      input: count,
      output: count * 2,
      cacheRead: count * 4,
      cacheWrite: count * 3,
    });
    expect(data!.allTime.providers.get("p")!.models.get("m")!.messages).toBe(
      count,
    );
  });

  it("accepts late session headers independently of the insight cap", async () => {
    const now = Date.now();
    const message = (index: number) => ({
      type: "message",
      message: {
        role: "assistant",
        provider: "p",
        model: "m",
        usage: { input: 1, output: 1, cost: { total: 0.1 } },
        timestamp: now + index,
      },
    });
    writeSession("late-header.jsonl", [
      message(0),
      message(1),
      message(2),
      { type: "session", id: "late" },
    ]);

    const data = await collectUsageData(undefined, {
      rawMessageCapPerPeriod: 2,
    });
    expect(data!.allTime.totals.messages).toBe(3);
    expect(data!.allTime.totals.sessions).toBe(1);
    expect(data!.allTime.totals.cost).toBeCloseTo(0.3);
  });

  it("uses exact category weights when the insight sample is capped", async () => {
    const now = Date.now();
    writeSession("exact-categories.jsonl", [
      { type: "session", id: "exact" },
      ...[1, 100].map((cost, index) => ({
        type: "message",
        message: {
          role: "assistant",
          provider: "p",
          model: "m",
          usage: {
            input: 200_000,
            cost: { total: cost },
          },
          timestamp: now + index,
        },
      })),
    ]);

    const data = await collectUsageData(undefined, {
      rawMessageCapPerPeriod: 1,
    });
    const insights = data!.allTime.insights.insights;
    expect(
      insights.find((insight) => insight.headline.includes("150k context"))
        ?.percent,
    ).toBeCloseTo(100);
    expect(
      insights.find((insight) => insight.headline.includes("100k-token"))
        ?.percent,
    ).toBeCloseTo(100);
  });

  it("uses exact long-session cost with capped insight samples", async () => {
    const now = Date.now();
    writeSession("long-exact.jsonl", [
      { type: "session", id: "long-exact" },
      ...[1, 100].map((cost, index) => ({
        type: "message",
        message: {
          role: "assistant",
          provider: "p",
          model: "m",
          usage: { input: 1, cost: { total: cost } },
          timestamp: now + index * (8 * 60 * 60 * 1000 + 1),
        },
      })),
    ]);

    const data = await collectUsageData(undefined, {
      rawMessageCapPerPeriod: 1,
    });
    expect(
      data!.allTime.insights.insights.find((insight) =>
        insight.headline.includes("8+ hours"),
      )?.percent,
    ).toBeCloseTo(100);
  });

  it("counts each session in a multi-header JSONL file", async () => {
    const message = (id: string, cost: number) => ({
      type: "message",
      message: {
        role: "assistant",
        provider: "p",
        model: "m",
        usage: { input: 1, cost: { total: cost } },
        timestamp: Date.now() + (id === "A" ? 0 : 1),
      },
      sessionId: id,
    });
    writeSession("multi-header.jsonl", [
      { type: "session", id: "A" },
      message("A", 1),
      { type: "session", id: "B" },
      message("B", 2),
    ]);
    const data = await collectUsageData();
    expect(data!.allTime.totals.sessions).toBe(2);
    expect(data!.allTime.totals.messages).toBe(2);
    expect(data!.allTime.totals.cost).toBe(3);
  });

  it("closes file-local dedup overflow stores after collection", async () => {
    const overflowDirs = () =>
      readdirSync(tmpdir()).filter((name) =>
        name.startsWith("little-coder-usage-hashes-"),
      );
    const before = new Set(overflowDirs());
    const header = { type: "session", id: "overflow-cleanup" };
    const message = (timestamp: number) => ({
      type: "message",
      message: {
        role: "assistant",
        provider: "p",
        model: "m",
        usage: { input: 1, cost: { total: 1 } },
        timestamp,
      },
    });
    writeSession("overflow-a.jsonl", [
      header,
      message(1),
      message(2),
      message(3),
    ]);
    writeSession("overflow-b.jsonl", [
      header,
      message(4),
      message(5),
      message(6),
    ]);
    await collectUsageData(undefined, { maxDedupHashes: 2 });
    expect(overflowDirs().filter((name) => !before.has(name))).toEqual([]);
  });

  it("returns null when aborted during collection", async () => {
    writeSession("abort-final.jsonl", [
      { type: "session", id: "abort-final" },
      {
        type: "message",
        message: {
          role: "assistant",
          provider: "p",
          model: "m",
          usage: { input: 1, cost: { total: 1 } },
          timestamp: Date.now(),
        },
      },
    ]);
    const controller = new AbortController();
    const pending = collectUsageData(controller.signal, { yieldEvery: 1 });
    controller.abort();
    expect(await pending).toBeNull();
  });

  it("rejects late-header files that exceed the pending byte budget", async () => {
    const header = JSON.stringify({ type: "session", id: "late-bytes" });
    const message = JSON.stringify({
      type: "message",
      message: {
        role: "assistant",
        provider: "p",
        model: "m",
        usage: { input: 1, cost: { total: 1 } },
        timestamp: Date.now(),
      },
    });
    mkdirSync(join(dir, "sessions"), { recursive: true });
    writeFileSync(
      join(dir, "sessions", "late-bytes.jsonl"),
      `${message}\n${header}\n`,
    );
    const data = await collectUsageData(undefined, { maxPendingBytes: 1 });
    expect(data!.allTime.totals.messages).toBe(0);
  });

  it("forwards the pending cap and normalizes non-finite stream options", async () => {
    const now = Date.now();
    const message = (timestamp: number) => ({
      type: "message",
      message: {
        role: "assistant",
        provider: "p",
        model: "m",
        usage: { input: 1, cost: { total: 1 } },
        timestamp,
      },
    });
    writeSession("pending-cap.jsonl", [
      message(now),
      message(now + 1),
      { type: "session", id: "pending" },
    ]);
    const limited = await collectUsageData(undefined, {
      maxPendingMessages: 1,
    });
    expect(limited!.allTime.totals.messages).toBe(0);
    rmSync(join(dir, "sessions", "pending-cap.jsonl"));

    writeSession("non-finite.jsonl", [
      { type: "session", id: "finite" },
      message(now + 2),
    ]);
    const normalized = await collectUsageData(undefined, {
      maxLineChars: Number.POSITIVE_INFINITY,
      yieldEvery: Number.NaN,
      maxPendingMessages: Number.POSITIVE_INFINITY,
    });
    expect(normalized!.allTime.totals.messages).toBe(1);
  });

  it("uses exact cost denominators with capped insight samples", async () => {
    const now = Date.now();
    const costs = [1, 100, 100, 100, 100, 100];
    for (const [index, cost] of costs.entries()) {
      writeSession(`concentration-${index}.jsonl`, [
        { type: "session", id: `session-${index}` },
        {
          type: "message",
          message: {
            role: "assistant",
            provider: "p",
            model: "m",
            usage: { input: 1, cost: { total: cost } },
            timestamp: now + index,
          },
        },
      ]);
    }

    const data = await collectUsageData(undefined, {
      rawMessageCapPerPeriod: 1,
    });
    expect(data!.allTime.totals.cost).toBeCloseTo(501);
    const top = data!.allTime.insights.insights.find((insight) =>
      insight.headline.includes("top 5 sessions"),
    );
    expect(top).toBeDefined();
    expect(top!.percent).toBeCloseTo((500 / 501) * 100, 5);
    for (const insight of data!.allTime.insights.insights) {
      expect(insight.percent).toBeLessThanOrEqual(100);
    }
  });
});
