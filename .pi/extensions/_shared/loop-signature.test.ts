import { describe, expect, it } from "vitest";
import {
  LOOP_FUZZY_THRESHOLD,
  LOOP_READ_REPETITIONS,
  LOOP_READ_WINDOW,
  ReadPaginationTracker,
  buildLoopAbortReason,
  buildLoopCorrectionMessage,
  buildReadPaginationStep,
  buildStepSignature,
  detectLoop,
  detectReadPaginationLoop,
  detectToolCallLoop,
  type ReadPaginationStep,
  fuzzySimilar,
  loopTierFor,
  normalizeThinking,
  signaturesMatch,
  type StepSignature,
} from "./loop-signature.ts";

// Content-block builders mirroring pi's AssistantMessage.content shapes
// ((TextContent | ThinkingContent | ToolCall)[]).
const think = (t: string, redacted = false) => ({
  type: "thinking",
  thinking: t,
  ...(redacted ? { redacted: true } : {}),
});
const call = (name: string, args: Record<string, unknown> = {}) => ({
  type: "toolCall",
  id: "1",
  name,
  arguments: args,
});
const text = (t: string) => ({ type: "text", text: t });

// Two steps that differ ONLY in lightly-paraphrased thinking (char-bigram
// Jaccard ≈ 0.89 ≥ threshold) — the small-model rewording the detector must
// survive.
const A1 = buildStepSignature([
  think("Let me check the file"),
  call("read", { path: "a" }),
]);
const A2 = buildStepSignature([
  think("Let me check that file"),
  call("read", { path: "a" }),
]);
// A-B rhythm for period-2 tests.
const B1 = buildStepSignature([
  think("Now let me write the fix"),
  call("write", { path: "b" }),
]);
const B2 = buildStepSignature([
  think("Now let me write that fix"),
  call("write", { path: "b" }),
]);

describe("normalizeThinking", () => {
  it("lowercases, collapses whitespace, trims", () => {
    expect(normalizeThinking("Let's   SEE\n\tthe file  ")).toBe(
      "let's see the file",
    );
  });
  it("empty stays empty", () => {
    expect(normalizeThinking("   \n\t ")).toBe("");
  });
});

describe("buildStepSignature", () => {
  it("multi-call turns are order-insensitive (sorted entries)", () => {
    const s1 = buildStepSignature([
      think("t"),
      call("b_tool", {}),
      call("a_tool", {}),
    ]);
    const s2 = buildStepSignature([
      think("t"),
      call("a_tool", {}),
      call("b_tool", {}),
    ]);
    expect(s1.calls).not.toBe("");
    expect(s1.calls).toBe(s2.calls);
  });

  it("argument key order does not change the call identity", () => {
    const s1 = buildStepSignature([call("read", { b: 2, a: 1 })]);
    const s2 = buildStepSignature([call("read", { a: 1, b: 2 })]);
    expect(s1.calls).toBe(s2.calls);
  });

  it("different arguments DO change the call identity", () => {
    const s1 = buildStepSignature([call("read", { path: "a" })]);
    const s2 = buildStepSignature([call("read", { path: "b" })]);
    expect(s1.calls).not.toBe(s2.calls);
  });

  it("different tool names DO change the call identity", () => {
    const s1 = buildStepSignature([call("read", { path: "a" })]);
    const s2 = buildStepSignature([call("write", { path: "a" })]);
    expect(s1.calls).not.toBe(s2.calls);
  });

  it("a redacted thinking block is an opaque flag, never visible text", () => {
    const s = buildStepSignature([
      think("top secret payload", true),
      call("read", { path: "a" }),
    ]);
    expect(s.redacted).toBe(true);
    expect(s.thinking).toBe("");
  });

  it("normalizes visible thinking for fuzzy comparison", () => {
    const s = buildStepSignature([think("Let's   SEE\nthe file")]);
    expect(s.thinking).toBe("let's see the file");
    expect(s.redacted).toBe(false);
  });

  it("text-only steps carry normalized text and no calls", () => {
    const s = buildStepSignature([text("Alright,   moving on")]);
    expect(s.text).toBe("alright, moving on");
    expect(s.calls).toBe("");
    expect(s.thinking).toBe("");
  });

  it("empty content yields an all-empty signature", () => {
    const s = buildStepSignature([]);
    expect(s).toEqual({ thinking: "", redacted: false, calls: "", text: "" });
  });

  it("non-array / unexpected shapes are defensive (all-empty)", () => {
    expect(buildStepSignature(null)).toEqual({
      thinking: "",
      redacted: false,
      calls: "",
      text: "",
    });
    // A toolCall block with no name/arguments degrades to "" + {} — still a
    // well-formed (empty) signature, never a throw.
    expect(
      buildStepSignature([42, null, { type: "toolCall" } as unknown]).calls,
    ).toBe('""\u0000{}');
  });
});

