// Durable outbox for prompts held in PREFLIGHT (queued on the global
// concurrency slot).
//
// A submitted prompt lives only in the pi process's memory until its run
// starts: prompt() holds it in the in-memory _pendingPrompt marker through
// the whole preflight (the bounded slot wait, up to the queue max wait),
// and the user message is persisted to the session JSONL only when the run
// actually begins (message_end for role "user" → appendMessage). A process
// crash while queued therefore loses the prompt forever — nothing durable
// references it (a queued waiter holds no slot, so the concurrency state
// file doesn't even know it exists).
//
// This outbox closes that gap: the concurrency extension records the prompt
// text here SYNCHRONOUSLY BEFORE the queue wait begins (recordPendingPrompt
// is awaited first in before_agent_start), and clears it when the run has
// settled (agent_settled — by then the user message is definitely
// persisted) or when the preflight is cancelled. Entries whose owner pid is
// DEAD are the recovery candidates: the next pi process that opens the SAME
// session file (the extension's session_start handler) dedupes each entry
// against the session transcript and restores the text to the TUI editor
// (restore-to-editor — never auto-resubmit, decided UX). The webui fleet
// view surfaces unrecovered entries (lostPendingPrompts, consumed by
// buildFleetSnapshot) so an operator can read them even when no TUI reopens
// the session.
//
// Design mirrors concurrency.mjs: one shared JSON state file in the agent
// dir, every read-reap-clear cycle under the SAME proper-lockfile writer
// (updateSettingsFile — sidecar <state file>.lock, independent of
// settings.json.lock), dead-pid + TTL reaping, fail-safe (every op never
// rejects; a failure forfeits the recovery affordance, never blocks the
// session).
//
// "Owner gone" (the lost set) = the owner pid is DEAD, or the pid has been
// RECYCLED — the process now holding it demonstrably started after the
// entry was recorded (the original owner necessarily started before
// recording, so a recycled holder is never the owner). Recycled-pid
// entries count as gone for BOTH the lost set and TTL reaping, so a prompt
// whose owner died and whose pid was reused cannot masquerade as
// in-flight forever (probe failures degrade to plain liveness — see
// pidStartedAfter in concurrency.mjs). The rule is the exported
// isPendingPromptOwnerGone (single implementation — the session-start
// recovery path and the fleet view apply the SAME rule, no drift), and
// its ASYNC TWINS (isPendingPromptOwnerGoneAsync / listPendingPromptsAsync
// / lostPendingPromptsAsync / reapPendingPromptsAsync) apply the same rule
// with the NON-BLOCKING probe, so the 1 Hz webui fleet path never blocks
// the event loop and the locked reaper's probe settles while
// updateSettingsFile awaits an async mutate under the lock.
//
// Reaping is ONE-PASS (single read, single verdict per entry — the same
// O(n) pass the concurrency state-file reaper gets): the reaper returns
// the verdict (kept + gone-ids) and lostPendingPrompts filters by it
// instead of re-probing every kept entry.
//
// LOCATION: _shared/ must stay under .pi/extensions/ so jiti-loaded TS
// extensions can import it (same constraint as concurrency.mjs).
//
// SEE: plans/pending-prompt-outbox.md

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { getAgentDir } from "./little-coder-settings.mjs";
import { updateSettingsFile } from "./settings-write.mjs";
import {
  pidAlive,
  pidStartedAfter,
  pidStartedAfterAsync,
} from "./concurrency.mjs";

/** State file name (sibling of settings.json in the agent dir). */
export const PENDING_PROMPT_STATE_FILE = "little-coder-pending-prompts.json";

/**
 * TTL for entries PAST which they are reaped regardless of owner state.
 * Gone-owner (dead or recycled pid) entries are the normal case: after
 * this the session is considered abandoned and the entry is reaped (the
 * file must stay bounded for sessions nobody reopens). In-flight
 * (live-owner) entries normally never reach the TTL — the owner clears
 * them on settle/abort/cancel, or dies and the clock starts — but the
 * TTL applies to them too, because the owner-gone verdict has a permanent
 * blind spot: a pid RECYCLED within PID_START_TOLERANCE_MS of submission
 * keeps `holder age − entry age` inside the tolerance forever, so the
 * verdict never flips and the entry would otherwise ghost the state file
 * permanently (prompt lost + stale entry, never reaped).
 * 7 days: long enough for a user to come back, bounded enough that a
 * machine with many crashed queued prompts never accumulates megabytes.
 */
