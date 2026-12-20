// Guard-precedence integration test — the behavioral half of the
// architecture-boundary work.
//
// The pi host registers every extension's `tool_call` handler and emits
// tool calls through them in EXTENSION LOAD ORDER (the pi loader iterates
// its discovery order; for directory extensions that is readdir order,
// which on this checkout is alphabetical). Its emitToolCall loop takes the
// FIRST handler that returns { block: true } and short-circuits — so when
// two guards would both block the same call, WHICH guard's message the
// user sees is decided purely by directory load order. That is an implicit
// precedence with no pin: renaming or adding an extension directory can
// silently swap which gate answers first. This test pins it.
//
// Two things are locked:
//   1. the discovery order of the tool_call-guard extensions (exactly the
//      order the host's loader would produce today — alphabetical);
//   2. for `rm -rf ./sweep` (blocked by BOTH permission-gate's sandbox
//      'ask' path and security's dangerous-command path with no UI), the
//      winner is the permission-gate block message — proving the
//      first-block-wins loop routes through the alphabetically-earlier
//      extension.
//
// If either assertion flips (a rename, an FS whose readdir order is not
// alphabetical, or a refactor of the handlers), the visible guard changes
// and this test fails on purpose.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Every extension that registers a `tool_call` handler (grep: pi.on("tool_call")).
const TOOL_CALL_GUARDS = [
  "checkpoint",
  "compatibility",
  "lsp",
  "permission-gate",
  "plan-delete-guard",
  "ralph-loop",
  "security",
  "tool-gating",
  "write-guard",
] as const;

const EXT_ROOT = new URL("../", import.meta.url).pathname; // .pi/extensions/

describe("tool_call guard precedence (host load order + first-block-wins)", () => {
  let agentDir: string;
  let pkgRoot: string;
  let projectCwd: string;
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  const prevPkgRoot = process.env.LITTLE_CODER_PKG_ROOT;
  const prevBashAllow = process.env.LITTLE_CODER_BASH_ALLOW;
  const SANDBOX_ENV_KEYS = [
    "LITTLE_CODER_SANDBOX_PYTHON",
    "LITTLE_CODER_SANDBOX_TYPESCRIPT",
    "LITTLE_CODER_SANDBOX_DANGEROUS",
  ] as const;
  const prevSandboxEnv: Record<string, string | undefined> = {};
  for (const k of SANDBOX_ENV_KEYS) prevSandboxEnv[k] = process.env[k];

  function makePi() {
    const handlers = new Map<string, any[]>();
    const pi = {
      on: vi.fn((event: string, handler: any) => {
        handlers.set(event, [...(handlers.get(event) ?? []), handler]);
      }),
      registerCommand: vi.fn(),
      registerTool: vi.fn(),
      sendUserMessage: vi.fn(),
    };
    return { pi, handlers };
  }

  beforeEach(async () => {
    agentDir = mkdtempSync(join(tmpdir(), "gpc-agent-"));
    pkgRoot = mkdtempSync(join(tmpdir(), "gpc-pkg-")); // empty: no shadowing
    projectCwd = mkdtempSync(join(tmpdir(), "gpc-cwd-"));
    process.env.PI_CODING_AGENT_DIR = agentDir;
    process.env.LITTLE_CODER_PKG_ROOT = pkgRoot;
    delete process.env.LITTLE_CODER_BASH_ALLOW;
    for (const k of SANDBOX_ENV_KEYS) delete process.env[k];
  });

  afterEach(() => {
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    if (prevPkgRoot === undefined) delete process.env.LITTLE_CODER_PKG_ROOT;
    else process.env.LITTLE_CODER_PKG_ROOT = prevPkgRoot;
    if (prevBashAllow === undefined) delete process.env.LITTLE_CODER_BASH_ALLOW;
    else process.env.LITTLE_CODER_BASH_ALLOW = prevBashAllow;
    for (const k of SANDBOX_ENV_KEYS)
      if (prevSandboxEnv[k] === undefined) delete process.env[k];
      else process.env[k] = prevSandboxEnv[k];
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(pkgRoot, { recursive: true, force: true });
    rmSync(projectCwd, { recursive: true, force: true });
  });

  it("the guard extensions discover in the pinned (alphabetical) order", () => {
    // Replicate the pi loader's discovery: readdir order of extension
    // directories (each carrying an index.* entry). This is EXACTLY the
    // order the host wires handlers, so a rename or a filesystem whose
    // readdir order differs flips this assertion — and with it, which
    // guard answers first.
    const discovered = readdirSync(EXT_ROOT, { withFileTypes: true })
      .filter(
        (e) => e.isDirectory() && TOOL_CALL_GUARDS.includes(e.name as any),
      )
      .map((e) => e.name);
    expect(discovered).toEqual([...TOOL_CALL_GUARDS].sort());
  });

  it("permission-gate's block wins over security's for rm -rf (no UI)", async () => {
    vi.resetModules();
    const gate = makePi();
    const sec = makePi();
    const gateMod = await import("./index.ts");
    const secMod = await import("../security/index.ts");
    gateMod.default(gate.pi);
    secMod.default(sec.pi);

    const event = {
      toolName: "bash",
      toolCallId: "gpc-1",
      input: { command: "rm -rf ./sweep" },
    };
    const ctx = {
      hasUI: false,
      cwd: projectCwd,
      sessionManager: {
        getSessionId: () => "gpc-session",
        getCwd: () => projectCwd,
        getSessionFile: () => null,
      },
    };

    // 1. Each guard ALONE blocks the call — the overlap is real, not
    //    incidental: precedence therefore decides the user-visible message.
    const gateAlone = await gate.handlers.get("tool_call")![0](event, ctx);
    expect(gateAlone).toMatchObject({ block: true });
    const secAlone = await sec.handlers.get("tool_call")![0](event, ctx);
    expect(secAlone).toMatchObject({ block: true });
    expect(secAlone.reason).toContain("recursive delete");

    // 2. The host's emitToolCall: handlers run in extension load order,
    //    first block short-circuits (pi loader: `if (result.block) return
    //    result`). Wire the two guard sets the way discovery orders them.
    const emitToolCall = async (
      perExtension: { ext: string; handlers: any[] }[],
    ) => {
      let result: any;
      for (const { handlers } of perExtension) {
        for (const handler of handlers) {
          const r = await handler(event, ctx);
          if (r) {
            result = r;
            if (result.block) return result;
          }
        }
      }
      return result;
    };
    const loadOrder = readdirSync(EXT_ROOT, { withFileTypes: true })
      .filter(
        (e) => e.isDirectory() && TOOL_CALL_GUARDS.includes(e.name as any),
      )
      .map((e) => e.name);
    const byExt: Record<string, any[]> = {
      "permission-gate": gate.handlers.get("tool_call") ?? [],
      security: sec.handlers.get("tool_call") ?? [],
    };
    const combined = await emitToolCall(
      loadOrder
        .filter((ext) => byExt[ext]?.length)
        .map((ext) => ({ ext, handlers: byExt[ext] })),
    );

    // 3. Pinned precedence: permission-gate (earlier in load order) owns
    //    the visible block; security never gets to answer.
    expect(combined.block).toBe(true);
    expect(combined.reason).toContain("no UI available to confirm"); // gate wording
    expect(combined.reason).not.toContain("recursive delete"); // security wording
  });
});
