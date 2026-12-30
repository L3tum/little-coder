// Type declarations for security-policy.mjs (the shared security policy
// resolver: per-path + per-prefix "allow"|"deny"|"ask" policies, session
// overrides, and the prefix-policy walk). Sibling `.d.mts` next to the
// `.mjs`: under the repo's `moduleResolution: "bundler"`, a
// `./security-policy.mjs` import from TS resolves to this declaration.
// Plain dependency-light ESM so both the jiti-loaded TS extensions and
// future plain-.mjs consumers can import it.
//
// Every reader is unmemoized (fresh read per call — same stance as
// resolveLittleCoderSettings) and fail-safe (never throws; missing or
// malformed settings contribute nothing). Hot paths should call
// loadSecurityViews ONCE per decision batch and reuse the result.

export type SecurityPolicy = "allow" | "deny" | "ask";

/** Parsed per-prefix policy scope: prefix → policy. */
export type PrefixScopeMap = Map<string, SecurityPolicy>;

/**
 * Parsed GLOBAL-file shape of security.prefixes (the old bash_allow
 * polymorphism): a plain array (→ "global" scope) or an object whose
 * "global" key is the global scope and whose other keys are canonical repo
 * paths. Scope values that fail to parse are dropped. null when the value
 * is not an array or plain object.
 */
export interface PrefixDoc {
  global: PrefixScopeMap | null;
  repos: Map<string, PrefixScopeMap> | null;
}

/** One prefix-policy decision. */
export interface PrefixPolicyResult {
  policy: SecurityPolicy | null;
  /** The matching prefix (null for the session blanket / no match). */
  prefix: string | null;
  source: "session" | "project" | "repo" | "global" | "env" | null;
  /** True for a dangerous_tool session approval requiring exact equality. */
  exact?: boolean;
}

/**
 * The session-scope prefix policy (from /insecure-session): a blanket
 * policy (string store form) and/or a per-entry map (object store form).
 * Resolution walks the per-entry map first (longest matching prefix
 * within the set), then the blanket — both report source "session".
 */
export interface SecuritySessionPrefixScope {
  blanket: SecurityPolicy | null;
  entries: PrefixScopeMap;
}

/**
 * The per-batch prefix sources (first-wins walk order): session per-entry
 * → session blanket → trusted project → global-file repo-key (current
 * repo) → global-file "global" → env (allow only). `session` is null when
 * the session holds no prefixes override; the RESOLVER also accepts a
 * legacy blanket string in that slot for hand-built sources.
 */
export interface SecurityPrefixSources {
  session: SecuritySessionPrefixScope | null;
  project: PrefixScopeMap | null;
  repo: PrefixScopeMap | null;
  global: PrefixScopeMap | null;
  env: string[];
  /**
   * Commands approved by dangerous_tool's "For this Session" option.
   * Keys are leading-whitespace-normalized; each exact command is an
   * allow overlay even when its ordinary session entry/blanket is ask/deny.
   */
  exactPrefixes?: ReadonlySet<string>;
  /** Corrupt exact markers; an empty marker denies the whole family. */
  denyExactPrefixes?: ReadonlySet<string>;
}

/**
 * The effective path-policy view: `session` is the /insecure-session
 * blanket (applies to every path); `sessionEntries` is the /insecure-
 * session per-path map (string store form → empty map) whose EXACT-match
 * lookup beats the blanket; `entries` maps normalized absolute path keys
 * to their first-wins policy + source (trusted project → global).
 */
export interface PathPolicyView {
  session: SecurityPolicy | null;
  sessionEntries: Map<string, SecurityPolicy>;
  entries: Map<string, { policy: SecurityPolicy; source: string }>;
}

/** The combined per-batch view (one fresh read of everything). */
export interface SecurityViews {
  prefixSources: SecurityPrefixSources;
  pathView: PathPolicyView;
  /**
   * True when a settings doc still carries the legacy `bash_allow` key with
   * no usable `security.prefixes` — the gate serves that doc's allowlist
   * from the legacy key (per-document fallback). The `/security` status
   * surfaces this so the legacy entries are not silently omitted.
   */
  legacyBashAllow: { project: boolean; global: boolean };
}

/**
 * Parse one policy value. @returns "allow" | "deny" | "ask" or null for
 * anything else. Never throws.
 */
export function parseSecurityPolicy(value: unknown): SecurityPolicy | null;

