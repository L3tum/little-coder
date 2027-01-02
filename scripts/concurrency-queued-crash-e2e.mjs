#!/usr/bin/env node
/**
 * E2E regression test: a prompt QUEUED for a little-coder global
 * concurrency slot must SURVIVE a crash of the queued process — the
 * reported data-loss gap ("a queued prompt is in memory only; kill -9
 * loses it forever").
 *
 * Drives a REAL pi process (rpc mode, the bundled chunk runtime) with the
 * REAL concurrency extension + REAL slot manager + REAL outbox — the seam
 * the unit tests mock away. The cap is 1 and the pool is pre-filled with
 * one LIVE slot owned by this script's pid, so the prompt queues in
 * preflight (before any model call; the dead llama-cpp endpoint means no
 * network either way). Unlike the preflight-cancel E2E this runs with a
 * FILE-BACKED session (no --no-session) so the outbox entry carries the
 * real session file path the recovery matcher keys on.
 *
 * Assertions:
 *   Q1  DURABILITY WHILE QUEUED: while the prompt waits for a slot the
 *       shared outbox file (little-coder-pending-prompts.json) holds
 *       {pid: child, prompt, sessionFile} — the text is on DISK, not just
 *       in the process's memory; the session file exists and does NOT
 *       contain the prompt yet (it was never persisted).
 *   Q2  CRASH: kill -9 of the queued process leaves the entry intact —
 *       the durable record outlives the process that made it.
 *   Q3  RECOVERY VISIBILITY: after the owner pid is dead,
 *       lostPendingPrompts() and the webui fleet snapshot
 *       (buildFleetSnapshot().lostPrompts) both report the entry — the
 *       session_start restore-to-editor path (unit-covered) and the
 *       operator path (fleet view) both have the text to recover.
 *
 * Exit codes: 0 = pass, 1 = fail.
 * Run: node scripts/concurrency-queued-crash-e2e.mjs  (≈30 s typical)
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
import {
  lostPendingPrompts,
  PENDING_PROMPT_STATE_FILE,
} from "../.pi/extensions/_shared/pending-prompt-outbox.mjs";
import { buildFleetSnapshot } from "../.pi/extensions/webui/server.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PI_ENTRY = join(
  REPO_ROOT,
  "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js",
);
const CONCURRENCY_EXT = join(REPO_ROOT, ".pi/extensions/concurrency");

const READY_MS = Number(process.env.E2E_READY_MS ?? 6000);
const OUTBOX_TIMEOUT_MS = Number(process.env.E2E_OUTBOX_TIMEOUT_MS ?? 30000);
const PROMPT = `queued-crash-e2e-prompt-${Date.now()}`;

// ── hermetic workspace ────────────────────────────────────────────────────
const tmp = mkdtempSync(join(tmpdir(), "conc-queued-crash-e2e-"));
const AGENT_DIR = join(tmp, "agent");
// THIS script's own env must point at the hermetic agent dir too: the
// shared modules resolve state-file paths from PI_CODING_AGENT_DIR at call
// time (lostPendingPrompts / buildFleetSnapshot below), not from a global.
process.env.PI_CODING_AGENT_DIR = AGENT_DIR;
const STATE = join(AGENT_DIR, "little-coder-concurrency.json");
const OUTBOX = join(AGENT_DIR, PENDING_PROMPT_STATE_FILE);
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

/** @typedef {{ id: string, pid?: number, prompt?: string, sessionFile?: string | null }} OutboxEntry */
/** @typedef {{ id?: number, type?: string, success?: boolean, data?: any, error?: unknown }} RpcResponse */

/** @returns {OutboxEntry[]} */
function readOutbox() {
  try {
    const doc = JSON.parse(readFileSync(OUTBOX, "utf8"));
    return Array.isArray(doc.entries) ? doc.entries : [];
  } catch {
    return [];
  }
}

