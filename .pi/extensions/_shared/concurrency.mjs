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
//     or a delegated subagent (acquired in runAgent before spawn, owner pid
//     = the PARENT pi process, not the child).
//   - State lives in `<agentDir>/little-coder-concurrency.json` as a JSON
//     OBJECT wrapper `{ "slots": [ { slotId, pid, startedAt } ] }` — an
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
import { getAgentDir } from "./little-coder-settings.mjs";
import { updateSettingsFile } from "./settings-write.mjs";

/** Default cap when the setting is missing/invalid/non-positive. */
export const DEFAULT_MAX_CONCURRENCY = 8;
/** State file name (sibling of settings.json in the agent dir). */
export const CONCURRENCY_STATE_FILE = "little-coder-concurrency.json";
/** Poll interval (ms) between slot-wait retries while the pool is full. */
export const DEFAULT_SLOT_WAIT_MS = 500;
/**
 * Bounded queue wait (ms): after this long of unsuccessful polling, acquire
 * degrades to "run anyway" (no slot held) rather than waiting forever. This
 * breaks the nested-delegation deadlock (a slot-holder whose nested child
 * also needs a slot) and bounds the worst case under saturation — consistent
 * with the fail-safe philosophy that a concurrency failure must never hang a
 * session/subagent.
 */
export const DEFAULT_MAX_WAIT_MS = 10 * 60 * 1000;
/**
 * Default re-notify throttle (ms) for onWait while the pool stays full at the
 * same count — avoids spamming the notice on every 500 ms poll.
 */
export const NOTIFY_THROTTLE_MS = 5000;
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
 * Cross-reference: subagent/settings.ts getMaxConcurrency() reads the SAME
 * file + key (its settingsPath() resolves PI_CODING_AGENT_DIR/~/.pi/agent
 * identically) — keep the two readers in sync. This reader is the one the
 * wait loop uses, so a live /max-concurrency bump unblocks queued waiters on
 * their next poll.
 *
 * Clamped: invalid / non-object / non-positive → the default 8 (never 0,
 * never "unlimited"); a fractional value ≥ 1 is floored to an integer.
 * Never throws.
 * @returns {number}
 */
export function readMaxConcurrency() {
  try {
    const raw = JSON.parse(
      readFileSync(join(getAgentDir(), "settings.json"), "utf-8"),
    );
    const ns =
      raw && typeof raw === "object" && !Array.isArray(raw)
        ? raw.little_coder
        : undefined;
    const value =
      ns && typeof ns === "object" && !Array.isArray(ns)
        ? ns.max_concurrency
        : undefined;
    if (typeof value === "number" && Number.isFinite(value) && value >= 1) {
      return Math.floor(value);
    }
  } catch {
    // missing file / malformed JSON / unreadable → default
  }
  return DEFAULT_MAX_CONCURRENCY;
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
 * @returns {Array<{slotId: string, pid: number, startedAt: string}>}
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

/**
 * Acquire one global slot, waiting (poll + retry under the lock) while the
 * pool is full. `max` is re-read on EVERY attempt as the RAM-aware
 * effective cap (effectiveMaxConcurrency over readMaxConcurrency), so a
 * live /max-concurrency bump — or more free RAM — unblocks waiters.
 *
 * Never rejects — every failure degrades to "run anyway" (no slot held):
 *   { ok: true, slotId }                  — slot acquired (call releaseSlot)
 *   { ok: true, slotId: null, degraded }  — state/lock failure OR the bounded
 *                                            queue wait timed out; run anyway
 *   { ok: true, slotId: null, aborted }   — signal aborted while waiting
 *
 * The queue wait is BOUNDED: after `maxWaitMs` of unsuccessful polling (default
 * DEFAULT_MAX_WAIT_MS, 10 min) it degrades to run-anyway. This guarantees no
 * deadlock even under nested delegation (where a slot-holder waits on its
 * nested child's slot) — worst case a brief over-admission, never a hang.
 *
 * `onWait` is throttled while the pool stays full at the same count: it fires
 * on the first poll, whenever the count changes, and at most once every
 * `notifyThrottleMs` (default NOTIFY_THROTTLE_MS, 5 s); `notifyThrottleMs: 0`
 * disables the throttle. Tests use a tiny `waitMs` + `notifyThrottleMs: 0` to
 * keep polling fast without notice spam.
 *
 * @param {{onWait?: (count: number, max: number) => void, signal?: AbortSignal, waitMs?: number, maxWaitMs?: number, notifyThrottleMs?: number}} [opts]
 *   `onWait(count, max)` is called (throttled) while full; `waitMs` overrides
 *   the poll interval; `maxWaitMs` the queue-wait bound; `notifyThrottleMs`
 *   the re-notify interval (tests).
 * @returns {Promise<{ok: true, slotId: string | null, degraded?: true, aborted?: true}>}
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
      : DEFAULT_MAX_WAIT_MS;
  const notifyThrottleMs =
    typeof opts.notifyThrottleMs === "number" && opts.notifyThrottleMs >= 0
      ? opts.notifyThrottleMs
      : NOTIFY_THROTTLE_MS;
  const startAt = Date.now();
  let lastCount = -1;
  let lastNotifyAt = 0;
  const slotId = randomBytes(8).toString("hex");

  for (;;) {
    if (signal?.aborted) {
      return { ok: true, slotId: null, aborted: true };
    }
    // Bounded wait: degrade to run-anyway instead of queueing forever.
    if (Date.now() - startAt >= maxWaitMs) {
      return { ok: true, slotId: null, degraded: true };
    }
    let count = 0;
    let max = DEFAULT_MAX_CONCURRENCY;
    let res;
    try {
      // The whole read-reap-check-register runs under the shared settings
      // lock (atomic across processes). mutate returns false when the pool
      // is full → no write, mtime untouched.
      res = await updateSettingsFile(concurrencyStatePath(), (doc) => {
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
        doc.slots = slots;
      });
    } catch {
      // updateSettingsFile never rejects, but never let the wait loop die.
      return { ok: true, slotId: null, degraded: true };
    }
    if (!res.ok) {
      return { ok: true, slotId: null, degraded: true };
    }
    const slots =
      res.value && Array.isArray(res.value.slots) ? res.value.slots : [];
    if (slots.some((s) => s && s.slotId === slotId)) {
      ownedSlotIds.add(slotId);
      return { ok: true, slotId };
    }
    // Pool full (mutate was a no-op): throttled notice, poll, re-read max,
    // retry (or degrade once maxWaitMs elapses, checked at the top of the loop).
    // Display count comes from a REAPED view: for a full-pool no-op the
    // returned document can still hold dead (unreaped) entries, which would
    // inflate the "N running" notice. The admission decision inside the
    // locked mutate already uses the reaped list and is unchanged.
    const displaySlots = reapDeadSlots(slots);
    count = displaySlots.length;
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