/**
 * Word-boundary prefix match with the gate's exact semantics (the
 * permission-gate's matchesSafePrefix): a trailing space in the prefix is
 * the word boundary; without it the prefix also matches itself exactly or
 * followed by a space/tab.
 */
export function matchPolicyPrefix(segment: string, prefix: string): boolean;

/**
 * Parse ONE scope value of security.prefixes into a Map<prefix, policy>:
 * a string[] (all "allow") or a {prefix: policy} object. Invalid entries
 * are dropped.
 * @returns the scope map, or null when the value is not an array or a
 *   plain object.
 */
export function parsePrefixScope(value: unknown): PrefixScopeMap | null;

/**
 * Parse the GLOBAL-file shape of security.prefixes (plain array =
 * "global" scope; object = "global" key + repo-path keys).
 * @returns the parsed doc, or null for non-array/non-object input.
 */
export function parsePrefixDoc(value: unknown): PrefixDoc | null;

/**
 * All the "allow"-policy prefixes of a parsed scope map (the allowlist
 * contribution). Empty array for null/empty input.
 */
export function allAllowPrefixes(scope: PrefixScopeMap | null): string[];

/**
 * Serialize a parsed prefix doc back to settings form (mirrors the old
 * buildBashAllow shape rules: all-allow scopes collapse to string[], the
 * whole doc collapses to a plain array when there are no repo scopes).
 */
export function serializePrefixDoc(doc: {
  global?: PrefixScopeMap | null;
  repos?: Map<string, PrefixScopeMap> | null;
}): unknown;

/**
 * Canonicalize a raw path against `cwd`, resolving symlinks component by
 * component before applying `..`. Missing final destinations are retained.
 * Leading `~`, `~/`, `~+`, `~-`, and `~username` are expanded without
 * losing raw `..` components.
 */
export function canonicalizePath(cwd: string, rawPath: string): string;

/**
 * Normalize a policy PATH KEY: expand leading `~`, `~/`, `~+`, `~-`, or
 * `~username`, then resolve (absolute + normalized) against `cwd`. The single keying
 * rule shared by settings entries, session checks, and write-target
 * extraction.
 * @returns the normalized absolute path, or null for non-string/empty
 *   input or resolution failure. Never throws.
 */
export function normalizePathPolicyKey(
  cwd: string,
  rawPath: string,
): string | null;

/**
 * Parse the SESSION-scope form of the paths / prefixes overrides
 * (the /insecure-session store values): a blanket policy string OR a
 * plain object of string keys to policies. Invalid values become deny;
 * prefix keys are trimStart-sanitized the same way settings prefix keys
 * are. Invalid strings/shapes and invalid entries become deny (null is the
 * absent hand-built source form).
 * @returns {blanket, entries} — never throws, never null (both may be
 *   empty for absent input).
 */
export function parseSessionScope(value: unknown): {
  blanket: SecurityPolicy | null;
  entries: PrefixScopeMap;
};

/**
 * Load the per-batch policy view ONCE (one fresh read of the settings
 * files + trust + session overrides) for both policy families — callers
 * that check several targets in one decision batch should use this
 * instead of the per-call convenience wrappers.
 */
export function loadSecurityViews(
  cwd: string,
  sessionId: string | null,
): SecurityViews;

/**
 * Walk the prefix policy scopes for one command segment against ALREADY
 * LOADED sources. An exactPrefixes match is an allow overlay for the
 * complete command (leading whitespace ignored), regardless of the ordinary
 * session entry/blanket. Otherwise the walk is session per-entry (longest
 * match within the session set) → session blanket → trusted project →
 * global-file repo-key → global-file "global" → env (allow only). Marked
 * allow entries do not widen to siblings; marked ask/deny entries retain
 * their ordinary prefix behavior. `sources.session` accepts both the loaded
 * view shape and a legacy blanket string.
 */
export function effectivePrefixPolicyForSources(
  segment: string,
  sources: SecurityPrefixSources,
): PrefixPolicyResult;

/**
 * Convenience wrapper: load the views for (cwd, sessionId) and walk one
 * segment. Hot paths should prefer loadSecurityViews +
 * effectivePrefixPolicyForSources.
 */
export function effectivePrefixPolicy(
  segment: string,
  cwd: string,
  sessionId: string | null,
): PrefixPolicyResult;

/**
 * Convenience wrapper: the effective path-policy view (fresh read).
 * Hot paths should prefer loadSecurityViews.
 */
export function effectivePathPolicies(
  cwd: string,
  sessionId: string | null,
): PathPolicyView;
