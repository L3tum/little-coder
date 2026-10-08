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
// LOCATION: _shared/ must stay under .pi/extensions/ so jiti-loaded TS
// extensions can import it (same constraint as concurrency.mjs).
//
// SEE: plans/pending-prompt-outbox.md

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { getAgentDir } from "./little-coder-settings.mjs";
import { updateSettingsFile } from "./settings-write.mjs";
import { pidAlive } from "./concurrency.mjs";

/** State file name (sibling of settings.json in the agent dir). */
export const PENDING_PROMPT_STATE_FILE = "little-coder-pending-prompts.json";

/**
 * TTL for entries whose owner pid is DEAD: after this, the session is
 * considered abandoned and the entry is reaped (the file must stay bounded
 * for sessions nobody reopens). Live-pid entries are never TTL-reaped
 * (the owner clears them on settle/abort, or dies and starts the clock).
 * 7 days: long enough for a user to come back, bounded enough that a
 * machine with many crashed queued prompts never accumulates megabytes.
 */
export const PENDING_PROMPT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * One durable pending-prompt record.
 * @typedef {object} PendingPromptEntry
 * @property {string} id random entry id (clear target).
 * @property {number} pid owner process (the pi process holding the prompt
 *   in preflight). Liveness decides whether the entry is "in flight" (live
 *   — the owner will clear it) or "lost" (dead — recovery candidate).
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
 * Drop malformed entries + DEAD-pid entries older than the TTL. Live-pid
 * entries are always kept (the owner is responsible for clearing them;
 * reaping them would lose in-flight recovery data). Never throws.
 * @param {unknown} entries
 * @returns {Array<PendingPromptEntry>}
 */
export function reapPendingPrompts(entries, now = Date.now()) {
  if (!Array.isArray(entries)) return [];
  return entries.filter((e) => {
    if (!isEntry(e)) return false;
    if (pidAlive(e.pid)) return true;
    const at = Date.parse(e.submittedAt);
    return !(Number.isFinite(at) && now - at > PENDING_PROMPT_TTL_MS);
  });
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
    const res = await updateSettingsFile(pendingPromptStatePath(), (doc) => {
      const entries = reapPendingPrompts(doc.entries);
      const entry = {
        id,
        pid: process.pid,
        prompt: typeof prompt === "string" ? prompt : "",
        sessionFile:
          typeof sessionFile === "string" && sessionFile ? sessionFile : null,
        submittedAt: new Date().toISOString(),
      };
      doc.entries = [...entries.filter((e) => e.pid !== process.pid), entry];
    });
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
    await updateSettingsFile(pendingPromptStatePath(), (doc) => {
      const entries = reapPendingPrompts(doc.entries);
      const remaining = entries.filter((e) => e.id !== id);
      if (remaining.length === entries.length) return false;
      doc.entries = remaining;
    });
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
  try {
    const doc = JSON.parse(readFileSync(pendingPromptStatePath(), "utf-8"));
    return reapPendingPrompts(
      doc && Array.isArray(doc.entries) ? doc.entries : [],
    );
  } catch {
    return [];
  }
}

/**
 * Entries whose owner pid is DEAD — the "lost while queued" set (recovery
 * candidates / the webui fleet view's lost-prompts list). Liveness rule
 * lives here (single implementation, same rule as the slot reaper).
 * Never throws.
 * @returns {Array<PendingPromptEntry>}
 */
export function lostPendingPrompts() {
  return listPendingPrompts().filter((e) => !pidAlive(e.pid));
}
