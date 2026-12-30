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

import { lstatSync, readFileSync } from "node:fs";
import { lstat } from "node:fs/promises";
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
 * Fleet snapshots are rebuilt at 1 Hz. Keep their wire payload bounded while
 * the `{full: true}` recovery path still returns the complete prompt.
 */
export const PENDING_PROMPT_PREVIEW_CHARS = 4096;
export const PENDING_PROMPT_FLEET_MAX_PROMPTS = 256;
export const PENDING_PROMPT_FLEET_PREVIEW_CHARS = 256 * 1024;

// The parsed-outbox cache is shared by jiti's per-extension module copies.
// Large files are cached as previews only; full recovery re-reads them rather
// than retaining an 8 MiB (or larger) prompt graph in the cache forever.
const OUTBOX_CACHE_FULL_PROMPT_CHARS = 1024 * 1024;
// An explicit full-recovery request may retain one bounded complete graph so
// repeated recovery/list calls do not reparse it. The fleet's ordinary
// preview-only path still uses the smaller implicit cache limit above.
const OUTBOX_CACHE_FULL_PROMPT_CHARS_ON_FULL_REQUEST = 16 * 1024 * 1024;
const OUTBOX_CACHE_MAX_FULL_ENTRIES = 2000;
const OUTBOX_CACHE_MAX_PATHS = 32;
const OUTBOX_CACHE_GLOBAL_KEY = "__littleCoderPendingPromptOutboxCache";
const PENDING_PROMPT_TRUNCATION_SUFFIX =
  "\n… [preview truncated; reopen the session in the TUI for the full prompt]";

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

/**
 * Validate one entry object (reaping + callers).
 * @param {any} e
 * @returns {e is PendingPromptEntry}
 */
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
 * Freshness key for the atomic-rename state file. Include ctime and inode as
 * well as mtime/size: atomic replacement and same-size rewrites must not be
 * hidden by a coarse timestamp.
 * @param {string} path
 * @returns {string|null}
 */
function pendingPromptFreshnessKey(path) {
  try {
    const st = lstatSync(path);
    return `${st.mtimeMs}:${st.size}:${st.ctimeMs}:${st.ino}`;
  } catch {
    return null;
  }
}

/** Async freshness twin used by the fleet's non-blocking read path. */
async function pendingPromptFreshnessKeyAsync(path) {
  try {
    const st = await lstat(path);
    return `${st.mtimeMs}:${st.size}:${st.ctimeMs}:${st.ino}`;
  } catch {
    return null;
  }
}

function outboxCacheStore() {
  const g = globalThis;
  let store = g[OUTBOX_CACHE_GLOBAL_KEY];
  if (!(store instanceof Map)) {
    store = new Map();
    g[OUTBOX_CACHE_GLOBAL_KEY] = store;
  }
  return store;
}

function invalidatePendingPromptOutboxCache(path) {
  outboxCacheStore().delete(path);
}

function copyStringPrefix(text) {
  // V8 sliced strings can retain their parent's backing storage. Flatten the
  // small prefix so a 4 KiB preview does not keep an 8 MiB prompt alive.
  return text.split("").join("");
}

function previewPrompt(prompt) {
  if (prompt.length <= PENDING_PROMPT_PREVIEW_CHARS) return prompt;
  const keep = Math.max(
    0,
    PENDING_PROMPT_PREVIEW_CHARS - PENDING_PROMPT_TRUNCATION_SUFFIX.length,
  );
  return (
    copyStringPrefix(prompt.slice(0, keep)) + PENDING_PROMPT_TRUNCATION_SUFFIX
  );
}

/**
 * Build the bounded fleet/recovery-preview view. Metadata for at most the
 * fleet cap is retained, and the aggregate prompt budget prevents thousands
 * of large records from becoming an 8 MiB snapshot again.
 * @param {unknown[]} entries
 * @returns {Array<PendingPromptEntry>}
 */
function makePreviewEntries(entries) {
  const previews = [];
  let chars = 0;
  for (const entry of entries) {
    if (!isEntry(entry)) continue;
    let prompt = previewPrompt(entry.prompt);
    const remaining = PENDING_PROMPT_FLEET_PREVIEW_CHARS - chars;
    if (prompt.length > remaining) {
      prompt =
        remaining > 0 ? copyStringPrefix(prompt.slice(0, remaining)) : "";
    }
    previews.push(prompt === entry.prompt ? entry : { ...entry, prompt });
    chars += prompt.length;
  }
  return previews;
}

