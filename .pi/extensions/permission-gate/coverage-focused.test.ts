import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  readDangerousCall,
  redactDangerousCommand,
} from "../_shared/dangerous-calls.mjs";

import {
  readSecuritySessionOverrides,
  writeSecuritySessionOverrides,
} from "../_shared/security-session.mjs";
import {
  BASH_ALLOW_GLOBAL_KEY,
  _getLoadedBashAllowPrefixesForTests,
  _getLoadedSafePrefixesForTests,
  _resetBashAllowMigrationStateForTests,
  _whenBashAllowMigrationSettledForTests,
  allowBashPrefix,
  buildBashAllow,
  clearBashAllowCache,
  denyBashPrefix,
  ensureBashAllowLoaded,
  getSafePrefixes,
  normalizeAllowPrefix,
  parseBashAllow,
  parseExtraPrefixes,
  sanitizeBashAllowEntries,
  splitGlobalFlag,
} from "./allowlist.ts";
import extension from "./factory.ts";
import {
  CLASSIC_GATE_POLICIES,
  evaluateBashGated,
  bashBlockReason,
  getPermissionMode,
  isExactSessionApproval,
  isSafeBash,
  parseSandboxPolicy,
  prefixPolicyForSources,
  recallCoversSegment,
  resetSandboxPolicyMemo,
  resolveSandboxPolicies,
  resolveSandboxPoliciesDetailedCached,
  safePrefixBoundaryNote,
  scanExactApprovalCommand,
  stripSafeStderrRedirects,
} from "./policy.ts";
import {
  drainDangerousCallWrites,
  effectiveSandbox,
  markDangerousCall,
  sandboxStatusLine,
  saveExactSessionApproval,
  sessionIdOf,
} from "./session.ts";
import {
  getExternalWorkspaceAccess,
  hasParentTraversal,
  isGuardedSecretPath,
  isNoopCd,
  isTrustedToolTempFilePath,
  isTrustedToolTempGlob,
  isWithinDefaultAllowedTmp,
  isWithinUserSkillsRoot,
  isWithinWorkspace,
  loadConfig,
  resolveWorkspacePath,
  saveConfig,
} from "./workspace.ts";

vi.mock("../_shared/audio-cues.ts", () => ({
  playCue: vi.fn(),
  readAudioCluesSettings: vi.fn(() => ({})),
}));

const ENV_KEYS = [
  "PI_CODING_AGENT_DIR",
  "LITTLE_CODER_PKG_ROOT",
  "LITTLE_CODER_USER_SKILLS_DIR",
  "LITTLE_CODER_BASH_ALLOW",
  "LITTLE_CODER_PERMISSION_MODE",
  "LITTLE_CODER_SANDBOX_PYTHON",
  "LITTLE_CODER_SANDBOX_TYPESCRIPT",
  "LITTLE_CODER_SANDBOX_DANGEROUS",
  "FOCUSED_API_KEY",
  "PI_SESSION_ID",
  "PI_SESSION_FILE",
  "PI_PROVIDER",
  "PI_MODEL",
  "PI_REASONING_LEVEL",
] as const;
const originalEnv = Object.fromEntries(
  ENV_KEYS.map((key) => [key, process.env[key]]),
) as Record<(typeof ENV_KEYS)[number], string | undefined>;

let agentDir: string;
let pkgRoot: string;
let cwd: string;
let skillsDir: string;
let tempDirs: string[];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeHomeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(homedir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, JSON.stringify(value));
}

function makeCtx(overrides: Record<string, any> = {}): any {
  return {
    cwd,
    hasUI: true,
    mode: "tui",
    ui: {
      notify: vi.fn(),
      confirm: vi.fn().mockResolvedValue(false),
      select: vi.fn().mockResolvedValue(null),
    },
    sessionManager: {
      getSessionId: () => "focused-session",
      getCwd: () => cwd,
      getSessionFile: () => null,
    },
    ...overrides,
  };
}

function makeExtensionHarness(ext: any = extension) {
  const commands = new Map<string, any>();
  const tools = new Map<string, any>();
  const handlers = new Map<string, any[]>();
  const pi = {
    registerCommand: vi.fn((name: string, definition: any) => {
      commands.set(name, definition);
    }),
    registerTool: vi.fn((tool: any) => {
      tools.set(tool.name, tool);
    }),
    on: vi.fn((event: string, handler: any) => {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
    }),
    sendUserMessage: vi.fn(),
  };
  ext(pi as any);
  return { commands, tools, handlers, pi };
}

beforeEach(() => {
  tempDirs = [];
  agentDir = makeTempDir("pg-focused-agent-");
  pkgRoot = makeTempDir("pg-focused-pkg-");
  cwd = makeHomeTempDir("pg-focused-cwd-");
  skillsDir = makeTempDir("pg-focused-skills-");
  for (const key of ENV_KEYS) delete process.env[key];
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.LITTLE_CODER_PKG_ROOT = pkgRoot;
  process.env.LITTLE_CODER_USER_SKILLS_DIR = skillsDir;
  clearBashAllowCache();
  _resetBashAllowMigrationStateForTests();
  resetSandboxPolicyMemo();
});

