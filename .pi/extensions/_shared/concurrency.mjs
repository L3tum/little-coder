// Shared GLOBAL max-concurrency slot manager for little-coder.
//
// little-coder can run many `pi` processes at once (each top-level session
// request and every delegated subagent is a full process, a few hundred MB
// of RAM). This module is the single implementation of the machine-wide cap:
// live "slots" live in one shared JSON state file, and every process draws
// from the same pool so the total number of concurrently running agent
// instances is bounded by `little_coder.max_concurrency` (default 8).
//
// Design (see plans/deep-plan-* max-concurrency):
//   - A slot is ONE live unit of agent work: a top-level session request
//     (acquired in the `before_agent_start` hook, released on `agent_settled`)
//     or a delegated subagent that could not borrow one (acquired in
//     runAgent before spawn, owner pid = the PARENT pi process, not the
//     child).
//   - Slot BORROWING: a session that launches a subagent and waits on it
//     lends its OWN slot to the subagent instead of drawing a second one —
//     the blocked parent does no work while the child does, so the pair
//     costs 1 slot, not 2. runAgent/issue-agent call borrowSlot() before
//     falling back to acquireSlot(): the FIRST subagent to reach the lock
//     wins the loan (subsequent siblings each acquire their own slot), the
//     slot entry gains `borrowedBy` (the lending process's pid), and the
//     slot stays in the pool for the whole run. The slot id is passed to
//     the child via LITTLE_CODER_SLOT_ID so the FIRST subagent of each
//     waiting level borrows the parent's slot (one slot per waiting pair).
//     A nested child also receives the current loan holder's pid; it can
//     atomically HAND OFF that loan to itself instead of queuing for a
//     second slot while its parent waits. If the handoff cannot be verified,
//     it falls back to acquiring its own slot. The child holds no slot of
//     its own, so its own before_agent_start still skips (no double count).
//     On completion the current borrower clears `borrowedBy` (unborrowSlot,
//     guarded on borrower pid); if the owning process dies or its pid is
//     recycled the reaper drops the whole entry and orphaned children run
//     uncounted (under-count — the safe direction, same as parent-crash).
//   - DEGRADED RUNS ARE MARKED: when an acquire degrades to run-anyway
//     (queue-wait timeout or state/lock failure) it records
//     {pid, at, reason} in the state file's `degraded` array so the webui
//     fleet view can flag the member as "uncounted" instead of misleadingly
//     showing it as idle. Records are reaped by pid liveness; slot leases
//     additionally use the recycled-pid start-time probe.
//   - State lives in `<agentDir>/little-coder-concurrency.json` as a JSON
//     OBJECT wrapper `{ "slots": [ { slotId, pid, startedAt, borrowedBy? } ],
//     "degraded": [ { pid, at, reason } ] }` — an
//     object, not a bare array, because the locked writer below
//     (updateSettingsFile) refuses any non-object root. It is deliberately
//     kept OUT of settings.json: permission-gate caches its trust recheck on
//     settings.json mtime, and high-frequency slot writes would bump it.
//   - Every read-reap-check-register cycle runs under the shared
//     proper-lockfile writer (updateSettingsFile from settings-write.mjs —
//     the same lock protocol the settings writers use; the sidecar is
//     <state file>.lock, independent of settings.json.lock), so two
//     processes cannot both claim the last free slot.
//   - Self-healing: on every locked slot mutation, dead entries are reaped
//     (process.kill(pid, 0) — ESRCH means dead → drop, EPERM means
//     alive-but-not-ours → keep). A stored startedAt is also checked with
//     pidStartedAfter/pidStartedAfterAsync: if the current holder of a live
//     pid started after the lease, the lease belongs to the dead original
//     and is reaped. Missing/invalid timestamps and probe failures keep the
//     lease (fail-safe).
//   - Fail-safe: a concurrency failure (malformed state, lock exhaustion)
//     degrades to "run anyway" — it must NEVER block a session or subagent.
//
// Plain dependency-light ESM (node:fs + proper-lockfile transitively via
// settings-write.mjs): importable both from the plain-.mjs launcher and from
// jiti-loaded TS extensions (types in the sibling concurrency.d.mts).
//
// LOCATION: _shared/ must stay under .pi/extensions/ so jiti-loaded TS
// extensions can import it (same constraint as settings-write.mjs).

import { readFileSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { freemem } from "node:os";
import {
  DEFAULT_MAX_CONCURRENCY,
  getAgentDir,
  getMaxConcurrency,
  getQueueMaxWaitMs,
  getUserWaitTools,
} from "./little-coder-settings.mjs";
import { updateSettingsFile } from "./settings-write.mjs";
import { fileFreshnessKey } from "./freshness.mjs";

// The settings values + defaults the slot manager reads now live in the
// canonical shared settings module (little-coder-settings.mjs — the single
// implementation, see its "typed getters" section). Re-exported under these
// names so existing importers (concurrency/index.ts, subagent/index.ts, the
// tests) keep working unchanged.
export {
  DEFAULT_MAX_CONCURRENCY,
  DEFAULT_QUEUE_MAX_WAIT_MS as DEFAULT_MAX_WAIT_MS,
  MAX_QUEUE_WAIT_MS,
  DEFAULT_USER_WAIT_TOOLS,
} from "./little-coder-settings.mjs";
/** State file name (sibling of settings.json in the agent dir). */
export const CONCURRENCY_STATE_FILE = "little-coder-concurrency.json";

/**
 * How often a queued waiter re-runs its locked RMW even when the state
 * file looks byte-identical (dead owners do not touch the file — see the
 * LIVENESS PULSE note in acquireSlot).
 */
export const OWNER_DEATH_RECHECK_MS = 10_000;
/** Poll interval (ms) between slot-wait retries while the pool is full. */
const DEFAULT_SLOT_WAIT_MS = 500;
/**
 * Env var carrying the LENDABLE slot id to a subagent child: set to the
 * slot the parent holds (its session slot or its own acquired slot) so the
 * child's own runAgent can borrow or hand off the parent's loan for the next
 * delegation level (one slot per waiting pair). Undefined when the parent
 * holds nothing (degraded run — the child falls back to acquireSlot).
 */
export const SUBAGENT_SLOT_ENV = "LITTLE_CODER_SLOT_ID";
/**
 * Env var carrying the pid of the process that currently lends
 * `SUBAGENT_SLOT_ENV` to its child. The child uses it to HAND OFF an
 * existing loan instead of falling into the global queue when the pool is
 * saturated: the parent is blocked waiting for the child, so the child can
 * take over the loan atomically.
 */
export const SUBAGENT_SLOT_PARENT_ENV = "LITTLE_CODER_SLOT_PARENT_PID";
/**
 * Default re-notify throttle (ms) for onWait while the pool stays full at the
 * same count — avoids spamming the notice on every 500 ms poll.
 */
const NOTIFY_THROTTLE_MS = 5000;
/**
 * RAM budget per concurrently running agent slot (v1 constant; an optional
 * user setting is a named follow-up). A slot is a FULL pi process
 * (~300–500 MB RSS); 512 MB leaves headroom for working-set growth.
 */
export const BYTES_PER_SLOT = 512 * 1024 * 1024;
/**
 * Floor for the RAM-limited effective cap. The /max-concurrency command
 * enforces the same floor (1 self-deadlocks a delegating session), so the
 * RAM computation must never drive the effective cap below it.
 */
export const MIN_EFFECTIVE_CONCURRENCY = 2;

/**
 * Path of the shared slot state file:
 * `$PI_CODING_AGENT_DIR/little-coder-concurrency.json` or
 * `~/.pi/agent/little-coder-concurrency.json`.
 * @returns {string}
 */
export function concurrencyStatePath() {
  return join(getAgentDir(), CONCURRENCY_STATE_FILE);
}

/**
 * Read `little_coder.max_concurrency` from the GLOBAL settings file.
 *
 * Thin wrapper over the canonical shared getter
 * (little-coder-settings.mjs `getMaxConcurrency()` — the SINGLE reader; the
 * former local readGlobalSettingsDoc + cache here was merged into it in the
 * settings-read consolidation, so there is nothing left to "keep in sync").
 * This reader is the one the wait loop uses, so a live /max-concurrency bump
 * unblocks queued waiters on their next poll.
 *
 * Clamped: invalid / non-object / non-positive → the default 8 (never 0,
 * never "unlimited"); a fractional value ≥ 1 is floored to an integer.
 * Never throws.
 * @returns {number}
 */
export function readMaxConcurrency() {
  return getMaxConcurrency();
}

/**
 * Read `little_coder.concurrency_queue_max_wait_ms` from the GLOBAL settings
 * file. Thin wrapper over the canonical shared getter
 * (little-coder-settings.mjs `getQueueMaxWaitMs()` — the SINGLE reader):
 * a finite value ≥ 1 is floored to an integer millisecond count and clamped
 * to MAX_QUEUE_WAIT_MS (1 hour, never larger); missing / invalid /
 * non-positive → DEFAULT_MAX_WAIT_MS. Never throws.
 *
 * Read on every acquireSlot call (like readMaxConcurrency in the wait loop)
 * so a live settings edit takes effect for the NEXT wait, not just the next
 * process start (the edit changes the file's freshness key → cache miss).
 * There is deliberately no "wait forever" value — the bound is the
 * nested-delegation deadlock breaker.
 * @returns {number}
 */
export function readQueueMaxWaitMs() {
  return getQueueMaxWaitMs();
}

/**
 * Read `little_coder.concurrency_user_wait_tools` from the GLOBAL settings
 * file. Thin wrapper over the canonical shared getter
 * (little-coder-settings.mjs `getUserWaitTools()` — the SINGLE reader): an
 * array of trimmed, non-empty tool-name strings. Any array value is honored
 * as the user's explicit choice — entries that are non-strings or blank are
 * dropped, so an all-invalid array becomes `[]` (feature disabled); only
 * missing / null / NON-array values / read failure fall back to
 * DEFAULT_USER_WAIT_TOOLS. Re-read on every call (like readMaxConcurrency in
 * the wait loop) so a live settings edit applies to the NEXT user-wait tool
 * call, not just the next process start (the edit changes the file's
 * freshness key → cache miss). Never throws.
 * @returns {string[]}
 */
export function readUserWaitTools() {
  return getUserWaitTools();
}

/**
 * Lock-free pre-check: does `slotId`'s slot entry currently carry a
 * `borrowedBy` (a subagent holds the slot on loan)? The concurrency
 * extension uses this BEFORE releasing the session's slot while the run
 * waits on user feedback: releasing a LOANED slot would drop the child's
 * accounting (the child would run uncounted), so a borrowed slot keeps
 * being held (the release is simply skipped — conservative, it only forgoes
 * the optimization in the rare parallel subagent + user-wait-tool case).
 *
 * Reads the state file WITHOUT the shared lock (the rename-based atomic
 * write guarantees a consistent snapshot read — same rule as isSlotLendable).
 * Fail-safe directions: a READ FAILURE (missing file, malformed state) returns
 * `true` — treat the slot as borrowed and keep holding it (never orphan a
 * loan on a state hiccup); an UNKNOWN slot id (no entry) returns `false`
 * (nothing was ever loaned from a nonexistent entry; releaseSlot would be a
 * no-op anyway). Never throws.
 * @param {string} slotId
 * @returns {boolean}
 */
export function isSlotBorrowed(slotId) {
  if (typeof slotId !== "string" || !slotId) return false;
  try {
    const doc = JSON.parse(readFileSync(concurrencyStatePath(), "utf-8"));
    const slots = doc && Array.isArray(doc.slots) ? doc.slots : [];
    const slot = slots.find((s) => s && s.slotId === slotId);
    if (!slot) return false;
    return slot.borrowedBy !== undefined && slot.borrowedBy !== null;
  } catch {
    // unreadable state → keep holding (never orphan a loan)
    return true;
  }
}

/**
 * RAM-aware effective concurrency cap for the slot pool:
 * `max(2, min(configuredMax, floor(os.freemem() / BYTES_PER_SLOT)))`.
 * Free memory can only LOWER the configured cap, never raise it, and the
 * MIN_EFFECTIVE_CONCURRENCY floor (same as the /max-concurrency
 * self-deadlock floor) guards low-memory machines from starving to 0/1.
 *
 * A configured max below the floor is returned as-is: it is an explicit
 * (mis)configuration written directly to settings.json, and silently
 * raising it would change admission behavior for values this module has
 * always honored.
 *
 * os.freemem() is read once per call (one cheap syscall); any failure in
 * the memory path falls back to the configured max (fail-safe — a
 * concurrency failure must never block a session/subagent). Never throws.
 * @param {number} [configuredMax] defaults to readMaxConcurrency()
 * @returns {number}
 */
export function effectiveMaxConcurrency(configuredMax) {
  const configured =
    typeof configuredMax === "number" &&
    Number.isInteger(configuredMax) &&
    configuredMax >= 1
      ? configuredMax
      : readMaxConcurrency();
  if (configured < MIN_EFFECTIVE_CONCURRENCY) return configured;
  try {
    const freeSlots = Math.floor(freemem() / BYTES_PER_SLOT);
    return Math.max(MIN_EFFECTIVE_CONCURRENCY, Math.min(configured, freeSlots));
  } catch {
    return configured;
  }
}

/**
 * Whether a pid refers to a live process: process.kill(pid, 0) throwing
 * ESRCH means dead, EPERM means alive-but-not-ours (keep). Non-numeric or
 * non-positive pids are treated as dead.
 * @param {unknown} pid
 * @returns {boolean}
 */
export function pidAlive(pid) {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err !== null && typeof err === "object" && err.code === "EPERM";
  }
}

/**
 * ps(1) etime format: "[[dd-]hh:]mm:ss" — days part optional, hours
 * unbounded, minutes/seconds digits. Returns whole seconds, or null when
 * unparseable. Exported (and table-tested in concurrency.test.ts) because
 * it gates pending-prompt RECOVERY via pidStartedAfter — a wider blast
 * radius than its old SIGKILL-only role in inspect.
 * @param {string} s
 * @returns {number | null}
 */
export function parseEtimeSeconds(s) {
  const str = String(s ?? "").trim();
  const dayMatch = /^(\d+)-/.exec(str);
  const rest = dayMatch ? str.slice(dayMatch[0].length) : str;
  const parts = rest.split(":");
  if (parts.length !== 2 && parts.length !== 3) return null;
  if (!parts.every((p) => /^\d+$/.test(p))) return null;
  const nums = parts.map(Number);
  if (nums.length === 2) {
    // "mm:ss" — both 0..59. A days prefix on a 2-part shape is not
    // producible by ps(1) (days always imply "dd-hh:mm:ss"), so reject
    // it instead of silently dropping the days (harden, don't guess).
    if (dayMatch) return null;
    const [m, sec] = nums;
    if (m >= 60 || sec >= 60) return null;
    return m * 60 + sec;
  }
  const [h, m, sec] = nums; // "hh:mm:ss" — hours unbounded
  if (m >= 60 || sec >= 60) return null;
  const days = dayMatch ? Number(dayMatch[1]) : 0;
  return ((days * 24 + h) * 60 + m) * 60 + sec;
}

// The probe's blind spot: ps etime has 1 s resolution (+ a short spawn
// latency), so a probe within 5 s of submission could flag a LEGITIMATE
// owner that started in the same second as the submission — the window is
// deliberately wider than the etime granularity so the margin is always
// covered. Within it a pid recycle is undecidable, and the verdict is
// time-INVARIANT: `holder age − entry age` stays inside the tolerance
// forever, so an entry whose pid was reused within this window of
// submission is never judged owner-gone (it looks in-flight forever).
// That ghost case is still bounded: the outbox's 7-day TTL
// (PENDING_PROMPT_TTL_MS) reaps entries past the TTL regardless of the
// owner verdict, so the entry ages out of the state file at 7 days.
const PID_START_TOLERANCE_MS = 5_000;

// Short-TTL memo shared by BOTH probe variants (pidStartedAfter sync /
// pidStartedAfterAsync async) and the batch pass: the pre-lock pending-prompt
// reaper, the webui 1 Hz fleet-snapshot rebuild and the SSE initial frame
// all ask about the SAME (pid, recorded-at) pair within the same second,
// and each answer costs a `ps`/powershell spawn (a few ms). Memo the
// verdict per pair for PID_START_MEMO_TTL_MS so each pair is probed at
// most once per second — and a verdict the pre-lock reaper just paid for is
// free on the next 1 Hz fleet tick (both variants read this SAME memo).
const PID_START_MEMO_TTL_MS = 1_000;
/**
 * Bound on the pidStartedAfter probe memo: a hostile state file with many
 * unique (pid, recorded-at) pairs must not grow it without limit. Eviction
 * is oldest-first (LRU, see pidStartedAfter), not all-or-nothing — a pair
 * of distinct keys costs at most one evicted entry per insert. Exported so
 * tests can fill the memo to the cap without knowing the internal size.
 */
export const PID_START_MEMO_MAX = 4_096;
/** Maximum PIDs in one multi-PID ps/powershell probe. */
export const PID_START_BATCH_MAX = 64;
/** Maximum simultaneous multi-PID probe children during one batch pass. */
export const PID_START_BATCH_CONCURRENCY = 4;
const pidStartMemo = new Map();
/** Raw per-PID probe results for the batch API. The pair memo above remains
 *  the compatibility/shared verdict cache used by the single-PID APIs. */
