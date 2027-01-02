import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import {
  chmodSync,
  closeSync,
  mkdtempSync,
  mkdirSync,
  rmSync,
  writeFileSync,
  existsSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import {
  createRpcChildManager,
  evictDeadRecords,
  feedStdout,
  MAX_CHILD_RECORDS,
  MAX_LIVE_CHILDREN,
  openVerifiedCwdPath,
  STDOUT_BUF_MAX,
  STDERR_TAIL_MAX,
  type RpcChildManager,
  type RpcChildRecord,
} from "./rpc-children.ts";
import {
  sessionDirForCwd,
  listSessionsForCwd,
} from "../_shared/webui-state.mjs";
import { until as sharedUntil } from "../../../scripts/_lib/test-helpers.ts";

// A fake `little-coder --mode rpc` child: speaks enough of the JSONL protocol
// to exercise the manager deterministically without real pi / an LLM.
const FAKE_SRC = `#!/usr/bin/env node
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const argv = process.argv.slice(2);
const si = argv.indexOf("--session");
const sessionArg = si >= 0 ? argv[si + 1] : null;
const sessionFile = sessionArg ?? join(process.cwd(), "fake-sess.jsonl");
// A stderr trace BEFORE any protocol traffic: the spawn-failure post-mortem
// test (FAKE_DIE + FAKE_STDERR_BYTES) asserts the manager surfaces it. The
// write is synchronous and the exit immediate, so the child dies BEFORE the
// get_state handshake resolves (FAKE_DIE's contract).
if (process.env.FAKE_STDERR_BYTES)
  process.stderr.write("e".repeat(Number(process.env.FAKE_STDERR_BYTES)));
// The child's ACTUAL cwd: on Linux the manager spawns with
// cwd /proc/self/fd/<n> — the kernel resolves it to the anchored dir, and
// process.cwd() here is what the child really saw (the fd test asserts it
// equals the real project dir, not the /proc path).
if (process.env.FAKE_CWD_FILE)
  writeFileSync(process.env.FAKE_CWD_FILE, process.cwd());
if (process.env.FAKE_DIE) process.exit(1);
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
let buf = "";
const configuredEntries = process.env.FAKE_ENTRIES_JSON
  ? JSON.parse(process.env.FAKE_ENTRIES_JSON)
  : null;
let entries = configuredEntries ?? [];
let delayFirstEntries = process.env.FAKE_DELAY_FIRST_ENTRIES === "1";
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
      case "get_state": {
        if (process.env.FAKE_ENV_FILE) writeFileSync(process.env.FAKE_ENV_FILE,
          JSON.stringify({ webChild: process.env.LITTLE_CODER_WEB_CHILD,
            ownerPid: process.env.LITTLE_CODER_OWNER_PID,
            childId: process.env.LITTLE_CODER_WEB_CHILD_ID }));
        const respondState = () => out({ id: cmd.id, type: "response", command: "get_state", success: true,
          data: { sessionFile, sessionId: "sess-1", isStreaming: false,
            messageCount: entries.length } });
        if (process.env.FAKE_HOLD_GET_STATE) setTimeout(respondState, 300);
        else respondState();
        if (process.env.FAKE_EMIT_EXT) {
          out({ type: "extension_ui_request", id: "ext-1", method: "select",
            title: "pick one", options: ["a", "b"] });
        }
        break;
      }
      case "get_entries": {
        // A delayed first snapshot lets the test append to the persisted
        // session file while the RPC is in flight. The next request returns
        // the complete configured entries, including the appended entry.
        if (delayFirstEntries) {
          delayFirstEntries = false;
          const selected = entries.slice(0, 1);
          const respond = () => out({ id: cmd.id, type: "response", command: "get_entries", success: true,
            data: { entries: selected, leafId: selected.at(-1)?.id ?? null } });
          if (process.env.FAKE_RELEASE_FILE) {
            const waitForRelease = () => {
              if (existsSync(process.env.FAKE_RELEASE_FILE)) respond();
              else setTimeout(waitForRelease, 10);
            };
            waitForRelease();
          } else {
            setTimeout(respond, 150);
          }
          break;
        }
        // R7 (B8 re-emit): re-emit the SAME pending ext request so the
        // manager's clear-and-re-arm path is exercisable via a real pipe.
        if (process.env.FAKE_REEMIT_EXT) {
          out({ type: "extension_ui_request", id: "ext-1", method: "select",
            title: "pick one", options: ["a", "b"] });
        }
        if (configuredEntries) {
          let selected = entries;
          if (cmd.since !== undefined) {
            const at = entries.findIndex((e) => e.id === cmd.since);
            if (at < 0) {
              out({ id: cmd.id, type: "response", command: "get_entries", success: false,
                error: "Entry not found: " + cmd.since });
              break;
            }
            selected = entries.slice(at + 1);
          }
          out({ id: cmd.id, type: "response", command: "get_entries", success: true,
            data: { entries: selected, leafId: entries.at(-1)?.id ?? null } });
        } else {
          out({ id: cmd.id, type: "response", command: "get_entries", success: true,
            data: { entries: [] } });
        }
        break;
      }
      case "new_session":
        if (process.env.FAKE_FAIL_NEW_SESSION) {
          out({ id: cmd.id, type: "response", command: "new_session", success: false,
            error: "injected new_session failure" });
        } else {
          out({ id: cmd.id, type: "response", command: "new_session", success: true, data: {} });
        }
        break;
      case "prompt":
        if (process.env.FAKE_APPEND_ON_PROMPT) {
          const id = "e" + (entries.length + 1);
          entries.push({ id, type: "user", message: cmd.message });
          out({ type: "message", entry: entries[entries.length - 1] });
        }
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
  return sharedUntil(what, pred, {
    timeoutMs,
    intervalMs: 25,
    timeoutMessage: (what) => `timeout: ${what}`,
  });
}

/**
 * Wait for a child's record to be marked "dead" and return it. Round-3
 * HIGH 1: dead children are RETAINED in the manager's store (with
 * exitCode/exitSignal/stderrTail) — tests that used to assert the record
 * VANISHED after exit now assert it is present as a dead record.
 */
async function untilDead(
  mgr: RpcChildManager,
  id: number,
): Promise<RpcChildRecord> {
  await until(
    () => mgr.listChildren().find((c) => c.id === id)?.status === "dead",
    5000,
    `child ${id} dead record retained`,
  );
  return mgr.listChildren().find((c) => c.id === id)!;
}

/** Fixed beat for spacing/time-window assertions only (never an async-state settle). */
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Spawn a process that exits immediately; resolve its (now dead) pid. */
async function deadPid(): Promise<number> {
  const c = spawn(process.execPath, ["-e", "process.exit(0)"], {
    stdio: "ignore",
  });
  await new Promise<void>((r) => c.once("exit", () => r()));
  return c.pid as number;
}

function makeManager(
  extra: Partial<import("./rpc-children.ts").RpcChildManagerOpts> = {},
): RpcChildManager {
  return createRpcChildManager({
    listAllowedDirs: () => [allowedRoot],
    listSessionsForCwd: (cwd) => listSessionsForCwd(cwd),
    execPath: process.execPath,
    launcherPath: fakeLauncher,
    ...extra,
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
      await untilDead(mgr, id);
    } finally {
      mgr.close();
    }
  });

  it("deduplicates session-id RPCs, invalidates on session commands, and exposes closure", async () => {
    const log = join(allowedRoot, "session-rpc.jsonl");
    process.env.FAKE_STDIN_LOG = log;
    const mgr = makeManager();
    try {
      const child = await mgr.spawnChild({ cwd: allowedRoot });
      const getStateCalls = () =>
        readFileSync(log, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line))
          .filter((line) => line.type === "get_state").length;
      expect(getStateCalls()).toBe(1); // spawn handshake

      mgr.invalidateSessionId!(child.id);
      const [a, b] = await Promise.all([
        mgr.getSessionId(child.id),
        mgr.getSessionId(child.id),
      ]);
      expect(a).toBe("sess-1");
      expect(b).toBe("sess-1");
      expect(getStateCalls()).toBe(2);
      expect(await mgr.getSessionId(child.id)).toBe("sess-1");
      expect(getStateCalls()).toBe(2); // cached, no repeated IPC

      await mgr.prompt(child.id, "/new");
      expect(await mgr.getSessionId(child.id)).toBe("sess-1");
      expect(getStateCalls()).toBe(3); // /new invalidated the cache
      expect(
        mgr.listChildren().find((c) => c.id === child.id)?.sessionRevision,
      ).toBeGreaterThan(0);

      // switch/new-session validate their explicit path BEFORE invalidation
      // clears the current session-file field.
      const sessionDir = sessionDirForCwd(allowedRoot);
      mkdirSync(sessionDir, { recursive: true });
      const target = join(sessionDir, "other.jsonl");
      writeFileSync(target, "");
      await mgr.switchSession(child.id, target);
      expect(await mgr.getSessionId(child.id)).toBe("sess-1");
      await mgr.newSession(child.id, target);
      expect(await mgr.getSessionId(child.id)).toBe("sess-1");
      expect(getStateCalls()).toBe(5);

      await mgr.closeChild(child.id);
      expect(mgr.listChildren().find((c) => c.id === child.id)?.closed).toBe(
        true,
      );
      await untilDead(mgr, child.id);
    } finally {
      delete process.env.FAKE_STDIN_LOG;
      mgr.close();
    }
  });

  it("keeps the cached session id when newSession fails", async () => {
    const log = join(allowedRoot, "session-failure.jsonl");
    process.env.FAKE_STDIN_LOG = log;
    process.env.FAKE_FAIL_NEW_SESSION = "1";
    const mgr = makeManager();
    try {
      const child = await mgr.spawnChild({ cwd: allowedRoot });
      expect(await mgr.getSessionId(child.id)).toBe("sess-1");
      await expect(mgr.newSession(child.id)).rejects.toThrow(
        "injected new_session failure",
      );
      expect(await mgr.getSessionId(child.id)).toBe("sess-1");
      const getStateCalls = readFileSync(log, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
        .filter((line) => line.type === "get_state").length;
      expect(getStateCalls).toBe(1);
      expect(
        mgr.listChildren().find((c) => c.id === child.id)?.sessionRevision,
      ).toBe(0);
      await mgr.closeChild(child.id);
      await untilDead(mgr, child.id);
    } finally {
      delete process.env.FAKE_STDIN_LOG;
      delete process.env.FAKE_FAIL_NEW_SESSION;
      mgr.close();
    }
  });

  it("spawns through the fd-anchored cwd: the child's ACTUAL cwd is the verified dir", async () => {
    // On Linux the manager spawns with cwd /proc/self/fd/<n> (the
    // TOCTOU anchor); the fake child writes its REAL process.cwd(), so
    // this proves the kernel resolved the fd to the anchored directory —
    // a path-swap after the verify could not redirect it. Off-Linux the
    // manager falls back to the verified path and the assertion is the
    // same directory (the fallback is the non-Linux contract).
    const cwd = join(allowedRoot, "fd-proj"); // non-existent: mkdir -p path
    const cwdFile = join(allowedRoot, "fd-proj-cwd.txt");
    const mgr = makeManager({ env: { FAKE_CWD_FILE: cwdFile } });
    try {
      const { id, pid } = await mgr.spawnChild({ cwd });
      expect(pid).toBeGreaterThan(0);
      expect(existsSync(cwd)).toBe(true);
      expect(readFileSync(cwdFile, "utf-8")).toBe(
        process.platform === "linux" ? realpathSync(cwd) : cwd,
      );
      // The record's cwd is the verified realpath (session-dir matching).
      expect(mgr.listChildren().find((c) => c.id === id)?.cwd).toBe(
        realpathSync(cwd),
      );
      await mgr.closeChild(id);
      await untilDead(mgr, id);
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
      await untilDead(mgr, id);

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
      // The one successful resume above exited cleanly — its record is
      // retained as dead (diagnostics survive the exit).
      expect(mgr.listChildren().every((c) => c.status === "dead")).toBe(true);
      expect(mgr.listChildren()).toHaveLength(1);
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
      await untilDead(mgr, id);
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
      await untilDead(mgr, id);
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
      await untilDead(mgr, id);
    } finally {
      mgr.close();
    }
  });

  it("respondExtension: the client's response cannot override protocol fields (B7)", async () => {
    const cwd = join(allowedRoot, "proj");
    mkdirSync(cwd, { recursive: true });
    const log = join(mkTmp("stdin"), "stdin.log");
    const mgr = makeManager({
      env: { FAKE_EMIT_EXT: "1", FAKE_STDIN_LOG: log },
    });
    try {
      const { id } = await mgr.spawnChild({ cwd });
      await until(
        () => mgr.pendingExtRequests(id).length > 0,
        5000,
        "extension request",
      );
      // A malicious/buggy client: tries to override `id` (steal another
      // pending request's slot) and `type` (inject an arbitrary protocol
      // line, e.g. a `prompt` command, into the child's stdin).
      const ok = mgr.respondExtension(id, "ext-1", {
        type: "prompt",
        id: "HACKED",
        message: "x",
      });
      expect(ok).toBe(true);
      // The line actually written to the child's stdin (captured by the
      // fake's FAKE_STDIN_LOG) keeps the AUTHORITATIVE protocol fields: the
      // real pending id and the real type — the payload passes through.
      await until(
        () => {
          if (!existsSync(log)) return false;
          return readFileSync(log, "utf8").includes("extension_ui_response");
        },
        5000,
        "response line",
      );
      const written = readFileSync(log, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l))
        .find((l) => l.type === "extension_ui_response");
      expect(written).toBeDefined();
      expect(written.type).toBe("extension_ui_response");
      expect(written.id).toBe("ext-1"); // not "HACKED"
      expect(written.message).toBe("x"); // payload intact
      // The pending request was consumed (no stale resurfacing).
      expect(mgr.pendingExtRequests(id)).toHaveLength(0);
      await mgr.closeChild(id);
      await untilDead(mgr, id);
    } finally {
      mgr.close();
    }
  });

  it("unanswered extension_ui_request auto-cancels after the timeout (B8)", async () => {
    const cwd = join(allowedRoot, "proj");
    mkdirSync(cwd, { recursive: true });
    const log = join(mkTmp("stdin"), "stdin.log");
    const mgr = makeManager({
      env: { FAKE_EMIT_EXT: "1", FAKE_STDIN_LOG: log },
      extRequestTimeoutMs: 50,
    });
    try {
      const { id } = await mgr.spawnChild({ cwd });
      await until(
        () => mgr.pendingExtRequests(id).length > 0,
        5000,
        "extension request",
      );
      // Visibility: the record surfaces the unanswered count (badge).
      expect(mgr.listChildren().find((c) => c.id === id)!.pendingExt).toBe(1);
      // No one answers (pane closed) → after the (50 ms) timeout the
      // manager writes the auto-cancel line and drops the request.
      await until(
        () => {
          if (!existsSync(log)) return false;
          return readFileSync(log, "utf8").includes('"cancelled":true');
        },
        2000,
        "auto-cancel line",
      );
      const cancelLine = readFileSync(log, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l))
        .find((l) => l.type === "extension_ui_response");
      expect(cancelLine.id).toBe("ext-1");
      expect(cancelLine.cancelled).toBe(true);
      expect(mgr.pendingExtRequests(id)).toHaveLength(0);
      expect(mgr.listChildren().find((c) => c.id === id)!.pendingExt).toBe(0);
      await mgr.closeChild(id);
      await untilDead(mgr, id);
    } finally {
      mgr.close();
    }
  });

  it("respondExtension clears the timeout — no double response (B8)", async () => {
    const cwd = join(allowedRoot, "proj");
    mkdirSync(cwd, { recursive: true });
    const log = join(mkTmp("stdin"), "stdin.log");
    const mgr = makeManager({
      env: { FAKE_EMIT_EXT: "1", FAKE_STDIN_LOG: log },
      extRequestTimeoutMs: 150,
    });
    try {
      const { id } = await mgr.spawnChild({ cwd });
      await until(
        () => mgr.pendingExtRequests(id).length > 0,
        5000,
        "extension request",
      );
      // A FAST normal answer — the auto-cancel timer must be cleared.
      const ok = mgr.respondExtension(id, "ext-1", { value: "a" });
      expect(ok).toBe(true);
      // Wait past the (150 ms) timeout: the child must have received
      // EXACTLY ONE extension_ui_response for ext-1 (the answer, not a
      // follow-up auto-cancel). Time-window assertion: must outlive the
      // auto-cancel timer, so a fixed beat is inherent here.
      await sleep(400);
      const responses = readFileSync(log, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l))
        .filter((l) => l.type === "extension_ui_response" && l.id === "ext-1");
      expect(responses).toHaveLength(1);
      expect(responses[0].value).toBe("a");
      expect(responses[0].cancelled).toBeUndefined();
      expect(mgr.pendingExtRequests(id)).toHaveLength(0);
      await mgr.closeChild(id);
      await untilDead(mgr, id);
    } finally {
      mgr.close();
    }
  });

  it("closeChild with a pending request: no write after close (B8)", async () => {
    const cwd = join(allowedRoot, "proj");
    mkdirSync(cwd, { recursive: true });
    const log = join(mkTmp("stdin"), "stdin.log");
    const mgr = makeManager({
      env: { FAKE_EMIT_EXT: "1", FAKE_STDIN_LOG: log },
      extRequestTimeoutMs: 100,
    });
    try {
      const { id } = await mgr.spawnChild({ cwd });
      await until(
        () => mgr.pendingExtRequests(id).length > 0,
        5000,
        "extension request",
      );
      // Closing clears the request's timer — the child must never receive
      // an auto-cancel after it is being torn down.
      expect(mgr.closeChild(id)).toBe(true);
      await untilDead(mgr, id);
      // Wait well past the (100 ms) timeout before checking the stdin log
      // (time-window assertion: must outlive the auto-cancel timer).
      await sleep(300);
      if (existsSync(log)) {
        expect(readFileSync(log, "utf8")).not.toContain(
          "extension_ui_response",
        );
      }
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
      // B6: the unique child id rides alongside the registration env —
      // the child's webui extension registers it as the member's webChildId
      // for the grandchild-pid join (replaces the cwd-based join).
      expect(env.childId).toBe(String(rec.id));
      await mgr.closeChild(rec.id);
      await untilDead(mgr, rec.id);
    } finally {
      mgr.close();
    }
  });

  it("retains the dead record when the child fails the get_state handshake", async () => {
    const cwd = join(allowedRoot, "proj");
    mkdirSync(cwd, { recursive: true });
    const mgr = makeManager({
      env: { FAKE_DIE: "1", FAKE_STDERR_BYTES: "64" },
    });
    try {
      await expect(mgr.spawnChild({ cwd })).rejects.toThrow(/failed to start/);
      // The failed child is RETAINED as a dead record (its exitCode +
      // stderr tail are the only post-mortem — deleting it made the
      // diagnostics inert in production). It must not linger as a
      // tracked (starting) record either.
      const [rec] = await until(
        () =>
          mgr.listChildren().filter((c) => c.status === "dead").length === 1,
        5000,
        "dead record retained",
      ).then(() => mgr.listChildren());
      expect(rec.status).toBe("dead");
      expect(rec.exited).toBe(true);
      expect(rec.exitCode).toBe(1);
      expect(rec.exitSignal).toBeNull();
      expect(rec.deadAt).toBeTypeOf("number");
      expect(rec.stderrTail).toMatch(/^e+$/);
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
      await untilDead(mgr, id);
    } finally {
      mgr.close();
    }
  });

  it("close() ends all children (EOF → exit) and retains them as dead records", async () => {
    const cwd = join(allowedRoot, "proj");
    mkdirSync(cwd, { recursive: true });
    const mgr = makeManager();
    const a = await mgr.spawnChild({ cwd });
    const b = await mgr.spawnChild({ cwd });
    expect(mgr.listChildren()).toHaveLength(2);
    mgr.close();
    await until(
      () => mgr.listChildren().every((c) => c.status === "dead"),
      6000,
      "all children dead",
    );
    expect(mgr.listChildren()).toHaveLength(2);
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
      // Join the launcher (id) with its grandchild (the live dummy).
      mgr.noteRuntimePid(id, grand.pid as number);
      const rec = mgr.listChildren().find((c) => c.id === id)!;
      expect(rec.runtimePid).toBe(grand.pid);
      // Simulate a launcher CRASH (not the graceful closeChild path): kill
      // it externally. The exit handler must reach the orphaned grandchild.
      process.kill(pid, "SIGKILL");
      await until(() => grandExit !== null, 5000, "grandchild SIGTERM");
      expect((grandExit as any)?.signal as any).toBe("SIGTERM");
      // The crashed launcher is RETAINED as a dead record (the exit
      // diagnostics survive the exit — the `children` op surfaces them).
      await untilDead(mgr, id);
      const deadRec = mgr.listChildren().find((c) => c.id === id)!;
      expect(deadRec.exitSignal).toBe("SIGKILL");
      expect(deadRec.exitCode).toBeNull();
    } finally {
      // Defensive: the manager already SIGTERM'd it; make sure nothing leaks.
      grand.kill("SIGKILL");
      mgr.close();
    }
  });

  it("noteRuntimePid: matches by UNIQUE child id — no cross-attribution in the same cwd (B6)", async () => {
    const cwd = join(allowedRoot, "proj");
    mkdirSync(cwd, { recursive: true });
    const mgr = makeManager();
    // A dead pid — safe even if the exit handler ever reaches it.
    const p1 = await deadPid();
    try {
      // Two children in the SAME allowed cwd (legal — the old cwd join
      // cross-attributed here and the H6 sweep could SIGKILL the wrong
      // live session).
      const a = await mgr.spawnChild({ cwd });
      const b = await mgr.spawnChild({ cwd });
      mgr.noteRuntimePid(a.id, p1);
      const ra = mgr.listChildren().find((c) => c.id === a.id)!;
      const rb = mgr.listChildren().find((c) => c.id === b.id)!;
      expect(ra.runtimePid).toBe(p1);
      // Child b is untouched — the exact child-id match found only a.
      expect(rb.runtimePid).toBeNull();
      await mgr.closeChild(a.id);
      await mgr.closeChild(b.id);
      await until(
        () =>
          [a.id, b.id].every(
            (i) =>
              mgr.listChildren().find((c) => c.id === i)?.status === "dead",
          ),
        5000,
        "children dead",
      );
    } finally {
      mgr.close();
    }
  });

  it("noteRuntimePid: null childId and unknown ids are safe no-ops (B6)", async () => {
    const cwd = join(allowedRoot, "proj");
    mkdirSync(cwd, { recursive: true });
    const mgr = makeManager();
    // A dead pid — safe even if the exit handler ever reaches it.
    const p = await deadPid();
    try {
      const { id } = await mgr.spawnChild({ cwd });
      // null = mixed-version child without a webChildId — documented no-op.
      expect(() => mgr.noteRuntimePid(null, p)).not.toThrow();
      // An unknown child id matches no live child — no-op.
      expect(() => mgr.noteRuntimePid(id + 9999, p)).not.toThrow();
      const rec = mgr.listChildren().find((c) => c.id === id)!;
      expect(rec.runtimePid).toBeNull();
      await mgr.closeChild(id);
      await untilDead(mgr, id);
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
      mgr.noteRuntimePid(id, p1);
      mgr.noteRuntimePid(id, p2); // second registration — must NOT overwrite
      const rec = mgr.listChildren().find((c) => c.id === id)!;
      expect(rec.runtimePid).toBe(p1);
      await mgr.closeChild(id);
      await untilDead(mgr, id);
    } finally {
      mgr.close();
    }
  });

  it("respondExtension returns false and writes NOTHING for an unknown reqId (m6)", async () => {
    const cwd = join(allowedRoot, "proj");
    mkdirSync(cwd, { recursive: true });
    const log = join(mkTmp("stdin"), "stdin.log");
    const mgr = makeManager({
      env: { FAKE_EMIT_EXT: "1", FAKE_STDIN_LOG: log },
    });
    try {
      const { id } = await mgr.spawnChild({ cwd });
      await until(
        () => mgr.pendingExtRequests(id).length > 0,
        5000,
        "extension request",
      );
      // An unknown reqId is a client bug: nothing to respond to. The
      // server's documented 400 ("no such web-UI child or request") must
      // be reachable, and no junk line reaches the child's stdin.
      const ok = mgr.respondExtension(id, "no-such-req", { value: "x" });
      expect(ok).toBe(false);
      // Give the fake a beat to flush whatever it received (nothing: the
      // unknown-reqId path writes no stdin at all, synchronously).
      await sleep(10);
      const lines = existsSync(log)
        ? readFileSync(log, "utf8")
            .split("\n")
            .filter(Boolean)
            .map((l) => JSON.parse(l))
        : [];
      // No response line of any kind was written …
      expect(
        lines.filter((l) => l.type === "extension_ui_response"),
      ).toHaveLength(0);
      // … and the REAL pending request was not consumed by the junk.
      expect(mgr.pendingExtRequests(id)).toHaveLength(1);
      // The known reqId still works (behavior preserved).
      expect(mgr.respondExtension(id, "ext-1", { value: "a" })).toBe(true);
      expect(mgr.pendingExtRequests(id)).toHaveLength(0);
      await mgr.closeChild(id);
      await untilDead(mgr, id);
    } finally {
      mgr.close();
    }
  });

  it("re-emitted ext request re-arms the auto-cancel timer — exactly one cancel per expiry (B8)", async () => {
    const cwd = join(allowedRoot, "proj");
    mkdirSync(cwd, { recursive: true });
    const log = join(mkTmp("stdin"), "stdin.log");
    const mgr = makeManager({
      env: {
        FAKE_EMIT_EXT: "1",
        FAKE_REEMIT_EXT: "1",
        FAKE_STDIN_LOG: log,
      },
      extRequestTimeoutMs: 50,
    });
    const cancelCount = (): number => {
      if (!existsSync(log)) return 0;
      return readFileSync(log, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l))
        .filter(
          (l) =>
            l.type === "extension_ui_response" &&
            l.id === "ext-1" &&
            l.cancelled === true,
        ).length;
    };
    try {
      const { id } = await mgr.spawnChild({ cwd });
      await until(
        () => mgr.pendingExtRequests(id).length > 0,
        5000,
        "first extension request",
      );
      // First expiry → the auto-cancel writes cancelled line #1.
      await until(() => cancelCount() === 1, 2000, "first auto-cancel");
      expect(mgr.pendingExtRequests(id)).toHaveLength(0);
      // The child RE-EMITS the same id (the fake does so on get_entries).
      // The manager must clear the old (already-fired) entry and arm a
      // NEW timer — the old cleared timer must not fire twice.
      await mgr.getEntries(id);
      await until(
        () => mgr.pendingExtRequests(id).length > 0,
        5000,
        "re-emitted extension request",
      );
      // Second expiry → exactly ONE more cancelled line (total 2, not 3):
      // a doubled/stale timer would push it to 3.
      await until(() => cancelCount() === 2, 2000, "second auto-cancel");
      // Settle window: must outlive the (50 ms) auto-cancel timer so a
      // stale/doubled timer — if one existed — would already have fired.
      await sleep(150);
      expect(cancelCount()).toBe(2);
      expect(mgr.pendingExtRequests(id)).toHaveLength(0);
      await mgr.closeChild(id);
      await untilDead(mgr, id);
    } finally {
      mgr.close();
    }
  });

  it("dead-child diagnostics: onChildExit carries exitCode/exitSignal; stderrTail only on non-zero", async () => {
    const cwd = join(allowedRoot, "proj");
    mkdirSync(cwd, { recursive: true });
    const exits: RpcChildRecord[] = [];
    const mgr = makeManager({
      onChildExit: (rec) => exits.push(rec),
      env: { FAKE_STDERR_BYTES: "500" },
    });
    try {
      // (a) KILLED launcher (SIGKILL): the record surfaces the full
      // post-mortem — exitSignal "SIGKILL", exitCode null, exited true,
      // and the stderr tail (non-zero kill → diagnostics included).
      const a = await mgr.spawnChild({ cwd });
      process.kill(a.pid, "SIGKILL");
      await until(() => exits.length === 1, 5000, "crash exit");
      expect(exits[0].exited).toBe(true);
      expect(exits[0].exitCode).toBeNull();
      expect(exits[0].exitSignal).toBe("SIGKILL");
      expect(exits[0].stderrTail).toMatch(/^e+$/);

      // (b) CLEAN exit (closeChild → EOF → exit 0): the stderr is launcher
      // phase noise — the tail field stays ABSENT (keeps the payload
      // small), exitCode 0, exitSignal null.
      const b = await mgr.spawnChild({ cwd });
      await mgr.closeChild(b.id);
      await until(() => exits.length === 2, 5000, "clean exit");
      expect(exits[1].exited).toBe(true);
      expect(exits[1].exitCode).toBe(0);
      expect(exits[1].exitSignal).toBeNull();
      expect(exits[1].stderrTail).toBeUndefined();
    } finally {
      mgr.close();
    }
  });

  it("dead records are RETAINED in listChildren with diagnostics", async () => {
    const cwd = join(allowedRoot, "proj");
    mkdirSync(cwd, { recursive: true });
    const mgr = makeManager({ env: { FAKE_STDERR_BYTES: "300" } });
    try {
      // (a) A READY child killed externally (non-zero, stderr noise): the
      // `children` op (listChildren) must surface the dead row with its
      // post-mortem — before the fix the record was deleted on exit and
      // the UI could never show "dead (code N)" + the stderr tail.
      const a = await mgr.spawnChild({ cwd });
      expect(a.pid).toBeGreaterThan(0);
      process.kill(a.pid, "SIGKILL");
      const deadA = await untilDead(mgr, a.id);
      expect(deadA.status).toBe("dead");
      expect(deadA.exited).toBe(true);
      expect(deadA.exitCode).toBeNull();
      expect(deadA.exitSignal).toBe("SIGKILL");
      expect(deadA.deadAt).toBeTypeOf("number");
      expect(deadA.stderrTail).toMatch(/^e+$/);
      // The record is still there — the children op surfaces it.
      expect(
        mgr.listChildren().some((c) => c.id === a.id && c.status === "dead"),
      ).toBe(true);

      // (b) A clean close (EOF → exit 0): retained as dead with exitCode 0;
      // the stderr is launcher noise, so the tail field stays absent.
      const b = await mgr.spawnChild({ cwd });
      await mgr.closeChild(b.id);
      const deadB = await untilDead(mgr, b.id);
      expect(deadB.exitCode).toBe(0);
      expect(deadB.exitSignal).toBeNull();
      expect(deadB.stderrTail).toBeUndefined();
    } finally {
      mgr.close();
    }
  });

  it("evictDeadRecords: oldest dead first, live records never evicted", () => {
    type Rec = {
      id: number;
      status: "starting" | "ready" | "closing" | "dead";
      createdAt: number;
      deadAt?: number;
    };
    const m = new Map<number, Rec>([
      [1, { id: 1, status: "dead", createdAt: 100, deadAt: 300 }],
      [2, { id: 2, status: "dead", createdAt: 200, deadAt: 500 }],
      [3, { id: 3, status: "dead", createdAt: 300, deadAt: 100 }],
      [4, { id: 4, status: "ready", createdAt: 400 }],
      [5, { id: 5, status: "closing", createdAt: 500 }],
    ]);
    // Cap 3: evict until size <= 3 — the two OLDEST dead (by deadAt: 3,
    // then 1) go; the live/closing records and the newest dead stay.
    evictDeadRecords(m, 3);
    expect(m.size).toBe(3);
    expect(m.has(3)).toBe(false);
    expect(m.has(1)).toBe(false);
    expect(m.has(2)).toBe(true);
    expect(m.has(4)).toBe(true); // ready — never evicted
    expect(m.has(5)).toBe(true); // closing — never evicted
    // Under the cap: no-op.
    evictDeadRecords(m, 3);
    expect(m.size).toBe(3);
    // Cap 1 with only one dead: the live records keep the store above the
    // cap — dead eviction alone cannot reach it (accepted: live wins).
    const m2 = new Map<number, Rec>([
      [1, { id: 1, status: "dead", createdAt: 1, deadAt: 1 }],
      [2, { id: 2, status: "ready", createdAt: 2 }],
    ]);
    evictDeadRecords(m2, 1);
    expect(m2.size).toBe(1);
    expect(m2.has(2)).toBe(true);
    // deadAt tie → createdAt breaks the ordering (oldest createdAt first).
    const m3 = new Map<number, Rec>([
      [1, { id: 1, status: "dead", createdAt: 10, deadAt: 5 }],
      [2, { id: 2, status: "dead", createdAt: 20, deadAt: 5 }],
      [3, { id: 3, status: "dead", createdAt: 30, deadAt: 5 }],
    ]);
    evictDeadRecords(m3, 1);
    expect(m3.size).toBe(1);
    expect(m3.has(3)).toBe(true);
  });

  it("caches terminal entry suffixes, deduplicates polls, and invalidates on new entries", async () => {
    const cwd = join(allowedRoot, "proj");
    mkdirSync(cwd, { recursive: true });
    const log = join(mkTmp("entries"), "stdin.log");
    const mgr = makeManager({
      env: {
        FAKE_STDIN_LOG: log,
        FAKE_ENTRIES_JSON: JSON.stringify([{ id: "a" }, { id: "b" }]),
        FAKE_APPEND_ON_PROMPT: "1",
      },
    });
    const entryRpcCount = () => {
      if (!existsSync(log)) return 0;
      return readFileSync(log, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
        .filter((line) => line.type === "get_entries").length;
    };
    try {
      const child = await mgr.spawnChild({ cwd });
      const full = (await mgr.getEntries(child.id)) as {
        entries: Array<{ id: string }>;
        leafId: string;
      };
      expect(full.entries.map((e) => e.id)).toEqual(["a", "b"]);
      expect(full.leafId).toBe("b");
      const before = entryRpcCount();

      // b is the terminal cursor: the derived empty suffix needs no RPC.
      await expect(mgr.getEntries(child.id, "b")).resolves.toEqual({
        entries: [],
        leafId: "b",
      });
      expect(entryRpcCount()).toBe(before);

      // A prompt writes a new entry and emits a non-response event. The next
      // poll must fetch the delta instead of reusing the terminal snapshot.
      await mgr.prompt(child.id, "new entry");
      // Flush the prompt's asynchronous entry event before capturing the
      // next poll's cache generation (get_state is ordered after it on the
      // same stdin/stdout pipe).
      mgr.invalidateSessionId!(child.id);
      await mgr.getSessionId(child.id);
      const delta = (await mgr.getEntries(child.id, "b")) as {
        entries: Array<{ id: string }>;
        leafId: string;
      };
      expect(delta.entries.map((e) => e.id)).toEqual(["e3"]);
      expect(delta.leafId).toBe("e3");
      expect(entryRpcCount()).toBe(before + 1);
      await expect(mgr.getEntries(child.id, "e3")).resolves.toEqual({
        entries: [],
        leafId: "e3",
      });
      expect(entryRpcCount()).toBe(before + 1);

      // Concurrent identical misses share one RPC; a late response from an
      // older cache generation is never installed.
      mgr.invalidateSessionId!(child.id);
      const [left, right] = await Promise.all([
        mgr.getEntries(child.id),
        mgr.getEntries(child.id),
      ]);
      expect(left).toEqual(right);
      expect(entryRpcCount()).toBe(before + 2);
    } finally {
      mgr.close();
    }
  });

  it("does not cache an entries response when the session file changes in flight", async () => {
    const cwd = join(allowedRoot, "proj");
    mkdirSync(cwd, { recursive: true });
    const sessionFile = join(cwd, "fake-sess.jsonl");
    writeFileSync(sessionFile, `${JSON.stringify({ id: "a" })}\n`);
    const log = join(mkTmp("entries-race"), "stdin.log");
    const release = join(mkTmp("entries-race"), "release");
    const mgr = makeManager({
      env: {
        FAKE_STDIN_LOG: log,
        FAKE_ENTRIES_JSON: JSON.stringify([{ id: "a" }, { id: "b" }]),
        FAKE_DELAY_FIRST_ENTRIES: "1",
        FAKE_RELEASE_FILE: release,
      },
    });
    const entryRpcCount = () => {
      if (!existsSync(log)) return 0;
      return readFileSync(log, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
        .filter((line) => line.type === "get_entries").length;
    };
    try {
      const child = await mgr.spawnChild({ cwd });
      const firstPoll = mgr.getEntries(child.id);
      // Wait until the child has received the request, then change the
      // persisted file before releasing its deliberately delayed response.
      await until(
        () =>
          existsSync(log) &&
          readFileSync(log, "utf8").includes('"type":"get_entries"'),
        5000,
        "delayed get_entries request",
      );
      writeFileSync(child.sessionFile!, `${JSON.stringify({ id: "b" })}\n`, {
        flag: "a",
      });
      writeFileSync(release, "go");

      const first = (await firstPoll) as { entries: Array<{ id: string }> };
      expect(first.entries.map((entry) => entry.id)).toEqual(["a"]);

      // The first response was produced for the old file identity. It must
      // not be cached under the new identity: this poll has to ask the child
      // again and observe the appended entry.
      const second = (await mgr.getEntries(child.id)) as {
        entries: Array<{ id: string }>;
      };
      expect(second.entries.map((entry) => entry.id)).toEqual(["a", "b"]);
      expect(entryRpcCount()).toBe(2);

      // The fresh response is now cacheable, so a further idle poll remains
      // fresh without another RPC.
      const third = (await mgr.getEntries(child.id)) as {
        entries: Array<{ id: string }>;
      };
      expect(third.entries.map((entry) => entry.id)).toEqual(["a", "b"]);
      expect(entryRpcCount()).toBe(2);
    } finally {
      mgr.close();
    }
  });

  it("does not join an older in-flight entries RPC after a file append", async () => {
    const cwd = join(allowedRoot, "proj");
    mkdirSync(cwd, { recursive: true });
    const sessionFile = join(cwd, "fake-sess.jsonl");
    writeFileSync(sessionFile, `${JSON.stringify({ id: "a" })}\n`);
    const log = join(mkTmp("entries-race-concurrent"), "stdin.log");
    const release = join(mkTmp("entries-race-concurrent"), "release");
    const mgr = makeManager({
      env: {
        FAKE_STDIN_LOG: log,
        FAKE_ENTRIES_JSON: JSON.stringify([{ id: "a" }, { id: "b" }]),
        FAKE_DELAY_FIRST_ENTRIES: "1",
        FAKE_RELEASE_FILE: release,
      },
    });
    try {
      const child = await mgr.spawnChild({ cwd });
      const firstPoll = mgr.getEntries(child.id);
      await until(
        () =>
          existsSync(log) &&
          readFileSync(log, "utf8").includes('"type":"get_entries"'),
        5000,
        "first delayed get_entries request",
      );
      writeFileSync(child.sessionFile!, `${JSON.stringify({ id: "b" })}\n`, {
        flag: "a",
      });

      // This poll starts after the append. It must not simply adopt the
      // older promise, whose response was produced for the previous file key.
      const secondPoll = mgr.getEntries(child.id);
      writeFileSync(release, "go");
      const [first, second] = (await Promise.all([
        firstPoll,
        secondPoll,
      ])) as Array<{
        entries: Array<{ id: string }>;
      }>;
      expect(first.entries.map((entry) => entry.id)).toEqual(["a"]);
      expect(second.entries.map((entry) => entry.id)).toEqual(["a", "b"]);
      const rpcCount = readFileSync(log, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
        .filter((line) => line.type === "get_entries").length;
      expect(rpcCount).toBe(2);
    } finally {
      mgr.close();
    }
  });

  it("the record store is capped: eviction keeps the store at the cap", async () => {
    const cwd = join(allowedRoot, "proj");
    mkdirSync(cwd, { recursive: true });
    const mgr = makeManager({ maxRecords: 4 });
    try {
      // Five children, all killed: five dead records would exceed the
      // cap of 4 — the OLDEST dead is evicted first (on each exit and on
      // each new spawn), so the store never grows past the cap.
      const kids: any[] = [];
      for (let i = 0; i < 5; i++) {
        const k = await mgr.spawnChild({ cwd });
        kids.push(k);
        // (While all five are LIVE the store may sit above the cap — live
        // records are never evicted; the cap bounds retained post-mortems.)
      }
      // Kill one at a time (each death fully settled before the next) so
      // the deadAt ordering is the spawn ordering — the eviction order is
      // deterministic. The first death: 4 live + 1 dead = 5 > cap 4, and
      // the just-died record is the ONLY dead — so it is evicted
      // immediately (it vanishes from the store). Each later death slots
      // in under the cap and is retained; after the 5th death the store
      // holds exactly the 4 newest dead records.
      for (let i = 0; i < kids.length; i++) {
        process.kill(kids[i].pid, "SIGKILL");
        if (i === 0) {
          await until(
            () => !mgr.listChildren().some((c) => c.id === kids[0].id),
            5000,
            "just-died record evicted (only dead, store over cap)",
          );
        } else {
          await untilDead(mgr, kids[i].id);
        }
        expect(mgr.listChildren().length).toBeLessThanOrEqual(4);
      }
      // Cap holds: the 4 NEWEST dead records survive; a's post-mortem was
      // evicted as the oldest dead.
      expect(mgr.listChildren().length).toBe(4);
      const ids = new Set(mgr.listChildren().map((r) => r.id));
      expect(ids.has(kids[0].id)).toBe(false);
      for (let i = 1; i < 5; i++) expect(ids.has(kids[i].id)).toBe(true);
      // Default cap is MAX_CHILD_RECORDS (32).
      expect(MAX_CHILD_RECORDS).toBe(32);
    } finally {
      mgr.close();
    }
  });

  it("admits only below the live-child cap in starting, ready, and closing states", async () => {
    const cwd = join(allowedRoot, "proj");
    mkdirSync(cwd, { recursive: true });
    const childEnv: Record<string, string> = { FAKE_HOLD_GET_STATE: "1" };
    const mgr = makeManager({ maxLiveChildren: 1, env: childEnv });
    try {
      const firstPromise = mgr.spawnChild({ cwd });
      await until(
        () => mgr.listChildren().some((c) => c.status === "starting"),
        5000,
        "starting child admission slot",
      );
      await expect(mgr.spawnChild({ cwd })).rejects.toThrow(
        /live child limit 1/,
      );
      const first = await firstPromise;
      expect(mgr.listChildren().find((c) => c.id === first.id)?.status).toBe(
        "ready",
      );
      await expect(mgr.spawnChild({ cwd })).rejects.toThrow(
        /live child limit 1/,
      );

      expect(mgr.closeChild(first.id)).toBe(true);
      expect(mgr.listChildren().find((c) => c.id === first.id)?.status).toBe(
        "closing",
      );
      await expect(mgr.spawnChild({ cwd })).rejects.toThrow(
        /live child limit 1/,
      );
      await untilDead(mgr, first.id);

      // A dead record is history, not an admission slot. The next child can
      // spawn immediately (and this one has no delayed handshake).
      delete childEnv.FAKE_HOLD_GET_STATE;
      const second = await mgr.spawnChild({ cwd });
      expect(
        mgr.listChildren().filter((c) => c.status !== "dead"),
      ).toHaveLength(1);
      expect(second.id).not.toBe(first.id);
      expect(MAX_LIVE_CHILDREN).toBe(MAX_CHILD_RECORDS);
    } finally {
      mgr.close();
    }
  });

  it("fd anchor fail-closed at the startChild caller: an unopenable verified dir blocks the spawn with a clear error", async () => {
    if (process.platform !== "linux") return; // the fd anchor is Linux-only
    const cwd = join(allowedRoot, "locked");
    mkdirSync(cwd, { recursive: true });
    const mgr = makeManager();
    try {
      // No permission bits at all: the owner (no CAP_DAC_OVERRIDE in a
      // normal test run) cannot open the dir, so the fd anchor open fails
      // AFTER ensureSpawnDir verified it.
      chmodSync(cwd, 0);
      try {
        await expect(mgr.spawnChild({ cwd })).rejects.toThrow(
          /fail-closed.*could not be opened for the fd anchor/,
        );
        // NO spawn happened: the child id is minted only after the open,
        // so not even a dead record exists, and no process was started.
        expect(mgr.listChildren()).toEqual([]);
      } finally {
        chmodSync(cwd, 0o755);
      }
    } finally {
      mgr.close();
    }
  });

  it("spawn failure surfaces the child's stderr tail in the error", async () => {
    const cwd = join(allowedRoot, "proj");
    mkdirSync(cwd, { recursive: true });
    const mgr = makeManager({
      env: { FAKE_DIE: "1", FAKE_STDERR_BYTES: "100" },
    });
    try {
      // The child exits 1 at startup with ONLY a stderr trace — the
      // spawn-rejection must carry it so the browser's dialog shows WHY.
      await expect(mgr.spawnChild({ cwd })).rejects.toThrow(
        /web-UI child failed to start: [^\n]*\nstderr: e+/,
      );
    } finally {
      mgr.close();
    }
  });

  it("stderr diagnostics are capped at 4 KB (rolling tail)", async () => {
    const cwd = join(allowedRoot, "proj");
    mkdirSync(cwd, { recursive: true });
    const exits: RpcChildRecord[] = [];
    const mgr = makeManager({
      onChildExit: (rec) => exits.push(rec),
      env: { FAKE_STDERR_BYTES: "8192" },
    });
    try {
      const { pid } = await mgr.spawnChild({ cwd });
      process.kill(pid, "SIGKILL");
      await until(() => exits.length === 1, 5000, "exit");
      // 8 KB written → exactly the 4 KB cap retained (the LAST 4 KB).
      expect(exits[0].stderrTail).toHaveLength(STDERR_TAIL_MAX);
      expect(exits[0].stderrTail).toMatch(/^e+$/);
    } finally {
      mgr.close();
    }
  });

  it("spawn cwd: mkdir -p for a missing dir under the allowlist; clear error when mkdir is blocked", async () => {
    const mgr = makeManager();
    try {
      // (a) Parent dir does not exist → the spawn creates it (mkdir -p)
      // and boots normally.
      const missing = join(allowedRoot, "brand-new", "proj");
      expect(existsSync(missing)).toBe(false);
      const { id } = await mgr.spawnChild({ cwd: missing });
      expect(existsSync(missing)).toBe(true);
      await mgr.closeChild(id);
      await untilDead(mgr, id);
      // (b) A regular FILE where a dir component must be created → a
      // clear spawn error naming the cwd; no child is spawned.
      const blockedParent = join(allowedRoot, "blocked-file");
      writeFileSync(blockedParent, "not a dir");
      const blocked = join(blockedParent, "proj");
      await expect(mgr.spawnChild({ cwd: blocked })).rejects.toThrow(
        /cannot create child cwd .*/,
      );
      // (a)'s child exited cleanly — retained as a dead record; (b) never
      // spawned (no record for it).
      expect(mgr.listChildren()).toHaveLength(1);
      expect(mgr.listChildren()[0].status).toBe("dead");
    } finally {
      mgr.close();
    }
  });

  it("kills a child that floods stdout without newlines (outBuf cap, FIX 7)", () => {
    // Unit-level seam: feedStdout is called with a minimal fake child record
    // (no real process needed). A well-behaved child emits newline-delimited
    // JSONL so outBuf only holds a partial line; a runaway / broken-protocol
    // child spewing non-newline bytes must be killed, not buffered forever.
    const kill = vi.fn((_sig?: number | NodeJS.Signals) => true);
    const resolve = vi.fn();
    const reject = vi.fn();
    const timer = setTimeout(() => {}, 60_000);
    timer.unref?.();
    const c: import("./rpc-children.ts").ChildStdoutState = {
      outBuf: Buffer.alloc(0),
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
    // One chunk just over the cap (in BYTES), no newlines → the child is
    // misbehaving.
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
    const kill = vi.fn((_sig?: number | NodeJS.Signals) => true);
    const c: import("./rpc-children.ts").ChildStdoutState = {
      outBuf: Buffer.alloc(0),
      pending: new Map(),
      extRequests: new Map(),
      proc: { kill: (sig) => kill(sig) },
    };
    const line = `"${"y".repeat(1000)}\n"`.repeat(2000); // ~2 MB, but newline-delimited
    feedStdout(c, line);
    expect(kill).not.toHaveBeenCalled();
    // outBuf holds at most the last partial line (empty here — all lines
    // were complete). Length is BYTES (Buffer).
    expect(c.outBuf.length).toBeLessThanOrEqual(1000);
  });

  it("decodes a multibyte UTF-8 line split mid-sequence across chunks (M1)", () => {
    // Per-chunk replacement-mode decoding used to inject U+FFFD when a
    // multibyte sequence straddled a chunk boundary → JSON.parse failed →
    // the line was silently dropped (a dropped extension_ui_request blocks
    // the child's agent turn forever). Decode now happens ONLY at line
    // boundaries, so the assembled line must parse intact.
    const kill = vi.fn((_sig?: number | NodeJS.Signals) => true);
    const c: import("./rpc-children.ts").ChildStdoutState = {
      outBuf: Buffer.alloc(0),
      pending: new Map(),
      extRequests: new Map(),
      proc: { kill: (sig) => kill(sig) },
    };
    // 3-byte char '€' (0xE2 0x82 0xAC) in the title, so a byte-level cut
    // inside it produces two chunks neither of which decodes cleanly on
    // its own.
    const json = JSON.stringify({
      type: "extension_ui_request",
      id: "ext-u",
      method: "select",
      title: "choose €plan",
      options: ["a", "b"],
    });
    const bytes = Buffer.from(json + "\n", "utf-8");
    const start = bytes.indexOf(0xe2);
    expect(start).toBeGreaterThan(0);
    const cut = start + 1; // INSIDE the 3-byte sequence
    feedStdout(c, bytes.subarray(0, cut));
    // Mid-sequence: no complete line yet, nothing parsed, buffer holds
    // the residual partial line.
    expect(c.extRequests.size).toBe(0);
    expect(c.outBuf.length).toBe(cut);
    feedStdout(c, bytes.subarray(cut));
    // The full line now decodes intact and is stored — no U+FFFD.
    expect(c.extRequests.size).toBe(1);
    const entry = c.extRequests.get("ext-u");
    expect(entry).toBeDefined();
    expect(entry!.req.method).toBe("select");
    expect(entry!.req.title).toBe("choose €plan");
    expect(String(entry!.req.title)).not.toContain("\uFFFD");
    expect(c.outBuf.length).toBe(0);
    expect(kill).not.toHaveBeenCalled();
  });

  it("outBuf cap measures BYTES, not UTF-16 units (m7)", () => {
    // 'é' is 2 bytes in UTF-8 but 1 UTF-16 unit: 600_000 of them are
    // 1.2 MB of bytes but only 600_000 UTF-16 units — under the old
    // string-based length check (which would have let 524_288 such chars
    // through), over the 1 MB byte cap. The SIGKILL path must trigger on
    // REAL bytes.
    const kill = vi.fn((_sig?: number | NodeJS.Signals) => true);
    const reject = vi.fn();
    const timer = setTimeout(() => {}, 60_000);
    timer.unref?.();
    const c: import("./rpc-children.ts").ChildStdoutState = {
      outBuf: Buffer.alloc(0),
      pending: new Map([
        [
          "1",
          {
            resolve: vi.fn(),
            reject: (e: Error) => reject(e),
            timer,
          },
        ],
      ]),
      extRequests: new Map(),
      proc: { kill: (sig) => kill(sig) },
    };
    feedStdout(c, "é".repeat(600_000)); // 1_200_000 bytes > 1_048_576
    expect(c.outBuf.length).toBe(1_200_000);
    expect(kill).toHaveBeenCalledWith("SIGKILL");
    expect(reject).toHaveBeenCalledTimes(1);
  });

  it("kills on a huge complete JSONL line before parsing it", () => {
    const kill = vi.fn((_sig?: number | NodeJS.Signals) => true);
    const resolve = vi.fn();
    const reject = vi.fn();
    const timer = setTimeout(() => {}, 60_000);
    timer.unref?.();
    const c: import("./rpc-children.ts").ChildStdoutState = {
      outBuf: Buffer.alloc(0),
      pending: new Map([["1", { resolve, reject, timer }]]),
      extRequests: new Map(),
      proc: { kill },
    };
    const line = JSON.stringify({
      type: "response",
      id: "1",
      success: true,
      data: "x".repeat(STDOUT_BUF_MAX),
    });
    expect(Buffer.byteLength(line)).toBeGreaterThan(STDOUT_BUF_MAX);

    feedStdout(c, Buffer.from(`${line}\n`, "utf8"));

    expect(kill).toHaveBeenCalledWith("SIGKILL");
    expect(resolve).not.toHaveBeenCalled();
    expect(reject).toHaveBeenCalledTimes(1);
  });

  it("enforces the byte cap across chunks before a complete line", () => {
    const kill = vi.fn((_sig?: number | NodeJS.Signals) => true);
    const c: import("./rpc-children.ts").ChildStdoutState = {
      outBuf: Buffer.alloc(0),
      pending: new Map(),
      extRequests: new Map(),
      proc: { kill },
    };

    feedStdout(c, Buffer.alloc(STDOUT_BUF_MAX, 0x78));
    expect(kill).not.toHaveBeenCalled();
    feedStdout(c, Buffer.from("x\n"));

    expect(kill).toHaveBeenCalledWith("SIGKILL");
    expect(c.stdoutOverflow).toBe(true);
  });
});

describe("openVerifiedCwdPath (fd-anchored spawn cwd)", () => {
  // The fd anchor is Linux-only (/proc/self/fd); off-Linux the manager
  // falls back to the verified path, so the flag-enforcement assertions
  // only apply where the anchor is used.
  const isLinux = process.platform === "linux";

  it("opens a verified dir and returns the /proc/self/fd path that resolves to it (Linux)", () => {
    if (!isLinux) return;
    const d = join(mkTmp("fd-dir"), "dir");
    mkdirSync(d, { recursive: true });
    const r = openVerifiedCwdPath(d);
    expect(r).not.toBeNull();
    try {
      expect(r!.spawnCwd).toBe(`/proc/self/fd/${r!.fd}`);
      // The fd is anchored to the EXACT opened dir — the kernel resolves
      // the spawn cwd through it, so a post-open path swap can't redirect.
      expect(realpathSync(r!.spawnCwd)).toBe(d);
    } finally {
      closeSync(r!.fd);
    }
  });

  it("refuses a non-directory — O_DIRECTORY is enforced (a file throws) (Linux)", () => {
    if (!isLinux) return;
    const f = join(mkTmp("fd-file"), "a-file");
    writeFileSync(f, "x");
    expect(() => openVerifiedCwdPath(f)).toThrow();
  });

  it("returns null off-Linux (the caller falls back to the verified path)", () => {
    if (isLinux) return;
    const d = mkTmp("fd-nolinux");
    expect(openVerifiedCwdPath(d)).toBeNull();
  });
});
