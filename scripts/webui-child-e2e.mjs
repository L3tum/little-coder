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
// Owner-kill orphan check (finding 17b) is NOT exercised here: in this
// hermetic setup the "owner" is this script's own process — killing it
// kills the test. The orphan path (owner dead → child hard-exits) is
// unit-tested in .pi/extensions/webui/index.test.ts with a stubbed
// process.exit.
//
// Exit 0 = PASS, 1 = FAIL.

// Global wall-clock bound for the whole run: even if every per-section
// timeout stacks up (worst case ~50+ s of waits plus child spawn overhead),
// the run must never exceed this — the alarm below forces a FAIL + exit.
const GLOBAL_WALL_CLOCK_MS = 120_000;

import { rmSync, existsSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import {
  armAlarm,
  freshTmpDir,
  makeAgentDir,
  makeHarness,
  spawnProc,
  waitFor,
  waitForProcessGone,
  waitForSpawn,
} from "./_lib/webui-e2e.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const LAUNCHER = join(HERE, "..", "bin", "little-coder.mjs");

// Throwaway agent dir so fleet state never touches the real agent dir.
const tmpAgent = makeAgentDir("lc-webui-e2e-agent-");
process.env.PI_CODING_AGENT_DIR = tmpAgent;

// Harness (shared lib): same `[e2e]` tag / FAIL / PASS output as before.
const { log, fail, pass, isFailed } = makeHarness("[e2e]");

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

/**
 * @param {typeof import("../.pi/extensions/webui/rpc-children.ts").createRpcChildManager} createRpcChildManager
 * @param {typeof import("../.pi/extensions/_shared/webui-state.mjs").readMembers} readMembers
 */
async function runE2E(createRpcChildManager, readMembers) {
  const start = Date.now();
  // Per-section timing: marks the sections reached so far (the global
  // alarm reports these if the wall-clock bound is exceeded).
  /** @type {string[]} */
  const sectionsReached = [];
  /** @param {string} label */
  const tmark = (label) => {
    sectionsReached.push(label);
    log(`t=+${((Date.now() - start) / 1000).toFixed(1)}s ${label}`);
  };
  // Hard global alarm (unref'd so it never holds the event loop open by
  // itself): if the run has not finished by the wall-clock bound, record a
  // failure through the usual failure state and exit non-zero.
  const globalAlarm = armAlarm(GLOBAL_WALL_CLOCK_MS, () => {
    fail(`global wall-clock bound (${GLOBAL_WALL_CLOCK_MS / 1000} s) exceeded`);
    log("sections reached so far: " + sectionsReached.join(", "));
    process.exit(1);
  });

  const tmp = freshTmpDir("lc-webui-child-e2e-");
  const allowed = join(tmp, "allowed");
  // A NON-EXISTENT project dir under the allowlist: the spawn must
  // mkdir -p it (finding 17a — the review's only untested e2e path).
  const proj = join(allowed, "brand-new", "proj");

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
    // 1. spawn a real child in a (missing, allowed) dir → resolves on
    //    ready (get_state) and the dir now EXISTS (mkdir -p ran).
    const t0 = Date.now();
    const { id, pid, sessionFile } = await mgr.spawnChild({ cwd: proj });
    log(`child ready in ${Date.now() - t0}ms (id=${id} pid=${pid})`);
    if (pid > 0) pass("child booted and reached ready");
    else fail("child not ready");
    if (existsSync(proj)) pass("spawn created the missing cwd (mkdir -p)");
    else fail("spawn did not create the missing cwd: " + proj);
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

    // 8. Exercise the dev-gated launcher entry override with a real child.
    // The stub exits normally so the launcher (and its V8 coverage) flushes.
    const stubEntry = join(tmp, "stub-pi.mjs");
    const stubMarker = join(tmp, "stub-pi-ran");
    writeFileSync(
      stubEntry,
      'import { writeFileSync } from "node:fs";\n' +
        'writeFileSync(process.env.LITTLE_CODER_STUB_MARKER, "ran");\n',
    );
    /** @type {(result: { code: number | null, signal: NodeJS.Signals | null }) => void} */
    let resolveStubExit = () => {};
    const stubExit = new Promise((resolve) => {
      resolveStubExit = resolve;
    });
    const stub = spawnProc({
      cmd: process.execPath,
      args: [LAUNCHER, "--mode", "rpc"],
      cwd: proj,
      env: {
        ...process.env,
        PI_CODING_AGENT_DIR: tmpAgent,
        PI_SUBAGENT_DEPTH: undefined,
        LITTLE_CODER_SUBAGENT: undefined,
        LITTLE_CODER_NO_UPDATE_CHECK: "1",
        LITTLE_CODER_DEV: "1",
        LITTLE_CODER_PI_ENTRY: stubEntry,
        LITTLE_CODER_STUB_MARKER: stubMarker,
      },
      onExit: (code, signal) => resolveStubExit({ code, signal }),
    });
    await waitForSpawn(stub.proc);
    const stubResult = await stubExit;
    if (stubResult.code === 0 && existsSync(stubMarker)) {
      pass("dev-gated PI entry override launched the hermetic stub");
    } else {
      fail(
        "dev-gated PI entry override did not launch the stub: " +
          JSON.stringify(stubResult) +
          " stdout=" +
          stub.getStdout(),
      );
    }
  } finally {
    clearTimeout(globalAlarm);
    mgr.close();
    rmSync(tmp, { recursive: true, force: true });
    rmSync(tmpAgent, { recursive: true, force: true });
  }
  log(isFailed() ? "RESULT: FAIL" : "RESULT: PASS");
  process.exit(isFailed() ? 1 : 0);
}

/**
 * @param {typeof import("../.pi/extensions/_shared/webui-state.mjs").readMembers} readMembers
 * @param {number} [timeoutMs]
 * @param {number} [intervalMs]
 */
async function waitForFleetMember(
  readMembers,
  timeoutMs = 15000,
  intervalMs = 500,
) {
  return waitFor(
    () => {
      const members = readMembers() ?? [];
      // State file mid-write: readMembers throws — waitFor swallows and
      // retries (same as the old inline catch).
      return (
        members.find(
          (x) => x && x.mode === "web-rpc" && x.parentPid === process.pid,
        ) ?? null
      );
    },
    { timeoutMs, intervalMs },
  );
}

/**
 * @param {import("../.pi/extensions/webui/rpc-children.ts").RpcChildManager} mgr
 * @param {number} id
 * @param {(list: Array<{ type?: string, message?: { role?: string } }>) => boolean} pred
 * @param {number} [timeoutMs]
 */
async function waitForEntries(mgr, id, pred, timeoutMs = 20000) {
  return waitFor(
    async () => {
      // Child may be mid-turn: getEntries throws — retry.
      const data = /** @type {any} */ (await mgr.getEntries(id));
      const list =
        /** @type {Array<{ type?: string, message?: { role?: string } }>} */ (
          Array.isArray(data) ? data : (data?.entries ?? data?.messages ?? [])
        );
      return Array.isArray(list) && pred(list) ? list : null;
    },
    { timeoutMs, intervalMs: 200 },
  );
}

/**
 * @param {import("../.pi/extensions/webui/rpc-children.ts").RpcChildManager} mgr
 * @param {number} id
 * @param {number} [timeoutMs]
 */
async function waitForExit(mgr, id, timeoutMs = 10000) {
  const v = await waitFor(
    () => {
      const c = mgr.listChildren().find((x) => x.id === id);
      return !c || c.status === "dead" ? true : null;
    },
    { timeoutMs, intervalMs: 100 },
  );
  return v === true;
}
