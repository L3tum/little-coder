// Shared state + election core for the little-coder fleet web-UI.
//
// One state file — `<agentDir>/little-coder-webui.json` (sibling of
// settings.json), a JSON OBJECT root:
//
//   {
//     "v":       1,   // schema version; unknown FUTURE versions are
//                     // rejected by normalizeState (treated as unusable)
//     "owner":   { "pid": N, "startedAt": 1794357600000, "claimedAt": "iso",
//                  "renewedAt"?: N } | null,
//     "members": [
//       { "pid": N, "startedAt": N, "cwd": "/abs", "sessionFile": "…jsonl"|null,
//         "sessionName": "…"|null, "mode": "tui"|"web-rpc", "parentPid"?: N,
//         "webChildId"?: N,
//         "ops": [ { "id": "uuid", "op": "send"|"abort"|"compact",
//                    "text"?: "…", "deliverAs"?: "steer"|"followUp" } ] }
//     ]
//   }
//
// Design (see plans/webui-implementation-plan-v2.md):
//   - Every read-reap-claim cycle runs under the shared proper-lockfile
//     writer (updateSettingsFile — same protocol as concurrency.mjs), so two
//     processes cannot both claim the last ownership: the owner tie-break
//     (oldest startedAt, then lower pid) is decided inside ONE locked read.
//   - No heartbeats: dead pids are reaped via pidAlive() (imported from
//     concurrency.mjs) on every locked write pass; read paths filter
//     pidAlive for display. Accepted risk (pid reuse within the window) is
//     the same as concurrency.mjs.
//   - Ownership is NEVER released on shutdown — death-driven reaping is the
//     successor path (a /quit owner's entry is reaped by the next tick of
//     any survivor, ≤ ~5-10 s).
//
// Plain dependency-light ESM (node:fs + proper-lockfile transitively via
// settings-write.mjs): importable both from jiti-loaded TS extensions
// (types in the sibling webui-state.d.mts) and from plain-.mjs scripts.
//
// LOCATION: _shared/ must stay under .pi/extensions/ so jiti-loaded TS
// extensions can import it (same constraint as settings-write.mjs).

import {
  closeSync,
  openSync,
  readSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve, sep } from "node:path";
import { randomUUID } from "node:crypto";
import { getAgentDir, readLittleCoderScope } from "./little-coder-settings.mjs";
import { updateSettingsFile } from "./settings-write.mjs";
import { pidAlive } from "./concurrency.mjs";

/** Fixed loopback port for the fleet web-UI (hardcoded; the server enforces same-origin checks on /api/* + /events — see webui/server.mjs). */
export const WEBUI_PORT = 15151;
/** State file name (sibling of settings.json in the agent dir). */
export const WEBUI_STATE_FILE = "little-coder-webui.json";
/** Loopback URL shown in the banner, commands, and docs. */
export const WEBUI_URL = `http://127.0.0.1:${WEBUI_PORT}`;
/**
 * Tail window (bytes) used to look up a session's display name from the END
 * of its JSONL file (the latest `session_info` entry). Bounded on purpose —
 * name lookup is display-only and must not read multi-GB session files.
 */
const SESSION_NAME_TAIL_BYTES = 256 * 1024;
/**
 * Cap on how many session files listSessionsForCwd stats + tail-reads (the
 * resume picker shows RECENT sessions; the cap bounds worst-case sync I/O
 * to 100 × 256 KB). Applied after the mtime-desc sort, so the kept entries
 * are the NEWEST. (The async-fs migration is a documented follow-up.)
 */
export const SESSIONS_LIST_MAX = 100;

/**
 * Path of the shared web-UI state file:
 * `$PI_CODING_AGENT_DIR/little-coder-webui.json` or
 * `~/.pi/agent/little-coder-webui.json`.
 * @returns {string}
 */
export function webUiStatePath() {
  return join(getAgentDir(), WEBUI_STATE_FILE);
}

/**
 * Read-modify-write the web-UI state file under the shared lock. Thin
 * delegate over updateSettingsFile (see that file for the protocol).
 * `mutate` receives the parsed document ({} when missing) and may modify it
 * in place; returning `false` skips the write. Never rejects.
 * @param {(doc: Record<string, unknown>) => (false | void)} mutate
 * @param {{staleMs?: number, maxRetries?: number, retryDelayMs?: number}} [opts]
 * @returns {Promise<{ok: boolean, path: string, value?: Record<string, unknown>, error?: string}>}
 */