const pidStartRawMemo = new Map();
/** In-flight ASYNC probes (key → Promise): dedupes CONCURRENT callers
 *  (the 1 Hz poll and an ops request in the same tick) onto ONE spawn. */
const pidStartInflight = new Map();
/** In-flight raw probes keyed by PID, shared by all sinceMs values in a
 *  batch. This is what prevents N entries for one owner becoming N spawns. */
const pidStartRawInflight = new Map();

/**
 * One (pid, submittedAt) → verdict cache write shared by both probe
 * variants: evict oldest-first at the cap (Map insertion order is the LRU
 * order), then re-insert fresh at the MRU end (delete + set moves a stale
 * re-probed key instead of leaving it at its original position).
 * @param {string} key
 * @param {boolean} result
 * @param {number} at
 */
function memoizePidStartVerdict(key, result, at) {
  if (pidStartMemo.size >= PID_START_MEMO_MAX) {
    // Map iteration order is insertion order → the first key is the
    // least recently used entry.
    pidStartMemo.delete(pidStartMemo.keys().next().value);
  }
  pidStartMemo.delete(key);
  pidStartMemo.set(key, { at, result });
}

/** Memoize one raw per-PID probe for the batch API (bounded LRU). */
function memoizePidStartRaw(pid, raw, at) {
  if (pidStartRawMemo.size >= PID_START_MEMO_MAX) {
    pidStartRawMemo.delete(pidStartRawMemo.keys().next().value);
  }
  pidStartRawMemo.delete(pid);
  pidStartRawMemo.set(pid, { at, raw });
}

/**
 * The probe command for `pid` — the SINGLE source of truth for the
 * platform command + its timeout, so the sync and async variants can
 * never drift. Returns null on platforms this probe does not know how to
 * ask (the caller degrades to plain liveness).
 * @param {number} pid
 * @returns {{ cmd: string, args: string[], timeoutMs: number } | null}
 */
function pidStartProbeCommand(pid) {
  if (process.platform === "win32") {
    // powershell.exe, not pwsh: every Windows install has it (pwsh is
    // optional); -NoProfile -NonInteractive keep it fast and headless.
    // (Get-Process -Id).StartTime is wall time — formatted as ISO ("o")
    // so the verdict compares it via Date.parse.
    return {
      cmd: "powershell.exe",
      args: [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `try { (Get-Process -Id ${pid}).StartTime.ToUniversalTime().ToString("o") } catch { exit 1 }`,
      ],
      timeoutMs: 5_000,
    };
  }
  if (process.platform === "linux" || process.platform === "darwin") {
    // etime (elapsed time) — GNU ps, BSD ps (macOS) and busybox ps all
    // support `ps -o etime=`. Format: [[DD-]HH:]MM:SS (parseEtimeSeconds).
    return {
      cmd: "ps",
      args: ["-o", "etime=", "-p", String(pid)],
      timeoutMs: 2_000,
    };
  }
  return null;
}

/**
 * The platform verdict from one probe's raw stdout: true when the process
 * at `pid` demonstrably started after `sinceMs` (a recycled pid), false
 * for everything else (genuinely old, or the output was empty/unparseable
 * — the never-fail direction).
 * @param {string} raw
 * @param {number} sinceMs
 * @returns {boolean}
 */
function pidStartProbeVerdict(raw, sinceMs) {
  if (!raw) return false;
  if (process.platform === "win32") {
    const ms = Date.parse(raw);
    if (Number.isNaN(ms)) return false;
    return ms > sinceMs + PID_START_TOLERANCE_MS;
  }
  const etimeSec = parseEtimeSeconds(raw);
  if (etimeSec === null) return false;
  // The original owner started at or before sinceMs (it had to exist to
  // have submitted the prompt), so a process whose AGE exceeds
  // (now - sinceMs) + tolerance started after the submission.
  return Date.now() - sinceMs > etimeSec * 1000 + PID_START_TOLERANCE_MS;
}

/**
 * Non-blocking probe child: spawns pidStartProbeCommand's command for
 * `pid` and resolves with the verdict from its stdout; resolves false on
 * ANY failure (spawn error, timeout kill, empty output, a platform with
 * no probe). Never rejects; the timeout is unref'd so a hung probe never
 * pins the event loop.
 * @param {number} pid
 * @param {number} sinceMs
 * @returns {Promise<boolean>}
 */
function runPidStartProbe(pid, sinceMs) {
  return new Promise((resolve) => {
    const probe = pidStartProbeCommand(pid);
    if (!probe) return resolve(false);
    let child;
    try {
      child = spawn(probe.cmd, probe.args, {
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {
      return resolve(false);
    }
    let settled = false;
    const settle = (v) => {
      if (!settled) {
        settled = true;
        resolve(v);
      }
    };
    // Probe budget: a hung probe (ps wedged on a broken /proc) must not
    // pin the loop — SIGKILL after timeoutMs and degrade to liveness.
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        /* already gone */
      }
      settle(false);
    }, probe.timeoutMs);
    if (typeof timer.unref === "function") timer.unref();
    let out = "";
    child.stdout.on("data", (chunk) => {
      out += chunk;
    });
    child.on("error", () => {
      clearTimeout(timer);
      settle(false);
    });
    child.on("close", () => {
      clearTimeout(timer);
      settle(pidStartProbeVerdict(out.trim(), sinceMs));
    });
  });
}

/**
 * Multi-PID form of the platform probe. A single PID keeps the original
 * command shape; a batch asks ps/powershell for every PID in one child.
 * The caller always treats missing or malformed rows as unknown (false),
 * which is the fail-safe recycled-pid direction.
 * @param {number[]} pids
 * @returns {{cmd: string, args: string[], timeoutMs: number} | null}
 */
function pidStartProbeBatchCommand(pids) {
  if (pids.length === 1) return pidStartProbeCommand(pids[0]);
  if (process.platform === "win32") {
    return {
      cmd: "powershell.exe",
      args: [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `try { Get-Process -Id ${pids.join(",")} | ForEach-Object { "$($_.Id)|$($_.StartTime.ToUniversalTime().ToString('o'))" } } catch { exit 1 }`,
      ],
      timeoutMs: 5_000,
    };
  }
  if (process.platform === "linux" || process.platform === "darwin") {
    return {
      cmd: "ps",
      args: ["-o", "pid=,etime=", "-p", pids.join(",")],
      timeoutMs: 2_000,
    };
  }
  return null;
}

function emptyPidStartRaw(pids) {
  const out = new Map();
  for (const pid of pids) out.set(pid, null);
  return out;
}

/** Parse one raw result per requested PID from a single/batch probe. */
function parsePidStartBatchRaw(pids, raw) {
  const out = emptyPidStartRaw(pids);
  const text = String(raw ?? "").trim();
  if (!text) return out;
  if (pids.length === 1) {
    out.set(pids[0], text);
    return out;
  }
  const requested = new Set(pids);
  for (const line of text.split(/\r?\n/)) {
    if (process.platform === "win32") {
      const separator = line.indexOf("|");
      if (separator < 0) continue;
      const pid = Number(line.slice(0, separator).trim());
      if (requested.has(pid)) out.set(pid, line.slice(separator + 1).trim());
      continue;
    }
    const match = /^\s*(\d+)\s+(.+?)\s*$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    if (requested.has(pid)) out.set(pid, match[2]);
  }
  return out;
}

/**
 * Spawn one bounded multi-PID probe and resolve a PID → raw-start map.
 * Never rejects; any spawn/timeout/parse failure yields null rows.
 * @param {number[]} pids
 * @returns {Promise<Map<number, string | null>>}
 */
function runPidStartProbeBatchRaw(pids) {
  const empty = emptyPidStartRaw(pids);
  return new Promise((resolve) => {
    const probe = pidStartProbeBatchCommand(pids);
    if (!probe) return resolve(empty);
    let child;
    try {
      child = spawn(probe.cmd, probe.args, {
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {
      return resolve(empty);
    }
    let settled = false;
    const settle = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        /* already gone */
      }
      settle(empty);
    }, probe.timeoutMs);
    if (typeof timer.unref === "function") timer.unref();
    let out = "";
    child.stdout.on("data", (chunk) => {
      out += chunk;
    });
    child.on("error", () => {
      clearTimeout(timer);
      settle(empty);
    });
    child.on("close", () => {
      clearTimeout(timer);
      settle(parsePidStartBatchRaw(pids, out));
    });
  });
}

/** Run at most PID_START_BATCH_CONCURRENCY children over bounded batches. */
async function runPidStartProbeBatchesAsync(pids) {
  const raw = emptyPidStartRaw(pids);
  let next = 0;
  const worker = async () => {
    while (next < pids.length) {
      const batch = pids.slice(next, next + PID_START_BATCH_MAX);
      next += batch.length;
      const probed = await runPidStartProbeBatchRaw(batch);
      for (const pid of batch) raw.set(pid, probed.get(pid) ?? null);
    }
  };
  const workers = Math.min(
    PID_START_BATCH_CONCURRENCY,
    Math.ceil(pids.length / PID_START_BATCH_MAX),
  );
  await Promise.all(Array.from({ length: workers }, () => worker()));
  return raw;
}