describe("fuzzySimilar (char-bigram Jaccard)", () => {
  it("identical strings match (Jaccard 1.0)", () => {
    expect(fuzzySimilar("same text", "same text")).toBe(true);
  });

  it("both empty match", () => {
    expect(fuzzySimilar("", "")).toBe(true);
  });

  it("one-sided empty never matches", () => {
    expect(fuzzySimilar("", "some text")).toBe(false);
    expect(fuzzySimilar("some text", "")).toBe(false);
  });

  // Pinned Jaccard arithmetic (verified): bigram set of a is 19 distinct
  // bigrams (ab..st), of b is 18 (ab..qr + rx); 17 shared, union 20.
  const atThreshold = ["abcdefghijklmnopqrst", "abcdefghijklmnopqrx"]; // 17/20 = 0.85
  const justBelow = ["abcdefghijklmnopqrst", "abcdefghijklmnopqrxyz"]; // 17/22 ≈ 0.773
  const above = ["abcdefghijklmnopqrst", "abcdefghijklmnopqrstx"]; // 19/20 = 0.95

  it("AT the threshold (0.85) matches (≥ semantics)", () => {
    expect(LOOP_FUZZY_THRESHOLD).toBe(0.85);
    expect(fuzzySimilar(atThreshold[0], atThreshold[1])).toBe(true);
  });

  it("BELOW the threshold (≈0.77) does not match", () => {
    expect(fuzzySimilar(justBelow[0], justBelow[1])).toBe(false);
  });

  it("ABOVE the threshold (0.95) matches", () => {
    expect(fuzzySimilar(above[0], above[1])).toBe(true);
  });

  it("light paraphrasing matches, heavy rewording does not", () => {
    // ≈0.89 — the small-model rewording the detector exists for.
    expect(
      fuzzySimilar("let me check the file", "let me check that file"),
    ).toBe(true);
    // ≈0.81 — a genuinely different intent; must NOT match.
    expect(
      fuzzySimilar("let me check the file", "let me check the other file"),
    ).toBe(false);
  });

  it("handles large inputs without materializing a bigram matrix", () => {
    // Exercise a long, varied UTF-16 input as well as the identical-string
    // fast path. The final-character edit leaves the Jaccard score above the
    // existing threshold; a disjoint repeated alphabet must not match.
    const large = Array.from({ length: 250_000 }, (_, i) =>
      String.fromCharCode(32 + ((i * 73) % 90)),
    ).join("");
    const near = `${large.slice(0, -1)}!`;
    expect(fuzzySimilar(large, large)).toBe(true);
    expect(fuzzySimilar(large, near)).toBe(true);
    expect(fuzzySimilar(large, "z".repeat(large.length))).toBe(false);
  });
});

