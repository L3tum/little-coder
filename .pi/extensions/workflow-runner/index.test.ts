import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import {
  _clearTrustCacheForTests,
  canonicalRepoKey,
} from "../_shared/project-trust.mjs";
import {
  DEFAULT_CODE_NODE_TIMEOUT_MS,
  DEFAULT_MAX_FAN_OUT,
  DEFAULT_MAX_SUBAGENTS_PER_RUN,
} from "../_shared/workflow-def.mjs";
import { CUSTOM_TYPE_WORKFLOW_RUN_STATE } from "../_shared/delegation-log.js";
import extension, {
  _clearWorkflowEditCompletionMemoForTests,
} from "./index.js";

// The runner does the real execution (subagents, fan-out, …) — index.ts
// only wires the command line into it, so substitute a spy.
const { executeWorkflowMock, stopWorkflowRunMock } = vi.hoisted(() => ({
  executeWorkflowMock: vi.fn(),
  stopWorkflowRunMock: vi.fn(),
}));
vi.mock("./runner.js", () => ({
  executeWorkflow: (...args: unknown[]) => executeWorkflowMock(...args),
  stopWorkflowRun: (...args: unknown[]) => stopWorkflowRunMock(...args),
}));

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

interface RegisteredCommand {
  description?: string;
  handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> | void;
}
interface RegisteredTool {
  name: string;
  label?: string;
  description?: string;
  parameters: {
    type?: string;
    properties?: Record<string, unknown>;
    required?: string[];
  };
  execute: (
    toolCallId: string,
    params: unknown,
    signal: AbortSignal | undefined,
    onUpdate: unknown,
    tctx: unknown,
  ) => Promise<{
    content: { type: string; text: string }[];
    details: unknown;
    isError?: boolean;
  }>;
}

/**
 * A fake ExtensionAPI capturing registerCommand / registerTool. `commands`
 * is the live registry (what getCommands() reports); `seededCommands` are
 * names already taken by "other sources" (built-ins, other extensions).
 */
function makePi(seededCommands: string[] = []) {
  const commands = new Map<string, RegisteredCommand>();
  const registeredCommands: string[] = [];
  const registeredTools: RegisteredTool[] = [];
  const pi = {
    registerCommand: (name: string, def: RegisteredCommand) => {
      registeredCommands.push(name);
      commands.set(name, def);
    },
    getCommands: () => [
      ...seededCommands.map((name) => ({
        name,
        source: "built-in",
        description: "",
      })),
      ...Array.from(commands.entries()).map(([name, def]) => ({
        name,
        source: "extension",
        description: def.description ?? "",
      })),
    ],
    registerTool: (t: RegisteredTool) => {
      registeredTools.push(t);
    },
    getAllTools: () => [
      { name: "read" },
      { name: "bash" },
      ...registeredTools.map((t) => ({ name: t.name })),
    ],
  };
  return { pi, commands, registeredCommands, registeredTools };
}

interface MakeCtxOpts {
  mode?: "tui" | "rpc" | "json" | "print";
  hasUI?: boolean;
}

function makeCtx(
  cwd: string,
  sessionManager: unknown = null,
  opts: MakeCtxOpts = {},
) {
  const notifications: { message: string; level?: string }[] = [];
  const customCalls: ((
    tui: unknown,
    theme: unknown,
    keybindings: unknown,
    done: () => void,
  ) => unknown)[] = [];
  const ctx = {
    cwd,
    sessionManager,
    mode: opts.mode ?? "tui",
    hasUI: opts.hasUI ?? true,
    ui: {
      notify: (message: string, level?: "info" | "warning" | "error") => {
        notifications.push({ message, level });
      },
      custom: (
        factory: (
          tui: unknown,
          theme: unknown,
          keybindings: unknown,
          done: () => void,
        ) => unknown,
      ) => {
        customCalls.push(factory);
      },
    },
  };
  return {
    ctx: ctx as unknown as ExtensionCommandContext,
    notifications,
    customCalls,
  };
}

/** Write a minimal valid workflow def (single required arg "msg" by default). */
function writeWorkflow(
  wfDir: string,
  name: string,
  overrides: Record<string, unknown> = {},
): void {
  const doc = {
    name,
    version: 1,
    args: { msg: { type: "string", required: true } },
    nodes: { a: { type: "code", code: "(ctx) => 1" } },
    edges: [],
    ...overrides,
  };
  writeFileSync(join(wfDir, `${name}.json`), JSON.stringify(doc));
}

function readWorkflow(wfDir: string, name: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(wfDir, `${name}.json`), "utf8"));
}

// isSubagentProcess() reads process.env — the test runner itself may run as
// a subagent, so clear both markers (and restore them) around each test.
let savedSubagentEnv: { depth: string | undefined; marker: string | undefined };
function clearSubagentEnv(): void {
  savedSubagentEnv = {
    depth: process.env.PI_SUBAGENT_DEPTH,
    marker: process.env.LITTLE_CODER_SUBAGENT,
  };
  delete process.env.PI_SUBAGENT_DEPTH;
  delete process.env.LITTLE_CODER_SUBAGENT;
}
function restoreSubagentEnv(): void {
  const { depth, marker } = savedSubagentEnv;
  if (depth === undefined) delete process.env.PI_SUBAGENT_DEPTH;
  else process.env.PI_SUBAGENT_DEPTH = depth;
  if (marker === undefined) delete process.env.LITTLE_CODER_SUBAGENT;
  else process.env.LITTLE_CODER_SUBAGENT = marker;
}

// ---------------------------------------------------------------------------
// Hermetic project-trust fixture (file-wide)
// ---------------------------------------------------------------------------
//
// Every fixture cwd in this file lives under `fixturesRoot`, so the trust
// decision that matters is: fixturesRoot → trusted (the ancestor walk in
// project-trust.mjs grants it to every per-test project dir). The
// extension's load-time binding re-registration scans process.cwd() (the
// repo root), so that is trusted by the SAME fixture — this file never
// depends on the developer's real ~/.pi/agent/trust.json. The trust store
// itself is a throwaway PI_CODING_AGENT_DIR with a fixture-written
// trust.json (canonical keys via canonicalRepoKey, exactly how pi
// canonicalizes trust.json entries).

let fixturesRoot: string;
let agentDir: string;
let savedAgentDirEnv: string | undefined;

beforeAll(() => {
  fixturesRoot = mkdtempSync(join(tmpdir(), "lc-wf-fixtures-"));
  agentDir = mkdtempSync(join(tmpdir(), "lc-wf-agent-"));
  savedAgentDirEnv = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  writeFileSync(
    join(agentDir, "trust.json"),
    JSON.stringify({
      [canonicalRepoKey(fixturesRoot)]: true,
      [canonicalRepoKey(process.cwd())]: true,
    }),
  );
});

