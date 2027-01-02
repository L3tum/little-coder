#!/usr/bin/env node
// scripts/webui-failover.mjs — the P1 gate for the fleet web-UI.
//
// CI gate (`.github/workflows/test.yml` → "Web UI owner failover (real TUIs
// in PTYs)", runs `--failover`) AND a manual gate — run
// `npm run webui:failover` after a local owner crash drill (default mode
// there is `--smoke`).
//
// Spawns REAL little-coder TUIs (inside PTYs via `script -qec`) against an
// isolated PI_CODING_AGENT_DIR and verifies, end to end:
//
//   --smoke (default when no TTY-less env is assumed):
//     1. one TUI with little_coder.web_ui=true registers as a member;
//     2. it claims ownership and serves the dashboard on a PER-RUN RANDOM
//        FREE loopback port (bound via 127.0.0.1:0 at startup, exported as
//        WEBUI_PORT into both spawned terminals) — /health reports its pid,
//        / serves the dashboard HTML;
//     3. `/web-ui status` (typed into the PTY) reports enabled + owner.
//
//   --failover:
//     A. terminal A (projA) claims ownership and serves;
//     B. terminal B (projB) starts later → member, NOT owner;
//     C. SIGKILL A's pi process → within ~10 s terminal B reclaims
//        ownership, the dashboard still answers, and A's member entry
//        is reaped.
//
// Exit code 0 = PASS, 1 = FAIL (with diagnostics). No network, no LLM
// calls required: the TUIs sit idle at the prompt.
//
// Shared scaffolding (harness, port picker, env setup, spawn/teardown,
// poll + alarm helpers) lives in ./_lib/webui-e2e.mjs, which this gate
// imports alongside its failover-specific flow below.

import { mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  armAlarm,
  freshTmpDir,
  makeHarness,
  pickFreeLoopbackPort,
  readFileText,
  readJsonFileOrNull,
  spawnProc,
  waitFor,
  writeAgentSettings,
} from "./_lib/webui-e2e.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const LAUNCHER = join(HERE, "..", "bin", "little-coder.mjs");

// Set inside main() before any fetch (see pickFreeLoopbackPort).
/** @type {number | null} */
let PORT = null;
let BASE = "";
/** @param {string} path */
function base(path) {
  return `${BASE}${path}`;
}

// ── spike scaffolding (shared pieces from ./_lib/webui-e2e.mjs) ──────────

/**
 * Temp root + isolated agent/proj dirs + web_ui=true settings for the gate.
 * Returns { tmp, agentDir, projA, projB, tsA, tsB, statePath }.
 */
/** @param {string} prefix */
function makeSpikeEnv(prefix) {
  const tmp = freshTmpDir(prefix);
  const agentDir = join(tmp, "agent");
  const projA = join(tmp, "projA");
  const projB = join(tmp, "projB");
  const tsA = join(tmp, "A.typescript");
  const tsB = join(tmp, "B.typescript");
  writeAgentSettings(agentDir);
  mkdirSync(projA, { recursive: true });
  mkdirSync(projB, { recursive: true });
  return {
    tmp,
    agentDir,
    projA,
    projB,
    tsA,
    tsB,
    statePath: join(agentDir, "little-coder-webui.json"),
  };
}

/** @param {string} path */
async function fetchJson(path) {
  const res = await fetch(base(path), { signal: AbortSignal.timeout(3000) });
  return { status: res.status, body: await res.json() };
}

/** @param {string} path */
async function fetchText(path) {
  const res = await fetch(base(path), { signal: AbortSignal.timeout(3000) });
  return { status: res.status, text: await res.text() };
}

/**
 * Poll pred every 300 ms until truthy, timeout, or a FAIL was logged
 * (the lib's waitFor, boolean-adapted with the harness's isFailed stop
 * condition).
 */
/** @param {() => boolean} isFailed */
function makeUntil(isFailed) {
  /** @param {() => boolean | Promise<boolean>} pred @param {number} timeoutMs */
  return async (pred, timeoutMs) => {
    const v = await waitFor(pred, { timeoutMs, stopWhen: isFailed });
    return v !== null;
  };
}