export function updateWebUiState(mutate, opts) {
  // Version-skew guard (A3): the raw doc is inspected inside the SAME locked
  // read that mutate runs in (before mutate is called), so the refusal is
  // race-free and the file is left BYTE-IDENTICAL (mutate never runs and the
  // false return skips the write). Without this, `normalizeState(doc) ?? {}`
  // in every writer would normalize a newer-version file to empty and WIPED
  // its owner + members within one 5 s tick.
  let versionError;
  const res = updateSettingsFile(
    webUiStatePath(),
    (doc) => {
      if (
        doc &&
        typeof doc === "object" &&
        !Array.isArray(doc) &&
        doc.v !== undefined &&
        doc.v !== 1
      ) {
        versionError = `state file version ${JSON.stringify(doc.v)} is newer than this little-coder supports — refusing to write`;
        return false; // refuse: no mutate, no write
      }
      return mutate(doc);
    },
    opts,
  );
  return Promise.resolve(res).then((r) =>
    versionError ? { ok: false, path: r.path, error: versionError } : r,
  );
}

/**
 * Normalize a raw parsed document into the expected shape (defensive: the
 * file may have been hand-edited or left by a crashed writer). Never throws.
 * @param {unknown} raw
 * @returns {{owner: {pid: number, startedAt: number, claimedAt: string} | null, members: Array<Record<string, unknown>>} | null}
 *   null when the file is missing/malformed/unusable.
 */
export function normalizeState(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  // Unknown future schema version: refuse to misread a layout we do not
  // understand (missing/malformed → null, same as a broken file).
  if (raw.v !== undefined && raw.v !== 1) return null;
  const ownerRaw = raw.owner;
  // A stale owner (not renewed within MAX_OWNER_AGE_MS — e.g. its pid was
  // reused by an unrelated process, or its extension is wedged) is treated
  // as dead and re-claimable; the 5 s owner tick renews via assertOwner, so
  // 30 s = 6 ticks of slack. A missing `renewedAt` (file written before
  // this change) is treated as fresh for back-compat.
  const ownerRenewed =
    !ownerRaw || typeof ownerRaw !== "object" || Array.isArray(ownerRaw)
      ? false
      : ownerRaw.renewedAt === undefined ||
        (typeof ownerRaw.renewedAt === "number" &&
          Date.now() - ownerRaw.renewedAt <= MAX_OWNER_AGE_MS);
  const owner =
    ownerRaw &&
    typeof ownerRaw === "object" &&
    !Array.isArray(ownerRaw) &&
    pidAlive(ownerRaw.pid) &&
    ownerRenewed
      ? {
          pid: ownerRaw.pid,
          startedAt:
            typeof ownerRaw.startedAt === "number" ? ownerRaw.startedAt : 0,
          claimedAt:
            typeof ownerRaw.claimedAt === "string" ? ownerRaw.claimedAt : "",
        }
      : null;
  // The normalized owner keeps renewedAt when present (assertOwner bumps it
  // and commits it back; commitState passes state.owner through verbatim).
  if (owner && ownerRaw && typeof ownerRaw.renewedAt === "number") {
    owner.renewedAt = ownerRaw.renewedAt;
  }
  const members = Array.isArray(raw.members)
    ? raw.members.filter(
        (m) =>
          m && typeof m === "object" && !Array.isArray(m) && pidAlive(m.pid),
      )
    : [];
  return { owner, members };
}

/**
 * Did reaping (dead owner / dead + malformed members) change the document
 * vs the raw file? No-claim write paths use this to persist a reaped file
 * (dead rows would otherwise linger forever). Call BEFORE overwriting
 * doc.owner/doc.members with the normalized values.
 * @param {Record<string, unknown>} doc raw document
 * @param {{owner: {pid: number, startedAt: number, claimedAt: string} | null, members: Array<Record<string, unknown>>}} state normalized state
 * @returns {boolean}
 */
function reapChanged(doc, state) {
  return (
    (Array.isArray(doc.members) ? doc.members.length : 0) !==
      state.members.length || Boolean(doc.owner) !== Boolean(state.owner)
  );
}

/** Write the normalized state back with the schema version. */
function commitState(doc, state) {
  doc.v = 1;
  doc.owner = state.owner;
  doc.members = state.members;
}

/**
 * Read the state file (no lock, no write). Missing/malformed → null.
 * NOTE: entries are filtered to LIVE pids (display semantics) — do not use
 * this for election decisions (claimOwnerIfWinner re-reads under the lock).
 * @returns {{owner: {pid: number, startedAt: number, claimedAt: string} | null, members: Array<Record<string, unknown>>} | null}
 */
