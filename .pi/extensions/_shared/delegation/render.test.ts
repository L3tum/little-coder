import { beforeAll, describe, expect, it } from "vitest";
import {
  type AssistantMessage,
  type TextContent,
  type ToolCall,
  type Usage,
} from "@earendil-works/pi-ai";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { Container, Text } from "@earendil-works/pi-tui";
import { stripAnsi } from "../terminal.js";
import { renderCall, renderResult } from "./render.js";
import {
  emptyUsage,
  type SingleResult,
  type SubagentDetails,
  type UsageStats,
} from "./types.js";

// Expanded results use Pi's real Markdown theme. Initializing the built-in
// theme keeps those components on the same path as the interactive TUI.
beforeAll(() => {
  initTheme("dark");
});

// Keep the renderer's theme deterministic while exercising the real Text,
// Container, Markdown, and result-classification implementations.
const theme = {
  fg: (_color: string, text: string) => text,
  bold: (text: string) => text,
};
const RENDER_WIDTH = 500;

function rendered(component: { render(width: number): string[] }): string {
  return component
    .render(RENDER_WIDTH)
    .map((line) => stripAnsi(line).trimEnd())
    .join("\n")
    .trim();
}

function textPart(text: string): TextContent {
  return { type: "text", text };
}

function toolCall(
  id: string,
  name: string,
  args: Record<string, unknown>,
): ToolCall {
  return { type: "toolCall", id, name, arguments: args };
}

function emptyPiUsage(): Usage {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function toPiUsage(stats: UsageStats): Usage {
  return {
    ...emptyPiUsage(),
    input: stats.input,
    output: stats.output,
    cacheRead: stats.cacheRead,
    cacheWrite: stats.cacheWrite,
    totalTokens: stats.contextTokens,
    cost: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      total: stats.cost,
    },
  };
}

function assistantMessage(
  content: Array<TextContent | ToolCall>,
  overrides: Partial<AssistantMessage> = {},
): AssistantMessage {
  return {
    role: "assistant",
    content,
    api: "openai-completions",
    provider: "openai",
    model: "test-model",
    usage: emptyPiUsage(),
    stopReason: "stop",
    timestamp: 1,
    ...overrides,
  };
}

function makeResult(overrides: Partial<SingleResult> = {}): SingleResult {
  return {
    agent: "RESEARCH",
    agentSource: "user",
    task: "Inspect the repository",
    exitCode: 0,
    messages: [],
    stderr: "",
    usage: emptyUsage(),
    sawAgentEnd: true,
    stopReason: "stop",
    ...overrides,
  };
}

function makeDetails(
  mode: "single" | "parallel",
  results: SingleResult[],
  delegationMode: "spawn" | "fork" = "spawn",
): SubagentDetails {
  return {
    mode,
    delegationMode,
    projectAgentsDir: null,
    results,
  };
}

function renderDetails(
  details: SubagentDetails,
  expanded = false,
): Container | Text {
  return renderResult({ content: [], details }, expanded, theme);
}

function toolCallingResult(): SingleResult {
  const usage: UsageStats = {
    ...emptyUsage(),
    turns: 2,
    input: 1200,
    output: 500,
    cacheRead: 40,
    cacheWrite: 20,
    cost: 0.0123,
    contextTokens: 12000,
  };
  const message = assistantMessage(
    [
      toolCall("bash-1", "bash", { command: "printf 'ok'" }),
      toolCall("read-1", "read", {
        file_path: "src/example.ts",
        offset: 3,
        limit: 2,
      }),
      toolCall("write-1", "write", {
        file_path: "src/new.ts",
        content: "one\ntwo",
      }),
      toolCall("edit-1", "edit", { file_path: "src/example.ts" }),
      toolCall("ls-1", "ls", { path: "src" }),
      toolCall("find-1", "find", { pattern: "*.ts", path: "src" }),
      toolCall("grep-1", "grep", { pattern: "needle", path: "src" }),
      toolCall("custom-1", "custom_tool", { path: "src" }),
      textPart("Research complete"),
    ],
    { usage: toPiUsage(usage) },
  );
  return makeResult({
    model: "test-model",
    messages: [message],
    usage,
  });
}

function parallelResults(): SingleResult[] {
  const alphaUsage: UsageStats = {
    ...emptyUsage(),
    turns: 1,
    input: 1000,
    output: 100,
    cacheRead: 10,
    cacheWrite: 5,
    cost: 0.01,
    contextTokens: 1000,
  };
  const betaUsage: UsageStats = {
    ...emptyUsage(),
    turns: 2,
    input: 2000,
    output: 200,
    cacheRead: 20,
    cacheWrite: 10,
    cost: 0.02,
    contextTokens: 2000,
  };
  return [
    makeResult({
      agent: "ALPHA",
      task: "alpha task",
      model: "model-a",
      messages: [
        assistantMessage(
          [
            toolCall("read-alpha", "read", { file_path: "src/alpha.ts" }),
            textPart("alpha output"),
          ],
          { usage: toPiUsage(alphaUsage) },
        ),
      ],
      usage: alphaUsage,
    }),
    makeResult({
      agent: "BETA",
      task: "beta task",
      model: "model-b",
      messages: [
        assistantMessage([textPart("beta output")], {
          usage: toPiUsage(betaUsage),
        }),
      ],
      usage: betaUsage,
    }),
  ];
}

