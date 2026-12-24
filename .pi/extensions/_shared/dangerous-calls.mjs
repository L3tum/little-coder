// Per-session "dangerous-scope was invoked" flags for gated bash calls.
//
// The permission gate classifies every bash segment; anything outside the
// SAFE_PREFIXES allowlist falls into the catch-all "dangerous" scope (see
// classifyScope in ../permission-gate/index.ts). Whatever the outcome —
// approved at the "Dangerous Command, Execute?" prompt, auto-allowed
// (session-recall via the dangerous_tool "For this Session" store, or the
// `dangerous: allow` sandbox policy), or denied/blocked — the operator
// wants the session VISIBLY marked, in the TUI footer and in the fleet
// web UI. This module is that shared record: one record per sessionId,
// counting every dangerous-scope invocation and remembering the recent
// ones (command + decision + time).
//
// The command text that gets stored is REDACTED first (redactDangerousCommand
// — a secret-looking VALUE becomes `[redacted]`, the key name stays): this
// file is plain state in $PI_CODING_AGENT_DIR and the same records stream to
// the fleet web UI, so `curl -H "Authorization: bearer sk-…"` must never
// land verbatim anywhere.
//
// Design mirrors pending-prompt-outbox.mjs EXACTLY (it mirrors
// concurrency.mjs): one shared JSON state file in the agent dir, every
// read-modify-write under the SAME proper-lockfile writer
// (updateSettingsFile — sidecar <state file>.lock, independent of
// settings.json.lock), dead-pid tolerance + TTL reaping, fail-safe (every
// op never rejects; a failure forfeits the flagging affordance, never
// blocks or slows the command path). Marking is fire-and-forget at every
// call site (`void recordDangerousCall(...)`).
//
// "Owner gone" for a record = the owner pid is DEAD, or the pid has been
// RECYCLED — the process now holding it demonstrably started after the
// record's lastSeen (the owner necessarily started before its last mark,
// so a recycled holder is never the owner; probe failures degrade to
// plain liveness, see pidStartedAfter in concurrency.mjs). Gone-owner
// records survive DANGEROUS_DEAD_GRACE_MS past lastSeen (an operator may
// still be looking at the fleet), then are reaped; the TTL reaps
// everything older regardless of the owner verdict — the same bounded
// backstop the outbox keeps against the probe's tolerance-window blind
// spot. The rule is the exported isDangerousCallOwnerGone (single
// implementation, no drift) with ASYNC TWINS using the non-blocking
// probe, so the 1 Hz webui fleet path never blocks the event loop.
//
// LOCATION: _shared/ must stay under .pi/extensions/ so jiti-loaded TS
// extensions can import it (same constraint as concurrency.mjs).

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "./little-coder-settings.mjs";
import { updateSettingsFile } from "./settings-write.mjs";
import {
  pidAlive,
  pidStartedAfter,
  pidStartedAfterAsync,
} from "./concurrency.mjs";

/** State file name (sibling of settings.json in the agent dir). */
export const DANGEROUS_CALLS_STATE_FILE = "little-coder-dangerous-calls.json";

/**
 * TTL PAST WHICH a record is reaped regardless of owner state (same
 * bounded-backstop role as PENDING_PROMPT_TTL_MS in the outbox — including
 * against the recycled-pid tolerance-window ghost). Counting continues on
 * a reaped record by starting fresh (firstSeen resets) — acceptable: the
 * flag is an affordance, and a session that has not made a dangerous call
 * in 7 days has effectively reset.
 */
export const DANGEROUS_CALL_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * How long a GONE-owner (dead or recycled pid) record survives past its
 * lastSeen before the reaper drops it. The fleet view is only useful
 * while a member is live (dead pids never render), but the short grace
 * keeps a just-crashed record readable to a snapshot mid-flight.
 */
export const DANGEROUS_DEAD_GRACE_MS = 60 * 60 * 1000;

/** lastCommand / recent[].command truncation (display payload, not an archive). */
export const DANGEROUS_COMMAND_MAX_CHARS = 240;

/** Marker that replaces every secret-looking VALUE the redactor finds. */
export const DANGEROUS_SECRET_REDACTION = "[redacted]";

