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
//     the child via LITTLE_CODER_SLOT_ENV so the FIRST subagent of each
//     waiting level borrows the parent's slot (one slot per waiting pair);
//     a deeper level that inherits a slot still lent to its parent borrows
//     it only after that parent unborrows — otherwise it acquires its own
//     slot. The child holds no slot of its own, so its own before_agent_start
//     still skips (no double count). On completion the lender clears
//     `borrowedBy` (unborrowSlot, guarded on borrower pid); if the owning process dies the reaper drops
//     the whole entry and orphaned children run uncounted (under-count —
//     the safe direction, same as today's parent-crash case).
//   - DEGRADED RUNS ARE MARKED: when an acquire degrades to run-anyway
//     (queue-wait timeout or state/lock failure) it records
//     {pid, at, reason} in the state file's `degraded` array so the webui
//     fleet view can flag the member as "uncounted" instead of misleadingly
//     showing it as idle. Records are reaped by pid liveness (same rule as
//     slots: dead pid → drop).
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
//   - Self-healing: on every acquire, under the lock, dead-pid entries are
//     reaped (process.kill(pid, 0) — ESRCH means dead → drop, EPERM means
//     alive-but-not-ours → keep). No heartbeat: a dead-pid check has no
//     stale-time window and catches crashes/SIGKILL/dead parents; the only
//     case forgoed is pid reuse within the window (astronomically rare).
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
/** Poll interval (ms) between slot-wait retries while the pool is full. */
export const DEFAULT_SLOT_WAIT_MS = 500;
/**
 * Env var carrying the LENDABLE slot id to a subagent child: set to the
 * slot the parent holds (its session slot or its own acquired slot) so the
 * child's own runAgent can borrow it for the next delegation level (so the
 * first subagent of a waiting level borrows the parent's slot — one slot
 * per waiting pair; deeper levels acquire their own while the parent's loan
 * is still held). Undefined when the parent holds nothing (degraded run —
 * the child falls back to acquireSlot).
 */
export const SUBAGENT_SLOT_ENV = "LITTLE_CODER_SLOT_ID";
/**
 * Default re-notify throttle (ms) for onWait while the pool stays full at the
 * same count — avoids spamming the notice on every 500 ms poll.
 */
export const NOTIFY_THROTTLE_MS = 5000;
/**
 * Settings key overriding the bounded queue wait (ms): a positive number is
 * used as-is (a small value makes over-admission happen earlier under
 * saturation; 0/invalid falls back to DEFAULT_MAX_WAIT_MS). The value is
 * clamped to MAX_QUEUE_WAIT_MS (1 hour). There is no "wait forever" mode —
 * the bound is the nested-deadlock breaker and must stay finite.
 */
export const QUEUE_MAX_WAIT_SETTING_KEY = "concurrency_queue_max_wait_ms";
/**
 * Settings key overriding the user-wait tool list: an array of tool-name
 * strings. An EXPLICIT empty array is honored as-is (the slot release is
 * disabled); missing / invalid → DEFAULT_USER_WAIT_TOOLS.
 */
export const USER_WAIT_TOOLS_SETTING_KEY = "concurrency_user_wait_tools";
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
 * Drop dead/malformed slot entries. @param {unknown} slots
 * @returns {Array<{slotId: string, pid: number, startedAt: string, borrowedBy?: number}>}
 */
function reapDeadSlots(slots) {
  if (!Array.isArray(slots)) return [];
  return slots.filter((s) => s && typeof s === "object" && pidAlive(s.pid));
}

/** Sleep up to `ms`; resolves `false` if `signal` aborts first. */
function sleepAbortable(ms, signal) {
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

/**
 * Test helper: drop this process's owned-slot tracking without touching the
 * state file (the file's reaper / releaseSlot are the real cleanup paths).
 */
export function __resetOwnedSlotIds() {
  ownedSlotIds.clear();
}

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
 * not already borrowed. This is the atomic first-writer-wins race the
 * parallel fan-out relies on: of N concurrent runAgents lending the same
 * session slot, exactly one borrows; the rest see `borrowedBy` already set
 * and fall back to acquireSlot (their own slot).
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
 * entry is still reaped by the OWNER's liveness; an orphaned borrowed
 * child runs uncounted, the safe under-count direction).
 *
 * Never rejects: any failure (missing file, malformed state, lock
 * exhaustion, unknown/released slot) → `{ ok: true, borrowed: false }`.
 *
 * While holding the lock it also reaps dead-pid entries; if a borrow does
 * NOT happen (unknown/already-borrowed slot) the reap is still persisted so
 * a borrow against a dead owner clears the stale entry (no-op write, mtime
 * untouched, when nothing was reaped).
 *
 * @param {string} slotId
 * @param {number} borrowerPid the lending process's pid (guarded on by unborrowSlot)
 * @returns {Promise<{ok: true, borrowed: boolean}>}
 */
export async function borrowSlot(slotId, borrowerPid) {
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
    const res = await updateSettingsFile(concurrencyStatePath(), (doc) => {
      const originalSlots = Array.isArray(doc.slots) ? doc.slots : [];
      const slots = reapDeadSlots(originalSlots);
      const slot = slots.find((s) => s && s.slotId === slotId);
      if (slot && !slot.borrowedBy) {
        slot.borrowedBy = borrowerPid;
        doc.slots = slots;
        wonLoan = true;
        return;
      }
      // No borrow (unknown/released/already-borrowed slot): still persist a
      // reap of dead-pid entries so a borrow against a dead owner clears the
      // stale entry; otherwise no-op (leave mtime untouched).
      if (slots.length !== originalSlots.length) {
        doc.slots = slots;
        return;
      }
      return false;
    });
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
    return Boolean(slot && !slot.borrowedBy && pidAlive(slot.pid));
  } catch {
    return false;
  }
}

