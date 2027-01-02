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
// Rolling detection state is owned by CONSUMER-created tracker instances
// (loop-guard owns the rolling window + its resets, matching the
// quality-monitor / length-stop-loop convention). _shared has no module-level
// rolling history; its WeakMap bigram caches only memoize pure computations.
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

interface TrackedReadStep extends ReadPaginationStep {
  generation: number;
}

/**
 * Incremental bounded repeated-read window used by loop-guard.
 *
 * The array-based detector is useful for pure tests and callers that already
 * have a history. The extension pushes one step per turn, so this
 * tracker maintains the same counts incrementally: pushing and evicting are
 * O(number of reads in those two steps), rather than rescanning all 256 steps
 * and shifting the array on every turn.
 */
export class ReadPaginationTracker {
  private buffer: Array<TrackedReadStep | undefined> = [];
  private start = 0;
  private count = 0;
  private generation = 0;
  private counts = new Map<string, number>();

  private decrement(step: ReadPaginationStep): void {
    for (const key of step.reads) {
      const count = (this.counts.get(key) ?? 0) - 1;
      if (count > 0) this.counts.set(key, count);
      else this.counts.delete(key);
    }
  }

  push(step: ReadPaginationStep): void {
    if (this.count === LOOP_READ_WINDOW) {
      const oldest = this.buffer[this.start];
      if (oldest && oldest.generation === this.generation && !oldest.edited) {
        this.decrement(oldest);
      }
      this.start = (this.start + 1) % LOOP_READ_WINDOW;
      this.count--;
    }

    if (step.edited) {
      // Edits start a fresh active segment. Old ring entries remain for window
      // expiry but belong to an older generation and are ignored on eviction.
      this.generation += 1;
      this.counts.clear();
    }
    const entry: TrackedReadStep = {
      reads: [...step.reads],
      edited: step.edited,
      generation: this.generation,
    };
    const index = (this.start + this.count) % LOOP_READ_WINDOW;
    this.buffer[index] = entry;
    this.count += 1;
    // As in detectReadPaginationLoop, an edited step starts the segment after
    // itself; its own read identities are not counted.
    if (!step.edited) {
      for (const key of entry.reads) {
        this.counts.set(key, (this.counts.get(key) ?? 0) + 1);
      }
    }
  }

  detect(): boolean {
    if (this.count < LOOP_READ_REPETITIONS) return false;
    const current =
      this.buffer[(this.start + this.count - 1) % LOOP_READ_WINDOW];
    if (!current || current.reads.length === 0) return false;
    for (const key of current.reads) {
      if ((this.counts.get(key) ?? 0) >= LOOP_READ_REPETITIONS) return true;
    }
    return false;
  }

  reset(): void {
    this.buffer = [];
    this.start = 0;
    this.count = 0;
    this.generation = 0;
    this.counts.clear();
  }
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
  // Walk the bounded suffix in place instead of copying it on every turn.
  // The consumer normally supplies one new step at a time; avoiding this
  // temporary array keeps long-running pagination checks allocation-free.
  const windowStart = Math.max(0, recent.length - LOOP_READ_WINDOW);
  const windowLength = recent.length - windowStart;
  if (windowLength < LOOP_READ_REPETITIONS) return false;

  let activeStart = windowStart;
  for (let i = windowStart; i < recent.length; i++) {
    if (recent[i].edited) activeStart = i + 1;
  }

