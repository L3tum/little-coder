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

import { statSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir, readLittleCoderScope } from "./little-coder-settings.mjs";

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
 * @returns {unknown} null when unset, else the raw stored value
 */
export function readWebUiPasswordHash() {
  const scope = readLittleCoderScope(join(getAgentDir(), "settings.json"));
  const hash = scope?.namespace?.web_ui_password_hash;
  if (hash === null || hash === undefined) return null;
  return hash;
}

/**
 * TTL backstop (ms) for the web-UI password read cache below. The PRIMARY
 * freshness signal is the settings file's mtimeMs + size; the TTL is a
 * safety net for the (rare) case where a rewrite lands on the same
 * millisecond AND leaves the byte size unchanged, guaranteeing a re-read
 * within this window regardless.
 */
const PASSWORD_HASH_CACHE_TTL_MS = 500;
/**
 * settings.json path → { key, cachedAt, value }. One entry per agent dir
 * (keyed by the settings path, so a PI_CODING_AGENT_DIR change yields a fresh
 * key — nothing leaks across it, and tests that mint a temp dir per case are
 * isolated for free).
 *
 * `key` is the freshness key: `${mtimeMs}:${size}`, or null when the file is
 * absent. Node's fs.Stats does NOT expose a nanosecond timestamp (mtimeNs
 * is undefined — only the *Ms fields exist), so mtimeMs is the finest
 * mtime resolution available; the size second-guards a same-millisecond
 * rewrite, and the TTL bounds the remaining sub-millisecond same-size
 * corner case.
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
 * path, and re-checks freshness CHEAPLY via statSync: mtimeMs + size
 * unchanged AND younger than PASSWORD_HASH_CACHE_TTL_MS → reuse the cached
 * value (no readFileSync/JSON.parse); otherwise re-read + re-parse and
 * refresh the entry. The set/clear flow stays lazy-by-design: the atomic
 * settings write changes mtimeMs (and usually the size), so the NEXT request
 * re-reads and picks up the new value with no restart. A throw from the re-read PROPAGATES (readWebUiPasswordHash
 * itself never throws — a malformed file resolves to null — but the server's
 * readPasswordHash wraps the callback in try/catch and maps a throw to
 * undefined = FAIL CLOSED, the three-state contract); an erroring read is
 * never cached, so the next call retries. @returns {unknown} null when unset,
 * else the raw stored value
 */
export function readWebUiPasswordHashCached() {
  const path = join(getAgentDir(), "settings.json");
  let key = null;
  try {
    const st = statSync(path);
    key = `${st.mtimeMs}:${st.size}`;
  } catch {
    // missing file → password unset; cache the null keyed on "absent"
  }
  const now = Date.now();
  const prev = passwordHashCache.get(path);
  if (
    prev &&
    prev.key === key &&
    now - prev.cachedAt <= PASSWORD_HASH_CACHE_TTL_MS
  ) {
    return prev.value; // possibly null — reuse the parsed value
  }
  // Miss: first read, mtime/size changed, TTL expired, or the file appeared
  // or vanished. NOT wrapped in try/catch — a throw must propagate to the
  // caller's fail-closed handling (see readPasswordHash in server.mjs).
  const value = readWebUiPasswordHash();
  passwordHashCache.set(path, { key, cachedAt: now, value });
  return value;
}
