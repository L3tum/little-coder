// Pure step-signature + loop-detection logic for the loop-guard extension.
//
// One assistant message is exactly one "[thinking] → [tool call]" step (pi's
// AssistantMessage.content is (TextContent | ThinkingContent | ToolCall)[]),
// so a "think → call → think → call → back to first" burn of turns shows up
// as a repeating sequence of step signatures. Small models paraphrase their
// thinking every pass, so the structured signature is:
//   - thinking: fuzzy (char-bigram Jaccard ≥ LOOP_FUZZY_THRESHOLD)
//   - calls:    EXACT (name + stable-stringified arguments) — this is what
//               keeps "legit repeated calls with different args" from ever
//               matching, so similar thinking alone can never fire
//   - text:     fuzzy, checked when both sides have text (catches the
//               degenerate "narrate, narrate, never act" loop)
//
// A second, deliberately conservative detector is also provided for the
// small-model failure where the *reasoning* keeps changing but the exact
// tool call does not. `detectToolCallLoop` looks only at non-empty exact
// call signatures; it never treats two text-only steps as a loop.
//
// A third, read-only fallback handles changing `limit` values: it tracks
// read(path, offset) identities in a separate bounded history, ignoring the
// limit and resetting at file edits. This catches repeated same-chunk reads
// without confusing normal forward pagination with a loop.
//
// State lives in the CONSUMER (loop-guard owns the rolling window + its
// resets, matching the quality-monitor / length-stop-loop convention) —
// _shared stays stateless so per-extension jiti instances can't diverge.
// No pi runtime imports, no node:crypto: exact repeats already fuzzy-match
// at Jaccard 1.0, so a hash fast path buys nothing.
//
// _shared/ has no index.ts, so the launcher's extension auto-discovery
// skips it — it is a library imported by the real extensions.

import { stableStringify } from "./stable-stringify.ts";

/** Char-bigram Jaccard similarity threshold for the fuzzy parts
 * (thinking / text) of a step signature. */
export const LOOP_FUZZY_THRESHOLD = 0.85;

/** One assistant step (one message). */
export interface StepSignature {
  /** Normalized (lowercased, whitespace-collapsed) thinking text; "" when
   * the step has no visible (non-redacted) thinking block. */
  thinking: string;
  /** True when the step carried a redacted thinking block. Opaque flag:
   * redacted matches only redacted — it is never fuzzy-matched against
   * visible text (the payload is encrypted). */
  redacted: boolean;
  /** Exact identity of the step's tool calls: one
   * `JSON.stringify(name)\u0000stableStringify(arguments)` entry per call,
   * sorted (multi-call turns are order-insensitive), NUL-joined. "" when
   * the step makes no calls. Compared EXACTLY — different arguments never
   * match. NUL never appears in JSON.stringify output, so entries are
   * unambiguous. */
  calls: string;
  /** Normalized text of the step's text parts; "" when the step has none. */
  text: string;
}

/**
 * Number of assistant turns retained by the repeated-read detector. This is
 * deliberately separate from the four-step rhythm window: long-running
 * review agents often make several different calls between two reads of the
 * same chunk.
 */
export const LOOP_READ_WINDOW = 256;

/** Repeated reads required before the pagination loop is confirmed. */
export const LOOP_READ_REPETITIONS = 4;

/**
 * A memory-bounded, read-only view of one assistant step for the
 * repeated-read detector. Full StepSignatures retain thinking and arbitrary
 * tool arguments; this view retains only stable read identities and whether
 * the step edited a file.
 */
export interface ReadPaginationStep {
  /** Stable identities for read(path, offset); limit is intentionally omitted. */
  reads: string[];
  /** True when the step contains a file-writing/editing tool call. */
  edited: boolean;
}

interface ParsedToolCall {
  name: string;
  args: Record<string, unknown>;
}

/**
 * Decode the NUL-separated call representation in StepSignature.calls.
 * Malformed or hand-built signatures are ignored rather than throwing: loop
 * detection must never break the agent's turn pipeline.
 */
function parseToolCalls(calls: string): ParsedToolCall[] {
  if (!calls) return [];
  const parts = calls.split("\u0000");
  if (parts.length % 2 !== 0) return [];
  const out: ParsedToolCall[] = [];
  try {
    for (let i = 0; i < parts.length; i += 2) {
      const name: unknown = JSON.parse(parts[i]);
      const args: unknown = JSON.parse(parts[i + 1]);
      if (
        typeof name !== "string" ||
        !args ||
        typeof args !== "object" ||
        Array.isArray(args)
      ) {
        return [];
      }
      out.push({ name, args: args as Record<string, unknown> });
    }
  } catch {
    return [];
  }
  return out;
}

/**
 * Project a full step signature into the lightweight repeated-read view.
 * Read identity includes path and offset, but not limit. Thus a model that
 * advances through a file (offset 1, 101, 201, …) is not mistaken for a
 * loop, while repeatedly asking for the same chunk with a different limit
 * is visible to the detector.
 */