export const PENDING_PROMPT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * One durable pending-prompt record.
 * @typedef {object} PendingPromptEntry
 * @property {string} id random entry id (clear target).
 * @property {number} pid owner process (the pi process holding the prompt
 *   in preflight). Owner liveness (dead pid, or recycled pid — current
 *   holder started after this entry was recorded) decides whether the
 *   entry is "in flight" (the owner will clear it) or "lost" (recovery
 *   candidate).
 * @property {string} prompt the raw user prompt text (after expansion —
 *   exactly what the run would have sent; images are NOT persisted, the
 *   text is the recoverable payload).
 * @property {string|null} sessionFile the owner session's JSONL file (the
 *   recovery matcher: only the process reopening THAT file sees the entry).
 *   null when the owner has no file-backed session (in-memory session —
 *   unrecoverable by design, recorded for fleet visibility only).
 * @property {string} submittedAt ISO timestamp (display + TTL).
 */

/**
 * Path of the shared pending-prompt state file:
 * `$PI_CODING_AGENT_DIR/little-coder-pending-prompts.json` or
 * `~/.pi/agent/little-coder-pending-prompts.json`.
 * @returns {string}
 */
export function pendingPromptStatePath() {
  return join(getAgentDir(), PENDING_PROMPT_STATE_FILE);
}

/** Validate one entry object (reaping + callers). */
function isEntry(e) {
  return (
    e &&
    typeof e === "object" &&
    typeof e.id === "string" &&
    e.id.length > 0 &&
    typeof e.pid === "number" &&
    Number.isInteger(e.pid) &&
    e.pid > 0 &&
    typeof e.prompt === "string" &&
    (e.sessionFile === null || typeof e.sessionFile === "string") &&
    typeof e.submittedAt === "string"
  );
}

/**
 * Lock-free snapshot read of the raw entries (the rename-based atomic
 * write in updateSettingsFile guarantees a consistent read). Malformed /
 * missing file → []. Never throws.
 * @returns {unknown[]}
 */
function readEntries() {
  try {
    const doc = JSON.parse(readFileSync(pendingPromptStatePath(), "utf-8"));
    return doc && Array.isArray(doc.entries) ? doc.entries : [];
  } catch {
    return [];
  }
}

/**
 * Whether this entry's owner is demonstrably GONE: the pid is dead, or the
 * pid was recycled — the process now holding it demonstrably started after
 * the entry was recorded (best effort; probe failures degrade to plain
 * liveness, see pidStartedAfter in concurrency.mjs). `submittedAt` is the
 * recorded-at time, which the original owner necessarily predates.
 *
 * Exported so the session-start recovery path (concurrency extension) and
 * the fleet view apply the SAME owner-gone rule as the reaper — one
 * implementation, no drift.
 * @param {PendingPromptEntry} e
 * @returns {boolean}
 */
export function isPendingPromptOwnerGone(e) {
  return !pidAlive(e.pid) || pidStartedAfter(e.pid, Date.parse(e.submittedAt));
}

/**
 * Non-blocking twin of isPendingPromptOwnerGone: same dead-OR-recycled
 * rule, but the recycled-pid probe resolves via child_process.spawn
 * (non-blocking) instead of spawnSync — for the 1 Hz fleet path and the
 * locked reaper's async settle. Shares the probe memo (and in-flight
 * dedup) with the sync variant, so a verdict the locked reaper just paid
 * for is free on the next fleet tick. Never rejects; degrades to plain
 * liveness exactly like the sync variant. A dead pid resolves true
 * WITHOUT any probe (liveness is synchronous and authoritative).
 * @param {PendingPromptEntry} e
 * @returns {Promise<boolean>}
 */
export async function isPendingPromptOwnerGoneAsync(e) {
  if (!pidAlive(e.pid)) return true;
  return pidStartedAfterAsync(e.pid, Date.parse(e.submittedAt));
}

/**
 * Reap in ONE pass, returning the surviving entries plus the ids whose
 * owner was judged GONE during this pass (the verdict).
 *
 * The verdict exists so callers that need BOTH views (lostPendingPrompts:
 * kept entries that are ALSO gone-owner) can filter by the verdict instead
 * of re-running isPendingPromptOwnerGone per entry — a second `ps` spawn
 * per entry per fleet snapshot (the probe itself memoizes per (pid,
 * recorded-at) for ~1 s as well; the verdict makes the second evaluation
 * structurally impossible).
 * Never throws.
 * @param {unknown} entries
 * @param {number} [now]
 * @returns {{kept: Array<PendingPromptEntry>, goneIds: Set<string>}}
 */