describe("shared delegation renderCall", () => {
  it("formats single and parallel calls, including mode badges and previews", () => {
    const single = renderCall(
      { agent: "RESEARCH", task: "t".repeat(70), mode: "fork" },
      theme,
    );
    expect(single).toBeInstanceOf(Text);
    const singleText = rendered(single);
    expect(singleText).toContain("subagent RESEARCH [fork]");
    expect(singleText).toContain(`${"t".repeat(60)}...`);
    expect(singleText).not.toContain("t".repeat(61));

    const parallel = renderCall(
      {
        mode: "spawn",
        tasks: [
          { agent: "ALPHA", task: "first task" },
          { agent: "BETA", task: "b".repeat(50) },
          { agent: "GAMMA", task: "third task" },
          { agent: "DELTA", task: "fourth task" },
        ],
      },
      theme,
    );
    const parallelText = rendered(parallel);
    expect(parallelText).toContain("subagent parallel (4 tasks) [spawn]");
    expect(parallelText).toContain("ALPHA first task");
    expect(parallelText).toContain(`BETA ${"b".repeat(40)}...`);
    expect(parallelText).toContain("GAMMA third task");
    expect(parallelText).toContain("... +1 more");
    expect(parallelText).not.toContain("DELTA");

    const fallback = rendered(renderCall({}, theme));
    expect(fallback).toContain("subagent ... [spawn]");
    expect(fallback).toContain("...");
  });
});

describe("shared delegation renderResult — single mode", () => {
  it("formats collapsed tool calls, output, and complete usage", () => {
    const component = renderDetails(
      makeDetails("single", [toolCallingResult()]),
    );
    expect(component).toBeInstanceOf(Text);
    const output = rendered(component);

    expect(output).toContain("✓ RESEARCH (user, spawn)");
    expect(output).toContain("→ $ printf 'ok'");
    expect(output).toContain("→ read src/example.ts:3-4");
    expect(output).toContain("→ write src/new.ts (2 lines)");
    expect(output).toContain("→ edit src/example.ts");
    expect(output).toContain("→ ls src");
    expect(output).toContain("→ find *.ts in src");
    expect(output).toContain("→ grep /needle/ in src");
    expect(output).toContain('→ custom_tool {"path":"src"}');
    expect(output).toContain("Research complete");
    expect(output).toContain(
      "2 turns ↑1.2k ↓500 R40 W20 $0.0123 ctx:12k test-model",
    );
    expect(output).not.toContain("─── Task ───");
  });

  it("renders expanded task, output, tool-call, and usage sections", () => {
    const component = renderDetails(
      makeDetails("single", [toolCallingResult()]),
      true,
    );
    expect(component).toBeInstanceOf(Container);
    const output = rendered(component);

    expect(output).toContain("✓ RESEARCH (user, spawn)");
    expect(output).toContain("─── Task ───");
    expect(output).toContain("Inspect the repository");
    expect(output).toContain("─── Output ───");
    expect(output).toContain("→ $ printf 'ok'");
    expect(output).toContain("Research complete");
    expect(output).toContain(
      "2 turns ↑1.2k ↓500 R40 W20 $0.0123 ctx:12k test-model",
    );
    expect(output).not.toContain("(Ctrl+O to expand)");
  });

  it("tails long collapsed output and reveals it when expanded", () => {
    const rows = Array.from(
      { length: 12 },
      (_, index) => `row ${String(index + 1).padStart(2, "0")}`,
    ).join("\n");
    const result = makeResult({
      agent: "LONG",
      messages: [assistantMessage([textPart(rows)])],
    });
    const details = makeDetails("single", [result]);

    const collapsed = rendered(renderDetails(details));
    expect(collapsed).toContain("... 2 earlier lines");
    expect(collapsed).not.toContain("row 01");
    expect(collapsed).toContain("row 03");
    expect(collapsed).toContain("row 12");
    expect(collapsed).toContain("(Ctrl+O to expand)");

    const expanded = rendered(renderDetails(details, true));
    expect(expanded).toContain("row 01");
    expect(expanded).toContain("row 12");
    expect(expanded).not.toContain("... 2 earlier lines");
    expect(expanded).not.toContain("(Ctrl+O to expand)");
  });

  it("renders no-output, error, and pending single results", () => {
    const emptyDetails = makeDetails("single", [
      makeResult({ agent: "EMPTY", messages: [] }),
    ]);
    const empty = rendered(renderDetails(emptyDetails));
    expect(empty).toContain("✓ EMPTY (user, spawn)");
    expect(empty).toContain("(no output)");

    const emptyExpanded = renderDetails(emptyDetails, true);
    expect(emptyExpanded).toBeInstanceOf(Container);
    expect(rendered(emptyExpanded)).toContain("(no output)");

    const failedDetails = makeDetails("single", [
      makeResult({
        agent: "BROKEN",
        exitCode: 1,
        stopReason: "error",
        errorMessage: "provider unavailable",
        stderr: "provider unavailable",
      }),
    ]);
    const failed = rendered(renderDetails(failedDetails));
    expect(failed).toContain("✗ BROKEN (user, spawn) [error]");
    expect(failed).toContain("Error: provider unavailable");
    expect(rendered(renderDetails(failedDetails, true))).toContain(
      "Error: provider unavailable",
    );

    const pending = rendered(
      renderDetails(
        makeDetails("single", [
          makeResult({
            agent: "PENDING",
            exitCode: -1,
            stopReason: "pending",
          }),
        ]),
      ),
    );
    expect(pending).toContain("⏳ PENDING (user, spawn)");
    expect(pending).toContain("(no output)");
  });
});