/** Apply the fleet's entry-count cap after liveness filtering. */
function boundFleetPreviewEntries(entries) {
  if (entries.length <= PENDING_PROMPT_FLEET_MAX_PROMPTS) return entries;
  return entries.slice(0, PENDING_PROMPT_FLEET_MAX_PROMPTS);
}

/** Whether the complete parsed entries are small enough to cache too. */
function canCacheFullEntries(entries, maxPromptChars) {
  if (entries.length > OUTBOX_CACHE_MAX_FULL_ENTRIES) return false;
  let chars = 0;
  for (const entry of entries) {
    if (!isEntry(entry)) continue;
    chars += entry.prompt.length;
    if (chars > maxPromptChars) return false;
  }
  return true;
}

function cachePut(path, key, fullEntries, previewEntries) {
  const cache = outboxCacheStore();
  cache.delete(path);
  cache.set(path, { key, fullEntries, previewEntries });
  while (cache.size > OUTBOX_CACHE_MAX_PATHS) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

/** Return a fresh cached view, or undefined on a miss. */
function cachedEntries(path, key, full) {
  const cache = outboxCacheStore();
  const hit = cache.get(path);
  if (!hit || hit.key !== key) return undefined;
  const cached = full ? hit.fullEntries : hit.previewEntries;
  if (!cached) return undefined;
  // Refresh the path LRU without copying the entry graph.
  cache.delete(path);
  cache.set(path, hit);
  return cached;
}

/** Cache a parsed document and return the requested view. */
function cacheParsedEntries(path, key, entries, full) {
  const previewEntries = makePreviewEntries(entries);
  const fullPromptChars = full
    ? OUTBOX_CACHE_FULL_PROMPT_CHARS_ON_FULL_REQUEST
    : OUTBOX_CACHE_FULL_PROMPT_CHARS;
  const fullEntries = canCacheFullEntries(entries, fullPromptChars)
    ? entries
    : null;
  cachePut(path, key, fullEntries, previewEntries);
  return full ? entries : previewEntries;
}

/**
 * Lock-free synchronous snapshot read. Unchanged files reuse the parsed
 * preview (and, for small outboxes, complete) entries instead of reparsing
 * the full JSON document. Malformed / missing file → []. Never throws.
 * @param {{full?: boolean}} [opts] full=true retains complete prompt text
 * @returns {unknown[]}
 */
function readEntries({ full = false } = {}) {
  const path = pendingPromptStatePath();
  const key = pendingPromptFreshnessKey(path);
  const cached = cachedEntries(path, key, full);
  if (cached) return cached;

  let entries;
  try {
    const doc = JSON.parse(readFileSync(path, "utf-8"));
    entries = doc && Array.isArray(doc.entries) ? doc.entries : [];
  } catch {
    outboxCacheStore().delete(path);
    return [];
  }
  return cacheParsedEntries(path, key, entries, full);
}

/**
 * Async twin of readEntries for the 1 Hz fleet path. Freshness checks use
 * fs/promises; cache hits avoid both the file read and the JSON parse.
 * @param {{full?: boolean}} [opts]
 * @returns {Promise<unknown[]>}
 */
async function readEntriesAsync({ full = false } = {}) {
  const path = pendingPromptStatePath();
  const key = await pendingPromptFreshnessKeyAsync(path);
  const cached = cachedEntries(path, key, full);
  if (cached) return cached;

  let entries;
  try {
    const doc = JSON.parse(readFileSync(path, "utf-8"));
    entries = doc && Array.isArray(doc.entries) ? doc.entries : [];
  } catch {
    outboxCacheStore().delete(path);
    return [];
  }
  return cacheParsedEntries(path, key, entries, full);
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
  let path;
  try {
    path = pendingPromptStatePath();
    const res = await updateSettingsFile(path, async (doc) => {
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
      // Reuse the reaper's fresh array instead of allocating filter +
      // spread copies of every durable prompt on each record.
      let writeIndex = 0;
      for (const existing of entries) {
        if (existing.pid === process.pid) continue;
        entries[writeIndex++] = existing;
      }
      entries.length = writeIndex;
      entries.push(entry);
      doc.entries = entries;
    });
    // res.ok false = the writer REFUSED (malformed existing file — the
    // no-clobber fail-safe) or the lock failed: nothing was recorded.
    return res.ok ? { ok: true, id } : { ok: false };
  } catch {
    return { ok: false };
  } finally {
    if (path) invalidatePendingPromptOutboxCache(path);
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
  let path;
  try {
    path = pendingPromptStatePath();
    await updateSettingsFile(
      path,
      // Annotated: without the type, the async inference widens
      // `return false` → `Promise<boolean>` (no contextual typing through
      // the `Promise<void | false>` union) and misses the skip-write
      // contract the writer's type encodes.
      /** @type {(doc: Record<string, unknown>) => Promise<void | false>} */
      (
        async (doc) => {
          // Async reap under the lock (see recordPendingPrompt).
          const entries = await reapPendingPromptsAsync(doc.entries);
          let writeIndex = 0;
          let removed = false;
          for (const existing of entries) {
            if (existing.id === id) {
              removed = true;
              continue;
            }
            entries[writeIndex++] = existing;
          }
          if (!removed) return false;
          entries.length = writeIndex;
          doc.entries = entries;
        }
      ),
    );
  } catch {
    // fail-safe: clearing must never throw (the reaper is the backstop)
  } finally {
    if (path) invalidatePendingPromptOutboxCache(path);
  }
}

/**
 * Lock-free snapshot read of all entries (the rename-based atomic write in
 * updateSettingsFile guarantees a consistent read). Malformed / missing
 * file → []. Never throws. Callers wanting the crash-recovery subset use
 * lostPendingPrompts. The default is the complete-list API; `{full:false}`
 * selects the bounded fleet preview.
 * @param {{full?: boolean}} [opts]
 * @returns {Array<PendingPromptEntry>}
 */
export function listPendingPrompts(opts = {}) {
  const full = opts?.full !== false;
  return reapPendingPrompts(readEntries({ full }));
}

/**
 * Non-blocking twin of listPendingPrompts (same kept-set semantics, async
 * verdict) — for the 1 Hz fleet path. The default remains the complete-list
 * API; pass `{full:false}` for the bounded fleet preview.
 * @param {{full?: boolean}} [opts]
 * @returns {Promise<Array<PendingPromptEntry>>}
 */
export async function listPendingPromptsAsync(opts = {}) {
  const full = opts?.full !== false;
  return reapPendingPromptsAsync(await readEntriesAsync({ full }));
}

/**
 * Entries whose owner is GONE (dead pid, or recycled pid — see ownerGone)
 * — the "lost while queued" set (recovery candidates / the webui fleet
 * view's lost-prompts list). Liveness rule lives here (single
 * implementation, same rule as the slot reaper). Uses the reaper's
 * ONE-PASS verdict (kept ∩ gone-owner) — no second liveness probe per
 * entry on top of the reap. Never throws. The default is the bounded fleet
 * preview; `{full:true}` returns complete prompts for TUI recovery.
 * @param {{full?: boolean}} [opts]
 * @returns {Array<PendingPromptEntry>}
 */
export function lostPendingPrompts(opts = {}) {
  const full = opts?.full === true;
  const { kept, goneIds } = reapPendingPromptsWithVerdict(
    readEntries({ full }),
  );
  const lost = kept.filter((e) => goneIds.has(e.id));
  return full ? lost : boundFleetPreviewEntries(lost);
}

/**
 * Non-blocking twin of lostPendingPrompts — the "lost while queued" set
 * with the async (non-blocking) verdict: the 1 Hz webui fleet path's
 * source (consumed by buildFleetSnapshot) and what session-start recovery
 * uses (filtered by session file). Uses the reaper's ONE-PASS verdict
 * (kept ∩ gone-owner) — no second probe per entry on top of the reap.
 * Never rejects. The default is the bounded fleet preview; `{full:true}`
 * returns complete prompts for TUI recovery.
 * @param {{full?: boolean}} [opts]
 * @returns {Promise<Array<PendingPromptEntry>>}
 */
export async function lostPendingPromptsAsync(opts = {}) {
  const full = opts?.full === true;
  const { kept, goneIds } = await reapPendingPromptsWithVerdictAsync(
    await readEntriesAsync({ full }),
  );
  const lost = kept.filter((e) => goneIds.has(e.id));
  return full ? lost : boundFleetPreviewEntries(lost);
}