  const current = recent[recent.length - 1];
  if (current.reads.length === 0) return false;
  const counts = new Map<string, number>();
  for (let i = activeStart; i < recent.length; i++) {
    for (const key of recent[i].reads) {
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  // Do not allocate a second Set for the current step. Duplicate reads are
  // harmless here: the count test is idempotent and this keeps memory bounded
  // by the rolling read-identity map rather than by the current call list.
  for (const key of current.reads) {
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

/**
 * Encode adjacent UTF-16 code units as one exact numeric key. A code unit is
 * 16 bits, so the pair fits in an unsigned 32-bit value (and therefore exactly
 * in a JS number). This avoids allocating two-character strings for every
 * position while preserving the original Set<string> semantics, including
 * duplicate elimination and surrogate-pair handling.
 *
 * If maxSize is supplied, null means the set grew beyond the point where a
 * Jaccard match is already impossible. The caller uses that as an exact early
 * rejection, not as an approximation.
 */
function bigrams(
  s: string,
  maxSize = Number.POSITIVE_INFINITY,
): Set<number> | null {
  const out = new Set<number>();
  for (let i = 0; i + 1 < s.length; i++) {
    out.add(s.charCodeAt(i) * 0x10000 + s.charCodeAt(i + 1));
    if (out.size > maxSize) return null;
  }
  return out;
}

/**
 * Char-bigram Jaccard similarity ≥ LOOP_FUZZY_THRESHOLD. Identical strings
 * score 1.0; both-empty counts as a match (two steps with no thinking part
 * have no visible thinking to differ on — the exact tool-call part carries
 * the distinction); one-sided empty is 0.
 */
function fuzzySetsSimilar(a: Set<number>, b: Set<number>): boolean {
  const smaller = a.size <= b.size ? a : b;
  const larger = a.size <= b.size ? b : a;
  // min(A,B)/max(A,B) is an upper bound on Jaccard, so this is an exact
  // rejection rather than a similarity approximation.
  if (smaller.size / larger.size < LOOP_FUZZY_THRESHOLD) return false;
  let inter = 0;
  for (const g of smaller) if (larger.has(g)) inter++;
  const union = smaller.size + larger.size - inter;
  return union > 0 && inter / union >= LOOP_FUZZY_THRESHOLD;
}

export function fuzzySimilar(a: string, b: string): boolean {
  // The common repeated-step path needs no bigram allocation at all. The
  // length checks below also preserve the old empty-bigram-set behavior for
  // zero/one-code-unit inputs.
  if (a === b) return true;
  const aEmpty = a.length < 2;
  const bEmpty = b.length < 2;
  if (aEmpty || bEmpty) return aEmpty && bEmpty;

  // Build the likely-smaller set first. While building the second set, stop
  // as soon as its cardinality proves that even a perfect intersection cannot
  // reach the threshold: min(A,B)/max(A,B) is an upper bound on Jaccard.
  const firstText = a.length <= b.length ? a : b;
  const secondText = a.length <= b.length ? b : a;
  const first = bigrams(firstText);
  if (!first || first.size === 0) return false;
  const second = bigrams(secondText, first.size / LOOP_FUZZY_THRESHOLD);
  if (!second) return false;
  return fuzzySetsSimilar(first, second);
}

type BigramCacheEntry = { source: string; bigrams: Set<number> };
// Weak keys let the four-signature rolling window be the only long-lived
// owner of these sets. Source checks keep hand-built/mutated signatures correct.
const thinkingBigramCache = new WeakMap<StepSignature, BigramCacheEntry>();
const textBigramCache = new WeakMap<StepSignature, BigramCacheEntry>();

function cachedBigrams(
  signature: StepSignature,
  field: "thinking" | "text",
  maxSize = Number.POSITIVE_INFINITY,
): Set<number> | null {
  const source = signature[field];
  const cache = field === "thinking" ? thinkingBigramCache : textBigramCache;
  const cached = cache.get(signature);
  if (cached?.source === source) {
    return cached.bigrams.size > maxSize ? null : cached.bigrams;
  }
  const computed = bigrams(source, maxSize);
  if (!computed) return null;
  cache.set(signature, { source, bigrams: computed });
  return computed;
}

function cachedFuzzySimilar(
  a: StepSignature,
  b: StepSignature,
  field: "thinking" | "text",
): boolean {
  const aText = a[field];
  const bText = b[field];
  if (aText === bText) return true;
  const aEmpty = aText.length < 2;
  const bEmpty = bText.length < 2;
  if (aEmpty || bEmpty) return aEmpty && bEmpty;
  const aFirst = aText.length <= bText.length;
  const first = cachedBigrams(aFirst ? a : b, field);
  if (!first || first.size === 0) return false;
  const second = cachedBigrams(
    aFirst ? b : a,
    field,
    first.size / LOOP_FUZZY_THRESHOLD,
  );
  if (!second) return false;
  return fuzzySetsSimilar(first, second);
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
  // Exact calls are the strongest discriminator. Check them before doing any
  // fuzzy work so legitimate retries with different arguments stay cheap.
  if (a.calls !== b.calls) return false;
  if (!a.redacted && !cachedFuzzySimilar(a, b, "thinking")) return false;
  if (a.text !== "" || b.text !== "") {
    if (a.text === "" || b.text === "" || !cachedFuzzySimilar(a, b, "text")) {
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
