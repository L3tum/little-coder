// Shared, dependency-light (fs/path/crypto + proper-lockfile) per-session state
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
//      a flat object with any subset of those five policy keys plus an
//      `exactPrefixes` marker map. String values are always one of
//      "allow" | "deny" | "ask", and a per-entry object is a non-empty
//      plain object of string keys to those policy values. `exactPrefixes`
//      marks commands approved by dangerous_tool's "For this Session"
//      option; those entries require exact command equality, while ordinary
//      user-configured prefixes retain word-boundary prefix matching.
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
//      Each marker also stores the raw toolCallId; consume rejects missing
//      or mismatched metadata. Markers are per-id (never global) so a stale
//      one can only ever match its own call; both extensions sweep the dir
//      on session_shutdown so leftovers die with the session.
//
// DESIGN NOTES
//   - Every exported function is fail-safe (never throws; failures are
//     returned / treated as "absent" so a security prompt can never be
//     skipped or a write can never crash a tool call).
//   - Files are small flat JSON written via atomicWriteJson (0o600 temp +
//     rename, O_EXCL|O_NOFOLLOW temp) — a reader never sees a torn file.
//     Every read-modify-write (and clear/consume) runs under a per-file
//     proper-lockfile lock. ELOCKED retries use Atomics.wait, so the lock
//     works between worker threads as well as processes without changing
//     the extensions' synchronous boolean API.
//   - Session and toolCall ids are sanitized to [A-Za-z0-9._-]. Whenever
//     sanitization changes the id (or the id is overlong), a sha256-based
//     suffix/fallback keeps ids with the same sanitized form distinct.
//   - getAgentDir() comes from little-coder-settings.mjs ($PI_CODING_AGENT_DIR
//     or ~/.pi/agent) — the same dir as settings.json, so tests that point
//     PI_CODING_AGENT_DIR at a scratch dir are hermetic for free.

import { mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createHash } from "node:crypto";
import * as path from "node:path";
import lockfile from "proper-lockfile";

import { getAgentDir } from "./little-coder-settings.mjs";
import { atomicWriteJson } from "./atomic-write.mjs";

const POLICIES = new Set(["allow", "deny", "ask"]);
const OVERRIDE_KEYS = [
  "python",
  "typescript",
  "dangerous",
  "paths",
  "prefixes",
  "exactPrefixes",
];
// The two keys that may ALSO hold a per-entry object (string → policy);
// the three sandbox scopes stay string-only.
const PER_ENTRY_KEYS = new Set(["paths", "prefixes"]);

const SECURITY_LOCK_STALE_MS = 30_000;
const SECURITY_LOCK_TIMEOUT_MS = 10_000;
const SECURITY_LOCK_RETRY_MS = 2;
// Atomics.wait is the synchronous, worker-thread-safe sleep used while a
// sibling thread/process holds the small per-file critical section.
const securityLockWait = new Int32Array(new SharedArrayBuffer(4));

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
  const out = Object.create(null);
  for (const [k, v] of Object.entries(value)) {
    if (typeof k !== "string" || k.length === 0) continue;
    if (typeof v === "string" && POLICIES.has(v)) out[k] = v;
  }
  return out;
}

/** Parse the dangerous_tool exact-command marker map. Only true values are
 * retained; malformed entries are dropped individually, like policy entries. */
