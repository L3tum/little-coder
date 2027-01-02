#!/usr/bin/env node
/**
 * E2E regression test: a prompt held in PREFLIGHT (queued for a little-coder
 * global concurrency slot) must be VISIBLE and CANCELABLE — the reported bad
 * UX ("queued items don't show up anywhere and cannot be cancelled").
 *
 * Drives a REAL pi process (rpc mode, the bundled chunk runtime) with the
 * REAL concurrency extension + REAL slot manager + REAL state file — the
 * seam the unit tests mock away. The cap is 1 and the pool is pre-filled
 * with one LIVE slot owned by this script's pid, so every prompt queues in
 * preflight (before any model call; the dead llama-cpp endpoint means no
 * network either way).
 *
 * Assertions:
 *   A1  a queued prompt is VISIBLE: get_state reports isStreaming=false and
 *       pendingMessageCount=1 while the preflight waits for a slot
 *       (pre-fix: pendingMessageCount=0 — the prompt was invisible).
 *   A2  abort CANCELS it: after RPC `abort`, pendingMessageCount=0 and
 *       messageCount=0 — the prompt is not persisted (pre-fix: abort had
 *       no effect on the waiting preflight; the prompt eventually ran).
 *   A3  a second prompt submitted while the first is queued lands in the
 *       steering queue (visible, pendingMessageCount=2) and its RPC
 *       response arrives immediately (pre-fix: it started a second
 *       invisible racing preflight — the loser's agent.prompt() would
 *       later throw and its message be lost/duplicated).
 *   A4  after the held prompt acquires the freed slot and its run settles,
 *       the state file holds ZERO slots for the child pid (no phantom
 *       marker from the cancelled preflight desynced the LIFO stack).
 *
 * Exit codes: 0 = pass, 1 = fail.
 * Run: node scripts/concurrency-preflight-cancel-e2e.mjs  (≈40 s typical)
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
const CONCURRENCY_EXT = join(REPO_ROOT, ".pi/extensions/concurrency");

const READY_MS = Number(process.env.E2E_READY_MS ?? 6000);
const SETTLE_TIMEOUT_MS = Number(process.env.E2E_SETTLE_TIMEOUT_MS ?? 60000);
const POLL_MS = 200;

// ── hermetic workspace ────────────────────────────────────────────────────
const tmp = mkdtempSync(join(tmpdir(), "conc-preflight-e2e-"));
const AGENT_DIR = join(tmp, "agent");
const STATE = join(AGENT_DIR, "little-coder-concurrency.json");
mkdirSync(AGENT_DIR, { recursive: true });

writeFileSync(
  join(AGENT_DIR, "settings.json"),
  JSON.stringify(
    { quietStartup: true, little_coder: { max_concurrency: 1 } },
    null,
    2,
  ),
);
// Full pool of size 1: one LIVE slot owned by THIS script's pid (kept alive
// for the whole test — the dead-pid reaper would otherwise free it).
writeFileSync(
  STATE,
  JSON.stringify({
    slots: [
      {
        slotId: "fake-occupied-slot",
        pid: process.pid,
        startedAt: new Date().toISOString(),
      },
    ],
    degraded: [],
  }),
);

/** @typedef {{ pid?: number, slotId?: string }} Slot */
/** @typedef {{ id?: number, type?: string, success?: boolean, data?: any, error?: unknown }} RpcResponse */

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
function freeFakeSlot() {
  const slots = readSlots().filter((s) => s.slotId !== "fake-occupied-slot");
  writeFileSync(STATE, JSON.stringify({ slots, degraded: [] }));
}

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
      PI_CODING_AGENT_DIR: AGENT_DIR,
      PI_SUBAGENT_DEPTH: undefined,
      LITTLE_CODER_SUBAGENT: undefined,
      LITTLE_CODER_SLOT_ID: undefined,
      // Dead port: model calls fail instantly (no network).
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