afterEach(async () => {
  await drainDangerousCallWrites();
  await _whenBashAllowMigrationSettledForTests();
  clearBashAllowCache();
  _resetBashAllowMigrationStateForTests();
  resetSandboxPolicyMemo();
  for (const key of ENV_KEYS) {
    const value = originalEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  for (const dir of tempDirs.splice(0))
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  vi.restoreAllMocks();
});

describe("coverage-focused allowlist helpers", () => {
  it("preserves word boundaries while sanitizing and round-tripping prefixes", () => {
    expect(parseExtraPrefixes("  make , , docker compose ps ")).toEqual([
      "make ",
      "docker compose ps ",
    ]);
    expect(
      sanitizeBashAllowEntries(["  make ", 4, "", "   ", "echo "]),
    ).toEqual(["make ", "echo "]);

    const parsed = parseBashAllow({
      [BASH_ALLOW_GLOBAL_KEY]: ["  make "],
      "/repo/a": ["  cargo test ", 7],
      "/repo/ignored": "not-an-array",
    });
    expect(parsed.global).toEqual(["make "]);
    expect(parsed.repos.get("/repo/a")).toEqual(["cargo test "]);
    expect(parsed.repos.has("/repo/ignored")).toBe(false);
    expect(buildBashAllow(parsed)).toEqual({
      [BASH_ALLOW_GLOBAL_KEY]: ["make "],
      "/repo/a": ["cargo test "],
    });
    expect(buildBashAllow(parseBashAllow(["make "]))).toEqual(["make "]);
    expect(parseBashAllow("make ").repos.size).toBe(0);
  });

  it("normalizes command prefixes and separates the global flag", () => {
    expect(normalizeAllowPrefix('  "make   test"  ')).toBe("make test ");
    expect(normalizeAllowPrefix("'cargo   build'")).toBe("cargo build ");
    expect(splitGlobalFlag("  make   test --global  ")).toEqual({
      command: "make test",
      global: true,
    });
    expect(splitGlobalFlag(undefined)).toEqual({
      command: "",
      global: false,
    });
  });

  it("loads settings prefixes into the cache and rebuilds the env union", () => {
    writeJson(join(agentDir, "settings.json"), {
      little_coder: { security: { prefixes: ["  make "] } },
    });
    process.env.LITTLE_CODER_BASH_ALLOW = "docker compose ps";
    ensureBashAllowLoaded(cwd);
    expect(_getLoadedBashAllowPrefixesForTests()).toContain("make ");
    expect(_getLoadedSafePrefixesForTests()).toContain("make ");
    expect(_getLoadedSafePrefixesForTests()).toContain("docker compose ps");
    expect(getSafePrefixes(["custom "])).toContain("custom ");

    clearBashAllowCache();
    expect(_getLoadedBashAllowPrefixesForTests()).toEqual([]);
    expect(_getLoadedSafePrefixesForTests()).toEqual([]);
  });

  it("reports empty and successful allow/deny operations without weakening errors", async () => {
    const empty = await allowBashPrefix("   ", cwd);
    expect(empty).toMatchObject({ ok: false, error: "empty" });

    const allowed = await allowBashPrefix('  "printf   hello"  ', cwd);
    expect(allowed).toMatchObject({
      ok: true,
      added: true,
      prefix: "printf hello ",
    });
    const denied = await denyBashPrefix("printf hello ", cwd);
    expect(denied).toMatchObject({ ok: true, removed: true });
    await _whenBashAllowMigrationSettledForTests();
  });
});

describe("coverage-focused workspace boundaries", () => {
  it("falls back safely for malformed config and persists valid policies", async () => {
    const configPath = join(agentDir, "little-coder-workspace-boundary.json");
    writeFileSync(configPath, "{not json");
    await expect(loadConfig()).resolves.toEqual({ externalFilePolicy: "ask" });

    await saveConfig({ externalFilePolicy: "deny" });
    await expect(loadConfig()).resolves.toEqual({
      externalFilePolicy: "deny",
    });
    writeJson(configPath, { externalFilePolicy: "invalid" });
    await expect(loadConfig()).resolves.toEqual({
      externalFilePolicy: "ask",
    });
  });

  it("recognizes guarded secrets and parent traversal without overmatching", () => {
    expect(isGuardedSecretPath(join(cwd, ".env"))).toBe(true);
    expect(isGuardedSecretPath(join(cwd, ".env.example"))).toBe(false);
    expect(isGuardedSecretPath(join(cwd, "private.pem"))).toBe(true);
    expect(isGuardedSecretPath(join(cwd, "credentials.json"))).toBe(true);
    expect(isGuardedSecretPath(join(cwd, ".ssh", "id_rsa"))).toBe(true);
    expect(hasParentTraversal("src/../outside")).toBe(true);
    expect(hasParentTraversal("src\\..\\outside")).toBe(true);
    expect(hasParentTraversal("src..outside")).toBe(false);
  });

  it("fails closed for symlink loops and resolves cd/home path forms", () => {
    expect(isNoopCd("cd subdir && printf ok", cwd)).toBe(true);
    expect(isNoopCd("cd ../outside", cwd)).toBe(false);
    expect(isNoopCd("cd ~", homedir())).toBe(true);
    expect(isNoopCd("cd ~/project", homedir())).toBe(true);
    expect(isNoopCd("cd\nprintf ok", cwd)).toBe(false);

    const loopA = join(cwd, "loop-a");
    const loopB = join(cwd, "loop-b");
    symlinkSync(loopB, loopA);
    symlinkSync(loopA, loopB);
    expect(isWithinWorkspace(cwd, join(loopA, "file"))).toBe(false);
    expect(isNoopCd("cd loop-a && printf ok", cwd)).toBe(false);
    expect(resolveWorkspacePath("loop-a/file", cwd)).toContain("loop-a");
  });

  it("trusts only the intended temp files/globs and configured skills root", () => {
    const tmpFile = join(tmpdir(), "pi-bash-focused.log");
    expect(isWithinDefaultAllowedTmp(tmpFile)).toBe(true);
    expect(isTrustedToolTempFilePath(tmpFile)).toBe(true);
    expect(
      isTrustedToolTempFilePath(join(homedir(), "pi-bash-focused.log")),
    ).toBe(false);
    expect(isTrustedToolTempGlob(tmpdir(), "pi-bash-*.log")).toBe(true);
    expect(isTrustedToolTempGlob(tmpdir(), "../pi-bash-*.log")).toBe(false);
    expect(isTrustedToolTempGlob(cwd, "pi-bash-*.log")).toBe(false);

    expect(isWithinUserSkillsRoot(join(skillsDir, "skill"))).toBe(true);
    expect(isWithinUserSkillsRoot(join(cwd, "skill"))).toBe(false);
    expect(
      getExternalWorkspaceAccess(
        "glob",
        { path: skillsDir, pattern: "*.md" },
        cwd,
      ),
    ).toBeNull();
  });

  it("checks external read/write/delete/grep and glob pattern boundaries", () => {
    const outside = makeHomeTempDir("pg-focused-outside-");
    expect(getExternalWorkspaceAccess("read", { path: outside }, cwd)).toEqual({
      summary: outside,
    });
    expect(getExternalWorkspaceAccess("read", { path: cwd }, cwd)).toBeNull();
    expect(getExternalWorkspaceAccess("read", {}, cwd)).toBeNull();
    expect(getExternalWorkspaceAccess("edit", { path: outside }, cwd)).toEqual({
      summary: outside,
    });
    expect(getExternalWorkspaceAccess("write", { path: outside }, cwd)).toEqual(
      { summary: outside },
    );
    expect(
      getExternalWorkspaceAccess("delete", { path: outside }, cwd),
    ).toEqual({ summary: outside });
    expect(getExternalWorkspaceAccess("grep", { path: outside }, cwd)).toEqual({
      summary: outside,
    });
    expect(getExternalWorkspaceAccess("grep", {}, cwd)).toBeNull();
    expect(
      getExternalWorkspaceAccess("findRead", { pattern: "../*.ts" }, cwd),
    ).toEqual({
      summary: `${cwd} (pattern escapes base: ../*.ts)`,
    });
    expect(
      getExternalWorkspaceAccess("glob", { pattern: "/etc/**" }, cwd),
    ).toEqual({
      summary: `${cwd} (absolute pattern ignores base: /etc/**)`,
    });
    expect(getExternalWorkspaceAccess("unknown", { path: outside }, cwd)).toBe(
      null,
    );
  });
});

describe("coverage-focused policy and session helpers", () => {
  it("validates sandbox policies and invalidates the freshness memo", () => {
    expect(parseSandboxPolicy("allow")).toBe("allow");
    expect(parseSandboxPolicy("deny")).toBe("deny");
    expect(parseSandboxPolicy("ask")).toBe("ask");
    expect(parseSandboxPolicy("sometimes")).toBeNull();
    expect(parseSandboxPolicy(undefined)).toBeNull();

    process.env.LITTLE_CODER_SANDBOX_PYTHON = "deny";
    const first = resolveSandboxPoliciesDetailedCached(cwd);
    expect(first.policies.python).toBe("deny");
    expect(first.sources.python).toBe("env");
    expect(resolveSandboxPoliciesDetailedCached(cwd)).toBe(first);
    expect(resolveSandboxPolicies(cwd).python).toBe("deny");

    process.env.LITTLE_CODER_SANDBOX_PYTHON = "allow";
    const second = resolveSandboxPoliciesDetailedCached(cwd);
    expect(second.policies.python).toBe("allow");
    expect(second).not.toBe(first);
    resetSandboxPolicyMemo();
    expect(resolveSandboxPoliciesDetailedCached(cwd).policies.python).toBe(
      "allow",
    );
  });

  it("inspects path, sed, and find arguments fail-closed", () => {
    expect(safePrefixBoundaryNote("cp source /etc/destination", cwd)).toContain(
      "outside the workspace",
    );
    expect(safePrefixBoundaryNote("cat .env", cwd)).toContain(
      "write-guarded path",
    );
    expect(safePrefixBoundaryNote("sed -i s/a/b/ file", cwd)).toContain(
      "write/exec flag",
    );
    expect(
      safePrefixBoundaryNote("find . -exec cat .env \\;", cwd),
    ).not.toBeNull();
    expect(safePrefixBoundaryNote("printf '%s' .env", cwd)).toBeNull();
    expect(safePrefixBoundaryNote("", cwd)).toBeNull();
  });

  it("honors exact session recalls and stricter segment policies", () => {
    const exact = {
      policy: "allow" as const,
      source: "session" as const,
      exact: true,
    };
    expect(isExactSessionApproval(exact as any)).toBe(true);
    expect(isExactSessionApproval({ ...exact, exact: false } as any)).toBe(
      false,
    );
    expect(recallCoversSegment("rm -rf /", () => exact as any)).toBe(true);
    expect(recallCoversSegment("rm -rf /", () => null)).toBe(false);
    expect(
      recallCoversSegment(
        "rm -rf /",
        () =>
          ({
            policy: "ask",
            source: "session",
          }) as any,
      ),
    ).toBe(false);

    expect(stripSafeStderrRedirects("printf ok 2>&1")).toBe("printf ok");
    expect(scanExactApprovalCommand("printf ok 2>&1").kind).toBe("segments");
    expect(
      evaluateBashGated(
        "rm -rf /",
        [],
        CLASSIC_GATE_POLICIES,
        cwd,
        (segment) => (segment === "rm -rf /" ? exact : null) as any,
      ),
    ).toMatchObject({ kind: "allow", dangerousAutoAllow: true });
    expect(
      evaluateBashGated(
        "printf ok && rm -rf /",
        ["printf "],
        CLASSIC_GATE_POLICIES,
        cwd,
        (segment) => (segment === "rm -rf /" ? exact : null) as any,
      ),
    ).toMatchObject({ kind: "allow", dangerousAutoAllow: true });
    expect(
      evaluateBashGated("cd .", [], CLASSIC_GATE_POLICIES, cwd),
    ).toMatchObject({ kind: "allow" });
    expect(
      evaluateBashGated(
        "printf ok",
        ["printf "],
        CLASSIC_GATE_POLICIES,
        cwd,
        () => ({ policy: "ask", source: "global", prefix: "printf " }),
      ).kind,
    ).toBe("ask");
    expect(
      evaluateBashGated(null as any, [], CLASSIC_GATE_POLICIES, cwd).kind,
    ).toBe("block");
  });

  it("reads permission modes and session ids without throwing", () => {
    delete process.env.LITTLE_CODER_PERMISSION_MODE;
    expect(getPermissionMode()).toBe("auto");
    process.env.LITTLE_CODER_PERMISSION_MODE = "manual";
    expect(getPermissionMode()).toBe("manual");
    process.env.LITTLE_CODER_PERMISSION_MODE = "accept-all";
    expect(getPermissionMode()).toBe("accept-all");
    process.env.LITTLE_CODER_PERMISSION_MODE = "invalid";
    expect(getPermissionMode()).toBe("auto");

    expect(sessionIdOf(null)).toBeNull();
    expect(
      sessionIdOf({ sessionManager: { getSessionId: () => 42 } }),
    ).toBeNull();
    expect(
      sessionIdOf({
        sessionManager: {
          getSessionId: () => {
            throw new Error("session unavailable");
          },
        },
      }),
    ).toBeNull();
    expect(sessionIdOf(makeCtx())).toBe("focused-session");
  });

  it("persists exact approvals without tightening ordinary session prefixes", () => {
    expect(saveExactSessionApproval("new-session", "printf new")).toEqual({
      saved: true,
      exact: true,
    });
    expect(readSecuritySessionOverrides("new-session")).toMatchObject({
      prefixes: { "printf new": "allow" },
      exactPrefixes: { "printf new": true },
    });

    writeSecuritySessionOverrides("ordinary-session", {
      prefixes: { "printf extra": "allow" },
    });
    expect(
      saveExactSessionApproval("ordinary-session", "printf extra"),
    ).toEqual({ saved: true, exact: false });
    expect(
      readSecuritySessionOverrides("ordinary-session")?.exactPrefixes,
    ).toBeUndefined();
    expect(saveExactSessionApproval(null, "printf null").saved).toBe(false);
  });

  it("normalizes exact approval keys without replacing strict policies or blankets", () => {
    writeSecuritySessionOverrides("blanket-session", {
      prefixes: "deny",
      exactPrefixes: { "  sleep 0": true },
    });
    expect(saveExactSessionApproval("blanket-session", "\t  sleep 0")).toEqual({
      saved: true,
      exact: true,
    });
    expect(readSecuritySessionOverrides("blanket-session")).toMatchObject({
      prefixes: "deny",
      exactPrefixes: { "sleep 0": true },
    });

    writeSecuritySessionOverrides("alias-session", {
      prefixes: { "  sleep 0": "ask" },
      exactPrefixes: { "  sleep 0": true },
    });
    expect(saveExactSessionApproval("alias-session", "  sleep 0")).toEqual({
      saved: true,
      exact: true,
    });
    expect(readSecuritySessionOverrides("alias-session")).toMatchObject({
      prefixes: { "sleep 0": "ask" },
      exactPrefixes: { "sleep 0": true },
    });
  });

  it("keeps the gate exact overlay aligned with shared sibling policies", () => {
    const sources = {
      session: {
        blanket: "deny",
        entries: new Map([["sleep 0", "ask"]]),
      },
      project: null,
      repo: null,
      global: null,
      env: [],
      exactPrefixes: new Set(["sleep 0"]),
    } as any;
    expect(prefixPolicyForSources("  sleep 0", sources)).toEqual({
      policy: "allow",
      prefix: "sleep 0",
      source: "session",
      exact: true,
    });
    expect(prefixPolicyForSources("sleep 0 extra", sources)).toEqual({
      policy: "ask",
      prefix: "sleep 0",
      source: "session",
    });
    expect(prefixPolicyForSources("other command", sources)).toEqual({
      policy: "deny",
      prefix: null,
      source: "session",
    });
    expect(prefixPolicyForSources("other command", sources, false)).toEqual({
      policy: null,
      prefix: null,
      source: null,
    });

    const noExactMarkers = { ...sources, exactPrefixes: undefined };
    expect(
      prefixPolicyForSources("other command", noExactMarkers, false),
    ).toEqual({ policy: null, prefix: null, source: null });
  });

  it("normalizes exact raw chain keys without allowing a longer chain", () => {
    const chain = "sleep 0 && sleep 0";
    const sources = {
      session: {
        blanket: null,
        entries: new Map([[`  ${chain}`, "allow"]]),
      },
      project: null,
      repo: null,
      global: null,
      env: [],
      exactPrefixes: new Set([`  ${chain}`]),
    } as any;
    const prefixPolicy = (segment: string) =>
      prefixPolicyForSources(segment, sources);
    expect(
      evaluateBashGated(
        `\t ${chain}`,
        [],
        CLASSIC_GATE_POLICIES,
        cwd,
        prefixPolicy,
      ).kind,
    ).toBe("allow");
    expect(
      evaluateBashGated(
        `${chain} && sleep 1`,
        [],
        CLASSIC_GATE_POLICIES,
        cwd,
        prefixPolicy,
      ).kind,
    ).toBe("block");
  });

  it("marks dangerous calls and renders effective policy sources", async () => {
    markDangerousCall("focused-session", "rm -rf /", "denied");
    await drainDangerousCallWrites();
    expect(readDangerousCall("focused-session")).toMatchObject({
      sessionId: "focused-session",
      lastCommand: "rm -rf /",
      lastDecision: "denied",
    });

    mkdirSync(join(pkgRoot, ".pi"), { recursive: true });
    writeJson(join(pkgRoot, ".pi", "settings.json"), {
      little_coder: { sandbox: { python: "allow" } },
    });
    writeJson(join(agentDir, "settings.json"), {
      little_coder: { sandbox: { typescript: "deny" } },
    });
    mkdirSync(join(cwd, ".pi"), { recursive: true });
    writeJson(join(cwd, ".pi", "settings.json"), {
      little_coder: { sandbox: { dangerous: "deny" } },
    });
    writeJson(join(agentDir, "trust.json"), {
      [realpathSync(cwd)]: true,
    });
    resetSandboxPolicyMemo();
    const baseLine = sandboxStatusLine(cwd, null);
    expect(baseLine).toContain("python=allow [pkg .pi/settings.json]");
    expect(baseLine).toContain("typescript=deny [global settings]");
    expect(baseLine).toContain("dangerous=deny [project .pi/settings.json]");

    writeSecuritySessionOverrides("focused-session", { python: "ask" });
    process.env.LITTLE_CODER_SANDBOX_TYPESCRIPT = "allow";
    resetSandboxPolicyMemo();
    const sessionLine = sandboxStatusLine(cwd, "focused-session");
    expect(sessionLine).toContain("python=ask [session]");
    expect(sessionLine).toContain(
      "typescript=allow [env LITTLE_CODER_SANDBOX_TYPESCRIPT]",
    );
  });
});

describe("coverage-focused factory and dangerous tool handlers", () => {
  it("persists workspace policy choices and handles picker cancellation", async () => {
    const { commands } = makeExtensionHarness();
    const handler = commands.get("workspace-permissions")!.handler;
    const ctx = makeCtx();

    await handler("", ctx);
    expect(ctx.ui.select).toHaveBeenCalled();
    await handler(" ACCEPT trailing arguments ", ctx);
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      "External file access policy set to 'accept'.",
      "info",
    );
    await expect(loadConfig()).resolves.toEqual({
      externalFilePolicy: "accept",
    });

    ctx.ui.select.mockResolvedValue(null);
    await handler("", ctx);
    await expect(loadConfig()).resolves.toEqual({
      externalFilePolicy: "accept",
    });
    const headless = makeCtx({ hasUI: false });
    await handler("deny", headless);
    await expect(loadConfig()).resolves.toEqual({
      externalFilePolicy: "deny",
    });
    expect(headless.ui.notify).not.toHaveBeenCalled();
  });

  it("enforces workspace policy in tool_call for deny, ask, and accept", async () => {
    const { commands, handlers } = makeExtensionHarness();
    const workspaceHandler = commands.get("workspace-permissions")!.handler;
    const toolCall = handlers.get("tool_call")![0];
    const outside = makeHomeTempDir("pg-focused-tool-outside-");
    const event = { toolName: "read", input: { path: outside } };
    const ctx = makeCtx();

    await workspaceHandler("deny", ctx);
    await expect(toolCall(event, ctx)).resolves.toMatchObject({
      block: true,
      reason: expect.stringContaining("external file access outside workspace"),
    });

    await workspaceHandler("ask", ctx);
    ctx.hasUI = false;
    await expect(toolCall(event, ctx)).resolves.toMatchObject({
      block: true,
      reason: expect.stringContaining("policy=ask but no UI"),
    });
    ctx.hasUI = true;
    ctx.ui.confirm.mockResolvedValue(false);
    await expect(toolCall(event, ctx)).resolves.toMatchObject({
      block: true,
      reason: expect.stringContaining("external file access denied by user"),
    });
    ctx.ui.confirm.mockResolvedValue(true);
    await expect(toolCall(event, ctx)).resolves.toBeUndefined();

    await workspaceHandler("accept", ctx);
    await expect(toolCall(event, ctx)).resolves.toBeUndefined();
  });

  it("validates dangerous_tool input and fails closed without UI", async () => {
    const { tools } = makeExtensionHarness();
    const tool = tools.get("dangerous_tool")!;
    const missing = await tool.execute(
      "missing-command",
      { command: "   " },
      undefined,
      undefined,
      makeCtx(),
    );
    expect(missing).toMatchObject({ isError: true });
    expect(missing.content[0].text).toContain("command is required");

    const headless = makeCtx({ hasUI: false });
    const denied = await tool.execute(
      "headless-command",
      { command: "printf should-not-run" },
      undefined,
      undefined,
      headless,
    );
    expect(denied).toMatchObject({ isError: true });
    expect(denied.content[0].text).toContain("no UI available");
    await drainDangerousCallWrites();
    expect(readDangerousCall("focused-session")?.lastDecision).toBe("denied");
  });

  it("executes approved commands with scrubbed env and progress updates", async () => {
    const { tools } = makeExtensionHarness();
    const tool = tools.get("dangerous_tool")!;
    const ctx = makeCtx({
      model: { provider: "focused-provider", id: "focused-model" },
      thinkingLevel: "high",
    });
    ctx.sessionManager.getSessionFile = () => "/tmp/focused-session.json";
    ctx.ui.select.mockResolvedValue("Yes");
    process.env.FOCUSED_API_KEY = "must-not-leak";
    process.env.PI_SESSION_ID = "stale-session";
    process.env.PI_PROVIDER = "stale-provider";
    const onUpdate = vi.fn();

    const result = await tool.execute(
      "approved-command",
      {
        command:
          'printf \'%s|%s|%s|%s|%s\' "${FOCUSED_API_KEY-unset}" "$PI_SESSION_ID" "$PI_SESSION_FILE" "$PI_PROVIDER" "$PI_MODEL"',
      },
      undefined,
      onUpdate,
      ctx,
    );
    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toContain(
      "unset|focused-session|/tmp/focused-session.json|focused-provider|focused-model",
    );
    expect(process.env.FOCUSED_API_KEY).toBe("must-not-leak");
    expect(onUpdate).toHaveBeenCalled();
    expect(onUpdate.mock.calls[0][0].content).toEqual([]);

    const invalidTimeout = await tool.execute(
      "invalid-timeout",
      { command: "printf no", timeout: 0 },
      undefined,
      undefined,
      ctx,
    );
    expect(invalidTimeout).toMatchObject({ isError: true });
    expect(invalidTimeout.content[0].text).toContain(
      "timeout must be a finite number",
    );
  });

  it("recalls an exact session approval and preserves ordinary prefix behavior", async () => {
    const { tools } = makeExtensionHarness();
    const tool = tools.get("dangerous_tool")!;
    const ctx = makeCtx();
    ctx.ui.select.mockResolvedValue("For this Session");
    const first = await tool.execute(
      "session-approval-1",
      { command: "printf exact-recall" },
      undefined,
      undefined,
      ctx,
    );
    expect(first.isError).toBeFalsy();
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("same exact command runs without re-approval"),
      "info",
    );

    ctx.ui.select.mockClear();
    const recalled = await tool.execute(
      "session-approval-2",
      { command: "printf exact-recall" },
      undefined,
      undefined,
      ctx,
    );
    expect(recalled.isError).toBeFalsy();
    expect(ctx.ui.select).not.toHaveBeenCalled();

    writeSecuritySessionOverrides("ordinary-session", {
      prefixes: { "printf ordinary": "ask" },
    });
    const ordinaryCtx = makeCtx();
    ordinaryCtx.sessionManager.getSessionId = () => "ordinary-session";
    ordinaryCtx.ui.select.mockResolvedValue("For this Session");
    await tool.execute(
      "ordinary-approval",
      { command: "printf ordinary" },
      undefined,
      undefined,
      ordinaryCtx,
    );
    expect(ordinaryCtx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("ordinary word-boundary behavior"),
      "info",
    );
  });

  it("does not recall an exact approval over python/typescript ask/deny policies", async () => {
    const { tools } = makeExtensionHarness();
    const tool = tools.get("dangerous_tool")!;
    for (const { scope, command } of [
      { scope: "python", command: "python3 -c 'print(1)'" },
      { scope: "typescript", command: "tsc --version" },
    ] as const) {
      for (const policy of ["ask", "deny"] as const) {
        const sessionId = `exact-scope-${scope}-${policy}`;
        writeSecuritySessionOverrides(sessionId, {
          prefixes: { [command]: "allow" },
          exactPrefixes: { [command]: true },
        });
        writeJson(join(agentDir, "settings.json"), {
          little_coder: { sandbox: { dangerous: "allow", [scope]: policy } },
        });
        resetSandboxPolicyMemo();
        const ctx = makeCtx();
        ctx.sessionManager.getSessionId = () => sessionId;
        ctx.ui.select.mockResolvedValue(null);
        const result = await tool.execute(
          `${sessionId}-call`,
          { command },
          undefined,
          undefined,
          ctx,
        );
        expect(result.isError, `${scope}/${policy}`).toBe(true);
        expect(ctx.ui.select, `${scope}/${policy}`).toHaveBeenCalled();
      }
    }
  });

  it("checks every segment of an exact recalled chain against scope policies", async () => {
    const { tools } = makeExtensionHarness();
    const tool = tools.get("dangerous_tool")!;
    for (const { scope, command } of [
      {
        scope: "python",
        command: "echo ok && python3 -c 'print(1)'",
      },
      { scope: "typescript", command: "echo ok && tsc --version" },
    ] as const) {
      const sessionId = `exact-chain-${scope}`;
      writeSecuritySessionOverrides(sessionId, {
        prefixes: { [command]: "allow" },
        exactPrefixes: { [command]: true },
      });
      writeJson(join(agentDir, "settings.json"), {
        little_coder: {
          sandbox: { dangerous: "allow", [scope]: "deny" },
        },
      });
      resetSandboxPolicyMemo();
      const ctx = makeCtx();
      ctx.sessionManager.getSessionId = () => sessionId;
      ctx.ui.select.mockResolvedValue(null);
      const result = await tool.execute(
        `${sessionId}-call`,
        { command },
        undefined,
        undefined,
        ctx,
      );
      expect(result.isError, scope).toBe(true);
      expect(ctx.ui.select, scope).toHaveBeenCalled();
    }
  });

  it("enforces scope policies for ordinary session approvals", async () => {
    const { tools } = makeExtensionHarness();
    const tool = tools.get("dangerous_tool")!;
    for (const { scope, command } of [
      { scope: "python", command: "python3 -c 'print(1)'" },
      { scope: "typescript", command: "tsc --version" },
    ] as const) {
      const sessionId = `ordinary-scope-${scope}`;
      writeSecuritySessionOverrides(sessionId, {
        prefixes: { [command]: "allow" },
      });
      writeJson(join(agentDir, "settings.json"), {
        little_coder: {
          sandbox: { dangerous: "allow", [scope]: "deny" },
        },
      });
      resetSandboxPolicyMemo();
      const ctx = makeCtx();
      ctx.sessionManager.getSessionId = () => sessionId;
      ctx.ui.select.mockResolvedValue(null);
      const result = await tool.execute(
        `${sessionId}-call`,
        { command },
        undefined,
        undefined,
        ctx,
      );
      expect(result.isError, scope).toBe(true);
      expect(ctx.ui.select, scope).toHaveBeenCalled();
    }
  });

  it("fails closed when the dangerous confirmation is rejected", async () => {
    const { tools } = makeExtensionHarness();
    const tool = tools.get("dangerous_tool")!;
    const ctx = makeCtx();
    ctx.ui.select.mockRejectedValue(new Error("cancelled"));
    const result = await tool.execute(
      "cancelled-command",
      { command: "printf should-not-run" },
      undefined,
      undefined,
      ctx,
    );
    expect(result).toMatchObject({ isError: true });
    expect(result.content[0].text).toContain("User denied execution");
    await drainDangerousCallWrites();
    expect(readDangerousCall("focused-session")?.lastDecision).toBe("denied");
  });
});

