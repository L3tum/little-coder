import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  readFileSync,
} from "node:fs";
import { spawn, type ChildProcess } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Mock the ONLY child_process entry point the extension uses. Everything
// else (node:fs, node:os, the shared settings/trust readers) stays REAL:
// the tool-list test must exercise the real readUserWaitTools, so
// ../_shared/concurrency.mjs is deliberately NOT vi.mock'd (unlike
// concurrency/index.test.ts).
vi.mock("node:child_process", () => ({
  spawn: vi.fn(),
}));

import extension, {
  linuxSoundFile,
  resolveCueCommand,
  type AudioCluesCue,
  type AudioCluesSettings,
} from "./index.ts";
import { createMockPi } from "../_shared/test-mock.ts";

const spawnMock = vi.mocked(spawn);

// ── helpers ────────────────────────────────────────────────────────────────

type ToolHandler = (
  event: { toolCallId: string; toolName?: unknown },
  ctx: Record<string, unknown>,
) => unknown;

type SettledHandler = (event: unknown, ctx: Record<string, unknown>) => unknown;

interface MockChild {
  on: ReturnType<typeof vi.fn>;
  unref: ReturnType<typeof vi.fn>;
}

const children: MockChild[] = [];

function freshChild(): MockChild {
  const child: MockChild = { on: vi.fn(), unref: vi.fn() };
  children.push(child);
  return child;
}

function lastChild(): MockChild {
  return children[children.length - 1];
}

function errorListenerOf(child: MockChild): (err: Error) => void {
  const call = child.on.mock.calls.find(([event]) => event === "error");
  expect(call?.[1]).toBeTypeOf("function");
  return call![1] as (err: Error) => void;
}

/**
 * The command the resolver actually returns for this cue with NO settings
 * override — the ground truth on the running platform. On linux this is
 * `paplay` + whichever file linuxSoundFile resolves to (the freedesktop
 * .oga when present, else the synthesized tmp WAV), so assertions built
 * from this hold on BOTH kinds of boxes.
 */
function defaultCommandFor(cue: AudioCluesCue): string {
  const cmd = resolveCueCommand(cue, {
    enabled: true,
    attentionCommand: undefined,
    doneCommand: undefined,
    bell: "both",
  });
  if (cmd === null)
    throw new Error(`no default command for ${process.platform}`);
  return cmd;
}

/** Same whitespace tokenization the extension applies to command strings. */
function tokenize(cmd: string): [string, string[]] {
  const parts = cmd.split(/\s+/).filter((p) => p.length > 0);
  return [parts[0], parts.slice(1)];
}

function setup() {
  const { pi, handlers } = createMockPi();
  const commands: Array<{
    name: string;
    description?: string;
    handler: (args: string, ctx: Record<string, unknown>) => Promise<void>;
  }> = [];
  // createMockPi doesn't model registerCommand — add a capturing stub
  // (same ad-hoc pattern the breadcrumbs tests use).
  const piWithCommands = {
    ...pi,
    registerCommand: (
      name: string,
      options: {
        description?: string;
        handler: (args: string, ctx: Record<string, unknown>) => Promise<void>;
      },
    ) => {
      commands.push({ name, ...options });
    },
  };
  extension(piWithCommands as never);
  const command = commands.find((c) => c.name === "clue");
  if (!command) throw new Error("the extension must register /clue");
  return {
    toolStart: handlers.tool_execution_start[0] as ToolHandler,
    settled: handlers.agent_settled[0] as SettledHandler,
    command,
  };
}

function makeCtx(overrides: Record<string, unknown> = {}) {
  return {
    mode: "tui",
    hasUI: true,
    cwd: projectCwd,
    ui: { notify: vi.fn() },
    ...overrides,
  };
}

// ── hermetic env (pattern: bash-cwd/index.test.ts) ────────────────────────