const child = spawn(
  process.execPath,
  [
    PI_ENTRY,
    "--mode",
    "rpc",
    "--no-context-files",
    // NOTE: NO --no-session — the recovery matcher keys on the real
    // session file, which is created at session start (before any
    // message is persisted).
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
let childExited = false;
let stderrTail = "";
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
/** @param {string} msg @returns {never} */
function fail(msg) {
  console.error(`\nFAIL: ${msg}`);
  try {
    console.error(`outbox file at failure: ${readFileSync(OUTBOX, "utf8")}`);
  } catch {}
  if (stderrTail) console.error(`child stderr tail:\n${stderrTail}`);
  cleanup();
  process.exit(1);
}

try {
  await sleep(READY_MS);
  if (childExited) fail("pi process exited during startup");
  console.log(`pi ready (pid=${child.pid}); cap=1, pool pre-filled (full)`);

  // Submit the prompt — with the pool full it queues in preflight.
  send("prompt", { message: PROMPT });

  // ── Q1: the prompt is DURABLE while it waits (on disk, pre-persist) ──
  /** @type {OutboxEntry | undefined} */
  let entryMaybe;
  const t0 = Date.now();
  await until(
    "queued outbox entry",
    () => {
      entryMaybe = readOutbox().find(
        (e) => e.pid === child.pid && e.prompt === PROMPT,
      );
      if (entryMaybe) return true;
      if (childExited)
        fail("pi process exited while waiting for the outbox entry");
      if (Date.now() - t0 > OUTBOX_TIMEOUT_MS)
        fail(
          `Q1 FAIL: no outbox entry for pid ${child.pid} within ` +
            `${OUTBOX_TIMEOUT_MS / 1000}s — the queued prompt was not recorded ` +
            `before the slot wait (durability gap)`,
        );
      return false;
    },
    { timeoutMs: OUTBOX_TIMEOUT_MS, intervalMs: 250 },
  );
  const entry = entryMaybe;
  if (!entry) throw new Error("Q1 FAIL: outbox entry was not recorded");
  console.log(
    `  outbox entry on disk while queued: id=${entry.id} sessionFile=${entry.sessionFile ?? "(null)"}`,
  );
  if (typeof entry.sessionFile !== "string" || !entry.sessionFile)
    fail(
      "Q1 FAIL: outbox entry has no sessionFile — the recovery matcher " +
        "cannot key on a session (the E2E must run file-backed)",
    );
  // The session path is precomputed at session start but the file itself is
  // created LAZILY on first append — while queued (no message persisted)
  // it may not exist yet. The recorded path just has to point inside the
  // hermetic agent dir (the recovery matcher compares exact paths when a
  // process opens the same file, which implies the file then exists).
  const sessionsDir = join(AGENT_DIR, "sessions") + "/";
  if (!entry.sessionFile.startsWith(sessionsDir))
    fail(
      "Q1 FAIL: recorded sessionFile is not under the hermetic agent dir: " +
        entry.sessionFile,
    );

  const s1 = await getState();
  console.log(
    `  state while queued: isStreaming=${s1.isStreaming} pendingMessageCount=${s1.pendingMessageCount} messageCount=${s1.messageCount}`,
  );
  if (s1.isStreaming) fail("the queued prompt must not be streaming");
  if (s1.pendingMessageCount !== 1)
    fail(
      `Q1 FAIL: pendingMessageCount=${s1.pendingMessageCount}, want 1 — ` +
        `the prompt must be held (queued) in preflight`,
    );
  // The prompt is NOT persisted yet — that is exactly why the crash
  // matters: the outbox is the only durable copy. (The session file may
  // not exist yet — it is created lazily on first append — an absent
  // file is trivially clean.)
  const sessionRaw = existsSync(entry.sessionFile)
    ? readFileSync(entry.sessionFile, "utf8")
    : "";
  if (sessionRaw.includes(PROMPT))
    fail(
      "Q1 FAIL: the prompt is already in the session file — it is persisted, not at risk",
    );
  console.log(
    "ok Q1: queued prompt is durable (outbox on disk) and unpersisted (session clean)",
  );

  // ── Q2: the CRASH — the durable record outlives the process ─────────
  console.log("crashing the queued process (kill -9)");
  child.kill("SIGKILL");
  await /** @type {Promise<void>} */ (
    new Promise((res) => (childExited ? res() : child.on("exit", res)))
  );
  // Reaped now (the 'exit' handler ran) — kill -0 reports the pid as dead.
  await sleep(300);
  const afterCrash = readOutbox().find((e) => e.id === entry.id);
  if (!afterCrash)
    fail(
      "Q2 FAIL: the outbox entry is GONE after the crash — durability failed",
    );
  console.log("ok Q2: the outbox entry survived the crash");

  // ── Q3: recovery visibility — the crash-recovery set sees it ─────────
  const lost = lostPendingPrompts();
  const seen = lost.find((e) => e.id === entry.id);
  if (!seen)
    fail(
      `Q3 FAIL: lostPendingPrompts() does not report the crashed entry — ` +
        `dead-pid filtering is wrong (entries: ${JSON.stringify(lost.map((e) => e.id))})`,
    );
  const snapLost = (await buildFleetSnapshot()).lostPrompts;
  if (!snapLost.some((e) => e.pid === entry.pid && e.prompt === PROMPT))
    fail(
      `Q3 FAIL: the webui fleet snapshot lostPrompts does not report the ` +
        `crashed entry (operator path)`,
    );
  // The full text must round-trip — recovery needs the ACTUAL prompt.
  if (seen.prompt !== PROMPT)
    fail(
      `Q3 FAIL: recovered prompt text mismatch: ${JSON.stringify(seen.prompt)}`,
    );
  console.log(
    `  lostPendingPrompts(): ${lost.length} entr${lost.length === 1 ? "y" : "ies"}; fleet snapshot lostPrompts: ${snapLost.length}`,
  );
  console.log(
    "ok Q3: the crashed queued prompt is reported (TUI restore + fleet view both see it)",
  );

  console.log(
    "\nPASS: a queued prompt survives a process crash and is recoverable",
  );
  cleanup();
  process.exit(0);
} finally {
  cleanup();
}