describe("shared delegation renderResult — parallel mode", () => {
  it("renders collapsed and expanded successful results with aggregate usage", () => {
    const details = makeDetails("parallel", parallelResults(), "fork");

    const collapsedComponent = renderDetails(details);
    expect(collapsedComponent).toBeInstanceOf(Text);
    const collapsed = rendered(collapsedComponent);
    expect(collapsed).toContain("✓ parallel 2/2 tasks [fork]");
    expect(collapsed).toContain("ALPHA ✓ model-a");
    expect(collapsed).toContain("BETA ✓ model-b");
    expect(collapsed).toContain("→ read src/alpha.ts");
    expect(collapsed).toContain("alpha output");
    expect(collapsed).toContain("beta output");
    expect(collapsed).toContain("Total: 3 turns ↑3.0k ↓300 R30 W15 $0.0300");
    expect(collapsed).toContain("(Ctrl+O to expand)");

    const expandedComponent = renderDetails(details, true);
    expect(expandedComponent).toBeInstanceOf(Container);
    const expanded = rendered(expandedComponent);
    expect(expanded).toContain("✓ parallel 2/2 tasks [fork]");
    expect(expanded).toContain("ALPHA ✓ model-a");
    expect(expanded).toContain("Task: alpha task");
    expect(expanded).toContain("→ read src/alpha.ts");
    expect(expanded).toContain("alpha output");
    expect(expanded).toContain("Task: beta task");
    expect(expanded).toContain("beta output");
    expect(expanded).toContain(
      "1 turn ↑1.0k ↓100 R10 W5 $0.0100 ctx:1.0k model-a",
    );
    expect(expanded).toContain("Total: 3 turns ↑3.0k ↓300 R30 W15 $0.0300");
    expect(expanded).not.toContain("(Ctrl+O to expand)");
  });

  it("distinguishes failed and running parallel results", () => {
    const ok = makeResult({
      agent: "OK",
      task: "ok task",
      messages: [assistantMessage([textPart("ok output")])],
    });
    const failed = makeResult({
      agent: "BAD",
      task: "bad task",
      exitCode: 1,
      stopReason: "error",
      errorMessage: "beta exploded",
      stderr: "beta exploded",
    });
    const pending = makeResult({
      agent: "WAIT",
      task: "wait task",
      exitCode: -1,
      stopReason: "pending",
    });

    // Expansion does not turn a running parallel result into a container:
    // the pending row and done/running counts remain visible.
    const runningComponent = renderDetails(
      makeDetails("parallel", [ok, failed, pending]),
      true,
    );
    expect(runningComponent).toBeInstanceOf(Text);
    const running = rendered(runningComponent);
    expect(running).toContain("⏳ parallel 2/3 done, 1 running [spawn]");
    expect(running).toContain("OK ✓");
    expect(running).toContain("BAD ✗");
    expect(running).toContain("beta exploded");
    expect(running).toContain("WAIT ⏳");
    expect(running).toContain("(running...)");
    expect(running).not.toContain("Total:");
    expect(running).not.toContain("(Ctrl+O to expand)");

    const settledDetails = makeDetails("parallel", [ok, failed]);
    const settled = rendered(renderDetails(settledDetails));
    expect(settled).toContain("◐ parallel 1/2 tasks [spawn]");
    expect(settled).toContain("BAD ✗");
    expect(settled).toContain("beta exploded");
    expect(settled).toContain("(Ctrl+O to expand)");

    const settledExpanded = renderDetails(settledDetails, true);
    expect(settledExpanded).toBeInstanceOf(Container);
    const expanded = rendered(settledExpanded);
    expect(expanded).toContain("BAD ✗");
    expect(expanded).toContain("Task: bad task");
    expect(expanded).toContain("beta exploded");
  });
});

describe("shared delegation renderResult — content fallback", () => {
  it("uses tool content when details are absent or empty", () => {
    const fallback = renderResult(
      {
        content: [{ type: "text", text: "fallback output" }],
        details: undefined,
      },
      false,
      theme,
    );
    expect(rendered(fallback)).toBe("fallback output");

    const empty = renderResult(
      { content: [], details: makeDetails("single", []) },
      false,
      theme,
    );
    expect(rendered(empty)).toBe("(no output)");
  });
});
