/**
 * Ralph loop — unit tests.
 *
 * Mocks:
 *  - ../_shared/delegation/runner.js — runAgent NEVER spawns a real `pi --mode json`
 *    child (same pattern as mode-commands/index.test.ts). Ralph spawns three
 *    child kinds: RESEARCH/EXECUTION workers (--fresh mode),
 *    RALPH-EVALUATOR (the judge) and RALPH-SUMMARIZER (final report on
 *    PASS). The mock records every call (agent, task, spawn contract) and
 *    returns deterministic per-agent output — or a failure exit / throw —
 *    so the strike, cascade and fresh-loop paths are testable without a
 *    single real subprocess.
 *  - pi.exec — the --verify gate never runs a real shell command.
 *
 * Nothing here awaits a real timer (the spawn budgets are 10/30 minutes)
 * or touches the real $HOME (stubbed to a temp dir per test).
 */
import * as fs from "node:fs";
import * as os from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CUSTOM_TYPE_RUN_STATE,
  interruptedRunsInBranch,
  readRunState,
} from "../_shared/delegation-log.js";

// ---------------------------------------------------------------------------
// Runner mock (see the header comment).
// ---------------------------------------------------------------------------

const runnerState = vi.hoisted(() => ({
  calls: [] as {
    agent: string;
    task: string;
    /** The resolved child model, including Ralph/settings overrides. */
    model?: string;
    runOpts: {
      delegationMode: string;
      parentDepth: number;
      maxDepth: number;
      preventCycles: boolean;
    };
  }[],
  /**
   * Ordered per-agent outputs: string (success text) | { __fail: true }
   * (failure exit) | Error (spawn throw). Once exhausted, falls back to
   * output[agentName].
   */
  sequence: {} as Record<string, (string | { __fail: true } | Error)[]>,
  output: {} as Record<string, string>,
  /** Agents whose child hangs until its signal aborts (watchdog tests). */
  hangFor: new Set<string>(),
  reset() {
    this.calls.length = 0;
    this.sequence = {};
    this.output = {};
    this.hangFor.clear();
  },
}));

// pi.exec stub state (the --verify gate).
const execState = vi.hoisted(() => ({
  calls: [] as { shell: string; args: string[]; options?: unknown }[],
  /** Next results in call order; default is exit 0 + empty output. */
  results: [] as Array<
    { exitCode: number; stdout: string; stderr: string } | Error
  >,
  reset() {
    this.calls.length = 0;
    this.results.length = 0;
  },
}));

vi.mock("../_shared/delegation/runner.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../_shared/delegation/runner.js")>();
  const zeroUsage = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cost: 0,
    contextTokens: 0,
    turns: 0,
  };
  return {
    // Spread the REAL module first: run.ts also imports makeFailureResult /
    // toPhaseOutcome from here and must use the real shapes.
    ...actual,
    runAgent: vi.fn(async (opts: any) => {
      const agentName: string = opts.agentName;
      const agent = opts.agents?.[0] ?? {};
      runnerState.calls.push({
        agent: agentName,
        task: opts.task,
        model: opts.agents?.[0]?.model,
        runOpts: {
          delegationMode: opts.delegationMode,
          parentDepth: opts.parentDepth,
          maxDepth: opts.maxDepth,
          preventCycles: opts.preventCycles,
        },
      });
      const seq = runnerState.sequence[agentName];
      const item = seq && seq.length > 0 ? seq.shift() : undefined;
      if (item instanceof Error) {
        throw item;
      }
      const base = {
        agent: agentName,
        agentSource: agent.source ?? ("user" as const),
        task: opts.task,
        messages: [] as unknown[],
        stderr: "",
        usage: zeroUsage,
      };
      if (runnerState.hangFor.has(agentName)) {
        return new Promise((resolve) => {
          const aborted = {
            ...base,
            exitCode: 130,
            stopReason: "aborted" as const,
            stderr: "Subagent was aborted.",
            errorMessage: "Subagent was aborted.",
          };
          const onAbort = () => resolve(aborted);
          if (opts.signal?.aborted) onAbort();
          else opts.signal?.addEventListener("abort", onAbort, { once: true });
        });
      }
      if (item && typeof item === "object" && "__fail" in item) {
        return {
          ...base,
          exitCode: 1,
          stopReason: "error",
          stderr: `${agentName} failed (simulated)`,
        };
      }
      const text =
        typeof item === "string"
          ? item
          : (runnerState.output[agentName] ?? `OUTPUT-${agentName}`);
      return {
        ...base,
        exitCode: 0,
        messages: [{ role: "assistant", content: [{ type: "text", text }] }],
      };
    }),
  };
});

// ---------------------------------------------------------------------------
// Harness fixtures.
// ---------------------------------------------------------------------------

const tmpDirs: string[] = [];

function makeTempCwd(): string {
  const dir = fs.mkdtempSync(join(os.tmpdir(), "ralph-test-"));
  tmpDirs.push(dir);
  return dir;
}

