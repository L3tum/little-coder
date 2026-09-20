#!/usr/bin/env node
/**
 * E2E regression test for the concurrency extension's fire-and-forget race
 * (the "stale slots pinning the cap" bug — see CHANGELOG, Unreleased/Fixed).
 *
 * The mode-commands pipeline tail delivers report + mode messages as two
 * sendUserMessage(…, { deliverAs: "followUp" }) calls issued microseconds
 * apart. Both can pass pi's prompt() isStreaming check before the first run
 * starts, so two before_agent_start events interleave and both acquire a
 * slot. The loser's agent.prompt() then throws ("Agent is already
 * processing") and settles first, the winner settles last. Before the fix
 * the extension's single currentSlotId cell was clobbered by the second
 * acquire and the winner's slot leaked into little-coder-concurrency.json
 * forever (the reaper only reaps dead pids, and the owner session keeps
 * running).
 *
 * This script drives a REAL pi process (rpc mode) that loads the REAL
 * concurrency extension + REAL slot manager + REAL state file — the seam the
 * unit tests mock away — and asserts the race leaves ZERO slots behind.
 *
 * Hermetic: temp agent dir, no session files, no extensions beyond the three
 * under test, and a DEAD model endpoint (port 9) so no network is touched.
 * The dead endpoint is what makes the test deterministic:
 *   - the winner run's LLM calls fail instantly and retry, so the run (and
 *     its slot) stays alive for a long, observable window, then settles on
 *     its own when pi-ai's retry budget exhausts (a genuine settle — no
 *     abort or kill needed);
 *   - the 2-slot window is seconds wide (the losing run holds its slot
 *     through its own error-retry loop before its deferred throw settles
 *     it), so the race is observable at 200 ms state polling.
 *
 * Expected event shape (verified empirically; the real-model variant races
 * the same way with a ~25 ms 2-slot window):
 *   two before_agent_start acquires (the race — 2 slots appear in the state
 *   file ~20 ms apart) → both runs error-retry against the dead endpoint
 *   (in the real-model variant the loser instead throws immediately — both
 *   shapes are the same bug) → agent_settled ×2, the second-acquired run
 *   settling first → state file back to zero.
 *
 * Assertions:
 *   A1  the race manifested: the state file simultaneously held TWO slots
 *       for this pid (two overlapping runs — the bug's precondition)
 *   A2  after BOTH agent_settleds + grace, the state file holds ZERO slots
 *       for the pid (pre-fix: exactly one — the winner's slot, never released)
 *
 * Exit codes: 0 = pass (race manifested, no leak)
 *             1 = FAIL (leak / hang / protocol error)
 *             2 = the race did NOT manifest (nothing to verify — if pi ever
 *                 makes prompt() flip its run-active flag synchronously this
 *                 test goes vacuous and should be retired)
 *
 * Run: npm run test:concurrency-race   (≈25 s typical)
 * CONCURRENCY_EXT=/path/ext  point at a specific extension build (e.g. the
 * pre-fix one, to prove the test catches the old bug).
 */

import { spawn } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PI_ENTRY = join(
  REPO_ROOT,
  "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js",
);
const CONCURRENCY_EXT =
  process.env.CONCURRENCY_EXT ?? join(REPO_ROOT, ".pi/extensions/concurrency");

const READY_MS = Number(process.env.E2E_READY_MS ?? 6000);
const SETTLE_TIMEOUT_MS = Number(process.env.E2E_SETTLE_TIMEOUT_MS ?? 45000);
const GRACE_MS = Number(process.env.E2E_GRACE_MS ?? 3000);
const POLL_MS = 200;

// ── hermetic workspace ────────────────────────────────────────────────────
const tmp = mkdtempSync(join(tmpdir(), "concrepro-e2e-"));
const AGENT_DIR = join(tmp, "agent");
const REPRO_EXT_DIR = join(tmp, "ext/repro");
const STATE = join(AGENT_DIR, "little-coder-concurrency.json");
mkdirSync(AGENT_DIR, { recursive: true });
mkdirSync(REPRO_EXT_DIR, { recursive: true });

writeFileSync(
  join(AGENT_DIR, "settings.json"),
  JSON.stringify({ quietStartup: true }, null, 2),
);

// Faithful mimic of the mode-commands pipeline tail: two fire-and-forget
// followUp messages, 0 ms apart (the pipeline's report → switchMode → mode
// send is a synchronous call chain).
writeFileSync(
  join(REPRO_EXT_DIR, "index.ts"),
  `import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
export default function (pi: ExtensionAPI) {
  pi.registerCommand("repro", {
    description: "two fire-and-forget followUp messages",
    handler: async (_args: string, _ctx) => {
      void pi.sendUserMessage("REPORT-REPRO: answer with exactly: R1", {
        deliverAs: "followUp",
      });
      void pi.sendUserMessage("[MODE: repro] answer with exactly: R2", {
        deliverAs: "followUp",
      });
    },
  });
}`,
);

function readSlots() {
  try {
    const doc = JSON.parse(readFileSync(STATE, "utf8"));
    return Array.isArray(doc.slots) ? doc.slots : [];
  } catch {
    return [];
  }
}
const mySlots = (pid) => readSlots().filter((s) => s.pid === pid);

