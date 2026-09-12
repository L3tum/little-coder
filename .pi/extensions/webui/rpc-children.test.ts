import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  writeFileSync,
  existsSync,
  readFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import {
  createRpcChildManager,
  feedStdout,
  STDOUT_BUF_MAX,
  type RpcChildManager,
} from "./rpc-children.ts";
import {
  sessionDirForCwd,
  listSessionsForCwd,
} from "../_shared/webui-state.mjs";

// A fake `little-coder --mode rpc` child: speaks enough of the JSONL protocol
// to exercise the manager deterministically without real pi / an LLM.
const FAKE_SRC = `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
import { join } from "node:path";
const argv = process.argv.slice(2);
const si = argv.indexOf("--session");
const sessionArg = si >= 0 ? argv[si + 1] : null;
const sessionFile = sessionArg ?? join(process.cwd(), "fake-sess.jsonl");
if (process.env.FAKE_DIE) process.exit(1);
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
let buf = "";
process.stdin.on("data", (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    if (process.env.FAKE_STDIN_LOG) writeFileSync(process.env.FAKE_STDIN_LOG, line + "\\n", { flag: "a" });
    let cmd;
    try { cmd = JSON.parse(line); } catch { continue; }
    switch (cmd.type) {
      case "get_state":
        if (process.env.FAKE_ENV_FILE) writeFileSync(process.env.FAKE_ENV_FILE,
          JSON.stringify({ webChild: process.env.LITTLE_CODER_WEB_CHILD,
            ownerPid: process.env.LITTLE_CODER_OWNER_PID }));
        out({ id: cmd.id, type: "response", command: "get_state", success: true,
          data: { sessionFile, sessionId: "sess-1", isStreaming: false } });
        if (process.env.FAKE_EMIT_EXT) {
          out({ type: "extension_ui_request", id: "ext-1", method: "select",
            title: "pick one", options: ["a", "b"] });
        }
        break;
      case "prompt":
        out({ id: cmd.id, type: "response", command: "prompt", success: true });
        break;
      case "set_model":
        out({ id: cmd.id, type: "response", command: "set_model", success: true,
          data: { provider: cmd.provider, id: cmd.modelId } });
        break;
      case "set_thinking_level":
        out({ id: cmd.id, type: "response", command: "set_thinking_level", success: true });
        break;
      case "get_commands":
        out({ id: cmd.id, type: "response", command: "get_commands", success: true,
          data: { commands: [
            { name: "myext", description: "a custom command", source: "extension" },
            { name: "greet", description: "a prompt", source: "prompt" } ] } });
        break;
      case "extension_ui_response":
        if (process.env.FAKE_ACK) writeFileSync(process.env.FAKE_ACK, "acked");
        break;
      default:
        out({ id: cmd.id, type: "response", command: cmd.type, success: true, data: {} });
    }
  }
});
process.stdin.on("end", () => process.exit(0));
`;

const tmpRoots: string[] = [];
function mkTmp(name: string): string {
  const p = mkdtempSync(join(tmpdir(), `lc-rpc-child-${name}-`));
  tmpRoots.push(p);
  return p;
}

let fakeLauncher: string;
let agentDir: string;
let allowedRoot: string;

const prevAgentDir = process.env.PI_CODING_AGENT_DIR;