async function makePi() {
  // Dynamic import: each test gets the fresh module instance registered by
  // the resetModules() in beforeEach (run.ts keeps module-level run state).
  const { default: ralphLoop } = await import("./index.ts");
  const commands: string[] = [];
  const handlers: Record<string, (args?: string, ctx?: any) => Promise<void>> =
    {};
  const events: Record<string, (...args: unknown[]) => unknown> = {};
  const tools: Record<string, any> = {};
  const userMessages: string[] = [];
  const messageOpts: unknown[] = [];
  const pi: any = {
    registerCommand: (name: string, def: any) => {
      commands.push(name);
      handlers[name] = def.handler;
    },
    registerTool: (tool: any) => {
      tools[tool.name] = tool;
    },
    on: (event: string, fn: (...args: unknown[]) => unknown) => {
      events[event] = fn;
    },
    // The run resolves the delegation-depth config via pi.getFlag; undefined
    // lets the defaults apply (same convention as the mode-commands tests).
    getFlag: () => undefined,
    sendUserMessage: (text: string, options?: unknown) => {
      userMessages.push(text);
      messageOpts.push(options);
    },
    appendEntry: vi.fn(),
    setSessionName: vi.fn(),
    exec: vi.fn(async (shell: string, args: string[], options?: unknown) => {
      execState.calls.push({ shell, args, options });
      const next = execState.results.shift();
      if (next instanceof Error) {
        throw next;
      }
      const r = next ?? { exitCode: 0, stdout: "", stderr: "" };
      return { code: r.exitCode, stdout: r.stdout, stderr: r.stderr };
    }),
  };
  ralphLoop(pi);
  return { commands, handlers, events, tools, userMessages, messageOpts, pi };
}

function writeSubagentModels(models: Record<string, string>): void {
  const agentDir = join(process.env.HOME as string, ".pi", "agent");
  fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(
    join(agentDir, "settings.json"),
    JSON.stringify({ little_coder: { subagent_models: models } }),
  );
}

function makeCtx(opts: { sessionId?: string; sessionName?: string } = {}) {
  const notifications: { text: string; level?: string }[] = [];
  const statusCalls: { key: string; text: string | undefined }[] = [];
  const cwd = makeTempCwd();
  const ctx: any = {
    ui: {
      notify: (text: string, level?: string) =>
        notifications.push({ text, level }),
      setStatus: (key: string, text: string | undefined) =>
        statusCalls.push({ key, text }),
    },
    cwd,
  };
  if (opts.sessionId || opts.sessionName) {
    ctx.sessionManager = {
      ...(opts.sessionId
        ? { getHeader: () => ({ type: "header", id: opts.sessionId }) }
        : {}),
      ...(opts.sessionName ? { getSessionName: () => opts.sessionName } : {}),
    };
  }
  return { ctx, notifications, cwd, statusCalls };
}

/** The fresh module instance's run-state surface (same instance index.ts uses). */
async function runModule() {
  return import("./run.js");
}

/** The run's ledger entries (pi.appendEntry data payloads, in order). */
function ledgerEntries(pi: any): Record<string, unknown>[] {
  return pi.appendEntry.mock.calls.map(
    (c: unknown[]) => c[1] as Record<string, unknown>,
  );
}

/** Branch-shaped entries (the real session-branch custom-entry shape). */
function asBranch(entries: Record<string, unknown>[]) {
  return entries.map((data) => ({
    type: "custom",
    customType: CUSTOM_TYPE_RUN_STATE,
    data,
  }));
}

const failVerdict = (reason: string) =>
  JSON.stringify({ verdict: "fail", reason, evidence: "simulated evidence" });
const passVerdict = (reason: string) =>
  JSON.stringify({ verdict: "pass", reason, evidence: "simulated evidence" });

/** Poll until no run is active for the ctx's session (fresh-loop end). */
async function waitForRunEnd(ctx: any, timeoutMs = 5000) {
  await vi.waitFor(
    async () => {
      const { getActiveRalphRun } = await runModule();
      expect(getActiveRalphRun(ctx.sessionManager)).toBeUndefined();
    },
    { timeout: timeoutMs },
  );
}