/**
 * Keyword alternation for a SECRET-ISH KEY (case-insensitive everywhere).
 * Deliberately narrow: a bare word like `key` or `auth` would redact half of
 * the sane commands in the world; the reviewed vocabulary is what actually
 * carries a credential (`token`, `password`, `api_key`, …).
 */
const SECRET_KEYWORD =
  "(?:authorization|bearer|token|api[-_]?key|password|passwd|secret|credential)";

/**
 * A KEY token containing a secret keyword, tolerant of the decorations real
 * commands wear: `token`, `access_token`, `X-Api-Key`, `--password`,
 * `AWS_SECRET_ACCESS_KEY`, `"token"`. Punctuation that ENDS a value (`=`,
 * `:`, quotes, `,`, `&`, `;`, parens, whitespace) can never be part of the
 * key, which is what keeps the value region unambiguous.
 */
const SECRET_KEY = `[^\\s"':;,&()=]*${SECRET_KEYWORD}[^\\s"':;,&()=]*`;
/** Same, but requiring the dashed CLI-flag form (`--token`, `--password=…`). */
const SECRET_FLAG = `-{1,2}[^\\s"':;,&()=]*${SECRET_KEYWORD}[^\\s"':;,&()=]*`;
/** The Authorization/Bearer HEADER spelling (the space-separated form). */
const SECRET_HEADER = `[A-Za-z0-9_.]*(?:authorization|bearer)[A-Za-z0-9_.-]*`;
/** One bare (unquoted) value token. */
const UNQUOTED_VALUE = "[^\\s\"']+";

/**
 * The redaction passes, IN ORDER (each one a single documented regex, all
 * case-insensitive, all global, all idempotent — the output contains no
 * VALUE for a later pass to re-discover):
 *
 *  A. secret key INSIDE a quoted region → mask everything to the closing
 *     quote. A header value is a MULTI-WORD region (`-H "Authorization:
 *     bearer abc"` — a space-separated scheme + credential), so the value
 *     runs to the quote, not to the next space.
 *  B. secret key with a QUOTED value (`--password="p q"`) → mask the whole
 *     quoted region, spaces included.
 *  C1. `key=value` / `key: value` (the generic assignment, incl. the query
 *     form `?access_token=…` and the env form `API_KEY=…`).
 *  C2. the SPACE-separated form, restricted to the unambiguous spellings —
 *     a dashed CLI flag (`--token abc`) or an Authorization/Bearer header —
 *     so that ordinary prose with the word "credentials" in it ("git commit
 *     -m \"update credentials docs\"") is NOT rewritten.
 *  D. generic long-token heuristic: a standalone 32+ char run of
 *     [A-Za-z0-9_-] (an opaque key/jwt) keeps its first 4 chars and becomes
 *     `abcd…[redacted]`, so an operator can still tell WHICH credential was
 *     exposed without the payload being readable.
 *
 * Known, accepted over-redaction (the payload is a DISPLAY badge, so the
 * bias is deliberately toward masking): a quoted message that happens to
 * contain `token:` / `secret:` rewrites its tail (`echo token: hello`), and
 * an ordinary 32+ char path segment / branch name is abbreviated by D.
 */
