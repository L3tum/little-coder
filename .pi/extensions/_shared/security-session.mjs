// Shared, dependency-light (fs/path/crypto only) per-session security state
// for little-coder's two gate extensions (permission-gate + security):
//
//   1. SECURITY-SESSION OVERRIDES — per-session policies that beat
//      every other scope for the session's lifetime:
//        python / typescript / dangerous   (the sandbox scopes; the old
//                                           in-memory /sandbox-session
//                                           overrides, now file-backed so
//                                      /security and /insecure-session can
//                                           show and manage them) — STRING
//                                           VALUES ONLY
//        paths    EITHER a blanket policy applied to EVERY protected-path /
//                 write-target check for the session (string value) OR a
//                 per-entry object {"<normalized path key>": policy} — a
//                 per-entry value wins over the blanket for its exact path
//        prefixes EITHER a blanket policy applied to EVERY command-prefix
//                 policy decision for the session (string value) OR a
//                 per-entry object {"<prefix>": policy} — within the session
//                 set the longest matching prefix wins, and any session
//                 per-entry value wins over the blanket
//      Stored at <agentDir>/security-session/<sanitized-session-id>.json as
//      a flat object with any subset of those five keys; string values are
//      always one of "allow" | "deny" | "ask", and a per-entry object is a
//      non-empty plain object of string keys to those policy values.
//      Backward-compatible: files written before per-entry support (string
//      values only) read exactly as before.
//
//   2. GATE-APPROVAL MARKERS — when permission-gate's ask prompt is
//      APPROVED for a specific tool call, it drops a marker file named by
//      that call's unique `toolCallId` at
//      <agentDir>/security-approval/<sanitized-id>.json. The security
//      extension CONSUMES (read+unlink) the marker for the same id before
//      its destructive-pattern confirm: one explicit human approval for
//      this exact command must not be double-charged by a second prompt.
//      Markers are per-id (never global) so a stale one can only ever
//      match its own call; both extensions sweep the dir on
//      session_shutdown so leftovers die with the session.
//
// DESIGN NOTES
//   - Every exported function is fail-safe (never throws; failures are
//     returned / treated as "absent" so a security prompt can never be
//     skipped or a write can never crash a tool call).
//   - Files are small flat JSON written via atomicWriteJson (0o600 temp +
//     rename, O_EXCL|O_NOFOLLOW temp) — a reader never sees a torn file.
//     No lockfile: writers are the session's own command handlers (one at
//     a time per process) and the stores are per-session / per-call.
//   - Session and toolCall ids are sanitized to [A-Za-z0-9._-]; ids that
//     sanitize to nothing (or overlong) fall back to a sha256-based name
//     so distinct ids stay distinct.
//   - getAgentDir() comes from little-coder-settings.mjs ($PI_CODING_AGENT_DIR
//     or ~/.pi/agent) — the same dir as settings.json, so tests that point
//     PI_CODING_AGENT_DIR at a scratch dir are hermetic for free.

import { mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createHash } from "node:crypto";
import * as path from "node:path";

import { getAgentDir } from "./little-coder-settings.mjs";
import { atomicWriteJson } from "./atomic-write.mjs";

const POLICIES = new Set(["allow", "deny", "ask"]);
const OVERRIDE_KEYS = [
  "python",
  "typescript",
  "dangerous",
  "paths",
  "prefixes",
];
// The two keys that may ALSO hold a per-entry object (string → policy);
// the three sandbox scopes stay string-only.
const PER_ENTRY_KEYS = new Set(["paths", "prefixes"]);

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Filter one per-entry override value down to the valid entries
 * (non-empty string key → one of the three policy words). Invalid entries
 * are dropped individually — a bad value never poisons the rest of the
 * object (mirrors the doc-level rule: malformed → the key is dropped, not
 * the whole doc). @returns a plain object (possibly empty) or null when
 * `value` is not a plain object at all.
 */
