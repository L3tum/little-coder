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
// is awaited first in before_agent_start). Delivery (agent_settled) converts
// the active waiter to a persisted tombstone; cancellation removes it. The
// tombstone retains the request identity and complete-prompt hash for bounded
// transcript-occurrence accounting. Entries whose owner pid is DEAD are the
// recovery candidates: the next pi process that opens the SAME session file
// (the extension's session_start handler) reserves tombstone occurrences,
// dedupes active entries against the remaining transcript multiset, and
// restores the text to the TUI editor
// (restore-to-editor — never auto-resubmit, decided UX). The webui fleet
// view surfaces unrecovered entries (lostPendingPrompts, consumed by
// buildFleetSnapshot) so an operator can read them even when no TUI reopens
// the session.
//
// Design mirrors concurrency.mjs: one shared JSON state file in the agent
// dir. Record/clear probes a lock-free snapshot with bounded batches first,
// then performs the read-reap-clear cycle under the SAME proper-lockfile
// writer (updateSettingsFile — sidecar <state file>.lock, independent of
// settings.json.lock). Dead-pid + TTL reaping remains fail-safe (every op
// never rejects; a failure forfeits the recovery affordance, never blocks
// the session).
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
// with the NON-BLOCKING batch probe, so the 1 Hz webui fleet path never blocks
// the event loop. Record/clear applies those pre-lock verdicts inside a
// synchronous locked mutate; no child process is spawned while the lock is
// held.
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
import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { getAgentDir } from "./little-coder-settings.mjs";
import { updateSettingsFile } from "./settings-write.mjs";
import {
  pidAlive,
  pidStartedAfter,
  pidStartedAfterAsync,
  pidStartedAfterBatch,
  pidStartedAfterBatchAsync,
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

/**
 * Durable, machine-wide outbox limits. These are deliberately larger than
 * the fleet preview budgets: recovery still needs complete prompts, while a
 * corrupt or pathological writer cannot grow the JSON document without
 * bound. The per-prompt limit is also a byte limit (not a JS string-length
 * limit), so multibyte prompts cannot bypass it.
 */
export const PENDING_PROMPT_MAX_ENTRIES = 2000;
export const PENDING_PROMPT_MAX_BYTES = 16 * 1024 * 1024;
export const PENDING_PROMPT_MAX_PROMPT_BYTES = 8 * 1024 * 1024;

// Compatibility aliases with explicit names for callers that prefer to
// distinguish the document budget from the per-entry budget.
export const PENDING_PROMPT_MAX_ENTRY_COUNT = PENDING_PROMPT_MAX_ENTRIES;
export const PENDING_PROMPT_MAX_DOCUMENT_BYTES = PENDING_PROMPT_MAX_BYTES;

const PENDING_PROMPT_TRUNCATION_SUFFIX =
  "\n… [preview truncated; reopen the session in the TUI for the full prompt]";
const PENDING_PROMPT_DURABLE_TRUNCATION_SUFFIX =
  "\n… [prompt truncated to fit the durable pending-prompt outbox]";

// The parsed-outbox cache is shared by jiti's per-extension module copies.
// A normalized document is bounded by the durable budgets above, so retaining
// its complete entry graph is bounded too. In particular, a preview request
// does not force a later full-recovery request to parse the same JSON again.
const OUTBOX_CACHE_MAX_PATHS = 32;
const OUTBOX_CACHE_MAX_TOTAL_BYTES = 64 * 1024 * 1024;
const OUTBOX_CACHE_GLOBAL_KEY = "__littleCoderPendingPromptOutboxCache";

/**
 * One durable pending-prompt record.
 * @typedef {object} PendingPromptEntry
 * @property {string} id entry id / clear target (stable request identity
 *   when a requestId/key is supplied, otherwise random).
 * @property {number} pid owner process (the pi process holding the prompt
 *   in preflight). Owner liveness (dead pid, or recycled pid — current
 *   holder started after this entry was recorded) decides whether the
 *   entry is "in flight" (the owner will clear it) or "lost" (recovery
 *   candidate).
 * @property {string} prompt the raw user prompt text (after expansion —
 *   exactly what the run would have sent; images are NOT persisted, the
 *   text is the recoverable payload). May be empty for metadata-only
 *   reservation tombstones, which retain promptHash instead.
 * @property {string|null} sessionFile the owner session's JSONL file (the
 *   recovery matcher: only the process reopening THAT file sees the entry).
 *   null when the owner has no file-backed session (in-memory session —
 *   unrecoverable by design, recorded for fleet visibility only).
 * @property {string} submittedAt ISO timestamp (display + TTL).
 * @property {string} [key] stable prompt/session or request identity used
 *   for replacement; absent on legacy records.
 * @property {string} [requestId] stable identity of one queued request.
 * @property {boolean} [promptTruncated] true when the durable payload was
 *   bounded and carries an explicit truncation suffix.
 * @property {boolean} [persisted] true for a durable tombstone: this request
 *   already produced a transcript occurrence and is not an active waiter.
 * @property {string} [persistedAt] ISO timestamp for the tombstone TTL.
 * @property {string} [promptHash] SHA-256 of the complete prompt, retained
 *   when the durable payload is truncated.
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
    typeof e.submittedAt === "string" &&
    (e.key === undefined || typeof e.key === "string") &&
    (e.requestId === undefined || typeof e.requestId === "string") &&
    (e.promptTruncated === undefined ||
      typeof e.promptTruncated === "boolean") &&
    (e.persisted === undefined || typeof e.persisted === "boolean") &&
    (e.persistedAt === undefined || typeof e.persistedAt === "string") &&
    (e.promptHash === undefined || typeof e.promptHash === "string")
  );
}

function hashPrompt(prompt) {
  return createHash("sha256").update(prompt, "utf8").digest("hex");
}

/** A persisted tombstone reserves one transcript occurrence for its request. */
function isPersistedEntry(entry) {
  return entry.persisted === true || typeof entry.persistedAt === "string";
}

function durableSessionFile(sessionFile) {
  return typeof sessionFile === "string" && sessionFile ? sessionFile : null;
}

/** Stable replacement identity for one queued request. */
function pendingPromptIdentity(prompt, sessionFile, requestId) {
  if (typeof requestId === "string" && requestId) {
    return JSON.stringify(["request", requestId]);
  }
  // JSON encoding avoids delimiter collisions in paths or prompt text.
  return JSON.stringify([
    "prompt",
    durableSessionFile(sessionFile),
    typeof prompt === "string" ? prompt : "",
  ]);
}

function entryIdentity(entry) {
  if (typeof entry.requestId === "string" && entry.requestId) {
    return pendingPromptIdentity(
      entry.prompt,
      entry.sessionFile,
      entry.requestId,
    );
  }
  if (typeof entry.key === "string" && entry.key) return entry.key;
  // Legacy records predate key/requestId. Derive the same fallback identity
  // so re-recording an old prompt/session replaces the current owner's
  // record without a migration.
  return pendingPromptIdentity(entry.prompt, entry.sessionFile, null);
}

// The concurrency recovery ledger uses this same request/session identity.
// Keep it identical so a metadata-only reservation and an active retry refer
// to one occurrence rather than two.
function reservationKey(entry) {
  return JSON.stringify([entry.sessionFile ?? "", entry.requestId || entry.id]);
}

/**
 * Convert a dropped tombstone to bounded occurrence metadata. The prompt
 * payload is deliberately not retained: promptHash is sufficient for
 * transcript dedupe, and the document's byte cap remains authoritative.
 */
function reservationFromEntry(entry) {
  return {
    id: entry.id,
    pid: entry.pid,
    prompt: "",
    promptHash: entry.promptHash ?? hashPrompt(entry.prompt),
    sessionFile: durableSessionFile(entry.sessionFile),
    submittedAt: entry.submittedAt,
    // Preserve the replacement identity even for legacy records whose key
    // was absent and whose original prompt is no longer stored here.
    key:
      typeof entry.key === "string" && entry.key
        ? entry.key
        : entryIdentity(entry),
    ...(typeof entry.requestId === "string"
      ? { requestId: entry.requestId }
      : {}),
    persisted: true,
    // Match the reaper's legacy fallback: without persistedAt, the
    // tombstone's submittedAt starts its bounded recovery TTL.
    persistedAt:
      typeof entry.persistedAt === "string"
        ? entry.persistedAt
        : entry.submittedAt,
  };
}

function reservationIsFresh(entry, now) {
  const persistedAt = Date.parse(entry.persistedAt ?? "");
  const submittedAt = Date.parse(entry.submittedAt);
  const at = Number.isFinite(persistedAt) ? persistedAt : submittedAt;
  const ttlAt = Number.isFinite(at) ? at : submittedAt;
  return !(Number.isFinite(ttlAt) && now - ttlAt > PENDING_PROMPT_TTL_MS);
}

/** Normalize, dedupe, TTL-filter, and bound reservation metadata. */
function normalizeReservations(input, now, maximum) {
  const byKey = new Map();
  if (Array.isArray(input)) {
    for (const value of input) {
      if (!isEntry(value) || !isPersistedEntry(value)) continue;
      const reservation = reservationFromEntry(value);
      if (!reservationIsFresh(reservation, now)) continue;
      byKey.set(reservationKey(reservation), reservation);
    }
  }
  const reservations = [...byKey.values()].sort((a, b) =>
    a.submittedAt.localeCompare(b.submittedAt),
  );
  return Number.isFinite(maximum)
    ? reservations.slice(reservations.length - maximum)
    : reservations;
}

function budgetValue(value, fallback, hardMaximum) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return fallback;
  }
  return Math.min(hardMaximum, Math.floor(value));
}