/**
 * Return a borrowed slot to its owner: under the shared lock, clear
 * `borrowedBy` on the entry, but ONLY when it still names borrowerPid
 * (the guard exists so one borrower never clears a DIFFERENT pid's live
 * loan — e.g. a same-process sibling that won the race, or a stale call —
 * preserving the under-count fail-safe). No-op when the entry is gone
 * (owner released it — e.g. an aborted session — in which case the child
 * simply ran against an already-freed slot). Never throws.
 * @param {string} slotId
 * @param {number} borrowerPid
 * @returns {Promise<void>}
 */
export async function unborrowSlot(slotId, borrowerPid) {
  if (typeof slotId !== "string" || !slotId) return;
  try {
    await updateSettingsFile(concurrencyStatePath(), (doc) => {
      const slots = Array.isArray(doc.slots) ? doc.slots : [];
      const slot = slots.find((s) => s && s.slotId === slotId);
      if (!slot || slot.borrowedBy !== borrowerPid) return false;
      delete slot.borrowedBy;
      doc.slots = slots;
      return;
    });
  } catch {
    // fail-safe: an unborrow must never throw (the reaper is the backstop)
  }
}

/**
 * Record that THIS process ran (or is running) a degraded, uncounted
 * request: one entry per pid in the state file's `degraded` array
 * ({pid, at, reason}); a re-degrade of the same pid updates the existing
 * entry instead of appending. Dead-pid entries are reaped under the same
 * lock (pid liveness, same rule as slots). Never throws — a marking
 * failure is acceptable (the fleet view simply misses the flag).
 * @param {string} reason e.g. "queue-timeout" | "state-error"
 * @returns {Promise<void>}
 */
export async function recordDegradedRun(reason) {
  try {
    await updateSettingsFile(concurrencyStatePath(), (doc) => {
      const degraded = (Array.isArray(doc.degraded) ? doc.degraded : []).filter(
        (d) => d && typeof d === "object" && pidAlive(d.pid),
      );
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
    });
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
 * @param {{onWait?: (count: number, max: number) => void, signal?: AbortSignal, waitMs?: number, maxWaitMs?: number, notifyThrottleMs?: number}} [opts]
 *   `onWait(count, max)` is called (throttled) while full; `waitMs` overrides
 *   the poll interval; `maxWaitMs` the queue-wait bound; `notifyThrottleMs`
 *   the re-notify interval (tests).
 * @returns {Promise<{ok: true, slotId: string | null, degraded?: true, reason?: "queue-timeout" | "state-error", aborted?: true}>}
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

  for (;;) {
    if (signal?.aborted) {
      return { ok: true, slotId: null, aborted: true };
    }
    // Bounded wait: degrade to run-anyway instead of queueing forever
    // (marked so the fleet view can flag the uncounted run).
    if (Date.now() - startAt >= maxWaitMs) {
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
    if (lastFullCount > 0 && fileFreshnessKey(statePath) === lastStateKey) {
      max = effectiveMaxConcurrency(readMaxConcurrency());
      count = lastFullCount;
      // Cap grew (more free RAM / a live settings bump) → the pool may no
      // longer be full: fall through to the locked RMW as usual.
      rmw = count < max;
    }
    let res;
    if (rmw) {
      try {
        // The whole read-reap-check-register runs under the shared settings
        // lock (atomic across processes). mutate returns false when the pool
        // is full → no write, mtime untouched.
        res = await updateSettingsFile(statePath, (doc) => {
          const slots = reapDeadSlots(doc.slots);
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
        });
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
      // Pool full (mutate was a no-op): remember the REAPED count and the
      // post-tick freshness key for the next tick's gate. The display count
      // comes from a REAPED view: for a full-pool no-op the returned
      // document can still hold dead (unreaped) entries, which would inflate
      // the "N running" notice. The admission decision inside the locked
      // mutate already uses the reaped list and is unchanged. (A no-op write
      // leaves mtime untouched, so the post-tick key equals the pre-tick
      // key — the gate arms on the NEXT tick; our own successful writes
      // change the key and re-arm it the same way.)
      count = reapDeadSlots(slots).length;
      lastStateKey = fileFreshnessKey(statePath);
      lastFullCount = count;
    }
    // Pool full this tick (or an unchanged full pool from the last tick):
    // throttled notice, poll, retry (or degrade once maxWaitMs elapses,
    // checked at the top of the loop).
    if (onWait) {
      const now = Date.now();
      if (count !== lastCount || now - lastNotifyAt >= notifyThrottleMs) {
        lastCount = count;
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
 * Release a previously acquired slot (remove the matching entry under the
 * shared lock). `null`/`undefined` is a no-op (degraded/aborted acquires
 * hold nothing). Returns `{ ok: false }`-shaped failures silently — a
 * release must never throw; the dead-pid reaper is the backstop.
 * @param {string | null | undefined} slotId
 * @returns {Promise<void>}
 */
export async function releaseSlot(slotId) {
  if (slotId === null || slotId === undefined) return;
  ownedSlotIds.delete(slotId);
  try {
    await updateSettingsFile(concurrencyStatePath(), (doc) => {
      const slots = Array.isArray(doc.slots) ? doc.slots : [];
      const remaining = slots.filter((s) => !(s && s.slotId === slotId));
      if (remaining.length === slots.length) return false;
      doc.slots = remaining;
    });
  } catch {
    // fail-safe: releasing must never throw
  }
}