describe("coverage-focused production loader graph", () => {
  it("exercises the public helpers through the real jiti module graph", async () => {
    const { createJiti } = await import("jiti");
    const jiti = createJiti(import.meta.url, { moduleCache: false });
    const mod = await jiti.import("./index.ts");
    const allowlist = await jiti.import("./allowlist.ts");

    expect((allowlist as any).formatPrefixList(["make ", "echo "])).toBe(
      '"make ", "echo "',
    );
    expect((mod as any).parseExtraPrefixes("make, docker compose ps")).toEqual([
      "make",
      "docker compose ps",
    ]);
    expect(
      (mod as any).sanitizeBashAllowEntries([" make ", 1, "echo "]),
    ).toEqual(["make ", "echo "]);
    expect((mod as any).normalizeAllowPrefix(' "make   test" ')).toBe(
      "make test ",
    );
    expect((mod as any).splitGlobalFlag("make test --global")).toEqual({
      command: "make test",
      global: true,
    });
    const parsed = (mod as any).parseBashAllow({ "/repo": [" cargo test "] });
    expect(parsed.repos.get("/repo")).toEqual(["cargo test "]);
    expect((mod as any).buildBashAllow(parsed)["/repo"]).toEqual([
      "cargo test ",
    ]);
    expect((mod as any).getSafePrefixes(["custom "])).toContain("custom ");
    (mod as any).ensureBashAllowLoaded(cwd);
    await (allowlist as any)._whenBashAllowMigrationSettledForTests();
    expect((mod as any)._getLoadedBashAllowPrefixesForTests()).toBeDefined();
    expect((mod as any)._getLoadedSafePrefixesForTests()).toBeDefined();
    expect((mod as any)._getLoadedBashAllowRepoPrefixCountForTests()).toBe(0);
    (mod as any).clearBashAllowCache();

    expect((mod as any).parseSandboxPolicy("allow")).toBe("allow");
    expect((mod as any).safePrefixBoundaryNote("cat .env", cwd)).toContain(
      "write-guarded path",
    );
    expect(
      (mod as any).safePrefixBoundaryNote("sed -e 1r notes.txt", cwd),
    ).toContain("sed");
    expect(
      (mod as any).safePrefixBoundaryNote("find . -exec cat .env \\;", cwd),
    ).toContain("write-guarded path");
    expect(
      (mod as any).isSafeBash("cd subdir && printf ok", ["printf "], cwd),
    ).toBe(true);
    expect((mod as any).resolveSandboxPolicies(cwd).python).toBe("ask");
    (mod as any).resetSandboxPolicyMemo();
    expect((mod as any).isSafeBash("printf ok")).toBe(true);
    expect(
      (mod as any).evaluateBashGated(
        "printf ok",
        ["printf "],
        (mod as any).CLASSIC_GATE_POLICIES,
        cwd,
      ).kind,
    ).toBe("allow");

    expect((mod as any).isGuardedSecretPath(join(cwd, ".env"))).toBe(true);
    expect((mod as any).hasParentTraversal("src/../outside")).toBe(true);
    expect((mod as any).isNoopCd("cd subdir && printf ok", cwd)).toBe(true);
    expect((mod as any).isWithinWorkspace(cwd, join(cwd, "file"))).toBe(true);
    expect((mod as any).resolveWorkspacePath("file", cwd)).toContain("file");
    expect(
      (mod as any).getExternalWorkspaceAccess("read", { path: cwd }, cwd),
    ).toBeNull();
    const workspace = await jiti.import("./workspace.ts");
    expect(
      (workspace as any).isTrustedToolTempGlob(tmpdir(), "pi-bash-*.log"),
    ).toBe(true);
    expect(
      (workspace as any).isTrustedToolTempGlob(tmpdir(), "other-*.log"),
    ).toBe(false);

    const session = await jiti.import("./session.ts");
    expect((session as any).sessionIdOf(makeCtx())).toBe("focused-session");
    expect(
      (session as any).sandboxStatusLine(cwd, "focused-session"),
    ).toContain("python=");
    expect(
      (session as any).saveExactSessionApproval("jiti-session", "printf jiti"),
    ).toEqual({ saved: true, exact: true });

    await (workspace as any).saveConfig({ externalFilePolicy: "deny" });
    await expect((workspace as any).loadConfig()).resolves.toEqual({
      externalFilePolicy: "deny",
    });

    const { commands, tools, handlers } = makeExtensionHarness(
      (mod as any).default,
    );
    const ctx = makeCtx({ hasUI: false });
    await commands.get("workspace-permissions")!.handler("accept", ctx);
    await expect((workspace as any).loadConfig()).resolves.toEqual({
      externalFilePolicy: "accept",
    });

    await commands.get("allow")!.handler("jiti-allow", ctx);
    await commands.get("deny")!.handler("jiti-allow", ctx);
    await commands.get("allow")!.handler("--reload", ctx);
    await commands.get("deny")!.handler("--reload", ctx);
    await commands.get("sandbox")!.handler("", ctx);
    await commands.get("sandbox")!.handler("python deny", ctx);
    await commands.get("sandbox")!.handler("python sometimes", ctx);
    await commands.get("sandbox-session")!.handler("", ctx);
    await commands.get("sandbox-session")!.handler("python allow", ctx);
    await commands.get("sandbox-session")!.handler("python default", ctx);
    await commands.get("sandbox-session")!.handler("reset", ctx);

    ctx.ui.select.mockResolvedValue("Yes");
    ctx.hasUI = true;
    const result = await tools
      .get("dangerous_tool")!
      .execute(
        "jiti-approved-command",
        { command: "printf jiti-ok" },
        undefined,
        undefined,
        ctx,
      );
    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toContain("jiti-ok");

    const onUpdate = vi.fn();
    const failed = await tools
      .get("dangerous_tool")!
      .execute(
        "jiti-failed-command",
        { command: "printf jiti-error; exit 7" },
        undefined,
        onUpdate,
        ctx,
      );
    expect(failed.isError).toBe(true);
    expect(failed.content[0].text).toContain("Command exited with code 7");
    expect(onUpdate).toHaveBeenCalled();

    const settingsPath = join(agentDir, "settings.json");
    const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
    settings.little_coder.bash_allow = ["legacy-jiti "];
    writeFileSync(settingsPath, JSON.stringify(settings, null, 2));
    await expect(
      (allowlist as any).migrateBashAllowToSecurityPrefixes(cwd),
    ).resolves.toEqual({ migrated: ["global"], failed: [] });
    await commands.get("workspace-permissions")!.handler("--reload", ctx);
    await handlers.get("session_start")?.[0]?.({}, ctx);
    await handlers.get("session_shutdown")?.[0]?.({}, ctx);
  });
});

