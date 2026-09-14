// Shared state + election core for the little-coder fleet web-UI.
//
// One state file — `<agentDir>/little-coder-webui.json` (sibling of
// settings.json), a JSON OBJECT root:
//
//   {
//     "v":       1,   // schema version; unknown FUTURE versions are
//                     // rejected by normalizeState (treated as unusable)
//     "owner":   { "pid": N, "startedAt": 1794357600000, "claimedAt": "iso",
//                  "renewedAt"?: N, "token"?: "uuid" } | null,
//     "members": [
//       { "pid": N, "startedAt": N, "cwd": "/abs", "sessionFile": "…jsonl"|null,
//         "sessionName": "…"|null, "mode": "tui"|"web-rpc", "parentPid"?: N,
//         "webChildId"?: N, "token"?: "uuid",
//         "ops": [ { "id": "uuid", "op": "send"|"abort"|"compact",
//                    "text"?: "…", "deliverAs"?: "steer"|"followUp" } ] }
//     ]
//   }
//
// INSTANCE TOKEN (per-process identity, additive — v stays 1): every
// little-coder process mints ONE token (randomUUID) at extension load and
// rides it in its member entry (`token`) and, when it claims ownership, in
// the owner entry. Validation rule (queueOp, popMyOps): the stored token
// and the passed token must AGREE — including both absent (legacy
// pre-token entries accept only a missing token; a token-bearing entry
// accepts only its exact token). Same-pid re-registration with a FOREIGN
// token (only possible after pid recycling — pids are unique among live
// processes) REPLACES the entry wholesale under the lock, dropping its
// stale ops queue and restarting the startedAt tie-break key. A LIVE
// same-pid owner entry with a foreign token (assertOwner) is TAKEN OVER
// (re-stamped with the caller's startedAt + token). Reaping rules stay
// pid/staleness-based (there is no way to query "is THIS token alive?").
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
  realpathSync,
  statSync,
} from "node:fs";
import { open, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve, sep } from "node:path";
import { randomUUID } from "node:crypto";
import { getAgentDir, readLittleCoderScope } from "./little-coder-settings.mjs";
import { updateSettingsFile } from "./settings-write.mjs";
import { pidAlive } from "./concurrency.mjs";

/**
 * DEFAULT loopback port for the fleet web-UI (overridable — see
 * getWebUiPort; the server enforces same-origin checks on /api/* + /events
 * against the ACTUAL bound port — see webui/server.mjs).
 */
export const WEBUI_PORT = 15151;
/** State file name (sibling of settings.json in the agent dir). */
export const WEBUI_STATE_FILE = "little-coder-webui.json";
/**
 * Per-source "already warned" latches so a present-but-invalid port source
 * warns AT MOST ONCE per process (the 5 s tick would otherwise spam the
 * console on every call).
 */
const portWarned = { env: false, settings: false };

/**
 * Validate ONE web-UI port source. Absent (null/undefined, empty env
 * string) → null silently. Present but invalid (not an integer,
 * < 0, > 65535) → null, with a ONE-TIME console.warn (per-source latch in
 * `portWarned`). A valid 0 comes back as 0 (ephemeral), so null is the
 * "not a valid port" sentinel. Never throws.
 * @param {unknown} raw the env string or the settings value
 * @param {"env"|"settings"} warnKey which latch to use for the one-time warn
 * @returns {number | null}
 */
function parsePortSource(raw, warnKey) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "string" && raw.trim().length === 0) return null;
  const value = typeof raw === "string" ? Number(raw.trim()) : raw;
  if (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= 65535
  ) {
    return value;
  }
  if (!portWarned[warnKey]) {
    portWarned[warnKey] = true;
    console.warn(
      `little-coder: ignoring invalid web-UI port ${JSON.stringify(raw)} — ` +
        `must be an integer 0-65535; falling back to the next port source`,
    );
  }
  return null;
}

/**
 * Resolve the fleet web-UI port: `WEBUI_PORT` env var → global settings
 * `little_coder.web_ui_port` → the default WEBUI_PORT (15151). Each source
 * must be an integer 0 <= p <= 65535 (0 = ephemeral, allowed); a
 * present-but-invalid source is silently skipped to the next, with a
 * ONE-TIME console.warn per invalid source. GLOBAL scope only — a project
 * scope must never steer the shared fleet dashboard's port (same rule as
 * readWebUiSetting). The override exists so several users of one shared
 * machine (separate $PI_CODING_AGENT_DIR per user) can each serve their
 * dashboard on their own port instead of one squatting 15151. Never throws.
 * @returns {number}
 */
