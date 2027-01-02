// Shared state + election facade for the little-coder fleet web-UI.
//
// SPLIT (behavior unchanged): this module is now a THIN FACADE that
// re-exports the ENTIRE public API exactly as before, so importers need
// zero changes. The logic lives in focused submodules (same directory):
//
//   webui-state-core.mjs — the little-coder-webui.json state file: path,
//                          locked read-modify-write, normalization, reaping
//                          (WEBUI_STATE_FILE, MAX_OWNER_AGE_MS,
//                          webUiStatePath, updateWebUiState, normalizeState,
//                          readWebUiState, …)
//   webui-owner.mjs      — owner election: claim / self-heal re-assert /
//                          release / force-release + renewal cadence
//                          (claimOwnerIfWinner, assertOwner, releaseOwner,
//                          forceReleaseOwner, OWNER_RENEWAL_*)
//   webui-members.mjs    — member entries + ops queue (registerMember,
//                          refreshMember, removeMember, readMembers,
//                          queueOp, popMyOps)
//   webui-tokens.mjs     — instance-token rules (pid-recycling defense),
//                          internal to the fleet (not re-exported here)
//   webui-sessions.mjs   — session-file listing/scanning (sessionDirForCwd,
//                          listSessionsForCwd, readSessionName,
//                          SESSIONS_LIST_MAX)
//   webui-dir-policy.mjs — spawn whitelist / dir allowlist (expandHome,
//                          isAllowedDir)
//   webui-password.mjs   — password credential-record validation + (cached)
//                          readers (isCredentialRecord,
//                          readWebUiPasswordHash, readWebUiPasswordHashCached)
//
// The state-file format, locking protocol, hashing, and election semantics
// are exactly as before the split — see the submodule headers (and
// plans/webui-implementation-plan-v2.md) for the design notes.
//
// LOCATION: _shared/ must stay under .pi/extensions/ so jiti-loaded TS
// extensions can import it (same constraint as settings-write.mjs).

import { join } from "node:path";
import { getAgentDir, readLittleCoderScope } from "./little-coder-settings.mjs";
import { readWebUiState } from "./webui-state-core.mjs";
import {
  isCredentialRecord,
  readWebUiPasswordHashCached,
} from "./webui-password.mjs";

/**
 * DEFAULT loopback port for the fleet web-UI (overridable — see
 * getWebUiPort; the server enforces same-origin checks on /api/* + /events
 * against the ACTUAL bound port — see webui/server.mjs).
 */
export const WEBUI_PORT = 15151;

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
 * Format the live owner's bound endpoint. Before the first successful
 * listen (or for a legacy owner row without an endpoint), fall back to the
 * configured port. Once listen(0) has completed, the persisted kernel-port
 * is used everywhere; a configured 0 must never leak into a banner or URL.
 * @param {ReturnType<typeof readWebUiState>} state
 * @returns {string}
 */
function webUiUrlForState(state) {
  const owner = state?.owner;
  if (
    owner &&
    typeof owner.port === "number" &&
    Number.isInteger(owner.port) &&
    owner.port > 0 &&
    owner.port <= 65535
  ) {
    const host =
      typeof owner.host === "string" && owner.host.length > 0
        ? owner.host
        : "127.0.0.1";
    // 0.0.0.0 is a bind wildcard, not a destination users can browse to.
    // Keep the established loopback URL contract while using its real port;
    // `remote`/the status bind field carries the LAN exposure separately.
    const displayHost = host === "0.0.0.0" ? "127.0.0.1" : host;
    const urlHost =
      displayHost.includes(":") && !displayHost.startsWith("[")
        ? `[${displayHost}]`
        : displayHost;
    return `http://${urlHost}:${owner.port}`;
  }
  return `http://127.0.0.1:${getWebUiPort()}`;
}

/**
 * URL of the fleet web-UI. Uses the owner's actual bound host/port when the
 * server has published one (including an ephemeral port-0 bind); otherwise
 * uses the configured loopback port. Shown in banners, commands, and status.
 * @returns {string}
 */
export function getWebUiUrl() {
  try {
    return webUiUrlForState(readWebUiState());
  } catch {
    return `http://127.0.0.1:${getWebUiPort()}`;
  }
}

