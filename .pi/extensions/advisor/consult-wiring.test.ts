/**
 * Advisor consult WIRING tests — the child-runner handoff.
 *
 * advisor.test.ts always injects an explicit `runner`, so nothing there ever
 * executes runAdvisorChild or the module-level override seam
 * (__setAdvisorChildRunnerForTests / __hasAdvisorChildRunnerOverride). This
 * file closes that gap: the subagent api barrel is PARTIALLY mocked (only
 * runAgent), so the real default path runs end to end —
 * consultAdvisor → runAdvisorChild → runAgent — and the request handed to the
 * runner is asserted field by field (advisor model, derived tool allowlist,
 * depth guard, forwarded signal, single result).
 *
 * Still fully hermetic: the child spawn IS the mock, so no process, no
 * provider, no network, no settings file. getFinalOutput stays the REAL
 * implementation (spread from importOriginal), so the answer-extraction side
 * of the seam is exercised too.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import type { SingleResult } from "../_shared/delegation/api.js";

vi.mock("../_shared/delegation/api.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../_shared/delegation/api.js")>();
  return {
    ...actual,
    runAgent: vi.fn(async () => ({
      agent: "advisor",
      agentSource: "user",
      task: "task",
      exitCode: 0,
      messages: [
        {
          role: "assistant",
          content: [{ type: "text", text: "Extract the parser first." }],
        } as unknown as SingleResult["messages"][number],
      ],
      stderr: "",
      usage: {} as SingleResult["usage"],
      model: "anthropic/claude-opus-4",
    })),
  };
});

import {
  READ_ONLY_TOOLS,
  runAgent,
  type RunAgentOptions,
} from "../_shared/delegation/api.js";
import {
  ADVISOR_AGENT_NAME,
  ADVISOR_TOOLS,
  buildAdvisorAgent,
  consultAdvisor,
  runAdvisorChild,
  __hasAdvisorChildRunnerOverride,
  __setAdvisorChildRunnerForTests,
  type AdvisorChildRunner,
} from "./consult.ts";

const spawnRunAgent = vi.mocked(runAgent);

const MODEL = "anthropic/claude-opus-4";

/** A SingleResult from a fake advisor child with the given final answer. */
function fakeChild(answer: string): SingleResult {
  return {
    agent: ADVISOR_AGENT_NAME,
    agentSource: "user",
    task: "task",
    exitCode: 0,
    messages: [
      {
        role: "assistant",
        content: [{ type: "text", text: answer }],
      } as unknown as SingleResult["messages"][number],
    ],
    stderr: "",
    usage: {} as SingleResult["usage"],
  };
}

function lastRequest(): RunAgentOptions {
  expect(spawnRunAgent).toHaveBeenCalledTimes(1);
  return spawnRunAgent.mock.calls[0][0];
}

afterEach(() => {
  // The override is module-global state: never leak it into another test.
  __setAdvisorChildRunnerForTests(null);
  spawnRunAgent.mockClear();
});

describe("runAdvisorChild (the real default runner)", () => {
  it("hands the runner the advisor agent, depth guard and signal", async () => {
    const controller = new AbortController();
    const agent = buildAdvisorAgent(MODEL);

    const result = await runAdvisorChild({
      agent,
      task: "Question:\nWhich layer owns retry?",
      cwd: "/fake-cwd",
      signal: controller.signal,
    });

    expect(result.exitCode).toBe(0);
    const opts = lastRequest();
    // The CONFIGURED advisor model reaches the child (never the parent's).
    expect(opts.agentName).toBe(ADVISOR_AGENT_NAME);
    expect(opts.agents).toEqual([agent]);
    expect(opts.agents[0].model).toBe(MODEL);
    // Read-only allowlist, derived from the subagent extension's shared set.
    expect([...(opts.agents[0].tools ?? [])]).toEqual([...ADVISOR_TOOLS]);
    expect([...ADVISOR_TOOLS].sort()).toEqual([...READ_ONLY_TOOLS].sort());
    expect(opts.agents[0].systemPrompt).toContain("ADVISOR");
    // One-shot: spawn (no parent snapshot), depth 0 with maxDepth 1 and cycle
    // prevention, so the advisor itself can never delegate further.
    expect(opts.delegationMode).toBe("spawn");
    expect(opts.parentDepth).toBe(0);
    expect(opts.parentAgentStack).toEqual([]);
    expect(opts.maxDepth).toBe(1);
    expect(opts.preventCycles).toBe(true);
    // Caller cancellation is forwarded into the child spawn.
    expect(opts.signal).toBe(controller.signal);
    expect(opts.cwd).toBe("/fake-cwd");
    expect(opts.task).toContain("Which layer owns retry?");
    // The details wrapper is the single-result shape the tool renders.
    expect(opts.makeDetails([result])).toMatchObject({
      mode: "single",
      delegationMode: "spawn",
      projectAgentsDir: null,
      results: [result],
    });
  });

  it("consultAdvisor with NO injected runner goes through the real path", async () => {
    const outcome = await consultAdvisor({
      model: MODEL,
      question: "Which layer owns retry?",
      context: "The tool wrapper retries too.",
      cwd: "/fake-cwd",
    });

    expect(outcome.ok).toBe(true);
    expect(outcome.ok === true && outcome.answer).toBe(
      "Extract the parser first.",
    );
    // The single child result comes back for the usage/model reporting.
    expect(outcome.ok === true && outcome.result?.exitCode).toBe(0);
    const opts = lastRequest();
    expect(opts.task).toContain("Question:");
    expect(opts.task).toContain("Context provided by the working model:");
  });
});

describe("advisor child-runner override seam", () => {
  it("is inert by default, takes effect when set, restores on null", async () => {
    expect(__hasAdvisorChildRunnerOverride()).toBe(false);

    let overrideCalls = 0;
    const override: AdvisorChildRunner = async () => {
      overrideCalls++;
      return fakeChild("From the override.");
    };

    __setAdvisorChildRunnerForTests(override);
    expect(__hasAdvisorChildRunnerOverride()).toBe(true);
    const viaOverride = await consultAdvisor({
      model: MODEL,
      question: "q",
      cwd: "/fake-cwd",
    });
    expect(viaOverride).toMatchObject({
      ok: true,
      answer: "From the override.",
    });
    // The override SHORT-CIRCUITS the real spawn.
    expect(overrideCalls).toBe(1);
    expect(spawnRunAgent).not.toHaveBeenCalled();

    // An explicit params.runner still beats the module override.
    let explicitCalls = 0;
    const explicit: AdvisorChildRunner = async () => {
      explicitCalls++;
      return fakeChild("From the explicit runner.");
    };
    const viaExplicit = await consultAdvisor({
      model: MODEL,
      question: "q",
      cwd: "/fake-cwd",
      runner: explicit,
    });
    expect(viaExplicit).toMatchObject({
      ok: true,
      answer: "From the explicit runner.",
    });
    expect(explicitCalls).toBe(1);
    expect(overrideCalls).toBe(1);

    // Restoring puts the real (mocked) spawn path back in charge.
    __setAdvisorChildRunnerForTests(null);
    expect(__hasAdvisorChildRunnerOverride()).toBe(false);
    await consultAdvisor({ model: MODEL, question: "q", cwd: "/fake-cwd" });
    expect(spawnRunAgent).toHaveBeenCalledTimes(1);
  });
});
