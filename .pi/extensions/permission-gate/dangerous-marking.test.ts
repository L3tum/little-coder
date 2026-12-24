// Dangerous-call FLAGGING tests: every dangerous-scope bash invocation
// must mark the session in the shared store (_shared/dangerous-calls.mjs)
// — whatever the outcome: prompt-approved, auto-allowed (session recall
// or the `dangerous: allow` policy), or denied/blocked. Harness mirrors
// factory.test.ts (scratch PI_CODING_AGENT_DIR, structural pi mock); the
// marks land in $PI_CODING_AGENT_DIR/little-coder-dangerous-calls.json,
// read back through the shared module.
//
// Marking is fire-and-forget by design (never on the command execution
// path), so assertions use a bounded poll (expectMarked) instead of a
// synchronous read.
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

describe("permission-gate dangerous-call flagging", () => {
  let mod: any;
  let extension: (pi: any) => void;
  let pi: any;
  let handlers: Map<string, any[]>;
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

  function makeCtx(options: { hasUI?: boolean; sessionId?: string } = {}): any {
    const sessionId = options.sessionId ?? "session-1";
    return {
      cwd: projectCwd,
      hasUI: options.hasUI ?? true,
      ui: {
        notify: vi.fn(),
        confirm: vi.fn().mockResolvedValue(false),
        select: vi.fn().mockResolvedValue(null),
      },
      sessionManager: {
        getSessionId: () => sessionId,
        getCwd: () => projectCwd,
        getSessionFile: () => null,
      },
    };
  }

  async function fireToolCall(toolCall: any, command: string, ctx: any) {
    return toolCall({ toolName: "bash", input: { command } }, ctx);
  }

  /** Bounded poll for the fire-and-forget mark (the write is a locked
   *  read-modify-write completing in ~ms; the cap keeps a genuine failure
   *  a fast, loud test failure instead of a hang). */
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

  /** Assert NO mark ever lands for the session (safe-path silence): give
   *  any in-flight fire-and-forget write a generous window first. */
  async function expectSilence(sessionId: string): Promise<void> {
    await new Promise((r) => setTimeout(r, 150));
    expect(readDangerousCall(sessionId)).toBeNull();
  }

  beforeEach(async () => {
    agentDir = mkdtempSync(join(tmpdir(), "pgd-agent-"));
    pkgRoot = mkdtempSync(join(tmpdir(), "pgd-pkg-"));
    projectCwd = mkdtempSync(join(tmpdir(), "pgd-cwd-"));
    process.env.PI_CODING_AGENT_DIR = agentDir;
    process.env.LITTLE_CODER_PKG_ROOT = pkgRoot;
    if (prevEnv === undefined) delete process.env.LITTLE_CODER_BASH_ALLOW;
    delete process.env.LITTLE_CODER_PERMISSION_MODE;
    for (const k of SANDBOX_ENV_KEYS) delete process.env[k];

    vi.resetModules();
    mod = await import("./index.js");
    extension = mod.default;
    mod.clearBashAllowCache();

    handlers = new Map();
    tools = {};
    pi = {
      on: vi.fn((event: string, handler: any) => {
        handlers.set(event, [...(handlers.get(event) ?? []), handler]);
      }),
      registerCommand: vi.fn(),
      registerTool: vi.fn((tool: any) => {
        tools[tool.name] = tool;
      }),
      sendUserMessage: vi.fn(),
    };
  });

  afterEach(() => {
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
    // maxRetries: fire-and-forget dangerous-call store writes (the gate
    // flags dangerous scopes in $PI_CODING_AGENT_DIR) can land mid-cleanup;
    // Node retries the transient ENOTEMPTY/EBUSY instead of failing the test.
    rmSync(agentDir, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 30,
    });
    rmSync(pkgRoot, { recursive: true, force: true });
    rmSync(projectCwd, { recursive: true, force: true });
  });

  function setSandbox(policies: Record<string, string>) {
    writeFileSync(
      join(agentDir, "settings.json"),
      JSON.stringify({ little_coder: { sandbox: policies } }),
    );
  }

  // ── policy 'ask' — the interactive prompt (Yes / No / no UI) ──────────

  it("ask APPROVED marks the session 'approved' and lets the call through", async () => {
    extension(pi); // stock defaults: dangerous = ask
    const ctx = makeCtx();
    ctx.ui.confirm = vi.fn().mockResolvedValue(true);
    const toolCall = handlers.get("tool_call")![0];

    expect(await fireToolCall(toolCall, "sleep 0", ctx)).toBeUndefined();
    const rec = await expectMarked(
      "session-1",
      (r) => r.count >= 1,
      "ask-approved",
    );
    expect(rec).toMatchObject({
      count: 1,
      lastCommand: "sleep 0",
      lastDecision: "approved",
    });
  });

  it("ask DENIED marks the session 'denied' (blocked)", async () => {
    extension(pi);
    const ctx = makeCtx(); // confirm fails closed (false)
    const toolCall = handlers.get("tool_call")![0];

    const res = await fireToolCall(toolCall, "rm -rf /", ctx);
    expect(res).toMatchObject({ block: true });
    const rec = await expectMarked(
      "session-1",
      (r) => r.count >= 1,
      "ask-denied",
    );
    expect(rec).toMatchObject({
      count: 1,
      lastCommand: "rm -rf /",
      lastDecision: "denied",
    });
  });

  it("ask WITHOUT UI (headless auto-deny) marks the session 'denied'", async () => {
    extension(pi);
    const ctx = makeCtx({ hasUI: false });
    const toolCall = handlers.get("tool_call")![0];

    const res = await fireToolCall(toolCall, "rm -rf /tmp/x", ctx);
    expect(res).toMatchObject({ block: true });
    const rec = await expectMarked(
      "session-1",
      (r) => r.count >= 1,
      "ask-no-ui",
    );
    expect(rec.lastDecision).toBe("denied");
  });

  // ── policy 'dangerous: allow' — auto-allow without prompting ──────────

  it("policy 'dangerous: allow' marks the session 'auto-allowed' (no prompt)", async () => {
    setSandbox({ dangerous: "allow" });
    extension(pi);
    const ctx = makeCtx();
    const toolCall = handlers.get("tool_call")![0];

    expect(await fireToolCall(toolCall, "sleep 0", ctx)).toBeUndefined();
    // No prompt happened: the dangerous command ran un-prompted.
    expect(ctx.ui.confirm).not.toHaveBeenCalled();
    const rec = await expectMarked(
      "session-1",
      (r) => r.count >= 1,
      "policy-allow",
    );
    expect(rec).toMatchObject({
      lastCommand: "sleep 0",
      lastDecision: "auto-allowed",
    });
  });

  // ── policy 'dangerous: deny' — blocked outright ────────────────────────

  it("policy 'dangerous: deny' marks the session 'denied'", async () => {
    setSandbox({ dangerous: "deny" });
    extension(pi);
    const ctx = makeCtx();
    const toolCall = handlers.get("tool_call")![0];

    const res = await fireToolCall(toolCall, "rm -rf /", ctx);
    expect(res).toMatchObject({ block: true });
    const rec = await expectMarked(
      "session-1",
      (r) => r.count >= 1,
      "policy-deny",
    );
    expect(rec).toMatchObject({
      lastCommand: "rm -rf /",
      lastDecision: "denied",
    });
    expect(ctx.ui.confirm).not.toHaveBeenCalled(); // deny never prompts
  });

  // ── the dangerous_tool path: approval, session-recall, denial ─────────

  it("dangerous_tool: Yes marks 'approved', No marks 'denied'", async () => {
    setSandbox({ dangerous: "deny" }); // keep the bash gate out of the way
    extension(pi);
    const ctx = makeCtx();
    ctx.ui.select = vi.fn().mockResolvedValue("Yes");
    await tools.dangerous_tool.execute(
      "dt-1",
      { command: "sleep 0" },
      undefined,
      undefined,
      ctx,
    );
    let rec = await expectMarked(
      "session-1",
      (r) => r.lastDecision === "approved",
      "dt-yes",
    );
    expect(rec.count).toBe(1);

    ctx.ui.select = vi.fn().mockResolvedValue("No");
    const denied = await tools.dangerous_tool.execute(
      "dt-2",
      { command: "rm -rf /" },
      undefined,
      undefined,
      ctx,
    );
    expect(denied.isError).toBeTruthy();
    rec = await expectMarked(
      "session-1",
      (r) => r.lastDecision === "denied",
      "dt-no",
    );
    expect(rec.count).toBe(2); // SAME session record, accumulating
  });

  it("dangerous_tool session-recall marks 'auto-allowed'", async () => {
    setSandbox({ dangerous: "deny" });
    extension(pi);
    const ctx = makeCtx();
    // First call: "For this Session" approval (stores + runs once).
    ctx.ui.select = vi.fn().mockResolvedValue("For this Session");
    const res: any = await tools.dangerous_tool.execute(
      "dt-fts",
      { command: "sleep 0" },
      undefined,
      undefined,
      ctx,
    );
    expect(res.isError).toBeFalsy();
    await expectMarked(
      "session-1",
      (r) => r.lastDecision === "approved",
      "dt-for-this-session",
    );
    // Second call, same command: the RECALL path (no prompt — a failing
    // select mock would prove any prompt attempt).
    ctx.ui.select = vi.fn().mockResolvedValue(null);
    await tools.dangerous_tool.execute(
      "dt-recall",
      { command: "sleep 0" },
      undefined,
      undefined,
      ctx,
    );
    const rec = await expectMarked(
      "session-1",
      (r) => r.lastDecision === "auto-allowed",
      "dt-recall",
    );
    expect(rec.count).toBe(2);
    expect(ctx.ui.select).not.toHaveBeenCalled(); // recall never re-prompts
  });

  it("dangerous_tool headless marks 'denied' (command not executed)", async () => {
    extension(pi);
    const ctx = makeCtx({ hasUI: false });
    const res: any = await tools.dangerous_tool.execute(
      "dt-headless",
      { command: "rm -rf /" },
      undefined,
      undefined,
      ctx,
    );
    expect(res.isError).toBeTruthy();
    const rec = await expectMarked(
      "session-1",
      (r) => r.count >= 1,
      "dt-headless",
    );
    expect(rec.lastDecision).toBe("denied");
  });

  // ── silence: safe calls, non-dangerous asks, accept-all ───────────────

  it("allowlist-safe bash never marks the session", async () => {
    extension(pi);
    const ctx = makeCtx();
    const toolCall = handlers.get("tool_call")![0];
    expect(await fireToolCall(toolCall, "ls -la", ctx)).toBeUndefined();
    await expectSilence("session-1");
  });

  it("a python-scope 'ask' approval is NOT a dangerous-scope mark", async () => {
    setSandbox({ python: "ask", dangerous: "allow" });
    extension(pi);
    const ctx = makeCtx();
    ctx.ui.confirm = vi.fn().mockResolvedValue(true);
    const toolCall = handlers.get("tool_call")![0];

    expect(
      await fireToolCall(toolCall, "python3 ./script.py", ctx),
    ).toBeUndefined();
    await new Promise((r) => setTimeout(r, 150));
    // The dangerous-scope store stays empty even though a prompt fired
    // (python scope ≠ dangerous scope) — and confirm DID fire.
    expect(ctx.ui.confirm).toHaveBeenCalled();
    expect(readDangerousCall("session-1")).toBeNull();
  });

  it("accept-all mode: no classification, no flagging", async () => {
    process.env.LITTLE_CODER_PERMISSION_MODE = "accept-all";
    extension(pi);
    const ctx = makeCtx();
    const toolCall = handlers.get("tool_call")![0];
    expect(await fireToolCall(toolCall, "rm -rf /", ctx)).toBeUndefined();
    await expectSilence("session-1");
  });

  it("marks accumulate per session across outcomes and commands", async () => {
    extension(pi); // dangerous = ask
    const ctx = makeCtx();
    ctx.ui.confirm = vi.fn().mockResolvedValue(false);
    const toolCall = handlers.get("tool_call")![0];
    await fireToolCall(toolCall, "rm a", ctx);
    await fireToolCall(toolCall, "rm b", ctx);
    await fireToolCall(toolCall, "ls", ctx); // safe: no mark
    ctx.ui.confirm = vi.fn().mockResolvedValue(true);
    await fireToolCall(toolCall, "rm c", ctx);
    const rec = await expectMarked(
      "session-1",
      (r) => r.count >= 3,
      "accumulate",
    );
    // ORDER-INSENSITIVE BY CONTRACT: the marks are fire-and-forget (see
    // markDangerousCall in index.ts — `void recordDangerousCall(...)`), so
    // the shared lock makes them ATOMIC but never ORDERED: three unlocked
    // calls can land as a→b→c or c→a→b. Asserting the arrival order made
    // this test flaky; what is guaranteed is the commutative truth — the
    // multiset of marks — plus that lastCommand/lastDecision describe the
    // SAME (whichever) last-applied write, because one mutate sets both.
    expect(rec.count).toBe(3);
    expect([...rec.recent.map((x) => x.command)].sort()).toEqual([
      "rm a",
      "rm b",
      "rm c",
    ]);
    expect([...rec.recent.map((x) => x.decision)].sort()).toEqual([
      "approved",
      "denied",
      "denied",
    ]);
    expect(["rm a", "rm b", "rm c"]).toContain(rec.lastCommand);
    expect(["approved", "denied"]).toContain(rec.lastDecision);
    // Pair consistency (the only "approved" mark in this test is `rm c`).
    expect(rec.lastDecision).toBe(
      rec.lastCommand === "rm c" ? "approved" : "denied",
    );
  });

  it("manual mode blocks a dangerous call AND marks it 'denied'", async () => {
    process.env.LITTLE_CODER_PERMISSION_MODE = "manual";
    extension(pi);
    const ctx = makeCtx();
    const toolCall = handlers.get("tool_call")![0];
    const res = await fireToolCall(toolCall, "sleep 0", ctx);
    expect(res).toMatchObject({ block: true });
    const rec = await expectMarked(
      "session-1",
      (r) => r.count >= 1,
      "manual-mode",
    );
    expect(rec.lastDecision).toBe("denied");
    // A pre-approved command still passes silently in manual mode.
    expect(await fireToolCall(toolCall, "ls", ctx)).toBeUndefined();
  });
});
