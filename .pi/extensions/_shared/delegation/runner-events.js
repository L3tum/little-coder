/**
 * Helpers for parsing Pi JSON mode events and summarizing subagent results.
 */

import { createHash } from "node:crypto";

/**
 * @typedef {import("./types.js").SingleResult} SingleResult
 * @typedef {import("@earendil-works/pi-ai").AssistantMessage} AssistantMessage
 * @typedef {import("@earendil-works/pi-ai").Message} Message
 * @typedef {SingleResult & {__seenMessageSignatures?: Set<string>, __seenJsonLineSignatures?: Set<string>}} EventResult
 * @typedef {{type?: string, message?: AssistantMessage, messages?: AssistantMessage[], reason?: unknown}} PiEvent
 */

// Cap for error text surfaced in tool results: a chatty child (stack-dump
// loop, huge stderr) must not bloat the model's context with a multi-MB
// tool-result string. The tail is dropped with an explicit marker; this is
// the same magnitude as the pipeline's toPhaseOutcome error cap.
const ERROR_TEXT_MAX_CHARS = 2000;

/** @param {string} message @returns {string} */
export function capErrorText(message) {
  if (typeof message !== "string") return message;
  if (message.length <= ERROR_TEXT_MAX_CHARS) return message;
  return (
    message.slice(0, ERROR_TEXT_MAX_CHARS) +
    ` …(truncated, ${message.length - ERROR_TEXT_MAX_CHARS} more chars)`
  );
}

/** @param {EventResult} result @returns {Set<string>} */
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
  return /** @type {Set<string>} */ (result.__seenMessageSignatures);
}

/** @param {EventResult} result @returns {Set<string>} */
function getSeenJsonLineSignatures(result) {
  if (
    !Object.prototype.hasOwnProperty.call(result, "__seenJsonLineSignatures")
  ) {
    Object.defineProperty(result, "__seenJsonLineSignatures", {
      value: new Set(),
      enumerable: false,
      configurable: false,
      writable: false,
    });
  }
  return /** @type {Set<string>} */ (result.__seenJsonLineSignatures);
}

/**
 * @param {EventResult} result
 * @param {string} line
 */
function claimJsonLine(result, line) {
  const lineSignatures = getSeenJsonLineSignatures(result);
  const lineSignature = createHash("sha256").update(line).digest("hex");
  if (lineSignatures.has(lineSignature)) return false;
  // Keep this optimization bounded: a child with many unrelated events must
  // not grow a second unbounded payload index alongside result.messages.
  if (lineSignatures.size >= 128) {
    const oldest = lineSignatures.values().next();
    if (!oldest.done) lineSignatures.delete(oldest.value);
  }
  lineSignatures.add(lineSignature);
  return true;
}

// JSON.parse creates a fresh object for every wire event. Cache signatures
// by object identity as well, so direct/reused finalization payloads (notably
// agent_end.messages) do not repeatedly stringify and hash the same large
// message. The Set on result remains the cross-event dedupe authority.
/** @type {WeakMap<object, string>} */
const messageSignatureCache = new WeakMap();

/**
 * Dedupe signature for an assistant message: SHA-256 over the message's
 * raw JSON, first 16 hex chars.
 *
 * Raw-JSON, not stableStringify: the message arrives already serialized —
 * the child emits events with JSON.stringify, so the message's wire bytes
 * ARE `JSON.stringify(message)` at emit time, and parse→re-stringify is a
 * deterministic round-trip of those bytes. stableStringify's recursive
 * key-sort was pure overhead here: the same message object is serialized
 * by ONE code path, so key-order independence bought nothing, and the
 * recursive re-serialization cost O(n log n) per event for potentially
 * huge messages. (Note: the signature is deliberately over the MESSAGE,
 * not the raw event LINE — the same message rides up to three DIFFERENT
 * lines: `message_end`, `turn_end`, and `agent_end.messages`. Line-level
 * hashing would dedupe only exact-line retransmits and double-count
 * turns/tokens on the cross-event case.)
 */
/** @param {unknown} message @returns {string} */
function getMessageSignature(message) {
  const cacheable =
    (typeof message === "object" && message !== null) ||
    typeof message === "function";
  if (cacheable) {
    const cached = messageSignatureCache.get(/** @type {object} */ (message));
    if (cached) return cached;
  }
  const signature = createHash("sha256")
    .update(JSON.stringify(message) ?? "undefined")
    .digest("hex")
    .slice(0, 16);
  if (cacheable)
    messageSignatureCache.set(/** @type {object} */ (message), signature);
  return signature;
}

/**
 * @param {EventResult} result
 * @param {AssistantMessage | null | undefined} message
 */
function updateAssistantMetadata(result, message) {
  if (!message || message.role !== "assistant") return;
  // The model the CHILD reports running with is authoritative: the runner
  // seeds result.model with the configured/spawned model so the running
  // display has something to show before the first turn completes, but once
  // the child states its model, the real value replaces the seed.
  if (message.model) result.model = message.model;
  if (message.stopReason) result.stopReason = message.stopReason;
  if (message.errorMessage) result.errorMessage = message.errorMessage;
}