child.stdout.on("data", (d) => {
  buf += d.toString();
  let idx;
  while ((idx = buf.indexOf("\n")) !== -1) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    let o;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    if (o.type === "agent_settled") agentSettleds++;
    if (o.id !== undefined) {
      responses.set(o.id, o);
      const w = responseWaiters.get(o.id);
      if (w) {
        responseWaiters.delete(o.id);
        w(o);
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

let nextId = 0;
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
async function getState() {
  const id = send("get_state");
  const r = await waitForResponse(id, 10000);
  if (!r.success) throw new Error(`get_state failed: ${r.error}`);
  return r.data;
}

function cleanup() {
  try {
    child.kill("SIGKILL");
  } catch {}
  rmSync(tmp, { recursive: true, force: true });
}

/** Flush the spawned pi process's V8 coverage before the parent reports. */
async function cleanupGraceful() {
  if (child.exitCode === null && child.signalCode === null) {
    const exited = new Promise((resolve) => child.once("exit", resolve));
    try {
      child.stdin.end();
    } catch {}
    await Promise.race([exited, sleep(2000)]);
  }
  cleanup();
}
/** @param {string} msg @returns {never} */
function fail(msg) {
  console.error(`\nFAIL: ${msg}`);
  try {
    console.error(`state file at failure: ${readFileSync(STATE, "utf8")}`);
  } catch {}
  if (stderrTail) console.error(`child stderr tail:\n${stderrTail}`);
  cleanup();
  process.exit(1);
}

try {
  await sleep(READY_MS);
  if (childExited) fail("pi process exited during startup");
  console.log(`pi ready (pid=${child.pid}); cap=1, pool pre-filled (full)`);

  const base = await getState();
  if (base.isStreaming || base.pendingMessageCount !== 0)
    fail(`unexpected baseline state: ${JSON.stringify(base)}`);

  // ── A1: the queued prompt is VISIBLE ────────────────────────────────────
  console.log("prompting (held in preflight — pool is full)");
  // (No RPC response arrives for A: a preflight cancel resolves prompt() with
  // preflightResult(false) and no error — the webui sends prompts
  // fire-and-forget, so that existing protocol shape needs no change here.)
  send("prompt", { message: "hello-cancellable" });
  await sleep(1500); // first queue tick + notify
  const s1 = await getState();
  console.log(
    `  state while queued: isStreaming=${s1.isStreaming} pendingMessageCount=${s1.pendingMessageCount}`,
  );
  if (s1.isStreaming) fail("the queued prompt must not be streaming");
  if (s1.pendingMessageCount !== 1)
    fail(
      `A1 FAIL: pendingMessageCount=${s1.pendingMessageCount}, want 1 — ` +
        `a prompt held in preflight must count as a pending message`,
    );
  console.log("ok A1: queued prompt is visible (pendingMessageCount=1)");

  // ── A2: abort CANCELS it (not persisted) ───────────────────────────────
  const idAbort = send("abort");
  await waitForResponse(idAbort, 10000);
  await sleep(500); // let the preflight unwind
  const s2 = await getState();
  console.log(
    `  state after abort: isStreaming=${s2.isStreaming} pendingMessageCount=${s2.pendingMessageCount} messageCount=${s2.messageCount}`,
  );
  if (s2.pendingMessageCount !== 0 || s2.messageCount !== 0)
    fail(
      `A2 FAIL: after abort, pending=${s2.pendingMessageCount} messages=${s2.messageCount} — ` +
        `the cancelled preflight prompt must not remain pending or be persisted`,
    );
  console.log("ok A2: abort cancelled the queued prompt; nothing persisted");

  // ── A3: a second prompt while the first is queued ──────────────────────
  // Re-queue prompt B, then prompt C: C must land in the VISIBLE steering
  // queue (its RPC response arrives immediately) instead of starting a
  // second racing preflight.
  const idB = send("prompt", { message: "hello-second" });
  await sleep(1500);
  const idC = send("prompt", { message: "hello-third" });
  const rc = await waitForResponse(idC, 10000); // C: queued → immediate ack
  if (!rc.success) fail(`A3 FAIL: prompt C rejected: ${rc.error}`);
  await sleep(500);
  const s3 = await getState();
  console.log(
    `  state with B held + C queued: isStreaming=${s3.isStreaming} pendingMessageCount=${s3.pendingMessageCount}`,
  );
  if (s3.pendingMessageCount !== 2)
    fail(
      `A3 FAIL: pendingMessageCount=${s3.pendingMessageCount}, want 2 ` +
        `(B held in preflight + C queued) — C must queue visibly, not race`,
    );
  console.log("ok A3: second prompt queued visibly behind the held one");

  // ── A4: free the slot; the held run proceeds and settles cleanly ──────
  console.log("freeing the fake slot; the held prompt's run should start");
  freeFakeSlot();
  const t0 = Date.now();
  // B's preflight succeeds once the slot is free (its RPC response arrives).
  await waitForResponse(idB, 30000).catch(() => {});
  await until(
    "agent run to settle",
    () => {
      if (agentSettleds >= 1) return true;
      if (childExited) fail("pi process exited before the run settled");
      if (Date.now() - t0 > SETTLE_TIMEOUT_MS)
        fail(`no agent_settled within ${SETTLE_TIMEOUT_MS / 1000}s`);
      return false;
    },
    { timeoutMs: SETTLE_TIMEOUT_MS, intervalMs: POLL_MS },
  );
  console.log(`run settled at t+${((Date.now() - t0) / 1000).toFixed(1)}s`);
  const graceDeadline = Date.now() + 3000;
  await until(
    "slots to be released",
    () => {
      if (mySlots(child.pid).length === 0) return true;
      if (Date.now() > graceDeadline) {
        fail(
          `A4 FAIL: ${mySlots(child.pid).length} slot(s) still held for pid ${child.pid} after settle: ` +
            JSON.stringify(mySlots(child.pid)) +
            " — a phantom marker from the cancelled preflight desynced the LIFO stack",
        );
      }
      return false;
    },
    { timeoutMs: 3000, intervalMs: POLL_MS },
  );
  console.log("ok A4: no leftover slots after the run settled");

  console.log("\nPASS: preflight-queued prompt is visible and cancellable");
  await cleanupGraceful();
  process.exit(0);
} finally {
  if (existsSync(STATE)) {
    try {
      console.error(`state file at exit: ${readFileSync(STATE, "utf8")}`);
    } catch {}
  }
  await cleanupGraceful();
}
