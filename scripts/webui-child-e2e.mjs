#!/usr/bin/env node
// scripts/webui-child-e2e.mjs — P3 E2E: drive a REAL `little-coder --mode rpc`
// child through the rpc-children manager (spawn → ready → prompt → getEntries
// → close), against the real launcher + bundled pi. get_state is config-only;
// the prompt only needs the user-entry to be recorded (no LLM assertion).
//
// Hermetic: fleet state lives in a throwaway $PI_CODING_AGENT_DIR, and the run
// asserts the child SELF-REGISTERS as a "web-rpc" fleet member reporting
// parentPid = this process — the regression guard for the
// LITTLE_CODER_WEB_CHILD / LITTLE_CODER_OWNER_PID spawn env (index.ts only
// registers web children when those are set).
//
// Exit 0 = PASS, 1 = FAIL.

// Global wall-clock bound for the whole run: even if every per-section
// timeout stacks up (worst case ~50+ s of waits plus child spawn overhead),
// the run must never exceed this — the alarm below forces a FAIL + exit.
const GLOBAL_WALL_CLOCK_MS = 120_000;

import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

const HERE = dirname(fileURLToPath(import.meta.url));
const LAUNCHER = join(HERE, "..", "bin", "little-coder.mjs");

// Throwaway agent dir so fleet state never touches the real agent dir.
const tmpAgent = mkdtempSync(join(tmpdir(), "lc-webui-e2e-agent-"));
writeFileSync(
  join(tmpAgent, "settings.json"),
  JSON.stringify({ little_coder: { web_ui: true } }),
);
process.env.PI_CODING_AGENT_DIR = tmpAgent;

// Load the manager (TS) and the shared state module (MJS) the same way the
// extension host does — via jiti.
const jiti = createJiti(import.meta.url, { interopDefault: true });
const { createRpcChildManager } = jiti(
  join(HERE, "..", ".pi", "extensions", "webui", "rpc-children.ts"),
);
const { readMembers } = jiti(
  join(HERE, "..", ".pi", "extensions", "_shared", "webui-state.mjs"),
);

runE2E(createRpcChildManager, readMembers);

let failed = false;
const log = (...a) => console.log("[e2e]", ...a);
const fail = (m) => {
  failed = true;
  log("FAIL:", m);
};
const pass = (m) => log("PASS:", m);