beforeEach(() => {
  runnerState.reset();
  execState.reset();
  vi.resetModules();
  // No ambient subagent markers: the commands are interactive-only and the
  // guard under test is the explicit one (test 1 sets the env itself).
  vi.stubEnv("LITTLE_CODER_SUBAGENT", "");
  vi.stubEnv("PI_SUBAGENT_DEPTH", "");
  // Isolate every test from the real user's sidecar tree and settings.
  vi.stubEnv("HOME", makeTempCwd());
  vi.stubEnv("PI_CODING_AGENT_DIR", "");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  while (tmpDirs.length) {
    fs.rmSync(tmpDirs.pop() as string, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 1. Registration + guards
// ---------------------------------------------------------------------------

describe("ralph-loop registration and guards", () => {
  it("registers the three commands and the ralphRoundDone tool", async () => {
    const { commands, tools } = await makePi();
    expect(commands).toContain("ralph-research");
    expect(commands).toContain("ralph-implement");
    expect(commands).toContain("ralph-stop");
    expect(tools["ralphRoundDone"]).toBeDefined();
    expect(tools["ralphRoundDone"].description).toContain(
      "ONLY tool call in your message",
    );
  });

  it("registers nothing in a subagent env, so ralphRoundDone cannot leak into children", async () => {
    vi.stubEnv("LITTLE_CODER_SUBAGENT", "1");
    const { commands, tools, events, userMessages } = await makePi();
    const { ctx } = makeCtx({ sessionId: "s-guard" });

    expect(commands).toEqual([]);
    expect(tools["ralphRoundDone"]).toBeUndefined();
    expect(events["tool_call"]).toBeUndefined();
    expect(userMessages).toEqual([]);
    expect(runnerState.calls).toEqual([]);
    const { getActiveRalphRun } = await runModule();
    expect(getActiveRalphRun(ctx.sessionManager)).toBeUndefined();
  });

  it("blocks ralphRoundDone via the tool_call guard and re-refuses in execute", async () => {
    const { events, tools } = await makePi();
    const { ctx } = makeCtx({ sessionId: "s-idle" });

    const blocked = events["tool_call"](
      {
        type: "tool_call",
        toolCallId: "c1",
        toolName: "ralphRoundDone",
        input: {},
      },
      ctx,
    );
    expect(blocked).toMatchObject({ block: true });
    expect(String((blocked as { reason?: string }).reason)).toMatch(
      /no active ralph run/,
    );

    const res = await tools["ralphRoundDone"].execute(
      "c2",
      {},
      undefined,
      undefined,
      ctx,
    );
    expect(res.content[0].text).toMatch(/no active in-session ralph run/);
    expect(res.terminate).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// 2. In-session start
// ---------------------------------------------------------------------------

describe("ralph defaults and child model configuration", () => {
  it("omits the round cap by default and keeps explicit caps finite", async () => {
    const { clampMaxRounds } = await runModule();
    expect(clampMaxRounds(undefined)).toBeUndefined();
    expect(clampMaxRounds(Number.POSITIVE_INFINITY)).toBeUndefined();
    expect(clampMaxRounds(3)).toBe(3);

    const { handlers, userMessages } = await makePi();
    const { ctx } = makeCtx({ sessionId: "s-default-cap" });
    await handlers["ralph-research"]("research without a cap", ctx);
    const { getActiveRalphRun } = await runModule();
    const run = getActiveRalphRun(ctx.sessionManager);
    expect(run?.maxRounds).toBeUndefined();
    expect(userMessages[0]).toContain("Rounds: unlimited");
  });

  it("does not stop at the old ten-round default", async () => {
    runnerState.output["RALPH-EVALUATOR"] = failVerdict("still incomplete");
    const { handlers, tools } = await makePi();
    const { ctx } = makeCtx({ sessionId: "s-over-ten" });
    await handlers["ralph-implement"]("keep going", ctx);

    for (let round = 1; round <= 11; round += 1) {
      await tools["ralphRoundDone"].execute(
        `c${round}`,
        {},
        undefined,
        undefined,
        ctx,
      );
    }
    const { getActiveRalphRun } = await runModule();
    const run = getActiveRalphRun(ctx.sessionManager);
    expect(run?.maxRounds).toBeUndefined();
    expect(run?.round).toBe(12);
    expect(run?.stopRequested).toBe(false);
  });

  it("honors /subagent-model settings and per-run evaluator precedence", async () => {
    writeSubagentModels({
      "RALPH-EVALUATOR": "settings/evaluator",
      all: "settings/all",
      "RALPH-SUMMARIZER": "settings/summarizer",
    });
    runnerState.output["RALPH-EVALUATOR"] = passVerdict("ok");
    const { handlers, tools } = await makePi();
    const { ctx } = makeCtx({ sessionId: "s-model-settings" });
    await handlers["ralph-implement"](
      "task --evaluator-model flag/evaluator --model flag/all",
      ctx,
    );
    await tools["ralphRoundDone"].execute(
      "model-c1",
      {},
      undefined,
      undefined,
      ctx,
    );

    const evaluator = runnerState.calls.find(
      (call) => call.agent === "RALPH-EVALUATOR",
    );
    const summarizer = runnerState.calls.find(
      (call) => call.agent === "RALPH-SUMMARIZER",
    );
    expect(evaluator?.model).toBe("flag/evaluator");
    expect(summarizer?.model).toBe("flag/all");
  });

  it("uses named subagent settings before the all fallback", async () => {
    writeSubagentModels({
      "RALPH-EVALUATOR": "settings/evaluator",
      all: "settings/all",
    });
    runnerState.output["RALPH-EVALUATOR"] = passVerdict("ok");
    const { handlers, tools } = await makePi();
    const { ctx } = makeCtx({ sessionId: "s-model-named" });
    await handlers["ralph-research"]("research with settings", ctx);
    await tools["ralphRoundDone"].execute(
      "model-c2",
      {},
      undefined,
      undefined,
      ctx,
    );
    expect(
      runnerState.calls.find((call) => call.agent === "RALPH-EVALUATOR")?.model,
    ).toBe("settings/evaluator");
    expect(
      runnerState.calls.find((call) => call.agent === "RALPH-SUMMARIZER")
        ?.model,
    ).toBe("settings/all");
  });

  it("parses both model flag spellings without consuming the question", async () => {
    const { parseRalphArgs } = await import("./index.ts");
    expect(
      parseRalphArgs(
        "fix the parser --model=provider/all --evaluator-model provider/judge --max-rounds=4",
      ),
    ).toMatchObject({
      question: "fix the parser",
      model: "provider/all",
      evaluatorModel: "provider/judge",
      maxRounds: 4,
    });
    expect(parseRalphArgs("task --model")).toEqual({
      error: "--model requires a value",
    });
  });
});

// ---------------------------------------------------------------------------
// 2b. In-session start (continued)
// ---------------------------------------------------------------------------

describe("in-session start", () => {
  it("sends exactly one contract message, writes start ledger + marker, names the session", async () => {
    const { handlers, userMessages, pi } = await makePi();
    const { ctx, statusCalls } = makeCtx({ sessionId: "s-1" });

    await handlers["ralph-research"](
      "What caused the outage? --max-rounds 3",
      ctx,
    );

    // Exactly ONE user message (the start contract) — no follow-up yet.
    expect(userMessages).toHaveLength(1);
    const msg = userMessages[0];
    expect(msg).toContain("RALPH LOOP START — /ralph-research");
    expect(msg).toContain("What caused the outage?");
    expect(msg).toContain("up to 3");
    expect(msg).toContain("ralphRoundDone");
    expect(msg).toContain("ONLY tool call");
    expect(msg).toContain("Progress file");

    // Start ledger entry (running) with the run's identity.
    const entries = ledgerEntries(pi);
    expect(entries).toHaveLength(1);
    expect(entries[0].command).toBe("ralph-research");
    expect(entries[0].phase).toBe("start");
    expect(entries[0].status).toBe("running");
    expect(entries[0].commandArgs).toBe("What caused the outage?");
    expect(entries[0].label).toBe("ralph-research: What caused the outage?");

    // The run is active, the progress file has its header, the marker says running.
    const { getActiveRalphRun } = await runModule();
    const run = getActiveRalphRun(ctx.sessionManager);
    expect(run).toBeDefined();
    expect(run!.maxRounds).toBe(3);
    expect(fs.existsSync(run!.progressPath)).toBe(true);
    expect(fs.readFileSync(run!.progressPath, "utf-8")).toContain(
      "# Ralph progress — /ralph-research",
    );
    expect(readRunState(run!.dir, run!.runId)?.status).toBe("running");

    // Unnamed session gets the ralph name (≤120 chars); an existing name
    // is never clobbered (separate case below).
    expect(pi.setSessionName).toHaveBeenCalledTimes(1);
    const name = pi.setSessionName.mock.calls[0][0] as string;
    expect(name.startsWith("ralph-research: ")).toBe(true);
    expect(name.length).toBeLessThanOrEqual(120);

    // Footer status set (not cleared yet).
    expect(
      statusCalls.some((s) => s.key === "ralph" && s.text !== undefined),
    ).toBe(true);
    expect(
      statusCalls.some((s) => s.key === "ralph" && s.text === undefined),
    ).toBe(false);
  });

  it("never clobbers an existing session name", async () => {
    const { handlers, pi } = await makePi();
    const { ctx } = makeCtx({ sessionId: "s-2", sessionName: "my work" });
    await handlers["ralph-implement"]("fix it", ctx);
    expect(pi.setSessionName).not.toHaveBeenCalled();
  });

  it("two consecutive in-memory runs get distinct keys: stopping the first keeps the second active", async () => {
    // In-memory sessions all resolve to the session key "in-memory" — a
    // key that is NOT unique by construction. The activeRuns map keys must
    // therefore be collision-proof (session key + monotonic sequence):
    // starting a second run must not clobber the first run's entry, and
    // stopping the first must not evict the SECOND run (which would make
    // it un-stoppable via /ralph-stop).
    const { pi } = await makePi();
    const { ctx: ctx1 } = makeCtx(); // in-memory (no header id)
    const { ctx: ctx2 } = makeCtx(); // in-memory (no header id)
    const { startRalphRun, getActiveRalphRun, stopRalphRun } =
      await runModule();

    const run1 = startRalphRun(pi, ctx1, "ralph-research", "question one", {
      maxRounds: 5,
      fresh: false,
    });
    const run2 = startRalphRun(pi, ctx2, "ralph-research", "question two", {
      maxRounds: 5,
      fresh: false,
    });
    expect(run1).not.toBe(run2);

    // Both runs are tracked: the active-run lookup resolves each one.
    expect(getActiveRalphRun(ctx1.sessionManager)).toBeDefined();
    expect(getActiveRalphRun(ctx2.sessionManager)).toBeDefined();

    // Stop the FIRST run: its detach must remove only ITS entry — the
    // second run (same session key, different run) must survive.
    stopRalphRun(pi, ctx1, run1, "test stop");
    expect(run1.stopRequested).toBe(true);
    expect(run2.stopRequested).toBe(false);
    expect(getActiveRalphRun(ctx2.sessionManager)).toBe(run2);

    // …and the second run is stoppable in turn (its entry is intact).
    stopRalphRun(pi, ctx2, run2, "test stop 2");
    expect(run2.stopRequested).toBe(true);
    expect(getActiveRalphRun(ctx2.sessionManager)).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// 3. Verdict pipeline
// ---------------------------------------------------------------------------

describe("verdict pipeline (in-session)", () => {
  it("--verify only: exit 0 → terminal ok, summarizer report relayed, marker ok, footer cleared", async () => {
    execState.results.push({
      exitCode: 0,
      stdout: "all tests pass",
      stderr: "",
    });
    runnerState.output["RALPH-SUMMARIZER"] =
      "## Final report\nEverything works.";
    const { handlers, tools, userMessages, pi } = await makePi();
    const { ctx, statusCalls } = makeCtx({ sessionId: "s-3" });

    await handlers["ralph-implement"]("fix the parser --verify npm test", ctx);
    const { getActiveRalphRun } = await runModule();
    const run = getActiveRalphRun(ctx.sessionManager);
    expect(run).toBeDefined();
    const res = await tools["ralphRoundDone"].execute(
      "c1",
      { note: "rewrote the lexer" },
      undefined,
      undefined,
      ctx,
    );

    // Terminal tool result.
    expect(res.terminate).toBe(true);
    expect(res.content[0].text).toContain("PASS — target met");
    expect(res.content[0].text).toContain("npm test");
    // The verify command ran once, through pi.exec with the timeout.
    expect(execState.calls).toHaveLength(1);
    expect(execState.calls[0].args).toEqual(["-c", "npm test"]);
    expect((execState.calls[0].options as { timeout?: number }).timeout).toBe(
      120_000,
    );
    // Verify-only: the evaluator is never spawned; the summarizer is.
    expect(
      runnerState.calls.filter((c) => c.agent === "RALPH-EVALUATOR"),
    ).toHaveLength(0);
    const summarizerCalls = runnerState.calls.filter(
      (c) => c.agent === "RALPH-SUMMARIZER",
    );
    expect(summarizerCalls).toHaveLength(1);
    // The success follow-up carries the (fenced) report.
    const last = userMessages[userMessages.length - 1];
    expect(last).toContain("run COMPLETE");
    expect(last).toContain("Everything works.");
    expect(last).toContain("ralph-final-report");

    // Terminal ledger end(ok) + marker ok + footer cleared.
    const entries = ledgerEntries(pi);
    const lastEntry = entries[entries.length - 1];
    expect(lastEntry.phase).toBe("end");
    expect(lastEntry.status).toBe("ok");
    expect(readRunState(run!.dir, run!.runId)?.status).toBe("ok");
    expect(statusCalls[statusCalls.length - 1]).toEqual({
      key: "ralph",
      text: undefined,
    });
  });

  it("judge loop: evaluator fails rounds 1-2, passes round 3 — 3 evaluator calls, terminal on pass", async () => {
    runnerState.sequence["RALPH-EVALUATOR"] = [
      failVerdict("not done yet"),
      failVerdict("still missing tests"),
      passVerdict("done"),
    ];
    const { handlers, tools, userMessages, pi } = await makePi();
    const { ctx } = makeCtx({ sessionId: "s-4" });

    await handlers["ralph-implement"]("build the feature", ctx);

    const r1 = await tools["ralphRoundDone"].execute(
      "c1",
      { note: "round 1 work" },
      undefined,
      undefined,
      ctx,
    );
    expect(r1.terminate).toBe(true);
    expect(r1.content[0].text).toContain("FAIL");
    expect(r1.content[0].text).toContain("not done yet");
    // The next-round follow-up is queued (the loop restarts on it).
    expect(userMessages[userMessages.length - 1]).toContain(
      "round 2 (unlimited)",
    );

    const r2 = await tools["ralphRoundDone"].execute(
      "c2",
      { note: "round 2 work" },
      undefined,
      undefined,
      ctx,
    );
    expect(r2.content[0].text).toContain("still missing tests");
    expect(userMessages[userMessages.length - 1]).toContain(
      "round 3 (unlimited)",
    );

    const r3 = await tools["ralphRoundDone"].execute(
      "c3",
      { note: "round 3 work" },
      undefined,
      undefined,
      ctx,
    );
    expect(r3.content[0].text).toContain("PASS — target met");

    expect(
      runnerState.calls.filter((c) => c.agent === "RALPH-EVALUATOR"),
    ).toHaveLength(3);
    expect(
      runnerState.calls.filter((c) => c.agent === "RALPH-SUMMARIZER"),
    ).toHaveLength(1);
    expect(userMessages[userMessages.length - 1]).toContain("run COMPLETE");

    // Ledger: start, round-2, round-3, end(ok).
    const phases = ledgerEntries(pi).map((e) => e.phase);
    expect(phases).toEqual(["start", "round-2", "round-3", "end"]);
  });

  it("evaluator infra failure x3 (spawn throws) → terminal failed via judge strikes + warning", async () => {
    runnerState.sequence["RALPH-EVALUATOR"] = [
      new Error("spawn exploded (1)"),
      new Error("spawn exploded (2)"),
      new Error("spawn exploded (3)"),
    ];
    const { handlers, tools, userMessages, pi } = await makePi();
    const { ctx, notifications } = makeCtx({ sessionId: "s-5" });

    await handlers["ralph-research"]("deep topic", ctx);
    await tools["ralphRoundDone"].execute("c1", {}, undefined, undefined, ctx);
    await tools["ralphRoundDone"].execute("c2", {}, undefined, undefined, ctx);
    const r3 = await tools["ralphRoundDone"].execute(
      "c3",
      {},
      undefined,
      undefined,
      ctx,
    );

    // Strikes 1-2 continue (the loop is still alive), the 3rd is terminal.
    expect(
      runnerState.calls.filter((c) => c.agent === "RALPH-EVALUATOR"),
    ).toHaveLength(3);
    expect(r3.content[0].text).toMatch(/INCONCLUSIVE|stopped/i);
    expect(userMessages[userMessages.length - 1]).toContain("run STOPPED");
    expect(userMessages[userMessages.length - 1]).toMatch(
      /evaluator failed 3 times in a row/,
    );
    expect(
      notifications.some(
        (n) => n.level === "warning" && /strike 3 of 3/.test(n.text),
      ),
    ).toBe(true);
    const last = ledgerEntries(pi).at(-1);
    expect(last?.phase).toBe("end");
    expect(last?.status).toBe("failed");
  });
});

// ---------------------------------------------------------------------------
// 4. Error cascade + resets
// ---------------------------------------------------------------------------

describe("error cascade (in-session)", () => {
  it("nudges on errors 1-5, token-limit errors never consume budget, terminal on the 6th", async () => {
    const { handlers, events, userMessages, pi } = await makePi();
    const { ctx, notifications } = makeCtx({ sessionId: "s-6" });
    await handlers["ralph-implement"]("a long task", ctx);

    const turnEnd = events["turn_end"];
    const errorTurn = (msg = "LLM exploded") =>
      turnEnd({ message: { stopReason: "error", errorMessage: msg } }, ctx);
    const limitTurn = () =>
      turnEnd(
        {
          message: {
            stopReason: "error",
            errorMessage: "maximum output token limit reached",
          },
        },
        ctx,
      );

    const nudges = () =>
      userMessages.filter((m) => m.startsWith("harness intervention:"));

    errorTurn();
    errorTurn();
    errorTurn();
    expect(nudges()).toHaveLength(3);
    // Each nudge is a steer (not a queued follow-up).
    for (let i = 0; i < 3; i++) {
      expect(userMessages[i + 1]).toContain(`budget 5 consecutive`);
    }
    // A token-limit error turn is the guard's problem: no nudge, no budget.
    limitTurn();
    expect(nudges()).toHaveLength(3);

    errorTurn();
    errorTurn();
    expect(nudges()).toHaveLength(5);
    // The 6th consecutive error: terminal stop + wrap-up.
    errorTurn();
    const last = ledgerEntries(pi).at(-1);
    expect(last?.phase).toBe("end");
    expect(last?.status).toBe("failed");
    expect(userMessages[userMessages.length - 1]).toContain("run STOPPED");
    expect(userMessages[userMessages.length - 1]).toMatch(
      /6 consecutive LLM error turns/,
    );
    expect(
      notifications.some(
        (n) => n.level === "warning" && /run stopped/.test(n.text),
      ),
    ).toBe(true);
    // No further error turns are handled (the run is detached).
    errorTurn();
    expect(nudges()).toHaveLength(5);
  });

  it("resets the consecutive budget on a clean stop and on session_compact", async () => {
    const { handlers, events, userMessages, pi } = await makePi();
    const { ctx } = makeCtx({ sessionId: "s-7" });
    await handlers["ralph-implement"]("a long task", ctx);
    const turnEnd = events["turn_end"];
    const compact = events["session_compact"];
    const errorTurn = () =>
      turnEnd({ message: { stopReason: "error", errorMessage: "boom" } }, ctx);
    const cleanStop = () => turnEnd({ message: { stopReason: "stop" } }, ctx);
    const nudges = () =>
      userMessages.filter((m) => m.startsWith("harness intervention:"));

    // 3 errors, then a clean stop: the burst is forgotten.
    errorTurn();
    errorTurn();
    errorTurn();
    expect(nudges()).toHaveLength(3);
    cleanStop();
    // 5 more errors AFTER the reset: without the clean-stop reset these
    // would be turns 4-8 of one burst and the 6th consecutive error would
    // have stopped the run. (5 is the budget ceiling itself.)
    errorTurn();
    errorTurn();
    errorTurn();
    errorTurn();
    errorTurn();
    expect(nudges()).toHaveLength(8);
    expect(ledgerEntries(pi).at(-1)?.phase).not.toBe("end");

    // session_compact right at cascade 5: one more error would be the 6th
    // consecutive. The compaction reset means the next error starts a new
    // burst of one instead of stopping the run.
    compact(undefined, ctx);
    errorTurn();
    expect(nudges()).toHaveLength(9);
    expect(ledgerEntries(pi).at(-1)?.phase).not.toBe("end");
  });

  it("aborted stop stops the run (user abort)", async () => {
    const { handlers, events, userMessages, pi } = await makePi();
    const { ctx } = makeCtx({ sessionId: "s-8" });
    await handlers["ralph-implement"]("a long task", ctx);
    events["turn_end"]({ message: { stopReason: "aborted" } }, ctx);
    const last = ledgerEntries(pi).at(-1);
    expect(last?.phase).toBe("end");
    expect(last?.status).toBe("failed");
    expect(userMessages[userMessages.length - 1]).toContain(
      "the user aborted the run",
    );
  });
});

// ---------------------------------------------------------------------------
// 5. Max rounds + /ralph-stop
// ---------------------------------------------------------------------------

describe("terminal stops", () => {
  it("judge fail at round == max → terminal failed, NO summarizer, wrap-up follow-up", async () => {
    runnerState.output["RALPH-EVALUATOR"] = failVerdict("incomplete");
    const { handlers, tools, userMessages, pi } = await makePi();
    const { ctx } = makeCtx({ sessionId: "s-9" });

    await handlers["ralph-implement"]("task --max-rounds 2", ctx);
    const r1 = await tools["ralphRoundDone"].execute(
      "c1",
      { note: "w1" },
      undefined,
      undefined,
      ctx,
    );
    expect(r1.content[0].text).toContain("FAIL");
    const r2 = await tools["ralphRoundDone"].execute(
      "c2",
      { note: "w2" },
      undefined,
      undefined,
      ctx,
    );
    expect(r2.content[0].text).toContain("FAIL");

    // Terminal failed (max rounds) — the summarizer runs ONLY on pass.
    expect(
      runnerState.calls.filter((c) => c.agent === "RALPH-SUMMARIZER"),
    ).toHaveLength(0);
    expect(userMessages[userMessages.length - 1]).toContain("run STOPPED");
    expect(userMessages[userMessages.length - 1]).toContain(
      "max rounds (2) reached",
    );
    const last = ledgerEntries(pi).at(-1);
    expect(last?.phase).toBe("end");
    expect(last?.status).toBe("failed");
    expect(last?.error).toMatch(/max rounds \(2\) reached/);
  });

  it("/ralph-stop while running → terminal failed (user stop) + wrap-up; idle → notify only", async () => {
    const { handlers, userMessages, pi } = await makePi();
    const { ctx, notifications } = makeCtx({ sessionId: "s-10" });

    await handlers["ralph-implement"]("a task", ctx);
    await handlers["ralph-stop"]("", ctx);

    expect(userMessages[userMessages.length - 1]).toContain("run STOPPED");
    expect(userMessages[userMessages.length - 1]).toContain(
      "/ralph-stop (user request)",
    );
    const last = ledgerEntries(pi).at(-1);
    expect(last?.phase).toBe("end");
    expect(last?.status).toBe("failed");

    // No active run: /ralph-stop is a no-op with an info notice.
    const before = userMessages.length;
    await handlers["ralph-stop"]("", ctx);
    expect(userMessages).toHaveLength(before);
    expect(
      notifications.some(
        (n) => n.level === "info" && /no active ralph run/.test(n.text),
      ),
    ).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 6. Contract text (fences, tails, trailers)
// ---------------------------------------------------------------------------

describe("contract text", () => {
  it("evaluator/summarizer/worker tasks are nonce-fenced with the right content", async () => {
    const {
      evaluatorTask,
      summarizerTask,
      freshWorkerTask,
      startContractMessage,
    } = await import("./contracts.js");
    const nonce = "abc123def456";

    const evalTask = evaluatorTask({
      nonce,
      command: "ralph-implement",
      question: "Q1",
      target: "T1",
      verifyOutput: "V1",
      roundReport: "R1",
      verifyLabel: "npm test",
    });
    expect(evalTask).toContain(`<verify-output nonce="${nonce}">`);
    expect(evalTask).toContain(`<round-report nonce="${nonce}">`);
    expect(evalTask).toContain("V1");
    expect(evalTask).toContain("R1");
    expect(evalTask).toContain("Q1");
    expect(evalTask).toContain("npm test");
    expect(evalTask).toContain('"verdict":"pass"');

    const sumTask = summarizerTask({
      nonce,
      command: "ralph-research",
      question: "Q2",
      round: 3,
      maxRounds: 10,
      progressTail: "P2",
      verifyOutput: "V2",
      verifyLabel: "npm test",
    });
    expect(sumTask).toContain(`<progress-file nonce="${nonce}">`);
    expect(sumTask).toContain(`<verify-output nonce="${nonce}">`);
    expect(sumTask).toContain("P2");
    expect(sumTask).toContain("Q2");

    const workerTask = freshWorkerTask({
      nonce,
      command: "ralph-implement",
      question: "Q3",
      round: 2,
      maxRounds: 10,
      progressTail: "P3",
      previousVerdicts: "round 1: FAIL",
    });
    expect(workerTask).toContain(`<progress-file nonce="${nonce}">`);
    expect(workerTask).toContain("RALPH_ROUND_REPORT:");
    expect(workerTask).toContain("round 1: FAIL");

    const start = startContractMessage("ralph-implement", "Q4", {
      maxRounds: 5,
      progressPath: "/tmp/x.md",
    });
    expect(start).toContain("Q4");
    expect(start).toContain("up to 5");
    expect(start.toLowerCase()).toContain("start round 1 now");
  });

  it("the evaluator task seen on the wire carries the run's fence nonce", async () => {
    runnerState.sequence["RALPH-EVALUATOR"] = [passVerdict("ok")];
    const { handlers, tools, pi } = await makePi();
    const { ctx } = makeCtx({ sessionId: "s-11" });
    await handlers["ralph-implement"]("wire task", ctx);
    const { getActiveRalphRun } = await runModule();
    const run = getActiveRalphRun(ctx.sessionManager);
    expect(run).toBeDefined();
    await tools["ralphRoundDone"].execute(
      "c1",
      { note: "w" },
      undefined,
      undefined,
      ctx,
    );
    const evalCall = runnerState.calls.find(
      (c) => c.agent === "RALPH-EVALUATOR",
    );
    expect(evalCall?.task).toContain(`nonce="${run!.nonce}"`);
    void pi;
  });
});

// ---------------------------------------------------------------------------
// 7. Ledger crash recovery
// ---------------------------------------------------------------------------

describe("ledger crash recovery", () => {
  it("mid-run crash (start + round-2, no end) reports interrupted after round-2; completed run is clean", async () => {
    runnerState.output["RALPH-EVALUATOR"] = failVerdict("incomplete");
    const { handlers, tools, pi } = await makePi();
    const { ctx } = makeCtx({ sessionId: "s-12" });

    await handlers["ralph-implement"]("crash me --max-rounds 5", ctx);
    // Round 1 fails → the round-2 start entry is recorded. Then the
    // process "crashes": no end entry ever lands.
    await tools["ralphRoundDone"].execute(
      "c1",
      { note: "w1" },
      undefined,
      undefined,
      ctx,
    );

    const branch = asBranch(ledgerEntries(pi));
    expect(ledgerEntries(pi).map((e) => e.phase)).toEqual(["start", "round-2"]);
    const interrupted = interruptedRunsInBranch(branch);
    expect(interrupted).toHaveLength(1);
    expect(interrupted[0].command).toBe("ralph-implement");
    expect(interrupted[0].lastPhase).toBe("round-2");

    // A completed run (end entry) is NOT interrupted.
    const runId = ledgerEntries(pi)[0].runId;
    const completedBranch = asBranch([
      ...ledgerEntries(pi),
      {
        runId,
        command: "ralph-implement",
        phase: "end",
        status: "ok",
        cwd: process.cwd(),
        startedAt: "",
        updatedAt: "",
        specPath: "",
        label: "",
        commandArgs: "crash me --max-rounds 5",
        finishedAt: "",
      },
    ]);
    expect(interruptedRunsInBranch(completedBranch)).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// 8. Fresh mode (--fresh)
// ---------------------------------------------------------------------------

describe("fresh mode", () => {
  it("worker rounds 1-2 fail the judge, round 3 passes → 3 worker spawns, 1 summarizer, 3 progress sections", async () => {
    runnerState.output["EXECUTION"] =
      "Worked on the parser.\nRALPH_ROUND_REPORT: rewrote the lexer and fixed the parser";
    runnerState.sequence["RALPH-EVALUATOR"] = [
      failVerdict("lexer incomplete"),
      failVerdict("no tests yet"),
      passVerdict("done"),
    ];
    runnerState.output["RALPH-SUMMARIZER"] = "## Report\nclean.";
    const { handlers, userMessages, pi } = await makePi();
    const { ctx, notifications } = makeCtx({ sessionId: "s-13" });

    await handlers["ralph-implement"]("fresh task --fresh", ctx);
    const { getActiveRalphRun } = await runModule();
    const run = getActiveRalphRun(ctx.sessionManager);
    expect(run).toBeDefined();
    expect(run!.fresh).toBe(true);
    const progressPath = run!.progressPath;
    // No user message starts the loop (the main agent stays idle) — the
    // start is a footer/notification.
    expect(userMessages).toHaveLength(0);
    expect(
      notifications.some(
        (n) => n.text.includes("[fresh]") && n.text.includes("started"),
      ),
    ).toBe(true);

    await waitForRunEnd(ctx);

    const workerCalls = runnerState.calls.filter(
      (c) => c.agent === "EXECUTION",
    );
    expect(workerCalls).toHaveLength(3);
    // The fixed spawn contract (same shape the pipelines assert).
    for (const call of workerCalls) {
      expect(call.runOpts.delegationMode).toBe("spawn");
      expect(call.runOpts.parentDepth).toBe(0);
      expect(call.runOpts.preventCycles).toBe(true);
    }
    expect(
      runnerState.calls.filter((c) => c.agent === "RALPH-SUMMARIZER"),
    ).toHaveLength(1);
    // Exactly ONE user message for the whole run: the final success report.
    expect(userMessages).toHaveLength(1);
    expect(userMessages[userMessages.length - 1]).toContain("run COMPLETE");
    expect(userMessages[userMessages.length - 1]).toContain("clean.");

    // The progress file holds the header + 3 harness-appended report sections.
    const content = fs.readFileSync(progressPath, "utf-8");
    expect(content.match(/## Round \d+ report/g)).toHaveLength(3);
    expect(content).toContain("rewrote the lexer and fixed the parser");
    // Each worker task carried the previous verdicts (rolling memory).
    expect(workerCalls[1].task).toContain("round 1: FAIL");

    const last = ledgerEntries(pi).at(-1);
    expect(last?.phase).toBe("end");
    expect(last?.status).toBe("ok");
  });

  it("spawn failure re-spawns the SAME round; a clean spawn resets the counter; 6 consecutive failures are terminal", async () => {
    runnerState.output["RALPH-EVALUATOR"] = failVerdict("incomplete");
    runnerState.output["RALPH-SUMMARIZER"] = "report";
    runnerState.sequence["EXECUTION"] = [
      { __fail: true }, // cascade 1 (round 1)
      { __fail: true }, // cascade 2 (round 1)
      "Worked.\nRALPH_ROUND_REPORT: first clean round", // cascade resets
      { __fail: true }, // round 2, cascade 1
      { __fail: true }, // cascade 2
      { __fail: true }, // cascade 3
      { __fail: true }, // cascade 4
      { __fail: true }, // cascade 5
      { __fail: true }, // cascade 6 → terminal
    ];
    const { handlers, userMessages, pi } = await makePi();
    const { ctx, notifications } = makeCtx({ sessionId: "s-14" });

    await handlers["ralph-implement"]("flaky task --fresh", ctx);
    await waitForRunEnd(ctx);

    const workerCalls = runnerState.calls.filter(
      (c) => c.agent === "EXECUTION",
    );
    expect(workerCalls).toHaveLength(9);
    // The clean round was judged (the evaluator ran exactly once — the
    // failed spawns never reach the verdict).
    expect(
      runnerState.calls.filter((c) => c.agent === "RALPH-EVALUATOR"),
    ).toHaveLength(1);
    // Terminal: the 6th CONSECUTIVE failure (the counter restarted after
    // the clean round), not the 7th total failure.
    expect(userMessages[userMessages.length - 1]).toContain("run STOPPED");
    expect(userMessages[userMessages.length - 1]).toMatch(/6 consecutive/);
    expect(
      notifications.some((n) => n.level === "warning" && /failed/.test(n.text)),
    ).toBe(true);
    const last = ledgerEntries(pi).at(-1);
    expect(last?.phase).toBe("end");
    expect(last?.status).toBe("failed");
    // The round counter only advanced once (the clean round's fail verdict):
    // no round-N ledger entries beyond round-2 were ever recorded.
    const phases = ledgerEntries(pi).map((e) => e.phase);
    expect(phases).toContain("round-2");
    expect(phases).not.toContain("round-3");
  });

  it("/ralph-stop during an in-flight worker → abort kills the child, run terminal failed", async () => {
    runnerState.hangFor.add("EXECUTION");
    const { handlers, userMessages, pi } = await makePi();
    const { ctx } = makeCtx({ sessionId: "s-15" });

    await handlers["ralph-implement"]("slow task --fresh", ctx);
    const { getActiveRalphRun } = await runModule();
    const run = getActiveRalphRun(ctx.sessionManager);
    expect(run).toBeDefined();
    expect(run!.controller.signal.aborted).toBe(false);

    await handlers["ralph-stop"]("", ctx);
    // The stop aborts the run's controller, which aborts the child signal
    // the hung mock is waiting on — the child "dies" and the loop exits.
    await vi.waitFor(() => expect(run!.controller.signal.aborted).toBe(true), {
      timeout: 5000,
    });
    await waitForRunEnd(ctx);

    expect(
      runnerState.calls.filter((c) => c.agent === "EXECUTION"),
    ).toHaveLength(1);
    expect(userMessages[userMessages.length - 1]).toContain("run STOPPED");
    expect(userMessages[userMessages.length - 1]).toContain(
      "/ralph-stop (user request)",
    );
    const last = ledgerEntries(pi).at(-1);
    expect(last?.phase).toBe("end");
    expect(last?.status).toBe("failed");
  });
});