/**
 * @param {EventResult} result
 * @param {AssistantMessage | null | undefined} message
 * @returns {boolean}
 */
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

/**
 * @param {EventResult} result
 * @param {unknown} messages
 * @returns {boolean}
 */
function addAssistantMessages(result, messages) {
  if (!Array.isArray(messages)) return false;
  const assistantMessages = /** @type {AssistantMessage[]} */ (messages);
  let changed = false;
  for (const message of assistantMessages) {
    if (addAssistantMessage(result, message)) changed = true;
  }
  return changed;
}

/**
 * @param {unknown} event
 * @param {EventResult} result
 * @returns {boolean}
 */
export function processPiEvent(event, result) {
  if (!event || typeof event !== "object") return false;
  const piEvent = /** @type {PiEvent} */ (event);

  switch (piEvent.type) {
    case "message_end":
      return addAssistantMessage(result, piEvent.message);

    case "turn_end":
      return addAssistantMessage(result, piEvent.message);

    case "agent_end":
      result.sawAgentEnd = true;
      return addAssistantMessages(result, piEvent.messages);

    case "agent_settled":
      // Pi emits this after the prompt's finally path, i.e. after all agent
      // events have been written. It is the early completion signal that
      // avoids waiting for a stuck print-mode process to exit naturally.
      result.sawAgentSettled = true;
      // A settled prompt has necessarily passed the agent-end phase. Keep
      // the existing semantic-completion marker in sync for normalization.
      result.sawAgentEnd = true;
      return false;

    case "loop_guard_abort":
      // Emitted by the child's loop-guard extension (tier-2 confirmation)
      // BEFORE the child self-aborts: the authoritative reason this run is
      // dying from a confirmed step loop. Stored for runSingleAttempt,
      // which forces the abort outcome with this reason. Blank / non-string
      // reasons are ignored (defensive — the child always writes a string).
      if (typeof piEvent.reason === "string" && piEvent.reason.trim()) {
        result.loopAbortReason = piEvent.reason.trim();
      }
      return false;

    case "tool_timeout_abort":
      // Emitted by the child's tool-timeout extension BEFORE the child
      // self-aborts: the authoritative reason this run is dying from a tool
      // call that outlived the per-call timeout (default 30 minutes). Same
      // store-and-force pattern as loop_guard_abort. Blank / non-string
      // reasons are ignored (defensive — the child always writes a string).
      if (typeof piEvent.reason === "string" && piEvent.reason.trim()) {
        result.toolTimeoutAbortReason = piEvent.reason.trim();
      }
      return false;

    case "turn_cap_abort":
      // Emitted by turn-cap immediately before ctx.abort(). Keep the reason
      // on the result so runSingleAttempt can force the canonical abort
      // outcome even if an earlier assistant message looked complete.
      if (typeof piEvent.reason === "string" && piEvent.reason.trim()) {
        result.turnCapAbortReason = piEvent.reason.trim();
      }
      return false;

    default:
      return false;
  }
}

/**
 * @param {string} line
 * @param {EventResult} result
 * @returns {boolean}
 */
export function processPiJsonLine(line, result) {
  if (!line.trim()) return false;

  // Finalization can be flushed more than once at agent-end/close boundaries.
  // Remember a compact hash of each wire line, rather than retaining and
  // re-parsing a potentially large payload on every flush. Different wrapper
  // lines still go through the message-level dedupe below.
  if (!claimJsonLine(result, line)) return false;

  /** @type {unknown} */
  let event;
  try {
    event = JSON.parse(line);
  } catch {
    return false;
  }

  return processPiEvent(event, result);
}

const CHILD_ABORT_EVENT_TYPES = new Set([
  "loop_guard_abort",
  "tool_timeout_abort",
  "turn_cap_abort",
]);

/**
 * Parse the child-only abort side channel from stderr.
 *
 * Pi takes over process.stdout in non-interactive modes so extension
 * console/stdout writes cannot corrupt its JSON event stream; those writes
 * are redirected to stderr. The child extensions therefore emit their abort
 * reason on stderr when the runner is using --mode json. Keep this parser
 * separate from the normal event parser: stderr also contains arbitrary
 * diagnostics, and only the three explicit abort records may affect a result.
 */
/**
 * @param {string} line
 * @param {EventResult} result
 * @returns {boolean}
 */
export function processPiAbortJsonLine(line, result) {
  if (!line.trim()) return false;
  if (!claimJsonLine(result, line)) return false;

  /** @type {unknown} */
  let event;
  try {
    event = JSON.parse(line);
  } catch {
    return false;
  }

  if (!event || typeof event !== "object") return false;
  const abortEvent = /** @type {PiEvent} */ (event);
  if (!CHILD_ABORT_EVENT_TYPES.has(abortEvent.type ?? "")) return false;
  return processPiEvent(abortEvent, result);
}

/** @param {unknown} messages @returns {string} */
export function getFinalAssistantText(messages) {
  if (!Array.isArray(messages)) return "";
  const messageList = /** @type {Message[]} */ (messages);

  for (let i = messageList.length - 1; i >= 0; i--) {
    const message = messageList[i];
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

/** @param {SingleResult} result @returns {string} */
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
