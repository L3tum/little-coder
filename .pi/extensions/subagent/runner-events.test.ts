import { describe, expect, it } from "vitest";
import { getResultSummaryText, processPiEvent } from "./runner-events.js";
import { emptyUsage, type SingleResult } from "./types.ts";

function runningResult(): SingleResult {
  return {
    agent: "helper",
    agentSource: "user",
    task: "task",
    exitCode: -1,
    messages: [],
    stderr: "",
    usage: emptyUsage(),
  };
}

describe("subagent runner events", () => {
  it("does NOT treat turn_end as a terminal child-run event", () => {
    // turn_end fires after each model turn, but the agent may still be
    // running (tool calls between turns). Only agent_end should signal
    // that the agent has fully finished.
    const result = runningResult() as SingleResult & { sawAgentEnd?: boolean };

    const changed = processPiEvent(
      {
        type: "turn_end",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "done" }],
        },
      },
      result,
    );

    expect(changed).toBe(true);
    expect(result.sawAgentEnd).toBeUndefined(); // NOT set by turn_end
    expect(result.messages).toHaveLength(1);
  });

  it("treats agent_end as a terminal child-run event", () => {
    const result = runningResult() as SingleResult & { sawAgentEnd?: boolean };

    const changed = processPiEvent(
      {
        type: "agent_end",
        messages: [
          {
            role: "assistant",
            content: [{ type: "text", text: "final output" }],
          },
        ],
      },
      result,
    );

    expect(changed).toBe(true);
    expect(result.sawAgentEnd).toBe(true); // set by agent_end
    expect(result.messages).toHaveLength(1);
  });
});

describe("getResultSummaryText", () => {
  it("returns the final assistant text for a successful result", () => {
    const r: SingleResult = {
      ...runningResult(),
      exitCode: 0,
      messages: [
        { role: "assistant", content: [{ type: "text", text: "all good" }] },
      ],
    };
    expect(getResultSummaryText(r)).toBe("all good");
  });

  it("leads with the ACTUAL error for an error result, keeping stale partial output only as context", () => {
    // Regression: before the fix, a child that died on a remote error
    // after writing "The bash tool isn't available..." reported THAT text
    // as its summary, hiding the real error entirely.
    const r: SingleResult = {
      ...runningResult(),
      exitCode: 0,
      sawAgentEnd: true,
      stopReason: "error",
      errorMessage: "400 status code (no body)",
      messages: [
        {
          role: "assistant",
          content: [
            {
              type: "text",
              text: "The bash tool isn't available in this environment",
            },
          ],
        },
      ],
    };
    const summary = getResultSummaryText(r);
    expect(summary).toContain("400 status code (no body)");
    expect(summary).toContain("Partial output before failure:");
    expect(summary).toContain("The bash tool isn't available");
    expect(summary.indexOf("400 status code (no body)" as string)).toBeLessThan(
      summary.indexOf("The bash tool isn't available" as string),
    );
  });

  it("uses stderr when an error result has no errorMessage", () => {
    const r: SingleResult = {
      ...runningResult(),
      exitCode: 1,
      stopReason: "error",
      stderr: "spawn pi ENOENT",
    };
    expect(getResultSummaryText(r)).toBe("spawn pi ENOENT");
  });

  it("returns '(no output)' for a clean result with no assistant text", () => {
    const r: SingleResult = { ...runningResult(), exitCode: 0 };
    expect(getResultSummaryText(r)).toBe("(no output)");
  });
});

describe("loop_guard_abort", () => {
  it("stores a non-blank string reason on the result", () => {
    const result = runningResult() as SingleResult & {
      loopAbortReason?: string;
    };
    const changed = processPiEvent(
      {
        type: "loop_guard_abort",
        reason: "  loop detected: repeated the same step twice  ",
      },
      result,
    );
    expect(changed).toBe(false); // not an assistant message — no dedupe entry
    expect(result.loopAbortReason).toBe(
      "loop detected: repeated the same step twice",
    );
  });

  it("ignores a blank reason", () => {
    const result = runningResult() as SingleResult & {
      loopAbortReason?: string;
    };
    processPiEvent({ type: "loop_guard_abort", reason: "   " }, result);
    expect(result.loopAbortReason).toBeUndefined();
  });

  it("ignores a non-string reason (defensive)", () => {
    const result = runningResult() as SingleResult & {
      loopAbortReason?: string;
    };
    processPiEvent(
      { type: "loop_guard_abort", reason: 42 },
      result as SingleResult,
    );
    expect(result.loopAbortReason).toBeUndefined();
  });

  it("unknown event types still return false and touch nothing", () => {
    const result = runningResult() as SingleResult & {
      loopAbortReason?: string;
    };
    const changed = processPiEvent(
      { type: "totally_unknown_type" },
      result as SingleResult,
    );
    expect(changed).toBe(false);
    expect(result.loopAbortReason).toBeUndefined();
    expect(result.messages).toHaveLength(0);
  });
});

describe("tool_timeout_abort", () => {
  it("stores a non-blank string reason on the result", () => {
    const result = runningResult();
    const changed = processPiEvent(
      {
        type: "tool_timeout_abort",
        reason:
          '  tool call "bash" ran longer than the 30-minute tool-call timeout  ',
      },
      result,
    );
    expect(changed).toBe(false); // not an assistant message — no dedupe entry
    expect(result.toolTimeoutAbortReason).toBe(
      'tool call "bash" ran longer than the 30-minute tool-call timeout',
    );
  });

  it("ignores a blank reason", () => {
    const result = runningResult();
    processPiEvent({ type: "tool_timeout_abort", reason: "   " }, result);
    expect(result.toolTimeoutAbortReason).toBeUndefined();
  });

  it("ignores a non-string reason (defensive)", () => {
    const result = runningResult();
    processPiEvent(
      { type: "tool_timeout_abort", reason: 42 },
      result as SingleResult,
    );
    expect(result.toolTimeoutAbortReason).toBeUndefined();
  });

  it("coexists with loop_abort without clobbering", () => {
    const result = runningResult();
    processPiEvent(
      { type: "loop_guard_abort", reason: "loop detected: x" },
      result,
    );
    processPiEvent(
      { type: "tool_timeout_abort", reason: "tool call x timed out" },
      result,
    );
    expect(result.loopAbortReason).toBe("loop detected: x");
    expect(result.toolTimeoutAbortReason).toBe("tool call x timed out");
  });
});