export function readWebUiState() {
  let raw;
  try {
    raw = JSON.parse(readFileSync(webUiStatePath(), "utf-8"));
  } catch {
    return null;
  }
  return normalizeState(raw);
}

/**
 * Read `little_coder.web_ui` from the GLOBAL settings file only — a project
 * scope must never grant web-UI ownership. true only when the value is
 * strictly `true`. Never throws.
 * @returns {boolean}
 */
export function readWebUiSetting() {
  // readLittleCoderScope never throws: missing/malformed/corrupt file or a
  // non-object `little_coder` namespace all resolve to null → false here.
  const scope = readLittleCoderScope(join(getAgentDir(), "settings.json"));
  return scope?.namespace?.web_ui === true;
}

/**
 * Read the web-UI password hash (`little_coder.web_ui_password_hash`) from
 * the GLOBAL settings file only — same scope rule as readWebUiSetting: a
 * project scope must never grant or gate web-UI access. A stored value is
 * returned AS-IS (valid or not) — format validation and the FAIL-CLOSED
 * gate live in the web-UI server's readPasswordHash (server.mjs), so a
 * present-but-malformed hash locks the dashboard (fail-closed) instead of
 * silently opening it (round-6 fix: the reader must never normalize
 * invalid → null, that made the fail-closed contract dead code). The
 * PLAINTEXT password is never stored — only its sha256 hex digest. Never
 * throws.
 * @returns {unknown} null when unset, else the raw stored value
 */
export function readWebUiPasswordHash() {
  const scope = readLittleCoderScope(join(getAgentDir(), "settings.json"));
  const hash = scope?.namespace?.web_ui_password_hash;
  if (hash === null || hash === undefined) return null;
  return hash;
}

/**
 * Max age of an owner entry's `renewedAt` stamp before it is treated as
 * dead (stale) and re-claimable, regardless of pid liveness. See
 * normalizeState's staleness note: the 5 s owner tick renews via assertOwner
 * so 30 s = 6 ticks of slack.
 */
export const MAX_OWNER_AGE_MS = 30_000;

/**
 * Banner/`/web-ui status` read: is the feature enabled, and is there a LIVE
 * owner? Never throws.
 * @returns {{enabled: boolean, ownerPid: number | null, url: string}}
 */
export function readWebUiStatus() {
  const state = readWebUiState();
  return {
    enabled: readWebUiSetting(),
    ownerPid: state && state.owner ? state.owner.pid : null,
    url: WEBUI_URL,
  };
}

// ── members ────────────────────────────────────────────────────────────────

/** Validate + coerce a member entry field set. @param {unknown} v */
function sanitizeString(v, max = 8192) {
  return typeof v === "string" ? v.slice(0, max) : null;
}

/**
 * Validate the caller-supplied fields of a member entry.
 * @param {{pid?: unknown, startedAt?: unknown, cwd?: unknown, mode?: unknown, parentPid?: unknown, sessionFile?: unknown, sessionName?: unknown, webChildId?: unknown}} fields
 * @returns {{ok: true, entry: Record<string, unknown>} | {ok: false, error: string}}
 */
function sanitizeMemberFields(fields) {
  if (
    typeof fields.pid !== "number" ||
    !Number.isInteger(fields.pid) ||
    fields.pid <= 0
  ) {
    return { ok: false, error: "member.pid must be a positive integer" };
  }
  const startedAt =
    typeof fields.startedAt === "number" && Number.isFinite(fields.startedAt)
      ? fields.startedAt
      : Date.now();
  const cwd = sanitizeString(fields.cwd);
  if (cwd === null) return { ok: false, error: "member.cwd must be a string" };
  const mode =
    fields.mode === "tui" || fields.mode === "web-rpc" ? fields.mode : "tui";
  const entry = {
    pid: fields.pid,
    startedAt,
    cwd,
    sessionFile: sanitizeString(fields.sessionFile),
    sessionName: sanitizeString(fields.sessionName),
    mode,
    ops: [],
  };
  if (
    typeof fields.parentPid === "number" &&
    Number.isInteger(fields.parentPid) &&
    fields.parentPid > 0
  ) {
    entry.parentPid = fields.parentPid;
  }
  // Unique RPC-child id (A4): owner-side child ↔ grandchild pid correlation.
  // Kept only as a positive integer (like parentPid); dropped otherwise.
  if (
    typeof fields.webChildId === "number" &&
    Number.isInteger(fields.webChildId) &&
    fields.webChildId > 0
  ) {
    entry.webChildId = fields.webChildId;
  }
  return { ok: true, entry };
}

