// Fleet-member entries for the little-coder fleet web-UI: registration,
// refresh, removal, live listing, and the owner→member ops queue
// (attached TUI delivery).
//
// Extracted from webui-state.mjs (split — behavior unchanged).
//
// INSTANCE TOKEN (per-process identity, additive — v stays 1): every
// little-coder process mints ONE token (randomUUID) at extension load and
// rides it in its member entry (`token`). Validation rule (queueOp,
// popMyOps): the stored token and the passed token must AGREE — including
// both absent (legacy pre-token entries accept only a missing token; a
// token-bearing entry accepts only its exact token). Same-pid
// re-registration with a FOREIGN token (only possible after pid recycling
// — pids are unique among live processes) REPLACES the entry wholesale
// under the lock, dropping its stale ops queue and restarting the startedAt
// tie-break key. Reaping rules stay pid/staleness-based (there is no way to
// query "is THIS token alive?").
//
// Plain dependency-light ESM: importable both from jiti-loaded TS
// extensions (types in the sibling webui-members.d.mts) and from plain-.mjs
// scripts.

import { randomUUID } from "node:crypto";
import {
  updateWebUiState,
  normalizeState,
  reapChanged,
  commitState,
  readWebUiState,
  WEBUI_MEMBER_MAX,
} from "./webui-state-core.mjs";
import { memberTokenMatches, sanitizeToken } from "./webui-tokens.mjs";

// ── members ────────────────────────────────────────────────────────────────

/** Validate + coerce a member entry field set. @param {unknown} v */
function sanitizeString(v, max = 8192) {
  return typeof v === "string" ? v.slice(0, max) : null;
}

/**
 * Validate the caller-supplied fields of a member entry.
 * @param {{pid?: unknown, startedAt?: unknown, cwd?: unknown, mode?: unknown, parentPid?: unknown, sessionFile?: unknown, sessionName?: unknown, webChildId?: unknown, token?: unknown, subagent?: unknown}} fields
 * @returns {{ok: true, entry: import("./webui-state-core.mjs").WebUiMemberEntry} | {ok: false, error: string}}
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
    fields.mode === "tui" ||
    fields.mode === "web-rpc" ||
    fields.mode === "print"
      ? // The guard above has validated the value as one of the three
        // literals (checkjs does not narrow `unknown` via ===, hence the
        // cast).
        /** @type {"tui" | "web-rpc" | "print"} */ (fields.mode)
      : "tui";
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
  // Subagent flag (UI grouping under the parent's screen): kept only as
  // the literal boolean true, dropped otherwise. Subagent members keep
  // their real mode ("print") — owner election filters on mode "tui",
  // so the flag is display-only and can never win the owner slot.
  if (fields.subagent === true) entry.subagent = true;
  // Per-process instance token (see the header comment): kept only as a
  // non-empty string, dropped otherwise (legacy callers pass none).
  const token = sanitizeToken(fields.token);
  if (token !== undefined) entry.token = token;
  return { ok: true, entry };
}

/**
 * Upsert this process's member entry (on session_start / tick). A re-
 * registration by the SAME pid (session switch) preserves the original
 * `startedAt` — the owner tie-break must never change mid-life. Same-pid
 * re-registration under a FOREIGN token (pid recycling — the original
 * process is dead, since pids are unique among live processes) REPLACES
 * the entry wholesale under the same lock: stale ops dropped, startedAt
 * reset to the registering process's (inheriting the dead instance's old
 * startedAt would let a recycled pid win ownership elections as
 * "oldest"). Dead-pid members are reaped under the same lock. Never throws.
 * @param {{pid: number, startedAt: number, cwd: string, mode?: "tui"|"web-rpc"|"print", parentPid?: number, sessionFile?: string | null, sessionName?: string | null, token?: string, subagent?: boolean}} fields
 * @param {{staleMs?: number, maxRetries?: number, retryDelayMs?: number}} [opts]
 * @returns {Promise<{ok: boolean, error?: string}>}
 */
