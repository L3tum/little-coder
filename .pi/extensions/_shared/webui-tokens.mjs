// Instance-token (per-process identity) rules for the little-coder fleet
// web-UI, shared by the state submodules (webui-owner.mjs,
// webui-members.mjs).
//
// Extracted from webui-state.mjs (split — behavior unchanged). Design:
// every little-coder process mints ONE token (randomUUID) at extension load
// and rides it in its member entry (`token`) and, when it claims ownership,
// in the owner entry. Validation rule (queueOp, popMyOps): the stored token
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
// Plain dependency-light ESM: importable both from jiti-loaded TS
// extensions (types in the sibling webui-tokens.d.mts) and from plain-.mjs
// scripts.

/**
 * Coerce the per-process instance token: only a non-empty string passes
 * (undefined otherwise). Bounded: tokens are UUIDs; a hand-edited absurd
 * value must not bloat the state file every writer re-reads.
 * @param {unknown} v
 * @returns {string | undefined}
 */
export function sanitizeToken(v) {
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
 * @param {{token?: unknown}} member a member entry (only `token` is read)
 * @param {string | undefined} passed the token presented by the caller
 * @returns {boolean}
 */
export function memberTokenMatches(member, passed) {
  const stored = typeof member.token === "string" ? member.token : null;
  return stored === (typeof passed === "string" ? passed : null);
}