export function getWebUiPort() {
  const fromEnv = parsePortSource(process.env.WEBUI_PORT, "env");
  if (fromEnv !== null) return fromEnv;
  const scope = readLittleCoderScope(join(getAgentDir(), "settings.json"));
  const fromSettings = parsePortSource(
    scope?.namespace?.web_ui_port,
    "settings",
  );
  if (fromSettings !== null) return fromSettings;
  return WEBUI_PORT;
}

/**
 * Loopback URL of the fleet web-UI at the RESOLVED port (see
 * getWebUiPort): `http://127.0.0.1:<port>`. Shown in the banner, commands,
 * and status output.
 * @returns {string}
 */
export function getWebUiUrl() {
  return `http://127.0.0.1:${getWebUiPort()}`;
}
/**
 * Tail window (bytes) used to look up a session's display name from the END
 * of its JSONL file (the latest `session_info` entry). Bounded on purpose —
 * name lookup is display-only and must not read multi-GB session files.
 */
const SESSION_NAME_TAIL_BYTES = 256 * 1024;
/**
 * Cap on how many session files listSessionsForCwd stats + tail-reads (the
 * resume picker shows RECENT sessions; the cap bounds worst-case I/O to
 * 100 × 256 KB). Applied after the mtime-desc sort, so the kept entries
 * are the NEWEST. listSessionsForCwd is async (fs/promises) so this I/O
 * never blocks the owner event loop on the HTTP resume-picker path.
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
 * @param {{v?: number, owner?: {pid?: number, startedAt?: number, claimedAt?: string, renewedAt?: number, token?: string} | null, members?: Array<Record<string, unknown>>} | null} raw
 * @returns {{owner: {pid: number, startedAt: number, claimedAt: string, renewedAt?: number, token?: string} | null, members: Array<Record<string, unknown>>} | null}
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
  /** @type {{pid: number, startedAt: number, claimedAt: string, renewedAt?: number, token?: string} | null} */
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
  // The normalized owner keeps the instance token when present (claims
  // write it; the assertOwner takeover path re-stamps it — see the header
  // comment). Legacy owner entries (pre-token) normalize without one.
  if (owner && ownerRaw && typeof ownerRaw.token === "string") {
    owner.token = ownerRaw.token;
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

/**
 * Max age of an owner entry's `renewedAt` stamp before it is treated as
 * dead (stale) and re-claimable, regardless of pid liveness. See
 * normalizeState's staleness note: the 5 s owner tick renews via assertOwner
 * so 30 s = 6 ticks of slack.
 */
export const MAX_OWNER_AGE_MS = 30_000;

/**
 * Owner renewal write-cadence (P3). The owner tick (index.ts, TICK_MS =
 * 5 000 ms) re-asserts via assertOwner; previously it bumped+rewrote
 * `renewedAt` on EVERY tick even when nothing else changed. assertOwner now
 * skips the renewal write while the stored `renewedAt` is younger than
 * OWNER_RENEWAL_THRESHOLD_MS, and only bumps+writes once it is older.
 *
 * Derivation (kept in lockstep by the A3 timing invariant asserted in
 * webui/index.test.ts): MAX_OWNER_AGE_MS = OWNER_MISMATCH_GRACE * TICK_MS
 * (30 000 = 6 * 5 000). We renew at most every OWNER_RENEWAL_EVERY_TICKS
 * ticks (K = 3), i.e. write when `renewedAt` is older than K * TICK_MS =
 * (K / GRACE) * MAX_OWNER_AGE_MS = (3/6) * 30 000 = 15 000 ms. Expressed as
 * (K * MAX_OWNER_AGE_MS) / 6 so the value tracks MAX_OWNER_AGE_MS when the
 * A3-pinned constants change.
 *
 * Worst-case LIVE staleness = (K+1) * TICK_MS = 4 * 5 000 = 20 000 ms —
 * only 2/3 of the 30 000 ms reap threshold, so a healthy owner can NEVER be
 * misread as stale by normalizeState.
 *
 * Failover is UNCHANGED: a dead owner's entry stops renewing, and
 * normalizeState reclaims it once `renewedAt` age > MAX_OWNER_AGE_MS — a
 * bound that does not depend on the write cadence. A dead owner's last
 * written `renewedAt` is at most 20 000 ms old at the moment of death, so it
 * is reaped within ≤ MAX_OWNER_AGE_MS of death, exactly as before (this
 * change only widens the DISTRIBUTION of renewal writes, not the reap
 * guarantee).
 */
export const OWNER_RENEWAL_EVERY_TICKS = 3;
export const OWNER_RENEWAL_THRESHOLD_MS = Math.floor(
  (OWNER_RENEWAL_EVERY_TICKS * MAX_OWNER_AGE_MS) / 6,
);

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
    url: getWebUiUrl(),
  };
}

// ── members ────────────────────────────────────────────────────────────────

/** Validate + coerce a member entry field set. @param {unknown} v */
function sanitizeString(v, max = 8192) {
  return typeof v === "string" ? v.slice(0, max) : null;
}

