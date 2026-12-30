/**
 * Ralph loop — extension entry.
 *
 * Registers the three commands (/ralph-research, /ralph-implement,
 * /ralph-stop), the terminal `ralphRoundDone` tool, and the turn_end /
 * session_compact cascade handlers. All run state lives in ./run.ts; the
 * message and task contracts in ./contracts.ts.
 *
 * In the main session the ralphRoundDone tool is registered and gated in
 * BOTH places:
 *  - the tool_call handler BLOCKS the call when no run is active in THIS
 *    session (the tool is visible to every main-session context in the
 *    process, but the run registry is per-session);
 *  - the tool's execute re-checks the active run for the calling session.
 * Child subagent processes inherit the parent's --extension arguments (the
 * runner spawns pi directly rather than through the launcher), so this entry
 * returns before registering ANYTHING when LITTLE_CODER_SUBAGENT /
 * PI_SUBAGENT_DEPTH is set. In particular ralphRoundDone is never injected
 * into deep-plan or other child agents; a loop inside a loop is the footgun.
 *
 * /ralph-stop is registered even while no run is active (commands cannot be
 * unregistered) and no-ops with an info notice when nothing is running.
 */

import { Type } from "@sinclair/typebox";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  TurnEndEvent,
} from "@earendil-works/pi-coding-agent";
import {
  clampMaxRounds,
  getActiveRalphRun,
  handleRalphSessionCompact,
  handleRalphTurnEnd,
  handleRoundDone,
  ralphSessionName,
  ralphStartMessage,
  runFreshLoop,
  startRalphRun,
  stopRalphRun,
  type RalphRun,
} from "./run.js";
import { formatRalphMaxRounds, type RalphCommand } from "./contracts.js";
import { isSubagentProcess } from "../_shared/subagent-process.ts";

// ---------------------------------------------------------------------------
// Argument parsing
// ---------------------------------------------------------------------------

export interface ParsedRalphArgs {
  question: string;
  maxRounds?: number;
  /** Model for every Ralph child (worker, evaluator, summarizer). */
  model?: string;
  /** Evaluator-only override; wins over --model and subagent settings. */
  evaluatorModel?: string;
  fresh: boolean;
  verify?: string;
  target?: string;
}

/**
 * Parse `/ralph-*` arguments:
 *   <question> [--max-rounds N] [--model ID] [--evaluator-model ID]
 *   [--fresh] [--verify CMD] [--target TEXT]
 * The question is the leading token run (everything before the first
 * `--` flag). --verify / --target take everything up to the next `--`
 * flag (joined with single spaces), so multi-word values work:
 *   /ralph-implement fix the parser --verify npm test --max-rounds 5
 */