function reapPendingPromptsWithVerdict(entries, now = Date.now()) {
  const kept = [];
  const goneIds = new Set();
  if (!Array.isArray(entries)) return { kept, goneIds };
  for (const e of entries) {
    if (!isEntry(e)) continue;
    const gone = isPendingPromptOwnerGone(e);
    if (gone) goneIds.add(e.id);
    const at = Date.parse(e.submittedAt);
    if (Number.isFinite(at) && now - at > PENDING_PROMPT_TTL_MS) {
      continue; // past the TTL → reaped REGARDLESS of the owner verdict —
      // also covers the tolerance-window ghost case (pid recycled within
      // PID_START_TOLERANCE_MS of submission keeps the owner-gone verdict
      // false forever, so a gone-gated TTL could never reap it).
    }
    kept.push(e);
  }
  return { kept, goneIds };
}

/**
 * Non-blocking twin of reapPendingPromptsWithVerdict: the SAME one-pass
 * reap + verdict, but every owner-gone judgment awaits
 * isPendingPromptOwnerGoneAsync (non-blocking probe). The probes for the
 * pass's distinct non-fresh (pid, submittedAt) pairs are memoized /
 * in-flight-deduped process-wide (see concurrency.mjs), so this pass
 * costs at most one ps spawn per distinct crashed owner per second and —
 * on the 1 Hz fleet path — never blocks the event loop. Never rejects.
 * @param {unknown} entries
 * @param {number} [now]
 * @returns {Promise<{kept: Array<PendingPromptEntry>, goneIds: Set<string>}>}
 */
async function reapPendingPromptsWithVerdictAsync(entries, now = Date.now()) {
  const kept = [];
  const goneIds = new Set();
  if (!Array.isArray(entries)) return { kept, goneIds };
  // Settle every judgment in parallel: each probe is bounded (memo /
  // in-flight dedup / probe timeout), and a hung probe can only delay
  // this one reap pass, never block the loop.
  const judgments = await Promise.all(
    entries.map(async (e) => {
      if (!isEntry(e)) return null;
      return { e, gone: await isPendingPromptOwnerGoneAsync(e) };
    }),
  );
  for (const j of judgments) {
    if (!j) continue;
    const { e, gone } = j;
    if (gone) goneIds.add(e.id);
    const at = Date.parse(e.submittedAt);
    if (Number.isFinite(at) && now - at > PENDING_PROMPT_TTL_MS) {
      continue; // past the TTL → reaped REGARDLESS of the owner verdict
      // (same tolerance-window ghost coverage as the sync variant).
    }
    kept.push(e);
  }
  return { kept, goneIds };
}

/**
 * Drop malformed entries + entries older than the TTL (regardless of
 * owner state — see PENDING_PROMPT_TTL_MS). Never throws.
 * @param {unknown} entries
 * @param {number} [now]
 * @returns {Array<PendingPromptEntry>}
 */
export function reapPendingPrompts(entries, now = Date.now()) {
  return reapPendingPromptsWithVerdict(entries, now).kept;
}

/**
 * Non-blocking twin of reapPendingPrompts (same kept-set semantics, async
 * verdict). @param {unknown} entries @param {number} [now]
 * @returns {Promise<Array<PendingPromptEntry>>}
 */
export async function reapPendingPromptsAsync(entries, now = Date.now()) {
  return (await reapPendingPromptsWithVerdictAsync(entries, now)).kept;
}

/**
 * Record that THIS process's prompt is held in preflight (queued or about
 * to queue on the global concurrency slot). MUST be awaited before the
 * slot wait begins — the point of the outbox is that the text is on disk
 * before the crash-loss window opens.
 *
 * One entry per pid: a process holds at most one in-flight preflight, so a
 * re-record for the same pid REPLACES the stale entry (defensive — a
 * previous record whose settle/abort clear failed must not accumulate).
 *
 * Never rejects: any failure (missing dir, malformed state, lock
 * exhaustion) → { ok: false } (the caller runs on; recovery is an
 * affordance, never a gate).
 * @param {{prompt: string, sessionFile?: string | null}} what
 * @returns {Promise<{ok: true, id: string} | {ok: false}>}
 */
