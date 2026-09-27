import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import extension, { formatCost, renderCostReport } from "./index.ts";
import type { CostSummary } from "../_shared/cost-history.ts";

type RegisteredCommand = {
  description: string;
  handler: (args: unknown, ctx: unknown) => Promise<void>;
};

function makePi() {
  const commands = new Map<string, RegisteredCommand>();
  return {
    commands,
    registerCommand: (name: string, def: RegisteredCommand) =>
      commands.set(name, def),
  };
}

function makeCtx(notified: string[]) {
  return {
    ui: {
      notify: (text: string) => notified.push(text),
    },
  };
}

function writeFixtureSession(
  agentDir: string,
  rel: string,
  lines: object[],
): void {
  const path = join(agentDir, "sessions", rel);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
}

let agentDir: string;
let prevAgentDirEnv: string | undefined;

beforeEach(() => {
  agentDir = mkdtempSync(join(tmpdir(), "costs-ext-"));
  prevAgentDirEnv = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
});

afterEach(() => {
  if (prevAgentDirEnv === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = prevAgentDirEnv;
  rmSync(agentDir, { recursive: true, force: true });
});

describe("costs extension", () => {
  it("registers the /costs command", () => {
    const pi = makePi();
    extension(pi as never);
    const cmd = pi.commands.get("costs");
    expect(cmd).toBeDefined();
    expect(cmd!.description).toContain("cost");
  });

  it("notifies when no sessions exist", async () => {
    const pi = makePi();
    extension(pi as never);
    const notified: string[] = [];
    await pi.commands.get("costs")!.handler("", makeCtx(notified));
    expect(notified.some((t) => t.includes("No sessions"))).toBe(true);
  });

  it("renders a report with totals, providers, models, projects, tools, days, and top sessions", async () => {
    const pi = makePi();
    extension(pi as never);
    writeFixtureSession(agentDir, "projA/s1.jsonl", [
      {
        role: "assistant",
        cost: 0.05,
        provider: "anthropic",
        model: "claude-x",
        timestamp: "2026-09-25T10:00:00Z",
        cwd: "/home/u/projA",
      },
      {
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
    writeFixtureSession(agentDir, "projB/s2.jsonl", [
      {
        role: "assistant",
        cost: 1.0,
        provider: "openai",
        model: "gpt-y",
        timestamp: "2026-09-26T12:00:00Z",
        cwd: "/home/u/projB",
      },
    ]);

    const notified: string[] = [];
    await pi.commands.get("costs")!.handler("", makeCtx(notified));

    const report = notified.find((t) => t.startsWith("## Cost history"));
    expect(report).toBeDefined();
    // 2 sessions; 3 non-tool_result messages; 0.05 + 0.01 + 0.04 + 1.00
    expect(report).toContain("2 session(s)");
    expect(report).toContain("3 message(s)");
    // tool_result turns are skipped for cost (tool output doesn't consume
    // tokens): 0.05 + 0.04 + 1.00 = 1.09
    expect(report).toContain("Total: $1.09");
    expect(report).toContain("anthropic — $0.09 (2 msgs)");
    expect(report).toContain("openai — $1.00 (1 msgs)");
    expect(report).toContain("claude-x — $0.09");
    expect(report).toContain("gpt-y — $1.00");
    expect(report).toContain("projA — $0.09 (1 sessions)");
    expect(report).toContain("projB — $1.00 (1 sessions)");
    expect(report).toContain("bash — 1 calls");
    expect(report).toContain("2026-09-25 — $0.05");
    expect(report).toContain("2026-09-26 — $1.04");
    // topSessions is cost-descending: s2 ($1.00) before s1 ($0.09)
    expect(report!.indexOf("projB/s2")).toBeLessThan(
      report!.indexOf("projA/s1"),
    );
  });
});

describe("formatCost", () => {
  it("formats zero, sub-cent, and normal magnitudes", () => {
    expect(formatCost(0)).toBe("$0.00");
    expect(formatCost(-0)).toBe("$0.00");
    expect(formatCost(0.0004)).toBe("$0.0004");
    expect(formatCost(12.345)).toBe("$12.35");
    expect(formatCost(NaN)).toBe("$0.00");
  });
});

describe("renderCostReport", () => {
  it("omits empty sections", () => {
    const empty: CostSummary = {
      sessions: 1,
      messages: 1,
      totalCost: 0,
      providers: {},
      models: {},
      tools: {},
      projects: {},
      daily: [],
      topSessions: [],
    };
    const report = renderCostReport(empty);
    expect(report).toContain("## Cost history — 1 session(s)");
    expect(report).toContain("Total: $0.00");
    expect(report).not.toContain("**By provider**");
    expect(report).not.toContain("**Top sessions**");
  });
});