function emptyOverflow() {
  return { droppedEntries: 0, truncatedPrompts: 0, droppedBytes: 0 };
}

function readOverflowDetails(value) {
  const out = emptyOverflow();
  if (!value || typeof value !== "object") return out;
  for (const key of Object.keys(out)) {
    const n = value[key];
    if (typeof n === "number" && Number.isFinite(n) && n > 0) {
      out[key] = Math.floor(n);
    }
  }
  return out;
}

function addOverflow(a, b) {
  return {
    droppedEntries: a.droppedEntries + b.droppedEntries,
    truncatedPrompts: a.truncatedPrompts + b.truncatedPrompts,
    droppedBytes: a.droppedBytes + b.droppedBytes,
  };
}

function hasOverflow(value) {
  return value.droppedEntries > 0 || value.truncatedPrompts > 0;
}

/** A UTF-8-safe prefix, flattened so it does not retain the source string. */
function utf8Prefix(text, maxBytes) {
  if (maxBytes <= 0) return "";
  const bytes = Buffer.from(text, "utf8").subarray(0, maxBytes);
  if (bytes.length === 0) return "";

  // Buffer.from(text) is valid UTF-8. Find the final code point at the
  // cutoff; if its sequence is incomplete, decode only through the preceding
  // complete code point. Decoding and then stripping every trailing U+FFFD
  // would incorrectly delete legitimate replacement characters already in
  // the prefix.
  let lead = bytes.length - 1;
  while (lead > 0 && (bytes[lead] & 0xc0) === 0x80 && bytes.length - lead < 4) {
    lead--;
  }
  const first = bytes[lead];
  const sequenceBytes =
    first <= 0x7f ? 1 : first <= 0xdf ? 2 : first <= 0xef ? 3 : 4;
  const completeBytes =
    bytes.length - lead < sequenceBytes ? lead : bytes.length;
  return copyStringPrefix(bytes.subarray(0, completeBytes).toString("utf8"));
}