const SECRET_PATTERNS = [
  {
    re: new RegExp(
      `(["'])([^"']*?${SECRET_KEY}\\s*["']?\\s*[=:]\\s*["']?\\s*)[^"']*\\1`,
      "gi",
    ),
    rep: (_m, quote, head) =>
      `${quote}${head}${DANGEROUS_SECRET_REDACTION}${quote}`,
  },
  {
    re: new RegExp(
      `(^|[^A-Za-z0-9_-])(${SECRET_KEY}\\s*(?:[=:])\\s*)(["'])(?:"[^"]*"|'[^']*'|[^"']*)\\3`,
      "gi",
    ),
    rep: (_m, lead, head) => `${lead}${head}${DANGEROUS_SECRET_REDACTION}`,
  },
  {
    re: new RegExp(
      `(^|[^A-Za-z0-9_-])(${SECRET_KEY}[ \\t]*(?:[=:])[ \\t]*)(${UNQUOTED_VALUE})`,
      "gi",
    ),
    rep: (_m, lead, head) => `${lead}${head}${DANGEROUS_SECRET_REDACTION}`,
  },
  {
    re: new RegExp(
      `(^|[^A-Za-z0-9_-])((?:${SECRET_FLAG}|${SECRET_HEADER})[ \\t]+)(${UNQUOTED_VALUE})`,
      "gi",
    ),
    rep: (_m, lead, head) => `${lead}${head}${DANGEROUS_SECRET_REDACTION}`,
  },
  {
    re: /(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{32,}(?![A-Za-z0-9_-])/g,
    rep: (run) => `${run.slice(0, 4)}…${DANGEROUS_SECRET_REDACTION}`,
  },
];

/**
 * Redact secret-looking values out of a command about to be PERSISTED (and
 * streamed to the fleet web UI). Total by construction: non-strings and the
 * empty string come back as "", anything else runs through every pass and
 * can never throw (pure regex replaces on a string).
 *
 * The key NAME is always kept — the badge's job is to tell the operator
 * WHICH command was dangerous, only its credential is stripped.
 * @param {unknown} text
 * @returns {string}
 */
export function redactDangerousCommand(text) {
  if (typeof text !== "string" || text === "") return "";
  let out = text;
  for (const { re, rep } of SECRET_PATTERNS) out = out.replace(re, rep);
  return out;
}

/** Per-record ring of remembered calls (the web UI detail list). */
export const DANGEROUS_RECENT_MAX = 20;

/**
 * The decision vocabulary written by the permission gate. The module
 * itself stores ANY short string (it never interprets the label — export
 * this for the gate, footer rendering and tests so all three agree).
 */
export const DANGEROUS_DECISIONS = ["approved", "auto-allowed", "denied"];

/**
 * One per-session dangerous-call record.
 * @typedef {object} DangerousCallRecord
 * @property {string} sessionId the owning pi session id (the key; the
 *   fallback key for an in-memory session without an id is `pid:<pid>`).
 * @property {number} pid owner process (the pi process that made the
 *   call). Owner liveness (dead, or recycled — current holder started
 *   after lastSeen) decides reaping; a live owner's record is the live
 *   session's tally.
 * @property {number} count total dangerous-scope invocations flagged.
 * @property {string} lastCommand the most recent command, REDACTED per
 *   redactDangerousCommand and truncated to DANGEROUS_COMMAND_MAX_CHARS.
 * @property {string} lastDecision the most recent outcome label
 *   (DANGEROUS_DECISIONS).
 * @property {string} firstSeen ISO timestamp of the first flagged call.
 * @property {string} lastSeen ISO timestamp of the most recent call (the
 *   activity clock: TTL + dead-grace both key on it).
 * @property {Array<{command: string, decision: string, at: string}>} recent
 *   the last DANGEROUS_RECENT_MAX calls, oldest first (commands redacted the
 *   same way as lastCommand).
 */

/**
 * Path of the shared dangerous-call state file:
 * `$PI_CODING_AGENT_DIR/little-coder-dangerous-calls.json` or
 * `~/.pi/agent/little-coder-dangerous-calls.json`.
 * @returns {string}
 */
export function dangerousCallsStatePath() {
  return join(getAgentDir(), DANGEROUS_CALLS_STATE_FILE);
}

/** Validate one recent[] item. */
function isRecentItem(r) {
  return (
    r &&
    typeof r === "object" &&
    typeof r.command === "string" &&
    typeof r.decision === "string" &&
    typeof r.at === "string"
  );
}

/** Validate one record object (reaping + callers). */
function isRecord(r) {
  return (
    r &&
    typeof r === "object" &&
    typeof r.sessionId === "string" &&
    r.sessionId.length > 0 &&
    typeof r.pid === "number" &&
    Number.isInteger(r.pid) &&
    r.pid > 0 &&
    typeof r.count === "number" &&
    Number.isFinite(r.count) &&
    r.count >= 0 &&
    typeof r.lastCommand === "string" &&
    typeof r.lastDecision === "string" &&
    typeof r.firstSeen === "string" &&
    typeof r.lastSeen === "string" &&
    Array.isArray(r.recent) &&
    r.recent.every(isRecentItem)
  );
}

/**
 * Lock-free snapshot read of the raw records (the rename-based atomic
 * write in updateSettingsFile guarantees a consistent read). Malformed /
 * missing file → []. Never throws.
 * @returns {unknown[]}
 */
function readRecords() {
  try {
    const doc = JSON.parse(readFileSync(dangerousCallsStatePath(), "utf-8"));
    return doc && Array.isArray(doc.records) ? doc.records : [];
  } catch {
    return [];
  }
}

/**
 * Whether this record's owner is demonstrably GONE: the pid is dead, or
 * the pid was recycled — the process now holding it demonstrably started
 * after the record's lastSeen (best effort; probe failures degrade to
 * plain liveness, see pidStartedAfter in concurrency.mjs).
 *
 * Exported so the fleet view and any future consumer apply the SAME
 * owner-gone rule as the reaper — one implementation, no drift.
 * @param {DangerousCallRecord} r
 * @returns {boolean}
 */
export function isDangerousCallOwnerGone(r) {
  return !pidAlive(r.pid) || pidStartedAfter(r.pid, Date.parse(r.lastSeen));
}

/**
 * Non-blocking twin of isDangerousCallOwnerGone: same dead-OR-recycled
 * rule with the non-blocking probe (child_process.spawn, shared memo +
 * in-flight dedup, see concurrency.mjs) — for the 1 Hz fleet path and the
 * locked reaper's async settle. Never rejects. A dead pid resolves true
 * WITHOUT any probe (liveness is synchronous and authoritative).
 * @param {DangerousCallRecord} r
 * @returns {Promise<boolean>}
 */
export async function isDangerousCallOwnerGoneAsync(r) {
  if (!pidAlive(r.pid)) return true;
  return pidStartedAfterAsync(r.pid, Date.parse(r.lastSeen));
}

/** Shared TTL check (sync and async reapers apply the SAME rule). */
function pastTtl(r, now) {
  const at = Date.parse(r.lastSeen);
  return Number.isFinite(at) && now - at > DANGEROUS_CALL_TTL_MS;
}

/** Shared gone-owner grace check (same rule, both variants). */
function goneExpired(r, now) {
  const at = Date.parse(r.lastSeen);
  return Number.isFinite(at) && now - at > DANGEROUS_DEAD_GRACE_MS;
}

/**
 * Reap in ONE pass: drop malformed records, drop past-TTL records
 * (regardless of owner verdict — the bounded backstop), drop gone-owner
 * records past the dead grace. Never throws.
 * @param {unknown} records
 * @param {number} [now]
 * @returns {Array<DangerousCallRecord>}
 */
export function reapDangerousCalls(records, now = Date.now()) {
  const kept = [];
  if (!Array.isArray(records)) return kept;
  for (const r of records) {
    if (!isRecord(r)) continue;
    if (pastTtl(r, now)) continue;
    if (isDangerousCallOwnerGone(r) && goneExpired(r, now)) continue;
    kept.push(r);
  }
  return kept;
}

/**
 * Non-blocking twin of reapDangerousCalls (same kept-set semantics, async
 * probe — the 1 Hz fleet path). Settle every judgment in parallel: each
 * probe is bounded (memo / in-flight dedup / probe timeout), so this pass
 * costs at most one ps spawn per distinct owner per second and never
 * blocks the event loop. Never rejects.
 * @param {unknown} records
 * @param {number} [now]
 * @returns {Promise<Array<DangerousCallRecord>>}
 */
export async function reapDangerousCallsAsync(records, now = Date.now()) {
  const kept = [];
  if (!Array.isArray(records)) return kept;
  const judgments = await Promise.all(
    records.map(async (r) => {
      if (!isRecord(r)) return null;
      if (pastTtl(r, now)) return null;
      return { r, gone: await isDangerousCallOwnerGoneAsync(r) };
    }),
  );
  for (const j of judgments) {
    if (!j) continue;
    if (j.gone && goneExpired(j.r, now)) continue;
    kept.push(j.r);
  }
  return kept;
}

/**
 * Flag one dangerous-scope bash invocation for THIS session. Fire-and-
 * forget at every call site: `void recordDangerousCall({...})` — the
 * command path never awaits it, so the locked write can never slow a
 * command execution. The stored text is REDACTED first (redactDangerousCommand
 * — what the record keeps is the SHAPE of the call, never a credential).
 *
 * Never rejects: any failure (missing dir, malformed state, lock
 * exhaustion) is swallowed (the flagging is an affordance, never a gate).
 * @param {{sessionId: string | null | undefined, command: string, decision: string}} what
 * @returns {Promise<{ok: boolean}>}
 */
export async function recordDangerousCall({ sessionId, command, decision }) {
  try {
    const key =
      typeof sessionId === "string" && sessionId
        ? sessionId
        : `pid:${process.pid}`;
    const iso = new Date().toISOString();
    // REDACT BEFORE STORING (the belt): the store is read by the footer AND
    // by the 1 Hz fleet snapshot, so a raw `curl -H "Authorization: bearer
    // sk-…"` would land in $PI_CODING_AGENT_DIR state and stream to the web
    // UI verbatim. Cap first (bounds the regex work; the payload is capped
    // anyway), redact, then re-apply the cap — a short secret like
    // `--token=ab` GROWS into `--token=[redacted]`.
    const cmd = redactDangerousCommand(
      typeof command === "string"
        ? command.slice(0, DANGEROUS_COMMAND_MAX_CHARS)
        : "",
    ).slice(0, DANGEROUS_COMMAND_MAX_CHARS);
    const dec = typeof decision === "string" ? decision.slice(0, 40) : "";
    const res = await updateSettingsFile(
      dangerousCallsStatePath(),
      async (doc) => {
        // Async reap under the lock: the recycled-pid probe is non-blocking
        // (updateSettingsFile settles an async mutate while the lock is
        // held, so the read-modify-write stays atomic).
        const records = await reapDangerousCallsAsync(doc.records);
        const prev = records.find((r) => r.sessionId === key);
        const recent = [
          ...(prev?.recent ?? []),
          { command: cmd, decision: dec, at: iso },
        ].slice(-DANGEROUS_RECENT_MAX);
        const record = {
          sessionId: key,
          pid: process.pid,
          count: (prev?.count ?? 0) + 1,
          lastCommand: cmd,
          lastDecision: dec,
          firstSeen: prev?.firstSeen ?? iso,
          lastSeen: iso,
          recent,
        };
        doc.records = [...records.filter((r) => r.sessionId !== key), record];
      },
    );
    // res.ok false = the writer REFUSED (malformed existing file — the
    // no-clobber fail-safe) or the lock failed: nothing was recorded.
    return { ok: res.ok === true };
  } catch {
    return { ok: false };
  }
}

/**
 * Lock-free snapshot read of all live records (reaping applied; the sync
 * owner probe is memoized per (pid, lastSeen) for ~1 s — see
 * pidStartedAfter in concurrency.mjs). Malformed / missing file → [].
 * Never throws. The footer's refresh reads its own session's record from
 * here.
 * @returns {Array<DangerousCallRecord>}
 */
export function listDangerousCalls() {
  return reapDangerousCalls(readRecords());
}

/**
 * Non-blocking twin of listDangerousCalls (same kept-set semantics, async
 * verdict) — the 1 Hz webui fleet path's source (consumed by
 * buildFleetSnapshot). Never rejects.
 * @returns {Promise<Array<DangerousCallRecord>>}
 */
export async function listDangerousCallsAsync() {
  return reapDangerousCallsAsync(readRecords());
}

/**
 * This session's record (exact sessionId match), or null. Lock-free,
 * never throws — a read-only convenience over listDangerousCalls.
 * @param {string | null | undefined} sessionId
 * @returns {DangerousCallRecord | null}
 */
export function readDangerousCall(sessionId) {
  if (typeof sessionId !== "string" || !sessionId) return null;
  return listDangerousCalls().find((r) => r.sessionId === sessionId) ?? null;
}