/**
 * Upsert this process's member entry (on session_start / tick). A re-
 * registration by the SAME pid (session switch) preserves the original
 * `startedAt` — the owner tie-break must never change mid-life. Dead-pid
 * members are reaped under the same lock. Never throws.
 * @param {{pid: number, startedAt: number, cwd: string, mode?: "tui"|"web-rpc", parentPid?: number, sessionFile?: string | null, sessionName?: string | null}} fields
 * @param {{staleMs?: number, maxRetries?: number, retryDelayMs?: number}} [opts]
 * @returns {Promise<{ok: boolean, error?: string}>}
 */
export async function registerMember(fields, opts) {
  const san = sanitizeMemberFields(fields);
  if (!san.ok) return { ok: false, error: san.error };
  const res = await updateWebUiState((doc) => {
    const state = normalizeState(doc) ?? { owner: null, members: [] };
    const existing = state.members.find((m) => m.pid === fields.pid);
    if (existing) {
      const nextSessionFile =
        san.entry.sessionFile ?? existing.sessionFile ?? null;
      const nextSessionName =
        san.entry.sessionName ?? existing.sessionName ?? null;
      const nextParentPid =
        san.entry.parentPid !== undefined
          ? san.entry.parentPid
          : existing.parentPid;
      if (
        existing.cwd === san.entry.cwd &&
        (existing.sessionFile ?? null) === nextSessionFile &&
        (existing.sessionName ?? null) === nextSessionName &&
        existing.mode === san.entry.mode &&
        existing.parentPid === nextParentPid &&
        Array.isArray(existing.ops)
      ) {
        // Nothing to refresh (the 5 s tick re-registers even when idle):
        // skip the write UNLESS reaping changed the document (a dead
        // owner/member was dropped) — then persist the reaped state.
        const changed = reapChanged(doc, state);
        commitState(doc, state);
        return changed ? undefined : false;
      }
      // Same pid: refresh display fields, keep the original startedAt.
      existing.cwd = san.entry.cwd;
      existing.sessionFile = nextSessionFile;
      existing.sessionName = nextSessionName;
      existing.mode = san.entry.mode;
      if (san.entry.parentPid !== undefined)
        existing.parentPid = san.entry.parentPid;
      if (!Array.isArray(existing.ops)) existing.ops = [];
    } else {
      state.members.push(san.entry);
    }
    commitState(doc, state);
  }, opts);
  return res.ok ? { ok: true } : { ok: false, error: res.error };
}

/**
 * Refresh a member's display fields (sessionFile/sessionName) on the 5 s
 * tick. No-op when the member is not currently registered (a missing entry
 * is re-added by registerMember on session_start). Never throws.
 * @param {number} pid
 * @param {{sessionFile?: string | null, sessionName?: string | null}} fields
 * @param {{staleMs?: number, maxRetries?: number, retryDelayMs?: number}} [opts]
 * @returns {Promise<{ok: boolean, found: boolean, error?: string}>}
 */
export async function refreshMember(pid, fields, opts) {
  const sessionFile =
    fields.sessionFile === undefined
      ? undefined
      : sanitizeString(fields.sessionFile);
  const sessionName =
    fields.sessionName === undefined
      ? undefined
      : sanitizeString(fields.sessionName);
  let found = false;
  const res = await updateWebUiState((doc) => {
    const state = normalizeState(doc) ?? { owner: null, members: [] };
    const member = state.members.find((m) => m.pid === pid);
    if (!member) return false; // no such member → no write
    found = true;
    if (sessionFile !== undefined) member.sessionFile = sessionFile;
    if (sessionName !== undefined) member.sessionName = sessionName;
    if (!Array.isArray(member.ops)) member.ops = [];
    commitState(doc, state);
  }, opts);
  if (!res.ok) return { ok: false, found: false, error: res.error };
  return { ok: true, found };
}

/**
 * Remove a member entry (session_shutdown). No-op when absent. Never throws.
 * @param {number} pid
 * @param {{staleMs?: number, maxRetries?: number, retryDelayMs?: number}} [opts]
 * @returns {Promise<{ok: boolean, error?: string}>}
 */