function truncateDurablePrompt(prompt, maxBytes) {
  if (Buffer.byteLength(prompt, "utf8") <= maxBytes) {
    return { prompt, truncated: false };
  }
  const suffixBytes = Buffer.byteLength(
    PENDING_PROMPT_DURABLE_TRUNCATION_SUFFIX,
    "utf8",
  );
  if (maxBytes <= suffixBytes) {
    // Tiny budgets are useful to embedders/tests; the overflow metadata is
    // still explicit even when there is no room for the human-readable marker.
    return { prompt: utf8Prefix(prompt, maxBytes), truncated: true };
  }
  return {
    prompt:
      utf8Prefix(prompt, maxBytes - suffixBytes) +
      PENDING_PROMPT_DURABLE_TRUNCATION_SUFFIX,
    truncated: true,
  };
}

function durableDocumentBytes(doc) {
  // atomicWriteJson uses two-space JSON plus a trailing newline. Measure the
  // exact representation that will be written, not just its compact form.
  return Buffer.byteLength(JSON.stringify(doc, null, 2) + "\n", "utf8");
}

function prettyEntrySize(entry) {
  const pretty = JSON.stringify(entry, null, 2);
  let newlines = 0;
  for (let i = 0; i < pretty.length; i++) {
    if (pretty.charCodeAt(i) === 10) newlines++;
  }
  // An array element is indented four spaces beyond a standalone
  // JSON.stringify(entry, null, 2): its opening brace and every newline.
  return Buffer.byteLength(pretty, "utf8") + newlines * 4 + 4;
}

function makeDurableDocument(
  source,
  entries,
  budgets,
  overflow,
  payloadBytes,
  reservations,
) {
  if (payloadBytes === undefined) {
    payloadBytes = Buffer.byteLength(JSON.stringify(entries), "utf8");
  }
  const overflowed = hasOverflow(overflow);
  const doc = {
    ...source,
    entries,
    maxEntries: budgets.maxEntries,
    maxBytes: budgets.maxBytes,
    maxPromptBytes: budgets.maxPromptBytes,
    // Payload bytes exclude the small document metadata wrapper. The final
    // whole-document size is checked separately by normalizeDurableDocument.
    bytes: payloadBytes,
    overflow: overflowed,
    overflowDetails: overflowed ? { ...overflow } : null,
  };
  if (reservations.length > 0) doc.reservations = reservations;
  else delete doc.reservations;
  return doc;
}

/**
 * Normalize a durable document in place. New records are appended, so when a
 * global budget overflows we retain the newest active waiters first;
 * tombstones fill only the remaining space and are explicitly counted when
 * dropped. A dropped tombstone leaves a bounded, hash-only occurrence
 * reservation in `reservations`; it is excluded from fleet previews but is
 * returned by the full recovery view. Prompt truncation is also recorded on
 * the entry and in overflowDetails; neither case is a silent data loss.
 *
 * Budgets already present in a document may be lowered by an embedder, but
 * are clamped to the hard global maxima. Legacy {entries:[...]} documents
 * need no migration and receive the defaults on the next write.
 */
