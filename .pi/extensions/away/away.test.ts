// /away — the away extension: the command records the per-session stance;
// the tool_call gate turns that stance into notes in place of the two
// human-facing tools (ask_user, plannotator_submit_plan). The dangerous
// prompt channel is converted where the prompts live (permission-gate —
// see permission-gate/away-mode.test.ts).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import away from "../away/index.ts";
import { createMockPi } from "../_shared/test-mock";
import {
  advisorIsConfigured,
  getAwayMode,
  resetAwayState,
  setAdvisorConfiguredProbe,
  setAwayMode,
} from "../_shared/away-state.mjs";

describe("/away extension", () => {
  let handlers: Record<string, ((...args: unknown[]) => unknown)[]> = {};
  let mockPi: ReturnType<typeof createMockPi>["pi"];

  const SESSION = "away-test-session";

  function makeCtx(): any {
    return {
      cwd: process.cwd(),
      hasUI: true,
      ui: { notify: vi.fn() },
      sessionManager: { getSessionId: () => SESSION },
    };
  }

  /** The /away command handler registered by the extension. */
  function awayCommand(): (args: string, ctx: any) => Promise<void> {
    const calls = (mockPi.registerCommand as any).mock.calls;
    const entry = calls.find((c: any[]) => c[0] === "away");
    expect(entry, "/away command registered").toBeTruthy();
    return entry[1].handler;
  }

  beforeEach(() => {
    resetAwayState();
    const mock = createMockPi();
    handlers = mock.handlers;
    mockPi = mock.pi;
  });

  afterEach(() => resetAwayState());

  // ── the command ───────────────────────────────────────────────────────

  it("bare /away sets the default pass mode", async () => {
    away(mockPi as any);
    await awayCommand()("", makeCtx());
    expect(getAwayMode(SESSION)).toBe("pass");
  });

  it("accepts disable / pass; off clears; unknown args warn and change nothing", async () => {
    away(mockPi as any);
    const cmd = awayCommand();
    const ctx = makeCtx();

    await cmd("disable", ctx);
    expect(getAwayMode(SESSION)).toBe("disable");
    await cmd("pass", ctx);
    expect(getAwayMode(SESSION)).toBe("pass");
    await cmd("OFF", ctx); // case-insensitive
    expect(getAwayMode(SESSION)).toBeNull();

    await cmd("aggressive", ctx); // garbage: warn, keep the old state
    expect(getAwayMode(SESSION)).toBeNull();
    await cmd("disable", ctx);
    await cmd("banana", ctx);
    expect(getAwayMode(SESSION)).toBe("disable");
    const warnings = (ctx.ui.notify as any).mock.calls.filter(
      ([, level]: any[]) => level === "warning",
    );
    expect(warnings.length).toBeGreaterThanOrEqual(2);
  });

  it("status reports the stance without changing it", async () => {
    away(mockPi as any);
    const cmd = awayCommand();
    const ctx = makeCtx();
    await cmd("status", ctx);
    expect(getAwayMode(SESSION)).toBeNull();
    setAwayMode(SESSION, "disable");
    await cmd("status", ctx);
    expect(getAwayMode(SESSION)).toBe("disable");
  });

  it("session_shutdown forgets the stance", async () => {
    away(mockPi as any);
    setAwayMode(SESSION, "pass");
    const shutdown = handlers.session_shutdown?.[0];
    expect(shutdown).toBeTruthy();
    await shutdown({}, makeCtx());
    expect(getAwayMode(SESSION)).toBeNull();
  });

  // ── the tool_call gate ────────────────────────────────────────────────

  async function gate(toolName: string, ctx = makeCtx()) {
    const handler = handlers.tool_call[0];
    return await handler({ toolName }, ctx);
  }

  it("interactive tools pass through while away mode is off", async () => {
    away(mockPi as any);
    expect(await gate("ask_user")).toBeUndefined();
    expect(await gate("plannotator_submit_plan")).toBeUndefined();
    expect(await gate("bash")).toBeUndefined();
  });

  it("disable blocks both tools with the away note", async () => {
    away(mockPi as any);
    setAwayMode(SESSION, "disable");
    const ask = await gate("ask_user");
    expect(ask).toEqual({
      block: true,
      reason: expect.stringContaining("/away disable"),
    });
    const plan = await gate("plannotator_submit_plan");
    expect(plan).toEqual({
      block: true,
      reason: expect.stringContaining("plannotator_submit_plan is unavailable"),
    });
  });

  it("pass blocks both tools with the decide-yourself note", async () => {
    away(mockPi as any);
    setAwayMode(SESSION, "pass");
    const ask = (await gate("ask_user")) as any;
    expect(ask.block).toBe(true);
    expect(ask.reason).toContain("decide by yourself");
    const plan = (await gate("plannotator_submit_plan")) as any;
    expect(plan.block).toBe(true);
    expect(plan.reason).toContain("self-approved");
  });

  it("the ask_advisor hint rides the advisor probe", async () => {
    away(mockPi as any);
    setAwayMode(SESSION, "pass");
    expect(advisorIsConfigured()).toBe(false);
    expect((await gate("ask_user")) as any).not.toContain("ask_advisor");
    setAdvisorConfiguredProbe(() => true);
    expect(((await gate("ask_user")) as any).reason).toContain("ask_advisor");
    expect(((await gate("plannotator_submit_plan")) as any).reason).toContain(
      "ask_advisor",
    );
  });

  it("non-interactive tools are never touched", async () => {
    away(mockPi as any);
    setAwayMode(SESSION, "disable");
    for (const name of ["bash", "read", "edit", "ask_advisor", "subagent"])
      expect(await gate(name)).toBeUndefined();
  });

  it("per-session: another session's stance does not gate this one", async () => {
    away(mockPi as any);
    setAwayMode("some-other-session", "disable");
    expect(await gate("ask_user")).toBeUndefined();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });
});
