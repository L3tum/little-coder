// Focused regression test for the idle-shutdown re-arm fix: the `lsp` and
// `read` tool_call branches must RE-ARM the 2-min all-client idle shutdown
// (previously they only cleared it, so read-only sessions — lsp queries and
// reads, no edits — kept language servers alive until session_shutdown).
// The write/edit branches must keep clearing (their diagnostics flow
// re-arms on completion). Deliberately NOT a broader LSP test suite.
import { describe, expect, it, beforeEach, vi } from "vitest";
import lspExtension, { __lspTest } from "./index.ts";

type ToolCallHandler = (
  event: { toolName: string; input: Record<string, unknown> },
  ctx: { cwd: string },
) => Promise<unknown>;

function registerLspExtension(): { toolCall: ToolCallHandler[] } {
  const toolCall: ToolCallHandler[] = [];
  const pi: any = {
    on: (event: string, handler: any) => {
      if (event === "tool_call") toolCall.push(handler as ToolCallHandler);
    },
    registerTool: vi.fn(),
    registerCommand: vi.fn(),
    registerMessageRenderer: vi.fn(),
    appendEntry: vi.fn(),
  };
  lspExtension(pi);
  expect(toolCall.length).toBeGreaterThan(0);
  return { toolCall };
}

async function fireToolCall(
  toolCall: ToolCallHandler[],
  toolName: string,
  input: Record<string, unknown>,
): Promise<void> {
  for (const handler of toolCall) {
    await handler({ toolName, input }, { cwd: "/tmp/lsp-rearm-test" });
  }
}

describe("lsp idle-shutdown re-arm on read-only tool calls", () => {
  let toolCall: ToolCallHandler[];
  const armed = (): boolean => __lspTest.isIdleShutdownArmed?.() ?? false;
  const idleMs = (): number => __lspTest.idleShutdownMs ?? 120_000;

  beforeEach(() => {
    ({ toolCall } = registerLspExtension());
    expect(armed()).toBe(false);
  });

  it("re-arms the idle shutdown on `lsp` tool calls (previously left cleared)", async () => {
    await fireToolCall(toolCall, "lsp", {});
    expect(armed()).toBe(true);
  });

  it("re-arms the idle shutdown on `read` tool calls (previously left cleared)", async () => {
    await fireToolCall(toolCall, "read", {});
    expect(armed()).toBe(true);
  });

  it("keeps write/edit clearing the timer (their diagnostics flow re-arms)", async () => {
    await fireToolCall(toolCall, "lsp", {});
    expect(armed()).toBe(true);

    await fireToolCall(toolCall, "write", {});
    expect(armed()).toBe(false);

    await fireToolCall(toolCall, "edit", {});
    expect(armed()).toBe(false);
  });

  it("re-arm resets the 2-min window (fake timers)", async () => {
    vi.useFakeTimers();
    try {
      await fireToolCall(toolCall, "lsp", {});
      await vi.advanceTimersByTimeAsync(idleMs() - 1000);
      expect(armed()).toBe(true); // first window still pending

      // A read-only call at 119 s re-arms: the window restarts from now.
      await fireToolCall(toolCall, "read", {});
      await vi.advanceTimersByTimeAsync(idleMs() - 1000);
      expect(armed()).toBe(true); // original would have fired at 120 s
    } finally {
      vi.useRealTimers();
    }
  });
});
