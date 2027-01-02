#!/usr/bin/env node
/**
 * E2E regression test for the CROSS-PROCESS slot cap (the machine-wide
 * pool in _shared/concurrency.mjs).
 *
 * The single-process race e2e (concurrency-race-e2e.mjs) covers the
 * fire-and-forget double acquire within ONE process. This one covers the
 * other direction: three SEPARATE pi processes drawing from ONE shared
 * state file. If the cap ever degrades to a per-process pool — each
 * process resolving a different state-file path, or slot accounting that
 * only sees in-process state — all three children would run in parallel
 * and the assertions below fail.
 *
 * Setup: one hermetic agent dir (max_concurrency: 2) shared by all three
 * children via PI_CODING_AGENT_DIR → ONE state file, ONE pool. Each child
 * gets a plain prompt against a DEAD model endpoint (port 9), so its run
 * stays alive for a long, observable window (pi-ai's error-retry budget,
 * ~10 s here) and settles on its own — no abort, no kill, no network.
 *
 * Expected: two children acquire immediately (pool full at 2), the THIRD
 * queues in before_agent_start (acquireSlot polls under the shared file
 * lock) and only starts once the first wave releases a slot — so it
 * settles a full wave later.
 *
 * Assertions:
 *   A1  cap: the state file NEVER holds more than 2 slots at once
 *   A2  non-vacuous: the pool DID fill to the cap (two simultaneous slots
 *       observed) — otherwise there was no contention to verify
 *   A3  queue: the settle spread (last - first) is at least 5 s — the
 *       third child ran a SECOND wave, it did not start in parallel
 *   A4  clean: after all settles + grace, the state file holds ZERO slots
 *
 * A per-process cap fails A1 (three simultaneous slots) and/or A3 (all
 * three settle together, spread ~0 s).
 *
 * Exit codes: 0 = pass, 1 = FAIL, 2 = vacuous (no contention observed).
 *
 * Run: npm run test:concurrency-cross-process   (≈35 s typical)
 * CONCURRENCY_EXT=/path/ext  point at a specific extension build.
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
import { until } from "./_lib/test-helpers.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PI_ENTRY = join(
  REPO_ROOT,
  "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js",
);
const CONCURRENCY_EXT =
  process.env.CONCURRENCY_EXT ?? join(REPO_ROOT, ".pi/extensions/concurrency");

// The pool this test uses: two slots, three children — the (cap+1)th
// child MUST queue. (effectiveMaxConcurrency's floor is 2, so low RAM
// cannot push the effective cap below this test's cap.)
const CAP = 2;
const N_CHILDREN = CAP + 1;

const READY_MS = Number(process.env.E2E_READY_MS ?? 8000);
const SETTLE_TIMEOUT_MS = Number(process.env.E2E_SETTLE_TIMEOUT_MS ?? 90000);
const GRACE_MS = Number(process.env.E2E_GRACE_MS ?? 3000);
const MIN_WAVE_GAP_MS = Number(process.env.E2E_MIN_WAVE_GAP_MS ?? 5000);
const POLL_MS = 200;

// ── hermetic workspace ────────────────────────────────────────────────────
const tmp = mkdtempSync(join(tmpdir(), "concxproc-e2e-"));
const AGENT_DIR = join(tmp, "agent");
const STATE = join(AGENT_DIR, "little-coder-concurrency.json");
mkdirSync(AGENT_DIR, { recursive: true });

// ALL children share this agent dir → ONE shared state file → ONE pool.
// That shared path is the very thing under test: if any child resolved a
// different state file, the cap below would not hold across processes.
writeFileSync(
  join(AGENT_DIR, "settings.json"),
  JSON.stringify(
    { quietStartup: true, little_coder: { max_concurrency: CAP } },
    null,
    2,
  ),
);

/**
 * @typedef {{ pid?: number, slotId?: string }} Slot
 * @typedef {{ child: import("node:child_process").ChildProcess, settledAt: number | null, exited: boolean, stderrTail: string }} ChildRecord
 */

/** @returns {Slot[]} */
function readSlots() {
  try {
    const doc = JSON.parse(readFileSync(STATE, "utf8"));
    return Array.isArray(doc.slots) ? doc.slots : [];
  } catch {
    return [];
  }
}

/** @type {ChildRecord[]} */
const children = [];
function spawnChild() {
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
    ],
    {
      cwd: REPO_ROOT,
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...process.env,
        // The shared pool: every child resolves the SAME state file.
        PI_CODING_AGENT_DIR: AGENT_DIR,
        // Undefined values drop the vars from the child's env
        // (child_process semantics), so the child's concurrency extension
        // is NOT subagent-exempt even when this script itself runs from a
        // subagent context.
        PI_SUBAGENT_DEPTH: undefined,
        LITTLE_CODER_SUBAGENT: undefined,
        LITTLE_CODER_SLOT_ID: undefined,
        // Dead port: each run's LLM calls fail instantly and retry — the
        // run stays alive for a long, observable window, then settles on
        // its own when pi-ai's retry budget exhausts. No network touched.
        LLAMACPP_BASE_URL: "http://127.0.0.1:9/v1",
        LITTLE_CODER_NO_CTX_PROBE: "1",
        PI_SKIP_VERSION_CHECK: "1",
      },
    },
  );
  /** @type {ChildRecord} */
  const rec = { child, settledAt: null, exited: false, stderrTail: "" };
  let buf = "";
  child.stdout.on("data", (d) => {
    buf += d.toString();
    let idx;
    while ((idx = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      try {
        const o = JSON.parse(line);
        // agent_start/agent_end are per-TURN events (the error-retry loop
        // emits several per run); only agent_settled brackets a full run.
        if (o.type === "agent_settled" && rec.settledAt === null) {
          rec.settledAt = Date.now();
        }
      } catch {
        // non-JSON line — ignore
      }
    }
  });
  child.stderr.on("data", (d) => {
    rec.stderrTail = (rec.stderrTail + d.toString()).slice(-2000);
  });
  child.on("exit", () => {
    rec.exited = true;
  });
  children.push(rec);
}

