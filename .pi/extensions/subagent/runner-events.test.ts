import { describe, expect, it, vi } from "vitest";
import {
  getResultSummaryText,
  processPiAbortJsonLine,
  processPiEvent,
  processPiJsonLine,
} from "../_shared/delegation/runner-events.js";
import { emptyUsage, type SingleResult } from "../_shared/delegation/types.ts";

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

  it("marks agent_settled as the early completion signal", () => {
    const result = runningResult();

    expect(processPiEvent({ type: "agent_settled" }, result)).toBe(false);
    expect(result.sawAgentSettled).toBe(true);
    // Keep the existing semantic-completion normalization intact even if a
    // stream delivers the settled event without a separate agent_end line.
    expect(result.sawAgentEnd).toBe(true);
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

describe("assistant message dedupe (raw-JSON signature)", () => {
  it("counts the same message ONCE across message_end + turn_end + agent_end lines", () => {
    // The child emits the same assistant message object in up to THREE
    // different event lines (pi-agent-core's agent-loop.js: message_end,
    // then turn_end with the same `message`, then agent_end whose
    // `messages` array includes it). Dedupe is over the message's raw
    // JSON — NOT the raw line (the lines differ) — so all three lines
    // must collapse to one counted message.
    const result = runningResult();
    const message = {
      role: "assistant",
      model: "test-model",
      content: [{ type: "text", text: "hello" }],
      usage: { input: 5, output: 7 },
    };

    expect(
      processPiJsonLine(
        JSON.stringify({ type: "message_end", message }),
        result,
      ),
    ).toBe(true);
    expect(
      processPiJsonLine(
        JSON.stringify({ type: "turn_end", message, toolResults: [] }),
        result,
      ),
    ).toBe(false); // same message bytes, different wrapper line
    expect(
      processPiJsonLine(
        JSON.stringify({ type: "agent_end", messages: [message] }),
        result,
      ),
    ).toBe(false); // same message bytes inside the array

    expect(result.messages).toHaveLength(1);
    // No double-counting of turns/tokens from the re-emitted lines.
    expect(result.usage.turns).toBe(1);
    expect(result.usage.input).toBe(5);
    expect(result.usage.output).toBe(7);
  });

  it("reuses signatures for reused large finalization payloads", () => {
    const result = runningResult();
    const message = {
      role: "assistant",
      content: [{ type: "text", text: "payload" }],
      usage: { input: 1, output: 1 },
    };
    const stringify = vi.spyOn(JSON, "stringify");
    try {
      processPiEvent({ type: "message_end", message }, result);
      processPiEvent({ type: "turn_end", message }, result);
      processPiEvent({ type: "agent_end", messages: [message] }, result);
      const messageSerializations = stringify.mock.calls.filter(
        ([value]) => value === message,
      );
      expect(messageSerializations).toHaveLength(1);
      expect(result.messages).toHaveLength(1);
      expect(result.usage.turns).toBe(1);
    } finally {
      stringify.mockRestore();
    }
  });

  it("counts distinct messages separately (same text, different content)", () => {
    const result = runningResult();
    const m1 = {
      role: "assistant",
      content: [{ type: "text", text: "first" }],
      usage: { input: 1, output: 1 },
    };
    const m2 = {
      role: "assistant",
      content: [{ type: "text", text: "second" }],
      usage: { input: 2, output: 2 },
    };
    expect(
      processPiJsonLine(
        JSON.stringify({ type: "message_end", message: m1 }),
        result,
      ),
    ).toBe(true);
    expect(
      processPiJsonLine(
        JSON.stringify({ type: "message_end", message: m2 }),
        result,
      ),
    ).toBe(true);
    expect(result.messages).toHaveLength(2);
    expect(result.usage.turns).toBe(2);
  });
});

describe("getResultSummaryText", () => {
  it("returns the final assistant text for a successful result", () => {
    const r: SingleResult = {
      ...runningResult(),
      exitCode: 0,
      messages: [
        {
          role: "assistant",
          content: [{ type: "text", text: "all good" }],
        } as any,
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
        } as any,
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

describe("stderr abort side channel", () => {
  it("accepts only explicit child abort records", () => {
    const result = runningResult();

    expect(
      processPiAbortJsonLine(
        JSON.stringify({
          type: "tool_timeout_abort",
          reason: "  tool call bash timed out  ",
        }),
        result,
      ),
    ).toBe(false);
    expect(result.toolTimeoutAbortReason).toBe("tool call bash timed out");

    // Ordinary stderr diagnostics and ordinary Pi events must not be
    // interpreted as child lifecycle events.
    expect(processPiAbortJsonLine("not json", result)).toBe(false);
    expect(
      processPiAbortJsonLine(
        JSON.stringify({ type: "totally_unknown_type" }),
        result,
      ),
    ).toBe(false);
    expect(
      processPiAbortJsonLine(
        JSON.stringify({
          type: "message_end",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "no" }],
          },
        }),
        result,
      ),
    ).toBe(false);
    expect(result.messages).toHaveLength(0);
  });

  it("supports every child abort reason type", () => {
    const result = runningResult();
    for (const [type, key] of [
      ["loop_guard_abort", "loopAbortReason"],
      ["tool_timeout_abort", "toolTimeoutAbortReason"],
      ["turn_cap_abort", "turnCapAbortReason"],
    ] as const) {
      processPiAbortJsonLine(
        JSON.stringify({ type, reason: " reason " }),
        result,
      );
      expect(result[key]).toBe("reason");
    }
  });
});

describe("turn_cap_abort", () => {
  it("stores a trimmed reason for the runner's authoritative abort path", () => {
    const result = runningResult();
    const changed = processPiEvent(
      { type: "turn_cap_abort", reason: "  turn limit (500) reached  " },
      result,
    );
    expect(changed).toBe(false);
    expect(result.turnCapAbortReason).toBe("turn limit (500) reached");
  });

  it("ignores blank and non-string reasons", () => {
    const result = runningResult();
    processPiEvent({ type: "turn_cap_abort", reason: "   " }, result);
    processPiEvent({ type: "turn_cap_abort", reason: 42 }, result);
    expect(result.turnCapAbortReason).toBeUndefined();
  });
});

describe("assistant model metadata (real model beats the configured seed)", () => {
  it("replaces the runner's configured-model seed with the child's reported model", () => {
    // The runner seeds result.model with the configured/spawned model so
    // the running display shows it immediately; once the child reports its
    // own model, that real value wins.
    const result = runningResult();
    result.model = "spawned-model";
    processPiEvent(
      {
        type: "message_end",
        message: {
          role: "assistant",
          model: "actual-model",
          content: [{ type: "text", text: "hi" }],
        },
      },
      result,
    );
    expect(result.model).toBe("actual-model");
  });

  it("keeps the seed while no assistant message has reported a model", () => {
    const result = runningResult();
    result.model = "spawned-model";
    processPiEvent(
      { type: "tool_result", toolCallId: "t1", content: [] },
      result,
    );
    expect(result.model).toBe("spawned-model");
  });

  it("records the reported model when no seed was set", () => {
    const result = runningResult();
    processPiEvent(
      {
        type: "message_end",
        message: {
          role: "assistant",
          model: "first-report",
          content: [{ type: "text", text: "hi" }],
        },
      },
      result,
    );
    expect(result.model).toBe("first-report");
  });
});