/** Synchronous batch twin used by the lock-free sync recovery APIs. */
function probePidStartsSync(pids) {
  const raw = emptyPidStartRaw(pids);
  for (let offset = 0; offset < pids.length; offset += PID_START_BATCH_MAX) {
    const batch = pids.slice(offset, offset + PID_START_BATCH_MAX);
    const probe = pidStartProbeBatchCommand(batch);
    if (!probe) continue;
    try {
      const result = spawnSync(probe.cmd, probe.args, {
        stdio: ["ignore", "pipe", "ignore"],
        timeout: probe.timeoutMs,
      });
      if (result?.error) continue;
      const probed = parsePidStartBatchRaw(
        batch,
        result?.stdout?.toString().trim(),
      );
      for (const pid of batch) raw.set(pid, probed.get(pid) ?? null);
    } catch {
      // Keep this batch's null rows: unknown is fail-safe.
    }
  }
  return raw;
}

/**
 * Test helper: drop the pidStartedAfter probe memo (forces re-probing on
 * the next call, e.g. after a mocked ps changes its answer) AND the
 * in-flight async probe registries.
 */
export function __resetPidStartMemo() {
  pidStartMemo.clear();
  pidStartRawMemo.clear();
  pidStartInflight.clear();
  pidStartRawInflight.clear();
}

/**
 * Non-BLOCKING recycled-pid probe: same (pid, submittedAt) → "definitely
 * a different process" contract as pidStartedAfter, but resolves via
 * child_process.spawn (non-blocking) instead of spawnSync. The hot fleet
 * path (1 Hz webui poll / SSE initial frame / ops requests) and the
 * pre-lock outbox/slot reapers use pidStartedAfterBatchAsync for bounded
 * multi-PID batches. A hung probe can add at most its timeout to one pass —
 * never to the event loop.
 *
 * Same guards, same memo (shared with the sync variant), plus in-flight
 * dedup: two callers for the same (pid, submittedAt) in one tick share
 * ONE probe. Never rejects; degrades to plain liveness exactly like the
 * sync variant (false = "cannot prove recycled" = treat as possibly still
 * owned). The input guards and the liveness/tolerance skips never memo
 * (they are syscall-cheap; their answer cannot change on the 1 s scale).
 * @param {unknown} pid
 * @param {unknown} sinceMs epoch ms (Date.parse of the entry's submittedAt)
 * @returns {Promise<boolean>}
 */
export function pidStartedAfterAsync(pid, sinceMs) {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) {
    return Promise.resolve(false);
  }
  if (typeof sinceMs !== "number" || !Number.isFinite(sinceMs)) {
    return Promise.resolve(false);
  }
  // Younger than the tolerance ⇒ never "demonstrably recycled" — skip the
  // probe (also keeps fresh records fast; no spawn per 1 s fleet poll).
  if (Date.now() - sinceMs <= PID_START_TOLERANCE_MS) {
    return Promise.resolve(false);
  }
  if (!pidAlive(pid)) return Promise.resolve(false);
  const key = pid + ":" + sinceMs;
  const now = Date.now();
  const hit = pidStartMemo.get(key);
  if (hit && now - hit.at <= PID_START_MEMO_TTL_MS) {
    // LRU recency update (same as the sync variant): the verdict's TTL is
    // measured from the probe that produced it (hit.at is not refreshed).
    pidStartMemo.delete(key);
    pidStartMemo.set(key, hit);
    return Promise.resolve(hit.result);
  }
  const inFlight = pidStartInflight.get(key);
  if (inFlight) return inFlight;
  const pending = runPidStartProbe(pid, sinceMs).then((result) => {
    // A reset/replacement may have installed a newer in-flight promise;
    // never delete that newer entry when this older probe settles.
    if (pidStartInflight.get(key) === pending) pidStartInflight.delete(key);
    memoizePidStartVerdict(key, result, now);
    return result;
  });
  pidStartInflight.set(key, pending);
  return pending;
}

/** Normalize one batch request (object or [pid, sinceMs] tuple). */
function normalizePidStartRequest(request) {
  if (Array.isArray(request)) {
    return { pid: request[0], sinceMs: request[1] };
  }
  if (request && typeof request === "object") {
    return { pid: request.pid, sinceMs: request.sinceMs };
  }
  return { pid: undefined, sinceMs: undefined };
}

function pidStartRequestKey(pid, sinceMs) {
  return pid + ":" + sinceMs;
}

/**
 * Resolve raw probes for a set of PIDs, sharing both the short raw memo and
 * in-flight probes across different recorded-at timestamps. New PIDs are
 * partitioned into bounded batches; no more than the configured number of
 * child processes are active at once.
 * @param {number[]} pids
 * @returns {Map<number, Promise<string | null>>}
 */
function pidStartRawPromises(pids) {
  const promises = new Map();
  const missing = [];
  const missingSet = new Set();
  const now = Date.now();
  for (const pid of pids) {
    if (promises.has(pid) || missingSet.has(pid)) continue;
    const hit = pidStartRawMemo.get(pid);
    if (hit && now - hit.at <= PID_START_MEMO_TTL_MS) {
      pidStartRawMemo.delete(pid);
      pidStartRawMemo.set(pid, hit);
      promises.set(pid, Promise.resolve(hit.raw));
      continue;
    }
    const inFlight = pidStartRawInflight.get(pid);
    if (inFlight) {
      promises.set(pid, inFlight);
      continue;
    }
    missing.push(pid);
    missingSet.add(pid);
  }
  if (missing.length > 0) {
    const batches = runPidStartProbeBatchesAsync(missing);
    for (const pid of missing) {
      const tracked = batches
        .then((raw) => {
          const value = raw.get(pid) ?? null;
          memoizePidStartRaw(pid, value, Date.now());
          return value;
        })
        .catch(() => null);
      promises.set(pid, tracked);
      pidStartRawInflight.set(pid, tracked);
      const clear = () => {
        if (pidStartRawInflight.get(pid) === tracked) {
          pidStartRawInflight.delete(pid);
        }
      };
      tracked.then(clear, clear);
    }
  }
  return promises;
}

/**
 * Batch recycled-pid probes without holding a settings lock. Requests are
 * deduped by (pid, sinceMs), raw probes are deduped by pid, and distinct
 * PIDs are fetched in bounded multi-PID batches. The result array preserves
 * input order. Invalid, dead, and tolerance-window requests return false.
 * @param {unknown} requests array of {pid, sinceMs} objects or tuples
 * @returns {Promise<boolean[]>}
 */
export async function pidStartedAfterBatchAsync(requests) {
  const input = Array.isArray(requests) ? requests : [];
  const results = new Array(input.length).fill(false);
  const records = new Map();
  const now = Date.now();
  for (let index = 0; index < input.length; index++) {
    const { pid, sinceMs } = normalizePidStartRequest(input[index]);
    if (
      typeof pid !== "number" ||
      !Number.isInteger(pid) ||
      pid <= 0 ||
      typeof sinceMs !== "number" ||
      !Number.isFinite(sinceMs) ||
      now - sinceMs <= PID_START_TOLERANCE_MS ||
      !pidAlive(pid)
    ) {
      continue;
    }
    const key = pidStartRequestKey(pid, sinceMs);
    let record = records.get(key);
    if (!record) {
      record = { pid, sinceMs, key, indices: [], promise: null };
      records.set(key, record);
    }
    record.indices.push(index);
  }
  const work = [];
  for (const record of records.values()) {
    const hit = pidStartMemo.get(record.key);
    if (hit && now - hit.at <= PID_START_MEMO_TTL_MS) {
      pidStartMemo.delete(record.key);
      pidStartMemo.set(record.key, hit);
      record.promise = Promise.resolve(hit.result);
      continue;
    }
    const inFlight = pidStartInflight.get(record.key);
    if (inFlight) {
      record.promise = inFlight;
      continue;
    }
    work.push(record);
  }
  if (work.length > 0) {
    const rawPromises = pidStartRawPromises([
      ...new Set(work.map((record) => record.pid)),
    ]);
    for (const record of work) {
      const rawPromise = rawPromises.get(record.pid) ?? Promise.resolve(null);
      const pairPromise = rawPromise
        .then((raw) => {
          const result = pidStartProbeVerdict(raw, record.sinceMs);
          memoizePidStartVerdict(record.key, result, Date.now());
          return result;
        })
        .catch(() => false);
      record.promise = pairPromise;
      pidStartInflight.set(record.key, pairPromise);
      const clear = () => {
        if (pidStartInflight.get(record.key) === pairPromise) {
          pidStartInflight.delete(record.key);
        }
      };
      pairPromise.then(clear, clear);
    }
  }
  await Promise.all(
    [...records.values()].map(async (record) => {
      let verdict = false;
      try {
        verdict = await record.promise;
      } catch {
        // A failed probe is unknown, never a recycled-pid positive.
      }
      for (const index of record.indices) results[index] = verdict;
    }),
  );
  return results;
}