describe("coverage-focused shared permission-gate dependencies", () => {
  it("redacts credentials and persists reaped dangerous-call records through jiti", async () => {
    const { createJiti } = await import("jiti");
    const jiti = createJiti(import.meta.url, { moduleCache: false });
    const calls = await jiti.import("../_shared/dangerous-calls.mjs");
    const cases: Array<[string, string]> = [
      [
        'curl -H "Authorization: bearer sk-proj-abcdefghijklmnop" https://api.openai.com/v1/models',
        'curl -H "Authorization: [redacted]" https://api.openai.com/v1/models',
      ],
      [
        "curl -H 'X-Api-Key: abc123' https://api/x",
        "curl -H 'X-Api-Key: [redacted]' https://api/x",
      ],
      [
        "curl 'https://api.example.com/v1?access_token=secret123&x=1'",
        "curl 'https://api.example.com/v1?access_token=[redacted]'",
      ],
      [
        "mysql --password='p w s' -h db.internal",
        "mysql --password=[redacted] -h db.internal",
      ],
      [
        'deploy --token "abc def" --verbose',
        "deploy --token [redacted] --verbose",
      ],
      [
        "deploy --token abc\\ def --verbose",
        "deploy --token [redacted] --verbose",
      ],
      [
        "sh -c 'deploy --token \"abc def\"'",
        "sh -c 'deploy --token [redacted]'",
      ],
      [
        "curl -u user:password123 https://api.example.com/v1",
        "curl -u user:[redacted] https://api.example.com/v1",
      ],
      [
        "curl https://user:password123@example.com/v1",
        "curl https://user:[redacted]@example.com/v1",
      ],
      [
        "export API_KEY=sk-abcdefghij0123456789 && curl https://x",
        "export API_KEY=[redacted] && curl https://x",
      ],
      [
        `curl -X POST -d '{"token":"abc123","name":"bob"}' https://api/x`,
        `curl -X POST -d '{"token":"[redacted]","name":"bob"}' https://api/x`,
      ],
      [
        'echo "$(curl -u user:password123 https://example.com)"',
        'echo "$(curl -u user:[redacted] https://example.com)"',
      ],
      ["deploy --token `echo s3cr3t`", "deploy --token [redacted]"],
      ["deploy $'--to\\x6b''en' abc123", "deploy --token [redacted]"],
      [
        'gh api /user -H "Authorization: token gho_1234567890abcdef1234567890abcdef"',
        'gh api /user -H "Authorization: [redacted]"',
      ],
      [
        "mysql --password=p@ssw0rd -h db.internal",
        "mysql --password=[redacted] -h db.internal",
      ],
      ["deploy --token 'abc def'", "deploy --token [redacted]"],
      ['deploy --token "abc def', "deploy --token [redacted]"],
      ['deploy --token="abc def', "deploy --token=[redacted]"],
      ['deploy --token "abc \\"def\\" rest"', "deploy --token [redacted]"],
      [
        "curl -HAuthorization:Bearer secret123 https://example.com",
        "curl -HAuthorization:[redacted] https://example.com",
      ],
      [
        'curl -HAuthorization:"Bearer secret123" https://example.com',
        "curl -HAuthorization:[redacted] https://example.com",
      ],
      [
        'curl --user "user:password123" https://api.example.com/v1',
        'curl --user "user:[redacted]" https://api.example.com/v1',
      ],
      [
        "curl -uuser:password123 https://api.example.com/v1",
        "curl -uuser:[redacted] https://api.example.com/v1",
      ],
      [
        "curl --user=user:password123 https://api.example.com/v1",
        "curl --user=user:[redacted] https://api.example.com/v1",
      ],
      [
        'curl https://url-user:"urlpass 123"@example.com/v1',
        "curl https://url-user:[redacted]@example.com/v1",
      ],
      [
        "curl https://url-user:urlpass\\ 123@example.com/v1",
        "curl https://url-user:[redacted]@example.com/v1",
      ],
      [
        "result=$(curl -u user:password123 https://example.com)",
        "result=$(curl -u user:[redacted] https://example.com)",
      ],
      [
        "if curl -u user:password123 https://example.com; then echo ok; fi",
        "if curl -u user:[redacted] https://example.com; then echo ok; fi",
      ],
      ["curl -u 'u\\s:p' https://x", "curl -u 'u\\s:[redacted]' https://x"],
      ["deploy --token $(echo s3cr3t)", "deploy --token [redacted]"],
      [
        "curl -u user:$(echo password123) https://example.com",
        "curl -u user:[redacted] https://example.com",
      ],
      ["deploy --to''ken=s3cr3t", "deploy --token=[redacted]"],
      ["deploy $'--token' abc123", "deploy --token [redacted]"],
      ['export "API_KEY"=abc123', "export API_KEY=[redacted]"],
      [
        "deploy --rollout sk-" + "a".repeat(40),
        "deploy --rollout sk-a…[redacted]",
      ],
    ];
    for (const [input, expected] of cases) {
      expect((calls as any).redactDangerousCommand(input)).toBe(expected);
      expect(redactDangerousCommand(input)).toBe(expected);
    }
    const malformed = '-Hpassword "|" :password123' + " ".repeat(5000);
    const malformedOnce = (calls as any).redactDangerousCommand(malformed);
    expect(malformedOnce).not.toContain("password123");
    expect((calls as any).redactDangerousCommand(malformedOnce)).toBe(
      malformedOnce,
    );
    const repeatedQuotes = '""'.repeat(10000);
    expect((calls as any).redactDangerousCommand(repeatedQuotes)).toBe(
      repeatedQuotes,
    );
    let nested = 'echo "x"';
    for (let i = 0; i < 40; i++) nested = `$(${nested})`;
    const nestedOnce = (calls as any).redactDangerousCommand(nested);
    expect(nestedOnce.length).toBeLessThan(1000);
    expect((calls as any).redactDangerousCommand(nestedOnce)).toBe(nestedOnce);
    expect((calls as any).redactDangerousCommand(undefined)).toBe("");
    const once = (calls as any).redactDangerousCommand(cases[0][0]);
    expect((calls as any).redactDangerousCommand(once)).toBe(once);

    await (calls as any).recordDangerousCall({
      sessionId: "jiti-shared",
      command: 'curl -H "Authorization: bearer sk-secretvalue" https://api/x',
      decision: "approved",
    });
    const record = (calls as any).readDangerousCall("jiti-shared");
    expect(record).toMatchObject({
      sessionId: "jiti-shared",
      lastCommand: 'curl -H "Authorization: [redacted]" https://api/x',
    });
    expect(
      (calls as any).listDangerousCalls().map((r: any) => r.sessionId),
    ).toEqual(["jiti-shared"]);
    await expect(
      (calls as any).listDangerousCallsAsync(),
    ).resolves.toHaveLength(1);
    expect((calls as any).isDangerousCallOwnerGone(record)).toBe(false);
    await expect(
      (calls as any).isDangerousCallOwnerGoneAsync(record),
    ).resolves.toBe(false);
    const expired = {
      ...record,
      firstSeen: new Date(Date.now() - 8 * 86_400_000).toISOString(),
      lastSeen: new Date(Date.now() - 8 * 86_400_000).toISOString(),
    };
    expect((calls as any).reapDangerousCalls([expired], Date.now())).toEqual(
      [],
    );
    await expect(
      (calls as any).reapDangerousCallsAsync([expired], Date.now()),
    ).resolves.toEqual([]);
    expect(
      (calls as any).reapDangerousCalls([record], Date.now()),
    ).toHaveLength(1);
    await expect(
      (calls as any).reapDangerousCallsAsync([record], Date.now()),
    ).resolves.toHaveLength(1);
    await (calls as any).drainDangerousCallWrites();
  });

  it("exercises concurrency settings, pid probes, and slot loans through jiti", async () => {
    const { createJiti } = await import("jiti");
    const jiti = createJiti(import.meta.url, { moduleCache: false });
    const concurrency = await jiti.import("../_shared/concurrency.mjs");
    writeFileSync(
      join(agentDir, "settings.json"),
      JSON.stringify({ little_coder: { max_concurrency: 3 } }),
    );
    expect((concurrency as any).readMaxConcurrency()).toBe(3);
    expect((concurrency as any).readQueueMaxWaitMs()).toBeGreaterThan(0);
    expect((concurrency as any).readUserWaitTools()).toEqual(expect.any(Array));
    expect(
      (concurrency as any).effectiveMaxConcurrency(8),
    ).toBeGreaterThanOrEqual(2);
    expect((concurrency as any).effectiveMaxConcurrency(8)).toBeLessThanOrEqual(
      8,
    );
    expect((concurrency as any).parseEtimeSeconds("02:05:11")).toBe(7511);
    expect((concurrency as any).parseEtimeSeconds("1-02:05:11")).toBe(93911);
    expect((concurrency as any).parseEtimeSeconds("abc")).toBeNull();
    expect((concurrency as any).pidAlive(process.pid)).toBe(true);
    expect(
      (concurrency as any).pidStartedAfter(process.pid, Date.now() + 60_000),
    ).toBe(false);
    await expect(
      (concurrency as any).pidStartedAfterAsync(
        process.pid,
        Date.now() + 60_000,
      ),
    ).resolves.toBe(false);
    expect(
      (concurrency as any).pidStartedAfter(
        process.pid,
        Date.now() - 86_400_000,
      ),
    ).toBe(true);
    await expect(
      (concurrency as any).pidStartedAfterAsync(
        process.pid,
        Date.now() - 86_400_000,
      ),
    ).resolves.toBe(true);
    (concurrency as any).__resetPidStartMemo();

    (concurrency as any).setProcessSlotId("jiti-process-slot");
    expect((concurrency as any).getProcessSlotId()).toBe("jiti-process-slot");
    (concurrency as any).setProcessSlotId(null);
    expect((concurrency as any).getProcessSlotId()).toBeNull();
    writeFileSync(
      (concurrency as any).concurrencyStatePath(),
      JSON.stringify({ slots: [] }),
    );
    expect((concurrency as any).isSlotBorrowed("missing-slot")).toBe(false);
    expect((concurrency as any).isSlotLendable("missing-slot")).toBe(false);

    const acquired = await (concurrency as any).acquireSlot({ waitMs: 0 });
    expect(acquired.ok).toBe(true);
    expect(acquired.slotId).toBeTruthy();
    expect((concurrency as any).isSlotBorrowed(acquired.slotId)).toBe(false);
    expect((concurrency as any).isSlotLendable(acquired.slotId)).toBe(true);
    expect((concurrency as any).peekPoolFull()).toEqual(expect.any(Boolean));
    await expect(
      (concurrency as any).borrowSlot(acquired.slotId, process.pid),
    ).resolves.toEqual({ ok: true, borrowed: true });
    expect((concurrency as any).isSlotBorrowed(acquired.slotId)).toBe(true);
    expect((concurrency as any).isSlotLendable(acquired.slotId)).toBe(false);
    await (concurrency as any).unborrowSlot(acquired.slotId, process.pid);
    expect((concurrency as any).isSlotBorrowed(acquired.slotId)).toBe(false);
    await (concurrency as any).recordDegradedRun("focused-test");
    expect((concurrency as any).degradedPids()).toContain(process.pid);
    await expect(
      (concurrency as any).releaseSlot(acquired.slotId),
    ).resolves.toBe(true);
    await expect((concurrency as any).releaseSlot(null)).resolves.toBe(true);
  });

  it("resolves security policies and exact session approval markers through jiti", async () => {
    const { createJiti } = await import("jiti");
    const jiti = createJiti(import.meta.url, { moduleCache: false });
    const policies = await jiti.import("../_shared/security-policy.mjs");
    const sessions = await jiti.import("../_shared/security-session.mjs");

    expect((policies as any).parseSecurityPolicy("allow")).toBe("allow");
    expect((policies as any).parseSecurityPolicy("deny")).toBe("deny");
    expect((policies as any).parseSecurityPolicy("ask")).toBe("ask");
    expect((policies as any).parseSecurityPolicy("ALLOW")).toBeNull();
    expect((policies as any).parseSecurityPolicy(null)).toBeNull();
    expect((policies as any).normalizePathPolicyKey(cwd, "a/../b")).toBe(
      join(cwd, "b"),
    );
    expect((policies as any).normalizePathPolicyKey(cwd, "")).toBeNull();
    expect((policies as any).normalizePathPolicyKey(cwd, null)).toBeNull();
    expect(
      (policies as any).effectivePrefixPolicy(
        "printf ok",
        cwd,
        "missing-session",
      ),
    ).toEqual({ policy: null, prefix: null, source: null });
    const paths = (policies as any).effectivePathPolicies(
      cwd,
      "missing-session",
    );
    expect(paths.session).toBeNull();
    expect(paths.sessionEntries).toEqual(new Map());

    expect((sessions as any).markGateApproval("tc-jiti")).toBe(true);
    expect((sessions as any).consumeGateApproval("tc-jiti")).toBe(true);
    expect((sessions as any).consumeGateApproval("tc-jiti")).toBe(false);
    expect((sessions as any).markGateApproval("")).toBe(false);
    expect(
      (sessions as any).writeSecuritySessionOverrides("jiti-session", {
        prefixes: { "printf ok": "allow" },
        exactPrefixes: { "printf ok": true },
      }),
    ).toBe(true);
    expect(
      (sessions as any).readSecuritySessionOverrides("jiti-session"),
    ).toMatchObject({ exactPrefixes: { "printf ok": true } });
    expect(
      (sessions as any).writeSecuritySessionOverrides("jiti-session", {
        prefixes: { "printf ok": null },
      }),
    ).toBe(true);
    expect(
      (sessions as any).readSecuritySessionOverrides("jiti-session"),
    ).toBeNull();
    expect(
      (sessions as any).clearSecuritySessionOverrides("jiti-session"),
    ).toBe(true);
  });
});