export async function removeMember(pid, opts) {
  const res = await updateWebUiState((doc) => {
    const state = normalizeState(doc) ?? { owner: null, members: [] };
    const remaining = state.members.filter((m) => m.pid !== pid);
    if (remaining.length === state.members.length) return false;
    doc.v = 1;
    doc.owner = state.owner;
    doc.members = remaining;
  }, opts);
  return res.ok ? { ok: true } : { ok: false, error: res.error };
}

/**
 * Read the LIVE member list for display (dead pids filtered). Missing /
 * malformed file → []. Never throws.
 * @returns {Array<Record<string, unknown>>}
 */
export function readMembers() {
  const state = readWebUiState();
  return state ? state.members : [];
}

// ── owner election ─────────────────────────────────────────────────────────

/**
 * Atomic owner claim under ONE locked read-reap (the whole election is
 * inside `mutate`, so two processes cannot both win):
 *   1. reap the dead owner and dead members;
 *   2. a LIVE owner exists → no write, { ok: false, reason: "owner-live" };
 *   3. candidates = live `mode:"tui"` members, plus the caller itself when
 *      not yet registered (a register/claim race must never strand the fleet
 *      ownerless — the caller's STARTED_AT is authoritative for itself);
 *   4. winner = min(startedAt, tie → lower pid); the caller wins only when
 *      it IS the winner → writes the owner entry, { ok: true };
 *      otherwise no write, { ok: false, reason: "not-winner" }.
 *
 * NOTE (plan deviation, justified): the caller must already be (or be
 * about to be) able to serve — index.ts binds the HTTP server right after a
 * successful claim and RELEASES the claim (releaseOwner) when the bind
 * fails, so ownership is never held without a server.
 * @param {number} myPid
 * @param {number} myStartedAt
 * @param {{staleMs?: number, maxRetries?: number, retryDelayMs?: number}} [opts]
 * @returns {Promise<{ok: boolean, reason?: "owner-live"|"not-winner"|"bad-args", error?: string}>}
 */
export async function claimOwnerIfWinner(myPid, myStartedAt, opts) {
  if (
    typeof myPid !== "number" ||
    !Number.isInteger(myPid) ||
    myPid <= 0 ||
    typeof myStartedAt !== "number" ||
    !Number.isFinite(myStartedAt)
  ) {
    return { ok: false, reason: "bad-args" };
  }
  let claimed = false;
  let reason;
  const res = await updateWebUiState((doc) => {
    const state = normalizeState(doc) ?? { owner: null, members: [] };
    if (state.owner) {
      reason = "owner-live";
      // No claim, but persist if reaping dropped a dead owner/member.
      const changed = reapChanged(doc, state);
      commitState(doc, state);
      return changed ? undefined : false;
    }
    const candidates = state.members.filter((m) => m.mode === "tui");
    if (!candidates.some((m) => m.pid === myPid)) {
      candidates.push({ pid: myPid, startedAt: myStartedAt, mode: "tui" });
    }
    if (candidates.length === 0) {
      reason = "not-winner";
      const changed = reapChanged(doc, state);
      commitState(doc, state);
      return changed ? undefined : false;
    }
    const winner = candidates.reduce((best, m) => {
      if (m.startedAt < best.startedAt) return m;
      if (m.startedAt === best.startedAt && m.pid < best.pid) return m;
      return best;
    });
    if (winner.pid !== myPid) {
      reason = "not-winner";
      const changed = reapChanged(doc, state);
      commitState(doc, state);
      return changed ? undefined : false;
    }
    claimed = true;
    doc.v = 1;
    doc.owner = {
      pid: myPid,
      startedAt: myStartedAt,
      claimedAt: new Date().toISOString(),
      renewedAt: Date.now(),
    };
    doc.members = state.members;
  }, opts);
  if (!res.ok) return { ok: false, error: res.error };
  return claimed ? { ok: true } : { ok: false, reason };
}

/**
 * Owner self-heal re-assert: under the lock, keep the entry when I already
 * own it (bumps `renewedAt` and writes on every call — the 5 s owner tick
 * keeps the staleness guard fresh), claim when no LIVE owner exists (write),
 * and refuse when a DIFFERENT live pid owns it (no write). The claim branch
 * (owner null) deliberately does NOT apply the oldest-member tie-break —
 * the current owner re-asserts even when an older TUI exists (self-heal by
 * design). Never throws.
 * @param {number} myPid
 * @param {number} myStartedAt
 * @param {{staleMs?: number, maxRetries?: number, retryDelayMs?: number}} [opts]
 * @returns {Promise<{ok: boolean, claimed?: boolean, reason?: "owner-live"|"bad-args", error?: string}>}
 */