async function until(pred: () => boolean, timeoutMs = 5000, what = "cond") {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timeout: ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

/** Spawn a process that exits immediately; resolve its (now dead) pid. */
async function deadPid(): Promise<number> {
  const c = spawn(process.execPath, ["-e", "process.exit(0)"], {
    stdio: "ignore",
  });
  await new Promise<void>((r) => c.once("exit", () => r()));
  return c.pid as number;
}

function makeManager(
  extra: { env?: Record<string, string | undefined> } = {},
): RpcChildManager {
  return createRpcChildManager({
    listAllowedDirs: () => [allowedRoot],
    listSessionsForCwd: (cwd) => listSessionsForCwd(cwd),
    execPath: process.execPath,
    launcherPath: fakeLauncher,
    env: extra.env,
  });
}

beforeEach(() => {
  const tmp = mkTmp("all");
  allowedRoot = join(tmp, "allowed");
  agentDir = join(tmp, "agent");
  mkdirSync(allowedRoot, { recursive: true });
  mkdirSync(agentDir, { recursive: true });
  fakeLauncher = join(tmp, "fake.mjs");
  writeFileSync(fakeLauncher, FAKE_SRC);
  process.env.PI_CODING_AGENT_DIR = agentDir;
});

afterEach(() => {
  if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
  while (tmpRoots.length) {
    const p = tmpRoots.pop()!;
    rmSync(p, { recursive: true, force: true });
  }
});

describe("rpc child manager", () => {
  it("spawns an allowed cwd, captures sessionFile, and lists it", async () => {
    const cwd = join(allowedRoot, "proj");
    mkdirSync(cwd, { recursive: true });
    const mgr = makeManager();
    try {
      const { id, pid, sessionFile } = await mgr.spawnChild({ cwd });
      expect(pid).toBeGreaterThan(0);
      expect(sessionFile).toBe(join(cwd, "fake-sess.jsonl"));
      const list = mgr.listChildren();
      expect(
        list.some((c) => c.id === id && c.pid === pid && c.status === "ready"),
      ).toBe(true);
      // a prompt round-trips through the child
      await mgr.prompt(id, "hello");
      await mgr.closeChild(id);
      await until(
        () => !mgr.listChildren().some((c) => c.id === id),
        5000,
        "child exit",
      );
    } finally {
      mgr.close();
    }
  });

  it("refuses to spawn a cwd outside the allow list", async () => {
    const outside = join(mkTmp("outside"), "proj");
    mkdirSync(outside, { recursive: true });
    const mgr = makeManager();
    try {
      await expect(mgr.spawnChild({ cwd: outside })).rejects.toThrow(
        /not in the allowed web-UI directory list/,
      );
    } finally {
      mgr.close();
    }
  });

  it("resume accepts a sessionFile under the cwd's session dir, rejects others", async () => {
    const cwd = join(allowedRoot, "proj");
    mkdirSync(cwd, { recursive: true });
    const mgr = makeManager();
    try {
      const sd = sessionDirForCwd(cwd);
      mkdirSync(sd, { recursive: true });
      const goodFile = join(sd, "old-session.jsonl");
      writeFileSync(goodFile, "{}");
      const { id, sessionFile } = await mgr.resumeChild({
        cwd,
        sessionFile: goodFile,
      });
      expect(sessionFile).toBe(goodFile);
      await mgr.closeChild(id);
      await until(
        () => !mgr.listChildren().some((c) => c.id === id),
        5000,
        "child exit",
      );

      await expect(
        mgr.resumeChild({ cwd, sessionFile: "/etc/passwd" }),
      ).rejects.toThrow(/not under/);
      // A file that does not exist (even under the right dir) is refused
      // up front — no child is spawned for it.
      await expect(
        mgr.resumeChild({
          cwd,
          sessionFile: join(sd, "no-such-session.jsonl"),
        }),
      ).rejects.toThrow(/does not exist/);
      expect(mgr.listChildren()).toHaveLength(0);
    } finally {
      mgr.close();
    }
  });

  it("applies post-boot model + thinking + initialPrompt", async () => {
    const cwd = join(allowedRoot, "proj");
    mkdirSync(cwd, { recursive: true });
    const mgr = makeManager();
    try {
      const { id } = await mgr.spawnChild({
        cwd,
        model: { provider: "llamacpp", id: "Qwen-Fast" },
        thinking: "low",
        initialPrompt: "start",
      });
      expect(mgr.listChildren().some((c) => c.id === id)).toBe(true);
      await mgr.closeChild(id);
      await until(
        () => !mgr.listChildren().some((c) => c.id === id),
        5000,
        "child exit",
      );
    } finally {
      mgr.close();
    }
  });

  it("getCommands merges runtime commands with builtins (drivable vs terminal)", async () => {
    const cwd = join(allowedRoot, "proj");
    mkdirSync(cwd, { recursive: true });
    const mgr = makeManager();
    try {
      const { id } = await mgr.spawnChild({ cwd });
      const palette = await mgr.getCommands(id);
      const names = new Set(palette.map((p) => p.name));
      expect(names.has("myext")).toBe(true);
      expect(names.has("greet")).toBe(true);
      // builtins present and tagged terminal
      const bnew = palette.find((p) => p.name === "new")!;
      expect(bnew.source).toBe("builtin");
      expect(bnew.drivable).toBe("terminal");
      // runtime extension command tagged control
      const ext = palette.find((p) => p.name === "myext")!;
      expect(ext.source).toBe("extension");
      expect(ext.drivable).toBe("control");
      await mgr.closeChild(id);
      await until(
        () => !mgr.listChildren().some((c) => c.id === id),
        5000,
        "child exit",
      );
    } finally {
      mgr.close();
    }
  });

  it("surfaces extension_ui_requests and forwards responses", async () => {
    const cwd = join(allowedRoot, "proj");
    mkdirSync(cwd, { recursive: true });
    const ack = join(mkTmp("ack"), "ack.txt");
    const mgr = makeManager({ env: { FAKE_EMIT_EXT: "1", FAKE_ACK: ack } });
    try {
      const { id } = await mgr.spawnChild({ cwd });
      const reqs = await until(
        () => mgr.pendingExtRequests(id).length > 0,
        5000,
        "extension request",
      ).then(() => mgr.pendingExtRequests(id));
      expect(reqs[0].id).toBe("ext-1");
      expect(reqs[0].method).toBe("select");
      const ok = mgr.respondExtension(id, "ext-1", { value: "a" });
      expect(ok).toBe(true);
      await until(() => existsSync(ack), 5000, "extension ack");
      await mgr.closeChild(id);
      await until(
        () => !mgr.listChildren().some((c) => c.id === id),
        5000,
        "child exit",
      );
    } finally {
      mgr.close();
    }
  });

  it("spawns children with the web-child fleet-registration env", async () => {
    const cwd = join(allowedRoot, "proj");
    mkdirSync(cwd, { recursive: true });
    const envFile = join(cwd, "env.json");
    const mgr = makeManager({ env: { FAKE_ENV_FILE: envFile } });
    try {
      await mgr.spawnChild({ cwd });
      await until(() => existsSync(envFile), 5000, "env file");
      const env = JSON.parse(readFileSync(envFile, "utf8"));
      expect(env.webChild).toBe("1");
      expect(env.ownerPid).toBe(String(process.pid));
      const [rec] = mgr.listChildren();
      await mgr.closeChild(rec.id);
      await until(() => mgr.listChildren().length === 0, 5000, "child exit");
    } finally {
      mgr.close();
    }
  });

  it("rejects and cleans up when the child fails the get_state handshake", async () => {
    const cwd = join(allowedRoot, "proj");
    mkdirSync(cwd, { recursive: true });
    const mgr = makeManager({ env: { FAKE_DIE: "1" } });
    try {
      await expect(mgr.spawnChild({ cwd })).rejects.toThrow(/failed to start/);
      // the dead child must not linger as a tracked (starting) record
      await until(
        () => mgr.listChildren().length === 0,
        5000,
        "cleanup of failed child",
      );
      expect(mgr.listChildren()).toHaveLength(0);
    } finally {
      mgr.close();
    }
  });

  it("exportHtml rejects an outputPath outside the child's cwd (no command sent)", async () => {
    const cwd = join(allowedRoot, "proj");
    mkdirSync(cwd, { recursive: true });
    const log = join(mkTmp("stdin"), "stdin.log");
    const mgr = makeManager({ env: { FAKE_STDIN_LOG: log } });
    try {
      const { id } = await mgr.spawnChild({ cwd });
      await expect(mgr.exportHtml(id, "/tmp/evil/out.html")).rejects.toThrow(
        "export path must be inside the child's working directory",
      );
      await until(() => existsSync(log), 5000, "stdin log");
      // the invalid export never reached the child
      expect(readFileSync(log, "utf8")).not.toContain("export_html");
      // a path inside the child's cwd passes and reaches the child
      await mgr.exportHtml(id, join(cwd, "out.html"));
      await until(
        () => readFileSync(log, "utf8").includes("export_html"),
        5000,
        "export_html sent",
      );
      await mgr.closeChild(id);
      await until(() => mgr.listChildren().length === 0, 5000, "child exit");
    } finally {
      mgr.close();
    }
  });

  it("close() ends all children (EOF → exit) and drops them from the list", async () => {
    const cwd = join(allowedRoot, "proj");
    mkdirSync(cwd, { recursive: true });
    const mgr = makeManager();
    const a = await mgr.spawnChild({ cwd });
    const b = await mgr.spawnChild({ cwd });
    expect(mgr.listChildren()).toHaveLength(2);
    mgr.close();
    await until(
      () => mgr.listChildren().length === 0,
      6000,
      "all children exit",
    );
    void a;
    void b;
  });

  it("kills an orphaned grandchild when the launcher crashes (H6)", async () => {
    const cwd = join(allowedRoot, "proj");
    mkdirSync(cwd, { recursive: true });
    const mgr = makeManager();
    // The "grandchild": a live long-lived process standing in for the pi
    // runtime the launcher would drive. It is NOT a tracked manager child —
    // the manager only knows it via noteRuntimePid (joined from the fleet).
    const grand = spawn(
      process.execPath,
      ["-e", "setTimeout(() => {}, 60000)"],
      { stdio: "ignore" },
    );
    await new Promise<void>((r) => grand.once("spawn", () => r()));
    let grandExit: {
      code: number | null;
      signal: NodeJS.Signals | null;
    } | null = null;
    grand.on("exit", (code, signal) => {
      grandExit = { code, signal };
    });
    try {
      const { id, pid } = await mgr.spawnChild({ cwd });
      // Join the launcher (pid) with its grandchild (the live dummy).
      mgr.noteRuntimePid(cwd, grand.pid as number);
      const rec = mgr.listChildren().find((c) => c.id === id)!;
      expect(rec.runtimePid).toBe(grand.pid);
      // Simulate a launcher CRASH (not the graceful closeChild path): kill
      // it externally. The exit handler must reach the orphaned grandchild.
      process.kill(pid, "SIGKILL");
      await until(() => grandExit !== null, 5000, "grandchild SIGTERM");
      expect(grandExit?.signal).toBe("SIGTERM");
      // The crashed launcher is reaped from the manager.
      await until(
        () => !mgr.listChildren().some((c) => c.id === id),
        5000,
        "launcher exit",
      );
    } finally {
      // Defensive: the manager already SIGTERM'd it; make sure nothing leaks.
      grand.kill("SIGKILL");
      mgr.close();
    }
  });

  it("noteRuntimePid for an unknown cwd is a safe no-op", async () => {
    const cwd = join(allowedRoot, "proj");
    mkdirSync(cwd, { recursive: true });
    const mgr = makeManager();
    try {
      const { id } = await mgr.spawnChild({ cwd });
      // A cwd that matches no live child must be a no-op (child untouched).
      expect(() =>
        mgr.noteRuntimePid(join(cwd, "no-such-dir"), 999999),
      ).not.toThrow();
      const rec = mgr.listChildren().find((c) => c.id === id)!;
      expect(rec.runtimePid).toBeNull();
      await mgr.closeChild(id);
      await until(
        () => !mgr.listChildren().some((c) => c.id === id),
        5000,
        "child exit",
      );
    } finally {
      mgr.close();
    }
  });

  it("noteRuntimePid: first registration wins (second call does not overwrite)", async () => {
    const cwd = join(allowedRoot, "proj");
    mkdirSync(cwd, { recursive: true });
    const mgr = makeManager();
    // Two dead pids — safe even if the exit handler ever reaches them.
    const p1 = await deadPid();
    const p2 = await deadPid();
    try {
      const { id } = await mgr.spawnChild({ cwd });
      mgr.noteRuntimePid(cwd, p1);
      mgr.noteRuntimePid(cwd, p2); // second registration — must NOT overwrite
      const rec = mgr.listChildren().find((c) => c.id === id)!;
      expect(rec.runtimePid).toBe(p1);
      await mgr.closeChild(id);
      await until(
        () => !mgr.listChildren().some((c) => c.id === id),
        5000,
        "child exit",
      );
    } finally {
      mgr.close();
    }
  });

  it("kills a child that floods stdout without newlines (outBuf cap, FIX 7)", () => {
    // Unit-level seam: feedStdout is called with a minimal fake child record
    // (no real process needed). A well-behaved child emits newline-delimited
    // JSONL so outBuf only holds a partial line; a runaway / broken-protocol
    // child spewing non-newline bytes must be killed, not buffered forever.
    const kill = vi.fn(() => true);
    const resolve = vi.fn();
    const reject = vi.fn();
    const timer = setTimeout(() => {}, 60_000);
    timer.unref?.();
    const c: import("./rpc-children.ts").ChildStdoutState = {
      outBuf: "",
      pending: new Map([
        [
          "1",
          {
            resolve: (d: unknown) => resolve(d),
            reject: (e: Error) => reject(e),
            timer,
          },
        ],
      ]),
      extRequests: new Map(),
      proc: { kill: (sig) => kill(sig) },
    };
    // One chunk just over the cap, no newlines → the child is misbehaving.
    feedStdout(c, "x".repeat(STDOUT_BUF_MAX + 1));
    // The child is SIGKILLed (the exit handler owns the rest of the
    // lifecycle: status flip + map cleanup).
    expect(kill).toHaveBeenCalledWith("SIGKILL");
    // The in-flight command is rejected (never resolved) and cleared.
    expect(reject).toHaveBeenCalledTimes(1);
    expect(resolve).not.toHaveBeenCalled();
    expect(c.pending.size).toBe(0);
  });

  it("outBuf cap does not trigger for well-formed newline-delimited output", () => {
    // Behavior-preservation: newline-delimited lines are consumed and outBuf
    // stays bounded (only the partial line is retained), so a long clean
    // stream never trips the cap.
    const kill = vi.fn(() => true);
    const c: import("./rpc-children.ts").ChildStdoutState = {
      outBuf: "",
      pending: new Map(),
      extRequests: new Map(),
      proc: { kill: (sig) => kill(sig) },
    };
    const line = `"${"y".repeat(1000)}\n"`.repeat(2000); // ~2 MB, but newline-delimited
    feedStdout(c, line);
    expect(kill).not.toHaveBeenCalled();
    // outBuf holds at most the last partial line (empty here — all lines
    // were complete).
    expect(c.outBuf.length).toBeLessThanOrEqual(1000);
  });
});