export async function recordPendingPrompt({ prompt, sessionFile }) {
  const id = randomBytes(4).toString("hex");
  try {
    const res = await updateSettingsFile(
      pendingPromptStatePath(),
      async (doc) => {
        // Async reap under the lock: the recycled-pid probe is non-blocking
        // (updateSettingsFile settles an async mutate while the lock is
        // held, so the read-modify-write stays atomic).
        const entries = await reapPendingPromptsAsync(doc.entries);
        const entry = {
          id,
          pid: process.pid,
          prompt: typeof prompt === "string" ? prompt : "",
          sessionFile:
            typeof sessionFile === "string" && sessionFile ? sessionFile : null,
          submittedAt: new Date().toISOString(),
        };
        doc.entries = [...entries.filter((e) => e.pid !== process.pid), entry];
      },
    );
    // res.ok false = the writer REFUSED (malformed existing file — the
    // no-clobber fail-safe) or the lock failed: nothing was recorded.
    return res.ok ? { ok: true, id } : { ok: false };
  } catch {
    return { ok: false };
  }
}

/**
 * Clear one recorded prompt (run settled with the message persisted, or
 * preflight cancelled). No-op when the id is unknown (already cleared /
 * reaped). Never throws.
 * @param {string | null | undefined} id
 * @returns {Promise<void>}
 */
export async function clearPendingPrompt(id) {
  if (typeof id !== "string" || !id) return;
  try {
    await updateSettingsFile(
      pendingPromptStatePath(),
      // Annotated: without the type, the async inference widens
      // `return false` → `Promise<boolean>` (no contextual typing through
      // the `Promise<void | false>` union) and misses the skip-write
      // contract the writer's type encodes.
      /** @type {(doc: Record<string, unknown>) => Promise<void | false>} */
      (
        async (doc) => {
          // Async reap under the lock (see recordPendingPrompt).
          const entries = await reapPendingPromptsAsync(doc.entries);
          const remaining = entries.filter((e) => e.id !== id);
          if (remaining.length === entries.length) return false;
          doc.entries = remaining;
        }
      ),
    );
  } catch {
    // fail-safe: clearing must never throw (the reaper is the backstop)
  }
}

/**
 * Lock-free snapshot read of all entries (the rename-based atomic write in
 * updateSettingsFile guarantees a consistent read). Malformed / missing
 * file → []. Never throws. Callers wanting the crash-recovery subset use
 * lostPendingPrompts.
 * @returns {Array<PendingPromptEntry>}
 */
export function listPendingPrompts() {
  return reapPendingPrompts(readEntries());
}

/**
 * Non-blocking twin of listPendingPrompts (same kept-set semantics, async
 * verdict) — for the 1 Hz fleet path.
 * @returns {Promise<Array<PendingPromptEntry>>}
 */
export async function listPendingPromptsAsync() {
  return reapPendingPromptsAsync(readEntries());
}

/**
 * Entries whose owner is GONE (dead pid, or recycled pid — see ownerGone)
 * — the "lost while queued" set (recovery candidates / the webui fleet
 * view's lost-prompts list). Liveness rule lives here (single
 * implementation, same rule as the slot reaper). Uses the reaper's
 * ONE-PASS verdict (kept ∩ gone-owner) — no second liveness probe per
 * entry on top of the reap. Never throws.
 * @returns {Array<PendingPromptEntry>}
 */
export function lostPendingPrompts() {
  const { kept, goneIds } = reapPendingPromptsWithVerdict(readEntries());
  return kept.filter((e) => goneIds.has(e.id));
}

/**
 * Non-blocking twin of lostPendingPrompts — the "lost while queued" set
 * with the async (non-blocking) verdict: the 1 Hz webui fleet path's
 * source (consumed by buildFleetSnapshot) and what session-start recovery
 * uses (filtered by session file). Uses the reaper's ONE-PASS verdict
 * (kept ∩ gone-owner) — no second probe per entry on top of the reap.
 * Never rejects.
 * @returns {Promise<Array<PendingPromptEntry>>}
 */
export async function lostPendingPromptsAsync() {
  const { kept, goneIds } =
    await reapPendingPromptsWithVerdictAsync(readEntries());
  return kept.filter((e) => goneIds.has(e.id));
}
