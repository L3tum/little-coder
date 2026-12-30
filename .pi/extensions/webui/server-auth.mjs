/** Web-UI request error sanitization and failed-auth throttling. */

/**
 * Client-facing error sanitizer: absolute path-like tokens are replaced by
 * a single opaque `<path>` marker, whitespace collapsed, length capped —
 * local filesystem layout never leaks to the browser.
 *
 * Contract (L5): any path-like token → `<path>`, with NO recognizable
 * fragment left behind — not a spaced directory ("My Projects") and not the
 * filename. A path is an optional Windows drive letter, then 2+ slash- OR
 * backslash-separated segments; each segment may contain INTERNAL spaces
 * (a segment is one or more word chunks joined by spaces, e.g. `My Projects`),
 * so the whole run — leading separator through the last segment, spaces
 * included — is masked as one unit. Segment chars may be `=`, `+`, `@` and
 * non-ASCII (npm scoped `@scope/pkg+dep` deps, unicode dir names). Over-
 * masking an innocuous trailing word is safe (a sanitizer that masks too
 * much never leaks); under-masking is not, hence the whole-run mask.
 *
 * @param {string} msg the raw error message
 * @param {number} [maxLen] optional length cap applied AFTER masking
 *   (default 300). The plain error paths use the default; `safeOp` callers
 *   pass 2000 for child spawn/resume (the stderr tail must fit), and the
 *   `children` op passes the tail's own length (mask without extra
 *   truncation — the manager already caps it at STDERR_TAIL_MAX).
 */