function normalizeDurableDocument(doc, inputEntries) {
  const source = doc && typeof doc === "object" ? doc : {};
  const budgets = {
    maxEntries: budgetValue(
      source.maxEntries,
      PENDING_PROMPT_MAX_ENTRIES,
      PENDING_PROMPT_MAX_ENTRIES,
    ),
    maxBytes: budgetValue(
      source.maxBytes,
      PENDING_PROMPT_MAX_BYTES,
      PENDING_PROMPT_MAX_BYTES,
    ),
    maxPromptBytes: budgetValue(
      source.maxPromptBytes,
      PENDING_PROMPT_MAX_PROMPT_BYTES,
      PENDING_PROMPT_MAX_PROMPT_BYTES,
    ),
  };
  const previousOverflow = readOverflowDetails(source.overflowDetails);
  const validEntries = Array.isArray(inputEntries)
    ? inputEntries.filter(isEntry)
    : [];
  const now = Date.now();
  const existingReservations = normalizeReservations(
    source.reservations,
    now,
    Infinity,
  );
  // Suffix retention below is the byte/count overflow policy. Put bounded
  // tombstones before active waiters so active prompts win that suffix;
  // within each class the original submission order is preserved.
  let entries = [
    ...validEntries.filter(isPersistedEntry),
    ...validEntries.filter((entry) => !isPersistedEntry(entry)),
  ];
  let truncatedPrompts = 0;
  entries = entries.map((entry) => {
    const truncated = truncateDurablePrompt(
      entry.prompt,
      budgets.maxPromptBytes,
    );
    if (!truncated.truncated) return entry;
    truncatedPrompts++;
    const legacyKey =
      !entry.requestId && (typeof entry.key !== "string" || !entry.key)
        ? pendingPromptIdentity(entry.prompt, entry.sessionFile, null)
        : entry.key;
    return {
      ...entry,
      prompt: truncated.prompt,
      promptTruncated: true,
      // Legacy records did not carry a hash. Compute it from the original
      // full payload before replacing that payload with its bounded prefix.
      promptHash: entry.promptHash ?? hashPrompt(entry.prompt),
      // Keep the legacy replacement identity anchored to the full payload too.
      ...(legacyKey ? { key: legacyKey } : {}),
    };
  });

  let droppedEntries = 0;
  let droppedBytes = 0;
  let dropped = [];
  if (entries.length > budgets.maxEntries) {
    const remove = entries.length - budgets.maxEntries;
    dropped = entries.splice(0, remove);
    droppedEntries = remove;
    for (const entry of dropped) {
      droppedBytes += Buffer.byteLength(JSON.stringify(entry), "utf8");
    }
  }

  const entrySizes = entries.map((entry) =>
    Buffer.byteLength(JSON.stringify(entry), "utf8"),
  );
  const prefixSizes = [0];
  for (const size of entrySizes) prefixSizes.push(prefixSizes.at(-1) + size);
  const prettyPrefixSizes = [0];
  for (const entry of entries) {
    prettyPrefixSizes.push(prettyPrefixSizes.at(-1) + prettyEntrySize(entry));
  }

  const forCount = (count) => {
    const candidate = entries.slice(entries.length - count);
    const removed = entries.length - count;
    const retainedTombstones = new Set(
      candidate.filter(isPersistedEntry).map(reservationKey),
    );
    // A tombstone removed by either the count or byte suffix policy leaves
    // its occurrence reservation behind. Existing reservations are merged
    // here as well, so repeated normalization cannot lose or duplicate one.
    const reservations = normalizeReservations(
      [
        ...existingReservations,
        ...[...dropped, ...entries.slice(0, removed)]
          .filter(isPersistedEntry)
          .map(reservationFromEntry),
      ],
      now,
      Infinity,
    ).filter((entry) => !retainedTombstones.has(reservationKey(entry)));
    const boundedReservations = reservations.slice(
      reservations.length - budgets.maxEntries,
    );
    const currentOverflow = {
      droppedEntries: droppedEntries + removed,
      truncatedPrompts,
      droppedBytes: droppedBytes + prefixSizes[removed],
    };
    const totalOverflow = addOverflow(previousOverflow, currentOverflow);
    const payloadBytes =
      prefixSizes[entries.length] -
      prefixSizes[removed] +
      Math.max(0, count - 1);
    const doc = makeDurableDocument(
      source,
      candidate,
      budgets,
      totalOverflow,
      payloadBytes,
      boundedReservations,
    );
    // Measure the metadata wrapper with an EMPTY entries array. The exact
    // pretty-printed size of a non-empty array is the wrapper plus the
    // precomputed element sizes and array punctuation/indentation.
    const emptyDoc = makeDurableDocument(
      source,
      [],
      budgets,
      totalOverflow,
      payloadBytes,
      boundedReservations,
    );
    const prettyBytes =
      prettyPrefixSizes[entries.length] - prettyPrefixSizes[removed];
    const estimatedBytes =
      durableDocumentBytes(emptyDoc) +
      (count > 0 ? prettyBytes + count * 2 + 2 : 0);
    return {
      doc,
      currentOverflow,
      totalOverflow,
      estimatedBytes,
      reservations: boundedReservations,
    };
  };

  // Find the largest newest suffix that fits the whole JSON document. The
  // byte count field is recomputed for every candidate, so its decimal width
  // cannot make the final document cross the budget.
  let best = forCount(0);
  let low = 0;
  let high = entries.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    const candidate = forCount(mid);
    if (candidate.estimatedBytes <= budgets.maxBytes) {
      best = candidate;
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  // If the estimate rejected the full set, check it once exactly; this keeps
  // the retained suffix maximal without repeated full-document stringifies
  // during the binary search.
  let bestBytes;
  if (best.doc.entries.length < entries.length) {
    const full = forCount(entries.length);
    const fullBytes = durableDocumentBytes(full.doc);
    if (fullBytes <= budgets.maxBytes) {
      best = full;
      bestBytes = fullBytes;
    }
  }
  if (bestBytes === undefined) bestBytes = durableDocumentBytes(best.doc);
  // Be defensive about a non-monotonic metadata width or a hostile custom
  // budget: never write an over-budget non-empty document.
  while (best.doc.entries.length > 0 && bestBytes > budgets.maxBytes) {
    best = forCount(best.doc.entries.length - 1);
    bestBytes = durableDocumentBytes(best.doc);
  }

  if (bestBytes > budgets.maxBytes) {
    // Even the metadata wrapper cannot fit a tiny custom budget. Keep a valid
    // empty document rather than writing an unbounded or malformed one.
    for (const key of [
      "maxEntries",
      "maxBytes",
      "maxPromptBytes",
      "bytes",
      "overflowDetails",
      "reservations",
    ]) {
      delete source[key];
    }
    source.entries = [];
    source.overflow = true;
    best = {
      doc: source,
      currentOverflow: {
        droppedEntries: droppedEntries + entries.length,
        truncatedPrompts,
        droppedBytes: droppedBytes + prefixSizes[entries.length],
      },
      totalOverflow: addOverflow(previousOverflow, {
        droppedEntries: droppedEntries + entries.length,
        truncatedPrompts,
        droppedBytes: droppedBytes + prefixSizes[entries.length],
      }),
      reservations: [],
    };
    bestBytes = durableDocumentBytes(best.doc);
  }

  Object.assign(doc, best.doc);
  return {
    doc,
    entries: best.doc.entries,
    reservations: best.reservations ?? [],
    overflow: best.currentOverflow,
    fits: bestBytes <= budgets.maxBytes,
  };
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
    if (!isEntry(entry) || isPersistedEntry(entry)) continue;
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

function cachePut(path, key, fullEntries, previewEntries) {
  const cache = outboxCacheStore();
  const bytes = Buffer.byteLength(JSON.stringify(fullEntries), "utf8");
  cache.delete(path);
  cache.set(path, { key, fullEntries, previewEntries, bytes });
  let totalBytes = 0;
  for (const hit of cache.values()) totalBytes += hit.bytes || 0;
  while (
    cache.size > 0 &&
    (cache.size > OUTBOX_CACHE_MAX_PATHS ||
      totalBytes > OUTBOX_CACHE_MAX_TOTAL_BYTES)
  ) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    const hit = cache.get(oldest);
    totalBytes -= hit?.bytes || 0;
    cache.delete(oldest);
  }
}

/** Return a fresh cached view, or undefined on a miss. */
function cachedEntries(path, key, full) {
  const cache = outboxCacheStore();
  const hit = cache.get(path);
  if (!hit || hit.key !== key) return undefined;
  // `entries` is accepted as a compatibility fallback for cache entries
  // created by an older module instance in the same process.
  const cached = full ? (hit.fullEntries ?? hit.entries) : hit.previewEntries;
  if (!cached) return undefined;
  // Refresh the path LRU without copying the entry graph.
  cache.delete(path);
  cache.set(path, hit);
  return cached;
}

/** Cache a normalized document and return the requested view. */
function cacheParsedEntries(path, key, entries, full) {
  const previewEntries = makePreviewEntries(entries);
  // Normalization has already applied the durable entry/byte budgets. Keep
  // both views from this one parse: a full-request cache miss must not cause
  // another read of the same unchanged document.
  cachePut(path, key, entries, previewEntries);
  return full ? entries : previewEntries;
}

/** Full recovery views include metadata-only reservations from evicted tombstones. */
function withReservations(normalized) {
  const entries = [...normalized.entries];
  const retainedTombstones = new Set(
    entries.filter(isPersistedEntry).map(reservationKey),
  );
  for (const reservation of normalized.reservations) {
    if (!retainedTombstones.has(reservationKey(reservation))) {
      entries.push(reservation);
    }
  }
  return entries;
}

/**
 * Lock-free synchronous snapshot read. Unchanged files reuse the parsed
 * preview (and, for small outboxes, complete) entries instead of reparsing
 * the full JSON document. Malformed / missing file → [] until a machine-state
 * writer repairs it. Never throws.
 * @param {{full?: boolean}} [opts] full=true retains complete prompt text
 * @returns {unknown[]}
 */
function readEntries({ full = false } = {}) {
  const path = pendingPromptStatePath();
  const key = pendingPromptFreshnessKey(path);
  const cached = cachedEntries(path, key, full);
  if (cached) return cached;

  try {
    const doc = JSON.parse(readFileSync(path, "utf-8"));
    const rawEntries = doc && Array.isArray(doc.entries) ? doc.entries : [];
    const source =
      doc && typeof doc === "object" && !Array.isArray(doc)
        ? doc
        : { entries: rawEntries };
    const normalized = normalizeDurableDocument(source, rawEntries);
    return cacheParsedEntries(path, key, withReservations(normalized), full);
  } catch {
    // Cache malformed/missing snapshots too. A later writer invalidates the
    // path explicitly; an external atomic rewrite changes the freshness key.
    cachePut(path, key, [], []);
    return [];
  }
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

  try {
    const doc = JSON.parse(await readFile(path, "utf8"));
    const rawEntries = doc && Array.isArray(doc.entries) ? doc.entries : [];
    const source =
      doc && typeof doc === "object" && !Array.isArray(doc)
        ? doc
        : { entries: rawEntries };
    const normalized = normalizeDurableDocument(source, rawEntries);
    return cacheParsedEntries(path, key, withReservations(normalized), full);
  } catch {
    cachePut(path, key, [], []);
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
 * pre-lock reaper's bounded batch. Shares the probe memo (and in-flight
 * dedup) with the sync variant, so a verdict the pre-lock reaper just paid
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
 * structurally impossible). Batch passes dedupe raw probes by pid too.
 * Never throws.
 * @param {unknown} entries
 * @param {number} [now]
 * @returns {{kept: Array<PendingPromptEntry>, goneIds: Set<string>}}
 */
function pendingPromptEntryKey(e) {
  return JSON.stringify([
    e.id,
    e.pid,
    e.submittedAt,
    e.key ?? "",
    e.requestId ?? "",
    e.persisted === true,
    e.persistedAt ?? "",
  ]);
}

/** Build identity-keyed verdicts from one synchronous batch probe pass. */
function pendingPromptVerdictsSync(entries) {
  const valid = Array.isArray(entries) ? entries.filter(isEntry) : [];
  const alive = valid.map((e) => pidAlive(e.pid));
  let recycled = [];
  try {
    recycled = pidStartedAfterBatch(
      valid.map((e) => ({ pid: e.pid, sinceMs: Date.parse(e.submittedAt) })),
    );
  } catch {
    // The batch API is fail-safe; retain liveness-only behavior on a miss.
  }
  const verdicts = new Map();
  for (let index = 0; index < valid.length; index++) {
    verdicts.set(
      pendingPromptEntryKey(valid[index]),
      !alive[index] || recycled[index] === true,
    );
  }
  return verdicts;
}

/** Async twin; all probes complete before a caller takes a settings lock. */
async function pendingPromptVerdictsAsync(entries) {
  const valid = Array.isArray(entries) ? entries.filter(isEntry) : [];
  const alive = valid.map((e) => pidAlive(e.pid));
  let recycled = [];
  try {
    recycled = await pidStartedAfterBatchAsync(
      valid.map((e) => ({ pid: e.pid, sinceMs: Date.parse(e.submittedAt) })),
    );
  } catch {
    // Unknown recycled-pid verdicts are retained by the locked reaper.
  }
  const verdicts = new Map();
  for (let index = 0; index < valid.length; index++) {
    verdicts.set(
      pendingPromptEntryKey(valid[index]),
      !alive[index] || recycled[index] === true,
    );
  }
  return verdicts;
}

/**
 * Apply precomputed verdicts to a FRESH locked document. A verdict is used
 * only when id + pid + submittedAt still match. Entries added or changed
 * after the pre-lock probe are retained unless cheap pidAlive/TTL proves
 * them gone; this is the recovery-safe two-phase RMW boundary.
 * @param {unknown} entries
 * @param {Map<string, boolean>} verdicts
 * @param {number} [now]
 * @returns {{kept: Array<PendingPromptEntry>, goneIds: Set<string>}}
 */
function reapPendingPromptsWithVerdicts(entries, verdicts, now = Date.now()) {
  const kept = [];
  const goneIds = new Set();
  if (!Array.isArray(entries)) return { kept, goneIds };
  for (const e of entries) {
    if (!isEntry(e)) continue;
    // Recheck cheap liveness under the lock even when the preprobe said
    // alive. No child process is spawned in this locked pass.
    const gone =
      !pidAlive(e.pid) || verdicts.get(pendingPromptEntryKey(e)) === true;
    if (gone) goneIds.add(e.id);
    // Active waiters age from submission. A tombstone represents a delivery
    // that may happen long after a long queue wait, so its TTL starts at the
    // persisted transition (falling back to submittedAt for legacy tombstones).
    const at =
      isPersistedEntry(e) && typeof e.persistedAt === "string"
        ? Date.parse(e.persistedAt)
        : Date.parse(e.submittedAt);
    const fallbackAt = Date.parse(e.submittedAt);
    const ttlAt = Number.isFinite(at) ? at : fallbackAt;
    if (Number.isFinite(ttlAt) && now - ttlAt > PENDING_PROMPT_TTL_MS) {
      continue; // past the TTL → reaped REGARDLESS of the owner verdict
    }
    kept.push(e);
  }
  return { kept, goneIds };
}

/** Reap a lock-free snapshot using one bounded sync batch. */
function reapPendingPromptsWithVerdict(entries, now = Date.now()) {
  return reapPendingPromptsWithVerdicts(
    entries,
    pendingPromptVerdictsSync(entries),
    now,
  );
}

/** Non-blocking twin using one bounded async batch, outside any lock. */
async function reapPendingPromptsWithVerdictAsync(entries, now = Date.now()) {
  return reapPendingPromptsWithVerdicts(
    entries,
    await pendingPromptVerdictsAsync(entries),
    now,
  );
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
 * Replacement is keyed by request identity, or by prompt/session for legacy
 * callers. Several prompts queued by ONE process (and therefore sharing a
 * pid) remain independent durable waiters. A supplied requestId/id/key makes
 * retries idempotent; without one, the prompt/session pair is the fallback
 * identity, restricted to the recording pid. New extension callers pass a
 * unique requestId for every request.
 *
 * The document has global entry and UTF-8 byte budgets. Overflow retains the
 * newest waiters, counts dropped records, and marks truncated prompt payloads
 * explicitly. Malformed machine state is repaired from its recoverable JSON
 * prefix, retaining live entries where possible. Never rejects: lock/write
 * failure → { ok: false } (the caller runs on; recovery is an affordance,
 * never a gate).
 * @param {{prompt: string, sessionFile?: string | null, requestId?: string, key?: string, id?: string}} what
 * @returns {Promise<{ok: true, id: string, overflow?: true, overflowDetails?: {droppedEntries: number, truncatedPrompts: number, droppedBytes: number}} | {ok: false}>}
 */
export async function recordPendingPrompt(opts = {}) {
  const { prompt, sessionFile, requestId, key, id: suppliedId } = opts ?? {};
  const requestIdentity =
    typeof requestId === "string" && requestId
      ? requestId
      : typeof key === "string" && key
        ? key
        : typeof suppliedId === "string" && suppliedId
          ? suppliedId
          : null;
  let id =
    typeof suppliedId === "string" && suppliedId
      ? suppliedId
      : (requestIdentity ?? randomBytes(8).toString("hex"));
  const identity = pendingPromptIdentity(prompt, sessionFile, requestIdentity);
  const fallbackIdentity = pendingPromptIdentity(prompt, sessionFile, null);
  let path;
  try {
    path = pendingPromptStatePath();
    // Probe a lock-free full snapshot first (including tombstones). The
    // locked mutate re-reads the real document and applies only
    // identity-matching verdicts, so a concurrent record/clear cannot be
    // overwritten by this preprobe.
    const verdicts = await pendingPromptVerdictsAsync(
      readEntries({ full: true }),
    );
    let recordedOverflow = emptyOverflow();
    let recorded = false;
    let retryTombstone = null;
    const res = await updateSettingsFile(
      path,
      (doc) => {
        const entries = reapPendingPromptsWithVerdicts(
          doc.entries,
          verdicts,
        ).kept;
        const reservations = reapPendingPromptsWithVerdicts(
          doc.reservations,
          verdicts,
        ).kept;
        const entry = {
          id,
          pid: process.pid,
          prompt: typeof prompt === "string" ? prompt : "",
          promptHash: hashPrompt(typeof prompt === "string" ? prompt : ""),
          sessionFile: durableSessionFile(sessionFile),
          submittedAt: new Date().toISOString(),
          key: identity,
        };
        if (requestIdentity) entry.requestId = requestIdentity;

        // An evicted tombstone is still the durable retry target. Do not
        // resurrect it as an active waiter merely because its full entry was
        // evicted from the bounded entries array.
        const retryReservation = reservations.find(
          (reserved) =>
            reserved.id === id ||
            (entryIdentity(reserved) === identity &&
              (requestIdentity !== null || reserved.pid === process.pid)),
        );
        if (retryReservation) retryTombstone = retryReservation;

        const retained = [];
        for (const existing of entries) {
          const existingIdentity = entryIdentity(existing);
          // A fallback identity without a request id is only unambiguous
          // within its owning process. Exact request ids remain global.
          const sameRequest =
            existing.id === id ||
            (existingIdentity === identity &&
              (requestIdentity !== null || existing.pid === process.pid));
          // Migrate only the current owner's legacy prompt/session record.
          // Another live pid may have queued the same text independently.
          // Records that already have their own requestId are never collapsed
          // merely because their text matches.
          const sameLegacyFallback =
            !isPersistedEntry(existing) &&
            existing.pid === process.pid &&
            !existing.requestId &&
            pendingPromptIdentity(
              existing.prompt,
              existing.sessionFile,
              null,
            ) === fallbackIdentity;
          if (sameRequest && isPersistedEntry(existing)) {
            // A retry of an already persisted request must not resurrect an
            // active waiter or forget the occurrence reserved by its
            // tombstone. Keep the original request identity and clear id.
            retryTombstone = existing;
            retained.push(existing);
            continue;
          }
          if (!sameRequest && !sameLegacyFallback) retained.push(existing);
        }
        if (retryTombstone) id = retryTombstone.id;
        else retained.push(entry);
        const normalized = normalizeDurableDocument(doc, retained);
        const entryRetained = normalized.entries.some(
          (existing) => existing.id === id,
        );
        const reservationRetained =
          retryTombstone &&
          normalized.reservations.some(
            (reserved) =>
              reserved.id === id ||
              reservationKey(reserved) === reservationKey(retryTombstone),
          );
        if (!normalized.fits || (!entryRetained && !reservationRetained)) {
          // The new waiter itself did not fit. Skip the write rather than
          // returning a clear id that does not identify a durable entry or
          // its occurrence reservation.
          return false;
        }
        recorded = true;
        recordedOverflow = normalized.overflow;
      },
      // Machine state heals malformed JSON while retaining recoverable
      // live prompt records.
      { repair: true },
    );
    // res.ok false = the lock/write failed: nothing was recorded.
    if (!res.ok || !recorded) return { ok: false };
    const result = { ok: true, id };
    if (hasOverflow(recordedOverflow)) {
      result.overflow = true;
      result.overflowDetails = { ...recordedOverflow };
    }
    return result;
  } catch {
    return { ok: false };
  } finally {
    if (path) invalidatePendingPromptOutboxCache(path);
  }
}

/**
 * Clear one recorded prompt. With `{persisted: true}`, atomically turn the
 * active entry into a durable tombstone instead of forgetting its request
 * identity. The tombstone reserves one transcript occurrence on later
 * recovery passes. The default clear is for cancellation/editor restore,
 * where no transcript occurrence has been produced yet.
 *
 * No-op when the id is unknown (already cleared / reaped). Never throws.
 * @param {string | null | undefined} id
 * @param {{persisted?: boolean}} [opts]
 * @returns {Promise<void>}
 */
export async function clearPendingPrompt(id, opts = {}) {
  if (typeof id !== "string" || !id) return;
  const persisted = opts?.persisted === true;
  let path;
  try {
    path = pendingPromptStatePath();
    const verdicts = await pendingPromptVerdictsAsync(
      readEntries({ full: true }),
    );
    await updateSettingsFile(
      path,
      (doc) => {
        const entries = reapPendingPromptsWithVerdicts(
          doc.entries,
          verdicts,
        ).kept;
        const reservations = reapPendingPromptsWithVerdicts(
          doc.reservations,
          verdicts,
        ).kept;
        const reservedIds = new Set(reservations.map((entry) => entry.id));
        const reservedKeys = new Set(reservations.map(reservationKey));
        const clearedReservationKeys = new Set();
        const next = [];
        let changed = false;
        const persistedAt = new Date().toISOString();
        const persistedIds = new Set(
          entries.filter(isPersistedEntry).map((entry) => entry.id),
        );
        for (const existing of entries) {
          if (existing.id !== id) {
            next.push(existing);
            continue;
          }
          if (persisted) {
            if (isPersistedEntry(existing)) {
              next.push(existing);
              continue;
            }
            // If a retry left both an active entry and its evicted tombstone,
            // retain the metadata-only reservation instead of resurrecting a
            // second full entry.
            if (
              reservedIds.has(existing.id) ||
              reservedKeys.has(reservationKey(existing))
            ) {
              clearedReservationKeys.add(reservationKey(existing));
              changed = true;
              continue;
            }
            // If a retry left both an active entry and its tombstone, keep
            // one tombstone rather than counting the occurrence twice.
            if (persistedIds.has(id)) {
              clearedReservationKeys.add(reservationKey(existing));
              changed = true;
              continue;
            }
            const tombstone = { ...existing, persisted: true, persistedAt };
            next.push(tombstone);
            clearedReservationKeys.add(reservationKey(tombstone));
            persistedIds.add(id);
            changed = true;
            continue;
          }
          // Ordinary clear removes only the active waiter. A tombstone for
          // the same request is durable accounting and must survive.
          if (isPersistedEntry(existing)) next.push(existing);
          else changed = true;
        }
        if (!changed) return false;
        // If space is tight, prefer this request's new tombstone over older
        // tombstones; active waiters still take priority over all tombstones
        // in normalizeDurableDocument's suffix policy.
        const ordered = persisted
          ? [
              ...next.filter(
                (entry) => isPersistedEntry(entry) && entry.id !== id,
              ),
              ...next.filter(
                (entry) => isPersistedEntry(entry) && entry.id === id,
              ),
              ...next.filter((entry) => !isPersistedEntry(entry)),
            ]
          : next;
        const normalized = normalizeDurableDocument(doc, ordered);
        if (persisted) {
          // The active copy may become either a full tombstone or its compact
          // reservation. If neither fits, retain the active copy for retry.
          const entryRetained = normalized.entries.some(
            (entry) => entry.id === id && isPersistedEntry(entry),
          );
          const reservationRetained = normalized.reservations.some(
            (reserved) =>
              reserved.id === id ||
              clearedReservationKeys.has(reservationKey(reserved)),
          );
          if (!normalized.fits || (!entryRetained && !reservationRetained)) {
            return false;
          }
        } else if (!normalized.fits) return false;
      },
      { repair: true },
    );
  } catch {
    // fail-safe: clearing must never throw (the reaper is the backstop)
  } finally {
    if (path) invalidatePendingPromptOutboxCache(path);
  }
}

/**
 * Lock-free snapshot read of active entries (the rename-based atomic write
 * in updateSettingsFile guarantees a consistent read). Malformed / missing
 * file → [] until a machine-state writer repairs it. Never throws. Callers
 * wanting the crash-recovery subset use lostPendingPrompts. Persisted
 * tombstones are excluded from this active-waiter API; `{full:false}` selects
 * the bounded fleet preview.
 * @param {{full?: boolean}} [opts]
 * @returns {Array<PendingPromptEntry>}
 */
export function listPendingPrompts(opts = {}) {
  const full = opts?.full !== false;
  return reapPendingPrompts(readEntries({ full })).filter(
    (entry) => !isPersistedEntry(entry),
  );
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
  return (
    await reapPendingPromptsAsync(await readEntriesAsync({ full }))
  ).filter((entry) => !isPersistedEntry(entry));
}

/**
 * Entries whose owner is GONE (dead pid, or recycled pid — see ownerGone)
 * — the "lost while queued" set (recovery candidates / the webui fleet
 * view's lost-prompts list). Liveness rule lives here (single
 * implementation, same rule as the slot reaper). Uses the reaper's
 * ONE-PASS verdict (kept ∩ gone-owner) — no second liveness probe per
 * entry on top of the reap. Never throws. The default is the bounded fleet
 * preview; `{full:true}` returns complete active prompts plus persisted
 * tombstones for TUI occurrence accounting.
 * @param {{full?: boolean}} [opts]
 * @returns {Array<PendingPromptEntry>}
 */
export function lostPendingPrompts(opts = {}) {
  const full = opts?.full === true;
  const { kept, goneIds } = reapPendingPromptsWithVerdict(
    readEntries({ full }),
  );
  const lost = kept.filter((e) => !isPersistedEntry(e) && goneIds.has(e.id));
  if (!full) return boundFleetPreviewEntries(lost);
  // The full recovery view also carries persisted tombstones. They are not
  // lost waiters and are excluded from the default fleet preview, but the
  // session-start path needs them to reserve their transcript occurrences.
  return [...lost, ...kept.filter(isPersistedEntry)];
}

/**
 * Non-blocking twin of lostPendingPrompts — the "lost while queued" set
 * with the async (non-blocking) verdict: the 1 Hz webui fleet path's
 * source (consumed by buildFleetSnapshot) and what session-start recovery
 * uses (filtered by session file). Uses the reaper's ONE-PASS verdict
 * (kept ∩ gone-owner) — no second probe per entry on top of the reap.
 * Never rejects. The default is the bounded active-waiter fleet preview;
 * `{full:true}` returns complete prompts and persisted tombstones for TUI
 * occurrence accounting.
 * @param {{full?: boolean}} [opts]
 * @returns {Promise<Array<PendingPromptEntry>>}
 */
export async function lostPendingPromptsAsync(opts = {}) {
  const full = opts?.full === true;
  const { kept, goneIds } = await reapPendingPromptsWithVerdictAsync(
    await readEntriesAsync({ full }),
  );
  const lost = kept.filter((e) => !isPersistedEntry(e) && goneIds.has(e.id));
  if (!full) return boundFleetPreviewEntries(lost);
  return [...lost, ...kept.filter(isPersistedEntry)];
}