export async function registerMember(fields, opts) {
  const san = sanitizeMemberFields(fields);
  if (san.ok === false) return { ok: false, error: san.error };
  let memberCapReached = false;
  const res = await updateWebUiState((doc) => {
    const state = normalizeState(doc) ?? { owner: null, members: [] };
    const existing = state.members.find((m) => m.pid === fields.pid);
    if (existing) {
      // Instance-token identity (pid-recycling defense, see the header
      // comment): a same-pid entry carrying a token this caller did NOT
      // present belongs to a dead original (only a recycled pid explains a
      // same-pid re-registration with a different/missing token). Replace
      // the whole entry ATOMICALLY under this same locked read — its stale
      // ops queue is dropped and the startedAt tie-break key restarts from
      // THIS process's startedAt.
      if (
        typeof existing.token === "string" &&
        existing.token !==
          (typeof san.entry.token === "string" ? san.entry.token : undefined)
      ) {
        state.members.splice(state.members.indexOf(existing), 1, san.entry);
        commitState(doc, state);
        return;
      }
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
        existing.subagent === (san.entry.subagent === true) &&
        Array.isArray(existing.ops)
      ) {
        // Legacy upgrade: a token-less entry picks up the caller's token
        // even when NOTHING ELSE changed (the 5 s tick re-registers with
        // identical fields) — otherwise the entry would never get a token
        // and token-validated delivery against it would stay refused
        // forever. Applying a token is a change worth persisting.
        let tokenUpgraded = false;
        if (existing.token === undefined && san.entry.token !== undefined) {
          existing.token = san.entry.token;
          tokenUpgraded = true;
        }
        // Skip the write UNLESS something changed (reaping dropped a dead
        // owner/member, or the token upgrade above) — then persist.
        const changed = tokenUpgraded || reapChanged(doc, state);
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
      if (san.entry.subagent === true) existing.subagent = true;
      // Legacy upgrade: an entry written before the token existed (or by a
      // legacy caller) picks up the token on the next registration. The
      // foreign-token case is handled by the wholesale replacement above.
      if (existing.token === undefined && san.entry.token !== undefined) {
        existing.token = san.entry.token;
      }
      if (!Array.isArray(existing.ops)) existing.ops = [];
    } else if (state.members.length >= WEBUI_MEMBER_MAX) {
      // Refuse overflow instead of evicting a live member and dropping its
      // pending ops. Persist the normalized/reaped/capped document so a
      // legacy oversized file is still healed by this pass.
      memberCapReached = true;
      commitState(doc, state);
      return;
    } else {
      state.members.push(san.entry);
    }
    commitState(doc, state);
  }, opts);
  if (!res.ok) return { ok: false, error: res.error };
  if (memberCapReached) return { ok: false, error: "fleet member cap reached" };
  return { ok: true };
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
 * @returns {import("./webui-state-core.mjs").WebUiMemberEntry[]}
 */
export function readMembers() {
  const state = readWebUiState();
  return state ? state.members : [];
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
 * OPS_QUEUE_MAX pending ops (no write), with
 * `{ok:false, error:"member not found or dead"}` when the member is absent
 * or dead (no write), and with
 * `{ok:false, error:"member token mismatch"}` when the presented instance
 * token does not agree with the member entry's stored token under the
 * shared-lock rule (see the header comment; no write). Never throws.
 * @param {number} pid
 * @param {{op: string, text?: string, deliverAs?: "steer"|"followUp"}} op
 * @param {{staleMs?: number, maxRetries?: number, retryDelayMs?: number, token?: string}} [opts] `token` = the TARGET member's instance token (the caller's own snapshot read — delivery-time validation under the lock, NOT browser-supplied trust)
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
  let tokenMismatch = false;
  const res = await updateWebUiState((doc) => {
    const state = normalizeState(doc) ?? { owner: null, members: [] };
    const member = state.members.find((m) => m.pid === pid);
    if (!member) return false; // absent or dead → refuse, no write
    // Delivery-time identity check UNDER THE LOCK: even if the caller's
    // snapshot was fresh at request time, a recycled pid that re-registered
    // with a new token between the snapshot read and this locked write is
    // rejected here (the op is refused, not misdelivered).
    if (
      !memberTokenMatches(
        member,
        typeof opts?.token === "string" ? opts.token : undefined,
      )
    ) {
      tokenMismatch = true;
      return false; // no write
    }
    if (!Array.isArray(member.ops)) member.ops = [];
    if (/** @type {unknown[]} */ (member.ops).length >= OPS_QUEUE_MAX) {
      queueFull = true;
      return false; // full → refuse, no write
    }
    /** @type {unknown[]} */ (member.ops).push(entry);
    enqueued = true;
    commitState(doc, state);
  }, opts);
  if (!res.ok) return { ok: false, error: res.error };
  if (tokenMismatch) return { ok: false, error: "member token mismatch" };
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
 * Instance token: `token` is MY per-process token (the one I registered
 * with). If the entry at my pid carries a DIFFERENT token (a recycled pid —
 * the original process that queued those ops is long gone), I must NOT
 * consume that entry's ops — neither on the fast path nor under the lock
 * (the foreign entry's ops stay until the owner's queue cap or the dead
 * original's reap). A legacy token-less entry is consumed with a missing
 * token only (see the header comment's match rule). Never throws.
 * @param {number} pid
 * @param {string} [token] my per-process instance token
 * @param {{staleMs?: number, maxRetries?: number, retryDelayMs?: number}} [opts]
 * @returns {Promise<{ok: boolean, ops: Array<Record<string, unknown>>, error?: string}>}
 */
export async function popMyOps(pid, token, opts) {
  let pending = 0;
  let tokenBlocked = false;
  try {
    const state = readWebUiState();
    const member = state?.members.find((m) => m.pid === pid);
    if (member && !memberTokenMatches(member, token)) tokenBlocked = true;
    pending = Array.isArray(member?.ops) ? member.ops.length : 0;
  } catch {
    pending = 0;
  }
  if (pending === 0 || tokenBlocked) return { ok: true, ops: [] };
  let popped = [];
  const res = await updateWebUiState((doc) => {
    const state = normalizeState(doc) ?? { owner: null, members: [] };
    const member = state.members.find((m) => m.pid === pid);
    // Same identity check under the lock (re-validated: the lock-free read
    // is advisory, this is the commit point).
    if (!member || !memberTokenMatches(member, token)) return false;
    if (!Array.isArray(member.ops) || member.ops.length === 0) {
      return false; // nothing to pop → no write
    }
    popped = member.ops;
    member.ops = [];
    commitState(doc, state);
  }, opts);
  if (!res.ok) return { ok: false, ops: [], error: res.error };
  return { ok: true, ops: popped };
}