/**
 * Synchronous batch twin for lock-free recovery callers. It shares the pair
 * memo with pidStartedAfter and uses one spawnSync per bounded PID batch.
 * @param {unknown} requests array of {pid, sinceMs} objects or tuples
 * @returns {boolean[]}
 */
export function pidStartedAfterBatch(requests) {
  const input = Array.isArray(requests) ? requests : [];
  const results = new Array(input.length).fill(false);
  const records = new Map();
  const now = Date.now();
  for (let index = 0; index < input.length; index++) {
    const { pid, sinceMs } = normalizePidStartRequest(input[index]);
    if (
      typeof pid !== "number" ||
      !Number.isInteger(pid) ||
      pid <= 0 ||
      typeof sinceMs !== "number" ||
      !Number.isFinite(sinceMs) ||
      now - sinceMs <= PID_START_TOLERANCE_MS ||
      !pidAlive(pid)
    ) {
      continue;
    }
    const key = pidStartRequestKey(pid, sinceMs);
    let record = records.get(key);
    if (!record) {
      record = { pid, sinceMs, key, indices: [] };
      records.set(key, record);
    }
    record.indices.push(index);
  }
  const work = [];
  for (const record of records.values()) {
    const hit = pidStartMemo.get(record.key);
    if (hit && now - hit.at <= PID_START_MEMO_TTL_MS) {
      pidStartMemo.delete(record.key);
      pidStartMemo.set(record.key, hit);
      for (const index of record.indices) results[index] = hit.result;
    } else {
      work.push(record);
    }
  }
  if (work.length === 0) return results;
  const raw = probePidStartsSync([...new Set(work.map((r) => r.pid))]);
  for (const record of work) {
    let verdict = false;
    try {
      verdict = pidStartProbeVerdict(raw.get(record.pid), record.sinceMs);
    } catch {
      verdict = false;
    }
    memoizePidStartVerdict(record.key, verdict, Date.now());
    for (const index of record.indices) results[index] = verdict;
  }
  return results;
}

/**
 * Whether the process CURRENTLY holding `pid` demonstrably started AFTER
 * `sinceMs` — i.e. `pid` has been recycled and its current holder is not
 * the original process that recorded something at/after `sinceMs` (the
 * original necessarily started before it recorded anything). The
 * one-directional comparison is sound: the original owner's start is
 * always ≤ `sinceMs`, so it can never be misclassified — this can only
 * ever demote a live-but-recycled pid to "gone", never the reverse.
 *
 * TOLERANCE (the 5 s blind spot): a probe within PID_START_TOLERANCE_MS
 * of submission is skipped entirely — ps etime has 1 s resolution, so an
 * early probe could flag a legitimate owner that started in the same
 * second as the submission. A recycled-pid entry submitted in the last 5 s
 * is therefore not recovered until it ages out of the tolerance (at most
 * one reaper pass late — the fail-safe direction: a late recovery, never
 * a wrong one); the outbox's 7-day TTL (PENDING_PROMPT_TTL_MS) reaps it
 * unconditionally if it never ages in.
 *
 * Best effort, never throws. Every probe failure (pid already gone,
 * ps/powershell missing, unparseable output) returns false, degrading to
 * plain pidAlive liveness (the pre-existing behavior), so a probe problem
 * can never surface a healthy entry as lost. Probes follow the same
 * pattern as pi-inspect's shutdown guard:
 *   - POSIX: `ps -o etime= -p <pid>` — the holder's elapsed time; started
 *     after `sinceMs` ⟺ holder age < sinceMs age (minus tolerance).
 *   - win32: `powershell Get-Process` — the holder's start time.
 *
 * PROBE COST: this SYNC variant is a synchronous spawn (a few ms); it
 * remains for non-async callers (scripts, one-shot checks). The hot
 * consumers — the 1 Hz fleet path (webui poll / SSE initial frame / ops
 * requests) and the pre-lock outbox/slot reapers — use the non-BLOCKING
 * twin pidStartedAfterBatchAsync (child_process.spawn), so neither blocks
 * the event loop or holds the settings lock during probe fan-out. Hot paths ask about the same
 * (pid, sinceMs) pair repeatedly — so a positive/negative verdict is
 * memoized per pair for
 * PID_START_MEMO_TTL_MS (1 s; the memo — shared by both variants — is the
 * ONLY cross-call state here, and a stale verdict lives at most one memo
 * cycle before the 7-day TTL reaping / owner-clear backstops re-decide
 * the entry's fate). The input guards and the liveness/tolerance skips
 * below the memo line never memo (they are syscall-cheap and their answer
 * cannot change on the 1 s scale).
 * @param {unknown} pid
 * @param {unknown} sinceMs
 * @returns {boolean}
 */
export function pidStartedAfter(pid, sinceMs) {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  if (typeof sinceMs !== "number" || !Number.isFinite(sinceMs)) return false;
  // Younger than the tolerance ⇒ never "demonstrably recycled" — skip the
  // probe (also keeps fresh records fast; no spawn per 1 s fleet poll).
  if (Date.now() - sinceMs <= PID_START_TOLERANCE_MS) return false;
  if (!pidAlive(pid)) return false;
  const key = pid + ":" + sinceMs;
  const now = Date.now();
  const hit = pidStartMemo.get(key);
  if (hit && now - hit.at <= PID_START_MEMO_TTL_MS) {
    // LRU recency update: re-insert so a HOT key (the 1 Hz fleet snapshot
    // re-asks about the same entries every cycle) survives the size cap.
    // The verdict's TTL is unchanged — it is still measured from the
    // probe that produced it (hit.at is not refreshed).
    pidStartMemo.delete(key);
    pidStartMemo.set(key, hit);
    return hit.result;
  }
  let result = false;
  try {
    const probe = pidStartProbeCommand(pid);
    if (probe) {
      const out = spawnSync(probe.cmd, probe.args, {
        stdio: ["ignore", "pipe", "ignore"],
        timeout: probe.timeoutMs,
      });
      result = pidStartProbeVerdict(out?.stdout?.toString().trim(), sinceMs);
    }
  } catch {
    result = false;
  }
  // Memo AFTER the probe settles (including the catch): a probe failure
  // is as safe to memo as an answer (it degrades to plain liveness for
  // at most one TTL cycle, and re-probing a broken ps every call would
  // re-contend the lock). Eviction/recency are in
  // memoizePidStartVerdict (oldest-first at the cap; delete + set moves
  // a stale re-probed key to the MRU end).
  memoizePidStartVerdict(key, result, now);
  return result;
}

/** Record time for a slot lease; legacy/missing timestamps stay unknown. */
function slotStartMs(slot) {
  const startedAt = slot?.startedAt;
  if (typeof startedAt === "number") {
    return Number.isFinite(startedAt) && startedAt > 0 ? startedAt : NaN;
  }
  if (typeof startedAt === "string") {
    const parsed = Date.parse(startedAt);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : NaN;
  }
  return NaN;
}

/**
 * A slot is live only while its owner pid is alive AND the current holder
 * has not demonstrably started after the lease was recorded. The one-way
 * probe is fail-safe: unknown timestamps and probe failures keep the slot.
 * @param {unknown} slot
 * @returns {boolean}
 */
function slotIsLive(slot) {
  if (!slot || typeof slot !== "object" || !pidAlive(slot.pid)) return false;
  try {
    return !pidStartedAfter(slot.pid, slotStartMs(slot));
  } catch {
    return true;
  }
}

/**
 * Drop dead, malformed, and recycled-owner slot entries.
 * @param {unknown} slots
 * @returns {Array<{slotId: string, pid: number, startedAt: string, borrowedBy?: number}>}
 */
function reapDeadSlots(slots) {
  if (!Array.isArray(slots)) return [];
  return slots.filter(slotIsLive);
}

/** Identity used to apply a pre-lock verdict only to the same lease. */
function slotProbeKey(slot) {
  return JSON.stringify([
    slot?.slotId ?? null,
    slot?.pid ?? null,
    slot?.startedAt ?? null,
  ]);
}

/** Lock-free snapshot used only to choose which leases need a probe. */
function readSlotsForProbe(statePath) {
  try {
    const doc = JSON.parse(readFileSync(statePath, "utf-8"));
    return Array.isArray(doc?.slots) ? doc.slots : [];
  } catch {
    return [];
  }
}

