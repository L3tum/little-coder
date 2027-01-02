// Shared state-file core for the little-coder fleet web-UI: the
// `little-coder-webui.json` document — read, normalize, and locked
// read-modify-write.
//
// Extracted from webui-state.mjs (split — behavior unchanged).
//
// One state file — `<agentDir>/little-coder-webui.json` (sibling of
// settings.json), a JSON OBJECT root:
//
//   {
//     "v":       1,   // schema version; unknown FUTURE versions are
//                     // rejected by normalizeState (treated as unusable)
//     "owner":   { "pid": N, "startedAt": 1794357600000, "claimedAt": "iso",
//                  "renewedAt"?: N, "token"?: "uuid",
//                  "host"?: "127.0.0.1"|"0.0.0.0", "port"?: N } | null,
//     "members": [
//       { "pid": N, "startedAt": N, "cwd": "/abs", "sessionFile": "…jsonl"|null,
//         "sessionName": "…"|null, "mode": "tui"|"web-rpc", "parentPid"?: N,
//         "webChildId"?: N, "token"?: "uuid",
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
//   - The member array is hard-capped (WEBUI_MEMBER_MAX); see
//     docs/fleet-state-scaling.md for the bounded single-document design
//     and the remaining explicit shard follow-up.
//
// Plain dependency-light ESM (node:fs + proper-lockfile transitively via
// settings-write.mjs): importable both from jiti-loaded TS extensions
// (types in the sibling webui-state-core.d.mts) and from plain-.mjs
// scripts.
//
// LOCATION: _shared/ must stay under .pi/extensions/ so jiti-loaded TS
// extensions can import it (same constraint as settings-write.mjs).

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "./little-coder-settings.mjs";
import { updateSettingsFile } from "./settings-write.mjs";
import { pidAlive } from "./concurrency.mjs";

/** State file name (sibling of settings.json in the agent dir). */
export const WEBUI_STATE_FILE = "little-coder-webui.json";

/**
 * Max age of an owner entry's `renewedAt` stamp before it is treated as
 * dead (stale) and re-claimable, regardless of pid liveness. See
 * normalizeState's staleness note: the 5 s owner tick renews via assertOwner
 * so 30 s = 6 ticks of slack. (The renewal WRITE cadence —
 * OWNER_RENEWAL_EVERY_TICKS / OWNER_RENEWAL_THRESHOLD_MS — lives in
 * webui-owner.mjs.)
 */
export const MAX_OWNER_AGE_MS = 30_000;

/**
 * Hard bound on persisted fleet member rows. The single-document format is
 * retained for compatibility, but an unbounded registry made every 5 s
 * registration/refresh rewrite an ever-growing JSON document and lock
 * critical section. Overflow registrations are refused rather than silently
 * evicting a live member (and its ops queue). A future shard follow-up can
 * remove this ceiling without changing the member/ops wire format.
 */
export const WEBUI_MEMBER_MAX = 256;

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
 * `mutate` receives the parsed or salvaged document ({} when missing) and
 * may modify it in place; returning `false` skips the write. Malformed
 * machine state is repaired with complete live records retained where
 * possible. Never rejects.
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
    // WebUI state is machine-written: heal malformed JSON without losing
    // recoverable owner/member records. The version guard above still runs
    // on the recovered document and refuses every future schema version.
    { ...opts, repair: true },
  );
  return Promise.resolve(res).then((r) =>
    versionError ? { ok: false, path: r.path, error: versionError } : r,
  );
}

/**
 * Normalize a raw parsed document into the expected shape (defensive: the
 * file may have been hand-edited or left by a crashed writer). Never throws.
 * @param {{v?: number, owner?: {pid?: number, startedAt?: number, claimedAt?: string, renewedAt?: number, token?: string, host?: string, port?: number} | null, members?: Array<Record<string, unknown>>} | null} raw
 * @returns {{owner: {pid: number, startedAt: number, claimedAt: string, renewedAt?: number, token?: string, host?: string, port?: number} | null, members: Array<Record<string, unknown>>} | null}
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
  /** @type {{pid: number, startedAt: number, claimedAt: string, renewedAt?: number, token?: string, host?: string, port?: number} | null} */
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
  // The listening socket's actual endpoint. In particular, port 0 is a
  // configuration value only: once listen(0) succeeds, the kernel-assigned
  // port is what every health probe and displayed URL must use. Keep these
  // additive fields through normalization so owner renewal/reaping cannot
  // silently erase them.
  if (
    owner &&
    ownerRaw &&
    typeof ownerRaw.host === "string" &&
    ownerRaw.host.length > 0
  ) {
    owner.host = ownerRaw.host;
  }
  if (
    owner &&
    ownerRaw &&
    typeof ownerRaw.port === "number" &&
    Number.isInteger(ownerRaw.port) &&
    ownerRaw.port > 0 &&
    ownerRaw.port <= 65535
  ) {
    owner.port = ownerRaw.port;
  }
  // Bound both the persisted rows and the number of cheap liveness checks
  // performed while the settings lock is held. The input slice also bounds
  // work when repairing a legacy/hostile oversized document; later live
  // rows are recovered by subsequent registration/repair passes.
  const candidateMembers = Array.isArray(raw.members)
    ? raw.members.slice(0, WEBUI_MEMBER_MAX)
    : [];
  const members = candidateMembers
    .filter(
      (m) => m && typeof m === "object" && !Array.isArray(m) && pidAlive(m.pid),
    )
    .slice(0, WEBUI_MEMBER_MAX);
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
export function reapChanged(doc, state) {
  return (
    (Array.isArray(doc.members) ? doc.members.length : 0) !==
      state.members.length || Boolean(doc.owner) !== Boolean(state.owner)
  );
}

/** Write the normalized state back with the schema version. */
export function commitState(doc, state) {
  doc.v = 1;
  doc.owner = state.owner;
  doc.members = state.members.slice(0, WEBUI_MEMBER_MAX);
}

/**
 * Read the state file (no lock, no write). Missing/malformed → null.
 * NOTE: entries are filtered to LIVE pids (display semantics) — do not use
 * this for election decisions (claimOwnerIfWinner re-reads under the lock).
 * @returns {{owner: {pid: number, startedAt: number, claimedAt: string, host?: string, port?: number} | null, members: Array<Record<string, unknown>>} | null}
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