async function runE2E(createRpcChildManager, readMembers) {
  const start = Date.now();
  // Per-section timing: marks the sections reached so far (the global
  // alarm reports these if the wall-clock bound is exceeded).
  const sectionsReached = [];
  const tmark = (label) => {
    sectionsReached.push(label);
    log(`t=+${((Date.now() - start) / 1000).toFixed(1)}s ${label}`);
  };
  // Hard global alarm (unref'd so it never holds the event loop open by
  // itself): if the run has not finished by the wall-clock bound, record a
  // failure through the usual failure state and exit non-zero.
  const globalAlarm = setTimeout(() => {
    fail(`global wall-clock bound (${GLOBAL_WALL_CLOCK_MS / 1000} s) exceeded`);
    log("sections reached so far: " + sectionsReached.join(", "));
    process.exit(1);
  }, GLOBAL_WALL_CLOCK_MS);
  globalAlarm.unref();

  const tmp = mkdtempSync(join(tmpdir(), "lc-webui-child-e2e-"));
  const allowed = join(tmp, "allowed");
  const proj = join(allowed, "proj");
  mkdirSync(proj, { recursive: true });

  // Undefined values drop the vars from the child's env (child_process), so
  // the child's webui extension is NOT subagent-exempt and state lands in the
  // tmp agent dir. The manager adds LITTLE_CODER_WEB_CHILD /
  // LITTLE_CODER_OWNER_PID to the spawn env itself.
  const mgr = createRpcChildManager({
    listAllowedDirs: () => [allowed],
    execPath: process.execPath,
    launcherPath: LAUNCHER,
    env: {
      PI_CODING_AGENT_DIR: tmpAgent,
      PI_SUBAGENT_DEPTH: undefined,
      LITTLE_CODER_SUBAGENT: undefined,
    },
  });

  try {
    // 1. spawn a real child in an allowed dir → resolves on ready (get_state).
    const t0 = Date.now();
    const { id, pid, sessionFile } = await mgr.spawnChild({ cwd: proj });
    log(`child ready in ${Date.now() - t0}ms (id=${id} pid=${pid})`);
    if (pid > 0) pass("child booted and reached ready");
    else fail("child not ready");
    if (sessionFile && sessionFile.endsWith(".jsonl"))
      pass("sessionFile captured: " + sessionFile);
    else fail("no sessionFile: " + sessionFile);
    tmark("boot done");

    // 2. listChildren reflects it.
    const list = mgr.listChildren();
    if (list.some((c) => c.id === id && c.status === "ready"))
      pass("listChildren shows the ready child");
    else fail("listChildren missing child: " + JSON.stringify(list));

    // 3. fleet registration: the child's webui extension registers itself on
    //    its first 5 s tick — poll the shared state file for the member.
    //
    // NOTE: the launcher (bin/little-coder.mjs) is a WRAPPER — the manager's
    //    tracked `pid` is the launcher's, while the member registers under
    //    the real pi runtime process (the launcher's child, unobservable
    //    here). In this hermetic throwaway agent dir, a web-rpc member with
    //    parentPid === our pid can only be THIS child.
    const member = await waitForFleetMember(readMembers);
    // Capture the grandchild pid (the real pi runtime, not the launcher
    // wrapper the manager tracks) so the close section can prove the kill
    // chain reached it.
    const grandchildPid = member ? member.pid : null;
    if (member)
      pass(
        "child registered as web-rpc fleet member (pid=" +
          member.pid +
          " parentPid=" +
          member.parentPid +
          ")",
      );
    else
      fail(
        "child never appeared in readMembers() as a web-rpc member with parentPid=" +
          process.pid +
          " (tracked launcher pid=" +
          pid +
          ") — is LITTLE_CODER_WEB_CHILD / LITTLE_CODER_OWNER_PID set in the spawn env?",
      );
    tmark("member registered");

    // 4. prompt → the user entry is written at turn START (before any LLM).
    //    Fire-and-forget: the command's RESPONSE waits for the full turn,
    //    which hangs when no model is configured — but the user entry is
    //    recorded immediately, and getEntries reads it independently.
    mgr.prompt(id, "e2e probe — reply pong").catch(() => {});
    const entries = await waitForEntries(mgr, id, (list) =>
      list.some(
        (e) => e.type === "message" && e.message && e.message.role === "user",
      ),
    );
    // HARD gate: the user entry is written at turn start (before any LLM
    // call, so a missing model is not an excuse) — this is the only place
    // real prompt delivery is exercised, so a drop must fail the run.
    if (entries) pass("prompt recorded a user entry");
    else fail("no user entry recorded after prompt (delivery broken?)");

    // 5. getCommands returns a palette (runtime + builtins).
    const palette = await mgr.getCommands(id);
    if (Array.isArray(palette) && palette.length > 0)
      pass("getCommands returned " + palette.length + " commands");
    else fail("getCommands empty");
    tmark("ops done");

    // 6. close → the child exits.
    mgr.closeChild(id);
    const exited = await waitForExit(mgr, id);
    if (exited) pass("child exited on close");
    else fail("child did not exit on close");

    // 7. kill chain: closeChild ends stdin (graceful RPC shutdown) and
    //    escalates SIGTERM → SIGKILL to the launcher, and the launcher
    //    (bin/little-coder.mjs) forwards SIGTERM to the pi runtime
    //    grandchild and re-raises on close — so the grandchild MUST exit.
    //    A surviving grandchild is an orphaned pi process = real regression.
    //    This is a PROCESS liveness check, not a state-file check: stale
    //    fleet entries are normal after close, the process is the claim.
    if (grandchildPid) {
      const gone = await waitForProcessGone(grandchildPid, 3000, 150);
      if (gone)
        pass(
          "kill chain reached the pi runtime (grandchild pid " +
            grandchildPid +
            " exited)",
        );
      else
        fail(
          "pi-runtime grandchild pid " +
            grandchildPid +
            " still alive 3s after closeChild — kill chain broken",
        );
    }
    tmark("close done");
  } finally {
    clearTimeout(globalAlarm);
    mgr.close();
    rmSync(tmp, { recursive: true, force: true });
    rmSync(tmpAgent, { recursive: true, force: true });
  }
  log(failed ? "RESULT: FAIL" : "RESULT: PASS");
  process.exit(failed ? 1 : 0);
}

async function waitForFleetMember(
  readMembers,
  timeoutMs = 15000,
  intervalMs = 500,
) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const members = readMembers() ?? [];
      const m = members.find(
        (x) => x && x.mode === "web-rpc" && x.parentPid === process.pid,
      );
      if (m) return m;
    } catch {
      // state file mid-write; retry
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return null;
}

async function waitForEntries(mgr, id, pred, timeoutMs = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const data = await mgr.getEntries(id);
      const list = Array.isArray(data)
        ? data
        : (data?.entries ?? data?.messages ?? []);
      if (Array.isArray(list) && pred(list)) return list;
    } catch {
      // child may be mid-turn; retry
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  return null;
}

async function waitForExit(mgr, id, timeoutMs = 10000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const c = mgr.listChildren().find((x) => x.id === id);
    if (!c || c.status === "dead") return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
}

// signal-0 probe: success or EPERM → alive, ESRCH → dead.
function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e && e.code === "EPERM";
  }
}

// Poll up to timeoutMs (default 20 × 150 ms) until the pid is gone.
async function waitForProcessGone(pid, timeoutMs = 3000, intervalMs = 150) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (!pidAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return !pidAlive(pid);
}