describe("signaturesMatch", () => {
  it("paraphrased thinking + identical calls matches", () => {
    expect(signaturesMatch(A1, A2)).toBe(true);
  });

  it("identical thinking + identical calls matches", () => {
    expect(signaturesMatch(A1, A1)).toBe(true);
  });

  it("similar thinking + DIFFERENT arguments never matches (the key FP guard)", () => {
    const differentArgs = buildStepSignature([
      think("Let me check the file"),
      call("read", { path: "b" }),
    ]);
    expect(signaturesMatch(A1, differentArgs)).toBe(false);
  });

  it("different tool names never match", () => {
    const otherTool = buildStepSignature([
      think("Let me check that file"),
      call("bash", { path: "a" }),
    ]);
    expect(signaturesMatch(A1, otherTool)).toBe(false);
  });

  it("thinking below the threshold does not match", () => {
    const reworded = buildStepSignature([
      think("Let me check the other file"),
      call("read", { path: "a" }),
    ]);
    expect(signaturesMatch(A1, reworded)).toBe(false);
  });

  it("redacted vs visible thinking never matches", () => {
    const redacted = buildStepSignature([
      think("payload", true),
      call("read", { path: "a" }),
    ]);
    expect(signaturesMatch(A1, redacted)).toBe(false);
  });

  it("redacted matches redacted (the opaque flag matches only itself)", () => {
    const redacted = buildStepSignature([
      think("payload", true),
      call("read", { path: "a" }),
    ]);
    const redacted2 = buildStepSignature([
      think("entirely different payload", true),
      call("read", { path: "a" }),
    ]);
    expect(signaturesMatch(redacted, redacted2)).toBe(true);
  });

  it("no-thinking steps match when the calls are identical", () => {
    const bare1 = buildStepSignature([call("read", { path: "a" })]);
    const bare2 = buildStepSignature([call("read", { path: "a" })]);
    expect(signaturesMatch(bare1, bare2)).toBe(true);
  });

  it("text parts: similar text matches, dissimilar text does not", () => {
    // ≈0.88 ≥ threshold — a light rewording of the same narration.
    const t1 = buildStepSignature([text("Alright, moving on then")]);
    const t2 = buildStepSignature([text("alright, moving on then now")]);
    const t3 = buildStepSignature([text("Completely different narration")]);
    expect(signaturesMatch(t1, t2)).toBe(true);
    expect(signaturesMatch(t1, t3)).toBe(false);
  });

  it("one-sided text never matches (text is exact-empty otherwise)", () => {
    // A step with a text part and a step without one are different step
    // shapes even when the calls part is identical (empty here).
    const withText = buildStepSignature([
      text("Alright, moving on then"),
      call("read", { path: "a" }),
    ]);
    const noText = buildStepSignature([call("read", { path: "a" })]);
    expect(signaturesMatch(withText, noText)).toBe(false);
    expect(signaturesMatch(noText, withText)).toBe(false);
  });
});

describe("detectLoop", () => {
  const sig = (o: Partial<StepSignature>): StepSignature => ({
    thinking: "",
    redacted: false,
    calls: "",
    text: "",
    ...o,
  });

  it("p=1: the same step twice in a row fires", () => {
    expect(detectLoop([A1, A1])).toBe(1);
  });

  it("p=1: paraphrased thinking still fires (fuzzy)", () => {
    expect(detectLoop([A1, A2])).toBe(1);
  });

  it("p=2: A-B-A-B over the last 4 fires", () => {
    expect(detectLoop([A1, B1, A2, B2])).toBe(2);
  });

  it("p=2: paraphrased repetitions still fire", () => {
    expect(detectLoop([A1, B1, A1, B1])).toBe(2);
  });

  it("single repetition (A-B-A, 3 entries) does NOT fire — ≥2 full repetitions required", () => {
    expect(detectLoop([A1, B1, A2])).toBeNull();
  });

  it("fewer than 2 entries never fires", () => {
    expect(detectLoop([])).toBeNull();
    expect(detectLoop([A1])).toBeNull();
  });

  it("two different steps do not fire", () => {
    expect(detectLoop([A1, B1])).toBeNull();
  });

  it("p=1 has precedence over p=2 (AAAA ⇒ 1, not 2)", () => {
    expect(detectLoop([A1, A1, A1, A1])).toBe(1);
  });

  it("a step with different arguments breaks the loop (no FP on legit retries)", () => {
    const differentArgs = buildStepSignature([
      think("Let me check the file"),
      call("read", { path: "b" }),
    ]);
    // A, A′ (different args), A, A — only the FINAL pair matches:
    expect(detectLoop([A1, differentArgs])).toBeNull();
    expect(detectLoop([A1, differentArgs, A1])).toBeNull();
    expect(detectLoop([A1, differentArgs, A1, A2])).toBe(1);
  });

  it("an unrelated 4-step window does not fire", () => {
    const C = sig({ calls: "c", thinking: "third step thinking" });
    const D = sig({ calls: "d", thinking: "fourth step thinking" });
    expect(detectLoop([A1, B1, C, D])).toBeNull();
  });
});