const tmpRoots: string[] = [];
const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
const prevPkgRoot = process.env.LITTLE_CODER_PKG_ROOT;
const prevSubagent = process.env.LITTLE_CODER_SUBAGENT;
const prevDepth = process.env.PI_SUBAGENT_DEPTH;
const origIsTTY = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
// process.platform is a CONFIGURABLE DATA property (not spy-able via
// vi.spyOn without an accessor) — redefined directly, restored in
// afterEach.
const REAL_PLATFORM = process.platform;

let agentDir: string;
let projectCwd: string;

function mkTmp(name: string): string {
  const p = mkdtempSync(join(tmpdir(), `audio-clues-${name}-`));
  tmpRoots.push(p);
  return p;
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2));
}

function mockPlatform(platform: string): void {
  Object.defineProperty(process, "platform", {
    value: platform,
    configurable: true,
    writable: true,
  });
}

beforeEach(() => {
  agentDir = mkTmp("agent");
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.LITTLE_CODER_PKG_ROOT = mkTmp("pkg");
  projectCwd = mkTmp("proj");
  // subagent markers must be UNSET unless a test sets them
  delete process.env.LITTLE_CODER_SUBAGENT;
  delete process.env.PI_SUBAGENT_DEPTH;
  // deterministic TUI environment: not a TTY unless a test says otherwise
  // (with the default bell: "only", non-TTY falls back to the player, so
  // the spawn assertions below are stable across environments)
  Object.defineProperty(process.stdout, "isTTY", {
    value: false,
    configurable: true,
  });
  children.length = 0;
  spawnMock.mockReset();
  // the mock returns a structural stand-in (on/unref only) — cast at the
  // boundary, keep MockChild for the test-side assertions
  spawnMock.mockImplementation(
    (() => freshChild() as unknown as ChildProcess) as typeof spawn,
  );
});

afterEach(() => {
  if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
  if (prevPkgRoot === undefined) delete process.env.LITTLE_CODER_PKG_ROOT;
  else process.env.LITTLE_CODER_PKG_ROOT = prevPkgRoot;
  if (prevSubagent === undefined) delete process.env.LITTLE_CODER_SUBAGENT;
  else process.env.LITTLE_CODER_SUBAGENT = prevSubagent;
  if (prevDepth === undefined) delete process.env.PI_SUBAGENT_DEPTH;
  else process.env.PI_SUBAGENT_DEPTH = prevDepth;
  if (origIsTTY) {
    Object.defineProperty(process.stdout, "isTTY", origIsTTY);
  } else {
    delete (process.stdout as unknown as Record<string, unknown>)["isTTY"];
  }
  Object.defineProperty(process, "platform", {
    value: REAL_PLATFORM,
    configurable: true,
    writable: true,
  });
  while (tmpRoots.length > 0) {
    const p = tmpRoots.pop()!;
    rmSync(p, { recursive: true, force: true });
  }
});

// ── tool cues (attention) ──────────────────────────────────────────────────

describe("tool cues", () => {
  it("plays the attention cue exactly once for ask_user (platform default)", async () => {
    const { toolStart } = setup();
    await toolStart({ toolCallId: "t1", toolName: "ask_user" }, makeCtx());
    expect(spawnMock).toHaveBeenCalledTimes(1);
    const [bin, args] = tokenize(defaultCommandFor("attention"));
    expect(spawnMock).toHaveBeenCalledWith(bin, args, {
      detached: true,
      stdio: "ignore",
    });
    expect(lastChild().unref).toHaveBeenCalledTimes(1);
  });

  it("plays the attention cue exactly once for plannotator_submit_plan", async () => {
    const { toolStart } = setup();
    await toolStart(
      { toolCallId: "t1", toolName: "plannotator_submit_plan" },
      makeCtx(),
    );
    expect(spawnMock).toHaveBeenCalledTimes(1);
    const [bin, args] = tokenize(defaultCommandFor("attention"));
    expect(spawnMock).toHaveBeenCalledWith(bin, args, {
      detached: true,
      stdio: "ignore",
    });
  });

  it("plays the attention cue exactly once for dangerous_tool (platform default)", async () => {
    const { toolStart } = setup();
    await toolStart(
      { toolCallId: "t1", toolName: "dangerous_tool" },
      makeCtx(),
    );
    expect(spawnMock).toHaveBeenCalledTimes(1);
    const [bin, args] = tokenize(defaultCommandFor("attention"));
    expect(spawnMock).toHaveBeenCalledWith(bin, args, {
      detached: true,
      stdio: "ignore",
    });
    expect(lastChild().unref).toHaveBeenCalledTimes(1);
  });

  it("plays nothing for a non-user-wait tool (bash)", async () => {
    const { toolStart } = setup();
    const writeSpy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation(() => true);
    await toolStart({ toolCallId: "t1", toolName: "bash" }, makeCtx());
    expect(spawnMock).not.toHaveBeenCalled();
    expect(writeSpy).not.toHaveBeenCalled();
    writeSpy.mockRestore();
  });
});