function parsePerEntryObject(value) {
  if (!isPlainObject(value)) return null;
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof k !== "string" || k.length === 0) continue;
    if (typeof v === "string" && POLICIES.has(v)) out[k] = v;
  }
  return out;
}

function sessionDir() {
  return path.join(getAgentDir(), "security-session");
}
function approvalDir() {
  return path.join(getAgentDir(), "security-approval");
}

/**
 * Filesystem-safe name for a session / toolCall id. Keeps
 * [A-Za-z0-9._-]; anything else becomes "-". Ids that sanitize to the empty
 * string (all-symbol ids) or longer than 64 chars fall back to
 * "h-<sha256 hex prefix>" so distinct ids stay distinct. Returns null for
 * non-strings / empty input.
 */
export function sanitizeSecurityId(id) {
  if (typeof id !== "string" || id.length === 0) return null;
  const s = id.replace(/[^A-Za-z0-9._-]/g, "-");
  if (s.length === 0 || s.length > 64)
    return "h-" + createHash("sha256").update(id).digest("hex").slice(0, 16);
  return s;
}

function overrideFile(sessionId) {
  const name = sanitizeSecurityId(sessionId);
  if (!name) return null;
  return path.join(sessionDir(), `${name}.json`);
}

function approvalFile(toolCallId) {
  const name = sanitizeSecurityId(toolCallId);
  if (!name) return null;
  return path.join(approvalDir(), `${name}.json`);
}

/**
 * Read this session's security overrides.
 * @returns a plain object with any subset of
 *   `{ python?, typescript?, dangerous?, paths?, prefixes? }` where the
 *   sandbox scopes are "allow" | "deny" | "ask" strings and paths/prefixes
 *   are EITHER a blanket policy string OR a non-empty plain object of
 *   string keys to policy values (per-entry) — or null when the session
 *   has no overrides (missing/unreadable/malformed file, unknown id —
 *   never throws). Structurally broken docs (not a JSON object) → null;
 *   an individual bad VALUE only drops that key (a per-entry object with
 *   every value invalid, or an empty object, is treated as absent).
 */
export function readSecuritySessionOverrides(sessionId) {
  try {
    const file = overrideFile(sessionId);
    if (!file) return null;
    let raw;
    try {
      raw = readFileSync(file, "utf-8");
    } catch {
      return null; // no file → no overrides
    }
    const doc = JSON.parse(raw);
    if (typeof doc !== "object" || doc === null || Array.isArray(doc))
      return null;
    const out = {};
    for (const key of OVERRIDE_KEYS) {
      const v = doc[key];
      if (typeof v === "string") {
        if (POLICIES.has(v)) out[key] = v;
        continue;
      }
      if (PER_ENTRY_KEYS.has(key)) {
        const entries = parsePerEntryObject(v);
        // Empty object (or everything invalid) → treated as absent.
        if (entries && Object.keys(entries).length > 0) out[key] = entries;
      }
      // Any other shape for this key → the key is dropped, not the doc.
    }
    return Object.keys(out).length > 0 ? out : null;
  } catch {
    return null;
  }
}

/**
 * Merge `partial` into this session's overrides (read-modify-write, atomic).
 * Keys are limited to the five override keys:
 *   - a policy string SETS the key to that value (all five keys, as before);
 *   - `null`/`undefined` REMOVES the key;
 *   - for `paths`/`prefixes` only, a plain object of string keys to policy
 *     values (or `null`/`undefined`) is merged PER ENTRY: listed keys are
 *     set/updated, `null`/`undefined` removes that one entry, invalid values
 *     are skipped. An object written where a blanket string sits REPLACES
 *     the blanket (and vice versa — a string wipes the entry map); when the
 *     merged object becomes empty the field is removed.
 * When the result is empty the file is deleted.
 * @returns {boolean} true when the store is now consistent with the request
 *   (including no-ops); false on any failure (bad session id, IO error).
 *   Never throws.
 */