/**
 * Probe a lock-free slot snapshot BEFORE taking the settings lock. The
 * returned map contains only positive recycled-pid verdicts, keyed by the
 * complete lease identity. The locked mutate re-reads the file and applies
 * these verdicts only when that identity is still present; newly arrived or
 * changed leases are retained fail-safe and cheap pidAlive is rechecked.
 * @param {string} statePath
 * @returns {Promise<Map<string, boolean>>}
 */
async function prepareSlotReap(statePath) {
  const slots = readSlotsForProbe(statePath);
  const requests = slots.map((slot) => ({
    pid: slot?.pid,
    sinceMs: slotStartMs(slot),
  }));
  try {
    const recycled = await pidStartedAfterBatchAsync(requests);
    const verdicts = new Map();
    for (let index = 0; index < slots.length; index++) {
      if (recycled[index]) verdicts.set(slotProbeKey(slots[index]), true);
    }
    return verdicts;
  } catch {
    return new Map();
  }
}

/**
 * Synchronous locked reaper. No child process is spawned here: dead owners
 * are rechecked with pidAlive, and recycled verdicts came from the
 * pre-lock batch. Unknown identities are kept (under-admission is safe).
 * @param {unknown} slots
 * @param {Map<string, boolean>} verdicts
 * @returns {Array<{slotId: string, pid: number, startedAt: string, borrowedBy?: number}>}
 */
function reapDeadSlotsWithVerdicts(slots, verdicts) {
  if (!Array.isArray(slots)) return [];
  return slots.filter((slot) => {
    if (!slot || typeof slot !== "object" || !pidAlive(slot.pid)) {
      return false;
    }
    return verdicts.get(slotProbeKey(slot)) !== true;
  });
}

/**
 * Sleep up to `ms`; resolves `false` if `signal` aborts first.
 * @param {number} ms
 * @param {AbortSignal} [signal]
 * @returns {Promise<boolean>}
 */
export function sleepAbortable(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve(false);
      return;
    }
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    const onAbort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(false);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

// The slotIds THIS process currently owns (defensive bookkeeping — the
// state file is the source of truth; the reaper handles orphans).
const ownedSlotIds = new Set();

// The slot id THIS process's TOP-LEVEL session holds (set by the
// concurrency extension after its before_agent_start acquire, cleared on
// release). runAgent/issue-agent read it to decide whether they can BORROW
// the session's slot for a subagent they will wait on, instead of drawing
// a second slot for the pair.
//
// Invariant this module relies on: ONE top-level session per process. A
// second concurrent session / extension instance in the same process would
// clobber the first's lendable id (setProcessSlotId has no owner tracking).
// That is a conservative failure: a missed borrow → fallback acquire, never
// over-admission.
let processSlotId = null;

/**
 * Register the slot id this process's session holds (null when the session
 * runs degraded / is a subagent process, i.e. holds no session slot). Relies
 * on the one-top-level-session-per-process invariant: a second instance in
 * the same process would clobber the first's id (conservative failure — a
 * missed borrow, never over-admission).
 * @param {string | null} slotId
 */
export function setProcessSlotId(slotId) {
  processSlotId = typeof slotId === "string" && slotId ? slotId : null;
}

/**
 * @returns {string | null} the session slot id this process holds, or null.
 */
export function getProcessSlotId() {
  return processSlotId;
}

/**
 * Lend `slotId` to a subagent run: under the shared lock, set
 * `borrowedBy` = borrowerPid on the entry IF the entry still exists and is
 * not already borrowed. When `previousBorrowerPid` is supplied and differs
 * from borrowerPid, an existing loan held by exactly that pid is HANDED OFF
 * to borrowerPid instead. The
 * handoff is required for nested delegation: the parent is blocked waiting
 * for its child, so the child can reuse the parent's loan without waiting
 * for a second pool slot. This is the atomic first-writer-wins race the
 * parallel fan-out relies on: of N concurrent runAgents lending the same
 * session slot, exactly one borrows; the rest see `borrowedBy` already set
 * (and not matching the expected previous borrower) and fall back to
 * acquireSlot (their own slot).
 *
 * The WIN is detected by a flag the under-lock mutate sets when THIS call
 * actually wrote the loan (the lock serializes callers, so at most one can
 * ever set it). Re-reading the slot afterwards and comparing `borrowedBy`
 * to borrowerPid would be wrong for same-process callers: a parallel
 * `tasks` fan-out runs every runAgent in the SAME parent process, so each
 * loser would read back the winner's loan (the shared pid) and report
 * `borrowed: true` — the fan-out would then run N children against one pool
 * slot (over-admission).
 *
 * The slot stays in the pool — borrowing adds nothing, so it never needs
 * pool capacity and cannot over-admit. The owner pid is unchanged (the
 * entry is still reaped by the OWNER's liveness (including recycled pids);
 * an orphaned borrowed child runs uncounted, the safe under-count direction).
 *
 * Never rejects: any failure (missing file, malformed state, lock
 * exhaustion, unknown/released slot) → `{ ok: true, borrowed: false }`.
 *
 * While holding the lock it also reaps dead and recycled-owner entries; if
 * a borrow does NOT happen (unknown/already-borrowed slot) the reap is still
 * persisted so a borrow against a stale owner clears the entry (no-op write,
 * mtime untouched, when nothing was reaped).
 *
 * @param {string} slotId
 * @param {number} borrowerPid the new borrower pid (guarded on by unborrowSlot)
 * @param {number} [previousBorrowerPid] expected current loan holder; when
 *   it matches, transfer the loan to borrowerPid atomically
 * @returns {Promise<{ok: true, borrowed: boolean}>}
 */
export async function borrowSlot(slotId, borrowerPid, previousBorrowerPid) {
  if (typeof slotId !== "string" || !slotId) {
    return { ok: true, borrowed: false };
  }
  // Whether THIS call won the loan, set by the under-lock mutate below.
  // The win check must NOT re-read the slot after the RMW and compare
  // `borrowedBy === borrowerPid`: parallel runAgents in ONE process all pass
  // the same pid, so every sibling of the first writer would read the
  // winner's own pid back and report `borrowed: true` — no sibling would
  // fall through to acquireSlot and the whole parallel fan-out would run
  // against ONE pool slot (over-admission). The mutate runs under the
  // shared lock, so the flag it sets is authoritative: exactly one
  // concurrent call can ever set it.
  let wonLoan = false;
  try {
    const statePath = concurrencyStatePath();
    // Probes stay outside the lock; the locked mutate below re-reads the
    // fresh document and applies only identity-matching verdicts.
    const verdicts = await prepareSlotReap(statePath);
    const res = await updateSettingsFile(
      statePath,
      (doc) => {
        const originalSlots = Array.isArray(doc.slots) ? doc.slots : [];
        const slots = reapDeadSlotsWithVerdicts(originalSlots, verdicts);
        const slot = slots.find((s) => s && s.slotId === slotId);
        const canHandoff =
          previousBorrowerPid !== undefined &&
          previousBorrowerPid !== borrowerPid &&
          slot?.borrowedBy === previousBorrowerPid;
        if (slot && (!slot.borrowedBy || canHandoff)) {
          slot.borrowedBy = borrowerPid;
          doc.slots = slots;
          wonLoan = true;
          return;
        }
        // No borrow (unknown/released/already-borrowed slot): still persist a
        // reap of dead/recycled entries so a borrow against a stale owner
        // clears the entry; otherwise no-op (leave mtime untouched).
        if (slots.length !== originalSlots.length) {
          doc.slots = slots;
          return;
        }
        return false;
      },
      { repair: true },
    );
    // !res.ok: nothing was durably written by this call — even if the flag
    // was set in memory, the loan does not exist on disk, so don't claim it.
    if (!res.ok) return { ok: true, borrowed: false };
    return { ok: true, borrowed: wonLoan };
  } catch {
    return { ok: true, borrowed: false };
  }
}

/**
 * Lock-free pre-check: is `slotId` currently lendable — its slot entry
 * exists, is NOT already borrowed, and is owned by a live pid? Used to skip
 * the borrowSlot round-trip in a parallel fan-out where a sibling will win
 * the race anyway. Reads the state file WITHOUT the shared lock (the
 * rename-based atomic write guarantees a consistent snapshot read). A
 * `false` here is advisory only: the caller just falls through to
 * acquireSlot (the safe over-count direction). Never throws.
 * @param {string} slotId
 * @returns {boolean}
 */
export function isSlotLendable(slotId) {
  if (typeof slotId !== "string" || !slotId) return false;
  try {
    const doc = JSON.parse(readFileSync(concurrencyStatePath(), "utf-8"));
    const slots = Array.isArray(doc?.slots) ? doc.slots : [];
    const slot = slots.find((s) => s && s.slotId === slotId);
    return Boolean(slot && !slot.borrowedBy && slotIsLive(slot));
  } catch {
    return false;
  }
}