describe("detectToolCallLoop", () => {
  const repeatedCallWithDifferentThinking = (thinking: string) =>
    buildStepSignature([think(thinking), call("read", { path: "a" })]);

  it("fires when only the thinking changed but the exact call repeats", () => {
    const first = repeatedCallWithDifferentThinking(
      "Let me inspect the first file before editing anything else",
    );
    const second = repeatedCallWithDifferentThinking(
      "A completely different explanation with no useful similarity whatsoever",
    );
    expect(detectLoop([first, second])).toBeNull();
    expect(detectToolCallLoop([first, second])).toBe(1);
  });

  it("detects an A-B-A-B call rhythm despite paraphrased thinking", () => {
    const a1 = repeatedCallWithDifferentThinking("first reasoning pass");
    const a2 = repeatedCallWithDifferentThinking("second reasoning pass");
    const b1 = buildStepSignature([
      think("write reasoning one"),
      call("write", { path: "b" }),
    ]);
    const b2 = buildStepSignature([
      think("write reasoning two"),
      call("write", { path: "b" }),
    ]);
    expect(detectToolCallLoop([a1, b1, a2, b2])).toBe(2);
  });

  it("does not turn text-only steps into a tool-call loop", () => {
    const first = buildStepSignature([text("same narration")]);
    const second = buildStepSignature([text("same narration")]);
    expect(detectToolCallLoop([first, second])).toBeNull();
  });

  it("does not match different arguments", () => {
    const first = buildStepSignature([call("read", { path: "a" })]);
    const second = buildStepSignature([call("read", { path: "b" })]);
    expect(detectToolCallLoop([first, second])).toBeNull();
  });
});