/**
 * Coerce the per-process instance token: only a non-empty string passes
 * (undefined otherwise). Bounded: tokens are UUIDs; a hand-edited absurd
 * value must not bloat the state file every writer re-reads.
 * @param {unknown} v
 * @returns {string | undefined}
 */
function sanitizeToken(v) {
  return typeof v === "string" && v.length > 0 && v.length <= 256
    ? v
    : undefined;
}

/**
 * Instance-token match rule, shared by queueOp (enqueue) and popMyOps
 * (consume): the entry's stored token and the passed token must AGREE —
 * including BOTH absent (legacy pre-token entries: a missing token is
 * accepted, any concrete one is rejected; a token-bearing entry accepts
 * only its exact token, never a missing one). Never throws.
 * @param {Record<string, unknown>} member a member entry
 * @param {string | undefined} passed the token presented by the caller
 * @returns {boolean}
 */
function memberTokenMatches(member, passed) {
  const stored = typeof member.token === "string" ? member.token : null;
  return stored === (typeof passed === "string" ? passed : null);
}

/**
 * Validate the caller-supplied fields of a member entry.
 * @param {{pid?: unknown, startedAt?: unknown, cwd?: unknown, mode?: unknown, parentPid?: unknown, sessionFile?: unknown, sessionName?: unknown, webChildId?: unknown, token?: unknown}} fields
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
 * @param {{pid: number, startedAt: number, cwd: string, mode?: "tui"|"web-rpc", parentPid?: number, sessionFile?: string | null, sessionName?: string | null, token?: string}} fields
 * @param {{staleMs?: number, maxRetries?: number, retryDelayMs?: number}} [opts]
 * @returns {Promise<{ok: boolean, error?: string}>}
 */
export async function registerMember(fields, opts) {
  const san = sanitizeMemberFields(fields);
  if (san.ok === false) return { ok: false, error: san.error };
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
      // Legacy upgrade: an entry written before the token existed (or by a
      // legacy caller) picks up the token on the next registration. The
      // foreign-token case is handled by the wholesale replacement above.
      if (existing.token === undefined && san.entry.token !== undefined) {
        existing.token = san.entry.token;
      }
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
 * @param {string} [myToken] my per-process instance token (stored in the owner entry when the claim lands — the ownership side of the pid-recycling defense, see the header comment)
 * @param {{staleMs?: number, maxRetries?: number, retryDelayMs?: number}} [opts]
 * @returns {Promise<{ok: boolean, reason?: "owner-live"|"not-winner"|"bad-args", error?: string}>}
 */
export async function claimOwnerIfWinner(myPid, myStartedAt, myToken, opts) {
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
      ...(sanitizeToken(myToken) !== undefined
        ? { token: sanitizeToken(myToken) }
        : {}),
    };
    doc.members = state.members;
  }, opts);
  if (!res.ok) return { ok: false, error: res.error };
  return claimed ? { ok: true } : { ok: false, reason };
}

/**
 * Owner self-heal re-assert: under the lock, keep the entry when I already
 * own it (bumps `renewedAt` per the renewal cadence and writes when due),
 * claim when no LIVE owner exists (write), and refuse when a DIFFERENT
 * live pid owns it (no write). Same-pid owner entry with a FOREIGN token
 * (pid recycling — the original owner is dead, since pids are unique
 * among live processes) is TAKEN OVER: re-stamped with the caller's
 * startedAt + token (otherwise a recycled pid would inherit the dead
 * instance's stale startedAt in the tie-break). The claim branch
 * (owner null) deliberately does NOT apply the oldest-member tie-break —
 * the current owner re-asserts even when an older TUI exists (self-heal by
 * design). Never throws.
 * @param {number} myPid
 * @param {number} myStartedAt
 * @param {string} [myToken] my per-process instance token
 * @param {{staleMs?: number, maxRetries?: number, retryDelayMs?: number}} [opts]
 * @returns {Promise<{ok: boolean, claimed?: boolean, reason?: "owner-live"|"bad-args", error?: string}>}
 */