// ── single source of truth: global concurrency_user_wait_tools ────────────

describe("single source of truth (global concurrency_user_wait_tools)", () => {
  it("silences the tool cue when the GLOBAL list is an explicit []", async () => {
    // Real readUserWaitTools reads this hermetic GLOBAL file (no vi.mock of
    // ../_shared/concurrency.mjs).
    writeJson(join(agentDir, "settings.json"), {
      little_coder: { concurrency_user_wait_tools: [] },
    });
    const { toolStart } = setup();
    await toolStart({ toolCallId: "t1", toolName: "ask_user" }, makeCtx());
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("cues exactly the tools in a GLOBAL custom list", async () => {
    writeJson(join(agentDir, "settings.json"), {
      little_coder: { concurrency_user_wait_tools: ["my_custom_wait"] },
    });
    const { toolStart } = setup();
    await toolStart(
      { toolCallId: "t1", toolName: "my_custom_wait" },
      makeCtx(),
    );
    expect(spawnMock).toHaveBeenCalledTimes(1);
    spawnMock.mockClear();
    await toolStart({ toolCallId: "t2", toolName: "ask_user" }, makeCtx());
    expect(spawnMock).not.toHaveBeenCalled();
  });
});

// ── done cue ───────────────────────────────────────────────────────────────

describe("done cue", () => {
  it("plays the done cue exactly once on agent_settled in TUI mode", async () => {
    const { settled } = setup();
    await settled({}, makeCtx());
    expect(spawnMock).toHaveBeenCalledTimes(1);
    const [bin, args] = tokenize(defaultCommandFor("done"));
    expect(spawnMock).toHaveBeenCalledWith(bin, args, {
      detached: true,
      stdio: "ignore",
    });
    expect(lastChild().unref).toHaveBeenCalledTimes(1);
  });
});

// ── headless / subagent guards ─────────────────────────────────────────────

describe("headless / subagent guards", () => {
  it("rpc mode with hasUI (headless web-UI child): no cue, no BEL", async () => {
    const { toolStart, settled } = setup();
    const writeSpy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation(() => true);
    const ctx = makeCtx({ mode: "rpc", hasUI: true });
    await toolStart({ toolCallId: "t1", toolName: "ask_user" }, ctx);
    await settled({}, ctx);
    expect(spawnMock).not.toHaveBeenCalled();
    expect(writeSpy).not.toHaveBeenCalled();
    writeSpy.mockRestore();
  });

  it("print mode without hasUI: no cue, no BEL written to stdout", async () => {
    const { toolStart, settled } = setup();
    const writeSpy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation(() => true);
    const ctx = makeCtx({ mode: "print", hasUI: false });
    await toolStart({ toolCallId: "t1", toolName: "ask_user" }, ctx);
    await settled({}, ctx);
    expect(spawnMock).not.toHaveBeenCalled();
    expect(writeSpy).not.toHaveBeenCalled();
    writeSpy.mockRestore();
  });

  it("LITTLE_CODER_SUBAGENT: no cues on either hook", async () => {
    process.env.LITTLE_CODER_SUBAGENT = "1";
    const { toolStart, settled } = setup();
    await toolStart({ toolCallId: "t1", toolName: "ask_user" }, makeCtx());
    await settled({}, makeCtx());
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("PI_SUBAGENT_DEPTH: no cues on either hook", async () => {
    process.env.PI_SUBAGENT_DEPTH = "1";
    const { toolStart, settled } = setup();
    await toolStart({ toolCallId: "t1", toolName: "ask_user" }, makeCtx());
    await settled({}, makeCtx());
    expect(spawnMock).not.toHaveBeenCalled();
  });
});

// ── opt-out and settings handling ──────────────────────────────────────────

describe("settings", () => {
  it("enabled: false silences both cues", async () => {
    writeJson(join(agentDir, "settings.json"), {
      little_coder: { audio_clues: { enabled: false } },
    });
    const { toolStart, settled } = setup();
    await toolStart({ toolCallId: "t1", toolName: "ask_user" }, makeCtx());
    await settled({}, makeCtx());
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("a non-object audio_clues value falls back to all defaults", async () => {
    writeJson(join(agentDir, "settings.json"), {
      little_coder: { audio_clues: "not-an-object" },
    });
    const { settled } = setup();
    await settled({}, makeCtx());
    expect(spawnMock).toHaveBeenCalledTimes(1);
    const [bin, args] = tokenize(defaultCommandFor("done"));
    expect(spawnMock).toHaveBeenCalledWith(bin, args, {
      detached: true,
      stdio: "ignore",
    });
  });

  it("defaults to enabled when the key is missing entirely", async () => {
    writeJson(join(agentDir, "settings.json"), {
      little_coder: { unrelated_key: true },
    });
    const { settled } = setup();
    await settled({}, makeCtx());
    expect(spawnMock).toHaveBeenCalledTimes(1);
  });

  it("honors a PROJECT-scope audio_clues override when the repo is trusted", async () => {
    writeJson(join(agentDir, "settings.json"), {
      defaultProjectTrust: "always",
    });
    writeJson(join(projectCwd, ".pi", "settings.json"), {
      little_coder: {
        audio_clues: { done_command: "my-player --tone done" },
      },
    });
    const { settled } = setup();
    await settled({}, makeCtx());
    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(spawnMock).toHaveBeenCalledWith("my-player", ["--tone", "done"], {
      detached: true,
      stdio: "ignore",
    });
  });

  it("ignores a PROJECT-scope audio_clues override in an untrusted repo", async () => {
    writeJson(join(projectCwd, ".pi", "settings.json"), {
      little_coder: {
        audio_clues: { done_command: "my-player --tone done" },
      },
    });
    const { settled } = setup();
    await settled({}, makeCtx());
    expect(spawnMock).toHaveBeenCalledTimes(1);
    const [bin, args] = tokenize(defaultCommandFor("done"));
    expect(spawnMock).toHaveBeenCalledWith(bin, args, {
      detached: true,
      stdio: "ignore",
    });
  });
});

// ── override precedence / tokenization ─────────────────────────────────────

describe("override precedence", () => {
  it("custom commands beat the per-OS defaults and reach spawn tokenized", async () => {
    writeJson(join(agentDir, "settings.json"), {
      little_coder: {
        audio_clues: {
          attention_command:
            "play -n --buffer 0.1 /usr/share/sounds/misc/bell.wav",
          done_command: "my-player --tone done",
        },
      },
    });
    const { toolStart, settled } = setup();
    await toolStart({ toolCallId: "t1", toolName: "ask_user" }, makeCtx());
    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(spawnMock).toHaveBeenCalledWith(
      "play",
      ["-n", "--buffer", "0.1", "/usr/share/sounds/misc/bell.wav"],
      { detached: true, stdio: "ignore" },
    );
    spawnMock.mockClear();
    await settled({}, makeCtx());
    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(spawnMock).toHaveBeenCalledWith("my-player", ["--tone", "done"], {
      detached: true,
      stdio: "ignore",
    });
  });
});

// ── fail-safe ──────────────────────────────────────────────────────────────

describe("fail-safe", () => {
  it("a player spawn error (simulated ENOENT) is swallowed on both cues", async () => {
    const { toolStart, settled } = setup();
    await toolStart({ toolCallId: "t1", toolName: "ask_user" }, makeCtx());
    const attentionChild = lastChild();
    expect(attentionChild.on).toHaveBeenCalledWith(
      "error",
      expect.any(Function),
    );
    expect(attentionChild.unref).toHaveBeenCalledTimes(1);
    // simulate the ENOENT error the detached spawn would emit
    expect(() =>
      errorListenerOf(attentionChild)(new Error("spawn paplay ENOENT")),
    ).not.toThrow();
    spawnMock.mockClear();
    await settled({}, makeCtx());
    const doneChild = lastChild();
    expect(doneChild.on).toHaveBeenCalledWith("error", expect.any(Function));
    expect(() =>
      errorListenerOf(doneChild)(new Error("spawn paplay ENOENT")),
    ).not.toThrow();
  });
});

// ── /clue command ──────────────────────────────────────────────────────────

describe("clue command", () => {
  async function runCommand(
    arg: string,
    ctxOverrides: Record<string, unknown> = {},
  ) {
    const { command } = setup();
    const ctx = makeCtx(ctxOverrides);
    await command.handler(arg, ctx);
    return ctx.ui as { notify: ReturnType<typeof vi.fn> };
  }

  function notifyCalls(ui: {
    notify: ReturnType<typeof vi.fn>;
  }): Array<[string, "info" | "warning" | "error" | undefined]> {
    return ui.notify.mock.calls as Array<
      [string, "info" | "warning" | "error" | undefined]
    >;
  }

  it("no args → status line with the effective flag and both resolved commands", async () => {
    const ui = await runCommand("");
    const [message, type] = notifyCalls(ui)[0];
    expect(type).toBe("info");
    const lines = message.split("\n");
    expect(lines[0]).toBe("audio clues: on");
    expect(lines[1]).toBe("  bell: terminal bell only (no audio)");
    expect(lines[2]).toMatch(/^  attention: /);
    expect(lines[3]).toMatch(/^  done: /);
    const noOverride: AudioCluesSettings = {
      enabled: true,
      attentionCommand: undefined,
      doneCommand: undefined,
      bell: "both",
    };
    const attention = resolveCueCommand("attention", noOverride);
    const done = resolveCueCommand("done", noOverride);
    if (attention !== null && done !== null) {
      expect(lines[2]).toContain(attention);
      expect(lines[3]).toContain(done);
    } else {
      expect(lines[2]).toContain("(no player — BEL bell)");
    }
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("off → writes enabled:false to the GLOBAL settings and silences the done cue", async () => {
    const { settled } = setup();
    const ui = await runCommand("off");
    const [message, type] = notifyCalls(ui)[0];
    expect(type).toBe("info");
    expect(message).toContain("audio clues: off");
    expect(message).toContain(join(agentDir, "settings.json"));
    const written = JSON.parse(
      readFileSync(join(agentDir, "settings.json"), "utf-8"),
    );
    expect(written.little_coder.audio_clues.enabled).toBe(false);
    spawnMock.mockClear();
    await settled({}, makeCtx());
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("on → preserves unrelated settings and existing command overrides", async () => {
    writeJson(join(agentDir, "settings.json"), {
      little_coder: {
        unrelated_key: 1,
        audio_clues: {
          enabled: false,
          done_command: "my-player --tone done",
        },
      },
    });
    const { settled } = setup();
    const ui = await runCommand("on");
    expect(notifyCalls(ui)[0][1]).toBe("info");
    const written = JSON.parse(
      readFileSync(join(agentDir, "settings.json"), "utf-8"),
    );
    expect(written.little_coder.unrelated_key).toBe(1);
    expect(written.little_coder.audio_clues.enabled).toBe(true);
    expect(written.little_coder.audio_clues.done_command).toBe(
      "my-player --tone done",
    );
    await settled({}, makeCtx());
    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(spawnMock).toHaveBeenCalledWith("my-player", ["--tone", "done"], {
      detached: true,
      stdio: "ignore",
    });
  });

  it("test → plays attention then done, honoring overrides but IGNORING enabled:false", async () => {
    writeJson(join(agentDir, "settings.json"), {
      little_coder: {
        audio_clues: {
          enabled: false,
          attention_command: "att-player -a",
          done_command: "done-player -d",
        },
      },
    });
    const ui = await runCommand("test");
    const [message, type] = notifyCalls(ui)[0];
    expect(type).toBe("info");
    expect(message).toContain("currently off");
    expect(spawnMock).toHaveBeenCalledTimes(2);
    expect(spawnMock).toHaveBeenNthCalledWith(1, "att-player", ["-a"], {
      detached: true,
      stdio: "ignore",
    });
    expect(spawnMock).toHaveBeenNthCalledWith(2, "done-player", ["-d"], {
      detached: true,
      stdio: "ignore",
    });
  });

  it("test in rpc mode (headless web-UI child): no host-side audio, warning shown", async () => {
    const ui = await runCommand("test", { mode: "rpc", hasUI: true });
    const [message, type] = notifyCalls(ui)[0];
    expect(type).toBe("warning");
    expect(message).toContain("TUI sessions");
    expect(message).toContain("rpc");
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("unknown arg → usage warning, no write, no cue", async () => {
    const ui = await runCommand("wobble");
    const [message, type] = notifyCalls(ui)[0];
    expect(type).toBe("warning");
    expect(message).toContain("usage: /clue [on|off|test]");
    expect(spawnMock).not.toHaveBeenCalled();
    // the global settings file must not have been created
    expect(() =>
      readFileSync(join(agentDir, "settings.json"), "utf-8"),
    ).toThrow();
  });

  it("case-insensitive: OFF behaves like off", async () => {
    const ui = await runCommand("OFF");
    const written = JSON.parse(
      readFileSync(join(agentDir, "settings.json"), "utf-8"),
    );
    expect(written.little_coder.audio_clues.enabled).toBe(false);
    expect(notifyCalls(ui)[0][1]).toBe("info");
  });

  it("refuses to clobber a MALFORMED global settings file (error, file untouched)", async () => {
    const malformed = "{ not valid json !";
    writeFileSync(join(agentDir, "settings.json"), malformed);
    const ui = await runCommand("off");
    const [message, type] = notifyCalls(ui)[0];
    expect(type).toBe("error");
    expect(message).toContain("failed to disable");
    expect(readFileSync(join(agentDir, "settings.json"), "utf-8")).toBe(
      malformed,
    );
    // the malformed scope contributes nothing → defaults still apply (on)
    const { settled } = setup();
    await settled({}, makeCtx());
    expect(spawnMock).toHaveBeenCalledTimes(1);
  });

  it("warns when a TRUSTED project-scope audio_clues still overrides the global write", async () => {
    writeJson(join(agentDir, "settings.json"), {
      defaultProjectTrust: "always",
    });
    writeJson(join(projectCwd, ".pi", "settings.json"), {
      little_coder: { audio_clues: { enabled: false } },
    });
    const ui = await runCommand("on");
    const [message, type] = notifyCalls(ui)[0];
    expect(type).toBe("warning");
    expect(message).toContain("effective state is off");
    expect(message).toContain("project-scope");
    // and the done cue stays silent (project wins)
    const { settled } = setup();
    await settled({}, makeCtx());
    expect(spawnMock).not.toHaveBeenCalled();
  });
});

// ── linux synthesis fallback (WSL2 / minimal boxes) ──────────────────────

describe("linux synthesis fallback", () => {
  const NO_OVERRIDE: AudioCluesSettings = {
    enabled: true,
    attentionCommand: undefined,
    doneCommand: undefined,
    bell: "both",
  };

  it("prefers the freedesktop file when it exists (any platform, injected baseFiles)", () => {
    const present = join(agentDir, "fake-alarm.oga");
    writeFileSync(present, "not really an oga — existence is all that counts");
    expect(
      linuxSoundFile("attention", {
        attention: present,
        done: join(agentDir, "never-created.oga"),
      }),
    ).toBe(present);
  });

  it("synthesizes a valid WAV into os.tmpdir() when the file is missing", () => {
    const missing = {
      attention: join(agentDir, "nope-attention.oga"),
      done: join(agentDir, "nope-done.oga"),
    };
    const attentionFile = linuxSoundFile("attention", missing);
    const doneFile = linuxSoundFile("done", missing);
    expect(attentionFile.startsWith(tmpdir())).toBe(true);
    expect(doneFile.startsWith(tmpdir())).toBe(true);
    const readMagic = (p: string) => {
      const b = readFileSync(p);
      return {
        riff: b.subarray(0, 4).toString("ascii"),
        wave: b.subarray(8, 12).toString("ascii"),
      };
    };
    expect(readMagic(attentionFile)).toEqual({ riff: "RIFF", wave: "WAVE" });
    expect(readMagic(doneFile)).toEqual({ riff: "RIFF", wave: "WAVE" });
    // done is now a ~550 ms two-note chime, attention a 180 ms beep
    // → different files, different (inverted) sizes
    expect(attentionFile).not.toBe(doneFile);
    expect(
      readFileSync(doneFile).length > readFileSync(attentionFile).length,
    ).toBe(true);
    // cached: a second call returns the same path (one write per process)
    expect(linuxSoundFile("attention", missing)).toBe(attentionFile);
  });

  it("resolveCueCommand on linux = paplay + the resolvable file (any test box)", () => {
    expect(resolveCueCommand("done", NO_OVERRIDE, "linux")).toBe(
      `paplay ${linuxSoundFile("done")}`,
    );
    expect(
      resolveCueCommand(
        "attention",
        { ...NO_OVERRIDE, attentionCommand: "my-att" },
        "linux",
      ),
    ).toBe("my-att");
  });

  it.skipIf(process.platform !== "linux")(
    "end-to-end: agent_settled spawns paplay with the resolvable file",
    async () => {
      const { settled } = setup();
      await settled({}, makeCtx());
      expect(spawnMock).toHaveBeenCalledTimes(1);
      expect(spawnMock).toHaveBeenCalledWith(
        "paplay",
        [linuxSoundFile("done")],
        { detached: true, stdio: "ignore" },
      );
    },
  );
});

// ── bell mode (BEL vs. audio) ──────────────────────────────────────────────

describe("bell mode (BEL vs. audio)", () => {
  it("default (no config): the BEL only, no player (TUI + TTY)", async () => {
    const { settled } = setup();
    const writeSpy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation(() => true);
    Object.defineProperty(process.stdout, "isTTY", {
      value: true,
      configurable: true,
    });
    await settled({}, makeCtx());
    expect(spawnMock).not.toHaveBeenCalled();
    expect(writeSpy).toHaveBeenCalledWith("\x07");
    writeSpy.mockRestore();
  });

  it('"both": the player plays AND a BEL is written (TUI + TTY)', async () => {
    writeJson(join(agentDir, "settings.json"), {
      little_coder: { audio_clues: { bell: "both" } },
    });
    const { settled } = setup();
    const writeSpy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation(() => true);
    Object.defineProperty(process.stdout, "isTTY", {
      value: true,
      configurable: true,
    });
    await settled({}, makeCtx());
    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(writeSpy).toHaveBeenCalledWith("\x07");
    writeSpy.mockRestore();
  });

  it('"only": the BEL replaces the player (no spawn, BEL written)', async () => {
    writeJson(join(agentDir, "settings.json"), {
      little_coder: { audio_clues: { bell: "only" } },
    });
    const { settled } = setup();
    const writeSpy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation(() => true);
    Object.defineProperty(process.stdout, "isTTY", {
      value: true,
      configurable: true,
    });
    await settled({}, makeCtx());
    expect(spawnMock).not.toHaveBeenCalled();
    expect(writeSpy).toHaveBeenCalledWith("\x07");
    writeSpy.mockRestore();
  });

  it('"only" without a TTY falls back to the player (no BEL)', async () => {
    writeJson(join(agentDir, "settings.json"), {
      little_coder: { audio_clues: { bell: "only" } },
    });
    const { settled } = setup();
    const writeSpy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation(() => true);
    Object.defineProperty(process.stdout, "isTTY", {
      value: false,
      configurable: true,
    });
    await settled({}, makeCtx());
    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(writeSpy).not.toHaveBeenCalled();
    writeSpy.mockRestore();
  });

  it('"off": the player plays, no BEL', async () => {
    writeJson(join(agentDir, "settings.json"), {
      little_coder: { audio_clues: { bell: "off" } },
    });
    const { settled } = setup();
    const writeSpy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation(() => true);
    Object.defineProperty(process.stdout, "isTTY", {
      value: true,
      configurable: true,
    });
    await settled({}, makeCtx());
    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(writeSpy).not.toHaveBeenCalled();
    writeSpy.mockRestore();
  });

  it('"only" in a headless mode plays nothing (no spawn, no BEL)', async () => {
    writeJson(join(agentDir, "settings.json"), {
      little_coder: { audio_clues: { bell: "only" } },
    });
    const { settled } = setup();
    const writeSpy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation(() => true);
    Object.defineProperty(process.stdout, "isTTY", {
      value: true,
      configurable: true,
    });
    await settled({}, makeCtx({ mode: "rpc" }));
    expect(spawnMock).not.toHaveBeenCalled();
    expect(writeSpy).not.toHaveBeenCalled();
    writeSpy.mockRestore();
  });

  it('an invalid bell value falls back to the default ("only")', async () => {
    writeJson(join(agentDir, "settings.json"), {
      little_coder: { audio_clues: { bell: "yes" } },
    });
    const { settled } = setup();
    const writeSpy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation(() => true);
    Object.defineProperty(process.stdout, "isTTY", {
      value: true,
      configurable: true,
    });
    await settled({}, makeCtx());
    expect(spawnMock).not.toHaveBeenCalled();
    expect(writeSpy).toHaveBeenCalledWith("\x07");
    writeSpy.mockRestore();
  });
});

// ── BEL fallback (no command resolvable for the platform) ─────────────────

describe("BEL fallback", () => {
  it("writes a BEL in TUI mode with a TTY stdout when no command resolves", async () => {
    mockPlatform("openbsd");
    const { settled } = setup();
    const writeSpy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation(() => true);
    Object.defineProperty(process.stdout, "isTTY", {
      value: true,
      configurable: true,
    });
    await settled({}, makeCtx());
    expect(spawnMock).not.toHaveBeenCalled();
    expect(writeSpy).toHaveBeenCalledWith("\x07");
    writeSpy.mockRestore();
  });

  it("writes nothing when stdout is not a TTY (and never spawns)", async () => {
    mockPlatform("openbsd");
    const { settled } = setup();
    const writeSpy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation(() => true);
    await settled({}, makeCtx());
    expect(spawnMock).not.toHaveBeenCalled();
    expect(writeSpy).not.toHaveBeenCalled();
    writeSpy.mockRestore();
  });
});