export function parseRalphArgs(
  args: string,
): ParsedRalphArgs | { error: string } {
  const tokens = args.trim().split(/\s+/).filter(Boolean);
  const out: ParsedRalphArgs = { question: "", fresh: false };
  const questionTokens: string[] = [];
  let sawFlag = false;
  let i = 0;
  const takeValue = (flag: string): string | undefined => {
    const parts: string[] = [];
    i += 1;
    while (i < tokens.length && !tokens[i].startsWith("--")) {
      parts.push(tokens[i]);
      i += 1;
    }
    if (parts.length === 0) {
      throw new Error(`${flag} requires a value`);
    }
    // The outer for-loop increments i. Leave it on the next flag (or the
    // final value token) so a flag immediately after --verify/--target/--model
    // is parsed rather than skipped.
    i -= 1;
    return parts.join(" ");
  };
  try {
    for (; i < tokens.length; i += 1) {
      const t = tokens[i];
      if (!t.startsWith("--")) {
        // Question tokens: only allowed BEFORE the first flag (a --verify
        // value run is consumed inside takeValue, never here).
        if (sawFlag) {
          throw new Error(
            `unexpected token "${t}" — the question must come before the flags`,
          );
        }
        questionTokens.push(t);
        continue;
      }
      sawFlag = true;
      if (t === "--fresh") {
        out.fresh = true;
      } else if (t === "--max-rounds") {
        const n = Number(tokens[i + 1]);
        if (!Number.isInteger(n) || n < 1) {
          throw new Error("--max-rounds requires a positive integer");
        }
        out.maxRounds = n;
        i += 1;
      } else if (t === "--model" || t === "--evaluator-model") {
        const value = takeValue(t);
        if (value === undefined || /\s/.test(value)) {
          throw new Error(`${t} requires one provider/model id`);
        }
        if (t === "--model") out.model = value;
        else out.evaluatorModel = value;
      } else if (t === "--verify") {
        out.verify = takeValue("--verify");
      } else if (t === "--target") {
        out.target = takeValue("--target");
      } else if (
        t.startsWith("--model=") ||
        t.startsWith("--evaluator-model=")
      ) {
        const equal = t.indexOf("=");
        const flag = t.slice(0, equal);
        const value = t.slice(equal + 1);
        if (!value || /\s/.test(value)) {
          throw new Error(`${flag} requires one provider/model id`);
        }
        if (flag === "--model") out.model = value;
        else out.evaluatorModel = value;
      } else if (t.startsWith("--max-rounds=")) {
        const n = Number(t.slice("--max-rounds=".length));
        if (!Number.isInteger(n) || n < 1) {
          throw new Error("--max-rounds requires a positive integer");
        }
        out.maxRounds = n;
      } else {
        throw new Error(
          `unknown flag "${t}" (expected --max-rounds N, --model ID, --evaluator-model ID, --fresh, --verify CMD, --target TEXT)`,
        );
      }
    }
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
  if (questionTokens.length === 0) {
    return { error: "missing question" };
  }
  out.question = questionTokens.join(" ");
  return out;
}

// ---------------------------------------------------------------------------
// Command wiring
// ---------------------------------------------------------------------------

function armRalphRun(
  pi: ExtensionAPI,
  ctx: ExtensionCommandContext,
  command: RalphCommand,
  args: string,
): void {
  if (isSubagentProcess()) {
    ctx.ui?.notify?.(
      `/${command} is main-session only — a ralph loop inside a child subagent would never arm (the ralphRoundDone tool is stripped from children).`,
      "warning",
    );
    return;
  }
  const parsed = parseRalphArgs(args);
  if ("error" in parsed) {
    ctx.ui?.notify?.(
      `ralph-loop: ${parsed.error}. Usage: /${command} <question> [--max-rounds N] [--model ID] [--evaluator-model ID] [--fresh] [--verify CMD] [--target TEXT]`,
      "error",
    );
    return;
  }
  if (getActiveRalphRun(ctx.sessionManager)) {
    ctx.ui?.notify?.(
      "ralph-loop: a ralph run is already active in this session — /ralph-stop it first.",
      "warning",
    );
    return;
  }
  const run = startRalphRun(pi, ctx, command, parsed.question, {
    maxRounds: clampMaxRounds(parsed.maxRounds, ctx),
    model: parsed.model,
    evaluatorModel: parsed.evaluatorModel,
    verify: parsed.verify,
    target: parsed.target,
    fresh: parsed.fresh,
  });
  // Name the session (identifiable in /resume) ONLY when still unnamed —
  // never clobber an existing name (the pipeline convention).
  const sessionManager = ctx.sessionManager as
    | {
        getSessionName?: () => string | undefined;
      }
    | undefined;
  const currentName = sessionManager?.getSessionName?.();
  if (!currentName) {
    try {
      pi.setSessionName(ralphSessionName(run));
    } catch {
      /* best-effort */
    }
  }
  if (run.fresh) {
    // The harness loops; the main agent stays idle. Every await inside is
    // a /ralph-stop checkpoint.
    void runFreshLoop(pi, ctx, run);
    ctx.ui?.notify?.(
      `ralph-loop [fresh]: /${command} started (${formatRalphMaxRounds(run.maxRounds)} rounds) — the harness drives isolated workers; /ralph-stop to stop.`,
      "info",
    );
  } else {
    // The start contract is a plain user message: the command handler runs
    // while the agent is idle, so it triggers round 1's turn immediately.
    try {
      pi.sendUserMessage(ralphStartMessage(command, parsed.question, run));
    } catch {
      ctx.ui?.notify?.(
        "ralph-loop: could not deliver the start message (stale session?) — the run is armed but idle; send any message to start round 1.",
        "warning",
      );
    }
  }
}

export default function ralphLoopExtension(pi: ExtensionAPI): void {
  // Subagent children inherit the parent's --extension args and bypass the
  // launcher. Register nothing there: ralphRoundDone (and the interactive
  // commands) must not leak into deep-plan or any other child agent.
  if (isSubagentProcess()) return;

  pi.registerCommand("ralph-research", {
    description:
      "Start a ralph research loop: the model researches in rounds, the harness judges each round (verify command and/or an independent evaluator) until the target is met or the harness stops the run. Flags: --max-rounds N (optional cap, hard cap 50), --model ID (all Ralph children), --evaluator-model ID (evaluator only), --fresh (isolated workers), --verify CMD (exit-0 gate), --target TEXT (judge against this). /ralph-stop stops it.",
    handler: async (args, ctx) => {
      armRalphRun(pi, ctx, "ralph-research", args);
    },
  });

  pi.registerCommand("ralph-implement", {
    description:
      "Start a ralph implementation loop: the model implements in rounds, the harness judges each round (verify command and/or an independent evaluator) until the target is met or the harness stops the run. Flags: --max-rounds N (optional cap, hard cap 50), --model ID (all Ralph children), --evaluator-model ID (evaluator only), --fresh (isolated workers), --verify CMD (exit-0 gate), --target TEXT (judge against this). /ralph-stop stops it.",
    handler: async (args, ctx) => {
      armRalphRun(pi, ctx, "ralph-implement", args);
    },
  });

  pi.registerCommand("ralph-stop", {
    description:
      "Stop the active ralph loop in this session (also aborts an in-flight --fresh worker).",
    handler: async (_args, ctx) => {
      const run = getActiveRalphRun(ctx.sessionManager);
      if (!run) {
        ctx.ui?.notify?.(
          "ralph-loop: no active ralph run in this session.",
          "info",
        );
        return;
      }
      stopRalphRun(pi, ctx, run, "/ralph-stop (user request)");
    },
  });

  pi.registerTool({
    name: "ralphRoundDone",
    label: "Ralph round done",
    description: [
      "End the current round of an active ralph loop. Call it as the ONLY tool call in your message when this round's work is complete.",
      "",
      "The harness then judges the round (verify command and/or an independent evaluator) and tells you in the tool result whether the loop passes, continues (a next-round message follows), or stops. Do NOT judge your own work and do NOT declare the run complete — the harness decides.",
      "",
      "Pass `note` when you want to give the judge a focused summary of this round (1-3 sentences: what you did, what you found or changed, what the next round should tackle).",
    ].join("\n"),
    promptSnippet:
      "ralphRoundDone(note?) — end the current ralph loop round (solo tool call only; the harness judges the round).",
    parameters: Type.Object({
      note: Type.Optional(
        Type.String({
          description:
            "Optional 1-3 sentence round report for the judge (what you did / found / changed, and what the next round should tackle).",
        }),
      ),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const run = getActiveRalphRun(ctx.sessionManager);
      if (!run || run.fresh) {
        return {
          content: [
            {
              type: "text",
              text: "ralphRoundDone: no active in-session ralph run (this tool only ends a round of /ralph-research or /ralph-implement running in THIS session — and it is not available in --fresh mode, where the harness drives the rounds).",
            },
          ],
          details: { ok: false },
        };
      }
      // A user abort while the judge is mid-flight (verify / evaluator)
      // must kill the child and stop the run NOW — chain the tool call's
      // signal into the run's controller (stopRalphRun is idempotent; the
      // turn_end "aborted" path may fire the same stop later).
      const onSignalAbort = () => {
        stopRalphRun(pi, ctx, run, "the user aborted the run");
      };
      if (signal) {
        if (signal.aborted) {
          onSignalAbort();
        } else {
          signal.addEventListener("abort", onSignalAbort, { once: true });
        }
      }
      try {
        const { resultText } = await handleRoundDone(pi, ctx, run, params.note);
        return {
          content: [{ type: "text", text: resultText }],
          details: { ok: true },
          // The terminal tool result ENDS THE RUN: never let the model keep
          // acting in the same turn — the next step arrives as a queued
          // follow-up (next round / success report / stop wrap-up).
          terminate: true,
        };
      } finally {
        signal?.removeEventListener("abort", onSignalAbort);
      }
    },
  });

  // The tool is visible to every session in the process; the run registry
  // is per-session. Block strays from OTHER sessions (and child-subagent
  // processes, where the tool must never execute at all).
  pi.on("tool_call", (event, ctx) => {
    if (event.toolName !== "ralphRoundDone") return undefined;
    if (isSubagentProcess()) {
      return {
        block: true,
        reason:
          "ralphRoundDone is not available in subagent processes — ralph loops run in the main session.",
      };
    }
    if (!getActiveRalphRun(ctx.sessionManager)) {
      return {
        block: true,
        reason:
          "ralphRoundDone: no active ralph run in this session. Start one with /ralph-research or /ralph-implement (in-session mode) first.",
      };
    }
    return undefined;
  });

  // Error cascade + aborted-stop (in-session runs only).
  pi.on("turn_end", (event: TurnEndEvent, ctx) => {
    handleRalphTurnEnd(pi, event, ctx);
  });

  // Compaction mid-round: reset the consecutive error budget.
  pi.on("session_compact", () => {
    handleRalphSessionCompact();
  });
}

export type { RalphRun };