function parseExactPrefixObject(value) {
  if (!isPlainObject(value)) return null;
  const out = Object.create(null);
  for (const [command, exact] of Object.entries(value)) {
    if (command.length > 0 && exact === true) out[command] = true;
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
 * Filesystem-safe name for a session / toolCall id. Ordinary safe ids keep
 * their existing names. If sanitization changes the id, append a hash of
 * the ORIGINAL id: replacing several different characters with "-" would
 * otherwise route distinct sessions/calls to one file. Overlong ids use the
 * hashed fallback directly. Safe ids that look like either generated form
 * are hashed too, preventing a deliberate lookalike from colliding with a
 * generated name. Returns null for non-strings / empty input.
 */
export function sanitizeSecurityId(id) {
  if (typeof id !== "string" || id.length === 0) return null;
  const s = id.replace(/[^A-Za-z0-9._-]/g, "-");
  const digest = () =>
    createHash("sha256")
      // UTF-16LE preserves every JS code unit, including lone surrogates
      // (UTF-8 would replace distinct lone surrogates with U+FFFD).
      .update(id, "utf16le")
      .digest("hex")
      .slice(0, 16);
  if (s.length > 64) return "h-" + digest();
  if (s !== id) return `${s}-h-${digest()}`;
  // Reserve both generated shapes so a safe id cannot collide with the
  // hashed name of a different, transformed id.
  if (/^h-[0-9a-f]{16}$/.test(s) || /-h-[0-9a-f]{16}$/.test(s))
    return "h-" + digest();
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
 * Run one small synchronous critical section under the lock sidecar for
 * `file`. proper-lockfile supplies atomic mkdir/stale-lock handling across
 * threads and processes; its sync API deliberately has no retry loop, so
 * retry ELOCKED here with Atomics.wait rather than busy-spinning. A timeout
 * throws to the public fail-safe wrapper, which returns false.
 */
function withSecurityFileLock(file, operation) {
  mkdirSync(path.dirname(file), { recursive: true });
  const deadline = Date.now() + SECURITY_LOCK_TIMEOUT_MS;
  let release;
  while (true) {
    try {
      release = lockfile.lockSync(file, {
        realpath: false,
        stale: SECURITY_LOCK_STALE_MS,
        onCompromised: () => {
          // A stale/acquired sidecar is recovered by the next lock attempt.
          // Never let a timer compromise crash a tool call.
        },
      });
      break;
    } catch (error) {
      const code =
        typeof error === "object" && error !== null && "code" in error
          ? String(error.code)
          : undefined;
      if (code !== "ELOCKED" || Date.now() >= deadline) throw error;
      Atomics.wait(securityLockWait, 0, 0, SECURITY_LOCK_RETRY_MS);
    }
  }
  try {
    return operation();
  } finally {
    release();
  }
}

/**
 * Read this session's security overrides.
 * @returns a plain object with any subset of
 *   `{ python?, typescript?, dangerous?, paths?, prefixes?, exactPrefixes? }`
 *   where the sandbox scopes are "allow" | "deny" | "ask" strings and
 *   paths/prefixes are EITHER a blanket policy string OR a non-empty plain
 *   object of string keys to policy values (per-entry). `exactPrefixes` is
 *   a map of command strings to `true` for dangerous_tool approvals — or
 *   null when the session has no overrides (missing/unreadable/malformed
 *   file, unknown id — never throws). Structurally broken docs (not a JSON
 *   object) → null;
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
      if (key === "exactPrefixes") {
        const entries = parseExactPrefixObject(v);
        if (entries && Object.keys(entries).length > 0) out[key] = entries;
        continue;
      }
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
 * Merge `partial` into this session's overrides (serialized read-modify-write).
 * Keys are limited to the five policy override keys plus `exactPrefixes`:
 *   - exactPrefixes overlays survive blanket prefix strings and per-entry
 *     ask/deny writes. Ordinary allow updates/removals clear only their own
 *     overlay; exactPrefixes later in the same call can set it again.
 *   - a policy string SETS the key to that value (all five policy keys, as
 *     before); `exactPrefixes` is a separate command-to-true marker map;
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
    // The authoritative read MUST happen inside the per-session lock:
    // workers in other isolates cannot share an in-memory queue.
    return withSecurityFileLock(file, () => {
      const current = readSecuritySessionOverrides(sessionId) ?? {};
      /** @type {Record<string, any>} */
      const next = { ...current };
      const input = isPlainObject(partial) ? partial : {};
      const removeExact = (command) => {
        if (!isPlainObject(next.exactPrefixes)) return;
        const exact = Object.assign(Object.create(null), next.exactPrefixes);
        delete exact[command];
        if (Object.keys(exact).length > 0) next.exactPrefixes = exact;
        else delete next.exactPrefixes;
      };

      // Apply the ordinary policy keys first. exactPrefixes is applied below
      // so one call can atomically write both an approval and its exact marker.
      for (const [key, value] of Object.entries(input)) {
        if (key === "exactPrefixes" || !OVERRIDE_KEYS.includes(key)) continue;
        if (value === null || value === undefined) {
          delete next[key];
          if (key === "prefixes") delete next.exactPrefixes;
          continue;
        }
        if (typeof value === "string") {
          if (POLICIES.has(value)) {
            next[key] = value;
            // Blanket prefix policies and exact-command overlays are
            // orthogonal. In particular, do not discard approvals here.
          }
          continue;
        }
        if (PER_ENTRY_KEYS.has(key) && isPlainObject(value)) {
          const existing = next[key];
          if (isPlainObject(existing)) {
            // Merge into the existing per-entry map, entry by entry. An
            // ordinary allow or removal turns the command back into a normal
            // prefix. Ask/deny writes retain the exact overlay; exactPrefixes
            // below can also set or clear it explicitly in the same call.
            const merged = Object.assign(Object.create(null), existing);
            for (const [entryKey, entryValue] of Object.entries(value)) {
              if (typeof entryKey !== "string" || entryKey.length === 0)
                continue;
              if (entryValue === null || entryValue === undefined) {
                delete merged[entryKey];
                if (key === "prefixes") removeExact(entryKey);
              } else if (
                typeof entryValue === "string" &&
                POLICIES.has(entryValue)
              ) {
                merged[entryKey] = entryValue;
                if (key === "prefixes" && entryValue === "allow")
                  removeExact(entryKey);
              }
              // invalid values are skipped (never persisted)
            }
            if (Object.keys(merged).length > 0) next[key] = merged;
            else delete next[key]; // emptied by removals → field gone
          } else {
            // Blanket string (or absent) → the per-entry object takes over.
            const incoming = parsePerEntryObject(value);
            if (incoming && Object.keys(incoming).length > 0) {
              // Replacing a blanket/absent map does not erase unrelated
              // overlays. Ordinary allows clear only their own old marker;
              // ask/deny entries and same-call exactPrefixes survive below.
              next[key] = incoming;
              if (key === "prefixes") {
                for (const [command, policy] of Object.entries(incoming)) {
                  if (policy === "allow") removeExact(command);
                }
              }
            }
          }
        }
        // anything else (wrong key type, bad object for a string-only key)
        // is skipped — never persisted
      }

      if (Object.prototype.hasOwnProperty.call(input, "exactPrefixes")) {
        const value = input.exactPrefixes;
        if (value === null || value === undefined) {
          delete next.exactPrefixes;
        } else if (isPlainObject(value)) {
          const existing = isPlainObject(next.exactPrefixes)
            ? Object.assign(Object.create(null), next.exactPrefixes)
            : Object.create(null);
          for (const [command, exact] of Object.entries(value)) {
            if (command.length === 0) continue;
            if (exact === true) existing[command] = true;
            else if (exact === false || exact === null || exact === undefined)
              delete existing[command];
            // invalid values are skipped (never persisted)
          }
          if (Object.keys(existing).length > 0) next.exactPrefixes = existing;
          else delete next.exactPrefixes;
        }
      }

      if (Object.keys(next).length === 0) {
        rmSync(file, { force: true });
        return true;
      }
      mkdirSync(sessionDir(), { recursive: true });
      atomicWriteJson(file, next);
      return true;
    });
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
    return withSecurityFileLock(file, () => {
      rmSync(file, { force: true });
      return true;
    });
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
    return withSecurityFileLock(file, () => {
      // The filename is only a lookup hint. Persist the RAW id as metadata
      // too, so consume can reject a missing or mismatched binding instead
      // of trusting any well-formed JSON object at that path.
      atomicWriteJson(file, { toolCallId, at: Date.now() });
      return true;
    });
  } catch {
    return false;
  }
}

/**
 * Consume (read + unlink) the gate-approval marker for this tool call.
 * @returns {boolean} true when a valid marker for exactly this id existed
 *   (i.e. the gate just obtained explicit human approval for this exact
 *   command) and was removed. Missing/unreadable/malformed, a missing
 *   toolCallId metadata field, or a mismatched id → false. Legacy markers
 *   without that binding fail closed (the extra security prompt still runs).
 *   Never throws.
 */
export function consumeGateApproval(toolCallId) {
  try {
    const file = approvalFile(toolCallId);
    if (!file) return false;
    // Serializing consume with mark makes read+unlink exactly-once even
    // when two worker threads race to consume the same approval.
    return withSecurityFileLock(file, () => {
      const raw = readFileSync(file, "utf-8");
      const doc = JSON.parse(raw); // malformed → treated as absent
      if (typeof doc !== "object" || doc === null || Array.isArray(doc))
        return false;
      if (doc.toolCallId !== toolCallId) return false;
      rmSync(file, { force: true });
      return true;
    });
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