afterAll(() => {
  if (savedAgentDirEnv === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = savedAgentDirEnv;
  rmSync(fixturesRoot, { recursive: true, force: true });
  rmSync(agentDir, { recursive: true, force: true });
});

// project-trust.mjs memoizes the parsed trust map per agent dir — drop it
// per test so any per-test trust.json rewrite is observed.
beforeEach(() => {
  _clearTrustCacheForTests();
});

// ---------------------------------------------------------------------------
// /workflow-resume fixtures (branch ledger entries + sidecar layout)
// ---------------------------------------------------------------------------

/** A `workflow:run-state` ledger entry (the shape the runner appends). */
function workflowRunEntry(
  runId: string,
  phase: string,
  status: string,
  name: string,
): Record<string, unknown> {
  return {
    type: "custom",
    customType: CUSTOM_TYPE_WORKFLOW_RUN_STATE,
    data: { runId, command: "workflow", phase, status, commandArgs: name },
  };
}

/**
 * Write one stopped workflow run's sidecar under
 * `delegRoot/<sessionId>/`: the `<runId>/state.json` marker + the
 * `<runId>/phases/<node>.txt` per-node outputs (the same layout the runner
 * persists — see delegation-log.ts). `phaseFiles` maps node id → raw file
 * text (the runner JSON-encodes string | string[] node outputs).
 */
function writeWorkflowRunSidecar(
  delegRoot: string,
  sessionId: string,
  runId: string,
  marker: Record<string, unknown>,
  phaseFiles: Record<string, string>,
): void {
  const runDir = join(delegRoot, sessionId, runId);
  mkdirSync(join(runDir, "phases"), { recursive: true });
  writeFileSync(join(runDir, "state.json"), JSON.stringify(marker));
  for (const [nodeId, text] of Object.entries(phaseFiles)) {
    writeFileSync(join(runDir, "phases", `${nodeId}.txt`), text);
  }
}

/** A fake session manager: header id (→ sidecar dir) + branch ledger. */
function makeSessionManager(id: string, branch: unknown[]) {
  return {
    getHeader: () => ({ id }),
    getBranch: () => branch,
  };
}

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

describe("workflow-runner extension registration", () => {
  it("registers all workflow commands", () => {
    const { pi } = makePi();
    extension(pi as unknown as ExtensionAPI);
    const names = pi.getCommands().map((c) => c.name);
    for (const name of [
      "workflows",
      "workflow",
      "workflow-resume",
      "workflow-stop",
      "register-workflow-command",
      "unregister-workflow-command",
      "register-workflow-tool",
      "unregister-workflow-tool",
    ]) {
      expect(names).toContain(name);
    }
  });
});

// ---------------------------------------------------------------------------
// /workflow argument parsing (single-arg inline shorthand)
// ---------------------------------------------------------------------------

describe("/workflow argument parsing", () => {
  let tmp: string;
  let wfDir: string;
  let cwd: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(fixturesRoot, "lc-wf-idx-"));
    wfDir = join(tmp, "workflows");
    mkdirSync(wfDir, { recursive: true });
    cwd = join(tmp, "project");
    mkdirSync(cwd, { recursive: true });
    process.env.LITTLE_CODER_WORKFLOWS_DIR = wfDir;
    clearSubagentEnv();
    executeWorkflowMock.mockReset();
  });
  afterEach(() => {
    delete process.env.LITTLE_CODER_WORKFLOWS_DIR;
    restoreSubagentEnv();
    rmSync(tmp, { recursive: true, force: true });
  });

  async function invokeWorkflow(args: string, ctxCwd: string = cwd) {
    const fakePi = makePi();
    extension(fakePi.pi as unknown as ExtensionAPI);
    const cmd = fakePi.commands.get("workflow")!;
    const { ctx, notifications } = makeCtx(ctxCwd);
    await cmd.handler(args, ctx);
    return { fakePi, notifications };
  }

  it("hoists a raw string into the single declared arg", async () => {
    writeWorkflow(wfDir, "wf1");
    await invokeWorkflow("wf1 hello - world");
    expect(executeWorkflowMock).toHaveBeenCalledTimes(1);
    expect(executeWorkflowMock).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "wf1",
        args: { msg: "hello - world" },
      }),
    );
  });

  it("preserves internal whitespace runs in the raw single-arg shorthand", async () => {
    // The parser trims ONLY the outer edges of the raw rest — an internal
    // double space survives end-to-end into the declared arg.
    writeWorkflow(wfDir, "wf1");
    await invokeWorkflow("wf1 hello -  world");
    expect(executeWorkflowMock).toHaveBeenCalledTimes(1);
    expect(executeWorkflowMock).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "wf1",
        args: { msg: "hello -  world" },
      }),
    );
  });

  it("still parses JSON objects (existing behavior)", async () => {
    writeWorkflow(wfDir, "wf1");
    await invokeWorkflow('wf1 {"msg":"via json"}');
    expect(executeWorkflowMock).toHaveBeenCalledWith(
      expect.objectContaining({ args: { msg: "via json" } }),
    );
  });

  it("runs with empty args when the workflow declares none", async () => {
    writeWorkflow(wfDir, "wf0", { args: {} });
    await invokeWorkflow("wf0");
    expect(executeWorkflowMock).toHaveBeenCalledWith(
      expect.objectContaining({ name: "wf0", args: {} }),
    );
  });

  it("errors on malformed JSON", async () => {
    writeWorkflow(wfDir, "wf1");
    const { notifications } = await invokeWorkflow("wf1 {bad");
    expect(executeWorkflowMock).not.toHaveBeenCalled();
    expect(notifications.some((n) => n.message.includes("invalid JSON"))).toBe(
      true,
    );
  });

  it("lists the declared arg names for a bare string on multi-arg workflows", async () => {
    writeWorkflow(wfDir, "wf2", {
      args: { q: { type: "string" }, n: { type: "string" } },
    });
    const { notifications } = await invokeWorkflow("wf2 bare text");
    expect(executeWorkflowMock).not.toHaveBeenCalled();
    const err = notifications.find((n) => n.level === "error");
    expect(err?.message).toContain("q");
    expect(err?.message).toContain("n");
    expect(err?.message).toMatch(/JSON object/);
  });

  it("errors when a no-arg workflow gets raw text", async () => {
    writeWorkflow(wfDir, "wf0", { args: {} });
    const { notifications } = await invokeWorkflow("wf0 extra");
    expect(executeWorkflowMock).not.toHaveBeenCalled();
    expect(notifications.some((n) => n.message.includes("no arguments"))).toBe(
      true,
    );
  });

  it("still reports an unknown workflow", async () => {
    const { notifications } = await invokeWorkflow('missing {"a":1}');
    expect(executeWorkflowMock).not.toHaveBeenCalled();
    expect(notifications.some((n) => n.message.includes("not found"))).toBe(
      true,
    );
  });
});

// ---------------------------------------------------------------------------
// /register-workflow-command + /unregister-workflow-command
// ---------------------------------------------------------------------------

