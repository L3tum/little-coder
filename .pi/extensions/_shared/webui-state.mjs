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
 * Loopback URL of the fleet web-UI at the RESOLVED port (see
 * getWebUiPort): `http://127.0.0.1:<port>`. Shown in the banner, commands,
 * and status output.
 * @returns {string}
 */
export function getWebUiUrl() {
  return `http://127.0.0.1:${getWebUiPort()}`;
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
 * owner, and is the dashboard currently LAN-exposed? `remote` mirrors the
 * server's bind host policy (webui/server.mjs): a well-formed web-UI
 * password record is set ⟺ the bind is 0.0.0.0. Uses the mtime/size-gated
 * cached reader, so header/status renders stay cheap. Never throws (a
 * throw from the reader degrades to `remote: false` — the conservative
 * loopback display).
 * @returns {{enabled: boolean, ownerPid: number | null, url: string, remote: boolean}}
 */
export function readWebUiStatus() {
  const state = readWebUiState();
  let remote = false;
  try {
    remote = isCredentialRecord(readWebUiPasswordHashCached());
  } catch {
    remote = false; // unreadable credential state → show loopback posture
  }
  return {
    enabled: readWebUiSetting(),
    ownerPid: state && state.owner ? state.owner.pid : null,
    url: getWebUiUrl(),
    remote,
  };
}

// ── re-exports: the ENTIRE pre-split public API (unchanged names/shapes) ──

// State file core (path, locked read-modify-write, normalization, reaping).
export {
  WEBUI_STATE_FILE,
  MAX_OWNER_AGE_MS,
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