/**
 * Spawn a little-coder TUI inside a PTY (`script -qec`) against the
 * isolated agent dir. `captureStdout` additionally accumulates the raw PTY
 * output (for diagnostics). Returns { terminals, spawnTerminal, killAll }.
 */
/**
 * @typedef {object} Terminal
 * @property {string} label
 * @property {ReturnType<typeof spawnProc>} handle
 * @property {number | null} piPid
 * @property {boolean} killed
 * @property {string} [cwd]
 * @property {() => void} kill
 */
/**
 * @param {object} opts
 * @param {string} opts.agentDir
 * @param {(...args: any[]) => void} opts.log
 * @param {boolean} [opts.captureStdout]
 */
function makeTerminals({ agentDir, log, captureStdout = false }) {
  /** @type {Terminal[]} */
  const terminals = []; // { label, handle, piPid, kill() }
  /** @param {string} label @param {string} cwd @param {string} tsFile @returns {Terminal} */
  function spawnTerminal(label, cwd, tsFile) {
    const handle = spawnProc({
      cmd: "script",
      args: ["-qec", `node ${LAUNCHER}`, tsFile],
      cwd,
      env: {
        ...process.env,
        // This gate must always spawn real interactive TUIs, even when the
        // E2E runner itself is executing inside a subagent process.
        PI_SUBAGENT_DEPTH: undefined,
        LITTLE_CODER_SUBAGENT: undefined,
        LITTLE_CODER_SLOT_ID: undefined,
        PI_CODING_AGENT_DIR: agentDir,
        TERM: "xterm-256color",
        // Per-run port override: the web-UI extension binds this exact port
        // (WEBUI_PORT is the highest-precedence port source), so both
        // terminals agree with the URL this gate polls. The explicit key
        // overrides any inherited WEBUI_PORT from the calling shell.
        WEBUI_PORT: String(PORT),
      },
      captureStdout,
      onError: (err) => log(`terminal ${label} spawn error:`, String(err)),
      onExit: (code, signal) =>
        log(`terminal ${label} (script) exited code=${code} signal=${signal}`),
    });
    /** @type {Terminal} */
    const t = {
      label,
      handle,
      piPid: null,
      killed: false,
      kill() {
        if (t.piPid && !t.killed) {
          try {
            process.kill(t.piPid, "SIGKILL");
          } catch {
            // already gone
          }
        }
        handle.kill("SIGKILL");
        t.killed = true;
      },
    };
    terminals.push(t);
    return t;
  }
  const killAll = () => {
    for (const t of terminals) t.kill();
  };
  return { terminals, spawnTerminal, killAll };
}

/**
 * Lifetime wiring: finish() (RESULT line, kill terminals, delayed tmp
 * cleanup + exit), the SIGINT handler, and the overall watchdog that never
 * lets the gate hang. `onWatchdog` runs after the watchdog FAIL (dumping
 * typescripts).
 */
/**
 * @param {object} opts
 * @param {string} opts.tmp
 * @param {ReturnType<typeof makeHarness>} opts.harness
 * @param {() => void} opts.killAll
 * @param {number} opts.watchdogMs
 * @param {() => void} [opts.onWatchdog]
 */