export async function assertOwner(myPid, myStartedAt, opts) {
  if (
    typeof myPid !== "number" ||
    !Number.isInteger(myPid) ||
    myPid <= 0 ||
    typeof myStartedAt !== "number" ||
    !Number.isFinite(myStartedAt)
  ) {
    return { ok: false, reason: "bad-args" };
  }
  let reason;
  const res = await updateWebUiState((doc) => {
    const state = normalizeState(doc) ?? { owner: null, members: [] };
    if (state.owner && state.owner.pid === myPid) {
      reason = "already-owner";
      // Renew: bump renewedAt every tick so the owner staleness guard (see
      // normalizeState / MAX_OWNER_AGE_MS) never treats a healthy owner as
      // dead. The write now happens every 5 s owner tick; registerMember
      // already writes per tick, so this adds no new write pattern.
      state.owner.renewedAt = Date.now();
      commitState(doc, state);
      return undefined; // always write (the renewal)
    }
    if (state.owner) {
      reason = "owner-live";
      const changed = reapChanged(doc, state);
      commitState(doc, state);
      return changed ? undefined : false;
    }
    doc.v = 1;
    doc.owner = {
      pid: myPid,
      startedAt: myStartedAt,
      claimedAt: new Date().toISOString(),
      renewedAt: Date.now(),
    };
    doc.members = state.members;
  }, opts);
  if (!res.ok) return { ok: false, error: res.error };
  if (reason === "already-owner") return { ok: true };
  if (reason === "owner-live") return { ok: false, reason: "owner-live" };
  return { ok: true, claimed: true };
}

/**
 * Force-release ownership regardless of who (or what) holds it — breaks a
 * wedged election (e.g. a dead owner whose pid was reused by an unrelated
 * process, so every claim returns "owner-live" forever). Under ONE locked
 * read: owner present → doc.owner = null (members kept), commit, {
 * ok: true, released: true }; no owner → { ok: true, released: false }.
 * Self-healing, not destructive: the current LIVE owner re-asserts on its
 * next 5 s tick (assertOwner re-claims when owner is null). Never throws.
 * @param {{staleMs?: number, maxRetries?: number, retryDelayMs?: number}} [opts]
 * @returns {Promise<{ok: boolean, released: boolean, error?: string}>}
 */
export async function forceReleaseOwner(opts) {
  let released = false;
  const res = await updateWebUiState((doc) => {
    const state = normalizeState(doc) ?? { owner: null, members: [] };
    if (!state.owner) return false; // no owner → no write
    released = true;
    doc.v = 1;
    doc.owner = null;
    doc.members = state.members;
  }, opts);
  if (!res.ok) return { ok: false, released: false, error: res.error };
  return { ok: true, released };
}

/**
 * Release ownership (only valid when I am the recorded owner): cleared
 * under the lock so a successor can claim on its next tick. Used by
 * `/web-ui off` from the owner and when the owner's HTTP bind fails after
 * a claim. A no-op when I am not the recorded (live) owner. Never throws.
 * @param {number} myPid
 * @param {{staleMs?: number, maxRetries?: number, retryDelayMs?: number}} [opts]
 * @returns {Promise<{ok: boolean, released: boolean, error?: string}>}
 */
export async function releaseOwner(myPid, opts) {
  let released = false;
  const res = await updateWebUiState((doc) => {
    const state = normalizeState(doc) ?? { owner: null, members: [] };
    if (!state.owner || state.owner.pid !== myPid) return false; // not me → no write
    released = true;
    doc.v = 1;
    doc.owner = null;
    doc.members = state.members;
  }, opts);
  if (!res.ok) return { ok: false, released: false, error: res.error };
  return { ok: true, released };
}

// ── ops queue (attached TUI members) ───────────────────────────────────────

/** Hard cap on a member's pending ops queue (memory + file size). */
const OPS_QUEUE_MAX = 100;
/** Hard cap on a queued op's text: OPS_QUEUE_MAX (100) × 16 KB = ~1.6 MB
 *  per member of a document that EVERY fleet member process re-reads and
 *  re-writes under the shared settings lock. 16 KB is far beyond any
 *  realistic prompt and keeps the state file small. */
const OP_TEXT_MAX = 16 * 1024;

