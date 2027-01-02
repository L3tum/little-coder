// Owner election for the little-coder fleet web-UI: claim, self-heal
// re-assert (renewal), release, and force-release — all under the shared
// state-file lock (webui-state-core.mjs).
//
// Extracted from webui-state.mjs (split — behavior unchanged).
//
// INSTANCE TOKEN (per-process identity, additive — v stays 1): every
// little-coder process mints ONE token (randomUUID) at extension load and
// rides it in its member entry (`token`) and, when it claims ownership, in
// the owner entry. A LIVE same-pid owner entry with a FOREIGN token
// (assertOwner) is TAKEN OVER (re-stamped with the caller's startedAt +
// token) — a recycled pid must not inherit the dead instance's stale
// startedAt in the tie-break. Reaping rules stay pid/staleness-based
// (there is no way to query "is THIS token alive?").
//
// Plain dependency-light ESM: importable both from jiti-loaded TS
// extensions (types in the sibling webui-owner.d.mts) and from plain-.mjs
// scripts.

import {
  MAX_OWNER_AGE_MS,
  updateWebUiState,
  normalizeState,
  reapChanged,
  commitState,
} from "./webui-state-core.mjs";
import { sanitizeToken } from "./webui-tokens.mjs";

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
    // Tie-break candidates: only pid + startedAt matter. The synthetic
    // entry below is NOT a full member record — it exists so an
    // unregistered owner process can still win the election.
    /** @type {Array<{pid: number, startedAt: number}>} */
    const candidates = state.members.filter((m) => m.mode === "tui");
    if (!candidates.some((m) => m.pid === myPid)) {
      candidates.push({ pid: myPid, startedAt: myStartedAt });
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
 * Persist the endpoint of the server bound by this owner. The endpoint is
 * deliberately stored on the owner row: ownership and the listening socket
 * have the same lifetime, and a successor therefore cannot accidentally
 * display the previous owner's port. Port 0 is never a bound endpoint (the
 * kernel assigns a real port before this helper is called).
 *
 * The write is conditional on the caller still owning the row. A late listen
 * callback must not resurrect an endpoint after a force-release/failover.
 * Never throws; an absent/foreign owner is a no-op.
 * @param {number} myPid
 * @param {string} host actual bound host
 * @param {number} port actual bound port (1-65535)
 * @param {import("./webui-state-core.mjs").WebUiLockOpts} [opts]
 * @returns {Promise<{ok: boolean, updated: boolean, reason?: "bad-args", error?: string}>}
 */
export async function updateWebUiBinding(myPid, host, port, opts) {
  if (
    !Number.isInteger(myPid) ||
    myPid <= 0 ||
    typeof host !== "string" ||
    host.length === 0 ||
    !Number.isInteger(port) ||
    port <= 0 ||
    port > 65535
  ) {
    return { ok: false, updated: false, reason: "bad-args" };
  }
  let updated = false;
  const res = await updateWebUiState((doc) => {
    const state = normalizeState(doc) ?? { owner: null, members: [] };
    if (!state.owner || state.owner.pid !== myPid) return false;
    if (
      state.owner.host === host &&
      state.owner.port === port &&
      typeof state.owner.renewedAt === "number"
    )
      return false;
    state.owner.host = host;
    state.owner.port = port;
    // Publishing the socket endpoint is also owner liveness evidence. Keep
    // a legacy row without renewedAt fresh when the first bind is published.
    state.owner.renewedAt = Date.now();
    updated = true;
    commitState(doc, state);
  }, opts);
  if (!res.ok) return { ok: false, updated: false, error: res.error };
  return { ok: true, updated };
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
