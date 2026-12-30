// Type declarations for security-session.mjs (per-session security state:
// override store + gate-approval markers). Sibling `.d.mts` next to the
// `.mjs`: under the repo's `moduleResolution: "bundler"`, a
// `./security-session.mjs` import from TS resolves to this declaration.
// Plain dependency-light ESM so both the jiti-loaded TS extensions and the
// plain-.mjs launcher can import it.
//
// Every function is fail-safe (never throws; see the .mjs header).

/** The three policy values every little-coder security key accepts. */
export type SecurityPolicy = "allow" | "deny" | "ask";

/**
 * A per-entry override map (paths / prefixes only): normalized path key or
 * prefix → policy. Valid entries are preserved; malformed entries are
 * normalized to an explicit deny on read and write (an empty map denies).
 */
export type SecuritySessionEntryMap = Record<string, SecurityPolicy>;

/** Commands approved by dangerous_tool's "For this Session" option. */
export type SecuritySessionExactPrefixMap = Record<string, boolean>;
// true is a valid exact approval; false is a corrupt marker normalized to a
// deny so it cannot fall through to an ordinary allow.

/**
 * The per-session security overrides. python/typescript/dangerous are
 * the sandbox scopes (the old in-memory /sandbox-session overrides, now
 * file-backed) and STRING-ONLY; `paths`/`prefixes` accept EITHER a blanket
 * policy (applies to every path check / prefix decision for the session)
 * OR a per-entry map — a per-entry value wins over the blanket (for
 * prefixes: the longest matching session prefix wins, then the blanket).
 * `exactPrefixes` marks dangerous_tool approval-created commands; those
 * entries require exact command equality. See the .mjs header for semantics.
 */
export interface SecuritySessionOverrides {
  python?: SecurityPolicy;
  typescript?: SecurityPolicy;
  dangerous?: SecurityPolicy;
  paths?: SecurityPolicy | SecuritySessionEntryMap;
  prefixes?: SecurityPolicy | SecuritySessionEntryMap;
  exactPrefixes?: SecuritySessionExactPrefixMap;
}

/**
 * The write side of the store: every key accepts a policy OR null/undefined
 * (which REMOVES that key — the `/sandbox-session <scope> default` and
 * `reset` operations are expressed this way). paths/prefixes additionally
 * accept a per-entry object whose values are policies OR null/undefined
 * (which removes that ONE entry — merged into any existing entry map;
 * writing an object where a blanket string sits replaces the blanket, and
 * an object merged to emptiness removes the field). `exactPrefixes` is a
 * separate command-to-boolean marker map for dangerous_tool approvals.
 * Blanket prefix strings and per-entry ask/deny updates preserve exact
 * overlays; an ordinary allow or entry removal clears only that entry's
 * overlay unless exactPrefixes supplies a replacement in the same call.
 */
export type SecuritySessionOverrideWrite = {
  python?: SecurityPolicy | null | undefined;
  typescript?: SecurityPolicy | null | undefined;
  dangerous?: SecurityPolicy | null | undefined;
  paths?:
    | SecurityPolicy
    | Record<string, SecurityPolicy | null | undefined>
    | null
    | undefined;
  prefixes?:
    | SecurityPolicy
    | Record<string, SecurityPolicy | null | undefined>
    | null
    | undefined;
  exactPrefixes?:
    Record<string, true | false | null | undefined> | null | undefined;
};

/**
 * Read this session's security overrides.
 * @returns a partial override object (any subset of the security keys; see
 *   SecuritySessionOverrides for the blanket/per-entry value shapes) or
 *   null only for a missing file/unknown id. Corrupt JSON, wrong shapes, and
 *   invalid values return explicit deny overrides. Never throws.
 */
export function readSecuritySessionOverrides(
  sessionId: string | null | undefined,
): SecuritySessionOverrides | null;

/**
 * Merge `partial` into this session's overrides. The authoritative
 * read-modify-write runs under a per-session file lock shared by worker
 * threads and processes, so disjoint concurrent entries are not lost.
 * Non-listed keys are skipped; `null`/`undefined` values REMOVE that key.
 * Empty result deletes the file.
 * @returns true when the store is now consistent with the request (no-op
 *   included); false on lock/IO failure. Invalid supplied values are stored
 *   as deny overrides rather than being silently dropped. Never throws.
 */
export function writeSecuritySessionOverrides(
  sessionId: string | null | undefined,
  partial: SecuritySessionOverrideWrite | null | undefined,
): boolean;

/**
 * Clear ALL of this session's overrides (deletes the store file).
 * Idempotent. Never throws.
 * @returns true when the session now has no overrides.
 */
export function clearSecuritySessionOverrides(
  sessionId: string | null | undefined,
): boolean;

/**
 * Filesystem-safe name for a session/toolCall id ([A-Za-z0-9._-]).
 * Changed/overlong ids receive a sha256-based suffix/fallback so ids that
 * sanitize to the same string do not share a store. Reserved generated-name
 * lookalikes are hashed too. null for non-string/empty input.
 */
export function sanitizeSecurityId(id: string): string | null;

/**
 * Record that the gate ask prompt was APPROVED for this exact tool call.
 * The marker is named by the call's unique id AND stores that raw id in its
 * `toolCallId` metadata field. Never throws; a failure only forfeits
 * double-prompt suppression.
 * @returns true when the marker was written.
 */
export function markGateApproval(
  toolCallId: string | null | undefined,
): boolean;

/**
 * Consume (read + unlink) the gate-approval marker for this tool call under
 * the same per-call lock as marking. Legacy markers without a `toolCallId`
 * metadata field fail closed. @returns true only when the metadata id exactly
 * matches this call and the marker was removed; missing, malformed, or
 * mismatched metadata returns false. Never throws.
 */
export function consumeGateApproval(
  toolCallId: string | null | undefined,
): boolean;

/**
 * Delete every marker in the approval dir (idempotent, missing dir is a
 * no-op). Both extensions call this on session_shutdown. Never throws.
 */
export function sweepSecurityApprovalDir(): void;
