// Shared scaffolding for the web-UI e2e gate scripts (plain .mjs, run with
// bare node — NOT part of the vitest run):
//   - scripts/webui-failover.mjs
//   - scripts/webui-child-e2e.mjs
//   - scripts/webui-browser-smoke.mjs
//
// Each gate stays runnable standalone: it imports only from this file (via
// relative path) and keeps its own flow, budgets, and assertions. What lives
// here is the boilerplate all three shared before consolidation: throwaway
// agent-dir setup (isolated $PI_CODING_AGENT_DIR + web_ui=true settings),
// the pass/fail harness, the free-loopback-port picker, the PTY/dummy
// process spawn + teardown wiring, the wait/poll helpers, and the
// unref'd wall-clock alarm idiom.

import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer as createNetServer } from "node:net";
import { join } from "node:path";

/**
 * A fresh throwaway directory under the OS tmp dir (per-run prefix).
 * The gate is responsible for rmSync'ing it on cleanup.
 */
/** @param {string} prefix */
export function freshTmpDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

/**
 * Write the isolated agent-dir settings the gates need
 * (little_coder.web_ui = true). Creates the directory if missing.
 */
/** @param {string} agentDir */
export function writeAgentSettings(agentDir) {
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(
    join(agentDir, "settings.json"),
    JSON.stringify({
      little_coder: { web_ui: true },
      skipWelcome: true,
      trust: { acceptRisk: true },
    }),
  );
}

/**
 * A throwaway $PI_CODING_AGENT_DIR (its own mkdtemp) with web_ui=true
 * settings — the "agent dir IS the tmp dir" layout used by child-e2e and
 * browser-smoke. Callers set process.env / the spawned env from the
 * returned path.
 */
/** @param {string} prefix */
export function makeAgentDir(prefix) {
  const agentDir = freshTmpDir(prefix);
  writeAgentSettings(agentDir);
  return agentDir;
}

/**
 * log/PASS/FAIL helpers with the script's tag. Exposes isFailed() so
 * helpers (until/waitFor stop-conditions, finish) can share the flag.
 */
/** @param {string} tag */
export function makeHarness(tag) {
  let failed = false;
  /** @type {(...a: any[]) => void} */
  const log = (...a) => console.log(tag, ...a);
  /** @param {string} msg */
  const fail = (msg) => {
    failed = true;
    log("FAIL:", msg);
  };
  /** @param {string} msg */
  const pass = (msg) => log("PASS:", msg);
  return { log, fail, pass, isFailed: () => failed };
}

/**
 * Per-run RANDOM FREE loopback port: bind a net server to 127.0.0.1:0,
 * capture the OS-assigned port, close it. (Known, accepted TOCTOU: between
 * close and the gate's bind, the port could be taken by a third party —
 * same accepted risk as any ephemeral-port hand-off.)
 */
export function pickFreeLoopbackPort() {
  return new Promise((resolve, reject) => {
    const srv = createNetServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const assigned = srv.address();
      const port =
        assigned && typeof assigned !== "string" ? assigned.port : null;
      srv.close(() => {
        if (port !== null && port > 0) resolve(port);
        else reject(new Error("could not capture an assigned port"));
      });
    });
  });
}

/** Read + parse a JSON file; null when unreadable/invalid. */
/** @param {string} path */
export function readJsonFileOrNull(path) {
  try {
    return JSON.parse(readFileSync(path, "utf-8"));
  } catch {
    return null;
  }
}

/** Read a text file; "" when unreadable (e.g. the typescript before first write). */
/** @param {string} path */
export function readFileText(path) {
  try {
    return readFileSync(path, "utf-8");
  } catch {
    return "";
  }
}