describe("detectReadPaginationLoop", () => {
  const readStep = (path = "a", offset = 1, limit = 100): ReadPaginationStep =>
    buildReadPaginationStep(
      buildStepSignature([call("read", { path, offset, limit })]),
    );
  const editStep = (path = "a"): ReadPaginationStep =>
    buildReadPaginationStep(buildStepSignature([call("edit", { path })]));
  const emptyStep = (): ReadPaginationStep => ({ reads: [], edited: false });

  it("fires when the same path and offset are read four times with changing limits", () => {
    const steps = [100, 130, 160, 190].map((limit) => readStep("a", 1, limit));
    expect(LOOP_READ_REPETITIONS).toBe(4);
    expect(detectReadPaginationLoop(steps)).toBe(true);
  });

  it("does not mistake forward pagination for a loop", () => {
    const steps = [1, 101, 201, 301].map((offset) =>
      readStep("a", offset, 100),
    );
    expect(detectReadPaginationLoop(steps)).toBe(false);
  });

  it("does not match different paths", () => {
    const steps = ["a", "b", "c", "d"].map((path) => readStep(path));
    expect(detectReadPaginationLoop(steps)).toBe(false);
  });

  it("starts a fresh active segment after a file edit", () => {
    const steps = [
      readStep("a", 1, 100),
      readStep("a", 1, 120),
      editStep("a"),
      readStep("a", 1, 140),
      readStep("a", 1, 160),
    ];
    expect(detectReadPaginationLoop(steps)).toBe(false);
    steps.push(readStep("a", 1, 180), readStep("a", 1, 200));
    expect(detectReadPaginationLoop(steps)).toBe(true);
  });

  it("expires occurrences outside the bounded window", () => {
    const steps: ReadPaginationStep[] = [readStep("a")];
    for (let i = 1; i < LOOP_READ_WINDOW; i++) steps.push(emptyStep());
    steps.push(
      readStep("a", 1, 120),
      readStep("a", 1, 140),
      readStep("a", 1, 160),
    );
    expect(detectReadPaginationLoop(steps)).toBe(false);
    steps.push(readStep("a", 1, 180));
    expect(detectReadPaginationLoop(steps)).toBe(true);
  });

  it("does not keep firing when the current step makes no read", () => {
    const steps = [
      readStep("a"),
      readStep("a", 1, 120),
      readStep("a", 1, 140),
      readStep("a", 1, 160),
      emptyStep(),
    ];
    expect(detectReadPaginationLoop(steps)).toBe(false);
  });

  it("ignores malformed serialized call identities", () => {
    const malformed = buildReadPaginationStep({
      thinking: "",
      redacted: false,
      calls: "not-a-call",
      text: "",
    });
    expect(malformed).toEqual({ reads: [], edited: false });
    expect(
      detectReadPaginationLoop([malformed, malformed, malformed, malformed]),
    ).toBe(false);
  });
});

describe("ReadPaginationTracker", () => {
  it("matches the array detector across a large rolling window and edits", () => {
    const tracker = new ReadPaginationTracker();
    const history: ReadPaginationStep[] = [];
    for (let i = 0; i < LOOP_READ_WINDOW * 2 + 20; i++) {
      const step: ReadPaginationStep = {
        reads:
          i % 7 === 0 || i % 11 === 0 ? [`read-${i % 3}`, `read-${i % 5}`] : [],
        edited: i % 97 === 0,
      };
      tracker.push(step);
      history.push(step);
      expect(tracker.detect()).toBe(detectReadPaginationLoop(history));
    }
    tracker.reset();
    expect(tracker.detect()).toBe(false);
  });
});

describe("loopTierFor", () => {
  it("1 confirmation → steer", () => {
    expect(loopTierFor(1)).toBe("steer");
  });
  it("2 confirmations → abort", () => {
    expect(loopTierFor(2)).toBe("abort");
  });
  it("3+ confirmations → abort", () => {
    expect(loopTierFor(3)).toBe("abort");
  });
});

describe("messages", () => {
  it("tier-1 correction names the period-1 rhythm", () => {
    expect(buildLoopCorrectionMessage(1)).toContain(
      "repeated the exact same step twice in a row",
    );
  });
  it("tier-1 correction names the period-2 rhythm", () => {
    expect(buildLoopCorrectionMessage(2)).toContain("A, B, A, B");
  });
  it("both tell the model to change approach", () => {
    for (const p of [1, 2] as const) {
      expect(buildLoopCorrectionMessage(p)).toContain("Change approach");
    }
  });
  it("abort reason carries period + confirmation count for the parent", () => {
    const reason = buildLoopAbortReason(2, 2);
    expect(reason).toContain("period-2");
    expect(reason).toContain("2 times in a row");
    expect(reason).toContain("correction nudge");
  });
  it("pagination correction and abort reasons describe repeated reads", () => {
    expect(buildLoopCorrectionMessage(1, true)).toContain(
      "same file at the same offset",
    );
    expect(buildLoopAbortReason(1, 2, true)).toContain(
      "repeated reads of the same file at the same offset",
    );
  });
});
