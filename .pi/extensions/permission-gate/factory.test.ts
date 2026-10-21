import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// Shared human-wait marker (per-process, file-backed): the dangerous_tool
// prompt must leave no stale wait behind, and the marker is the seam the
// tool-timeout / concurrency extensions react to.
import { readHumanWaits } from "../_shared/human-wait.mjs";

// Audio is never allowed to touch real terminals/sound devices in tests:
// the bell + attention cue is asserted on the mocked playCue instead.
vi.mock("../audio-clues/index.ts", () => ({
  playCue: vi.fn(),
  readAudioCluesSettings: vi.fn(() => ({})),
}));
import * as audio from "../audio-clues/index.ts";

// Factory-level tests: invoke the default export with a fake
// ExtensionAPI and drive the registered commands/handlers end-to-end.
// Modeled on token-limit-guard/index.test.ts' harness. No mocks of pi are
// needed: trust comes from a real trust.json in the scratch
// PI_CODING_AGENT_DIR and write-guard's normalizeWritePath is pure.
//
// /workspace-permissions policy-arg writes are hermetic here: the config
// path is derived from getAgentDir() ($PI_CODING_AGENT_DIR), which the
// harness points at the scratch agentDir (F1/F3).
describe("permission-gate factory (extension registration + handlers)", () => {
  let mod: any;
  let extension: (pi: any) => void;
  let pi: any;
  let handlers: Map<string, any[]>;
  let commands: Record<string, any>;
  let tools: Record<string, any>;
  let agentDir: string;
  let pkgRoot: string;
  let projectCwd: string;
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  const prevPkgRoot = process.env.LITTLE_CODER_PKG_ROOT;
  const prevEnv = process.env.LITTLE_CODER_BASH_ALLOW;
  // Hermetic sandbox policies: the tests assert the stock defaults, so any
  // outer LITTLE_CODER_SANDBOX_* (e.g. a CI run with =allow) must not leak
  // in — snapshotted here, deleted in beforeEach, restored in afterEach.
  const SANDBOX_ENV_KEYS = [
    "LITTLE_CODER_SANDBOX_PYTHON",
    "LITTLE_CODER_SANDBOX_TYPESCRIPT",
    "LITTLE_CODER_SANDBOX_DANGEROUS",
  ] as const;
  const prevSandboxEnv: Record<string, string | undefined> = {};
  for (const k of SANDBOX_ENV_KEYS) prevSandboxEnv[k] = process.env[k];

  // Minimal structural mock: callable + the vitest mock surface the tests
  // touch (`.mock.calls`, `mockClear()`, `mockResolvedValue()`) — a vitest
  // `vi.fn()` satisfies it (no vitest Mock generic needed). Annotated so
  // the test-only `ctx.mode = "tui"` (and friends) pass the LSP/typecheck.
  type TestFn = {
    (...args: any[]): any;
    mock: { calls: unknown[][] };
    mockClear: () => void;
    mockResolvedValue: (value: any) => any;
  };

  function makeCtx(
    options: {
      hasUI?: boolean;
      messages?: string[];
      sessionId?: string;
    } = {},
  ): {
    cwd: string;
    hasUI: boolean;
    mode?: string;
    ui: { notify: TestFn; confirm: TestFn; select: TestFn };
    sessionManager: {
      getSessionId: () => string;
      getCwd: () => string;
      getSessionFile: () => null;
    };
  } {
    const messages = options.messages ?? [];
    const sessionId = options.sessionId ?? "session-1";
    return {
      cwd: projectCwd,
      hasUI: options.hasUI ?? true,
      ui: {
        notify: vi.fn((message: string) => messages.push(message)),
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

  beforeEach(async () => {
    agentDir = mkdtempSync(join(tmpdir(), "pgf-agent-"));
    pkgRoot = mkdtempSync(join(tmpdir(), "pgf-pkg-")); // empty: no shadowing
    projectCwd = mkdtempSync(join(tmpdir(), "pgf-cwd-"));
    process.env.PI_CODING_AGENT_DIR = agentDir;
    process.env.LITTLE_CODER_PKG_ROOT = pkgRoot;
    if (prevEnv === undefined) delete process.env.LITTLE_CODER_BASH_ALLOW;
    for (const k of SANDBOX_ENV_KEYS) delete process.env[k];

    vi.resetModules();
    mod = await import("./index.js");
    extension = mod.default;
    mod.clearBashAllowCache(); // belt-and-braces: fresh module state anyway

    handlers = new Map();
    commands = {};
    tools = {};
    pi = {
      on: vi.fn((event: string, handler: any) => {
        handlers.set(event, [...(handlers.get(event) ?? []), handler]);
      }),
      registerCommand: vi.fn((name: string, def: any) => {
        commands[name] = def;
      }),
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
    for (const k of SANDBOX_ENV_KEYS)
      if (prevSandboxEnv[k] === undefined) delete process.env[k];
      else process.env[k] = prevSandboxEnv[k];
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(pkgRoot, { recursive: true, force: true });
    rmSync(projectCwd, { recursive: true, force: true });
  });

  it("registers the five commands, the dangerous_tool tool, and the session/tool handlers", () => {
    extension(pi);
    expect(Object.keys(commands).sort()).toEqual([
      "allow",
      "deny",
      "sandbox",
      "sandbox-session",
      "workspace-permissions",
    ]);
    expect(Object.keys(tools).sort()).toEqual(["dangerous_tool"]);
    expect(handlers.get("session_start")).toHaveLength(1);
    expect(handlers.get("session_shutdown")).toHaveLength(1);
    expect(handlers.get("tool_call")).toHaveLength(1);
  });

  it("tool_call auto mode: blocks non-whitelisted bash, passes builtin ls", async () => {
    // dangerous: deny (the pre-ask default) — the out-of-box behavior is
    // now 'ask', which is covered in the sandbox describe below.
    writeFileSync(
      join(agentDir, "settings.json"),
      JSON.stringify({ little_coder: { sandbox: { dangerous: "deny" } } }),
    );
    extension(pi);
    const ctx = makeCtx();
    const toolCall = handlers.get("tool_call")![0];

    const blocked = await fireToolCall(toolCall, "rm -rf /", ctx);
    expect(blocked).toMatchObject({ block: true });
    expect(blocked.reason).toContain("bash whitelist");

    const allowed = await fireToolCall(toolCall, "ls -la", ctx);
    expect(allowed).toBeUndefined(); // no block
  });

  it("the repo-scoped notice fires once and survives a /deny reload", async () => {
    extension(pi);
    const messages: string[] = [];
    const ctx = makeCtx({ messages });
    const toolCall = handlers.get("tool_call")![0];
    const repoNotices = () =>
      messages.filter((m) => m.includes("repo-scoped prefix")).length;

    // Allow a prefix via the command handler (post-write reload, flags false).
    await commands.allow.handler("make test", ctx);
    // First bash tool_call: the one-time repo notice fires.
    await fireToolCall(toolCall, "ls", ctx);
    expect(repoNotices()).toBe(1);

    // /deny of a prefix NOT in the repo list: nothing removed, but the
    // post-write reload must PRESERVE repoNotified — the repo prefix
    // is still active, so the notice must not fire a second time.
    await commands.deny.handler("npm ci", ctx);
    await fireToolCall(toolCall, "ls", ctx);
    expect(repoNotices()).toBe(1);
  });

  it("negative: the notice does NOT fire for non-bash tool calls", async () => {
    extension(pi);
    const messages: string[] = [];
    const ctx = makeCtx({ messages });
    const toolCall = handlers.get("tool_call")![0];
    const notices = () =>
      messages.filter((m) => m.includes("allowlist")).length;

    // Allow a repo prefix, then call a NON-bash tool: the allowlist
    // notices concern shell commands, so a read tool call must not fire
    // them.
    await commands.allow.handler("make test", ctx);
    await toolCall({ toolName: "read", input: { path: "./README.md" } }, ctx);
    expect(notices()).toBe(0);

    // The same repo prefix still fires exactly once on the next BASH call.
    await fireToolCall(toolCall, "ls", ctx);
    expect(
      messages.filter((m) => m.includes("repo-scoped prefix")).length,
    ).toBe(1);
  });

  it("negative: the notice does NOT fire in accept-all mode (gate inactive)", async () => {
    extension(pi);
    const messages: string[] = [];
    const ctx = makeCtx({ messages });
    const toolCall = handlers.get("tool_call")![0];
    process.env.LITTLE_CODER_PERMISSION_MODE = "accept-all";
    try {
      await commands.allow.handler("make test", ctx);
      await fireToolCall(toolCall, "ls", ctx);
      expect(messages.filter((m) => m.includes("allowlist"))).toHaveLength(0);
    } finally {
      delete process.env.LITTLE_CODER_PERMISSION_MODE;
    }
  });

  it("the notice names the active prefixes (first 6, then a count)", async () => {
    extension(pi);
    const messages: string[] = [];
    const ctx = makeCtx({ messages });
    const toolCall = handlers.get("tool_call")![0];

    // Seven /allow ops → seven repo-scoped prefixes (appended per call).
    for (let i = 0; i < 7; i++)
      await commands.allow.handler(`cmd${i} run`, ctx);
    await fireToolCall(toolCall, "ls", ctx);
    const notice = messages.find((m) => m.includes("repo-scoped prefix"));
    expect(notice).toBeDefined();
    // The word-boundary trailing space is visible inside the quotes.
    expect(notice).toContain('"cmd0 run "');
    expect(notice).toContain('"cmd5 run "');
    expect(notice).not.toContain('"cmd6 run"');
    expect(notice).toContain("and 1 more");
  });

  it("/deny of a builtin reports nothing removed AND the surviving source", async () => {
    extension(pi);
    const messages: string[] = [];
    const ctx = makeCtx({ messages });

    await commands.deny.handler("ls", ctx);

    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain(
      "was not in this repo's allow list (nothing to remove).",
    );
    expect(messages[0]).toContain(
      "still allowed via the built-in safe prefixes",
    );
  });

  it("commands no-op without throwing when ctx.hasUI is false", async () => {
    extension(pi);
    const ctx = makeCtx({ hasUI: false });

    // /allow and /deny still run their (scratch-dir) state changes but never
    // touch ctx.ui; /workspace-permissions with a policy arg still persists
    // to the hermetic agent dir but skips the notify, and empty args just
    // return (no UI to select from).
    await expect(
      commands.allow.handler("make test", ctx),
    ).resolves.toBeUndefined();
    await expect(
      commands.deny.handler("make test", ctx),
    ).resolves.toBeUndefined();
    await expect(
      commands["workspace-permissions"].handler("deny", ctx),
    ).resolves.toBeUndefined();
    expect(readConfig().externalFilePolicy).toBe("deny");
    await expect(
      commands["workspace-permissions"].handler("", ctx),
    ).resolves.toBeUndefined();
  });

  function readConfig(): { externalFilePolicy: string } {
    return JSON.parse(
      readFileSync(
        join(agentDir, "little-coder-workspace-boundary.json"),
        "utf-8",
      ),
    );
  }

  it("F1: /workspace-permissions deny sets the policy and persists it (no picker)", async () => {
    extension(pi);
    const messages: string[] = [];
    const ctx = makeCtx({ messages });
    await commands["workspace-permissions"].handler("deny", ctx);
    expect(readConfig().externalFilePolicy).toBe("deny");
    expect(ctx.ui.select).not.toHaveBeenCalled();
    expect(messages[messages.length - 1]).toContain("policy set to 'deny'");
  });

  it("F2: /workspace-permissions accept persists, case-insensitive with trailing args", async () => {
    extension(pi);
    const messages: string[] = [];
    const ctx = makeCtx({ messages });
    // First a bogus arg falls through to the picker (mock returns null → no-op).
    await commands["workspace-permissions"].handler("bogus", ctx);
    expect(ctx.ui.select).toHaveBeenCalledTimes(1);
    expect(
      existsSync(join(agentDir, "little-coder-workspace-boundary.json")),
    ).toBe(false); // picker returned null → nothing written

    await commands["workspace-permissions"].handler("  ACCEPT --verbose ", ctx);
    expect(readConfig().externalFilePolicy).toBe("accept");
    expect(messages[messages.length - 1]).toContain("policy set to 'accept'");
  });

  it("F3: empty / whitespace args fall back to the select picker (regression)", async () => {
    extension(pi);
    const ctx = makeCtx();
    const configPath = join(agentDir, "little-coder-workspace-boundary.json");
    for (const arg of ["", "   "]) {
      await commands["workspace-permissions"].handler(arg, ctx);
    }
    expect(ctx.ui.select).toHaveBeenCalledTimes(2);
    // Picker mock returns null → nothing written.
    expect(existsSync(configPath)).toBe(false);
  });

  it("/allow handler: confirmation names the saved path; malformed settings report an error", async () => {
    extension(pi);
    const messages: string[] = [];
    const ctx = makeCtx({ messages });
    const settingsPath = join(agentDir, "settings.json");

    await commands.allow.handler("make test", ctx);
    expect(messages[messages.length - 1]).toContain(
      'Allowed "make test" for this repo',
    );
    expect(messages[messages.length - 1]).toContain(`saved to ${settingsPath}`);

    // Malformed global settings: the op fails, the file stays untouched,
    // and the handler reports the error (res.ok === false).
    writeFileSync(settingsPath, "{broken");
    const before = readFileSync(settingsPath, "utf-8");
    await commands.allow.handler("make test", ctx);
    expect(messages[messages.length - 1]).toContain("/allow failed");
    expect(messages[messages.length - 1]).toMatch(/malformed/);
    expect(readFileSync(settingsPath, "utf-8")).toBe(before);
    expect((await mod.allowBashPrefix("make test", projectCwd)).ok).toBe(false);
  });

  it("/allow --reload and /deny --reload: pure cache invalidation — notify, no settings write", async () => {
    extension(pi);
    const messages: string[] = [];
    const ctx = makeCtx({ messages });
    const settingsPath = join(agentDir, "settings.json");
    const toolCall = handlers.get("tool_call")![0];

    // First make the cache non-empty via a real /allow (writes the file),
    // then snapshot the written file.
    await commands.allow.handler("make test", ctx);
    const written = readFileSync(settingsPath, "utf-8");

    await commands.allow.handler("--reload", ctx);
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      "bash allowlist reloaded",
      "info",
    );
    // Nothing written, cache cleared, but the next tool_call re-reads the
    // settings file and the repo prefix is back.
    expect(readFileSync(settingsPath, "utf-8")).toBe(written);
    expect(mod._getBashAllowCacheKeysForTests()).toHaveLength(0);
    await fireToolCall(toolCall, "ls", ctx);
    expect(mod._getLoadedBashAllowPrefixesForTests()).toContain("make test ");

    await commands.deny.handler("--reload", ctx);
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      "bash allowlist reloaded",
      "info",
    );
    expect(readFileSync(settingsPath, "utf-8")).toBe(written);
    expect(mod._getBashAllowCacheKeysForTests()).toHaveLength(0);
  });

  it("/allow --reload is a no-op without throwing when the cache is empty", async () => {
    extension(pi);
    const ctx = makeCtx();
    await expect(
      commands.allow.handler("--reload", ctx),
    ).resolves.toBeUndefined();
    await expect(
      commands.deny.handler("--reload", ctx),
    ).resolves.toBeUndefined();
  });

  // Shared by the delete-policy and delete/write-parity blocks below.
  //
  // Must sit OUTSIDE the system tmpdir: the scratch projectCwd is
  // itself under tmpdir, so "../outside.md" would resolve back inside
  // the default-allowed-tmp exception and never consult the policy.
  // The path never needs to exist — the tool_call handler only
  // classifies (it never touches the path itself).
  const externalPath = "/etc/little-coder-factory-delete-test.md";

  async function setPolicy(policy: string) {
    // The command writes the hermetic agentDir config; the next
    // tool_call's ensureConfigLoaded() picks it up.
    await commands["workspace-permissions"].handler(policy, makeCtx());
  }

  // H1 (review): the externalFilePolicy ENFORCEMENT branch, driven through
  // the real tool_call handler with a workspace-external path — the
  // CHANGELOG claims delete honors the policy "exactly like write", and
  // a regression here (early return, stale config read) would let an
  // external delete through with no test signal.
  describe("externalFilePolicy enforcement for delete (handler level)", () => {
    it("deny: an external delete is blocked before execution", async () => {
      extension(pi);
      await setPolicy("deny");
      const toolCall = handlers.get("tool_call")![0];
      const result = await toolCall(
        { toolName: "delete", input: { path: externalPath } },
        makeCtx(),
      );
      expect(result).toMatchObject({ block: true });
      expect(result.reason).toContain("external file access");
    });

    it("ask: UI decline blocks, UI approval passes", async () => {
      extension(pi);
      await setPolicy("ask");
      const toolCall = handlers.get("tool_call")![0];

      const declined = makeCtx();
      declined.ui.confirm.mockResolvedValue(false);
      const blocked = await toolCall(
        { toolName: "delete", input: { path: externalPath } },
        declined,
      );
      expect(blocked).toMatchObject({ block: true });
      expect(blocked.reason).toContain("denied by user");
      expect(declined.ui.confirm).toHaveBeenCalled();

      const approved = makeCtx();
      approved.ui.confirm.mockResolvedValue(true);
      const passed = await toolCall(
        { toolName: "delete", input: { path: externalPath } },
        approved,
      );
      expect(passed).toBeUndefined(); // not blocked → executes
    });

    it("ask without UI: an external delete is blocked (nothing to confirm in)", async () => {
      extension(pi);
      await setPolicy("ask");
      const toolCall = handlers.get("tool_call")![0];
      const result = await toolCall(
        { toolName: "delete", input: { path: externalPath } },
        makeCtx({ hasUI: false }),
      );
      expect(result).toMatchObject({ block: true });
      expect(result.reason).toContain("no UI available");
    });

    it("accept: an external delete passes without a prompt", async () => {
      extension(pi);
      await setPolicy("accept");
      const toolCall = handlers.get("tool_call")![0];
      const ctx = makeCtx();
      const result = await toolCall(
        { toolName: "delete", input: { path: externalPath } },
        ctx,
      );
      expect(result).toBeUndefined();
      expect(ctx.ui.confirm).not.toHaveBeenCalled();
    });

    it("a workspace-internal delete never consults the policy", async () => {
      extension(pi);
      await setPolicy("deny");
      const toolCall = handlers.get("tool_call")![0];
      const result = await toolCall(
        { toolName: "delete", input: { path: "inside.md" } },
        makeCtx(),
      );
      expect(result).toBeUndefined();
    });
  });

  // Parity regression guard: delete's classification must behave EXACTLY
  // like write's (same dual path keys, /bare rewrite, tmp/skills
  // exceptions, realpath-based workspace check). The two currently share
  // one branch in getExternalWorkspaceAccess + one handler call site — if
  // that ever splits, these paired cases catch the divergence (the
  // realpath symlink-escape edge is the riskiest).
  describe("delete/write classification parity (handler level)", () => {
    async function classifyBoth(
      input: Record<string, unknown>,
    ): Promise<{ w: unknown; d: unknown }> {
      extension(pi);
      await setPolicy("deny");
      const toolCall = handlers.get("tool_call")![0];
      const [w, d] = await Promise.all([
        toolCall({ toolName: "write", input }, makeCtx()),
        toolCall({ toolName: "delete", input }, makeCtx()),
      ]);
      return { w, d };
    }

    it("an external absolute path is blocked for write AND delete", async () => {
      const { w, d } = await classifyBoth({ path: externalPath });
      expect(w).toMatchObject({ block: true });
      expect(d).toMatchObject({ block: true });
      expect((d as { reason: string }).reason).toContain(
        "external file access",
      );
      expect((w as { reason: string }).reason).toContain(
        "external file access",
      );
    });

    it("a workspace-internal path passes for both", async () => {
      const { w, d } = await classifyBoth({ path: "inside.md" });
      expect(w).toBeUndefined();
      expect(d).toBeUndefined();
    });

    it("an absolute tmpdir path outside the workspace passes for both (tmp exception)", async () => {
      const tmpFile = join(
        mkdtempSync(join(tmpdir(), "pgf-parity-tmp-")),
        "x.md",
      );
      const { w, d } = await classifyBoth({ path: tmpFile });
      expect(w).toBeUndefined();
      expect(d).toBeUndefined();
    });

    it("a symlink inside the workspace pointing outside is blocked for both (realpath edge)", async () => {
      const linkDir = mkdtempSync(join(tmpdir(), "pgf-parity-link-"));
      const link = join(linkDir, "esc.md");
      symlinkSync("/etc/hostname", link);
      try {
        const { w, d } = await classifyBoth({ path: link });
        // realpath resolves the link OUTSIDE the workspace (and outside
        // the tmpdir exception, which is realpath-based too) → external
        // for BOTH.
        expect(w).toMatchObject({ block: true });
        expect(d).toMatchObject({ block: true });
      } finally {
        rmSync(linkDir, { recursive: true, force: true });
      }
    });

    it("the file_path alias is honored identically for both", async () => {
      const { w, d } = await classifyBoth({ file_path: externalPath });
      expect(w).toMatchObject({ block: true });
      expect(d).toMatchObject({ block: true });
    });
  });

  describe("sandbox policies end-to-end (handler level)", () => {
    function writeGlobalSettings(obj: unknown): void {
      writeFileSync(join(agentDir, "settings.json"), JSON.stringify(obj));
    }

    it("auto mode: the stock default (no settings) is ask for every scope", async () => {
      // no settings file — DEFAULT_SANDBOX_POLICIES is all-ask
      extension(pi);
      const ctx = makeCtx();
      ctx.mode = "tui";
      ctx.ui.confirm = vi.fn().mockResolvedValue(true);
      const toolCall = handlers.get("tool_call")![0];
      expect(await fireToolCall(toolCall, "python3 x.py", ctx)).toBeUndefined();
      expect(await fireToolCall(toolCall, "tsc --noEmit", ctx)).toBeUndefined();
      expect(await fireToolCall(toolCall, "rm -rf /", ctx)).toBeUndefined();
      expect(ctx.ui.confirm).toHaveBeenCalledTimes(3);
      expect(ctx.ui.confirm).toHaveBeenCalledWith(
        "Dangerous Command, Execute?",
        expect.stringContaining("$ python3 x.py"),
      );
      // pre-approved builtins still run without a prompt
      expect(await fireToolCall(toolCall, "git status", ctx)).toBeUndefined();
      expect(ctx.ui.confirm).toHaveBeenCalledTimes(3);
    });

    it("auto mode: dangerous=ask prompts 'Dangerous Command, Execute?' and lets an approved command through", async () => {
      writeGlobalSettings({
        little_coder: { sandbox: { dangerous: "ask" } },
      });
      extension(pi);
      const ctx = makeCtx();
      ctx.mode = "tui";
      ctx.ui.confirm = vi.fn().mockResolvedValue(true);
      const toolCall = handlers.get("tool_call")![0];
      const res = await fireToolCall(toolCall, "rm -rf /", ctx);
      expect(res).toBeUndefined(); // not blocked → pi will execute
      expect(ctx.ui.confirm).toHaveBeenCalledTimes(1);
      expect(ctx.ui.confirm).toHaveBeenCalledWith(
        "Dangerous Command, Execute?",
        expect.stringContaining("$ rm -rf /"),
      );
    });

    it("auto mode: the ask prompt rings the same attention cue as ask_user (TUI only)", async () => {
      writeGlobalSettings({
        little_coder: { sandbox: { dangerous: "ask" } },
      });
      extension(pi);
      const ctx = makeCtx();
      ctx.mode = "tui";
      ctx.ui.confirm = vi.fn().mockResolvedValue(false);
      const toolCall = handlers.get("tool_call")![0];
      await fireToolCall(toolCall, "rm -rf /", ctx);
      expect(audio.playCue).toHaveBeenCalledWith(
        "attention",
        expect.anything(),
        ctx,
      );
      // non-TUI (e.g. headless renderers): no cue attempt
      (audio.playCue as ReturnType<typeof vi.fn>).mockClear();
      const ctx2 = makeCtx();
      ctx2.ui.confirm = vi.fn().mockResolvedValue(false);
      await fireToolCall(toolCall, "rm -rf /", ctx2);
      expect(audio.playCue).not.toHaveBeenCalled();
    });

    it("auto mode: dangerous=ask denied → blocked with a user-denied reason", async () => {
      writeGlobalSettings({
        little_coder: { sandbox: { dangerous: "ask" } },
      });
      extension(pi);
      const ctx = makeCtx(); // confirm → false by default
      const toolCall = handlers.get("tool_call")![0];
      const res = await fireToolCall(toolCall, "rm -rf /", ctx);
      expect(res).toMatchObject({ block: true });
      expect(res.reason).toContain("user denied execution");
    });

    it("auto mode: dangerous=ask with no UI → fail-closed block (no prompt possible)", async () => {
      writeGlobalSettings({
        little_coder: { sandbox: { dangerous: "ask" } },
      });
      extension(pi);
      const ctx = makeCtx({ hasUI: false });
      const toolCall = handlers.get("tool_call")![0];
      const res = await fireToolCall(toolCall, "rm -rf /", ctx);
      expect(res).toMatchObject({ block: true });
      expect(res.reason).toContain("no UI available");
    });

    it("auto mode: python=deny blocks python3 with a policy reason pointing at dangerous_tool", async () => {
      writeGlobalSettings({
        little_coder: { sandbox: { python: "deny" } },
      });
      extension(pi);
      const ctx = makeCtx();
      const toolCall = handlers.get("tool_call")![0];
      const res = await fireToolCall(toolCall, "python3 x.py", ctx);
      expect(res).toMatchObject({ block: true });
      expect(res.reason).toContain("python sandbox policy");
      expect(res.reason).toContain("dangerous_tool");
      // the rest of the safe list is untouched
      expect(await fireToolCall(toolCall, "ls", ctx)).toBeUndefined();
    });

    it("manual mode: policies never loosen the gate — ask does not prompt", async () => {
      writeGlobalSettings({
        little_coder: { sandbox: { dangerous: "ask" } },
      });
      process.env.LITTLE_CODER_PERMISSION_MODE = "manual";
      try {
        extension(pi);
        const ctx = makeCtx();
        const toolCall = handlers.get("tool_call")![0];
        const res = await fireToolCall(toolCall, "rm -rf /", ctx);
        expect(res).toMatchObject({ block: true });
        expect(res.reason).toContain("manual permission mode");
        expect(ctx.ui.confirm).not.toHaveBeenCalled();
      } finally {
        delete process.env.LITTLE_CODER_PERMISSION_MODE;
      }
    });

    it("non-default policies get a one-time transparency notice (per session)", async () => {
      writeGlobalSettings({
        little_coder: { sandbox: { typescript: "deny" } },
      });
      extension(pi);
      const ctx = makeCtx();
      const messages: string[] = [];
      ctx.ui.notify = vi.fn((m: string) => messages.push(m));
      const toolCall = handlers.get("tool_call")![0];
      await fireToolCall(toolCall, "git status", ctx);
      await fireToolCall(toolCall, "git status", ctx); // same session → no repeat
      const notices = messages.filter((m) =>
        m.includes("sandbox policies active"),
      );
      expect(notices).toHaveLength(1);
      expect(notices[0]).toContain("typescript=deny");
    });

    it("stock (default) policies stay quiet — no notice", async () => {
      extension(pi);
      const ctx = makeCtx();
      const messages: string[] = [];
      ctx.ui.notify = vi.fn((m: string) => messages.push(m));
      const toolCall = handlers.get("tool_call")![0];
      await fireToolCall(toolCall, "git status", ctx);
      expect(messages.some((m) => m.includes("sandbox policies active"))).toBe(
        false,
      );
    });
  });

  describe("/sandbox command", () => {
    it("persists the policy to the global settings file and applies it immediately", async () => {
      extension(pi);
      const ctx = makeCtx();
      await commands.sandbox.handler("python deny", ctx);
      const raw = JSON.parse(
        readFileSync(join(agentDir, "settings.json"), "utf-8"),
      );
      expect(raw.little_coder.sandbox.python).toBe("deny");
      // no reload needed: the very next bash call uses the new policy
      const toolCall = handlers.get("tool_call")![0];
      const res = await fireToolCall(toolCall, "python3 x.py", ctx);
      expect(res).toMatchObject({ block: true });
      expect(res.reason).toContain("python sandbox policy");
    });

    it("supports typescript and dangerous scopes and the allow value", async () => {
      extension(pi);
      const ctx = makeCtx();
      await commands.sandbox.handler("typescript ask", ctx);
      await commands.sandbox.handler("dangerous allow", ctx);
      const raw = JSON.parse(
        readFileSync(join(agentDir, "settings.json"), "utf-8"),
      );
      expect(raw.little_coder.sandbox).toEqual({
        typescript: "ask",
        dangerous: "allow",
      });
    });

    it("rejects unknown scopes and values with a usage error", async () => {
      extension(pi);
      const ctx = makeCtx();
      await commands.sandbox.handler("ruby allow", ctx);
      expect(ctx.ui.notify).toHaveBeenCalledWith(
        expect.stringContaining("Usage: /sandbox"),
        "error",
      );
      await commands.sandbox.handler("python sometimes", ctx);
      expect(ctx.ui.notify).toHaveBeenCalledWith(
        expect.stringContaining("Usage: /sandbox"),
        "error",
      );
      expect(existsSync(join(agentDir, "settings.json"))).toBe(false);
    });

    it("with no args, prints the effective policies and their sources", async () => {
      extension(pi);
      const ctx = makeCtx();
      await commands.sandbox.handler("", ctx);
      const shown = ctx.ui.notify.mock.calls[0]?.[0] as string;
      expect(shown).toContain("sandbox policies:");
      expect(shown).toContain("python=ask [default]");
      expect(shown).toContain("typescript=ask [default]");
      expect(shown).toContain("dangerous=ask [default]");
    });
  });

  describe("/sandbox-session: session-scoped overrides", () => {
    it("python allow (session) stops the ask prompt for the python family only", async () => {
      extension(pi);
      const ctx = makeCtx();
      ctx.mode = "tui";
      ctx.ui.confirm = vi.fn().mockResolvedValue(true);
      await commands["sandbox-session"].handler("python allow", ctx);
      const toolCall = handlers.get("tool_call")![0];
      // python family: pre-approved now — no prompt
      expect(await fireToolCall(toolCall, "python3 x.py", ctx)).toBeUndefined();
      expect(ctx.ui.confirm).not.toHaveBeenCalled();
      // dangerous scope: stock ask default still prompts
      expect(await fireToolCall(toolCall, "rm -rf /", ctx)).toBeUndefined();
      expect(ctx.ui.confirm).toHaveBeenCalledTimes(1);
      expect(ctx.ui.confirm).toHaveBeenCalledWith(
        "Dangerous Command, Execute?",
        expect.stringContaining("$ rm -rf /"),
      );
    });

    it("is NOT persisted and does not leak to other sessions", async () => {
      extension(pi);
      const ctx = makeCtx(); // session-1
      await commands["sandbox-session"].handler("python allow", ctx);
      expect(existsSync(join(agentDir, "settings.json"))).toBe(false);
      // a different session in the same process does not inherit the override
      const other = makeCtx({ sessionId: "session-2" });
      other.mode = "tui";
      other.ui.confirm = vi.fn().mockResolvedValue(true);
      const toolCall = handlers.get("tool_call")![0];
      expect(
        await fireToolCall(toolCall, "python3 x.py", other),
      ).toBeUndefined();
      expect(other.ui.confirm).toHaveBeenCalledTimes(1); // still asks
    });

    it("beats env vars for this session (session > env > settings > default)", async () => {
      process.env.LITTLE_CODER_SANDBOX_PYTHON = "deny";
      try {
        extension(pi);
        const ctx = makeCtx();
        ctx.mode = "tui";
        ctx.ui.confirm = vi.fn().mockResolvedValue(true);
        await commands["sandbox-session"].handler("python ask", ctx);
        const toolCall = handlers.get("tool_call")![0];
        // env says deny (would block) — the session override wins → prompt,
        // approved → runs
        expect(
          await fireToolCall(toolCall, "python3 x.py", ctx),
        ).toBeUndefined();
        expect(ctx.ui.confirm).toHaveBeenCalledTimes(1);
      } finally {
        delete process.env.LITTLE_CODER_SANDBOX_PYTHON;
      }
    });

    it("'default' removes one override; reset clears all", async () => {
      extension(pi);
      const ctx = makeCtx();
      ctx.mode = "tui";
      ctx.ui.confirm = vi.fn().mockResolvedValue(true);
      const toolCall = handlers.get("tool_call")![0];
      await commands["sandbox-session"].handler("python allow", ctx);
      await commands["sandbox-session"].handler("typescript allow", ctx);
      expect(await fireToolCall(toolCall, "python3 x.py", ctx)).toBeUndefined();
      expect(await fireToolCall(toolCall, "tsc --noEmit", ctx)).toBeUndefined();
      expect(ctx.ui.confirm).not.toHaveBeenCalled();
      // clear one scope → that family asks again, the other stays allowed
      await commands["sandbox-session"].handler("python default", ctx);
      ctx.ui.confirm.mockClear();
      expect(await fireToolCall(toolCall, "python3 x.py", ctx)).toBeUndefined();
      expect(ctx.ui.confirm).toHaveBeenCalledTimes(1);
      expect(await fireToolCall(toolCall, "tsc --noEmit", ctx)).toBeUndefined();
      expect(ctx.ui.confirm).toHaveBeenCalledTimes(1);
      // reset all → everything back to the stock ask default
      await commands["sandbox-session"].handler("reset", ctx);
      ctx.ui.confirm.mockClear();
      expect(await fireToolCall(toolCall, "tsc --noEmit", ctx)).toBeUndefined();
      expect(ctx.ui.confirm).toHaveBeenCalledTimes(1);
    });

    it("status: /sandbox-session reports overrides; /sandbox labels them [session]", async () => {
      extension(pi);
      const ctx = makeCtx();
      await commands["sandbox-session"].handler("python allow", ctx);
      await commands["sandbox-session"].handler("", ctx);
      let shown = ctx.ui.notify.mock.calls.at(-1)?.[0] as string;
      expect(shown).toContain("session overrides active: python=allow");
      expect(shown).toContain("python=allow [session]");
      expect(shown).toContain("typescript=ask [default]");
      await commands.sandbox.handler("", ctx);
      shown = ctx.ui.notify.mock.calls.at(-1)?.[0] as string;
      expect(shown).toContain("python=allow [session]");
      expect(shown).toContain("dangerous=ask [default]");
    });

    it("rejects bad args and never mutates on error", async () => {
      extension(pi);
      const ctx = makeCtx();
      await commands["sandbox-session"].handler("python", ctx);
      expect(ctx.ui.notify).toHaveBeenCalledWith(
        expect.stringContaining("Usage:"),
        "error",
      );
      await commands["sandbox-session"].handler("java allow", ctx);
      expect(ctx.ui.notify).toHaveBeenLastCalledWith(
        expect.stringContaining("Usage:"),
        "error",
      );
      await commands["sandbox-session"].handler("python sometimes", ctx);
      expect(ctx.ui.notify).toHaveBeenLastCalledWith(
        expect.stringContaining("Usage:"),
        "error",
      );
      await commands["sandbox-session"].handler("", ctx);
      const shown = ctx.ui.notify.mock.calls.at(-1)?.[0] as string;
      expect(shown).toContain("no session overrides");
    });

    it("session_shutdown drops the session's overrides", async () => {
      extension(pi);
      const ctx = makeCtx();
      await commands["sandbox-session"].handler("python allow", ctx);
      await handlers.get("session_shutdown")![0]({}, ctx);
      await commands["sandbox-session"].handler("", ctx);
      const shown = ctx.ui.notify.mock.calls.at(-1)?.[0] as string;
      expect(shown).toContain("no session overrides");
    });
  });

  describe("dangerous_tool", () => {
    it("approval executes the command (real shell) and returns its output", async () => {
      extension(pi);
      const ctx = makeCtx();
      ctx.ui.confirm = vi.fn().mockResolvedValue(true);
      const res: any = await tools.dangerous_tool.execute(
        "id1",
        { command: "echo sandbox-tool-ok" },
        undefined,
        undefined,
        ctx,
      );
      expect(res.isError).toBeFalsy();
      expect(res.content[0].text).toContain("sandbox-tool-ok");
      expect(ctx.ui.confirm).toHaveBeenCalledWith(
        "Dangerous Command, Execute?",
        expect.stringContaining("$ echo sandbox-tool-ok"),
      );
    });

    it("denial → error result, command not executed", async () => {
      extension(pi);
      const ctx = makeCtx(); // confirm → false
      const marker = join(projectCwd, "denied-marker.txt");
      const res: any = await tools.dangerous_tool.execute(
        "id2",
        { command: `touch ${marker}` },
        undefined,
        undefined,
        ctx,
      );
      expect(res.isError).toBe(true);
      expect(res.content[0].text).toContain("denied");
      expect(existsSync(marker)).toBe(false);
    });

    it("no UI (headless) → error result, command not executed", async () => {
      extension(pi);
      const ctx = makeCtx({ hasUI: false });
      const res: any = await tools.dangerous_tool.execute(
        "id3",
        { command: "echo should-not-run" },
        undefined,
        undefined,
        ctx,
      );
      expect(res.isError).toBe(true);
      expect(res.content[0].text).toContain("no UI available");
    });

    it("missing command → error result", async () => {
      extension(pi);
      const ctx = makeCtx();
      const res: any = await tools.dangerous_tool.execute(
        "id4",
        {},
        undefined,
        undefined,
        ctx,
      );
      expect(res.isError).toBe(true);
      expect(res.content[0].text).toContain("command is required");
    });

    it("non-zero exit → error result with the exit code", async () => {
      extension(pi);
      const ctx = makeCtx();
      ctx.ui.confirm = vi.fn().mockResolvedValue(true);
      const res: any = await tools.dangerous_tool.execute(
        "id5",
        { command: "exit 3" },
        undefined,
        undefined,
        ctx,
      );
      expect(res.isError).toBe(true);
      expect(String(res.content[0].text)).toBe(
        "Command exited with code 3",
      );
    });

    it("execution is capped by the per-call timeout (timeout:1 vs sleep 5)", async () => {
      extension(pi);
      const ctx = makeCtx();
      ctx.ui.confirm = vi.fn().mockResolvedValue(true);
      const res: any = await tools.dangerous_tool.execute(
        "id-to",
        { command: "sleep 5", timeout: 1 },
        undefined,
        undefined,
        ctx,
      );
      expect(res.isError).toBe(true);
      expect(res.content[0].text).toContain(
        "Command timed out after 1 seconds",
      );
    });

    it("invalid timeout values fail with a clear message (not exec's 'Invalid timeout')", async () => {
      extension(pi);
      const ctx = makeCtx();
      ctx.ui.confirm = vi.fn().mockResolvedValue(true);
      for (const bad of [0, -5]) {
        const res: any = await tools.dangerous_tool.execute(
          "id-badto",
          { command: "echo should-not-run", timeout: bad },
          undefined,
          undefined,
          ctx,
        );
        expect(res.isError).toBe(true);
        expect(res.content[0].text).toContain(
          "timeout must be a finite number of seconds > 0",
        );
      }
    });

    it("truncated output persists the full log to /tmp and says so", async () => {
      extension(pi);
      const ctx = makeCtx();
      ctx.ui.confirm = vi.fn().mockResolvedValue(true);
      const res: any = await tools.dangerous_tool.execute(
        "id-trunc",
        { command: "seq 1 20000" },
        undefined,
        undefined,
        ctx,
      );
      expect(res.isError).toBeFalsy();
      expect(res.details.truncation).toBeTruthy();
      expect(res.details.fullOutputPath).toBeTruthy();
      expect(existsSync(res.details.fullOutputPath)).toBe(true);
      const full = readFileSync(res.details.fullOutputPath, "utf-8");
      expect(full).toContain("20000");
      expect(res.content[0].text).toContain("Full output:");
    });

    it("empty output reports (no output)", async () => {
      extension(pi);
      const ctx = makeCtx();
      ctx.ui.confirm = vi.fn().mockResolvedValue(true);
      const res: any = await tools.dangerous_tool.execute(
        "id-empty",
        { command: "true" },
        undefined,
        undefined,
        ctx,
      );
      expect(res.isError).toBeFalsy();
      expect(res.content[0].text).toBe("(no output)");
    });

    it("PI_* session env + pi bin dir on PATH (bash-tool spawn parity)", async () => {
      extension(pi);
      const ctx = makeCtx(); // sessionManager.getSessionId() → "session-1"
      ctx.ui.confirm = vi.fn().mockResolvedValue(true);
      const res: any = await tools.dangerous_tool.execute(
        "id-env",
        { command: `echo "PI=$PI_SESSION_ID"; echo "FIRSTPATH=$(echo \"$PATH\" | cut -d: -f1)"` },
        undefined,
        undefined,
        ctx,
      );
      expect(res.isError).toBeFalsy();
      const text = res.content[0].text;
      expect(text).toContain("PI=session-1");
      expect(text).toContain(`FIRSTPATH=${join(agentDir, "bin")}`);
    });

    it("honors the user's pi-settings shellCommandPrefix (bash-tool parity)", async () => {
      mkdirSync(join(projectCwd, ".pi"), { recursive: true });
      writeFileSync(
        join(projectCwd, ".pi", "settings.json"),
        JSON.stringify({ shellCommandPrefix: "export PREFIX_MARKER=from-settings" }),
      );
      extension(pi);
      const ctx = makeCtx();
      ctx.ui.confirm = vi.fn().mockResolvedValue(true);
      const res: any = await tools.dangerous_tool.execute(
        "id-prefix",
        { command: "echo $PREFIX_MARKER" },
        undefined,
        undefined,
        ctx,
      );
      expect(res.isError).toBeFalsy();
      expect(res.content[0].text).toContain("from-settings");
    });

    it("an exec failure (bad shellPath) surfaces as a tool error (execError branch)", async () => {
      mkdirSync(join(projectCwd, ".pi"), { recursive: true });
      const settingsPath = join(projectCwd, ".pi", "settings.json");
      const previous = existsSync(settingsPath)
        ? readFileSync(settingsPath, "utf8")
        : null;
      writeFileSync(
        settingsPath,
        JSON.stringify({ shellPath: "/nonexistent/definitely-missing-shell" }),
      );
      try {
        extension(pi);
        const ctx = makeCtx();
        ctx.ui.confirm = vi.fn().mockResolvedValue(true);
        const res: any = await tools.dangerous_tool.execute(
          "id-badshell",
          { command: "echo never-runs" },
          undefined,
          undefined,
          ctx,
        );
        expect(res.isError).toBe(true);
        // the spawn failure is surfaced verbatim (ENOENT names the shell)
        expect(String(res.content[0].text)).toContain(
          "/nonexistent/definitely-missing-shell",
        );
      } finally {
        if (previous === null) rmSync(settingsPath, { force: true });
        else writeFileSync(settingsPath, previous);
      }
    });

    it("writes + clears the human-wait marker around the confirm prompt", async () => {
      extension(pi);
      const ctx = makeCtx();
      let resolveConfirm: (v: boolean) => void;
      ctx.ui.confirm = vi.fn(
        () => new Promise<boolean>((r) => { resolveConfirm = r; }),
      );
      const p = tools.dangerous_tool.execute(
        "mw-approved",
        { command: "echo hi" },
        undefined,
        undefined,
        ctx,
      );
      // while the prompt is up, the marker names this in-flight call
      await vi.waitFor(() => {
        expect(readHumanWaits()?.waitIds).toContain("mw-approved");
      });
      resolveConfirm!(true);
      await p;
      const marker = readHumanWaits();
      expect(marker === null || !marker.waitIds.includes("mw-approved")).toBe(
        true,
      );
    });

    it("clears the human-wait marker on denial too", async () => {
      extension(pi);
      const ctx = makeCtx();
      let resolveConfirm: (v: boolean) => void;
      ctx.ui.confirm = vi.fn(
        () => new Promise<boolean>((r) => { resolveConfirm = r; }),
      );
      const p = tools.dangerous_tool.execute(
        "mw-denied",
        { command: "echo hi" },
        undefined,
        undefined,
        ctx,
      );
      await vi.waitFor(() => {
        expect(readHumanWaits()?.waitIds).toContain("mw-denied");
      });
      resolveConfirm!(false);
      const res: any = await p;
      expect(res.isError).toBe(true);
      const marker = readHumanWaits();
      expect(marker === null || !marker.waitIds.includes("mw-denied")).toBe(
        true,
      );
    });
  });

  describe("sandbox per-scope resolution (regression: whole-object shadowing)", () => {
    function writeGlobalSandbox(sandbox: Record<string, string>) {
      writeFileSync(
        join(agentDir, "settings.json"),
        JSON.stringify({ little_coder: { sandbox } }),
      );
    }
    function writeProjectSandbox(sandbox: Record<string, string>) {
      mkdirSync(join(projectCwd, ".pi"), { recursive: true });
      writeFileSync(
        join(projectCwd, ".pi", "settings.json"),
        JSON.stringify({ little_coder: { sandbox } }),
      );
    }
    function trustProject() {
      writeFileSync(
        join(agentDir, "trust.json"),
        JSON.stringify({ [realpathSync(projectCwd)]: true }),
      );
    }
    async function statusLine(): Promise<string> {
      // the /sandbox status view: effective policies + per-scope sources
      const messages: string[] = [];
      const ctx = makeCtx({ messages });
      await commands.sandbox.handler("", ctx);
      return messages.find((m) => m.startsWith("sandbox policies:")) ?? "";
    }

    it("merges scopes PER SCOPE: project python + global dangerous apply independently", async () => {
      writeGlobalSandbox({ dangerous: "deny" });
      writeProjectSandbox({ python: "deny" });
      trustProject();
      extension(pi);
      const line = await statusLine();
      // the regression: the FIRST scope with a `sandbox` object used to win
      // WHOLE — the project's {python} would have shadowed the global's
      // {dangerous}, leaving dangerous at the default 'ask'.
      expect(line).toContain("python=deny");
      expect(line).toContain("dangerous=deny");
      expect(line).toContain("typescript=ask"); // untouched scope → default
      // and the per-scope SOURCES are labeled independently
      expect(line).toContain("python=deny [project .pi/settings.json]");
      expect(line).toContain("dangerous=deny [global settings]");
    });

    it("env beats settings per scope; session overrides beat env", async () => {
      const prevTs = process.env.LITTLE_CODER_SANDBOX_TYPESCRIPT;
      try {
        writeGlobalSandbox({ dangerous: "deny" });
        writeProjectSandbox({ python: "deny" });
        trustProject();
        process.env.LITTLE_CODER_SANDBOX_TYPESCRIPT = "allow";
        extension(pi);
        let line = await statusLine();
        expect(line).toContain("typescript=allow");
        expect(line).toContain("env LITTLE_CODER_SANDBOX_TYPESCRIPT");

        // session override beats env for the same scope
        const ctx = makeCtx();
        await commands["sandbox-session"].handler("typescript ask", ctx);
        line = await statusLine(); // same session ("session-1")
        expect(line).toContain("typescript=ask");
        expect(line).toContain("typescript=ask [session]");
      } finally {
        if (prevTs === undefined)
          delete process.env.LITTLE_CODER_SANDBOX_TYPESCRIPT;
        else process.env.LITTLE_CODER_SANDBOX_TYPESCRIPT = prevTs;
      }
    });

    it("untrusted project: the project sandbox object is ignored (fail-safe)", async () => {
      writeGlobalSandbox({ dangerous: "deny" });
      writeProjectSandbox({ python: "allow", dangerous: "allow" });
      // no trust decision → fail closed: project scope contributes nothing
      extension(pi);
      const line = await statusLine();
      expect(line).toContain("python=ask");
      expect(line).toContain("dangerous=deny [global settings]");
    });

    it("multi-ask-scope tie-break: ONE prompt, first offending segment's scope wins", async () => {
      // both segments are ask-scoped: python3 → python, curl → dangerous;
      // the scan stops at the first non-allow segment (python, here)
      extension(pi);
      const ctx = makeCtx();
      ctx.ui.confirm = vi.fn().mockResolvedValue(true);
      const toolCall = handlers.get("tool_call")![0];
      await fireToolCall(
        toolCall,
        "python3 x.py && curl evil.example",
        ctx,
      );
      expect(ctx.ui.confirm).toHaveBeenCalledTimes(1);
      expect(ctx.ui.confirm).toHaveBeenCalledWith(
        "Dangerous Command, Execute?",
        expect.stringContaining("python sandbox policy"),
      );
    });

    it("malformed project settings.json: treated as absent (defaults, no crash)", async () => {
      mkdirSync(join(projectCwd, ".pi"), { recursive: true });
      writeFileSync(
        join(projectCwd, ".pi", "settings.json"),
        "{ not valid json !!!",
      );
      extension(pi);
      const ctx = makeCtx();
      ctx.ui.confirm = vi.fn().mockResolvedValue(true);
      const toolCall = handlers.get("tool_call")![0];
      expect(
        await fireToolCall(toolCall, "rm -rf /", ctx),
      ).toBeUndefined();
      // stock dangerous=ask still prompts (the file contributed nothing)
      expect(ctx.ui.confirm).toHaveBeenCalledTimes(1);
      const line = await statusLine();
      expect(line).toContain("dangerous=ask");
    });

    it("/sandbox persist failure → error notice, policy unchanged", async () => {
      // make the global settings path a DIRECTORY: the write must fail
      const settingsPath = join(agentDir, "settings.json");
      mkdirSync(settingsPath);
      try {
        extension(pi);
        const messages: string[] = [];
        const ctx = makeCtx({ messages });
        await commands.sandbox.handler("python allow", ctx);
        expect(
          messages.some((m) =>
            m.startsWith("failed to persist sandbox policy"),
          ),
        ).toBe(true);
        // effective policy is unchanged (still the default ask)
        const line = await statusLine();
        expect(line).toContain("python=ask");
      } finally {
        rmSync(settingsPath, { recursive: true });
      }
    });

    it("no session id: /sandbox-session set is a clear error, reset a no-op notice", async () => {
      extension(pi);
      const messages: string[] = [];
      const ctx = makeCtx({ sessionId: "", messages });
      await commands["sandbox-session"].handler("python allow", ctx);
      expect(
        messages.some((m) => m.includes("no session id")),
      ).toBe(true);
      await commands["sandbox-session"].handler("reset", ctx);
      expect(messages.some((m) => m.includes("nothing to reset"))).toBe(true);
    });

    it("the one-time non-default notice re-fires after session_start (reset)", async () => {
      writeGlobalSandbox({ python: "deny" }); // non-default → notice fires
      extension(pi);
      const messages: string[] = [];
      const ctx = makeCtx({ messages });
      const toolCall = handlers.get("tool_call")![0];
      const notices = () =>
        messages.filter((m) =>
          m.includes("sandbox policies active (non-default)"),
        );
      await fireToolCall(toolCall, "python3 x.py", ctx);
      expect(notices()).toHaveLength(1);
      await fireToolCall(toolCall, "python3 y.py", ctx);
      expect(notices()).toHaveLength(1); // once per session…
      await handlers.get("session_start")![0]({}, ctx); // …session_start resets…
      await fireToolCall(toolCall, "python3 z.py", ctx);
      expect(notices()).toHaveLength(2); // …so a new session re-fires
    });
  });
});