/**
 * Return a borrowed slot to its owner: under the shared lock, clear
 * `borrowedBy` on the entry, but ONLY when it still names borrowerPid
 * (the guard exists so one borrower never clears a DIFFERENT pid's live
 * loan — e.g. a same-process sibling that won the race, or a stale call —
 * preserving the under-count fail-safe). The slot owner may also clear a
 * dead deeper handoff borrower during final cleanup; a live deeper loan is
 * left untouched. No-op when the entry is gone (owner released it — e.g. an
 * aborted session — in which case the child simply ran against an
 * already-freed slot). Never throws.
 * @param {string} slotId
 * @param {number} borrowerPid
 * @returns {Promise<void>}
 */
export async function unborrowSlot(slotId, borrowerPid) {
  if (typeof slotId !== "string" || !slotId) return;
  try {
    const statePath = concurrencyStatePath();
    const verdicts = await prepareSlotReap(statePath);
    await updateSettingsFile(
      statePath,
      (doc) => {
        const originalSlots = Array.isArray(doc.slots) ? doc.slots : [];
        const slots = reapDeadSlotsWithVerdicts(originalSlots, verdicts);
        const slot = slots.find((s) => s && s.slotId === slotId);
        let changed = slots.length !== originalSlots.length;
        if (slot) {
          const isCurrentBorrower = slot.borrowedBy === borrowerPid;
          const ownerCleanedUpDeadHandoff =
            borrowerPid === slot.pid && !pidAlive(slot.borrowedBy);
          if (isCurrentBorrower || ownerCleanedUpDeadHandoff) {
            delete slot.borrowedBy;
            changed = true;
          }
        }
        if (!changed) return false;
        doc.slots = slots;
      },
      { repair: true },
    );
  } catch {
    // fail-safe: an unborrow must never throw (the reaper is the backstop)
  }
}

/**
 * Record that THIS process ran (or is running) a degraded, uncounted
 * request: one entry per pid in the state file's `degraded` array
 * ({pid, at, reason}); a re-degrade of the same pid updates the existing
 * entry instead of appending. Dead-pid entries are reaped under the same
 * lock (slot leases additionally use the recycled-pid probe). Never throws — a marking
 * failure is acceptable (the fleet view simply misses the flag).
 * @param {string} reason e.g. "queue-timeout" | "state-error"
 * @returns {Promise<void>}
 */
export async function recordDegradedRun(reason) {
  try {
    await updateSettingsFile(
      concurrencyStatePath(),
      (doc) => {
        const degraded = (
          Array.isArray(doc.degraded) ? doc.degraded : []
        ).filter((d) => d && typeof d === "object" && pidAlive(d.pid));
        const existing = degraded.find((d) => d.pid === process.pid);
        if (existing) {
          existing.at = new Date().toISOString();
          existing.reason = reason;
        } else {
          degraded.push({
            pid: process.pid,
            at: new Date().toISOString(),
            reason,
          });
        }
        doc.degraded = degraded;
        return;
      },
      { repair: true },
    );
  } catch {
    // fail-safe: marking must never throw
  }
}

/**
 * Pids with a LIVE degraded-run record (dead pids filtered out) — the
 * webui fleet view uses this to flag a member that ran uncounted instead
 * of showing it misleadingly idle. Never throws.
 * @returns {Set<number>}
 */
export function degradedPids() {
  const out = new Set();
  try {
    const doc = JSON.parse(readFileSync(concurrencyStatePath(), "utf-8"));
    if (doc && Array.isArray(doc.degraded)) {
      for (const d of doc.degraded) {
        if (d && typeof d === "object" && pidAlive(d.pid)) out.add(d.pid);
      }
    }
  } catch {
    // no state file / malformed → nobody marked
  }
  return out;
}

/**
 * Acquire one global slot, waiting (poll + retry under the lock) while the
 * pool is full. `max` is re-read on EVERY attempt as the RAM-aware
 * effective cap (effectiveMaxConcurrency over readMaxConcurrency), so a
 * live /max-concurrency bump — or more free RAM — unblocks waiters.
 *
 * Never rejects — every failure degrades to "run anyway" (no slot held):
 *   { ok: true, slotId }                  — slot acquired (call releaseSlot)
 *   { ok: true, slotId: null, degraded,
 *     reason: "queue-timeout"|"state-error" } — the bounded queue wait
 *     timed out OR state/lock failure; run anyway. A degraded outcome is
 *     MARKED in the state file (recordDegradedRun) so the fleet view can
 *     flag the uncounted process instead of showing it misleadingly idle.
 *   { ok: true, slotId: null, expired,
 *     waitedMs, count }                   — the queue wait timed out with
 *     onTimeout: "fail": NOT started, nothing held, NOTHING marked
 *     degraded (this is a refusal, not an uncounted run).
 *   { ok: true, slotId: null, aborted }   — signal aborted while waiting
 *
 * The queue wait is BOUNDED: after `maxWaitMs` of unsuccessful polling
 * (default readQueueMaxWaitMs(): the `concurrency_queue_max_wait_ms`
 * setting, else DEFAULT_MAX_WAIT_MS — 10 min) it degrades to run-anyway.
 * This guarantees no deadlock even under nested delegation (where a
 * slot-holder waits on its nested child's slot) — the run goes UNCOUNTED
 * above the cap for its whole duration (marked in the state file, flagged
 * in the fleet view) — never a hang.
 *
 * onTimeout: "fail" switches the timeout outcome from degrade to a FAILED
 * refusal (the expired result above; no recordDegradedRun, no uncounted
 * run). This is what a FAN-OUT must use: a machine-wide "run anyway" is
 * sound for ONE interactive session (bounded over-admission: one extra
 * process), but when N » max queued delegated tasks all hit the same
 * deadline, degrade releases a simultaneous UNCOUNTED stampede — every
 * waiter spawns a full process at once, which is exactly the OOM vector
 * the cap exists to prevent. A refusal resolves the same deadlock the
 * bound guards (the waiter stops waiting, the parent sees a retryable
 * tool failure) without spending memory.
 *
 * `onWait` is throttled while the pool stays full at the same count: it fires
 * on the first poll, whenever the count changes, and at most once every
 * `notifyThrottleMs` (default NOTIFY_THROTTLE_MS, 5 s); `notifyThrottleMs: 0`
 * disables the throttle. Tests use a tiny `waitMs` + `notifyThrottleMs: 0` to
 * keep polling fast without notice spam.
 *
 * TICK I/O: while the pool is full, a tick's locked read-modify-write is a
 * NO-OP WRITE (the mutate reaps but returns false — mtime untouched), so the
 * process's own ticks never change the state file. Each tick therefore
 * first checks the state file's freshness key (one lstat): if it is
 * UNCHANGED since the last RMW tick, the pool is byte-identical to the one
 * that was just found full and the locked RMW is skipped entirely (nothing
 * else changed, so there is nothing to re-read; any writer — an external
 * releaseSlot / borrowSlot / acquire, or our own write — changes the key and
 * re-arms the RMW). The RAM-aware cap is still re-checked on those gated
 * ticks (cheap: freemem + the freshness-cached settings read): if it grew
 * enough to free a slot, the tick falls through to the locked RMW so the
 * admission decision stays under the lock as always. Slot counts, state
 * file contents and the bounded-wait timeout are unchanged.
 *
 * @param {{onWait?: (count: number, max: number) => void, signal?: AbortSignal, waitMs?: number, maxWaitMs?: number, notifyThrottleMs?: number, onTimeout?: "degrade" | "fail"}} [opts]
 *   `onWait(count, max)` is called (throttled) while full; `waitMs` overrides
 *   the poll interval; `maxWaitMs` the queue-wait bound; `notifyThrottleMs`
 *   the re-notify interval (tests); `onTimeout` "fail" turns the deadline
 *   into a failed refusal (fan-out default at the call site) instead of the
 *   uncounted degrade (default, for interactive session waits).
 * @returns {Promise<{ok: true, slotId: string | null, degraded?: true, reason?: "queue-timeout" | "state-error", expired?: true, waitedMs?: number, count?: number, aborted?: true}>}
 */
