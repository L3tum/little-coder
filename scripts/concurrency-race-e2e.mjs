#!/usr/bin/env node
/**
 * E2E regression test for the concurrency extension's fire-and-forget tail
 * (the mode-commands pipeline delivers report + mode messages as two
 * sendUserMessage(…, { deliverAs: "followUp" }) calls issued microseconds
 * apart).
 *
 * HISTORY: this test originally caught the "stale slots pinning the cap"
 * bug — both messages could pass pi's prompt() isStreaming check before the
 * first run started, so two before_agent_start events raced and BOTH acquired
 * a slot; the loser's agent.prompt() then threw ("Agent is already
 * processing"), and the pre-fix LIFO marker cell desync so the winner's slot
 * leaked forever.
 *
 * As of the preflight-cancel work (see plans/concurrency-queue-cancel-
preflight.md) the race is GONE BY DESIGN: AgentSession.prompt() now gates on
 * a pending-preflight marker, so the second message joins the VISIBLE
 * followUp queue instead of starting a second racing preflight. The agent
 * loop consumes that followUp at the next turn boundary — so BOTH messages
 * run inside ONE agent run under ONE slot, and the run settles exactly once.
 *
 * The dead model endpoint (port 9) is still what makes the test
 * deterministic: the run's LLM calls (A's turn + B's followUp turn + the
 * error-retry cycles) fail instantly and retry, so the run (and its slot)
 * stays alive for a long, observable window (~25–35 s), then settles on its
 * own when pi-ai's retry budget exhausts (a genuine settle — no abort or
 * kill needed).
 *
 * This script drives a REAL pi process (rpc mode) that loads the REAL
 * concurrency extension + REAL slot manager + REAL state file — the seam the
 * unit tests mock away.
 *
 * Assertions (new semantics):
 *   S1  the extension ran (at least one slot appeared for this pid) and the
 *       second message did NOT start a second racing preflight: the state
 *       file NEVER held two simultaneous slots for this pid (two would mean
 *       the preflight gate regressed — the pre-fix bug).
 *   S2  after the (single) settle + grace, the state file holds ZERO slots
 *       for the pid (the original leak assertion — guards LIFO settle
 *       correctness: the one marker pushed must be the one popped).
 *   S3  BOTH fire-and-forget messages were delivered into the session
 *       transcript (get_messages contains the report AND the mode message)
 *       — the pre-fix loser's agent.prompt() threw and its message was lost.
 *
 * Exit codes: 0 = pass (serialized, both delivered, no leak)
 *             1 = FAIL (regression: racing preflight / leak / hang / lost
 *                 message / protocol error)
 *
 * Run: npm run test:concurrency-race   (≈40 s typical)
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

const READY_MS = Number(process.env.E2E_READY_MS ?? 6000);
const SETTLE_TIMEOUT_MS = Number(process.env.E2E_SETTLE_TIMEOUT_MS ?? 90000);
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

/** @typedef {{ pid?: number, slotId?: string }} Slot */
/** @typedef {{ id?: number, type?: string, success?: boolean, data?: any, error?: unknown }} RpcResponse */
/** @typedef {{ role?: string, content?: string | Array<{ text?: string }> }} Message */

