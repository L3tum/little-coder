/**
 * Helpers for parsing Pi JSON mode events and summarizing subagent results.
 */

import { createHash } from "node:crypto";

// Cap for error text surfaced in tool results: a chatty child (stack-dump
// loop, huge stderr) must not bloat the model's context with a multi-MB
// tool-result string. The tail is dropped with an explicit marker; this is
// the same magnitude as the pipeline's toPhaseOutcome error cap.
const ERROR_TEXT_MAX_CHARS = 2000;

export function capErrorText(message) {
  if (typeof message !== "string") return message;
  if (message.length <= ERROR_TEXT_MAX_CHARS) return message;
  return (
    message.slice(0, ERROR_TEXT_MAX_CHARS) +
    ` …(truncated, ${message.length - ERROR_TEXT_MAX_CHARS} more chars)`
  );
}

function getSeenMessageSignatures(result) {
  if (
    !Object.prototype.hasOwnProperty.call(result, "__seenMessageSignatures")
  ) {
    Object.defineProperty(result, "__seenMessageSignatures", {
      value: new Set(),
      enumerable: false,
      configurable: false,
      writable: false,
    });
  }
  return result.__seenMessageSignatures;
}

function stableStringify(value) {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }

  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }

  // Deterministic key order via codepoint comparison. (NOT localeCompare:
  // this runs on every message_end/turn_end event for potentially huge
  // messages, and localeCompare is orders of magnitude slower than `<` for
  // the ASCII keys involved — the order only needs to be stable, not
  // locale-aware.)
  const entries = Object.entries(value).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  return `{${entries
    .map(
      ([key, entryValue]) =>
        `${JSON.stringify(key)}:${stableStringify(entryValue)}`,
    )
    .join(",")}}`;
}

function getMessageSignature(message) {
  return createHash("sha256")
    .update(stableStringify(message))
    .digest("hex")
    .slice(0, 16);
}

function updateAssistantMetadata(result, message) {
  if (!message || message.role !== "assistant") return;
  if (!result.model && message.model) result.model = message.model;
  if (message.stopReason) result.stopReason = message.stopReason;
  if (message.errorMessage) result.errorMessage = message.errorMessage;
}

function addAssistantMessage(result, message) {
  if (!message || message.role !== "assistant") return false;

  updateAssistantMetadata(result, message);

  const signature = getMessageSignature(message);
  const seen = getSeenMessageSignatures(result);
  if (seen.has(signature)) return false;
  seen.add(signature);

  result.messages.push(message);

  result.usage.turns++;
  const usage = message.usage;
  if (usage) {
    result.usage.input += usage.input || 0;
    result.usage.output += usage.output || 0;
    result.usage.cacheRead += usage.cacheRead || 0;
    result.usage.cacheWrite += usage.cacheWrite || 0;
    result.usage.cost += usage.cost?.total || 0;
    result.usage.contextTokens = usage.totalTokens || 0;
  }

  return true;
}

function addAssistantMessages(result, messages) {
  if (!Array.isArray(messages)) return false;
  let changed = false;
  for (const message of messages) {
    if (addAssistantMessage(result, message)) changed = true;
  }
  return changed;
}

export function processPiEvent(event, result) {
  if (!event || typeof event !== "object") return false;

  switch (event.type) {
    case "message_end":
      return addAssistantMessage(result, event.message);

    case "turn_end":
      return addAssistantMessage(result, event.message);

    case "agent_end":
      result.sawAgentEnd = true;
      return addAssistantMessages(result, event.messages);

    default:
      return false;
  }
}

export function processPiJsonLine(line, result) {
  if (!line.trim()) return false;

  let event;
  try {
    event = JSON.parse(line);
  } catch {
    return false;
  }

  return processPiEvent(event, result);
}

export function getFinalAssistantText(messages) {
  if (!Array.isArray(messages)) return "";

  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (
      !message ||
      message.role !== "assistant" ||
      !Array.isArray(message.content)
    ) {
      continue;
    }

    for (const part of message.content) {
      if (
        part?.type === "text" &&
        typeof part.text === "string" &&
        part.text.length > 0
      ) {
        return part.text;
      }
    }
  }

  return "";
}

export function getResultSummaryText(result) {
  const isError =
    (typeof result?.exitCode === "number" && result.exitCode > 0) ||
    result?.stopReason === "error" ||
    result?.stopReason === "aborted";

  if (isError) {
    // Lead with the ACTUAL error (the final assistant turn's errorMessage,
    // else stderr) instead of whatever earlier assistant text the child
    // wrote before it died — stale partial output must not masquerade as
    // the subagent's answer. The partial output is kept below as context.
    const error =
      (typeof result?.errorMessage === "string" &&
        result.errorMessage.trim()) ||
      (typeof result?.stderr === "string" && result.stderr.trim()) ||
      `subagent ${result?.stopReason ?? "failed"} (exit code ${result?.exitCode})`;
    const partial = getFinalAssistantText(result?.messages).trim();
    return partial
      ? `${capErrorText(error)}\n\nPartial output before failure:\n${capErrorText(partial)}`
      : capErrorText(error);
  }

  const finalText = getFinalAssistantText(result?.messages);
  if (finalText) return finalText;

  return "(no output)";
}
