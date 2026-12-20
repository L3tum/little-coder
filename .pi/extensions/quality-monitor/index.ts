import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  assessResponse,
  buildCorrectionMessage,
  phraseForUser,
  type ToolCall,
} from "./quality.ts";
import { harnessIntervention } from "../_shared/intervention.ts";
import { isTokenLimitError } from "../_shared/token-limit-error.ts";

// Port of local/quality.py. Hooks turn_end, inspects the assistant message
// + previous turn's tool calls, and — if we detect a failure mode — sends
// a correction user message with deliverAs:"steer" so the model gets it
// immediately on its next turn rather than waiting for the next user input.

// Session-scoped state. Pi reuses extensions across turns within a session;
// a fresh extension instance is loaded per session via the session lifecycle.
let previousToolCalls: ToolCall[] = [];
// Track which specific tools had errors in the previous turn.
// Only those tools are exempt from the repeated_tool_call check on the next turn.
let previousTurnErrorTools = new Set<string>();
let consecutiveFailures = 0;
const MAX_CONSECUTIVE_CORRECTIONS = 2; // stop nudging after 2 failed corrections

// Set on session_compact and consumed by the next completed turn. Right after a
// compaction the model is asked to continue from a rebuilt context; its first
// reply is often empty (no fresh prompt, trailing assistant/tool messages).
// Steering "STOP: your previous response was empty" then burns the tail the
// compaction just preserved and can cascade into more token-limit failures.
// Skip one empty_response correction so the resume (or the user) drives the
// next turn instead.
let suppressEmptyResponseAfterCompaction = false;

// Minimal structural view of the assistant content blocks the turn_end
// handler consumes: `text` blocks for the reply text and `toolCall` blocks
// for the calls (some provider formats — and the unit-test mocks — spell the
// call arguments `input` instead of `arguments`).
interface ContentBlock {
  type?: string;
  text?: string;
  name: string;
  arguments?: unknown;
  input?: unknown;
}

export default function (pi: ExtensionAPI) {
  // Seed known tools from the active tool registry (same source as /tools).
  // This ensures hallucination detection works from the very first turn,
  // before any tool has been executed. Also listen for tool_execution_start
  // to catch dynamically added tools (e.g. MCP) mid-session.
  const knownTools = new Set<string>();
  pi.on("tool_execution_start", async (event) => {
    const name = event.toolName;
    if (typeof name === "string") knownTools.add(name);
  });

  pi.on("session_start", async () => {
    knownTools.clear();
    const activeTools =
      typeof pi.getActiveTools === "function" ? pi.getActiveTools() : [];
    if (Array.isArray(activeTools)) {
      activeTools.forEach((name: unknown) => {
        if (typeof name === "string") knownTools.add(name);
      });
    }
    previousToolCalls = [];
    previousTurnErrorTools = new Set();
    consecutiveFailures = 0;
    suppressEmptyResponseAfterCompaction = false;
  });

  // After any compaction completes, the next completed turn may come back
  // empty (the resume mechanism continues from a rebuilt context without a
  // fresh user prompt). Don't treat that as a model failure.
  pi.on("session_compact", async () => {
    suppressEmptyResponseAfterCompaction = true;
  });

  pi.on("turn_end", async (event, ctx) => {
    // turn_end carries the assistant message that ended the turn; only the
    // fields below are consumed, so narrow to that shape.
    const message = event.message as
      | {
          content?: unknown;
          stopReason?: string;
          errorMessage?: string;
        }
      | undefined;
    if (!message) return;

    // Skip turns that were interrupted/aborted — by the user pressing ESC OR by
    // a harness abort (turn-cap). Their content is
    // legitimately partial/empty, so assessing them spuriously fires
    // `empty_response`. A `length` stop is also an interruption: the model hit
    // its max output tokens, often with an empty or 1-token reply; steering
    // "respond now" at that point is noise and wastes the preserved tail.
    // Also clear the rolling state so the next completed turn doesn't inherit
    // stale repeat-loop context from an interrupted one.
    const stopReason = message.stopReason;
    if (stopReason === "aborted" || stopReason === "length") {
      previousToolCalls = [];
      previousTurnErrorTools = new Set();
      consecutiveFailures = 0;
      return;
    }

    // Extract assistant text + tool calls from pi's content-block format
    const content = (
      Array.isArray(message.content) ? message.content : []
    ) as ContentBlock[];
    const text = content
      .filter((c) => c?.type === "text")
      .map((c) => c.text ?? "")
      .join("\n");
    const currentCalls: ToolCall[] = content
      .filter((c) => c?.type === "toolCall")
      .map((c) => ({ name: c.name, input: c.arguments ?? c.input ?? {} }));

    // Turns that fail before completion should not seed repeat-loop detection.
    if (stopReason === "error") {
      // Token limit errors are handled by the token-limit-guard extension.
      // Skip correction logic to avoid duplicate messages.
      if (isTokenLimitError(message.errorMessage)) {
        previousToolCalls = [];
        previousTurnErrorTools = new Set();
        consecutiveFailures = 0;
        return;
      }
      previousToolCalls = [];
      previousTurnErrorTools = new Set();
      consecutiveFailures = 0;
      return;
    }

    const toolResults = Array.isArray(event.toolResults)
      ? event.toolResults
      : [];

    // Build the set of tool names that errored this turn.
    const currentErrorTools = new Set<string>();
    for (const result of toolResults) {
      if (result?.isError && result?.toolName) {
        currentErrorTools.add(result.toolName);
      }
    }

    const verdict = assessResponse(
      text,
      currentCalls,
      previousToolCalls,
      knownTools,
      previousTurnErrorTools,
      currentErrorTools,
    );

    // Update rolling state for next turn regardless of verdict
    previousToolCalls = currentCalls;
    previousTurnErrorTools = currentErrorTools;

    if (verdict.ok) {
      consecutiveFailures = 0;
      suppressEmptyResponseAfterCompaction = false;
      return;
    }

    // One-turn grace after compaction: an empty first reply is the resume
    // mechanism's degenerate output, not a correction-worthy failure. Skip the
    // steering and let the resume loop (or the user) provide the next prompt.
    // The flag is consumed here regardless of verdict, so it cannot suppress
    // legitimate corrections on later turns.
    if (
      verdict.reason === "empty_response" &&
      suppressEmptyResponseAfterCompaction
    ) {
      suppressEmptyResponseAfterCompaction = false;
      consecutiveFailures = 0;
      return;
    }
    suppressEmptyResponseAfterCompaction = false;

    // Cap corrections so we don't burn turns in a correction loop
    consecutiveFailures++;
    if (consecutiveFailures > MAX_CONSECUTIVE_CORRECTIONS) {
      harnessIntervention(
        ctx,
        `${phraseForUser(verdict.reason)} — backing off after ${consecutiveFailures} in a row.`,
      );
      return;
    }

    const correction = buildCorrectionMessage(verdict.reason, knownTools);
    harnessIntervention(
      ctx,
      `${phraseForUser(verdict.reason)} — redirecting the model.`,
    );
    // "steer" delivers the correction promptly to the in-flight loop. The
    // prior "followUp" mode parked the message until the *next* user input,
    // by which point it was no longer relevant (issue #16).
    pi.sendUserMessage(correction, { deliverAs: "steer" });
  });
}