/** @returns {Slot[]} */
function readSlots() {
  try {
    const doc = JSON.parse(readFileSync(STATE, "utf8"));
    return Array.isArray(doc.slots) ? doc.slots : [];
  } catch {
    return [];
  }
}
/** @param {number | undefined} pid */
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
/** @type {Map<number, RpcResponse>} */
const responses = new Map(); // id → response object
/** @type {Map<number, (response: RpcResponse) => void>} */
const responseWaiters = new Map(); // id → (o) => void
let nextId = 0;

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
        if (o.id !== undefined && o.type === "response") {
          responses.set(o.id, o);
          const w = responseWaiters.get(o.id);
          if (w) {
            responseWaiters.delete(o.id);
            w(o);
          }
        }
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
/** @param {string} type @param {Record<string, unknown>} [payload] */
function send(type, payload = {}) {
  const id = ++nextId;
  child.stdin.write(JSON.stringify({ type, id, ...payload }) + "\n");
  return id;
}
/** @param {number} id @param {number} timeoutMs @returns {Promise<RpcResponse>} */
function waitForResponse(id, timeoutMs) {
  return new Promise((res, rej) => {
    const r = responses.get(id);
    if (r) return res(r);
    const t = setTimeout(() => {
      responseWaiters.delete(id);
      rej(new Error(`no response to ${id} within ${timeoutMs}ms`));
    }, timeoutMs);
    responseWaiters.set(id, (o) => {
      clearTimeout(t);
      res(o);
    });
  });
}
/** @param {string} msg @returns {never} */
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
    JSON.stringify({ type: "prompt", id: 0, message: "/repro" }) + "\n",
  );

  // ── Phase A: wait for the run to settle. The preflight gate must keep the
  // two messages from racing: track the max simultaneous slots for this
  // pid — two would mean the gate regressed (a second invisible preflight).
  let sawSlot = false;
  let maxSimultaneous = 0;
  let lastSig = "";
  await until(
    "agent run to settle",
    () => {
      if (agentSettleds >= 1) return true;
      if (childExited) fail("pi process exited before the run settled");
      if (Date.now() - t0 > SETTLE_TIMEOUT_MS) {
        fail(`no agent_settled within ${SETTLE_TIMEOUT_MS / 1000}s`);
      }
      const sig = JSON.stringify(mySlots(child.pid));
      if (sig !== lastSig) {
        lastSig = sig;
        const n = mySlots(child.pid).length;
        if (n > 0) sawSlot = true;
        if (n > maxSimultaneous) maxSimultaneous = n;
        console.log(
          `  [t+${((Date.now() - t0) / 1000).toFixed(1)}s] slots: ${sig}`,
        );
      }
      return false;
    },
    { timeoutMs: SETTLE_TIMEOUT_MS, intervalMs: POLL_MS },
  );
  console.log(
    `run settled at t+${((Date.now() - t0) / 1000).toFixed(1)}s ` +
      `(max simultaneous slots: ${maxSimultaneous})`,
  );

  if (!sawSlot) {
    fail(
      "S1 FAIL: no slot ever appeared for this pid — the extension did not run (setup broken?)",
    );
  }
  if (maxSimultaneous >= 2) {
    fail(
      `S1 FAIL: ${maxSimultaneous} simultaneous slots for pid ${child.pid} — ` +
        `the preflight gate regressed (the second message started a second ` +
        `invisible racing preflight instead of joining the followUp queue)`,
    );
  }
  console.log("ok S1: serialized — one slot at a time");

  // ── S3: BOTH fire-and-forget messages reached the session transcript.
  const idMsgs = send("get_messages");
  const rMsgs = await waitForResponse(idMsgs, 10000);
  if (!rMsgs.success) fail(`S3 FAIL: get_messages rejected: ${rMsgs.error}`);
  /** @type {Message[]} */
  const messages = rMsgs.data?.messages ?? [];
  const userTexts = messages
    .filter((m) => m.role === "user")
    .map((m) =>
      Array.isArray(m.content)
        ? m.content.map((p) => p.text ?? "").join(" ")
        : String(m.content ?? ""),
    );
  const joined = userTexts.join("\n");
  if (!joined.includes("REPORT-REPRO") || !joined.includes("[MODE: repro]")) {
    fail(
      `S3 FAIL: a fire-and-forget message was LOST from the transcript ` +
        `(pre-fix behavior — the loser's agent.prompt() threw and its message ` +
        `never ran): user messages = ${JSON.stringify(userTexts)}`,
    );
  }
  console.log(
    "ok S3: both fire-and-forget messages delivered into the session",
  );

  // ── Phase B: the regression assertion — ZERO slots left behind (S2).
  const graceDeadline = Date.now() + GRACE_MS;
  await until(
    "slots to be released",
    () => {
      const mine = mySlots(child.pid);
      if (mine.length === 0) return true;
      if (Date.now() > graceDeadline) {
        fail(
          `S2 FAIL (leak): ${mine.length} slot(s) still held for pid ${child.pid} after settle: ${JSON.stringify(mine)}`,
        );
      }
      return false;
    },
    { timeoutMs: GRACE_MS, intervalMs: POLL_MS },
  );
  console.log("ok S2: no leftover slots for pid after settle");
  console.log(
    "\nPASS: fire-and-forget tail serialized, both messages delivered, state file clean",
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
