// /away through the PERMISSION GATE: both human-prompt paths (the bash
// gate's `ask` confirm and dangerous_tool's "Command not on the allowlist — run it?"
// select) must never open while the user is away. pass mode decides by
// policy only (`dangerous: allow` executes, anything else rejects); disable
// rejects everything. A command the user pre-approved "For this Session"
// before leaving stays executable — the session recall runs BEFORE the
// away conversion.
//
// Harness mirrors dangerous-marking.test.ts (scratch PI_CODING_AGENT_DIR,
// structural pi mock); the away stance is injected directly through
// _shared/away-state (the /away command itself is tested in the away
// extension's own suite).
vi.mock("../_shared/audio-cues.ts", () => ({
  playCue: vi.fn(),
  readAudioCluesSettings: vi.fn(() => ({})),
}));

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  readDangerousCall,
  type DangerousCallRecord,
} from "../_shared/dangerous-calls.mjs";
import {
  resetAwayState as resetAwayStateStatic,
  setAwayMode as setAwayModeStatic,
  type AwayMode,
} from "../_shared/away-state.mjs";

describe("permission-gate /away conversions", () => {
  let mod: any;
  let extension: (pi: any) => void;
  let pi: any;
  let handlers: Map<string, any[]>;
  let commands: Map<string, any>;
  let tools: Record<string, any>;
  let agentDir: string;
  let pkgRoot: string;
  let projectCwd: string;
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  const prevPkgRoot = process.env.LITTLE_CODER_PKG_ROOT;
  const prevEnv = process.env.LITTLE_CODER_BASH_ALLOW;
  const prevMode = process.env.LITTLE_CODER_PERMISSION_MODE;
  const SANDBOX_ENV_KEYS = [
    "LITTLE_CODER_SANDBOX_PYTHON",
    "LITTLE_CODER_SANDBOX_TYPESCRIPT",
    "LITTLE_CODER_SANDBOX_DANGEROUS",
  ] as const;
  const prevSandboxEnv: Record<string, string | undefined> = {};
  for (const k of SANDBOX_ENV_KEYS) prevSandboxEnv[k] = process.env[k];

  // vi.resetModules() (beforeEach) gives the re-imported extension a FRESH
  // copy of every dependency. away-state deliberately keeps its mutable
  // state on globalThis, so the static import above and the re-imported gate
  // copy share one store; re-import after the reset to exercise that path.
  let resetAwayState: typeof resetAwayStateStatic = resetAwayStateStatic;
  let setAwayMode: typeof setAwayModeStatic = setAwayModeStatic;

  function makeCtx(options: { hasUI?: boolean; sessionId?: string } = {}): any {
    const sessionId = options.sessionId ?? "away-gate-session";
    return {
      cwd: projectCwd,
      hasUI: options.hasUI ?? true,
      ui: {
        notify: vi.fn(),
        confirm: vi.fn().mockResolvedValue(true),
        select: vi.fn().mockResolvedValue("Yes"),
      },
      sessionManager: {
        getSessionId: () => sessionId,
        getCwd: () => projectCwd,
        getSessionFile: () => null,
      },
    };
  }

  async function expectMarked(
    sessionId: string,
    predicate: (rec: DangerousCallRecord) => boolean,
    label: string,
  ): Promise<DangerousCallRecord> {
    const deadline = Date.now() + 5000;
    for (;;) {
      const rec = readDangerousCall(sessionId) as DangerousCallRecord | null;
      if (rec && predicate(rec)) return rec;
      if (Date.now() > deadline)
        throw new Error(
          `dangerous-call mark not observed (${label}); last record: ${JSON.stringify(rec)}`,
        );
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  beforeEach(async () => {
    resetAwayState();
    agentDir = mkdtempSync(join(tmpdir(), "pgaway-agent-"));
    pkgRoot = mkdtempSync(join(tmpdir(), "pgaway-pkg-"));
    projectCwd = mkdtempSync(join(tmpdir(), "pgaway-cwd-"));
    process.env.PI_CODING_AGENT_DIR = agentDir;
    process.env.LITTLE_CODER_PKG_ROOT = pkgRoot;
    if (prevEnv === undefined) delete process.env.LITTLE_CODER_BASH_ALLOW;
    delete process.env.LITTLE_CODER_PERMISSION_MODE;
    for (const k of SANDBOX_ENV_KEYS) delete process.env[k];

    vi.resetModules();
    mod = await import("./index.js");
    const awayState = await import("../_shared/away-state.mjs");
    resetAwayState = awayState.resetAwayState;
    setAwayMode = awayState.setAwayMode;
    resetAwayState();
    extension = mod.default;
    mod.clearBashAllowCache();

    handlers = new Map();
    commands = new Map();
    tools = {};
    pi = {
      on: vi.fn((event: string, handler: any) => {
        handlers.set(event, [...(handlers.get(event) ?? []), handler]);
      }),
      registerCommand: vi.fn((name: string, definition: any) => {
        commands.set(name, definition);
      }),
      registerTool: vi.fn((tool: any) => {
        tools[tool.name] = tool;
      }),
      sendUserMessage: vi.fn(),
    };
  });

  afterEach(async () => {
    await mod?.drainDangerousCallWrites?.();
    resetAwayState();
    mod?.clearBashAllowCache?.();
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    if (prevPkgRoot === undefined) delete process.env.LITTLE_CODER_PKG_ROOT;
    else process.env.LITTLE_CODER_PKG_ROOT = prevPkgRoot;
    if (prevEnv === undefined) delete process.env.LITTLE_CODER_BASH_ALLOW;
    else process.env.LITTLE_CODER_BASH_ALLOW = prevEnv;
    delete process.env.LITTLE_CODER_PERMISSION_MODE;
    if (prevMode !== undefined)
      process.env.LITTLE_CODER_PERMISSION_MODE = prevMode;
    for (const k of SANDBOX_ENV_KEYS)
      if (prevSandboxEnv[k] === undefined) delete process.env[k];
      else process.env[k] = prevSandboxEnv[k];
    // The drain above settles fire-and-forget dangerous-call writes before
    // the agent directory disappears.
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(pkgRoot, { recursive: true, force: true });
    rmSync(projectCwd, { recursive: true, force: true });
  });

  function setSandbox(policies: Record<string, string>) {
    writeFileSync(
      join(agentDir, "settings.json"),
      JSON.stringify({ little_coder: { sandbox: policies } }),
    );
    mod.resetSandboxPolicyMemo?.();
  }

  async function fireBash(command: string, ctx: any) {
    const toolCall = handlers.get("tool_call")![0];
    return toolCall({ toolName: "bash", input: { command } }, ctx);
  }

  async function fireExternalRead(path: string, ctx: any) {
    const toolCall = handlers.get("tool_call")![0];
    return toolCall({ toolName: "read", input: { path } }, ctx);
  }

  async function fireDangerousTool(command: string, ctx: any) {
    return tools.dangerous_tool.execute(
      `tc-${Math.random().toString(36).slice(2)}`,
      { command },
      undefined,
      undefined,
      ctx,
    );
  }

  // ── bash gate: the `ask` prompt never opens while away ────────────────

  it("baseline (no away): the ask prompt DOES open", async () => {
    extension(pi); // stock defaults: dangerous = ask
    const ctx = makeCtx();
    ctx.ui.confirm = vi.fn().mockResolvedValue(false);
    const res = await fireBash("sleep 0", ctx);
    expect(ctx.ui.confirm).toHaveBeenCalledTimes(1);
    expect(res).toMatchObject({ block: true });
  });

  for (const mode of ["disable", "pass"] as AwayMode[]) {
    it(`away ${mode}: an ask decision blocks with the away note, no prompt`, async () => {
      extension(pi);
      setAwayMode("away-gate-session", mode);
      const ctx = makeCtx();
      const res = await fireBash("sleep 0", ctx);
      expect(ctx.ui.confirm).not.toHaveBeenCalled();
      expect(res).toMatchObject({
        block: true,
        reason: expect.stringContaining("/away"),
      });
      if (mode === "disable") expect(res.reason).toContain("/away disable");
      await expectMarked(
        "away-gate-session",
        (r) => r.lastDecision === "denied",
        `away-${mode}-bash`,
      );
    });
  }

  it("away modes suppress the external-workspace ask without opening a confirm", async () => {
    extension(pi);
    const workspaceCommand = commands.get("workspace-permissions")!.handler;
    const ctx = makeCtx();
    await workspaceCommand("ask", ctx);
    // /tmp itself is an allowed read root; the parent root is outside both
    // the workspace and the default /tmp exemption.
    const outside = join(tmpdir(), "..", `pgaway-away-external-${Date.now()}`);

    for (const mode of ["pass", "disable"] as AwayMode[]) {
      setAwayMode("away-gate-session", mode);
      const result = await fireExternalRead(outside, ctx);
      expect(result).toMatchObject({
        block: true,
        reason: expect.stringContaining("/away"),
      });
    }
    expect(ctx.ui.confirm).not.toHaveBeenCalled();
  });

  it("away pass + `dangerous: allow`: bash keeps its ordinary auto-allow", async () => {
    extension(pi);
    setSandbox({ dangerous: "allow" });
    setAwayMode("away-gate-session", "pass");
    const ctx = makeCtx();
    expect(await fireBash("sleep 0", ctx)).toBeUndefined();
    expect(ctx.ui.confirm).not.toHaveBeenCalled();
    await expectMarked(
      "away-gate-session",
      (r) => r.lastDecision === "auto-allowed",
      "away-pass-allow-bash",
    );
  });

  it("away disable + `dangerous: allow`: bash keeps its ordinary auto-allow too", async () => {
    // disable gates the INTERACTIVE surface (prompts + dangerous_tool);
    // the policy's pre-approval is not interactive and stays intact —
    // otherwise /away disable would be a sandbox policy override, which
    // is /sandbox's job, not the away extension's.
    extension(pi);
    setSandbox({ dangerous: "allow" });
    setAwayMode("away-gate-session", "disable");
    const ctx = makeCtx();
    expect(await fireBash("sleep 0", ctx)).toBeUndefined();
    expect(ctx.ui.confirm).not.toHaveBeenCalled();
  });

  // ── dangerous_tool: the select never opens while away ─────────────────

  it("baseline (no away): dangerous_tool DOES prompt", async () => {
    extension(pi);
    const ctx = makeCtx();
    ctx.ui.select = vi.fn().mockResolvedValue("No");
    const res = await fireDangerousTool("echo dt-baseline", ctx);
    expect(ctx.ui.select).toHaveBeenCalledTimes(1);
    expect(res).toMatchObject({ isError: true });
  });

  for (const mode of ["disable", "pass"] as AwayMode[]) {
    it(`away ${mode} + dangerous=ask: dangerous_tool rejects without prompting`, async () => {
      extension(pi);
      setAwayMode("away-gate-session", mode);
      const ctx = makeCtx();
      const res = await fireDangerousTool("echo dt-denied", ctx);
      expect(ctx.ui.select).not.toHaveBeenCalled();
      expect(res).toMatchObject({ isError: true });
      const text = res.content[0].text as string;
      expect(text).toContain("/away");
      if (mode === "disable") expect(text).toContain("/away disable");
      await expectMarked(
        "away-gate-session",
        (r) => r.lastDecision === "denied",
        `away-${mode}-dangerous`,
      );
    });
  }

  it("away disable + dangerous=allow: dangerous_tool still rejects (hard mode)", async () => {
    extension(pi);
    setSandbox({ dangerous: "allow" });
    setAwayMode("away-gate-session", "disable");
    const ctx = makeCtx();
    const res = await fireDangerousTool("echo dt-disable-allow", ctx);
    expect(ctx.ui.select).not.toHaveBeenCalled();
    expect(res).toMatchObject({ isError: true });
    expect(res.content[0].text).toContain("/away disable");
  });

  it("away pass + dangerous=allow: dangerous_tool executes un-prompted", async () => {
    extension(pi);
    setSandbox({ dangerous: "allow" });
    setAwayMode("away-gate-session", "pass");
    const ctx = makeCtx();
    const res = await fireDangerousTool("echo dt-away-exec", ctx);
    expect(ctx.ui.select).not.toHaveBeenCalled();
    expect(res).not.toMatchObject({ isError: true });
    expect(res.content[0].text).toContain("dt-away-exec");
    await expectMarked(
      "away-gate-session",
      (r) => r.lastDecision === "auto-allowed",
      "away-pass-dangerous-exec",
    );
  });

  it("away pass enforces python/typescript scope policies for every segment", async () => {
    extension(pi);
    setSandbox({ dangerous: "allow", python: "ask", typescript: "deny" });
    setAwayMode("away-gate-session", "pass");
    for (const command of [
      "python3 -c 'print(1)'",
      "tsc --version",
      "echo ok && python3 -c 'print(1)'",
    ]) {
      const ctx = makeCtx();
      const res = await fireDangerousTool(command, ctx);
      expect(ctx.ui.select, command).not.toHaveBeenCalled();
      expect(res, command).toMatchObject({ isError: true });
      expect(res.content[0].text, command).toContain("/away");
    }
  });

  it("away pass still executes python/typescript when their scopes allow", async () => {
    extension(pi);
    setSandbox({ dangerous: "allow", python: "allow", typescript: "allow" });
    setAwayMode("away-gate-session", "pass");
    for (const command of ["python3 -c 'print(1)'", "tsc --version"]) {
      const ctx = makeCtx();
      const res = await fireDangerousTool(command, ctx);
      expect(ctx.ui.select, command).not.toHaveBeenCalled();
      expect(res, command).not.toMatchObject({ isError: true });
    }
  });

  it("away pass does not recall a python approval after its scope becomes ask", async () => {
    extension(pi);
    setSandbox({ dangerous: "allow", python: "ask" });
    const ctx = makeCtx();
    const command = "python3 -c 'print(1)'";
    ctx.ui.select = vi.fn().mockResolvedValue("For this Session");
    const first = await fireDangerousTool(command, ctx);
    expect(first).not.toMatchObject({ isError: true });

    setAwayMode("away-gate-session", "pass");
    ctx.ui.select = vi.fn().mockResolvedValue(null);
    const recalled = await fireDangerousTool(command, ctx);
    expect(ctx.ui.select).not.toHaveBeenCalled();
    expect(recalled).toMatchObject({ isError: true });
    expect(recalled.content[0].text).toContain("/away");
  });

  it('a pre-departure "For this Session" approval still runs while away', async () => {
    extension(pi); // dangerous = ask (default)
    const ctx = makeCtx();
    // Before leaving: approve once "For this Session".
    ctx.ui.select = vi.fn().mockResolvedValue("For this Session");
    const first = await fireDangerousTool("echo dt-recalled", ctx);
    expect(first.content[0].text).toContain("dt-recalled");

    // Away now: the same command recalls (recall precedes the away
    // conversion — an explicit user pre-approval outranks the stance).
    setAwayMode("away-gate-session", "disable");
    ctx.ui.select = vi.fn();
    const second = await fireDangerousTool("echo dt-recalled", ctx);
    expect(ctx.ui.select).not.toHaveBeenCalled();
    expect(second.content[0].text).toContain("dt-recalled");

    // A DIFFERENT command is not recalled and gets the away rejection.
    const third = await fireDangerousTool("echo dt-other", ctx);
    expect(third).toMatchObject({ isError: true });
    expect(third.content[0].text).toContain("/away disable");
  });
});