export async function assertOwner(myPid, myStartedAt, myToken, opts) {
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
    const myTok = sanitizeToken(myToken);
    if (state.owner && state.owner.pid === myPid) {
      reason = "already-owner";
      // PID-RECYCLING TAKEOVER: a same-pid owner entry bearing a token I
      // did NOT present cannot be mine — the only explanation is that the
      // original owner died and its pid was reused (live pids are unique).
      // Take the slot over immediately rather than riding the 30 s
      // renewedAt staleness window: re-stamp with MY startedAt + token.
      // Legacy cases are left alone: a token-less entry (pre-token file) or
      // a token-less caller (legacy process) cannot be discriminated from
      // "genuinely the same owner", so plain renewal applies.
      const storedTok =
        typeof state.owner.token === "string" ? state.owner.token : undefined;
      if (
        storedTok !== undefined &&
        myTok !== undefined &&
        storedTok !== myTok
      ) {
        state.owner = {
          pid: myPid,
          startedAt: myStartedAt,
          claimedAt: new Date().toISOString(),
          renewedAt: Date.now(),
          token: myTok,
        };
        // The owner entry itself changed, so this always writes (a reap
        // that dropped a dead member rides the same commit).
        commitState(doc, state);
        return;
      }
      // Renew (P3): bump renewedAt only once it is older than
      // OWNER_RENEWAL_THRESHOLD_MS (at most every K ticks — see that
      // constant's derivation). While it is still fresh, skip the write
      // entirely — nothing changed, so no file rewrite. A reap that dropped
      // a dead owner/member in this pass is still persisted (`changed`),
      // because a reaped file must not linger. Reaping a DEAD owner is
      // unaffected: it keys off renewedAt age > MAX_OWNER_AGE_MS,
      // independent of this write cadence.
      const stored = state.owner.renewedAt;
      const now = Date.now();
      const needsRenewal =
        typeof stored !== "number" || now - stored > OWNER_RENEWAL_THRESHOLD_MS;
      if (needsRenewal) state.owner.renewedAt = now;
      const changed = reapChanged(doc, state);
      commitState(doc, state);
      return needsRenewal || changed ? undefined : false;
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
      ...(myTok !== undefined ? { token: myTok } : {}),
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
 * picker only shows recent sessions; the cap bounds worst-case I/O to
 * 100 × 256 KB).
 *
 * ASYNC (fs/promises): the owner's HTTP server dispatches this on the
 * "sessions" RPC (resume picker), so a synchronous readdir/stat/open/read
 * loop of up to 100 × 256 KB would block the owner event loop for every
 * HTTP request in flight. Same semantics as the former sync version:
 * identical caps, newest-first order, fail-soft — missing dir → [] and
 * never throws.
 * @param {string} cwd
 * @param {{agentDir?: string}} [opts]
 * @returns {Promise<Array<{path: string, mtimeMs: number, name: string | null}>>}
 */
export async function listSessionsForCwd(cwd, opts) {
  const dir = sessionDirForCwd(cwd, opts?.agentDir);
  let entries;
  try {
    entries = (await readdir(dir)).filter((f) => f.endsWith(".jsonl"));
  } catch {
    return [];
  }
  const out = [];
  for (const f of entries) {
    const path = join(dir, f);
    let st;
    try {
      st = await stat(path);
    } catch {
      continue;
    }
    if (!st.isFile()) continue;
    out.push({ path, mtimeMs: st.mtimeMs, name: null });
  }
  out.sort((a, b) => b.mtimeMs - a.mtimeMs);
  out.length = Math.min(out.length, SESSIONS_LIST_MAX);
  for (const s of out) {
    s.name = await readSessionNameAsync(s.path);
  }
  return out;
}

/**
/**
 * Parse the LATEST `session_info` entry's name out of a (possibly partial)
 * tail of a session file. `droppedPartialLine` (true when the file was
 * larger than the SESSION_NAME_TAIL_BYTES window) means the first line of
 * `text` is a fragment and is skipped. Pure (no I/O) — shared by the sync
 * and async tail readers below. Returns null when no name is recoverable.
 * @param {string} text
 * @param {boolean} droppedPartialLine
 * @returns {string | null}
 */
function parseSessionNameTail(text, droppedPartialLine) {
  if (droppedPartialLine) {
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
  return null;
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
    const text = buf.toString("utf-8", 0, bytesRead);
    return parseSessionNameTail(text, len < size);
  } catch {
    return null;
  } finally {
    try {
      closeSync(fd);
    } catch {
      // already closed
    }
  }
}

/**
 * Async (fs/promises) twin of readSessionName — identical bounded-tail
 * semantics, sharing parseSessionNameTail. Used by listSessionsForCwd so
 * the resume-picker path never blocks the owner event loop. Returns null
 * when absent/unrecoverable. Never rejects.
 * @param {string} path
 * @returns {Promise<string | null>}
 */
async function readSessionNameAsync(path) {
  let fh;
  try {
    fh = await open(path, "r");
    const size = (await fh.stat()).size;
    if (size === 0) return null;
    const len = Math.min(size, SESSION_NAME_TAIL_BYTES);
    const buf = Buffer.alloc(len);
    const { bytesRead } = await fh.read(buf, 0, len, size - len);
    const text = buf.toString("utf-8", 0, bytesRead);
    return parseSessionNameTail(text, len < size);
  } catch {
    return null;
  } finally {
    if (fh) {
      try {
        await fh.close();
      } catch {
        // already closed
      }
    }
  }
}