function makeLifecycle({ tmp, harness, killAll, watchdogMs, onWatchdog }) {
  const { log, fail, isFailed } = harness;
  let finished = false;
  /** @type {NodeJS.Timeout | null} */
  let watchdog = null;
  const finish = () => {
    if (finished) return;
    finished = true;
    if (watchdog) clearTimeout(watchdog);
    const failed = isFailed();
    // Set this immediately as well as exiting explicitly below: an early
    // return must never fall off the end of main() with a zero exit status.
    process.exitCode = failed ? 1 : 0;
    log(failed ? "RESULT: FAIL" : "RESULT: PASS");
    killAll();
    setTimeout(() => {
      if (!failed) rmSync(tmp, { recursive: true, force: true });
      else log(`temporary files retained at ${tmp}`);
      process.exit(failed ? 1 : 0);
    }, 500);
  };
  process.on("SIGINT", () => {
    killAll();
    rmSync(tmp, { recursive: true, force: true });
    process.exit(130);
  });
  // Overall watchdog: never hang the gate forever (unref'd alarm — see
  // armAlarm). finish() is idempotent, so a later main() finally is harmless.
  watchdog = armAlarm(watchdogMs, () => {
    fail(`overall watchdog (${Math.round(watchdogMs / 1000)} s) expired`);
    try {
      if (onWatchdog) onWatchdog();
    } finally {
      finish();
    }
  });
  return { finish };
}

const mode = process.argv.includes("--failover") ? "failover" : "smoke";
// Test-only outcomes let the spawned-process regression exercise the same
// early-return lifecycle without starting interactive TUIs.
const testMode = process.env.WEBUI_FAILOVER_TEST_MODE;

const harness = makeHarness("[webui-e2e]");
const { log, fail, pass, isFailed } = harness;

const { tmp, agentDir, projA, projB, tsA, tsB, statePath } =
  makeSpikeEnv("lc-webui-e2e-");

/**
 * @typedef {object} FleetMember
 * @property {number} [pid]
 * @property {string} [cwd]
 * @typedef {object} FleetState
 * @property {FleetMember[]} [members]
 * @property {{ pid?: number } | null} [owner]
 */
/** @returns {FleetState | null} */
const readState = () =>
  /** @type {FleetState | null} */ (readJsonFileOrNull(statePath));
const until = makeUntil(isFailed);
const { terminals, spawnTerminal, killAll } = makeTerminals({
  agentDir,
  log,
  captureStdout: true,
});

/** @param {Terminal} t @param {string} text @param {string} typescript */
async function typeInto(t, text, typescript) {
  // Membership/ownership can become ready before the TUI has finished
  // loading extensions. Wait for the footer's interrupt hint (rendered by
  // the ready editor), rather than sending the command into the startup
  // selector. The bounded retry still fails a genuinely broken TUI.
  const terminalOutput = () => t.handle.getStdout() || readFileText(typescript);
  const stdin = t.handle.proc.stdin;
  if (!stdin) throw new Error(`terminal ${t.label} stdin is unavailable`);
  await waitFor(() => /esc interrupt/.test(terminalOutput()), {
    timeoutMs: 45_000,
  });
  for (let attempt = 0; attempt < 3; attempt++) {
    stdin.write("\x1b");
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    stdin.write(text);
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    stdin.write("\r");
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    if (/web UI enabled/.test(terminalOutput())) return;
  }
}

/** Discover the pi pid for a terminal from the fleet state (by cwd). */
/** @param {string} cwd @returns {number | null} */
function memberPidForCwd(cwd) {
  const st = readState();
  const m = (st?.members ?? []).find((x) => x.cwd === cwd);
  return typeof m?.pid === "number" ? m.pid : null;
}

