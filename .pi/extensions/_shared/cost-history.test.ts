import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { summarizeCosts } from "./cost-history.ts";

// Hermetic fixture corpus — the previous version of this suite ran
// summarizeCosts() against the developer's real session dir (slow on large
// machines, and it only asserted the shape, never the aggregation math).
// These tests pin the math with deterministic fixtures under a temp
// PI_CODING_AGENT_DIR.

let agentDir: string;
let prevAgentDirEnv: string | undefined;

beforeEach(() => {
  agentDir = mkdtempSync(join(tmpdir(), "cost-history-"));
  prevAgentDirEnv = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
});

afterEach(() => {
  if (prevAgentDirEnv === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = prevAgentDirEnv;
  rmSync(agentDir, { recursive: true, force: true });
});

function writeSession(rel: string, lines: object[]): void {
  const path = join(agentDir, "sessions", rel);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
}

describe("summarizeCosts (hermetic fixtures)", () => {
  it("returns an empty summary when no sessions exist", () => {
    const s = summarizeCosts();
    expect(s.sessions).toBe(0);
    expect(s.messages).toBe(0);
    expect(s.totalCost).toBe(0);
    expect(s.topSessions).toEqual([]);
    expect(s.daily).toEqual([]);
  });

  it("aggregates totals, providers, models, projects, tools, and daily buckets", () => {
    writeSession("projA/s1.jsonl", [
      {
        role: "assistant",
        cost: 0.05,
        provider: "anthropic",
        model: "claude-x",
        timestamp: "2026-09-25T10:00:00Z",
        cwd: "/home/u/projA",
      },
      {
        // tool_result turns are counted as tool calls, not messages
        role: "tool_result",
        toolName: "bash",
        cost: 0.01,
        provider: "anthropic",
        model: "claude-x",
        timestamp: "2026-09-25T10:01:00Z",
        cwd: "/home/u/projA",
      },
      {
        role: "assistant",
        cost: 0.04,
        provider: "anthropic",
        model: "claude-x",
        timestamp: "2026-09-26T09:00:00Z",
        cwd: "/home/u/projA",
      },
    ]);
    writeSession("projB/s2.jsonl", [
      {
        role: "assistant",
        cost: 1,
        provider: "openai",
        model: "gpt-y",
        timestamp: "2026-09-26T12:00:00Z",
        cwd: "/home/u/projB",
      },
    ]);

    const s = summarizeCosts();
    expect(s.sessions).toBe(2);
    // 3 non-tool_result messages; tool_result turns are skipped for cost
    expect(s.messages).toBe(3);
    expect(s.totalCost).toBeCloseTo(1.09);
    expect(s.providers).toEqual({
      anthropic: { messages: 2, cost: 0.09 },
      openai: { messages: 1, cost: 1 },
    });
    expect(s.models).toEqual({
      "claude-x": { messages: 2, cost: 0.09 },
      "gpt-y": { messages: 1, cost: 1 },
    });
    expect(s.projects).toEqual({
      projA: { sessions: 1, cost: 0.09 },
      projB: { sessions: 1, cost: 1 },
    });
    expect(s.tools).toEqual({ bash: { calls: 1 } });
    expect(s.daily).toEqual([
      { date: "2026-09-25", cost: 0.05, messages: 1 },
      { date: "2026-09-26", cost: 1.04, messages: 2 },
    ]);
    // topSessions is cost-descending
    expect(s.topSessions.map((t) => t.id)).toEqual([
      "sessions/projB/s2",
      "sessions/projA/s1",
    ]);
    expect(s.topSessions[0].cost).toBeCloseTo(1);
    expect(s.topSessions[1].cost).toBeCloseTo(0.09);
  });

  it("treats turns without cost data as zero-cost", () => {
    writeSession("misc/s3.jsonl", [
      { role: "assistant", timestamp: "2026-09-20T08:00:00Z" },
    ]);
    const s = summarizeCosts();
    expect(s.sessions).toBe(1);
    expect(s.messages).toBe(1);
    expect(s.totalCost).toBe(0);
    expect(s.providers).toEqual({ unknown: { messages: 1, cost: 0 } });
  });
});