/**
 * Enqueue an op for a member (owner → attached TUI). Only the KNOWN fields
 * `{op, text?, deliverAs?}` are persisted (the id is added here) —
 * client-supplied extras (e.g. the removed `forceLiteral`) are stripped so
 * junk never lands in the shared state file. Refused with
 * `{ok:false, error:"ops queue full"}` when the member's queue already has
 * OPS_QUEUE_MAX pending ops (no write), and with
 * `{ok:false, error:"member not found or dead"}` when the member is absent
 * or dead (no write). Never throws.
 * @param {number} pid
 * @param {{op: string, text?: string, deliverAs?: "steer"|"followUp"}} op
 * @param {{staleMs?: number, maxRetries?: number, retryDelayMs?: number}} [opts]
 * @returns {Promise<{ok: boolean, error?: string}>}
 */
export async function queueOp(pid, op, opts) {
  if (!op || typeof op !== "object" || typeof op.op !== "string") {
    return { ok: false, error: "op must be an object with a string op" };
  }
  if (typeof op.text === "string" && op.text.length > OP_TEXT_MAX) {
    return { ok: false, error: "text too large" };
  }
  // Known fields only — see the JSDoc above.
  const entry = {
    id: randomUUID(),
    op: op.op,
    ...(typeof op.text === "string" ? { text: op.text } : {}),
    ...(op.deliverAs === "steer" || op.deliverAs === "followUp"
      ? { deliverAs: op.deliverAs }
      : {}),
  };
  let enqueued = false;
  let queueFull = false;
  const res = await updateWebUiState((doc) => {
    const state = normalizeState(doc) ?? { owner: null, members: [] };
    const member = state.members.find((m) => m.pid === pid);
    if (!member) return false; // absent or dead → refuse, no write
    if (!Array.isArray(member.ops)) member.ops = [];
    if (member.ops.length >= OPS_QUEUE_MAX) {
      queueFull = true;
      return false; // full → refuse, no write
    }
    member.ops.push(entry);
    enqueued = true;
    commitState(doc, state);
  }, opts);
  if (!res.ok) return { ok: false, error: res.error };
  if (queueFull) return { ok: false, error: "ops queue full" };
  return enqueued
    ? { ok: true }
    : { ok: false, error: "member not found or dead" };
}

/**
 * Pop (consume) MY ops — the member-side half of the queue. Fast path: a
 * lock-FREE read first; when I have no ops this returns [] without touching
 * the lock (the 250 ms poll must not hammer the shared lock). Only when ops
 * are pending does it take the lock and pop only THIS pid's ops.
 * Never throws.
 * @param {number} pid
 * @param {{staleMs?: number, maxRetries?: number, retryDelayMs?: number}} [opts]
 * @returns {Promise<{ok: boolean, ops: Array<Record<string, unknown>>, error?: string}>}
 */
export async function popMyOps(pid, opts) {
  let pending = 0;
  try {
    const state = readWebUiState();
    const member = state?.members.find((m) => m.pid === pid);
    pending = Array.isArray(member?.ops) ? member.ops.length : 0;
  } catch {
    pending = 0;
  }
  if (pending === 0) return { ok: true, ops: [] };
  let popped = [];
  const res = await updateWebUiState((doc) => {
    const state = normalizeState(doc) ?? { owner: null, members: [] };
    const member = state.members.find((m) => m.pid === pid);
    if (!member || !Array.isArray(member.ops) || member.ops.length === 0) {
      return false; // nothing to pop → no write
    }
    popped = member.ops;
    member.ops = [];
    commitState(doc, state);
  }, opts);
  if (!res.ok) return { ok: false, ops: [], error: res.error };
  return { ok: true, ops: popped };
}

// ── spawn whitelist (requirement 4) ────────────────────────────────────────

/**
 * Expand a leading `~` / `~/x` to the user's home dir; everything else is
 * resolved against the process cwd (matches getAgentDir's convention).
 * @param {string} p
 * @returns {string}
 */
export function expandHome(p) {
  if (typeof p !== "string" || p.trim().length === 0) return "";
  const trimmed = p.trim();
  if (trimmed === "~") return homedir();
  if (trimmed.startsWith("~/") || (sep === "\\" && trimmed.startsWith("~\\"))) {
    return join(homedir(), trimmed.slice(2));
  }
  return isAbsolute(trimmed) ? trimmed : resolve(trimmed);
}

/**
 * Spawn-whitelist check (pure with respect to fs state, fail-closed):
 * the candidate must exist and, after realpath (symlink resolution) on
 * BOTH sides, be equal to an allowed dir or strictly inside one. The
 * `+ sep` suffix blocks `~/projects` matching `~/projects-evil`. An empty
 * allowlist allows nothing. Never throws.
 * @param {string} candidate
 * @param {string[]} allowedDirs
 * @returns {boolean}
 */
