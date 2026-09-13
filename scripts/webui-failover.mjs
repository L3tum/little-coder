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
//     2. it claims ownership and serves the dashboard (default
//        http://127.0.0.1:15151, WEBUI_PORT overrides the port) —
//        /health reports its pid, / serves the dashboard HTML;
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
// Self-contained: the one-off spike scripts' shared scaffolding
// (webui-spike-shared.mjs) was removed; the helpers this gate needs are
// inlined below.

import { spawn } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const LAUNCHER = join(HERE, "..", "bin", "little-coder.mjs");
// Dashboard port: overridable via WEBUI_PORT for local crash drills that
// need a free port. Used consistently for every URL this gate talks to.
const PORT = process.env.WEBUI_PORT || 15151;
const BASE = `http://127.0.0.1:${PORT}`;

// ── spike scaffolding (inlined from webui-spike-shared.mjs) ───────────────

/**
 * Temp root + isolated agent/proj dirs + web_ui=true settings for the gate.
 * Returns { tmp, agentDir, projA, projB, tsA, tsB, statePath }.
 */
function makeSpikeEnv(prefix) {
  const tmp = mkdtempSync(join(tmpdir(), prefix));
  const agentDir = join(tmp, "agent");
  const projA = join(tmp, "projA");
  const projB = join(tmp, "projB");
  const tsA = join(tmp, "A.typescript");
  const tsB = join(tmp, "B.typescript");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(projA, { recursive: true });
  mkdirSync(projB, { recursive: true });
  writeFileSync(
    join(agentDir, "settings.json"),
    JSON.stringify({ little_coder: { web_ui: true } }),
  );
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

/**
 * log/PASS/FAIL helpers with the script's tag. Exposes isFailed() so
 * helpers (until, finish) can share the flag.
 */
function makeHarness(tag) {
  let failed = false;
  const log = (...a) => console.log(tag, ...a);
  const fail = (msg) => {
    failed = true;
    log("FAIL:", msg);
  };
  const pass = (msg) => log("PASS:", msg);
  return { log, fail, pass, isFailed: () => failed };
}

/** Read + parse the fleet state file; null when unreadable/invalid. */
function makeReadState(statePath) {
  return () => {
    try {
      return JSON.parse(readFileSync(statePath, "utf-8"));
    } catch {
      return null;
    }
  };
}

async function fetchJson(path) {
  const res = await fetch(BASE + path, { signal: AbortSignal.timeout(3000) });
  return { status: res.status, body: await res.json() };
}

async function fetchText(path) {
  const res = await fetch(BASE + path, { signal: AbortSignal.timeout(3000) });
  return { status: res.status, text: await res.text() };
}

/**
 * Poll pred every 300 ms until truthy, timeout, or a FAIL was logged.
 * Pass the harness's isFailed so polling stops on the first failure.
 */
function makeUntil(isFailed) {
  return async (pred, timeoutMs) => {
    const start = Date.now();
    while (!isFailed()) {
      try {
        if (await pred()) return true;
      } catch {
        // keep polling
      }
      if (Date.now() - start > timeoutMs) return false;
      await new Promise((r) => setTimeout(r, 300));
    }
    return false;
  };
}

/**
 * Spawn a little-coder TUI inside a PTY (`script -qec`) against the
 * isolated agent dir. `captureStdout` additionally accumulates the raw PTY
 * output in t.stdout (for diagnostics). Returns { terminals, spawnTerminal,
 * killAll }.
 */
function makeTerminals({ agentDir, log, captureStdout = false }) {
  const terminals = []; // { label, proc, piPid, kill() }
  function spawnTerminal(label, cwd, tsFile) {
    const proc = spawn("script", ["-qec", `node ${LAUNCHER}`, tsFile], {
      cwd,
      env: {
        ...process.env,
        PI_CODING_AGENT_DIR: agentDir,
        TERM: "xterm-256color",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const t = {
      label,
      proc,
      piPid: null,
      kill() {
        if (t.piPid && !t.killed) {
          try {
            process.kill(t.piPid, "SIGKILL");
          } catch {
            // already gone
          }
        }
        try {
          proc.kill("SIGKILL");
        } catch {
          // already gone
        }
        t.killed = true;
      },
    };
    if (captureStdout) t.stdout = "";
    proc.stdout.on("data", (d) => {
      if (captureStdout) t.stdout += d.toString();
    });
    proc.stderr.on("data", () => {});
    proc.on("error", (err) => {
      log(`terminal ${label} spawn error:`, String(err));
    });
    proc.on("exit", (code, signal) => {
      log(`terminal ${label} (script) exited code=${code} signal=${signal}`);
    });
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
function makeLifecycle({ tmp, harness, killAll, watchdogMs, onWatchdog }) {
  const { log, fail, isFailed } = harness;
  const finish = () => {
    log(isFailed() ? "RESULT: FAIL" : "RESULT: PASS");
    killAll();
    setTimeout(() => {
      rmSync(tmp, { recursive: true, force: true });
      process.exit(isFailed() ? 1 : 0);
    }, 500);
  };
  process.on("SIGINT", () => {
    killAll();
    rmSync(tmp, { recursive: true, force: true });
    process.exit(130);
  });
  // Overall watchdog: never hang the gate forever.
  setTimeout(() => {
    fail(`overall watchdog (${Math.round(watchdogMs / 1000)} s) expired`);
    if (onWatchdog) onWatchdog();
    finish();
  }, watchdogMs).unref();
  return { finish };
}

const mode = process.argv.includes("--failover") ? "failover" : "smoke";

const harness = makeHarness("[webui-e2e]");
const { log, fail, pass, isFailed } = harness;

const { tmp, agentDir, projA, projB, tsA, tsB, statePath } =
  makeSpikeEnv("lc-webui-e2e-");

const readState = makeReadState(statePath);
const until = makeUntil(isFailed);
const { terminals, spawnTerminal, killAll } = makeTerminals({
  agentDir,
  log,
  captureStdout: true,
});

function typeInto(t, text) {
  t.proc.stdin.write(text + "\r");
}

/** Discover the pi pid for a terminal from the fleet state (by cwd). */
function memberPidForCwd(cwd) {
  const st = readState();
  const m = (st?.members ?? []).find((x) => x.cwd === cwd);
  return m ? m.pid : null;
}

async function main() {
  log(`mode=${mode} tmp=${tmp}`);
  const a = spawnTerminal("A", projA, tsA);
  a.cwd = projA;
  log("terminal A launched (projA)");
  const aReady = await until(
    async () => memberPidForCwd(projA) !== null,
    45_000,
  );
  if (!aReady) {
    fail("terminal A never registered as a member");
    dump((t) => t);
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
  typeInto(a, "/web-ui status");
  const statusShown = await until(
    async () => /web UI enabled/.test(tsContents(tsA)),
    15_000,
  );
  if (!statusShown) fail("/web-ui status did not report in the TUI");
  else pass("/web-ui status reports in the TUI");

  if (mode === "smoke") {
    finish();
    return;
  }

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

  finish();
}

function tsContents(path) {
  try {
    return readFileSync(path, "utf-8");
  } catch {
    return "";
  }
}

function dump() {
  for (const t of terminals) {
    log(`── terminal ${t.label} typescript (tail) ──`);
    const c = tsContents(t.label === "A" ? tsA : tsB);
    log(c.split("\n").slice(-30).join("\n"));
  }
}

const { finish } = makeLifecycle({
  tmp,
  harness,
  killAll,
  watchdogMs: 120_000,
  onWatchdog: () => {
    dump();
  },
});

main().catch((err) => {
  log("unexpected error:", err);
  killAll();
  rmSync(tmp, { recursive: true, force: true });
  process.exit(1);
});