describe("coverage-focused fail-closed branches", () => {
  it("handles absent session managers and override edge cases", async () => {
    expect(sessionIdOf({})).toBeNull();
    expect(sessionIdOf({ sessionManager: null })).toBeNull();
    expect(
      sessionIdOf({ sessionManager: { getSessionId: () => "" } }),
    ).toBeNull();

    markDangerousCall(null, "printf null-session", "approved");
    await drainDangerousCallWrites();

    writeSecuritySessionOverrides("override-session", {
      python: "invalid",
      typescript: "ask",
      dangerous: "allow",
    } as any);
    const overridden = effectiveSandbox(cwd, "override-session");
    expect(overridden.policies.typescript).toBe("ask");
    expect(overridden.policies.dangerous).toBe("allow");
    expect(overridden.sources.typescript).toBe("session");
    expect(overridden.sources.dangerous).toBe("session");
    expect(effectiveSandbox(cwd, null).policies).toBeDefined();
    expect(sandboxStatusLine(cwd, "override-session")).toContain(
      "dangerous=allow [session]",
    );

    writeSecuritySessionOverrides("already-exact", {
      prefixes: { "printf exact": "allow" },
      exactPrefixes: { "printf exact": true },
    });
    expect(saveExactSessionApproval("already-exact", "printf exact")).toEqual({
      saved: true,
      exact: true,
    });
    expect(overridden.policies.python).toBe("deny");
    expect(overridden.sources.python).toBe("session");
  });

  it("session deny beats base allow and corrupt state denies every sandbox", () => {
    process.env.LITTLE_CODER_SANDBOX_PYTHON = "allow";
    resetSandboxPolicyMemo();
    expect(resolveSandboxPolicies(cwd).python).toBe("allow");
    writeSecuritySessionOverrides("deny-session", { python: "deny" });
    expect(effectiveSandbox(cwd, "deny-session").policies.python).toBe("deny");

    mkdirSync(join(agentDir, "security-session"), { recursive: true });
    writeFileSync(join(agentDir, "security-session", "corrupt.json"), "{");
    const corrupt = effectiveSandbox(cwd, "corrupt");
    expect(corrupt.policies).toEqual({
      python: "deny",
      typescript: "deny",
      dangerous: "deny",
    });
  });

  it("fails closed for path and tool-input edge cases", () => {
    expect(isWithinWorkspace(cwd, cwd)).toBe(true);
    expect(isWithinWorkspace(cwd, join(cwd, "child"))).toBe(true);
    expect(isWithinWorkspace(cwd, join(cwd, "..", "outside"))).toBe(false);
    expect(isTrustedToolTempFilePath(join(tmpdir(), "other.log"))).toBe(false);
    expect(isTrustedToolTempGlob(tmpdir(), "pi-bash-*.txt")).toBe(false);
    expect(isTrustedToolTempGlob(tmpdir(), "../pi-bash-*.log")).toBe(false);

    expect(resolveWorkspacePath("~", cwd)).toBe(homedir());
    expect(resolveWorkspacePath("~/child", cwd)).toContain("child");
    expect(resolveWorkspacePath("/absolute/path", cwd)).toBe("/absolute/path");
    expect(isNoopCd("cd", homedir())).toBe(true);
    expect(isNoopCd("cd ~other", cwd)).toBe(false);
    expect(isNoopCd("not-cd subdir", cwd)).toBe(false);

    for (const toolName of [
      "read",
      "edit",
      "write",
      "delete",
      "grep",
      "findRead",
      "glob",
    ]) {
      expect(getExternalWorkspaceAccess(toolName, undefined, cwd)).toBeNull();
      expect(getExternalWorkspaceAccess(toolName, null as any, cwd)).toBeNull();
      expect(
        getExternalWorkspaceAccess(toolName, "bad" as any, cwd),
      ).toBeNull();
      expect(getExternalWorkspaceAccess(toolName, {}, cwd)).toBeNull();
    }
    expect(
      getExternalWorkspaceAccess("write", { path: "~/outside" }, cwd),
    ).toEqual({ summary: resolveWorkspacePath("~/outside", cwd) });
    expect(
      getExternalWorkspaceAccess("write", { path: "relative" }, ""),
    ).toBeNull();
  });

  it("covers strict prefix and sandbox policy combinations", () => {
    expect(
      recallCoversSegment(
        "printf ok",
        () =>
          ({
            policy: "deny",
            source: "session",
          }) as any,
      ),
    ).toBe(false);
    expect(
      recallCoversSegment(
        "printf ok",
        () =>
          ({
            policy: "allow",
            source: "global",
          }) as any,
      ),
    ).toBe(false);
    expect(
      recallCoversSegment(
        "printf ok",
        () =>
          ({
            policy: null,
            source: null,
          }) as any,
      ),
    ).toBe(false);

    const policies = {
      python: "allow",
      typescript: "allow",
      dangerous: "allow",
    } as const;
    expect(
      evaluateBashGated("rm -rf /", [], policies, cwd).dangerousAutoAllow,
    ).toBe(true);
    expect(
      evaluateBashGated("rm -rf /", [], { ...policies, dangerous: "ask" }, cwd)
        .kind,
    ).toBe("ask");
    expect(
      evaluateBashGated("rm -rf /", [], { ...policies, dangerous: "deny" }, cwd)
        .kind,
    ).toBe("block");
    expect(
      evaluateBashGated(
        "printf ok",
        ["printf "],
        policies,
        cwd,
        () =>
          ({
            policy: "ask",
            source: "global",
          }) as any,
      ).reason,
    ).toContain('prefix ""');
    expect(
      evaluateBashGated(
        "printf ok",
        ["printf "],
        policies,
        cwd,
        () =>
          ({
            policy: "deny",
            source: "global",
          }) as any,
      ).kind,
    ).toBe("block");

    expect(isSafeBash("printf ok", ["printf "], cwd)).toBe(true);
    expect(bashBlockReason("rm -rf /", [], cwd)).toContain("bash whitelist");
    expect(stripSafeStderrRedirects("printf ok 2>&10")).toBe("printf ok 2>&10");
    expect(scanExactApprovalCommand("find . -exec printf ok \\;").kind).toBe(
      "segments",
    );
  });
});