export async function acquireSlot(opts = {}) {
  const onWait = typeof opts.onWait === "function" ? opts.onWait : undefined;
  const signal = opts.signal;
  const waitMs =
    typeof opts.waitMs === "number" && opts.waitMs > 0
      ? opts.waitMs
      : DEFAULT_SLOT_WAIT_MS;
  const maxWaitMs =
    typeof opts.maxWaitMs === "number" && opts.maxWaitMs > 0
      ? opts.maxWaitMs
      : readQueueMaxWaitMs();
  const notifyThrottleMs =
    typeof opts.notifyThrottleMs === "number" && opts.notifyThrottleMs >= 0
      ? opts.notifyThrottleMs
      : NOTIFY_THROTTLE_MS;
  // "fail" = fan-out default (see the docstring): the deadline refuses the
  // run instead of releasing an uncounted stampede. Anything else degrades
  // (interactive sessions must not fail a user prompt over bookkeeping).
  const onTimeout = opts.onTimeout === "fail" ? "fail" : "degrade";
  const startAt = Date.now();
  let lastCount = -1;
  let lastNotifyAt = 0;
  const slotId = randomBytes(8).toString("hex");
  // Tick-gate state (see the TICK I/O note in the docstring): the state
  // file's freshness key as of the last tick that actually ran the locked
  // RMW, plus the REAPED slot count seen there. While both are unchanged
  // the next tick is a guaranteed no-op and skips the RMW.
  let lastStateKey = null;
  let lastFullCount = 0;
  // LIVENESS PULSE for the tick gate: an owner process DYING does not touch
  // the state file, so a freshness-only gate would let a lone waiter sit on
  // a byte-identical (stale-full) file forever — the freed slot only
  // becomes visible to a locked RMW, which nothing would trigger without
  // other pool traffic. Re-run the RMW on this clock even while the file
  // looks unchanged; the cost is one locked write per interval per waiter,
  // and the RMW's reap is exactly what discovers the dead owner.
  let lastRmwAt = 0;

  for (;;) {
    if (signal?.aborted) {
      return { ok: true, slotId: null, aborted: true };
    }
    // Bounded wait: degrade to run-anyway instead of queueing forever
    // (marked so the fleet view can flag the uncounted run) — or, with
    // onTimeout "fail", REFUSE the run: nothing held, nothing marked
    // degraded, nothing spawned. Either way the deadlock bound holds.
    if (Date.now() - startAt >= maxWaitMs) {
      if (onTimeout === "fail") {
        return {
          ok: true,
          slotId: null,
          expired: true,
          waitedMs: Date.now() - startAt,
          // Last pool count observed while polling (-1 = never observed
          // the pool full, e.g. maxWaitMs ≈ 0).
          count: lastCount,
        };
      }
      await recordDegradedRun("queue-timeout");
      return {
        ok: true,
        slotId: null,
        degraded: true,
        reason: "queue-timeout",
      };
    }
    let count = 0;
    let max = DEFAULT_MAX_CONCURRENCY;
    const statePath = concurrencyStatePath();
    // TICK GATE: skip the locked RMW when the state file is unchanged (same
    // mtime + size) since the last RMW tick — the pool is full at the same
    // count and there is nothing to re-read. The first tick always RMWs
    // (lastFullCount is 0); a missing file (null key) never matches a
    // previous real key, so it RMWs too.
    let rmw = true;
    if (
      lastFullCount > 0 &&
      fileFreshnessKey(statePath) === lastStateKey &&
      Date.now() - lastRmwAt < OWNER_DEATH_RECHECK_MS
    ) {
      max = effectiveMaxConcurrency(readMaxConcurrency());
      count = lastFullCount;
      // Cap grew (more free RAM / a live settings bump) → the pool may no
      // longer be full: fall through to the locked RMW as usual.
      rmw = count < max;
    }
    let res;
    if (rmw) {
      lastRmwAt = Date.now();
      try {
        // Probe the lock-free snapshot first. The actual read-reap-check-
        // register still runs under the shared settings lock; the mutate
        // returns false when full, so a no-op leaves mtime untouched.
        const verdicts = await prepareSlotReap(statePath);
        res = await updateSettingsFile(
          statePath,
          (doc) => {
            const slots = reapDeadSlotsWithVerdicts(doc.slots, verdicts);
            max = effectiveMaxConcurrency(readMaxConcurrency());
            if (slots.length >= max) {
              count = slots.length;
              return false;
            }
            slots.push({
              slotId,
              pid: process.pid,
              startedAt: new Date().toISOString(),
            });
            // A successful acquire un-marks THIS process's degraded record in the
            // same locked write (it now holds a real slot again, not uncounted).
            doc.degraded = (
              Array.isArray(doc.degraded) ? doc.degraded : []
            ).filter(
              (d) => !(d && typeof d === "object" && d.pid === process.pid),
            );
            doc.slots = slots;
          },
          { repair: true },
        );
      } catch {
        // updateSettingsFile never rejects, but never let the wait loop die.
        await recordDegradedRun("state-error");
        return {
          ok: true,
          slotId: null,
          degraded: true,
          reason: "state-error",
        };
      }
      if (!res.ok) {
        await recordDegradedRun("state-error");
        return {
          ok: true,
          slotId: null,
          degraded: true,
          reason: "state-error",
        };
      }
      const slots =
        res.value && Array.isArray(res.value.slots) ? res.value.slots : [];
      if (slots.some((s) => s && s.slotId === slotId)) {
        ownedSlotIds.add(slotId);
        return { ok: true, slotId };
      }
      // Pool full (mutate was a no-op): `count` was set from the reaped list
      // inside the locked mutate. Remember it and the post-tick freshness
      // key for the next tick's gate. A no-op write leaves mtime untouched,
      // so the post-tick key equals the pre-tick key — the gate arms on the
      // NEXT tick; our own successful writes change it and re-arm it.
      lastStateKey = fileFreshnessKey(statePath);
      lastFullCount = count;
    }
    // Pool full this tick (or an unchanged full pool from the last tick):
    // throttled notice, poll, retry (or degrade once maxWaitMs elapses,
    // checked at the top of the loop).
    // Track the observed count whether or not a notice is wired (the
    // expired outcome reports it); notify only per the throttle.
    const countChanged = count !== lastCount;
    lastCount = count;
    if (onWait) {
      const now = Date.now();
      if (countChanged || now - lastNotifyAt >= notifyThrottleMs) {
        lastNotifyAt = now;
        try {
          onWait(count, max);
        } catch {
          // a broken notice must not kill the wait loop
        }
      }
    }
    const completed = await sleepAbortable(waitMs, signal);
    if (!completed) {
      return { ok: true, slotId: null, aborted: true };
    }
  }
}

/**
 * Cheap LOCK-FREE peek at whether the pool looks full right now — the
 * input-gate pre-check in the concurrency extension (only prompts sent
 * against an evidently-full pool get intercepted; everyone else takes the
 * unchanged preflight path).
 *
 * Deliberately approximate: a plain unlocked read + dead/recycled-owner
 * filter, no reaping write and no lock — it may briefly report "full" when a slot
 * just freed (worst case: one extra queue hop, later resolved by the
 * normal wait loop) or "not full" when the last slot was taken a moment
 * ago (the preflight queue then covers the race exactly as before).
 * ANY read/parse failure reports false: a broken state file must never
 * change the input path (fail open to the legacy preflight queue).
 *
 * @returns {boolean}
 */
export function peekPoolFull() {
  try {
    const raw = readFileSync(concurrencyStatePath(), "utf8");
    const doc = JSON.parse(raw);
    const slots = Array.isArray(doc?.slots) ? reapDeadSlots(doc.slots) : [];
    return slots.length >= effectiveMaxConcurrency(readMaxConcurrency());
  } catch {
    return false;
  }
}

/**
 * Release a previously acquired slot (remove the matching entry under the
 * shared lock). `null`/`undefined` is a no-op (degraded/aborted acquires
 * hold nothing). Failures never throw; they are REPORTED as a return value:
 * `true` = the state file is in the released state (entry removed, already
 * absent, or nothing to hold); `false` = the RMW failed and the entry may
 * still be on disk. A false entry left behind is owned by THIS live pid,
 * so the dead/recycled-owner reaper can never reclaim it — callers that
 * track slots (the concurrency extension) must retry. The reaper stays the
 * backstop for callers that ignore the result.
 * @param {string | null | undefined} slotId
 * @returns {Promise<boolean>}
 */
export async function releaseSlot(slotId) {
  if (slotId === null || slotId === undefined) return true;
  ownedSlotIds.delete(slotId);
  try {
    const statePath = concurrencyStatePath();
    const verdicts = await prepareSlotReap(statePath);
    const res = await updateSettingsFile(
      statePath,
      (doc) => {
        const originalSlots = Array.isArray(doc.slots) ? doc.slots : [];
        const slots = reapDeadSlotsWithVerdicts(originalSlots, verdicts);
        const remaining = slots.filter((s) => !(s && s.slotId === slotId));
        if (
          remaining.length === slots.length &&
          slots.length === originalSlots.length
        ) {
          return false;
        }
        doc.slots = remaining;
      },
      { repair: true },
    );
    // The no-op skip (entry already absent) is ok:true — the file is in
    // the released state either way. Only a failed RMW reports false.
    return res.ok === true;
  } catch {
    // fail-safe: releasing must never throw
    return false;
  }
}