async function main() {
  if (testMode === "failure") {
    fail("forced failure (test mode)");
    return;
  }
  if (testMode === "success") {
    pass("forced success (test mode)");
    return;
  }

  PORT = /** @type {number} */ (await pickFreeLoopbackPort());
  BASE = `http://127.0.0.1:${PORT}`;
  log(`mode=${mode} port=${PORT} tmp=${tmp}`);
  const a = spawnTerminal("A", projA, tsA);
  a.cwd = projA;
  log("terminal A launched (projA)");
  const aReady = await until(
    async () => memberPidForCwd(projA) !== null,
    45_000,
  );
  if (!aReady) {
    fail("terminal A never registered as a member");
    dump();
    return;
  }
  pass("terminal A registered as a member");
  a.piPid = memberPidForCwd(projA);

  // A must claim ownership and serve.
  const owns = await until(async () => {
    const st = readState();
    return st?.owner?.pid === a.piPid;
  }, 30_000);
  if (!owns) {
    fail(`terminal A (pid ${a.piPid}) did not claim ownership in 30 s`);
    return;
  }
  pass(`terminal A (pid ${a.piPid}) claimed ownership`);

  const health = await until(async () => {
    try {
      const h = await fetchJson("/health");
      return (
        h.status === 200 && h.body?.ok === true && h.body.ownerPid === a.piPid
      );
    } catch {
      return false;
    }
  }, 10_000);
  if (!health) {
    fail("server did not answer /health with A's pid");
    return;
  }
  pass("server answers /health with A's pid");

  const dash = await fetchText("/").catch(() => null);
  if (
    !dash ||
    dash.status !== 200 ||
    !dash.text.includes("little-coder fleet")
  ) {
    fail("dashboard HTML not served");
    return;
  }
  pass("dashboard HTML served");

  // /web-ui status typed into the PTY → notification in the typescript.
  await typeInto(a, "/web-ui status", tsA);
  const statusShown = await until(
    async () =>
      /web UI enabled/.test(a.handle.getStdout() || readFileText(tsA)),
    15_000,
  );
  if (!statusShown) fail("/web-ui status did not report in the TUI");
  else pass("/web-ui status reports in the TUI");

  if (mode === "smoke") return;

  // ── failover mode ────────────────────────────────────────────────────────
  const b = spawnTerminal("B", projB, tsB);
  b.cwd = projB;
  log("terminal B launched (projB)");
  const bReady = await until(
    async () => memberPidForCwd(projB) !== null,
    45_000,
  );
  if (!bReady) {
    fail("terminal B never registered as a member");
    return;
  }
  b.piPid = memberPidForCwd(projB);
  const notOwner = readState()?.owner?.pid === a.piPid;
  if (!notOwner) {
    fail("terminal B (later starter) must NOT own the server while A is alive");
    return;
  }
  pass("terminal B registered as a non-owner member");

  log(`killing A (pid ${a.piPid}) with SIGKILL…`);
  a.kill();
  const killedAt = Date.now();
  const bOwns = await until(async () => {
    const st = readState();
    if (st?.owner?.pid !== b.piPid) return false;
    try {
      const h = await fetchJson("/health");
      return (
        h.status === 200 && h.body?.ok === true && h.body.ownerPid === b.piPid
      );
    } catch {
      return false;
    }
  }, 20_000);
  if (!bOwns) {
    fail(`terminal B did not reclaim ownership within 20 s`);
    const st = readState();
    log("state at failure:", JSON.stringify(st, null, 2));
    return;
  }
  const dt = ((Date.now() - killedAt) / 1000).toFixed(1);
  pass(`terminal B reclaimed ownership + is serving (${dt} s after kill)`);

  // A's member entry must be reaped by the next locked write.
  const reaped = await until(async () => {
    const st = readState();
    return !(st?.members ?? []).some((m) => m.pid === a.piPid);
  }, 20_000);
  if (!reaped) fail("A's member entry was not reaped");
  else pass("A's member entry reaped");

  const dashAfter = await fetchText("/").catch(() => null);
  if (!dashAfter || dashAfter.status !== 200) {
    fail("dashboard not served after failover");
  } else {
    pass("dashboard served after failover");
  }
}

function dump() {
  for (const t of terminals) {
    log(`── terminal ${t.label} typescript (tail) ──`);
    const c = readFileText(t.label === "A" ? tsA : tsB);
    log(c.split("\n").slice(-30).join("\n"));
  }
}

const { finish } = makeLifecycle({
  tmp,
  harness,
  killAll,
  // Must stay ABOVE the sum of all `until(...)` step budgets (45+30+10+15+45+20+20 = 185 s)
  // plus headroom for process spawns/teardown, otherwise the overall watchdog
  // fires mid-run and masks step-level diagnostics.
  watchdogMs: 210_000,
  onWatchdog: () => {
    dump();
  },
});

main()
  .catch((err) => {
    log("unexpected error:", err);
    fail("unexpected error");
  })
  .finally(() => finish());
