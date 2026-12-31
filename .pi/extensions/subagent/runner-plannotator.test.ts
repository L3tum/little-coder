import { afterEach, describe, expect, it, vi } from "vitest";

const originalArgv = process.argv;

afterEach(() => {
  process.argv = originalArgv;
  vi.resetModules();
});

describe("subagent plannotator allowlist inheritance", () => {
  it.each(["--tools", "-t"])(
    "retains planner definitions in the inherited fallback tools with %s",
    async (toolsFlag) => {
      process.argv = [
        "node",
        "pi",
        "--extension",
        "/repo/vendor/plannotator/index.ts",
        toolsFlag,
        "read",
      ];
      vi.resetModules();
      const { buildPiArgs } = await import("../_shared/delegation/runner.js");
      const agent = {
        name: "ARG-AGENT",
        description: "test",
        systemPrompt: "",
        source: "user" as const,
        filePath: "/tmp/arg-agent.md",
      };

      const args = buildPiArgs(agent, null, "Task: t", "spawn", null, null);
      const toolsIndex = args.indexOf("--tools");
      expect(args[toolsIndex + 1]).toBe(
        "read,plannotator_submit_plan,plannotator_mark_done",
      );

      const explicitArgs = buildPiArgs(
        { ...agent, tools: ["read"] },
        null,
        "Task: t",
        "spawn",
        null,
        null,
      );
      const explicitToolsIndex = explicitArgs.indexOf("--tools");
      expect(explicitArgs[explicitToolsIndex + 1]).toBe(
        "read,plannotator_submit_plan,plannotator_mark_done",
      );
    },
  );

  it.each(["--no-tools", "-nt"])(
    "retains planner definitions when the parent uses %s",
    async (noToolsFlag) => {
      process.argv = [
        "node",
        "pi",
        "--extension",
        "/repo/vendor/plannotator/index.ts",
        noToolsFlag,
      ];
      vi.resetModules();
      const { buildPiArgs } = await import("../_shared/delegation/runner.js");
      const args = buildPiArgs(
        {
          name: "ARG-AGENT",
          description: "test",
          systemPrompt: "",
          source: "user" as const,
          filePath: "/tmp/arg-agent.md",
        },
        null,
        "Task: t",
        "spawn",
        null,
        null,
      );
      expect(args).not.toContain("--no-tools");
      expect(args[args.indexOf("--tools") + 1]).toBe(
        "plannotator_submit_plan,plannotator_mark_done",
      );
    },
  );

  it("does not inherit flag-looking prompt text after --", async () => {
    process.argv = [
      "node",
      "pi",
      "--extension",
      "/repo/vendor/plannotator/index.ts",
      "--tools",
      "read",
      "--",
      "-t=bash",
      "prompt",
    ];
    vi.resetModules();
    const { buildPiArgs } = await import("../_shared/delegation/runner.js");
    const args = buildPiArgs(
      {
        name: "ARG-AGENT",
        description: "test",
        systemPrompt: "",
        source: "user" as const,
        filePath: "/tmp/arg-agent.md",
      },
      null,
      "Task: t",
      "spawn",
      null,
      null,
    );
    expect(args).not.toContain("--");
    expect(args).not.toContain("-t=bash");
    expect(args[args.indexOf("--tools") + 1]).toBe(
      "read,plannotator_submit_plan,plannotator_mark_done",
    );
    expect(args).toContain("-p");
    expect(args.at(-1)).toContain("Task: t");
  });
});