export function isAllowedDir(candidate, allowedDirs) {
  if (typeof candidate !== "string" || candidate.trim().length === 0) {
    return false;
  }
  if (!Array.isArray(allowedDirs) || allowedDirs.length === 0) return false;
  const abs = realpathOrNull(expandHome(candidate));
  if (abs === null) return false;
  for (const raw of allowedDirs) {
    const pre = realpathOrNull(expandHome(String(raw)));
    if (pre === null) continue;
    if (abs === pre || pre === "/" || abs.startsWith(pre + sep)) return true;
  }
  return false;
}

/**
 * realpath that returns null (instead of throwing) when the path does not
 * exist or is not a string. @param {unknown} p @returns {string | null}
 */
function realpathOrNull(p) {
  if (typeof p !== "string" || p.length === 0) return null;
  try {
    return realpathSync(p);
  } catch {
    return null;
  }
}

// ── session files (resume picker) ──────────────────────────────────────────

/**
 * Pure replica of pi's cwd → session-dir encoding
 * (session-manager.js getDefaultSessionDirPath): resolve the cwd, strip one
 * leading `/` or `\`, map every `/` `\` `:` to `-`, wrap in `--…--`, and
 * join under `<agentDir>/sessions/`. Mirrored here (rather than imported)
 * because pi's encoder is a private function.
 * @param {string} cwd
 * @param {string} [agentDir] defaults to getAgentDir()
 * @returns {string}
 */
export function sessionDirForCwd(cwd, agentDir) {
  const resolvedCwd = resolve(cwd);
  const safePath = `--${resolvedCwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
  return join(agentDir ?? getAgentDir(), "sessions", safePath);
}

/**
 * List a member's own session files (for the cwd-scoped /resume picker):
 * `<agentDir>/sessions/--<encoded cwd>--/*.jsonl`, newest-first (mtime),
 * with the display name when recoverable from the file's `session_info`
 * entries (bounded tail read — display-only heuristic). At most
 * SESSIONS_LIST_MAX (100) NEWEST entries are stat + tail-read (the resume
 * picker only shows recent sessions; the cap bounds worst-case sync I/O).
 * Missing dir → []. Never throws.
 * @param {string} cwd
 * @param {{agentDir?: string}} [opts]
 * @returns {Array<{path: string, mtimeMs: number, name: string | null}>}
 */
export function listSessionsForCwd(cwd, opts) {
  const dir = sessionDirForCwd(cwd, opts?.agentDir);
  let entries;
  try {
    entries = readdirSync(dir).filter((f) => f.endsWith(".jsonl"));
  } catch {
    return [];
  }
  const out = [];
  for (const f of entries) {
    const path = join(dir, f);
    let st;
    try {
      st = statSync(path);
    } catch {
      continue;
    }
    if (!st.isFile()) continue;
    out.push({ path, mtimeMs: st.mtimeMs, name: null });
  }
  out.sort((a, b) => b.mtimeMs - a.mtimeMs);
  out.length = Math.min(out.length, SESSIONS_LIST_MAX);
  for (const s of out) {
    s.name = readSessionName(s.path);
  }
  return out;
}

/**
 * Read the LATEST `session_info` entry's name from the END of a session
 * file (bounded read of the last SESSION_NAME_TAIL_BYTES bytes; when the
 * file is larger, the first partial line of the tail is dropped). Returns
 * null when absent/recoverable. Never throws.
 * @param {string} path
 * @returns {string | null}
 */
export function readSessionName(path) {
  let size;
  try {
    size = statSync(path).size;
  } catch {
    return null;
  }
  if (size === 0) return null;
  const len = Math.min(size, SESSION_NAME_TAIL_BYTES);
  let fd;
  try {
    fd = openSync(path, "r");
    const buf = Buffer.alloc(len);
    const bytesRead = readSync(fd, buf, 0, len, size - len);
    let text = buf.toString("utf-8", 0, bytesRead);
    if (len < size) {
      const nl = text.indexOf("\n");
      if (nl >= 0) text = text.slice(nl + 1); // drop the partial first line
    }
    const lines = text.split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (!line) continue;
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      if (entry && typeof entry === "object" && entry.type === "session_info") {
        const name = typeof entry.name === "string" ? entry.name.trim() : "";
        return name.length > 0 ? name : null;
      }
    }
  } catch {
    return null;
  } finally {
    try {
      closeSync(fd);
    } catch {
      // already closed
    }
  }
  return null;
}
