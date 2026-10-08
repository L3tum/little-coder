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

function registerLspExtension(): {
  toolCall: ToolCallHandler[];
  handlers: Record<string, ((...args: any[]) => Promise<unknown>)[]>;
} {
  const handlers: Record<string, ((...args: any[]) => Promise<unknown>)[]> = {};
  const pi: any = {
    on: (event: string, handler: any) => {
      (handlers[event] ??= []).push(handler);
    },
    registerTool: vi.fn(),
    registerCommand: vi.fn(),
    registerMessageRenderer: vi.fn(),
    appendEntry: vi.fn(),
  };
  lspExtension(pi);
  const toolCall = (handlers["tool_call"] ?? []) as ToolCallHandler[];
  expect(toolCall.length).toBeGreaterThan(0);
  return { toolCall, handlers };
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

describe("lsp idle-shutdown shuttingDown latch reset on session_start", () => {
  // Regression: session_shutdown (/new, /resume, /reload — all in-process)
  // set the module-level `shuttingDown` latch but nothing ever cleared it,
  // so after the first in-process session switch the idle-shutdown timer
  // callback early-returned forever and tsserver chains lived until the TUI
  // process exited.
  let toolCall: ToolCallHandler[];
  let handlers: Record<string, ((...args: any[]) => Promise<unknown>)[]>;
  let fired = 0;

  const sessionCtx = {
    cwd: "/tmp/lsp-latch-test",
    hasUI: false,
    sessionManager: { getBranch: () => [] },
  };

  const fire = (event: string) =>
    Promise.all(
      (handlers[event] ?? []).map((h) =>
        event === "session_start"
          ? h({ type: "session_start", reason: "reload" }, sessionCtx)
          : h({ type: event, reason: "reload" }),
      ),
    );

  const armed = (): boolean => __lspTest.isIdleShutdownArmed?.() ?? false;
  const idleMs = (): number => __lspTest.idleShutdownMs ?? 120_000;
  const isShuttingDown = (): boolean => __lspTest.isShuttingDown?.() ?? false;

  beforeEach(() => {
    fired = 0;
    ({ toolCall, handlers } = registerLspExtension());
    __lspTest.onIdleShutdownFired?.(() => {
      fired++;
    });
  });

  it("session_shutdown latches; the next session_start clears it", async () => {
    await fire("session_start");
    expect(isShuttingDown()).toBe(false);

    await fire("session_shutdown");
    expect(isShuttingDown()).toBe(true);

    // In-process /new: the next session starts in the SAME process.
    await fire("session_start");
    expect(isShuttingDown()).toBe(false);
  });

  it("idle shutdown actually fires after an in-process session switch", async () => {
    vi.useFakeTimers();
    try {
      await fire("session_start"); // startup
      await fire("session_shutdown"); // first /new tears the old session down
      await fire("session_start"); // ...new session starts in-process

      // Read-only activity in the new session re-arms the idle shutdown.
      await fireToolCall(toolCall, "read", {});
      expect(armed()).toBe(true);

      await vi.advanceTimersByTimeAsync(idleMs());
      // Without the fix the timer callback early-returns on the latched
      // `shuttingDown` flag and the servers never get shut down (fired === 0).
      expect(fired).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("idle shutdown still fires on a plain startup (no session switch)", async () => {
    vi.useFakeTimers();
    try {
      await fire("session_start");
      await fireToolCall(toolCall, "read", {});
      expect(armed()).toBe(true);

      await vi.advanceTimersByTimeAsync(idleMs());
      expect(fired).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