describe("workflow-as-command bindings", () => {
  let tmp: string;
  let wfDir: string;
  let cwd: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(fixturesRoot, "lc-wf-cmd-"));
    wfDir = join(tmp, "workflows");
    mkdirSync(wfDir, { recursive: true });
    cwd = join(tmp, "project");
    mkdirSync(cwd, { recursive: true });
    process.env.LITTLE_CODER_WORKFLOWS_DIR = wfDir;
    clearSubagentEnv();
    executeWorkflowMock.mockReset();
  });
  afterEach(() => {
    delete process.env.LITTLE_CODER_WORKFLOWS_DIR;
    restoreSubagentEnv();
    rmSync(tmp, { recursive: true, force: true });
  });

  async function loadExtension() {
    const fakePi = makePi();
    extension(fakePi.pi as unknown as ExtensionAPI);
    return fakePi;
  }

  async function invoke(
    fakePi: Awaited<ReturnType<typeof loadExtension>>,
    command: string,
    args: string,
  ) {
    const cmd = fakePi.commands.get(command)!;
    const { ctx, notifications } = makeCtx(cwd);
    await cmd.handler(args, ctx);
    return notifications;
  }

  it("registers + persists a command binding and runs through it", async () => {
    writeWorkflow(wfDir, "wf1");
    const fakePi = await loadExtension();

    const notes = await invoke(
      fakePi,
      "register-workflow-command",
      "wf1 mycmd",
    );
    expect(notes.at(-1)?.message).toContain("Registered /mycmd");
    expect(fakePi.registeredCommands).toContain("mycmd");
    expect(readWorkflow(wfDir, "wf1").command).toBe("mycmd");

    // The binding runs the SAME path as /workflow (name fixed, shorthand
    // parsing on the declared args).
    const bound = fakePi.commands.get("mycmd")!;
    const { ctx } = makeCtx(cwd);
    await bound.handler("hello - world", ctx);
    expect(executeWorkflowMock).toHaveBeenCalledWith(
      expect.objectContaining({ name: "wf1", args: { msg: "hello - world" } }),
    );
  });

  it("re-registers persisted bindings at load time", async () => {
    writeWorkflow(wfDir, "wf1", { command: "loaded-cmd" });
    const fakePi = await loadExtension();
    expect(fakePi.registeredCommands).toContain("loaded-cmd");
    expect(fakePi.commands.get("loaded-cmd")).toBeDefined();
  });

  it("refuses a command name already taken by another source", async () => {
    writeWorkflow(wfDir, "wf1");
    const fakePi = makePi(["read"]); // "read" is seeded as a built-in
    extension(fakePi.pi as unknown as ExtensionAPI);
    const notes = await invoke(fakePi, "register-workflow-command", "wf1 read");
    expect(notes.some((n) => n.message.includes("Refusing to register"))).toBe(
      true,
    );
    expect(readWorkflow(wfDir, "wf1").command).toBeUndefined();
  });

  it("rejects a malformed command name", async () => {
    writeWorkflow(wfDir, "wf1");
    const fakePi = await loadExtension();
    const notes = await invoke(
      fakePi,
      "register-workflow-command",
      "wf1 Bad-Cmd",
    );
    expect(notes.some((n) => n.message.includes("must match"))).toBe(true);
    expect(readWorkflow(wfDir, "wf1").command).toBeUndefined();
  });

  it("reports a missing workflow", async () => {
    const fakePi = await loadExtension();
    const notes = await invoke(
      fakePi,
      "register-workflow-command",
      "ghost mycmd",
    );
    expect(notes.some((n) => n.message.includes("not found"))).toBe(true);
  });

  it("requires exactly two tokens (usage)", async () => {
    const fakePi = await loadExtension();
    const notes = await invoke(fakePi, "register-workflow-command", "wf1");
    expect(notes.some((n) => n.message.includes("Usage:"))).toBe(true);
  });

  it("removes + persists the binding on unregister (with the session notice)", async () => {
    writeWorkflow(wfDir, "wf1", { command: "mycmd" });
    const fakePi = await loadExtension();
    const notes = await invoke(fakePi, "unregister-workflow-command", "wf1");
    expect(notes.at(-1)?.message).toContain("keeps /mycmd until restart");
    expect(readWorkflow(wfDir, "wf1").command).toBeUndefined();
  });

  it("reports when a workflow has no command binding", async () => {
    writeWorkflow(wfDir, "wf1");
    const fakePi = await loadExtension();
    const notes = await invoke(fakePi, "unregister-workflow-command", "wf1");
    expect(notes.some((n) => n.message.includes("no command binding"))).toBe(
      true,
    );
  });

  it("is disabled in subagent mode", async () => {
    writeWorkflow(wfDir, "wf1");
    process.env.LITTLE_CODER_SUBAGENT = "1";
    const fakePi = await loadExtension();
    const notes = await invoke(fakePi, "register-workflow-command", "wf1 x");
    expect(notes.some((n) => n.message.includes("subagent mode"))).toBe(true);
    expect(readWorkflow(wfDir, "wf1").command).toBeUndefined();
  });

  it("the bound command itself is guarded in subagent mode", async () => {
    writeWorkflow(wfDir, "wf1");
    const fakePi = await loadExtension();
    await invoke(fakePi, "register-workflow-command", "wf1 mycmd");
    // Subagent mode entered AFTER registration; the guard lives in the
    // bound handler (same guard as /workflow).
    process.env.LITTLE_CODER_SUBAGENT = "1";
    const bound = fakePi.commands.get("mycmd")!;
    const { ctx, notifications } = makeCtx(cwd);
    await bound.handler("hello", ctx);
    expect(notifications.some((n) => n.message.includes("subagent mode"))).toBe(
      true,
    );
    expect(executeWorkflowMock).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// /register-workflow-tool + /unregister-workflow-tool
// ---------------------------------------------------------------------------

describe("workflow-as-tool bindings", () => {
  let tmp: string;
  let wfDir: string;
  let cwd: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(fixturesRoot, "lc-wf-tool-"));
    wfDir = join(tmp, "workflows");
    mkdirSync(wfDir, { recursive: true });
    cwd = join(tmp, "project");
    mkdirSync(cwd, { recursive: true });
    process.env.LITTLE_CODER_WORKFLOWS_DIR = wfDir;
    clearSubagentEnv();
    executeWorkflowMock.mockReset();
  });
  afterEach(() => {
    delete process.env.LITTLE_CODER_WORKFLOWS_DIR;
    restoreSubagentEnv();
    rmSync(tmp, { recursive: true, force: true });
  });

  async function loadExtension() {
    const fakePi = makePi();
    extension(fakePi.pi as unknown as ExtensionAPI);
    return fakePi;
  }

  async function invoke(
    fakePi: Awaited<ReturnType<typeof loadExtension>>,
    command: string,
    args: string,
  ) {
    const cmd = fakePi.commands.get(command)!;
    const { ctx, notifications } = makeCtx(cwd);
    await cmd.handler(args, ctx);
    return notifications;
  }

  it("registers + persists a tool with derived params, and runs it", async () => {
    writeWorkflow(wfDir, "wf1", {
      args: {
        msg: {
          type: "string",
          required: true,
          description: "The message to process",
        },
      },
    });
    const fakePi = await loadExtension();

    const notes = await invoke(
      fakePi,
      "register-workflow-tool",
      "wf1 my_tool Runs the wf1 workflow on a message",
    );
    expect(notes.at(-1)?.message).toContain("Registered tool my_tool");
    expect(fakePi.registeredTools).toHaveLength(1);
    const def = fakePi.registeredTools[0];
    expect(def.name).toBe("my_tool");
    expect(def.parameters.properties?.msg).toBeTruthy();
    expect(def.parameters.required).toContain("msg");
    // The per-arg description flows into the TypeBox property.
    expect(
      (def.parameters.properties?.msg as { description?: string })?.description,
    ).toBe("The message to process");
    const doc = readWorkflow(wfDir, "wf1");
    expect(doc.tool).toBe("my_tool");
    expect(doc.toolDescription).toBe("Runs the wf1 workflow on a message");

    // Execute the tool: the terminal node output (result.md body) is the
    // tool result text.
    const resultFile = join(tmp, "result.md");
    writeFileSync(resultFile, "WORKFLOW OUTPUT");
    executeWorkflowMock.mockResolvedValue({
      ok: true,
      status: "ok",
      runId: "r1",
      resultPath: resultFile,
    });
    const tctx = { cwd, sessionManager: null, ui: undefined };
    const res = await def.execute(
      "tc1",
      { msg: "from tool" },
      undefined,
      null,
      tctx,
    );
    expect(res.isError).toBeUndefined();
    expect(res.content[0].text).toBe("WORKFLOW OUTPUT");
    expect(executeWorkflowMock).toHaveBeenCalledWith(
      expect.objectContaining({ name: "wf1", args: { msg: "from tool" } }),
    );
  });

  it("reports a failed run as an error tool result", async () => {
    writeWorkflow(wfDir, "wf1");
    const fakePi = await loadExtension();
    await invoke(fakePi, "register-workflow-tool", "wf1 my_tool d");
    executeWorkflowMock.mockResolvedValue({
      ok: false,
      status: "failed",
      runId: "r2",
      error: "boom",
    });
    const def = fakePi.registeredTools[0];
    const res = await def.execute("tc1", { msg: "x" }, undefined, null, {
      cwd,
      sessionManager: null,
      ui: undefined,
    });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain("failed (run r2)");
    expect(res.content[0].text).toContain("boom");
  });

  it("rejects cleanly in subagent mode", async () => {
    writeWorkflow(wfDir, "wf1");
    const fakePi = await loadExtension();
    await invoke(fakePi, "register-workflow-tool", "wf1 my_tool d");
    // Subagent mode is entered AFTER registration (registration itself is
    // interactive-only); the guard lives inside the tool's execute().
    process.env.LITTLE_CODER_SUBAGENT = "1";
    const def = fakePi.registeredTools[0];
    const res = await def.execute("tc1", {}, undefined, null, {
      cwd,
      sessionManager: null,
      ui: undefined,
    });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain("subagent mode");
    expect(executeWorkflowMock).not.toHaveBeenCalled();
  });

  it("re-registers persisted tool bindings at load time", async () => {
    writeWorkflow(wfDir, "wf1", {
      tool: "persisted_tool",
      toolDescription: "Persisted.",
    });
    const fakePi = await loadExtension();
    expect(fakePi.registeredTools.map((t) => t.name)).toContain(
      "persisted_tool",
    );
  });

  it("refuses a tool name already registered (any source)", async () => {
    writeWorkflow(wfDir, "wf1");
    const fakePi = await loadExtension();
    const notes = await invoke(fakePi, "register-workflow-tool", "wf1 read d");
    expect(notes.some((n) => n.message.includes("Refusing to register"))).toBe(
      true,
    );
    expect(readWorkflow(wfDir, "wf1").tool).toBeUndefined();
  });

  it("requires a non-empty description (usage)", async () => {
    writeWorkflow(wfDir, "wf1");
    const fakePi = await loadExtension();
    const notes = await invoke(fakePi, "register-workflow-tool", "wf1 my_tool");
    expect(notes.some((n) => n.message.includes("Usage:"))).toBe(true);
    expect(readWorkflow(wfDir, "wf1").tool).toBeUndefined();
  });

  it("removes + persists the binding on unregister (with the session notice)", async () => {
    writeWorkflow(wfDir, "wf1", { tool: "my_tool", toolDescription: "d" });
    const fakePi = await loadExtension();
    const notes = await invoke(fakePi, "unregister-workflow-tool", "wf1");
    expect(notes.at(-1)?.message).toContain(
      "keeps the my_tool tool until restart",
    );
    const doc = readWorkflow(wfDir, "wf1");
    expect(doc.tool).toBeUndefined();
    expect(doc.toolDescription).toBeUndefined();
  });

  it("reports when a workflow has no tool binding", async () => {
    writeWorkflow(wfDir, "wf1");
    const fakePi = await loadExtension();
    const notes = await invoke(fakePi, "unregister-workflow-tool", "wf1");
    expect(notes.some((n) => n.message.includes("no tool binding"))).toBe(true);
  });

  it("is disabled in subagent mode", async () => {
    writeWorkflow(wfDir, "wf1");
    process.env.LITTLE_CODER_SUBAGENT = "1";
    const fakePi = await loadExtension();
    const notes = await invoke(fakePi, "register-workflow-tool", "wf1 t d");
    expect(notes.some((n) => n.message.includes("subagent mode"))).toBe(true);
    expect(readWorkflow(wfDir, "wf1").tool).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// /workflow-resume (args + per-node seedValues wiring)
// ---------------------------------------------------------------------------

describe("/workflow-resume", () => {
  let tmp: string;
  let wfDir: string;
  let cwd: string;
  let delegRoot: string;
  const sessionId = "sess-wf-1";
  const runId = "w1";

  /** Ledger for a run that FAILED at node n3 after n1 + n2 completed. */
  const failedBranch = [
    workflowRunEntry(runId, "start", "running", "wf1"),
    workflowRunEntry(runId, "n1", "ok", "wf1"),
    workflowRunEntry(runId, "n2", "ok", "wf1"),
    workflowRunEntry(runId, "n3", "failed", "wf1"),
    workflowRunEntry(runId, "end", "failed", "wf1"),
  ];

  beforeEach(() => {
    tmp = mkdtempSync(join(fixturesRoot, "lc-wf-resume-"));
    wfDir = join(tmp, "workflows");
    mkdirSync(wfDir, { recursive: true });
    cwd = join(tmp, "project");
    mkdirSync(cwd, { recursive: true });
    delegRoot = mkdtempSync(join(fixturesRoot, "lc-wf-deleg-"));
    process.env.LITTLE_CODER_WORKFLOWS_DIR = wfDir;
    process.env.LITTLE_CODER_DELEGATIONS_DIR = delegRoot;
    clearSubagentEnv();
    executeWorkflowMock.mockReset();
  });
  afterEach(() => {
    delete process.env.LITTLE_CODER_WORKFLOWS_DIR;
    delete process.env.LITTLE_CODER_DELEGATIONS_DIR;
    restoreSubagentEnv();
    rmSync(tmp, { recursive: true, force: true });
    rmSync(delegRoot, { recursive: true, force: true });
  });

  /** The fixture run: wf1({q}) failed at n3; the marker carries the
   * original args + per-node status; n1/n2 have persisted outputs, n3's
   * phase file is MALFORMED (must be skipped, not crash the resume). */
  function writeFixtureRun(): void {
    writeWorkflowRunSidecar(
      delegRoot,
      sessionId,
      runId,
      {
        runId,
        command: "workflow",
        prompt: "wf1",
        cwd,
        status: "failed",
        startedAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        workflowArgs: { q: "hello -  world" },
        nodes: {
          n1: { status: "ok" },
          n2: { status: "ok" },
          n3: { status: "failed" },
        },
      },
      {
        n1: JSON.stringify("done-1"),
        n2: JSON.stringify(["a", "b"]),
        n3: "not valid json {",
      },
    );
  }

  async function invokeResume(args: string, ctxCwd: string = cwd) {
    const fakePi = makePi();
    extension(fakePi.pi as unknown as ExtensionAPI);
    const cmd = fakePi.commands.get("workflow-resume")!;
    const { ctx, notifications } = makeCtx(
      ctxCwd,
      makeSessionManager(sessionId, failedBranch),
    );
    await cmd.handler(args, ctx);
    return { fakePi, notifications };
  }

  it("re-runs with the ORIGINAL args and seeds each completed node's persisted output", async () => {
    writeWorkflow(wfDir, "wf1", {
      args: { q: { type: "string", required: true } },
    });
    writeFixtureRun();
    const { notifications } = await invokeResume(runId);

    expect(executeWorkflowMock).toHaveBeenCalledTimes(1);
    const call = executeWorkflowMock.mock.calls[0][0] as {
      name: string;
      args: Record<string, string>;
      runKey: string;
      resume?: {
        fromRunId: string;
        seedValues: Map<string, string | string[]>;
      };
    };
    expect(call.name).toBe("wf1");
    // args come from the marker's workflowArgs (the original run's, with
    // the internal double space intact) — never dropped on resume.
    expect(call.args).toEqual({ q: "hello -  world" });
    expect(call.runKey).toBe(sessionId);
    // resume: fromRunId + seedValues built from the completed nodes' phase
    // files. n3's malformed file is skipped (that node simply re-runs).
    expect(call.resume).toBeDefined();
    expect(call.resume!.fromRunId).toBe(runId);
    const seeds = call.resume!.seedValues;
    expect(seeds).toBeInstanceOf(Map);
    expect(seeds.size).toBe(2);
    expect(seeds.get("n1")).toBe("done-1");
    expect(seeds.get("n2")).toEqual(["a", "b"]);
    expect(seeds.has("n3")).toBe(false);
    // The user sees what is being reused.
    expect(
      notifications.some((n) =>
        n.message.includes("reusing 2 completed nodes"),
      ),
    ).toBe(true);
  });

  it("reports the runId when the workflow def is missing (not a crash)", async () => {
    // No wf1 def in the override dir — the resume cannot re-run it.
    writeFixtureRun();
    const { notifications } = await invokeResume(runId);
    expect(executeWorkflowMock).not.toHaveBeenCalled();
    expect(
      notifications.some((n) => n.message.includes('Workflow "wf1" not found')),
    ).toBe(true);
  });

  it("latestWorkflowRun (via /workflows) skips a NEWER non-workflow marker", async () => {
    // Two run dirs in the session's sidecar: a WORKFLOW marker (older mtime)
    // and a pipeline marker (newer mtime). newestWorkflowRunMarker must
    // skip the newer non-workflow one and return the workflow marker.
    writeWorkflow(wfDir, "wf1");
    const t = Date.now() / 1000;
    writeWorkflowRunSidecar(
      delegRoot,
      sessionId,
      "wA",
      {
        runId: "wA",
        command: "workflow",
        status: "failed",
        commandArgs: "wf1",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
      {},
    );
    writeWorkflowRunSidecar(
      delegRoot,
      sessionId,
      "pB",
      {
        runId: "pB",
        command: "review",
        status: "ok",
        commandArgs: "review",
        updatedAt: "2026-01-02T00:00:00.000Z",
      },
      {},
    );
    // Force the pipeline marker to be the NEWER of the two (mtime drives
    // the newest-first scan).
    utimesSync(join(delegRoot, sessionId, "wA", "state.json"), t, t);
    utimesSync(join(delegRoot, sessionId, "pB", "state.json"), t + 60, t + 60);

    const fakePi = makePi();
    extension(fakePi.pi as unknown as ExtensionAPI);
    const cmd = fakePi.commands.get("workflows")!;
    const { ctx, notifications } = makeCtx(
      cwd,
      makeSessionManager(sessionId, []),
    );
    await cmd.handler("", ctx);
    const msg =
      notifications
        .map((n) => n.message)
        .find((m) => m.includes("Last run:")) ?? "";
    // The workflow marker (not the newer pipeline one) is the "Last run".
    expect(msg).toContain("Last run: wf1 — failed (2026-01-01T00:00:00.000Z)");
    expect(msg).not.toContain("pB");
  });
});

// ---------------------------------------------------------------------------
// Untrusted project-scope refusal (the fail-closed trust gate)
// ---------------------------------------------------------------------------

describe("untrusted project-scope refusal (fail-closed trust gate)", () => {
  let tmp: string;
  let wfDir: string;
  let cwd: string;
  let untrustedRoot: string;
  let untrustedCwd: string;
  let delegRoot: string;
  const sessionId = "sess-wf-2";
  const runId = "w9";

  beforeEach(() => {
    tmp = mkdtempSync(join(fixturesRoot, "lc-wf-untr-"));
    wfDir = join(tmp, "workflows");
    mkdirSync(wfDir, { recursive: true });
    cwd = join(tmp, "project");
    mkdirSync(cwd, { recursive: true });
    // A project OUTSIDE the trusted fixture root: a sibling temp tree (its
    // real path is not under canonicalRepoKey(fixturesRoot), and nothing
    // trusts it — the decision fails closed to defaultProjectTrust, which
    // is unset in the fixture agent dir).
    untrustedRoot = mkdtempSync(join(tmpdir(), "lc-wf-untrusted-"));
    untrustedCwd = join(untrustedRoot, "project");
    mkdirSync(untrustedCwd, { recursive: true });
    delegRoot = mkdtempSync(join(fixturesRoot, "lc-wf-deleg2-"));
    process.env.LITTLE_CODER_WORKFLOWS_DIR = wfDir;
    process.env.LITTLE_CODER_DELEGATIONS_DIR = delegRoot;
    clearSubagentEnv();
    executeWorkflowMock.mockReset();
  });
  afterEach(() => {
    delete process.env.LITTLE_CODER_WORKFLOWS_DIR;
    delete process.env.LITTLE_CODER_DELEGATIONS_DIR;
    restoreSubagentEnv();
    rmSync(tmp, { recursive: true, force: true });
    rmSync(delegRoot, { recursive: true, force: true });
    rmSync(untrustedRoot, { recursive: true, force: true });
  });

  async function loadExtension() {
    const fakePi = makePi();
    extension(fakePi.pi as unknown as ExtensionAPI);
    return fakePi;
  }

  it("refuses /workflow for an untrusted project (no run, a warning)", async () => {
    writeWorkflow(wfDir, "wf1");
    const fakePi = await loadExtension();
    const cmd = fakePi.commands.get("workflow")!;
    const { ctx, notifications } = makeCtx(untrustedCwd);
    await cmd.handler("wf1 hello", ctx);
    expect(executeWorkflowMock).not.toHaveBeenCalled();
    const warn = notifications.find(
      (n) => n.level === "warning" && n.message.includes("not trusted"),
    );
    expect(warn?.message).toContain(`Workflow "wf1" is project-scoped`);
  });

  it("refuses /workflow-resume for an untrusted project (no run, a warning)", async () => {
    writeWorkflow(wfDir, "wf1", {
      args: { q: { type: "string", required: true } },
    });
    const branch = [
      workflowRunEntry(runId, "start", "running", "wf1"),
      workflowRunEntry(runId, "n1", "ok", "wf1"),
      workflowRunEntry(runId, "end", "failed", "wf1"),
    ];
    writeWorkflowRunSidecar(
      delegRoot,
      sessionId,
      runId,
      {
        runId,
        command: "workflow",
        prompt: "wf1",
        cwd: untrustedCwd,
        status: "failed",
        startedAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        workflowArgs: { q: "x" },
        nodes: { n1: { status: "ok" } },
      },
      { n1: JSON.stringify("done") },
    );
    const fakePi = await loadExtension();
    const cmd = fakePi.commands.get("workflow-resume")!;
    const { ctx, notifications } = makeCtx(
      untrustedCwd,
      makeSessionManager(sessionId, branch),
    );
    await cmd.handler(runId, ctx);
    expect(executeWorkflowMock).not.toHaveBeenCalled();
    const warn = notifications.find(
      (n) => n.level === "warning" && n.message.includes("not trusted"),
    );
    expect(warn?.message).toContain(`Workflow "wf1" is project-scoped`);
  });

  it("hides project workflows in /workflows for an untrusted project", async () => {
    writeWorkflow(wfDir, "wf1");
    const fakePi = await loadExtension();
    const cmd = fakePi.commands.get("workflows")!;
    const { ctx, notifications } = makeCtx(untrustedCwd);
    await cmd.handler("", ctx);
    expect(executeWorkflowMock).not.toHaveBeenCalled();
    const msg = notifications.find((n) =>
      n.message.includes("hidden"),
    )?.message;
    expect(msg).toContain(
      "1 project-scoped workflow(s) hidden (project not trusted — /trust to enable).",
    );
    // The hidden workflow is not listed at all.
    expect(msg).not.toContain("wf1");
  });
});

// ---------------------------------------------------------------------------
// Run trust gate on the OTHER runWorkflowByName surfaces (bound command /
// bound tool) — the gate is checked AT RUN TIME, so a trust REVOCATION
// after a binding was registered in a then-trusted project must still
// refuse the run (registration visibility is not a run-time grant)
// ---------------------------------------------------------------------------

describe("run trust gate on bound surfaces (revoked after registration)", () => {
  let tmp: string;
  let wfDir: string;
  let cwd: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(fixturesRoot, "lc-wf-runtrust-"));
    wfDir = join(tmp, "workflows");
    mkdirSync(wfDir, { recursive: true });
    cwd = join(tmp, "project");
    mkdirSync(cwd, { recursive: true });
    process.env.LITTLE_CODER_WORKFLOWS_DIR = wfDir;
    clearSubagentEnv();
    executeWorkflowMock.mockReset();
  });
  afterEach(() => {
    delete process.env.LITTLE_CODER_WORKFLOWS_DIR;
    restoreSubagentEnv();
    rmSync(tmp, { recursive: true, force: true });
  });

  async function loadExtension() {
    const fakePi = makePi();
    extension(fakePi.pi as unknown as ExtensionAPI);
    return fakePi;
  }

  async function invoke(
    fakePi: Awaited<ReturnType<typeof loadExtension>>,
    command: string,
    args: string,
  ) {
    const cmd = fakePi.commands.get(command)!;
    const { ctx, notifications } = makeCtx(cwd);
    await cmd.handler(args, ctx);
    return notifications;
  }

  /** Revoke ALL trust by emptying the fixture agent dir's trust.json (the
   *  canonical fixture-root entry, written with canonicalRepoKey in
   *  beforeAll, is gone → the ancestor walk fails closed). Returns the
   *  restore function: the trust fixture is file-wide, so the revocation
   *  must not leak into later tests. */
  function revokeFixtureTrust(): () => void {
    const trustPath = join(agentDir, "trust.json");
    const original = readFileSync(trustPath, "utf8");
    writeFileSync(trustPath, JSON.stringify({}));
    _clearTrustCacheForTests();
    return () => {
      writeFileSync(trustPath, original);
      _clearTrustCacheForTests();
    };
  }

  it("bound command: trust revoked after registration → the run is refused (no execute, a warning)", async () => {
    writeWorkflow(wfDir, "wf1");
    const fakePi = await loadExtension();
    const notes = await invoke(
      fakePi,
      "register-workflow-command",
      "wf1 mycmd",
    );
    expect(notes.at(-1)?.message).toContain("Registered /mycmd");

    // Sanity: while the project is trusted, the bound command RUNS.
    const bound = fakePi.commands.get("mycmd")!;
    const run1 = makeCtx(cwd);
    await bound.handler("hello", run1.ctx);
    expect(executeWorkflowMock).toHaveBeenCalledTimes(1);

    const restoreTrust = revokeFixtureTrust();
    try {
      // The SAME bound command, re-invoked: runWorkflowByName re-checks
      // trust at RUN TIME, so the revocation (made after registration)
      // must win over the binding's existence.
      const run2 = makeCtx(cwd);
      await bound.handler("hello again", run2.ctx);
      expect(executeWorkflowMock).toHaveBeenCalledTimes(1);
      const warn = run2.notifications.find(
        (n) => n.level === "warning" && n.message.includes("not trusted"),
      );
      expect(warn?.message).toContain('Workflow "wf1" is project-scoped');
      expect(warn?.message).toContain(
        "trust the project (/trust) to run project workflows.",
      );
    } finally {
      restoreTrust();
    }
  });

  it("bound tool: trust revoked after registration → the run is refused (isError result, no execute)", async () => {
    writeWorkflow(wfDir, "wf1");
    const fakePi = await loadExtension();
    const notes = await invoke(
      fakePi,
      "register-workflow-tool",
      "wf1 my_tool d",
    );
    expect(notes.at(-1)?.message).toContain("Registered tool my_tool");

    // Sanity: while the project is trusted, the tool RUNS.
    const resultFile = join(tmp, "result.md");
    writeFileSync(resultFile, "WORKFLOW OUTPUT");
    executeWorkflowMock.mockResolvedValue({
      ok: true,
      status: "ok",
      runId: "r1",
      resultPath: resultFile,
    });
    const def = fakePi.registeredTools[0];
    const tctx = { cwd, sessionManager: null, ui: undefined };
    const res1 = await def.execute(
      "tc1",
      { msg: "first" },
      undefined,
      null,
      tctx,
    );
    expect(res1.isError).toBeUndefined();
    expect(executeWorkflowMock).toHaveBeenCalledTimes(1);

    const restoreTrust = revokeFixtureTrust();
    try {
      // Second invocation of the SAME tool: the run-time gate refuses.
      const res2 = await def.execute(
        "tc2",
        { msg: "second" },
        undefined,
        null,
        tctx,
      );
      expect(executeWorkflowMock).toHaveBeenCalledTimes(1);
      expect(res2.isError).toBe(true);
      expect(res2.content[0].text).toContain("not trusted");
      expect(res2.content[0].text).toContain(
        'Workflow "wf1" is project-scoped',
      );
    } finally {
      restoreTrust();
    }
  });
});

// ---------------------------------------------------------------------------
// Untrusted shadow run-gate corner: the "run" rule keys off the project
// file's DISK PRESENCE, not the effective scope — a MALFORMED project file
// that shadows a loadable same-named GLOBAL workflow still refuses the
// run. (The refusal describe's LITTLE_CODER_WORKFLOWS_DIR override mode is
// single-dir and cannot shadow; this needs the two-dir project→global
// layout, with the global dir redirected through a temp HOME — the
// HOME-redirect pattern from workflow-editor.test.ts.)
// ---------------------------------------------------------------------------

describe("untrusted shadow run-gate corner (malformed project file shadows a loadable global)", () => {
  let untrustedRoot: string;
  let untrustedCwd: string;
  let home: string;
  let savedHome: string | undefined;

  beforeEach(() => {
    // A project OUTSIDE the trusted fixture root (same shape as the
    // refusal describe): nothing trusts it — the decision fails closed.
    untrustedRoot = mkdtempSync(join(tmpdir(), "lc-wf-shadow-"));
    untrustedCwd = join(untrustedRoot, "project");
    mkdirSync(untrustedCwd, { recursive: true });
    // The malformed PROJECT-scope file: PRESENT on disk (the run gate's
    // key) but unparseable (so it does not shadow the global's
    // loadability — loadWorkflow falls through to the global def).
    const projectWfDir = join(untrustedCwd, ".little-coder", "workflows");
    mkdirSync(projectWfDir, { recursive: true });
    writeFileSync(join(projectWfDir, "wf1.json"), "{ not json");
    // The loadable same-named GLOBAL workflow in a redirected HOME (the
    // file-wide PI_CODING_AGENT_DIR keeps the trust/settings store pinned
    // to the fixture agent dir independently of HOME).
    savedHome = process.env.HOME;
    home = mkdtempSync(join(tmpdir(), "lc-wf-home-shadow-"));
    process.env.HOME = home;
    const globalWfDir = join(home, ".little-coder", "workflows");
    mkdirSync(globalWfDir, { recursive: true });
    writeWorkflow(globalWfDir, "wf1");
    // NO LITTLE_CODER_WORKFLOWS_DIR: the single-dir override doubles as
    // the project dir and cannot produce a project→global shadow.
    delete process.env.LITTLE_CODER_WORKFLOWS_DIR;
    clearSubagentEnv();
    executeWorkflowMock.mockReset();
  });
  afterEach(() => {
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    delete process.env.LITTLE_CODER_WORKFLOWS_DIR;
    restoreSubagentEnv();
    rmSync(untrustedRoot, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  it("refuses the run of a loadable global SHADOWED by a malformed untrusted project file (the trust gate, not not-found)", async () => {
    const fakePi = makePi();
    extension(fakePi.pi as unknown as ExtensionAPI);
    const cmd = fakePi.commands.get("workflow")!;
    const { ctx, notifications } = makeCtx(untrustedCwd);
    await cmd.handler("wf1 hello", ctx);
    expect(executeWorkflowMock).not.toHaveBeenCalled();
    const warn = notifications.find(
      (n) => n.level === "warning" && n.message.includes("not trusted"),
    );
    expect(warn?.message).toContain('Workflow "wf1" is project-scoped');
    // The global def IS loadable — the refusal must be the TRUST gate, not
    // a "not found" (and not an arg-parsing or validation error).
    expect(notifications.some((n) => n.message.includes("not found"))).toBe(
      false,
    );
  });
});

// ---------------------------------------------------------------------------
// /workflow-stop — the handler reports how many runs the stop reached
// ---------------------------------------------------------------------------

describe("/workflow-stop", () => {
  beforeEach(() => {
    stopWorkflowRunMock.mockReset();
    stopWorkflowRunMock.mockReturnValue(0);
  });

  async function invokeStop(sessionManager: unknown = null) {
    const fakePi = makePi();
    extension(fakePi.pi as unknown as ExtensionAPI);
    const cmd = fakePi.commands.get("workflow-stop");
    expect(cmd).toBeDefined();
    const { ctx, notifications } = makeCtx(
      "/tmp/wf-stop-fixture-cwd",
      sessionManager,
    );
    await cmd!.handler("", ctx);
    return { fakePi, notifications };
  }

  it("reports the no-op message (warning) when nothing is in flight", async () => {
    stopWorkflowRunMock.mockReturnValue(0);
    const { notifications } = await invokeStop();
    const note = notifications.at(-1);
    expect(note?.message).toBe("No in-flight workflow to stop.");
    expect(note?.level).toBe("warning");
    // The handler stops under this session's run key ("default" without a
    // session id) — the registry is keyed by runKey, not a global flag.
    expect(stopWorkflowRunMock).toHaveBeenCalledWith("default");
  });

  it("reports the single-run message when one run is in flight", async () => {
    stopWorkflowRunMock.mockReturnValue(1);
    const { notifications } = await invokeStop();
    const note = notifications.at(-1);
    expect(note?.message).toBe(
      "Workflow stop requested — aborting the in-flight run.",
    );
    expect(note?.level).toBe("info");
  });

  it("reports the run count when several runs from the session are in flight", async () => {
    stopWorkflowRunMock.mockReturnValue(2);
    const { notifications } = await invokeStop(
      makeSessionManager("sess-stop", []),
    );
    const note = notifications.at(-1);
    expect(note?.message).toBe(
      "Workflow stop requested — aborting 2 in-flight runs.",
    );
    expect(note?.level).toBe("info");
    // Concurrent runs share the SESSION's runKey — the handler must pass the
    // session id (not "default") so the stop reaches them all.
    expect(stopWorkflowRunMock).toHaveBeenCalledWith("sess-stop");
  });
});

// ---------------------------------------------------------------------------
// Trust-gated settings precedence (an untrusted project cannot RAISE caps)
// ---------------------------------------------------------------------------
//
// Invariant pinned here (enforced in index.ts resolveWorkflowSettings →
// resolveKey(r, "workflows", trusted), trusted =
// isProjectTrustedFailClosed(cwd, defaultProjectTrust)): a project's
// <cwd>/.pi/settings.json may RAISE the fan-out / subagent caps ONLY when
// the project is trusted. When untrusted the project scope is ignored
// ENTIRELY (resolveKey drops it before the global → pkg-shipped fallback),
// so a hostile repo cannot spend the user's machine on a huge fan-out run.
// The workflow run itself is GLOBAL here (a temp HOME's
// ~/.little-coder/workflows — os.homedir() honors $HOME, while the file-
// wide PI_CODING_AGENT_DIR pins the settings/trust scopes to the fixture
// agent dir independently of HOME), so the run is NOT refused by the
// project-scope trust GATE (that gate is pinned by the refusal block
// above) — this block pins the SETTINGS precedence, the other half of the
// trust story.

describe("trust-gated settings precedence (untrusted project cannot raise caps)", () => {
  let tmp: string;
  let cwd: string;
  let untrustedRoot: string;
  let untrustedCwd: string;
  let delegRoot: string;
  let home: string;
  let savedHome: string | undefined;

  // The raised caps both projects attempt to configure identically.
  const raisedCaps = { maxFanOut: 512, maxSubagentsPerRun: 32 };

  /** Seed <dir>/.pi/settings.json with the raised-cap workflows block —
   *  the exact shape readLittleCoderScope reads (the little_coder
   *  namespace of the per-repo settings file). */
  function seedProjectSettings(dir: string): void {
    mkdirSync(join(dir, ".pi"), { recursive: true });
    writeFileSync(
      join(dir, ".pi", "settings.json"),
      JSON.stringify({ little_coder: { workflows: raisedCaps } }),
    );
  }

  /** Run the GLOBAL workflow "wf1" from <runCwd> through the real command
   *  handler (the mocked runner captures the settings argument). */
  async function runGlobalWorkflow(runCwd: string) {
    const fakePi = makePi();
    extension(fakePi.pi as unknown as ExtensionAPI);
    const cmd = fakePi.commands.get("workflow")!;
    const { ctx, notifications } = makeCtx(runCwd);
    await cmd.handler("wf1 hello", ctx);
    return notifications;
  }

  beforeEach(() => {
    tmp = mkdtempSync(join(fixturesRoot, "lc-wf-caps-"));
    cwd = join(tmp, "project");
    mkdirSync(cwd, { recursive: true });
    // A project OUTSIDE the trusted fixture root (same shape as the
    // refusal block): its real path is not under
    // canonicalRepoKey(fixturesRoot) and nothing trusts it — the
    // decision fails closed (defaultProjectTrust is unset in the
    // fixture agent dir).
    untrustedRoot = mkdtempSync(join(tmpdir(), "lc-wf-untrusted-caps-"));
    untrustedCwd = join(untrustedRoot, "project");
    mkdirSync(untrustedCwd, { recursive: true });
    delegRoot = mkdtempSync(join(fixturesRoot, "lc-wf-deleg-caps-"));
    // GLOBAL scope for the run's workflow: a temp HOME's
    // ~/.little-coder/workflows (see the section note).
    savedHome = process.env.HOME;
    home = mkdtempSync(join(tmpdir(), "lc-wf-home-caps-"));
    process.env.HOME = home;
    const globalWfDir = join(home, ".little-coder", "workflows");
    mkdirSync(globalWfDir, { recursive: true });
    writeWorkflow(globalWfDir, "wf1");
    // NO LITTLE_CODER_WORKFLOWS_DIR on purpose: under that override the
    // single dir doubles as the PROJECT dir for every cwd, so the
    // project-scope trust gate would refuse the untrusted run before
    // settings are ever resolved.
    process.env.LITTLE_CODER_DELEGATIONS_DIR = delegRoot;
    clearSubagentEnv();
    executeWorkflowMock.mockReset();
  });

  afterEach(() => {
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    delete process.env.LITTLE_CODER_DELEGATIONS_DIR;
    restoreSubagentEnv();
    rmSync(tmp, { recursive: true, force: true });
    rmSync(delegRoot, { recursive: true, force: true });
    rmSync(untrustedRoot, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  it("trusted project: the raised project caps reach the runner", async () => {
    seedProjectSettings(cwd);
    await runGlobalWorkflow(cwd);
    // The run was NOT refused (global scope) and the TRUSTED project's
    // raised caps reached the runner (the project scope won the
    // trust-gated precedence).
    expect(executeWorkflowMock).toHaveBeenCalledTimes(1);
    expect(executeWorkflowMock).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "wf1",
        settings: expect.objectContaining({
          maxFanOut: 512,
          maxSubagentsPerRun: 32,
          // codeNodeTimeoutMs is not seeded — the fallback default must
          // still apply (a cap raise never smuggles in other values).
          codeNodeTimeoutMs: DEFAULT_CODE_NODE_TIMEOUT_MS,
        }),
      }),
    );
  });

  it("untrusted project: the raised caps are IGNORED (defaults reach the runner)", async () => {
    seedProjectSettings(untrustedCwd);
    const notifications = await runGlobalWorkflow(untrustedCwd);
    // The run proceeds — global scope is NOT trust-gated (the refusal
    // gate only covers project-scoped defs) — so this pins WHICH caps
    // the runner received, not a refusal.
    expect(notifications.some((n) => n.message.includes("not trusted"))).toBe(
      false,
    );
    expect(executeWorkflowMock).toHaveBeenCalledTimes(1);
    expect(executeWorkflowMock).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "wf1",
        // The untrusted project's raised caps are dropped (the project
        // scope is ignored ENTIRELY) — the defaults reach the runner.
        settings: expect.objectContaining({
          maxFanOut: DEFAULT_MAX_FAN_OUT,
          maxSubagentsPerRun: DEFAULT_MAX_SUBAGENTS_PER_RUN,
          codeNodeTimeoutMs: DEFAULT_CODE_NODE_TIMEOUT_MS,
        }),
      }),
    );
  });
});

// ---------------------------------------------------------------------------
// /workflow-edit — the TUI editor entry (command-level gates)
// ---------------------------------------------------------------------------

describe("/workflow-edit command", () => {
  let tmp: string; // untrusted area (os.tmpdir)
  let trustedTmp: string; // under fixturesRoot → trusted
  let wfDir: string;
  let cwd: string;
  let untrustedCwd: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "lc-wf-edit-cmd-"));
    trustedTmp = mkdtempSync(join(fixturesRoot, "lc-wf-edit-"));
    wfDir = join(tmp, "workflows");
    mkdirSync(wfDir, { recursive: true });
    cwd = join(trustedTmp, "project");
    mkdirSync(cwd, { recursive: true });
    untrustedCwd = join(tmp, "untrusted-project");
    mkdirSync(untrustedCwd, { recursive: true });
    process.env.LITTLE_CODER_WORKFLOWS_DIR = wfDir;
    clearSubagentEnv();
  });
  afterEach(() => {
    delete process.env.LITTLE_CODER_WORKFLOWS_DIR;
    restoreSubagentEnv();
    rmSync(tmp, { recursive: true, force: true });
    rmSync(trustedTmp, { recursive: true, force: true });
  });

  function loadExtension() {
    const fakePi = makePi();
    extension(fakePi.pi as unknown as ExtensionAPI);
    return fakePi;
  }

  it("is registered with trust-filtered name completions", () => {
    // The module-level completion memo is shared across tests — clear for
    // a cold start (a stale memo from an earlier test would mask the
    // trust-filtering assertions).
    _clearWorkflowEditCompletionMemoForTests();
    writeWorkflow(wfDir, "wf-alpha");
    writeWorkflow(wfDir, "wf-beta");
    const fakePi = loadExtension();
    const cmd: any = fakePi.commands.get("workflow-edit");
    expect(cmd).toBeDefined();
    expect(typeof cmd.getArgumentCompletions).toBe("function");
    expect(cmd.getArgumentCompletions("wf-a")).toEqual([
      { value: "wf-alpha", label: "wf-alpha" },
    ]);
    expect(cmd.getArgumentCompletions("zz")).toEqual([]);
    // (Completions resolve against process.cwd() — the arg completer has no
    //  command ctx; the per-project trust filter lives in the open/pick gates.)
  });

  it("completions: null for empty / whitespace-only / internal-space prefixes", () => {
    // Same shared-memo hygiene as the completions test above.
    _clearWorkflowEditCompletionMemoForTests();
    const fakePi = loadExtension();
    const cmd: any = fakePi.commands.get("workflow-edit");
    expect(cmd.getArgumentCompletions("")).toBeNull();
    expect(cmd.getArgumentCompletions("   ")).toBeNull();
    expect(cmd.getArgumentCompletions("a b")).toBeNull();
  });

  it("completions: 2s TTL memo expires on the (fake) clock; the seam clears it early", () => {
    writeWorkflow(wfDir, "wf-memo");
    const fakePi = loadExtension();
    const cmd: any = fakePi.commands.get("workflow-edit");
    // The module-level memo is shared across tests — clear for a cold start.
    _clearWorkflowEditCompletionMemoForTests();
    // Deterministic clock: the memo's 2s TTL is Date.now()-based, and the
    // fake clock starts at the real current time — expiry is
    // vi.advanceTimersByTime away, never a wall-clock race (a slow CI pass
    // taking >2s mid-test used to expire the memo and flake this test).
    vi.useFakeTimers();
    try {
      expect(cmd.getArgumentCompletions("wf-memo")).toEqual([
        { value: "wf-memo", label: "wf-memo" },
      ]);
      // A second workflow lands on disk, but the memo is still warm
      // (2s TTL): the cold path was not re-run → the new name is NOT listed.
      writeWorkflow(wfDir, "wf-memo2");
      expect(cmd.getArgumentCompletions("wf-memo")).toEqual([
        { value: "wf-memo", label: "wf-memo" },
      ]);
      // The TTL elapses (advance the fake clock 2s + 1ms) → the cold path
      // re-runs; both names are listed.
      vi.advanceTimersByTime(2_001);
      expect(cmd.getArgumentCompletions("wf-memo")).toEqual([
        { value: "wf-memo", label: "wf-memo" },
        { value: "wf-memo2", label: "wf-memo2" },
      ]);
      // A third workflow lands while the FRESH memo is warm → NOT listed
      // (a rebuilt memo is itself TTL-bound, not a forever cache).
      writeWorkflow(wfDir, "wf-memo3");
      expect(cmd.getArgumentCompletions("wf-memo")).toEqual([
        { value: "wf-memo", label: "wf-memo" },
        { value: "wf-memo2", label: "wf-memo2" },
      ]);
      // The seam drops the memo immediately (no wait for the TTL): the
      // cold path re-runs and the third name appears.
      _clearWorkflowEditCompletionMemoForTests();
      expect(cmd.getArgumentCompletions("wf-memo")).toEqual([
        { value: "wf-memo", label: "wf-memo" },
        { value: "wf-memo2", label: "wf-memo2" },
        { value: "wf-memo3", label: "wf-memo3" },
      ]);
    } finally {
      vi.useRealTimers();
      // Leave the shared module memo pristine for any later completion test.
      _clearWorkflowEditCompletionMemoForTests();
    }
  });

  it("no arg (TUI) opens the picker via ui.custom; named open too", async () => {
    writeWorkflow(wfDir, "wf1");
    const fakePi = loadExtension();
    const cmd = fakePi.commands.get("workflow-edit")!;
    const m1 = makeCtx(cwd);
    await cmd.handler("", m1.ctx);
    expect(m1.customCalls).toHaveLength(1);
    const m2 = makeCtx(cwd);
    await cmd.handler("wf1", m2.ctx);
    expect(m2.customCalls).toHaveLength(1);
  });

  it("refuses a project-scoped open in an untrusted project (fail-closed)", async () => {
    writeWorkflow(wfDir, "wf1");
    const fakePi = loadExtension();
    const cmd = fakePi.commands.get("workflow-edit")!;
    const { ctx, notifications, customCalls } = makeCtx(untrustedCwd);
    await cmd.handler("wf1", ctx);
    expect(customCalls).toHaveLength(0);
    expect(notifications.some((n) => n.message.includes("not trusted"))).toBe(
      true,
    );
  });

  it("non-TUI modes get a notify, no custom", async () => {
    writeWorkflow(wfDir, "wf1");
    const fakePi = loadExtension();
    const cmd = fakePi.commands.get("workflow-edit")!;
    const { ctx, notifications, customCalls } = makeCtx(cwd, null, {
      mode: "rpc",
    });
    await cmd.handler("", ctx);
    expect(customCalls).toHaveLength(0);
    expect(notifications.some((n) => n.message.includes("web dashboard"))).toBe(
      true,
    );
  });

  it("is disabled in subagent mode", async () => {
    writeWorkflow(wfDir, "wf1");
    process.env.LITTLE_CODER_SUBAGENT = "1";
    const fakePi = loadExtension();
    const cmd = fakePi.commands.get("workflow-edit")!;
    const { ctx, notifications, customCalls } = makeCtx(cwd);
    await cmd.handler("", ctx);
    expect(customCalls).toHaveLength(0);
    expect(notifications.some((n) => n.message.includes("subagent"))).toBe(
      true,
    );
  });

  it("rejects a malformed name", async () => {
    const fakePi = loadExtension();
    const cmd = fakePi.commands.get("workflow-edit")!;
    const { ctx, notifications, customCalls } = makeCtx(cwd);
    await cmd.handler("Bad Name!", ctx);
    expect(customCalls).toHaveLength(0);
    expect(notifications.some((n) => n.message.includes("Usage"))).toBe(true);
  });
});
