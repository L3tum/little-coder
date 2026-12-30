// Web-UI password hashing: credential-record validation + (cached) readers
// of the stored v2 salted-PBKDF2 record.
//
// Extracted from webui-state.mjs (split — behavior unchanged). The
// PLAINTEXT password is never stored — the stored value is the v2
// salted-PBKDF2 credential record `{ v: 2, salt, iter, hash }` (built by
// /web-ui-password in webui/commands.ts; the server validates + re-derives
// it in webui/server.mjs). Format validation and the FAIL-CLOSED gate live
// in the server's readPasswordHash, so a present-but-malformed hash locks
// the dashboard (fail-closed) instead of silently opening it.
//
// Plain dependency-light ESM (node:fs + little-coder-settings.mjs):
// importable both from jiti-loaded TS extensions (types in the sibling
// webui-password.d.mts) and from plain-.mjs scripts.

import { lstatSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "./little-coder-settings.mjs";

/**
 * Is `v` a well-formed v2 web-UI credential record — the salted PBKDF2
 * record `/web-ui-password` stores (`{v:2, salt, iter, hash}`)? Pure shape
 * check: a (non-array) object with `v === 2`, a 64-hex (32-byte) `salt`, a
 * positive-integer `iter`, and a 64-hex (32-byte) `hash`. A legacy bare
 * 64-hex sha256 (or any other shape) is MALFORMED, not a credential.
 *
 * Single source of truth for the format validation: the web-UI server's
 * readPasswordHash (webui/server.mjs — the fail-closed gate) and the
 * /web-ui command (webui/commands.ts) both import THIS function; do not
 * re-implement the hex checks locally.
 * @param {{v?: unknown, salt?: unknown, iter?: number, hash?: unknown} | null} v the raw stored settings value
 * @returns {boolean}
 */
export function isCredentialRecord(v) {
  return (
    typeof v === "object" &&
    v !== null &&
    !Array.isArray(v) &&
    v.v === 2 &&
    typeof v.salt === "string" &&
    /^[0-9a-f]{64}$/.test(v.salt) &&
    Number.isInteger(v.iter) &&
    v.iter > 0 &&
    typeof v.hash === "string" &&
    /^[0-9a-f]{64}$/.test(v.hash)
  );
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
 * PLAINTEXT password is never stored — the stored value is the v2 salted-
 * PBKDF2 credential record `{ v: 2, salt, iter, hash }` (built by
 * /web-ui-password; the server validates + re-derives it). Never throws.
 *
 * The three states are intentional: `null` means the settings file (or the
 * credential key) is legitimately absent, the raw value is returned for a
 * present credential (including a malformed one), and `undefined` means the
 * settings file itself is malformed or unreadable. The last state must not
 * be confused with an absent password: the server treats it as unknown and
 * fails closed. Reading the file directly here is necessary because
 * readLittleCoderScope intentionally collapses missing and malformed files
 * to the same null result.
 * @returns {unknown} null when unset, a raw stored value, or undefined when
 * the settings document cannot be read/validated
 */
export function readWebUiPasswordHash() {
  const path = join(getAgentDir(), "settings.json");
  let raw;
  try {
    raw = readFileSync(path, "utf-8");
  } catch (err) {
    // ENOENT is the only legitimate missing-file result. A dangling settings
    // symlink also reports ENOENT from readFileSync, but lstat proves that
    // the directory entry exists, so it is unreadable rather than absent.
    if (err?.code === "ENOENT") {
      try {
        lstatSync(path);
      } catch (lstatErr) {
        if (lstatErr?.code === "ENOENT") return null;
      }
    }
    return undefined;
  }

  let doc;
  try {
    doc = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    return undefined;
  }
  if (!Object.prototype.hasOwnProperty.call(doc, "little_coder")) {
    return null;
  }
  const ns = doc.little_coder;
  if (!ns || typeof ns !== "object" || Array.isArray(ns)) {
    return undefined;
  }
  if (!Object.prototype.hasOwnProperty.call(ns, "web_ui_password_hash")) {
    return null;
  }
  const hash = ns.web_ui_password_hash;
  // JSON cannot contain undefined; retain the historical explicit-null
  // behavior while preserving every other raw value for server validation.
  return hash === undefined ? null : hash;
}

/**
 * TTL backstop (ms) for the web-UI password read cache below. The PRIMARY
 * freshness signal is the settings file's mtimeMs + ctimeMs + size; the TTL
 * is a safety net for the (rare) case where a rewrite lands on the same
 * timestamps AND leaves the byte size unchanged, guaranteeing a re-read
 * within this window regardless.
 */
const PASSWORD_HASH_CACHE_TTL_MS = 500;
/**
 * settings.json path → { key, cachedAt, value }. One entry per agent dir
 * (keyed by the settings path, so a PI_CODING_AGENT_DIR change yields a fresh
 * key — nothing leaks across it, and tests that mint a temp dir per case are
 * isolated for free).
 *
 * `key` is the freshness key: `${mtimeMs}:${ctimeMs}:${size}`, or null when
 * the file is absent. ctime catches permission/metadata changes and rewrites
 * that restore mtime; the TTL bounds same-timestamp corner cases. Node's
 * fs.Stats does NOT expose a nanosecond timestamp (mtimeNs is undefined —
 * only the *Ms fields exist), so the TTL remains a necessary backstop.
 */
const passwordHashCache = new Map();

/**
 * Per-request (memoized) reader for the web-UI password hash. The ONLY
 * difference from readWebUiPasswordHash() is the cache. The server consults
 * its getPasswordHash() callback on EVERY /api/* and /events request (so a
 * /web-ui-password set/clear applies without a restart), so leaving this
 * unmemoized meant a synchronous readFileSync + JSON.parse of the GLOBAL
 * settings file on every request (~3-4 blocking reads/s at idle, even with
 * no password set). This memoizes the PARSED value, keyed by the settings
 * path, and re-checks freshness CHEAPLY via statSync: mtimeMs + ctimeMs +
 * size unchanged AND younger than PASSWORD_HASH_CACHE_TTL_MS → reuse the cached
 * value (no readFileSync/JSON.parse); otherwise re-read + re-parse and
 * refresh the entry. The set/clear flow stays lazy-by-design: the atomic
 * settings write changes mtimeMs (and usually the size), so the NEXT request
 * re-reads and picks up the new value with no restart. The pure reader
 * returns undefined for a malformed/unreadable settings document; that
 * unknown state is deliberately NOT cached, so the next request retries and
 * heals immediately. The server maps undefined (and a callback throw) to
 * fail-closed. @returns {unknown} null when unset, a raw stored value, or
 * undefined when the settings document cannot be read/validated
 */
export function readWebUiPasswordHashCached() {
  const path = join(getAgentDir(), "settings.json");
  let key = null;
  let forceRead = false;
  try {
    const st = statSync(path);
    key = `${st.mtimeMs}:${st.ctimeMs}:${st.size}`;
  } catch (err) {
    if (err?.code === "ENOENT") {
      // stat follows symlinks, so ENOENT can mean either a missing file or
      // a dangling settings symlink. lstat distinguishes them; the latter
      // must go through the strict reader instead of reusing cached null.
      try {
        lstatSync(path);
        forceRead = true;
      } catch (lstatErr) {
        if (lstatErr?.code !== "ENOENT") forceRead = true;
      }
    } else {
      // Do not let a cached absent value hide an unreadable stat result.
      forceRead = true;
    }
  }
  const now = Date.now();
  const prev = passwordHashCache.get(path);
  if (
    !forceRead &&
    prev &&
    prev.key === key &&
    now - prev.cachedAt <= PASSWORD_HASH_CACHE_TTL_MS
  ) {
    return prev.value; // possibly null — reuse the parsed value
  }
  // Miss: first read, freshness key changed, TTL expired, or the file
  // appeared or vanished. NOT wrapped in try/catch — a throw must propagate to the
  // caller's fail-closed handling (see readPasswordHash in server.mjs).
  const value = readWebUiPasswordHash();
  if (value === undefined) {
    // Never memoize an unknown settings state: a malformed file may be
    // repaired without changing the cached freshness key.
    passwordHashCache.delete(path);
  } else {
    passwordHashCache.set(path, { key, cachedAt: now, value });
  }
  return value;
}