/**
 * Per-source "already warned" latches for the origin allowlist (same
 * one-warn-per-process pattern as `portWarned`): a present-but-invalid
 * entry warns at most once per source.
 */
const originsWarned = { env: false, settings: false };

/**
 * Normalize ONE allowlist entry to its canonical `scheme://host[:port]`
 * origin, or null when it is not an explicit http/https origin. An entry
 * carrying a path / query / userinfo is REJECTED (not silently truncated):
 * a silently-normalized "http://host/admin" would quietly widen to the
 * whole origin, which is the opposite of an explicit opt-in. A bare empty
 * string / array hole is dropped silently (blank entries are noise, not
 * misconfiguration); a non-string or unparseable/wrong-scheme entry is a
 * misconfiguration → dropped with a ONE-TIME warn per source. This list is
 * the ONLY way a non-loopback origin becomes acceptable to the web-UI
 * same-origin gate, so nothing here may derive from a request — entries
 * are operator configuration, exclusively.
 * @param {unknown} raw
 * @param {"env"|"settings"} warnKey
 * @returns {string | null}
 */
function normalizeOriginEntry(raw, warnKey) {
  if (typeof raw !== "string") {
    if (!originsWarned[warnKey]) {
      originsWarned[warnKey] = true;
      console.warn(
        `little-coder: ignoring non-string web-UI allowed-origin entry ${JSON.stringify(raw)} — entries must be exact "http(s)://host[:port]" origins`,
      );
    }
    return null;
  }
  // Lowercase + one optional trailing "/" are paste-repair only; both are
  // byte-equal to what a browser sends in Origin, so they cannot widen an
  // entry (Origin is always a lowercase, path-less origin).
  const t = raw.trim().toLowerCase().replace(/\/$/, "");
  if (t.length === 0) return null;
  try {
    const u = new URL(t);
    // WHATWG URL parses "*" as a (weird but legal) domain, so "https://*"
    // round-trips as its own origin — yet it names NO host, so it can
    // never be an explicit operator opt-in. Reject wildcard hosts
    // explicitly (the contract documented above; a stored wildcard could
    // only ever mean "accidentally too broad").
    if (
      (u.protocol === "http:" || u.protocol === "https:") &&
      u.origin === t &&
      !u.hostname.includes("*")
    ) {
      return u.origin;
    }
  } catch {
    // unparseable → misconfiguration below
  }
  if (!originsWarned[warnKey]) {
    originsWarned[warnKey] = true;
    console.warn(
      `little-coder: ignoring invalid web-UI allowed-origin entry ${JSON.stringify(raw)} — must be an exact "http(s)://host[:port]" origin (no path/query/userinfo)`,
    );
  }
  return null;
}

/**
 * Parse ONE allowlist source (env string → comma-separated entries;
 * settings value → array of strings, or a single string). Absent (null /
 * undefined / blank env string / empty-when-filtered NON-array) → null
 * ("this source says nothing"). An explicitly empty array comes back as
 * `[]` — the operator deliberately set the allowlist to nothing. Invalid
 * entries are dropped (fail-closed: a smaller allowlist can only reject
 * more). Never throws.
 * @param {unknown} raw
 * @param {"env"|"settings"} warnKey
 * @returns {string[] | null}
 */
function parseOriginsSource(raw, warnKey) {
  if (raw === null || raw === undefined) return null;
  /** @type {unknown[]} */
  let items;
  if (typeof raw === "string") {
    if (raw.trim().length === 0) return null;
    items = raw.split(",");
  } else if (Array.isArray(raw)) {
    // An explicit array is the operator's list even when empty → [].
    items = raw;
  } else {
    return parseOriginsSourceInvalid(raw, warnKey);
  }
  const out = /** @type {string[]} */ ([]);
  for (const item of items) {
    const origin = normalizeOriginEntry(item, warnKey);
    if (origin !== null && !out.includes(origin)) out.push(origin);
  }
  return out;
}

/** Non-string, non-array settings value: warn once, say nothing. */
function parseOriginsSourceInvalid(raw, warnKey) {
  if (!originsWarned[warnKey]) {
    originsWarned[warnKey] = true;
    console.warn(
      `little-coder: ignoring web-UI allowed-origins setting of unexpected type ${JSON.stringify(raw)} — must be an array of "http(s)://host[:port]" origins (or a comma-separated string)`,
    );
  }
  return null;
}