export function sanitizeErrorMessage(msg, maxLen = 300) {
  return msg
    .replace(
      /(?:[A-Za-z]:)?(?:[\\/](?:[A-Za-z0-9._=@+\u00C0-\uFFFF-]+(?:[ \t]+[A-Za-z0-9._=@+\u00C0-\uFFFF-]+)*)){2,}/g,
      "<path>",
    )
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

/**
 * Failed-auth allowance per peer before lockout, and the fixed window the
 * failure streak is measured in. 8 free guesses per minute per peer is far
 * beyond a legitimate user's typo rate (the dashboard remembers the
 * password for the tab) while bounding BOTH the credential-brute-force
 * rate and — more importantly pre-async-KDF — the per-window KDF work an
 * attacker can force the server to do.
 */
export const AUTH_FAIL_LIMIT = 8;
export const AUTH_FAIL_WINDOW_MS = 60_000;
/** Cap on simultaneously tracked peers: bounded memory under a flood. */
const AUTH_THROTTLE_MAX_PEERS = 4096;

/**
 * Side-table key for the SHARED throttle registry (repo idiom: see
 * `__littleCoderSubprocessRegistry` in _shared/subprocess.ts and
 * `__littleCoderSessionOutlineCache` in _shared/session-history.ts). jiti
 * gives every importing extension its OWN instance of this module, so a
 * module-scope Set would be invisible to a reset reached through a
 * different module copy — the registry lives on globalThis and every
 * instance shares it. Shape: `Set<AuthThrottleInstance>`.
 */
const AUTH_THROTTLE_REGISTRY_KEY = "__littleCoderWebUiAuthThrottles";

/**
 * The throttle instance shape returned by createAuthThrottle (also the
 * element type of the shared registry).
 * @typedef {{
 *   isThrottled: (peer: string) => boolean,
 *   recordFailure: (peer: string) => void,
 *   clear: (peer: string) => void,
 *   reset: () => void,
 * }} AuthThrottleInstance
 */

/** Lazily seed + fetch the shared throttle registry (globalThis side table). */
/** @returns {Set<AuthThrottleInstance>} */
function authThrottleRegistry() {
  const g = /** @type {Record<string, unknown>} */ (globalThis);
  if (!(g[AUTH_THROTTLE_REGISTRY_KEY] instanceof Set)) {
    g[AUTH_THROTTLE_REGISTRY_KEY] = new Set();
  }
  return /** @type {Set<AuthThrottleInstance>} */ (
    g[AUTH_THROTTLE_REGISTRY_KEY]
  );
}

/**
 * Test hook: the shared throttle registry itself — the identical Set
 * stored on `globalThis.__littleCoderWebUiAuthThrottles` (seed/assert the
 * dedup; same convention as `__getSubprocessRegistry`).
 * @returns {Set<AuthThrottleInstance>}
 */
export function __getWebUiAuthThrottleRegistry() {
  return authThrottleRegistry();
}

/**
 * Test seam: wipe the streak state of EVERY throttle created by ANY module
 * instance of this file, so each test starts with a fresh (un-throttled)
 * peer budget. The lockout itself keeps standard semantics — the CORRECT
 * password does NOT bypass an active lockout — so the legitimate way for
 * a test to start clean is this reset, never an auth-path bypass: nothing
 * in the request path ever calls it.
 */
export function resetWebUiAuthThrottles() {
  for (const t of authThrottleRegistry()) {
    try {
      t.reset();
    } catch {
      // a foreign Set member installed under our key must not break the
      // sweep (defensive: the registry is a globalThis side table)
    }
  }
}

/**
 * Per-peer failed-auth throttle: a fixed-window count-then-lockout.
 *
 * Granularity + trust: keyed by the SOCKET PEER address the kernel
 * accepted, never a request header — same reasoning as originAllowed
 * (DNS rebinding): X-Forwarded-For / Host / any in-band value is
 * attacker-chosen bytes, and there is no trusted proxy in front of this
 * server; the TCP peer address is the only non-forgeable connection
 * identity (full source spoofing cannot complete a TCP handshake). On the
 * loopback bind EVERY peer is 127.0.0.1, so the throttle degrades to
 * per-server there — accepted: the loopback threat is one local user,
 * and the lockout is short (window expiry, or ANY successful auth clears
 * the streak). On the password-gated 0.0.0.0 bind the per-IP granularity
 * is what keeps one flooded address from locking out the rest of the LAN.
 *
 * Semantics: `recordFailure` starts/extends a streak; once the streak
 * reaches `limit`, `isThrottled` is true until `windowMs` after the
 * streak's FIRST failure (fixed window — an attacker who keeps trying
 * does NOT slide their own lockout). After expiry the peer gets a fresh
 * `limit`-attempt budget, so worst-case forced KDF work is
 * `limit × windowMs` — bounded. `clear` (a successful auth) wipes the
 * streak: legitimate use never accumulates lockout.
 *
 * Injectable `now` keeps tests hermetic (no real sleeps); production uses
 * Date.now.
 *
 * @param {{limit?: number, windowMs?: number, maxPeers?: number, now?: () => number}} [opts]
 */
export function createAuthThrottle(opts = {}) {
  const limit =
    typeof opts.limit === "number" && opts.limit > 0
      ? opts.limit
      : AUTH_FAIL_LIMIT;
  const windowMs =
    typeof opts.windowMs === "number" && opts.windowMs > 0
      ? opts.windowMs
      : AUTH_FAIL_WINDOW_MS;
  const maxPeers =
    typeof opts.maxPeers === "number" && opts.maxPeers > 0
      ? opts.maxPeers
      : AUTH_THROTTLE_MAX_PEERS;
  const now = typeof opts.now === "function" ? opts.now : () => Date.now();
  /** @type {Map<string, {count: number, windowStart: number}>} */
  const streaks = new Map();

  function isThrottled(peer) {
    const e = streaks.get(peer);
    if (!e) return false;
    if (now() - e.windowStart > windowMs) {
      streaks.delete(peer); // stale streak: freed, and reaped on touch
      return false;
    }
    return e.count >= limit;
  }

  function recordFailure(peer) {
    const t = now();
    const e = streaks.get(peer);
    if (!e || t - e.windowStart > windowMs) {
      streaks.set(peer, { count: 1, windowStart: t });
    } else {
      e.count += 1;
    }
    if (streaks.size > maxPeers) {
      // Evict the OLDEST streak (the nearest to expiring anyway): a flood
      // of distinct peers must not grow this Map without bound. Dropping
      // an entry only ever frees a peer whose window was nearly over.
      let oldestKey = null;
      let oldest = Infinity;
      for (const [k, v] of streaks) {
        if (v.windowStart < oldest) {
          oldest = v.windowStart;
          oldestKey = k;
        }
      }
      if (oldestKey !== null) streaks.delete(oldestKey);
    }
  }

  function clear(peer) {
    streaks.delete(peer);
  }

  /** Wipe ALL tracked peers (test seam — see resetWebUiAuthThrottles). */
  function reset() {
    streaks.clear();
  }

  /** @type {AuthThrottleInstance} */
  const throttle = { isThrottled, recordFailure, clear, reset };
  // Register on the SHARED side table so resetWebUiAuthThrottles reaches
  // this instance even when it was created through a different module copy
  // of this file (jiti per-extension instances — see the registry key).
  authThrottleRegistry().add(throttle);
  return throttle;
}