const child = spawn(
  process.execPath,
  [
    PI_ENTRY,
    "--mode",
    "rpc",
    "--no-context-files",
    "--no-extensions",
    "--no-session",
    "--model",
    "llamacpp/Qwen",
    "-e",
    join(REPO_ROOT, ".pi/extensions/llama-cpp-provider"),
    "-e",
    CONCURRENCY_EXT,
    "-e",
    REPRO_EXT_DIR,
  ],
  {
    cwd: REPO_ROOT,
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...process.env,
      PI_CODING_AGENT_DIR: AGENT_DIR,
      // Undefined values drop the vars from the child's env (child_process),
      // so the child's concurrency extension is NOT subagent-exempt and
      // acquires slots even when this script runs from a subagent context.
      PI_SUBAGENT_DEPTH: undefined,
      LITTLE_CODER_SUBAGENT: undefined,
      LITTLE_CODER_SLOT_ID: undefined,
      // Dead port: the winner run's LLM calls fail instantly and retry —
      // the run (and its slot) stay alive without any network.
      LLAMACPP_BASE_URL: "http://127.0.0.1:9/v1",
      LITTLE_CODER_NO_CTX_PROBE: "1",
      PI_SKIP_VERSION_CHECK: "1",
    },
  },
);

let buf = "";
let agentSettleds = 0;
let stderrTail = "";
let childExited = false;

child.stdout.on("data", (d) => {
  buf += d.toString();
  let idx;
  while ((idx = buf.indexOf("\n")) !== -1) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (line) {
      try {
        const o = JSON.parse(line);
        // agent_start/agent_end are per-TURN events (the error-retry loop
        // emits several per run); only agent_settled brackets a full run, so
        // it is the sole settle counter here.
        if (o.type === "agent_settled") agentSettleds++;
      } catch {
        // non-JSON line — ignore
      }
    }
  }
});
child.stderr.on("data", (d) => {
  stderrTail = (stderrTail + d.toString()).slice(-2000);
});
child.on("exit", () => {
  childExited = true;
});

function cleanup() {
  try {
    child.kill("SIGKILL");
  } catch {}
  rmSync(tmp, { recursive: true, force: true });
}
function fail(msg) {
  console.error(`\nFAIL: ${msg}`);
  try {
    console.error(`state at failure: ${readFileSync(STATE, "utf8")}`);
  } catch {}
  if (stderrTail) console.error(`child stderr tail:\n${stderrTail}`);
  cleanup();
  process.exit(1);
}

try {
  await sleep(READY_MS);
  if (childExited) fail("pi process exited during startup");
  console.log(`pi ready (pid=${child.pid}); sending /repro`);
  const t0 = Date.now();
  child.stdin.write(
    JSON.stringify({ type: "prompt", id: 1, message: "/repro" }) + "\n",
  );

  // ── Phase A: wait for BOTH runs to settle, watching the state file for
  // the race's signature: two simultaneous slots for this pid.
  let raceManifested = false;
  let lastSig = "";
  while (agentSettleds < 2) {
    if (childExited) fail("pi process exited before both runs settled");
    if (Date.now() - t0 > SETTLE_TIMEOUT_MS) {
      fail(
        `only ${agentSettleds} agent_settled within ${SETTLE_TIMEOUT_MS / 1000}s`,
      );
    }
    const sig = JSON.stringify(mySlots(child.pid));
    if (sig !== lastSig) {
      lastSig = sig;
      console.log(
        `  [t+${((Date.now() - t0) / 1000).toFixed(1)}s] slots: ${sig}`,
      );
      if (mySlots(child.pid).length >= 2) raceManifested = true;
    }
    await sleep(POLL_MS);
  }
  console.log(
    `both runs settled at t+${((Date.now() - t0) / 1000).toFixed(1)}s (race=${raceManifested})`,
  );

  if (!raceManifested) {
    console.error(
      "\nEXIT 2: the race did not manifest (never saw two simultaneous slots — " +
        "the two messages serialized cleanly). Nothing to verify; see the " +
        "script header for when this test goes vacuous.",
    );
    cleanup();
    process.exit(2);
  }

  // ── Phase B: the regression assertion — ZERO slots left behind.
  // (Pre-fix: the phantom's settle released the SECOND slot and the winner's
  // settle hit a null cell — the winner's slot stayed here forever.)
  const graceDeadline = Date.now() + GRACE_MS;
  for (;;) {
    const mine = mySlots(child.pid);
    if (mine.length === 0) break;
    if (Date.now() > graceDeadline) {
      fail(
        `LEAK: ${mine.length} slot(s) still held for pid ${child.pid} after both settles: ${JSON.stringify(mine)}`,
      );
    }
    await sleep(POLL_MS);
  }
  console.log(`ok: no leftover slots for pid ${child.pid} after both settles`);
  console.log("\nPASS: race manifested, both runs settled, state file clean");
  cleanup();
  process.exit(0);
} finally {
  if (existsSync(STATE)) {
    try {
      console.error(`state file at exit: ${readFileSync(STATE, "utf8")}`);
    } catch {}
  }
  cleanup();
}
