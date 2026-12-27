/**
 * One-shot advisor consultation.
 *
 * Runs a question (plus optional context) against the configured advisor
 * model as an ISOLATED one-shot child pi process and returns its answer as
 * plain text. The child is spawned through the subagent extension's curated
 * public API (../_shared/delegation/api.js → runner runAgent) — the same machinery
 * that powers /subagent and the programmatic pipelines: one-shot `-p`
 * `--mode json` spawn, `--model <advisor>` override, `--tools` allowlist
 * restriction, machine-wide concurrency slot, transient-error retry, temp
 * file handling, and SingleResult normalization. No provider API calls are
 * hand-rolled here.
 *
 * TEST SEAM: the whole consult path funnels through ONE function value —
 * `AdvisorChildRunner`. Resolution order is
 * `params.runner` (explicit injection) → module-level test override
 * (`__setAdvisorChildRunnerForTests`, the pattern _shared/subprocess.ts uses
 * with __resetForTests) → `runAdvisorChild` (the real runAgent-backed
 * default). Tests inject a fake runner and therefore NEVER touch network,
 * providers, or real child processes; everything around the seam
 * (buildAdvisorAgent, formatAdvisorTask, classifyAdvisorResult) is pure.
 */

import {
  getFinalOutput,
  READ_ONLY_TOOLS,
  runAgent,
  type AgentConfig,
  type SingleResult,
} from "../_shared/delegation/api.js";

/** The advisor child's name in delegation plumbing (env stack, logs). */
export const ADVISOR_AGENT_NAME = "advisor";

/**
 * Read-only toolset for the advisor child — DERIVED from the subagent
 * extension's exported READ_ONLY_TOOLS (subagent/agents.ts, surfaced through
 * the curated barrel ../_shared/delegation/api.js), i.e. the SAME allowlist the
 * read-only built-in agents run with: no bash, no write/edit/delete, no
 * subagent delegation. websearch/webfetch stay in: an advisor asked about
 * external library behavior must be able to check the docs.
 *
 * This used to be a hand-copied literal on the theory that the subagent side
 * did not export the list — which is exactly how a mirror drifts. It is now
 * one import; `advisor.test.ts` pins the equality so a change to the shared
 * set is a deliberate, visible event for this extension too.
 */
export const ADVISOR_TOOLS: readonly string[] = [...READ_ONLY_TOOLS];

/**
 * System prompt for the advisor child (carried on --append-system-prompt by
 * the runner, spawn mode). Short on purpose: the value of an advisor is the
 * strong model's own judgment — this only pins the role (advise, don't
 * implement), the consumer (a weaker working model that needs concrete
 * directives it can execute), and the read-only constraint.
 */
export const ADVISOR_SYSTEM_PROMPT = `You are an ADVISOR consulted by a smaller working model that is executing a task.

- Answer the question asked, directly and concretely: lead with the recommendation, then the reasoning and the concrete steps/snippets the worker should apply.
- The worker cannot ask follow-up questions. If the question is ambiguous, state the most reasonable interpretation in one line and answer that.
- You are read-only: never attempt file edits or shell commands. Inspect files (read/grep/glob/lsp) or web docs (websearch/webfetch) only when the question requires codebase or external facts, then answer in your final message.
- Keep the answer focused on the question — no restatement of the whole task.`;

/** Build the advisor AgentConfig: the configured model + the read-only
 *  allowlist. Synthetic (not a discovered agents/*.md file), like the
 *  subagent extension's programmatic built-ins. */
export function buildAdvisorAgent(model: string): AgentConfig {
  return {
    name: ADVISOR_AGENT_NAME,
    description:
      "One-shot advisory consultation with the configured advisor model",
    model,
    tools: [...ADVISOR_TOOLS],
    systemPrompt: ADVISOR_SYSTEM_PROMPT,
    source: "user",
    filePath: "little-coder:advisor",
  };
}

/** Compose the child's task message: the question, plus its context block
 *  only when provided. Pure — unit-testable. */
export function formatAdvisorTask(question: string, context?: string): string {
  const q = (question ?? "").trim();
  const c = (context ?? "").trim();
  if (!c) return `Question:\n${q}`;
  return `Question:\n${q}\n\nContext provided by the working model:\n${c}`;
}