let maxSeen = 0;
let everFull = false;
let lastCount = -1;
/** @type {Map<number, number>} */
const firstSeen = new Map(); // pid -> ms since prompts sent
const t0 = Date.now();

function cleanup() {
  for (const c of children) {
    try {
      c.child.kill("SIGKILL");
    } catch {}
  }
  rmSync(tmp, { recursive: true, force: true });
}
/** @param {string} msg @returns {never} */
function fail(msg) {
  console.error(`\nFAIL: ${msg}`);
  try {
    console.error(`state at failure: ${readFileSync(STATE, "utf8")}`);
  } catch {}
  for (let i = 0; i < children.length; i++) {
    const c = children[i];
    console.error(
      `  child ${i} pid=${c.child.pid} settledAt=${c.settledAt} exited=${c.exited}`,
    );
    if (c.stderrTail) {
      console.error(`  child ${i} stderr tail:\n${c.stderrTail}`);
    }
  }
  cleanup();
  process.exit(1);
}

try {
  for (let i = 0; i < N_CHILDREN; i++) spawnChild();

  await sleep(READY_MS);
  for (let i = 0; i < children.length; i++) {
    if (children[i].exited) fail(`pi process ${i} exited during startup`);
  }
  console.log(`all ${N_CHILDREN} children ready; sending prompts`);
  for (const c of children) {
    if (!c.child.stdin) throw new Error("child stdin is unavailable");
    c.child.stdin.write(
      JSON.stringify({
        type: "prompt",
        id: 1,
        message: "Answer with exactly: R",
      }) + "\n",
    );
  }

  // ── Watch the shared state file until all three runs settle.
  await until(
    "all runs to settle",
    () => {
      if (children.every((c) => c.settledAt !== null)) return true;
      if (children.some((c) => c.exited && c.settledAt === null)) {
        fail("a pi process exited before its run settled");
      }
      if (Date.now() - t0 > SETTLE_TIMEOUT_MS) {
        fail(`not all runs settled within ${SETTLE_TIMEOUT_MS / 1000}s`);
      }
      const slots = readSlots();
      if (slots.length !== lastCount) {
        lastCount = slots.length;
        const at = ((Date.now() - t0) / 1000).toFixed(1);
        console.log(`  [t+${at}s] pool: ${slots.length}/${CAP} slots`);
      }
      if (slots.length > maxSeen) maxSeen = slots.length;
      if (slots.length === CAP) everFull = true;
      for (const s of slots) {
        if (s && typeof s.pid === "number" && !firstSeen.has(s.pid)) {
          firstSeen.set(s.pid, Date.now() - t0);
        }
      }
      return false;
    },
    { timeoutMs: SETTLE_TIMEOUT_MS, intervalMs: POLL_MS },
  );

  const settles = children.map((c) => {
    if (c.settledAt === null)
      throw new Error("child settled timestamp missing after wait");
    return c.settledAt - t0;
  });
  const first = Math.min(...settles);
  const last = Math.max(...settles);
  const spread = last - first;
  console.log(
    `all runs settled: spread ${spread} ms; first t+${first}; last t+${last}`,
  );
  for (const [pid, at] of firstSeen) {
    console.log(`  pid ${pid}: first slot at t+${at} ms`);
  }

  // A1: the cap held at every observed instant.
  if (maxSeen > CAP) {
    fail(
      `cap violated: ${maxSeen} simultaneous slots observed (cap ${CAP}) — the pool is not shared across processes`,
    );
  }
  // A3: the (cap+1)th child queued — it settled a full wave later.
  if (spread < MIN_WAVE_GAP_MS) {
    fail(`no second wave: settle spread ${spread} ms < ${MIN_WAVE_GAP_MS} ms`);
  }

  // A4: zero slots left behind (after the last settle's release + grace).
  const graceDeadline = Date.now() + GRACE_MS;
  await until(
    "slots to be released",
    () => {
      const slots = readSlots();
      if (slots.length === 0) return true;
      if (Date.now() > graceDeadline) {
        fail(`LEAK: ${slots.length} slot(s) still held after all settles`);
      }
      return false;
    },
    { timeoutMs: GRACE_MS, intervalMs: POLL_MS },
  );

  if (!everFull) {
    console.error(
      "\nEXIT 2: pool never filled to the cap (no contention observed — " +
        "nothing to verify; see the script header).",
    );
    cleanup();
    process.exit(2);
  }

  console.log(`ok: no leftover slots after all settles`);
  console.log(
    "PASS: cap held across processes; the third child queued and ran a " +
      "second wave; state file clean",
  );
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