export function buildReadPaginationStep(
  signature: StepSignature,
): ReadPaginationStep {
  const reads: string[] = [];
  let edited = false;
  for (const call of parseToolCalls(signature.calls)) {
    const name = call.name.toLowerCase();
    if (["edit", "write", "delete", "apply_patch"].includes(name)) {
      edited = true;
    }
    if (name !== "read") continue;
    const path =
      typeof call.args.path === "string"
        ? call.args.path
        : typeof call.args.file_path === "string"
          ? call.args.file_path
          : typeof call.args.filePath === "string"
            ? call.args.filePath
            : null;
    if (!path) continue;
    const offset =
      typeof call.args.offset === "number" && Number.isFinite(call.args.offset)
        ? call.args.offset
        : 1;
    reads.push(stableStringify([path, offset]));
  }
  return { reads, edited };
}

/**
 * Detect repeated reads of the same file at the same offset in a rolling
 * window. The current step must contain one of the repeated read identities;
 * old occurrences alone cannot keep firing after the model changes approach.
 * A write/edit/delete starts a fresh active segment, so normal inspect-after-
 * edit retries do not inherit pre-edit repetitions.
 */
export function detectReadPaginationLoop(
  recent: ReadPaginationStep[],
): boolean {
  const window = recent.slice(-LOOP_READ_WINDOW);
  if (window.length < LOOP_READ_REPETITIONS) return false;

  let activeStart = 0;
  for (let i = 0; i < window.length; i++) {
    if (window[i].edited) activeStart = i + 1;
  }

  const current = window[window.length - 1];
  if (current.reads.length === 0) return false;
  const currentReads = new Set(current.reads);
  const counts = new Map<string, number>();
  for (let i = activeStart; i < window.length; i++) {
    for (const key of window[i].reads) {
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  for (const key of currentReads) {
    if ((counts.get(key) ?? 0) >= LOOP_READ_REPETITIONS) return true;
  }
  return false;
}

/**
 * Normalize model text for fuzzy comparison: lowercase, collapse every
 * whitespace run to a single space, trim. Applied to both thinking and
 * text parts before they are stored in the signature.
 */
export function normalizeThinking(text: string): string {
  return text.toLowerCase().replace(/\s+/g, " ").trim();
}

function bigrams(s: string): Set<string> {
  const out = new Set<string>();
  for (let i = 0; i + 1 < s.length; i++) out.add(s.slice(i, i + 2));
  return out;
}

/**
 * Char-bigram Jaccard similarity ≥ LOOP_FUZZY_THRESHOLD. Identical strings
 * score 1.0; both-empty counts as a match (two steps with no thinking part
 * have no visible thinking to differ on — the exact tool-call part carries
 * the distinction); one-sided empty is 0.
 */
export function fuzzySimilar(a: string, b: string): boolean {
  const A = bigrams(a);
  const B = bigrams(b);
  if (A.size === 0 && B.size === 0) return true;
  let inter = 0;
  for (const g of A) if (B.has(g)) inter++;
  const union = A.size + B.size - inter;
  return union > 0 && inter / union >= LOOP_FUZZY_THRESHOLD;
}

/**
 * Build a step signature from an assistant message's content array (pi's
 * `(TextContent | ThinkingContent | ToolCall)[]` block format, per the
 * quality-monitor block extraction). Defensive: a non-array or unexpected
 * shape yields an all-empty signature (an all-empty step only ever matches
 * another all-empty step).
 */
export function buildStepSignature(content: unknown): StepSignature {
  const blocks = Array.isArray(content) ? content : [];
  const thinkingParts: string[] = [];
  const textParts: string[] = [];
  const callParts: string[] = [];
  let redacted = false;

  for (const block of blocks) {
    if (!block || typeof block !== "object") continue;
    const b = block as Record<string, unknown>;
    switch (b.type) {
      case "thinking": {
        if (b.redacted === true) {
          redacted = true;
        } else if (typeof b.thinking === "string" && b.thinking) {
          thinkingParts.push(b.thinking);
        }
        break;
      }
      case "text":
        if (typeof b.text === "string" && b.text) textParts.push(b.text);
        break;
      case "toolCall": {
        // `arguments` per pi-ai's ToolCall; `input` is the legacy/defensive
        // alias quality-monitor's extraction also accepts.
        const name = typeof b.name === "string" ? b.name : "";
        const args = b.arguments ?? b.input ?? {};
        callParts.push(`${JSON.stringify(name)}\u0000${stableStringify(args)}`);
        break;
      }
    }
  }

  callParts.sort();
  return {
    thinking: normalizeThinking(thinkingParts.join("\n")),
    redacted,
    calls: callParts.join("\u0000"),
    text: normalizeThinking(textParts.join("\n")),
  };
}

/**
 * Whether two step signatures describe "the same step":
 *  - thinking: redacted matches only redacted (opaque flag); else fuzzy
 *  - calls:    EXACT string equality (different args ⇒ different step)
 *  - text:     fuzzy when BOTH sides have text; otherwise it must be
 *              exactly empty on both sides (a one-sided text part means
 *              the step shapes differ — no fuzzy match against nothing)
 */
export function signaturesMatch(a: StepSignature, b: StepSignature): boolean {
  if (a.redacted !== b.redacted) return false;
  if (!a.redacted && !fuzzySimilar(a.thinking, b.thinking)) return false;
  if (a.calls !== b.calls) return false;
  if (a.text !== "" || b.text !== "") {
    if (a.text === "" || b.text === "" || !fuzzySimilar(a.text, b.text)) {
      return false;
    }
  }
  return true;
}

/**
 * Detect a repeating step rhythm in the recent step signatures.
 *
 * `recent` is the CONSUMER-owned window of the last ≤4 signatures (oldest
 * first). A loop requires ≥2 FULL repetitions of the rhythm:
 *   p=1 — the last 2 signatures match (the same step twice in a row)
 *   p=2 — A-B-A-B over the last 4 (an alternating two-step rhythm)
 *
 * p=1 is checked first (AAAA ⇒ 1, not 2). Returns the period (1 | 2) or
 * null. p is capped at 2: the reported failure is a two-step rhythm, and
 * p=1 (same step ×2) plus p=2 covers it.
 */
export function detectLoop(recent: StepSignature[]): 1 | 2 | null {
  const n = recent.length;
  if (n >= 2 && signaturesMatch(recent[n - 2], recent[n - 1])) return 1;
  if (
    n >= 4 &&
    signaturesMatch(recent[n - 4], recent[n - 2]) &&
    signaturesMatch(recent[n - 3], recent[n - 1])
  ) {
    return 2;
  }
  return null;
}

/**
 * Detect a rhythm made only of identical, non-empty tool-call signatures.
 *
 * The full `detectLoop` comparator intentionally requires similar thinking
 * as well as identical calls. Some small models instead paraphrase their
 * thinking on every pass while repeatedly issuing the same call, producing
 * no progress for hundreds of turns. This fallback catches that shape
 * without weakening `signaturesMatch`: different arguments still never
 * match, and steps with no tool calls are ignored.
 *
 * The same p=1 / p=2 rules and rolling-window contract as `detectLoop`
 * apply. The caller should use this only as a fallback after `detectLoop`
 * has had a chance to classify the step.
 */
export function detectToolCallLoop(recent: StepSignature[]): 1 | 2 | null {
  const callsMatch = (a: StepSignature, b: StepSignature): boolean =>
    a.calls !== "" && a.calls === b.calls;
  const n = recent.length;
  if (n >= 2 && callsMatch(recent[n - 2], recent[n - 1])) return 1;
  if (
    n >= 4 &&
    callsMatch(recent[n - 4], recent[n - 2]) &&
    callsMatch(recent[n - 3], recent[n - 1])
  ) {
    return 2;
  }
  return null;
}

/** Escalation tiers for confirmed loop hits. */
type LoopTier = "steer" | "abort";

/**
 * 1 confirmation → "steer" (nudge the model to change approach); ≥2 →
 * "abort" (still looping after the nudge — stop the run).
 */
export function loopTierFor(confirmations: number): LoopTier {
  return confirmations >= 2 ? "abort" : "steer";
}

/**
 * Tier-1 correction message, delivered to the model via
 * sendUserMessage({ deliverAs: "steer" }). Tells it exactly what is
 * repeating and that repeating the step will not produce new information.
 */
export function buildLoopCorrectionMessage(
  period: 1 | 2,
  paginationLoop = false,
): string {
  const what = paginationLoop
    ? `you have read the same file at the same offset ${LOOP_READ_REPETITIONS} times in the recent window (the read limit may change between attempts) without making progress`
    : period === 1
      ? "you have repeated the exact same step twice in a row (same tool call with the same arguments; thinking may be paraphrased)"
      : "you are cycling between the same two steps (A, B, A, B) with no progress";
  return (
    `STOP: ${what}. ` +
    "Repeating that step will not produce new information. Change approach: " +
    "if a tool call is failing or returning the same result, stop calling it " +
    "the same way — try a different tool, different arguments, or state your " +
    "answer (or what is blocking you) in plain text instead of acting."
  );
}

/**
 * Tier-2 abort reason: the text the child writes on its
 * `loop_guard_abort` line on stdout or stderr so the PARENT model sees
 * exactly why the child stopped (it rides the delegation result's
 * errorMessage via applyAbortOutcome, and the delegation ledger's error
 * preview from there).
 */
export function buildLoopAbortReason(
  period: 1 | 2,
  confirmations: number,
  paginationLoop = false,
): string {
  if (paginationLoop) {
    return (
      `loop detected: repeated reads of the same file at the same offset ` +
      `${confirmations} times despite a correction nudge — aborted to stop ` +
      "burning turns. Re-delegate with a different approach (advance the " +
      "read offset or use a different tool), not the same read."
    );
  }
  return (
    `loop detected: repeated the same step ${confirmations} times in a row ` +
    `(period-${period} think→tool-call rhythm) despite a correction nudge — ` +
    "aborted to stop burning turns. Re-delegate with a different approach " +
    "(different tools or arguments), not the same step."
  );
}