/**
 * Poll `pred` (sync or async) every `intervalMs` until it returns truthy;
 * resolves with that truthy value, or null on timeout. Pred errors are
 * swallowed (retry on the next tick — state files mid-write are normal).
 * `stopWhen` (a sync predicate, e.g. the harness's isFailed) short-circuits
 * to null so polling stops on the first logged failure.
 * @template T
 * @param {() => T | Promise<T>} pred
 * @param {{ timeoutMs?: number, intervalMs?: number, stopWhen?: (() => boolean) | null }} [options] timeoutMs defaults to 30000 ms
 * @returns {Promise<T | null>}
 */
export async function waitFor(
  pred,
  { timeoutMs = 30_000, intervalMs = 300, stopWhen = null } = {},
) {
  const start = Date.now();
  for (;;) {
    if (stopWhen && stopWhen()) return null;
    let v;
    try {
      v = await pred();
    } catch {
      v = null;
    }
    if (v) return v;
    if (Date.now() - start >= timeoutMs) return null;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

/**
 * Spawn a child process with the gate's standard wiring: optional stdout
 * accumulation (raw string), a no-op stderr drain (keep the pipe flowing),
 * and a kill() that is safe to call more than once. `onError` / `onExit`
 * are optional logging hooks (the gates log different text per process
 * kind).
 * @param {{
 *   cmd: string,
 *   args?: string[],
 *   cwd?: string,
 *   env?: NodeJS.ProcessEnv,
 *   stdio?: import("node:child_process").StdioOptions,
 *   captureStdout?: boolean,
 *   onError?: ((err: Error) => void) | null,
 *   onExit?: ((code: number | null, signal: NodeJS.Signals | null) => void) | null,
 * }} options
 */
export function spawnProc({
  cmd,
  args = [],
  cwd,
  env,
  stdio = ["pipe", "pipe", "pipe"],
  captureStdout = false,
  onError = null,
  onExit = null,
}) {
  const proc = spawn(cmd, args, { cwd, env, stdio });
  let out = "";
  const handle = {
    proc,
    getStdout: () => out,
    killed: false,
    /** @param {NodeJS.Signals} [signal] */
    kill(signal = "SIGKILL") {
      if (handle.killed) return;
      handle.killed = true;
      try {
        proc.kill(signal);
      } catch {
        // already gone
      }
    },
  };
  if (proc.stdout) {
    proc.stdout.on("data", (d) => {
      if (captureStdout) out += d.toString();
    });
  }
  if (proc.stderr) proc.stderr.on("data", () => {});
  proc.on("error", (err) => {
    if (onError) onError(err);
  });
  proc.on("exit", (code, signal) => {
    if (onExit) onExit(code, signal);
  });
  return handle;
}

/**
 * Await the spawn event (spawn is async; `proc.pid` is only valid after
 * it). Resolves immediately when the pid is already known.
 */
/**
 * @param {import("node:child_process").ChildProcess} proc
 * @returns {Promise<void>}
 */
export function waitForSpawn(proc) {
  return new Promise((resolve) => {
    if (typeof proc.pid === "number") return resolve(undefined);
    proc.once("spawn", () => resolve(undefined));
  });
}

/**
 * An unref'd setTimeout (never holds the event loop open by itself) — the
 * gates' global wall-clock alarm / overall watchdog idiom. Returns the
 * timer so callers can clearTimeout it on the normal path.
 */
/**
 * @param {number} ms
 * @param {() => void} fn
 */
export function armAlarm(ms, fn) {
  const t = setTimeout(fn, ms);
  t.unref?.();
  return t;
}

/** signal-0 probe: success or EPERM → alive, ESRCH → dead. */
/** @param {number} pid */
export function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e && e.code === "EPERM";
  }
}

/** Poll up to `timeoutMs` (default 3000 ms @ 150 ms) until the pid is gone. */
/**
 * @param {number} pid
 * @param {number} [timeoutMs]
 * @param {number} [intervalMs]
 */
export async function waitForProcessGone(
  pid,
  timeoutMs = 3000,
  intervalMs = 150,
) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (!pidAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return !pidAlive(pid);
}