/**
 * Resolve the web-UI NON-loopback origin allowlist: `WEBUI_ALLOWED_ORIGINS`
 * env var (comma-separated) → global settings
 * `little_coder.web_ui_allowed_origins` (array of origins, or one
 * comma-separated string) → `[]`. Same precedence + GLOBAL-scope-only rule
 * as getWebUiPort: a project scope must never widen the shared fleet
 * dashboard's CSRF surface. WHY this exists: the server's same-origin gate
 * accepts only the loopback forms plus THIS list — the request's own Host
 * header is never trusted (a DNS-rebinding page could otherwise echo its
 * hostile origin through the gate; see originAllowed in webui/server.mjs).
 * The loopback forms (http://127.0.0.1:<port> / http://localhost:<port>)
 * are always accepted by the gate itself and do NOT belong here. Entries
 * are exact `scheme://host:port` origins the operator opted into for the
 * password-gated LAN bind — plaintext HTTP, so an entry is a statement
 * that the network segment is trusted. Never throws.
 * @returns {string[]}
 */
export function getWebUiAllowedOrigins() {
  const fromEnv = parseOriginsSource(process.env.WEBUI_ALLOWED_ORIGINS, "env");
  if (fromEnv !== null) return fromEnv;
  const scope = readLittleCoderScope(join(getAgentDir(), "settings.json"));
  return (
    parseOriginsSource(scope?.namespace?.web_ui_allowed_origins, "settings") ??
    []
  );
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
 * Banner/`/web-ui status` read: is the feature enabled, is there a LIVE
 * owner, and is the dashboard currently LAN-exposed? Once the server has
 * published its actual bind, `remote` reflects that host; before then it
 * mirrors the password policy (a well-formed record ⟺ 0.0.0.0). Uses the mtime/size-gated
 * cached reader, so header/status renders stay cheap. Never throws (a
 * throw from the reader degrades to `remote: false` — the conservative
 * loopback display).
 * @returns {{enabled: boolean, ownerPid: number | null, url: string, remote: boolean}}
 */
export function readWebUiStatus() {
  let state;
  try {
    state = readWebUiState();
  } catch {
    state = null; // unreadable state → conservative display/fallback
  }
  let remote;
  try {
    remote = isCredentialRecord(readWebUiPasswordHashCached());
  } catch {
    remote = false; // unreadable credential state → show loopback posture
  }
  if (state?.owner?.host) {
    remote = state.owner.host === "0.0.0.0";
  }
  return {
    enabled: readWebUiSetting(),
    ownerPid: state && state.owner ? state.owner.pid : null,
    url: webUiUrlForState(state),
    remote,
  };
}

// ── re-exports: the ENTIRE pre-split public API (unchanged names/shapes) ──

// State file core (path, locked read-modify-write, normalization, reaping).
export {
  WEBUI_STATE_FILE,
  MAX_OWNER_AGE_MS,
  WEBUI_MEMBER_MAX,
  webUiStatePath,
  updateWebUiState,
  normalizeState,
  readWebUiState,
} from "./webui-state-core.mjs";

// Owner election (claim / re-assert / release / force-release).
export {
  OWNER_RENEWAL_EVERY_TICKS,
  OWNER_RENEWAL_THRESHOLD_MS,
  claimOwnerIfWinner,
  assertOwner,
  updateWebUiBinding,
  releaseOwner,
  forceReleaseOwner,
} from "./webui-owner.mjs";

// Member entries + ops queue.
export {
  registerMember,
  refreshMember,
  removeMember,
  readMembers,
  queueOp,
  popMyOps,
} from "./webui-members.mjs";

// Session-file listing/scanning (resume picker).
export {
  SESSIONS_LIST_MAX,
  sessionDirForCwd,
  listSessionsForCwd,
  readSessionName,
} from "./webui-sessions.mjs";

// Spawn whitelist / dir allowlist.
export {
  ensureSpawnDir,
  expandHome,
  isAllowedDir,
} from "./webui-dir-policy.mjs";

// Password credential-record validation + (cached) readers.
export {
  isCredentialRecord,
  readWebUiPasswordHash,
  readWebUiPasswordHashCached,
} from "./webui-password.mjs";