/** What the child runner receives: the built agent + task + working dir. */
export interface AdvisorConsultRequest {
  agent: AgentConfig;
  task: string;
  cwd: string;
  signal?: AbortSignal;
}

/** The seam: run the advisor child and return its SingleResult (same shape
 *  the subagent tool/pipelines get from runAgent). */
export type AdvisorChildRunner = (
  req: AdvisorConsultRequest,
) => Promise<SingleResult>;

/**
 * The REAL runner: one throwaway pi child via the subagent runner.
 * `maxDepth: 1` + the read-only tool allowlist mean the advisor itself can
 * not delegate further; parent depth 0 / empty stack is safe because of that
 * allowlist (the cycle guard would only matter for a child that could spawn
 * children). The runner supplies everything else (slot, retries, @file
 * routing for oversized contexts, --no-session).
 */
export const runAdvisorChild: AdvisorChildRunner = (req) =>
  runAgent({
    cwd: req.cwd,
    agents: [req.agent],
    agentName: req.agent.name,
    task: req.task,
    delegationMode: "spawn",
    parentDepth: 0,
    parentAgentStack: [],
    maxDepth: 1,
    preventCycles: true,
    signal: req.signal,
    makeDetails: (results) => ({
      mode: "single",
      delegationMode: "spawn",
      projectAgentsDir: null,
      results,
    }),
  });

// Module-level test seam (resolution: params.runner > override > default).
let childRunnerOverride: AdvisorChildRunner | null = null;

/** Test seam: replace (or with null, restore) the advisor child runner for
 *  EVERY consultAdvisor call. Production code must never call this. */
export function __setAdvisorChildRunnerForTests(
  fn: AdvisorChildRunner | null,
): void {
  childRunnerOverride = fn;
}

/** Read the module-level override (exported for tests asserting wiring). */
export function __hasAdvisorChildRunnerOverride(): boolean {
  return childRunnerOverride !== null;
}

export interface AdvisorConsultParams {
  /** Configured advisor model, pi `provider/model` spelling. */
  model: string;
  question: string;
  context?: string;
  cwd: string;
  signal?: AbortSignal;
  /** Explicit runner injection (tests); falls back to the module override. */
  runner?: AdvisorChildRunner;
}

export type AdvisorConsultOutcome =
  | {
      ok: true;
      model: string;
      answer: string;
      /** Raw child result (usage / model reporting); absent for fake runs. */
      result?: SingleResult;
    }
  | { ok: false; model: string; error: string; result?: SingleResult };

/**
 * Map a child SingleResult onto a consult outcome. Failure = nonzero/never
 * exit, stopReason error/aborted, or an empty final answer; the error text
 * is the child's errorMessage/stderr (falling back to a diagnostic that
 * names the two real causes: unknown model, unreachable provider).
 */
export function classifyAdvisorResult(
  result: SingleResult,
  model: string,
): AdvisorConsultOutcome {
  const answer = getFinalOutput(result.messages).trim();
  const failed =
    result.exitCode !== 0 ||
    result.stopReason === "error" ||
    result.stopReason === "aborted" ||
    answer.length === 0;
  if (failed) {
    const detail = [
      typeof result.errorMessage === "string" ? result.errorMessage.trim() : "",
      typeof result.stderr === "string" ? result.stderr.trim() : "",
    ]
      .filter(Boolean)
      .join("\n");
    return {
      ok: false,
      model,
      error:
        detail ||
        answer ||
        `advisor child run produced no answer (exit code ${result.exitCode}${
          result.stopReason ? `, ${result.stopReason}` : ""
        }) — the model may be unknown to the child, or its provider is unreachable`,
      result,
    };
  }
  return { ok: true, model, answer, result };
}

/**
 * Run one consultation. NEVER rejects: a throwing runner (or any internal
 * failure) is converted to { ok: false, error } — the ask_advisor tool and
 * /advisor just relay the text.
 */
export async function consultAdvisor(
  params: AdvisorConsultParams,
): Promise<AdvisorConsultOutcome> {
  const runner = params.runner ?? childRunnerOverride ?? runAdvisorChild;
  const agent = buildAdvisorAgent(params.model);
  const task = formatAdvisorTask(params.question, params.context);
  try {
    const result = await runner({
      agent,
      task,
      cwd: params.cwd,
      signal: params.signal,
    });
    return classifyAdvisorResult(result, params.model);
  } catch (err) {
    return {
      ok: false,
      model: params.model,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