export function writeSecuritySessionOverrides(sessionId, partial) {
  try {
    const file = overrideFile(sessionId);
    if (!file) return false;
    const current = readSecuritySessionOverrides(sessionId) ?? {};
    const next = { ...current };
    for (const [key, value] of Object.entries(partial ?? {})) {
      if (!OVERRIDE_KEYS.includes(key)) continue;
      if (value === null || value === undefined) {
        delete next[key];
        continue;
      }
      if (typeof value === "string") {
        if (POLICIES.has(value)) next[key] = value;
        continue;
      }
      if (PER_ENTRY_KEYS.has(key) && isPlainObject(value)) {
        const existing = next[key];
        if (isPlainObject(existing)) {
          // Merge into the existing per-entry map, entry by entry.
          for (const [entryKey, entryValue] of Object.entries(value)) {
            if (typeof entryKey !== "string" || entryKey.length === 0) continue;
            if (entryValue === null || entryValue === undefined)
              delete existing[entryKey];
            else if (typeof entryValue === "string" && POLICIES.has(entryValue))
              existing[entryKey] = entryValue;
            // invalid values are skipped (never persisted)
          }
          if (Object.keys(existing).length > 0) next[key] = existing;
          else delete next[key]; // emptied by removals → field gone
        } else {
          // Blanket string (or absent) → the per-entry object takes over.
          const incoming = parsePerEntryObject(value);
          if (incoming && Object.keys(incoming).length > 0)
            next[key] = incoming;
        }
      }
      // anything else (wrong key type, bad object for a string-only key)
      // is skipped — never persisted
    }
    if (Object.keys(next).length === 0) {
      rmSync(file, { force: true });
      return true;
    }
    mkdirSync(sessionDir(), { recursive: true });
    atomicWriteJson(file, next);
    return true;
  } catch {
    return false;
  }
}

/**
 * Clear ALL of this session's security overrides (deletes the store file).
 * Idempotent; never throws.
 * @returns {boolean} true when the session now has no overrides (including
 *   when it never did).
 */
export function clearSecuritySessionOverrides(sessionId) {
  try {
    const file = overrideFile(sessionId);
    if (!file) return true;
    rmSync(file, { force: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * Record that the permission-gate ask prompt was APPROVED for this exact
 * tool call (marker file named by the call's unique id). Fail-safe, never
 * throws; a failure only forfeits the double-prompt suppression (the
 * security confirm still fires — strictly safer).
 */
export function markGateApproval(toolCallId) {
  try {
    const file = approvalFile(toolCallId);
    if (!file) return false;
    mkdirSync(approvalDir(), { recursive: true });
    atomicWriteJson(file, { at: Date.now() });
    return true;
  } catch {
    return false;
  }
}

/**
 * Consume (read + unlink) the gate-approval marker for this tool call.
 * @returns {boolean} true when a valid marker for exactly this id existed
 *   (i.e. the gate just obtained explicit human approval for this exact
 *   command) and was removed. Missing/unreadable/malformed → false.
 *   Never throws.
 */
export function consumeGateApproval(toolCallId) {
  try {
    const file = approvalFile(toolCallId);
    if (!file) return false;
    const raw = readFileSync(file, "utf-8");
    const doc = JSON.parse(raw); // malformed → treated as absent
    if (typeof doc !== "object" || doc === null || Array.isArray(doc))
      return false;
    rmSync(file, { force: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * Delete every marker in the approval dir (idempotent; a missing dir is a
 * no-op). Both extensions call this on session_shutdown — leftovers die
 * with the session. Never throws.
 */
export function sweepSecurityApprovalDir() {
  try {
    const dir = approvalDir();
    for (const entry of readdirSync(dir)) {
      if (entry.endsWith(".json")) {
        try {
          rmSync(path.join(dir, entry), { force: true });
        } catch {
          /* best-effort */
        }
      }
    }
  } catch {
    /* dir missing → nothing to sweep */
  }
}
