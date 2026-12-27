/**
 * Advisor extension tests.
 *
 * Coverage (task matrix): /advisor-model arg matrix (set/show/clear,
 * unvalidated-model note, settings round-trip through a real temp
 * PI_CODING_AGENT_DIR), the ask_advisor tool happy path THROUGH THE RUNNER
 * SEAM (__setAdvisorChildRunnerForTests / explicit runner param), the
 * unset-model path (must never consult the current model), the failure
 * paths (failed child result, throwing runner — must not rethrow), and the
 * /advisor subagent-mode guard.
 *
 * NOTHING here touches network, providers, or real child processes: the
 * only child-runner ever executed is the injected fake (the module override
 * takes effect between an explicit runner and the real default — see
 * consult.ts).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
// The advisor's allowlist is DERIVED from this list (consult.ts) — imported
// here so the equality is pinned, which is the whole point of exporting it.
import { READ_ONLY_TOOLS } from "../_shared/delegation/api.js";
import advisorExtension, {
  ADVISOR_UNSET_MESSAGE,
  isAdvisorUnsetValue,
  validateAdvisorModel,
} from "./index.ts";
import {
  ADVISOR_TOOLS,
  buildAdvisorAgent,
  classifyAdvisorResult,
  consultAdvisor,
  formatAdvisorTask,
  __setAdvisorChildRunnerForTests,
  type AdvisorChildRunner,
  type AdvisorConsultRequest,
} from "./consult.ts";
import {
  __resetAdvisorSettingsCache,
  advisorSettingsPath,
  clearAdvisorModel,
  getAdvisorModel,
  setAdvisorModel,
} from "./settings.ts";
import { emptyUsage } from "../_shared/delegation/types.ts";
import type { SingleResult } from "../_shared/delegation/api.ts";

// ---------------------------------------------------------------------------
// Harness: capture registerCommand/registerTool into maps
// ---------------------------------------------------------------------------

type NotifyLevel = "info" | "warning" | "error";
interface CommandCtx {
  ui: {
    notify: (message: string, level?: NotifyLevel) => void;
    setWorkingMessage?: (message?: string) => void;
  };
  cwd: string;
  modelRegistry?: unknown;
  signal?: AbortSignal;
}

interface ToolResultLike {
  content: Array<{ type: string; text: string }>;
  isError?: boolean;
  details?: Record<string, unknown>;
}

type CommandHandler = (args: string, ctx: CommandCtx) => Promise<void>;
interface ToolLike {
  execute: (
    id: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    onUpdate: undefined,
    ctx: { cwd: string },
  ) => Promise<ToolResultLike>;
}

const registrations = (() => {
  const commands = new Map<
    string,
    { description: string; handler: CommandHandler }
  >();
  const tools = new Map<string, ToolLike>();
  advisorExtension({
    registerCommand: (
      name: string,
      options: { description: string; handler: CommandHandler },
    ) => commands.set(name, options),
    registerTool: (tool: { name: string; execute: ToolLike["execute"] }) =>
      tools.set(tool.name, tool as ToolLike),
  } as unknown as ExtensionAPI);
  return { commands, tools };
})();

function makeCtx(modelRegistry?: unknown): {
  ctx: CommandCtx;
  notices: Array<{ message: string; level?: NotifyLevel }>;
  working: Array<string | undefined>;
} {
  const notices: Array<{ message: string; level?: NotifyLevel }> = [];
  const working: Array<string | undefined> = [];
  return {
    ctx: {
      ui: {
        notify: (message, level) => notices.push({ message, level }),
        setWorkingMessage: (message) => working.push(message),
      },
      cwd: "/fake-cwd",
      modelRegistry,
    },
    notices,
    working,
  };
}

function registryFinding(...ids: string[]): {
  find: (provider: string, modelId: string) => { id: string } | undefined;
} {
  return {
    find: (provider: string, modelId: string) =>
      ids.includes(`${provider}/${modelId}`)
        ? { id: `${provider}/${modelId}` }
        : undefined,
  };
}

// ---------------------------------------------------------------------------
// SingleResult fixtures (no child process involved — the seam returns these)
// ---------------------------------------------------------------------------

function assistantMessage(text: string): SingleResult["messages"][number] {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
  } as unknown as SingleResult["messages"][number];
}

function makeResult(overrides: Partial<SingleResult> = {}): SingleResult {
  return {
    agent: "advisor",
    agentSource: "user",
    task: "task",
    exitCode: 0,
    messages: [assistantMessage("Advisor answer: extract the parser first.")],
    stderr: "",
    usage: emptyUsage(),
    ...overrides,
  };
}

function fakeRunner(
  result: SingleResult = makeResult(),
  opts: { throwWith?: string } = {},
): { runner: AdvisorChildRunner; calls: AdvisorConsultRequest[] } {
  const calls: AdvisorConsultRequest[] = [];
  const runner: AdvisorChildRunner = async (req) => {
    calls.push(req);
    if (opts.throwWith) throw new Error(opts.throwWith);
    return result;
  };
  return { runner, calls };
}

function runTool(params: Record<string, unknown>): Promise<ToolResultLike> {
  const tool = registrations.tools.get("ask_advisor");
  if (!tool) throw new Error("ask_advisor tool was not registered");
  return tool.execute("tc-1", params, undefined, undefined, {
    cwd: "/fake-cwd",
  });
}

// ---------------------------------------------------------------------------
// Isolation: temp agent dir + cleared seams/caches per test
// ---------------------------------------------------------------------------

let agentDir = "";

beforeEach(() => {
  agentDir = mkdtempSync(join(tmpdir(), "advisor-test-"));
  vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
  // Not a subagent by default (the /advisor guard test opts in per test).
  vi.stubEnv("LITTLE_CODER_SUBAGENT", "");
  vi.stubEnv("PI_SUBAGENT_DEPTH", "");
  __resetAdvisorSettingsCache();
  __setAdvisorChildRunnerForTests(null);
});

afterEach(() => {
  __setAdvisorChildRunnerForTests(null);
  __resetAdvisorSettingsCache();
  vi.unstubAllEnvs();
  rmSync(agentDir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// settings round-trip (real file, temp PI_CODING_AGENT_DIR)
// ---------------------------------------------------------------------------

describe("advisor settings store", () => {
  it("round-trips set → read → clear through the global settings file", async () => {
    expect(getAdvisorModel()).toBeUndefined();
    expect(await setAdvisorModel("anthropic/claude-sonnet-4")).toEqual({
      ok: true,
    });
    expect(getAdvisorModel()).toBe("anthropic/claude-sonnet-4");
    const onDisk = JSON.parse(readFileSync(advisorSettingsPath(), "utf-8"));
    expect(onDisk.little_coder.advisor_model).toBe("anthropic/claude-sonnet-4");

    expect(await clearAdvisorModel()).toEqual({ ok: true });
    expect(getAdvisorModel()).toBeUndefined();
    const afterClear = JSON.parse(readFileSync(advisorSettingsPath(), "utf-8"));
    expect("advisor_model" in afterClear.little_coder).toBe(false);
    // Idempotent clear.
    expect(await clearAdvisorModel()).toEqual({ ok: true });
  });

  it("preserves sibling keys (little_coder and top level) on write", async () => {
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(
      advisorSettingsPath(),
      JSON.stringify({
        theme: "dark",
        little_coder: {
          subagent_models: { all: "openai/gpt-5" },
          subagent_level: "high",
        },
      }),
    );
    __resetAdvisorSettingsCache();
    expect(await setAdvisorModel("llamacpp/qwen-strong")).toEqual({ ok: true });
    const onDisk = JSON.parse(readFileSync(advisorSettingsPath(), "utf-8"));
    expect(onDisk.theme).toBe("dark");
    expect(onDisk.little_coder.subagent_models).toEqual({
      all: "openai/gpt-5",
    });
    expect(onDisk.little_coder.subagent_level).toBe("high");
    expect(onDisk.little_coder.advisor_model).toBe("llamacpp/qwen-strong");
  });

  it("treats non-string stored values as unset (schema-drift containment)", () => {
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(
      advisorSettingsPath(),
      JSON.stringify({ little_coder: { advisor_model: 42 } }),
    );
    __resetAdvisorSettingsCache();
    expect(getAdvisorModel()).toBeUndefined();
  });

  it("reports a failed write as { ok: false, error } — never throws (malformed file is refused, not clobbered)", async () => {
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(advisorSettingsPath(), "{ not json");
    __resetAdvisorSettingsCache();
    const r = await setAdvisorModel("anthropic/claude-sonnet-4");
    expect(r.ok).toBe(false);
    expect(typeof (r as { error?: string }).error).toBe("string");
    // The malformed bytes survive untouched (refusal, not clobber).
    expect(readFileSync(advisorSettingsPath(), "utf-8")).toBe("{ not json");
  });
});

// ---------------------------------------------------------------------------
// /advisor-model command + validation helper
// ---------------------------------------------------------------------------

describe("/advisor-model", () => {
  const handler = () => {
    const cmd = registrations.commands.get("advisor-model");
    if (!cmd) throw new Error("/advisor-model was not registered");
    return cmd.handler;
  };

  it("shows the unset hint (points at /advisor-model + /model)", async () => {
    const { ctx, notices } = makeCtx();
    await handler()("", ctx);
    expect(notices).toHaveLength(1);
    expect(notices[0].message).toContain("not set");
    expect(notices[0].message).toContain("/advisor-model <provider/model>");
    expect(notices[0].level).toBe("info");
  });

  it("shows the current value when set", async () => {
    await setAdvisorModel("anthropic/claude-sonnet-4");
    const { ctx, notices } = makeCtx();
    await handler()("", ctx);
    expect(notices[0].message).toContain("anthropic/claude-sonnet-4");
  });

  it("stores a catalogue-known model (validated)", async () => {
    const { ctx, notices } = makeCtx(
      registryFinding("anthropic/claude-sonnet-4"),
    );
    await handler()("anthropic/claude-sonnet-4", ctx);
    expect(getAdvisorModel()).toBe("anthropic/claude-sonnet-4");
    expect(notices[0].message).toContain("set to anthropic/claude-sonnet-4");
    expect(notices[0].message).not.toContain("not validated");
  });

  it("stores a model with an unvalidated note when no catalogue is reachable", async () => {
    const { ctx, notices } = makeCtx(undefined);
    await handler()("provider/whatever-1", ctx);
    expect(getAdvisorModel()).toBe("provider/whatever-1");
    expect(notices[0].message).toContain("not validated");
  });

  it("stores with an unvalidated note when the catalogue lookup throws", async () => {
    const { ctx, notices } = makeCtx({
      find: () => {
        throw new Error("registry exploded");
      },
    });
    await handler()("provider/whatever-1", ctx);
    expect(getAdvisorModel()).toBe("provider/whatever-1");
    expect(notices[0].message).toContain("not validated");
    expect(notices[0].message).toContain("registry exploded");
  });

  it("refuses a catalogue-unknown model and stores nothing", async () => {
    const { ctx, notices } = makeCtx(
      registryFinding("anthropic/claude-sonnet-4"),
    );
    await handler()("anthropic/not-a-model", ctx);
    expect(notices[0].level).toBe("warning");
    expect(notices[0].message).toContain("model catalogue");
    expect(getAdvisorModel()).toBeUndefined();
  });

  it("removes the setting for clear/none/unset (case-insensitive)", async () => {
    for (const word of ["clear", "none", "unset", "CLEAR"]) {
      await setAdvisorModel("anthropic/claude-sonnet-4");
      const { ctx, notices } = makeCtx();
      await handler()(word, ctx);
      expect(getAdvisorModel()).toBeUndefined();
      expect(notices[0].level).toBe("info");
    }
  });

  it("rejects values that are not a single provider/model token", async () => {
    const { ctx, notices } = makeCtx(registryFinding("x/y"));
    await handler()("no-slash-here", ctx);
    expect(notices[0].level).toBe("warning");
    expect(getAdvisorModel()).toBeUndefined();

    await handler()("provider/one two", ctx);
    expect(getAdvisorModel()).toBeUndefined();
  });
});

describe("validateAdvisorModel", () => {
  it("splits at the FIRST slash (openrouter-style ids keep their slash)", () => {
    const find = vi.fn(() => ({ id: "x" }));
    const v = validateAdvisorModel("openrouter/anthropic/claude-sonnet", {
      find,
    });
    expect(v.kind).toBe("valid");
    expect(find).toHaveBeenCalledWith("openrouter", "anthropic/claude-sonnet");
  });

  it("flags malformed shapes", () => {
    expect(validateAdvisorModel("bare", undefined).kind).toBe("invalid");
    expect(validateAdvisorModel("provider/", undefined).kind).toBe("invalid");
    expect(validateAdvisorModel("/model", undefined).kind).toBe("invalid");
  });

  it("isAdvisorUnsetValue matches clear/none/unset case-insensitively", () => {
    expect(isAdvisorUnsetValue("clear")).toBe(true);
    expect(isAdvisorUnsetValue(" None ")).toBe(true);
    expect(isAdvisorUnsetValue("UNSET")).toBe(true);
    expect(isAdvisorUnsetValue("anthropic/claude")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// consult pure helpers + consultAdvisor through the seam
// ---------------------------------------------------------------------------

describe("consult helpers", () => {
  it("formats the task with and without the context block", () => {
    expect(formatAdvisorTask("  how do I stream?  ")).toBe(
      "Question:\nhow do I stream?",
    );
    const withCtx = formatAdvisorTask("why OOM?", "  384k ctx, batch=64 ");
    expect(withCtx).toContain("Question:\nwhy OOM?");
    expect(withCtx).toContain(
      "Context provided by the working model:\n384k ctx, batch=64",
    );
  });

  it("builds a read-only agent pinned to the advisor model", () => {
    const agent = buildAdvisorAgent("anthropic/claude-sonnet-4");
    expect(agent.model).toBe("anthropic/claude-sonnet-4");
    expect(agent.tools).toEqual([...ADVISOR_TOOLS]);
    expect(agent.tools).toContain("read");
    // NOT a hand-copied list any more: the advisor's allowlist IS the
    // subagent extension's shared read-only set. Pinned as a SET so an
    // addition to that set (or a re-mirror here) fails here instead of
    // drifting silently.
    expect([...ADVISOR_TOOLS].sort()).toEqual([...READ_ONLY_TOOLS].sort());
    for (const forbidden of ["bash", "write", "edit", "delete", "subagent"]) {
      expect(agent.tools).not.toContain(forbidden);
    }
  });

  it("classifies a clean child run as a success with the final answer", () => {
    const outcome = classifyAdvisorResult(makeResult(), "m/x");
    expect(outcome.ok).toBe(true);
    expect(outcome.ok === true && outcome.answer).toBe(
      "Advisor answer: extract the parser first.",
    );
  });

  it("classifies exit/stderr, stopReason/errorMessage, and empty-answer runs as failures", () => {
    const exitFail = classifyAdvisorResult(
      makeResult({ exitCode: 1, messages: [], stderr: "model not found: x/y" }),
      "m/x",
    );
    expect(exitFail.ok).toBe(false);
    expect(exitFail.ok === false && exitFail.error).toContain(
      "model not found: x/y",
    );

    const llmFail = classifyAdvisorResult(
      makeResult({ stopReason: "error", errorMessage: "429 rate limited" }),
      "m/x",
    );
    expect(llmFail.ok).toBe(false);
    expect(llmFail.ok === false && llmFail.error).toContain("429 rate limited");

    const noAnswer = classifyAdvisorResult(
      makeResult({ messages: [], stderr: "" }),
      "m/x",
    );
    expect(noAnswer.ok).toBe(false);
    expect(noAnswer.ok === false && noAnswer.error).toContain(
      "provider is unreachable",
    );
  });

  it("consultAdvisor honors an EXPLICIT runner and forwards the built request", async () => {
    const { runner, calls } = fakeRunner();
    const outcome = await consultAdvisor({
      model: "anthropic/claude-sonnet-4",
      question: "best way to debounce?",
      context: "react hook",
      cwd: "/repo",
      runner,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].agent.model).toBe("anthropic/claude-sonnet-4");
    expect(calls[0].task).toContain("best way to debounce?");
    expect(calls[0].task).toContain("react hook");
    expect(calls[0].cwd).toBe("/repo");
    expect(outcome.ok).toBe(true);
  });

  it("consultAdvisor prefers the module-level override over the real default", async () => {
    const { runner, calls } = fakeRunner(makeResult());
    __setAdvisorChildRunnerForTests(runner);
    const outcome = await consultAdvisor({
      model: "m/one",
      question: "q",
      cwd: "/x",
    });
    expect(calls).toHaveLength(1);
    expect(outcome.ok).toBe(true);
  });

  it("consultAdvisor converts a throwing runner into a failed outcome (never rejects)", async () => {
    const outcome = await consultAdvisor({
      model: "m/one",
      question: "q",
      cwd: "/x",
      runner: fakeRunner(undefined, { throwWith: "spawn EACCES" }).runner,
    });
    expect(outcome.ok).toBe(false);
    expect(outcome.ok === false && outcome.error).toContain("spawn EACCES");
  });
});

// ---------------------------------------------------------------------------
// ask_advisor tool
// ---------------------------------------------------------------------------

describe("ask_advisor tool", () => {
  it("happy path: consults THROUGH THE SEAM and returns the advisor's answer", async () => {
    await setAdvisorModel("anthropic/claude-sonnet-4");
    const { runner, calls } = fakeRunner(
      makeResult({ messages: [assistantMessage("Use a WAL, not two files.")] }),
    );
    __setAdvisorChildRunnerForTests(runner);

    const result = await runTool({
      question: "design a crash-safe cache?",
      context: "node 22",
    });
    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toBe("Use a WAL, not two files.");
    expect(result.details).toMatchObject({
      ok: true,
      model: "anthropic/claude-sonnet-4",
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].agent.model).toBe("anthropic/claude-sonnet-4");
    expect(calls[0].agent.tools).not.toContain("bash");
    expect(calls[0].task).toContain("design a crash-safe cache?");
    expect(calls[0].task).toContain("node 22");
    expect(calls[0].cwd).toBe("/fake-cwd");
  });

  it("unset model: failed result pointing at /advisor-model, ZERO child runs", async () => {
    const { runner, calls } = fakeRunner();
    __setAdvisorChildRunnerForTests(runner);

    const result = await runTool({ question: "anything" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("/advisor-model");
    expect(result.content[0].text).toBe(ADVISOR_UNSET_MESSAGE);
    expect(calls).toHaveLength(0);
  });

  it("failed child run: error text surfaces as a failed tool result (no throw)", async () => {
    await setAdvisorModel("m/unknown");
    __setAdvisorChildRunnerForTests(
      fakeRunner(
        makeResult({
          exitCode: 1,
          messages: [],
          stderr: "unknown model m/unknown",
        }),
      ).runner,
    );
    const result = await runTool({ question: "q" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("Advisor consultation failed");
    expect(result.content[0].text).toContain("unknown model m/unknown");
  });

  it("throwing runner: failed result with the thrown message (no throw)", async () => {
    await setAdvisorModel("m/one");
    __setAdvisorChildRunnerForTests(
      fakeRunner(undefined, { throwWith: "provider down" }).runner,
    );
    const result = await runTool({ question: "q" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("provider down");
  });

  it("requires a non-blank question", async () => {
    await setAdvisorModel("m/one");
    const { runner, calls } = fakeRunner();
    __setAdvisorChildRunnerForTests(runner);
    const result = await runTool({ question: "   " });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("question is required");
    expect(calls).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// /advisor command
// ---------------------------------------------------------------------------

describe("/advisor command", () => {
  const handler = () => {
    const cmd = registrations.commands.get("advisor");
    if (!cmd) throw new Error("/advisor was not registered");
    return cmd.handler;
  };

  it("is disabled in subagent mode with a friendly notify (the /readme guard)", async () => {
    vi.stubEnv("LITTLE_CODER_SUBAGENT", "1");
    await setAdvisorModel("m/one");
    const { runner, calls } = fakeRunner();
    __setAdvisorChildRunnerForTests(runner);

    const { ctx, notices } = makeCtx();
    await handler()("should this run?", ctx);
    expect(notices[0].level).toBe("warning");
    expect(notices[0].message).toContain("disabled in subagent mode");
    expect(calls).toHaveLength(0);
  });

  it("shows a usage hint without a question", async () => {
    const { ctx, notices } = makeCtx();
    await handler()("   ", ctx);
    expect(notices[0].message).toContain("Usage: /advisor <question>");
  });

  it("tells the user to configure the model when unset", async () => {
    const { ctx, notices } = makeCtx();
    await handler()("q", ctx);
    expect(notices[0].level).toBe("warning");
    expect(notices[0].message).toContain("/advisor-model");
  });

  it("consults (through the seam) and renders the answer via notify", async () => {
    await setAdvisorModel("anthropic/claude-sonnet-4");
    const { runner, calls } = fakeRunner(
      makeResult({ messages: [assistantMessage("Prefer the adapter seam.")] }),
    );
    __setAdvisorChildRunnerForTests(runner);

    const { ctx, notices, working } = makeCtx();
    await handler()("adapter or subclass?", ctx);
    expect(calls).toHaveLength(1);
    expect(notices).toHaveLength(1);
    expect(notices[0].message).toContain("Advisor (anthropic/claude-sonnet-4)");
    expect(notices[0].message).toContain("Prefer the adapter seam.");
    // Working message set on entry, cleared on exit.
    expect(working[0]).toContain("Consulting the advisor");
    expect(working[working.length - 1]).toBeUndefined();
  });

  it("surfaces a failed consultation as a warning", async () => {
    await setAdvisorModel("m/one");
    __setAdvisorChildRunnerForTests(
      fakeRunner(
        makeResult({ exitCode: -1, messages: [], stderr: "spawn failed" }),
      ).runner,
    );
    const { ctx, notices } = makeCtx();
    await handler()("q", ctx);
    expect(notices[0].level).toBe("warning");
    expect(notices[0].message).toContain("failed");
    expect(notices[0].message).toContain("spawn failed");
  });
});
