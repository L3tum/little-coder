// Shared, dependency-light (fs/path/os + the other _shared readers only)
// policy RESOLUTION for little-coder's security layer. Consumed by both
// gate extensions:
//
//   - permission-gate: per-segment prefix policies (deny blocks / ask
//     prompts / allow suppresses) folded into evaluateBashGated, the
//     one-time "security policies active" notice, and the allowlist loader
//     (little_coder.security.prefixes, the post-migration home of
//     little_coder.bash_allow).
//   - security: the unified shell-command check (prefix policy on the
//     whole command; per-path policies on write/edit/delete/shell-write
//     targets) and the /security status view.
//
// TWO POLICY FAMILIES, ONE KEY SPACE ("allow" | "deny" | "ask"):
//
//   PATHS — little_coder.security.paths: object of path → policy.
//     Resolution (effectivePathPolicies): session per-path entry (exact
//     match, from /insecure-session path …) → session blanket → trusted
//     project entry → global entry, first hit wins. Project-scope entries
//     are honored ONLY when the project is trusted
//     (isProjectTrustedFailClosed — the same fail-closed matrix as the old
//     bash_allow project scope); an untrusted repo's file contributes
//     nothing.
//
//   PREFIXES — little_coder.security.prefixes: the allowlist's new home.
//     Per-scope VALUES are polymorphic:
//       - a plain string[]          → every entry is policy "allow"
//       - an object {prefix: policy}→ per-prefix policies
//     The GLOBAL file's value is additionally polymorphic at the top level
//     (the old bash_allow shape): a plain array = the "global" scope, or an
//     object whose "global" key is the global scope and whose other keys
//     are canonical repo paths (per-repo scopes — what /allow writes).
//     Resolution (effectivePrefixPolicy) is a per-prefix first-wins walk:
//       session per-entry (longest matching prefix within the session set)
//       → session blanket (/insecure-session) → trusted project scope →
//       global-file repo-key scope (entry for the CURRENT repo) →
//       global-file "global" scope → LITTLE_CODER_BASH_ALLOW env
//       (allow only, verbatim) → none.
//     Within one scope the LONGEST matching prefix wins (most specific);
//     matching uses the exact word-boundary semantics of the gate's
//     matchesSafePrefix ("p " is a prefix with a word boundary; "p" also
//     matches "p" itself and "p …").
//
// Every reader is unmemoized (fresh read per call — same stance as
// resolveLittleCoderSettings; files are small) and fail-safe (never
// throws; missing/malformed contributes nothing). Callers that check
// several targets in one decision batch should call loadSecurityViews
// ONCE and reuse the result (bounds hot-path I/O).

import { readFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { canonicalizeAbsolutePath } from "./atomic-write.mjs";
import { resolveLittleCoderSettings } from "./little-coder-settings.mjs";
import {
  canonicalRepoKey,
  isProjectTrustedFailClosed,
} from "./project-trust.mjs";
import { readSecuritySessionOverrides } from "./security-session.mjs";

/** @typedef {"allow" | "deny" | "ask"} SecurityPolicy */
/** @typedef {{prefix: string, policy: SecurityPolicy}} PrefixPolicyMatch */
/** @typedef {{policy: SecurityPolicy | null, prefix: string | null, source: "session" | "project" | "repo" | "global" | "env" | null, exact?: boolean}} PrefixPolicyResult */

/**
 * Parse one policy value. Returns "allow" | "deny" | "ask" or null for
 * anything else (non-strings, wrong case, unknown words). Never throws.
 * @param {unknown} value
 * @returns {SecurityPolicy | null}
 */
export function parseSecurityPolicy(value) {
  return value === "allow" || value === "deny" || value === "ask"
    ? value
    : null;
}

/**
 * Word-boundary prefix match with the gate's exact semantics
 * (permission-gate matchesSafePrefix): a trailing space in the prefix is
 * the word boundary ("make " allows `make test` but not `makefoo`);
 * without it, the prefix still matches itself exactly or followed by a
 * space/tab.
 */
export function matchPolicyPrefix(segment, prefix) {
  if (
    typeof segment !== "string" ||
    typeof prefix !== "string" ||
    prefix.length === 0
  )
    return false;
  if (prefix.endsWith(" "))
    return segment.startsWith(prefix) || segment === prefix.trim();
  return (
    segment === prefix ||
    segment.startsWith(prefix + " ") ||
    segment.startsWith(prefix + "\t")
  );
}

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Parse the SESSION-scope form of the paths / prefixes overrides (the
 * /insecure-session store values): EITHER a blanket policy string
 * → {blanket, entries: empty} OR a plain object of string keys to
 * policies → per-entry map (invalid values become deny, keys trimStart-
 * sanitized the same way settings prefix keys are — a trailing space is
 * the word boundary and is deliberately preserved). The store itself can
 * hold only ONE value per key (the per-entry object replaces a blanket
 * string and vice versa); the combined {blanket, entries} shape exists
 * for the RESOLUTION walk so the two layers can be reasoned about
 * together.
 * @returns {{blanket: "allow"|"deny"|"ask"|null, entries: Map<string,
 *   "allow"|"deny"|"ask">}} — never throws, never null.
 */
export function parseSessionScope(value) {
  const out = { blanket: null, entries: new Map() };
  try {
    // null/undefined are the absent hand-built source form. The file reader
    // converts explicit malformed nulls to deny before they reach this parser.
    if (value === null || value === undefined) return out;
    if (typeof value === "string") {
      out.blanket = parseSecurityPolicy(value) ?? "deny";
      return out;
    }
    if (isPlainObject(value)) {
      const entries = Object.entries(value);
      if (entries.length === 0) {
        out.blanket = "deny";
        out.entries.set("", "deny");
        return out;
      }
      for (const [k, v] of entries) {
        const key = (typeof k === "string" ? k : "").trimStart();
        if (key.length === 0) {
          out.blanket = "deny";
          out.entries.set("", "deny");
          continue;
        }
        out.entries.set(key, parseSecurityPolicy(v) ?? "deny");
      }
      return out;
    }
    // Arrays, numbers, and other wrong shapes deny the whole session scope.
    out.blanket = "deny";
    return out;
  } catch {
    out.blanket = "deny";
    out.entries.clear();
    out.entries.set("", "deny");
    return out;
  }
}

/**
 * Normalize the `session` value of a prefix-sources object for the
 * resolution walk: accepts the loaded view shape ({blanket, entries} |)
 * null) AND the legacy blanket-string form (hand-built sources from
 * callers/tests that predate per-entry session scopes).
 * @returns {{blanket: "allow"|"deny"|"ask"|null, entries: Map}|null} —
 *   null when there is no session scope at all.
 */
function normalizeSessionSources(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") {
    return {
      blanket: parseSecurityPolicy(value) ?? "deny",
      entries: new Map(),
    };
  }
  if (isPlainObject(value)) {
    const rawBlanket = value.blanket;
    let blanket =
      rawBlanket === null || rawBlanket === undefined
        ? null
        : (parseSecurityPolicy(rawBlanket) ?? "deny");
    const entries = new Map();
    const raw = value.entries;
    const accept = (k, v) => {
      const key = (typeof k === "string" ? k : "").trimStart();
      if (key.length === 0) {
        entries.set("", "deny");
        return;
      }
      entries.set(key, parseSecurityPolicy(v) ?? "deny");
    };
    try {
      if (raw instanceof Map) for (const [k, v] of raw.entries()) accept(k, v);
      else if (isPlainObject(raw)) {
        const rawEntries = Object.entries(raw);
        if (rawEntries.length === 0) entries.set("", "deny");
        for (const [k, v] of rawEntries) accept(k, v);
      } else if (raw !== null && raw !== undefined) entries.set("", "deny");
    } catch {
      entries.set("", "deny");
    }
    if (entries.has("")) blanket = "deny";
    return blanket || entries.size > 0 ? { blanket, entries } : null;
  }
  return { blanket: "deny", entries: new Map() };
}

/**
 * Parse ONE scope value of security.prefixes into a Map<prefix, policy>.
 *   - string[]            → every valid string entry as "allow"
 *   - {prefix: policy}    → entries whose value parses as a policy
 * String entries are trimStart-sanitized and empties dropped (the legacy
 * bash_allow sanitize semantics: a trailing space is the word boundary and
 * is deliberately preserved). Non-strings and invalid policies are dropped.
 * @returns {Map<string, "allow"|"deny"|"ask">|null} — null when the value
 *   is not an array or a plain object (undefined, string, number, …).
 */
export function parsePrefixScope(value) {
  if (Array.isArray(value)) {
    const out = new Map();
    for (const entry of value) {
      if (typeof entry !== "string") continue;
      const s = entry.trimStart();
      if (s.length > 0) out.set(s, "allow");
    }
    return out;
  }
  if (isPlainObject(value)) {
    const out = new Map();
    for (const [prefix, policy] of Object.entries(value)) {
      if (typeof prefix !== "string") continue;
      const s = prefix.trimStart();
      if (s.length === 0) continue;
      const p = parseSecurityPolicy(policy);
      if (p) out.set(s, p);
    }
    return out;
  }
  return null;
}

/**
 * Parse the GLOBAL-file shape of security.prefixes (the old bash_allow
 * polymorphism): a plain array (→ "global" scope, all "allow") or an
 * object whose "global" key is the global scope and whose other keys are
 * canonical repo paths. Each scope value is parsed by parsePrefixScope;
 * scopes that fail to parse are dropped.
 * @returns {{global: Map|null, repos: Map<string, Map>|null}|null}
 */
export function parsePrefixDoc(value) {
  if (Array.isArray(value)) {
    return { global: parsePrefixScope(value), repos: null };
  }
  if (isPlainObject(value)) {
    const repos = new Map();
    let global = null;
    for (const [key, scopeValue] of Object.entries(value)) {
      if (typeof key !== "string" || key.length === 0) continue;
      const scope = parsePrefixScope(scopeValue);
      if (!scope) continue;
      if (key === "global") global = scope;
      else repos.set(key, scope);
    }
    return { global, repos };
  }
  return null;
}

function scopeValueToArray(scope) {
  return [...scope.entries()]
    .filter(([, policy]) => policy === "allow")
    .map(([prefix]) => prefix);
}

/**
 * All the "allow"-policy prefixes of a parsed scope map (the allowlist
 * contribution). Empty array for null/empty input.
 */
export function allAllowPrefixes(scope) {
  if (!scope) return [];
  return scopeValueToArray(scope);
}

/**
 * Serialize a parsed prefix doc back to settings form, mirroring the old
 * buildBashAllow shape rules: a scope whose entries are ALL "allow"
 * serializes as a plain string[] (so all-allow files keep their legacy
 * shape); a scope with any non-allow policy serializes as
 * {prefix: policy}. When there are no repo scopes the whole doc collapses
 * to a plain array (the "global" scope). Empty doc → [].
 */
export function serializePrefixDoc(doc) {
  const global = isPlainObject(doc?.global) ? doc.global : null;
  const repos = isPlainObject(doc?.repos) ? doc.repos : null;
  const serializeScope = (scope) => {
    if (!scope || scope.size === 0) return [];
    const hasNonAllow = [...scope.values()].some((p) => p !== "allow");
    if (!hasNonAllow) return scopeValueToArray(scope);
    const obj = Object.create(null);
    for (const [prefix, policy] of scope.entries()) obj[prefix] = policy;
    return obj;
  };
  // A serialized scope is [] | string[] (all-allow) | {prefix: policy}
  // (mixed) — emptiness is NOT v.length for the object form (a plain
  // object has no .length), which would silently drop the scope.
  const hasEntries = (v) =>
    Array.isArray(v) ? v.length > 0 : Object.keys(v).length > 0;
  const repoEntries = repos ? [...repos.entries()] : [];
  if (repoEntries.length === 0) return serializeScope(global);
  const out = Object.create(null);
  const g = serializeScope(global);
  if (hasEntries(g)) out.global = g;
  for (const [repoKey, scope] of repoEntries) {
    const v = serializeScope(scope);
    if (hasEntries(v)) out[repoKey] = v;
  }
  return out;
}

/** Resolve one ~username home without importing the shell scanner. */
function homeForUser(username) {
  try {
    for (const line of readFileSync("/etc/passwd", "utf8").split("\n")) {
      const fields = line.split(":");
      if (fields[0] === username && fields[5]) return fields[5];
    }
  } catch {
    // Fall through to the current user's home below.
  }
  try {
    if (os.userInfo().username === username) return os.homedir();
  } catch {
    // An unknown user is unresolved; the policy-key wrapper fails closed.
  }
  throw new Error(`unknown home directory for ~${username}`);
}

/**
 * Resolve a raw path against cwd using the same component-wise rules for
 * policy keys and workspace checks.  Leading `~`, `~/`, `~+`, `~-`, and
 * `~username` are expanded without first collapsing any following `..`
 * components.  Symlinks are resolved before `..`, including when the final
 * destination does not exist yet.
 * @throws when the path cannot be canonicalized (the policy-key wrapper
 *   below turns that into null; workspace callers have a lexical fallback).
 */
function canonicalizePolicyPath(cwd, rawPath, rejectDangling) {
  if (typeof rawPath !== "string") throw new TypeError("path must be a string");
  const base = typeof cwd === "string" && cwd.length > 0 ? cwd : process.cwd();
  const absoluteBase = path.isAbsolute(base)
    ? base
    : `${process.cwd()}${path.sep}${base}`;
  let p = rawPath;
  if (p === "~") p = os.homedir();
  else if (p.startsWith("~/")) p = `${os.homedir()}${path.sep}${p.slice(2)}`;
  else if (p === "~+" || p.startsWith("~+/")) {
    p = p === "~+" ? absoluteBase : `${absoluteBase}${path.sep}${p.slice(3)}`;
  } else if (p === "~-" || p.startsWith("~-/")) {
    const old = process.env.OLDPWD;
    if (!old) throw new Error("OLDPWD is not available");
    p = p === "~-" ? old : `${old}${path.sep}${p.slice(3)}`;
  } else {
    const namedUser = /^~([A-Za-z0-9_.-]+)(\/.*)?$/.exec(p);
    if (namedUser) {
      const home = homeForUser(namedUser[1]);
      p = namedUser[2] ? `${home}${namedUser[2]}` : home;
    }
  }

  // Preserve the raw spelling until the shared component-wise canonicalizer
  // has seen every component. path.resolve(base, p) would incorrectly erase
  // link/.. before the link can be resolved.
  const raw = path.isAbsolute(p) ? p : `${absoluteBase}${path.sep}${p}`;
  const canonical = canonicalizeAbsolutePath(raw);
  if (
    (canonical.invalid && (rejectDangling || !canonical.nonDirectory)) ||
    (rejectDangling && canonical.dangling)
  ) {
    throw new Error(`cannot canonicalize policy path: ${rawPath}`);
  }
  // A regular-file/child shape retains the historical string result for
  // workspace callers; policy-key normalization rejects it as well as
  // dangling links.
  return canonical.path;
}

/**
 * Public path canonicalization retains the historical missing/dangling-path
 * result for workspace callers. Policy-key normalization below opts into the
 * stricter dangling-symlink rejection.
 */
export function canonicalizePath(cwd, rawPath) {
  return canonicalizePolicyPath(cwd, rawPath, false);
}

/**
 * Normalize a policy PATH KEY: expand leading `~`, `~/`, `~+`, `~-`, or
 * `~username`, then resolve (absolute + normalized) against `cwd`. This is the
 * single keying rule shared by settings entries, session checks, and
 * write-target extraction — a lookup is exact-string on this form.
 * @returns the normalized absolute path, or null for non-string/empty
 *   input or any resolution failure. Never throws.
 */
export function normalizePathPolicyKey(cwd, rawPath) {
  if (typeof rawPath !== "string" || rawPath.length === 0) return null;
  try {
    return canonicalizePolicyPath(cwd, rawPath, true);
  } catch {
    return null;
  }
}

function securityRaw(namespace) {
  if (!isPlainObject(namespace)) return undefined;
  const sec = namespace.security;
  return isPlainObject(sec) ? sec : undefined;
}

function pathPolicyObject(value) {
  if (!isPlainObject(value)) return null;
  const out = new Map();
  for (const [rawKey, rawPolicy] of Object.entries(value)) {
    const policy = parseSecurityPolicy(rawPolicy);
    if (typeof rawKey === "string" && rawKey.length > 0 && policy)
      out.set(rawKey, policy);
  }
  return out;
}

// Exact approvals use the same leading-whitespace rule as session prefix
// keys.  The gate trims command input before lookup; keeping this helper in
// the shared resolver makes hand-built and file-backed sources agree too.
function normalizeExactCommand(command) {
  return typeof command === "string" ? command.trimStart() : "";
}

/**
 * Load the per-batch policy view ONCE (one fresh read of the settings
 * files + trust + session overrides) for both policy families:
 *
 *   prefixSources = {
 *     session:  {blanket, entries} | null,  // /insecure-session: per-entry
 *              //   map + blanket (string store form → blanket only;
 *              //   object store form → entries only)
 *     project:  Map|null,                    // trusted project scope only
 *     repo:     Map|null,                    // global file, current-repo key
 *     global:   Map|null,                    // global file, "global" scope
 *     env:      string[],                    // LITTLE_CODER_BASH_ALLOW (allow)
 *   }
 *   pathView = {
 *     session:  "allow"|"deny"|"ask"|null,   // /insecure-session blanket
 *     sessionEntries: Map<pathKey, policy>,  // /insecure-session per-path
 *                                            //   entries (string form →
 *                                            //   empty map); keys are
 *                                            //   normalized with
 *                                            //   normalizePathPolicyKey
 *     entries:  Map<pathKey, {policy, source}>,  // project → global, first wins
 *   }
 *
 * Both consumers (gate + security) should call this once per tool_call
 * decision batch rather than the per-call convenience wrappers.
 */
export function loadSecurityViews(cwd, sessionId) {
  let resolved = null;
  let trusted = false;
  let session = null;
  try {
    resolved = resolveLittleCoderSettings(cwd);
    trusted = isProjectTrustedFailClosed(cwd, resolved.defaultProjectTrust);
  } catch {
    /* fail closed: no project scope, no env below */
  }
  try {
    session = readSecuritySessionOverrides(sessionId ?? null);
  } catch {
    // A reader failure is malformed session state, not a missing store.
    session = {
      python: "deny",
      typescript: "deny",
      dangerous: "deny",
      paths: "deny",
      prefixes: "deny",
    };
  }

  const env = (
    typeof process.env.LITTLE_CODER_BASH_ALLOW === "string"
      ? process.env.LITTLE_CODER_BASH_ALLOW
      : ""
  )
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

  const prefixSources = {
    session: null,
    project: null,
    repo: null,
    global: null,
    env,
  };
  // dangerous_tool's "For this Session" approvals are stored as ordinary
  // session prefix entries plus this exact-command marker set. Keep the
  // marker separate from user-configured prefixes, which retain their
  // normal word-boundary matching.
  const exactPrefixes = new Set();
  const denyExactPrefixes = new Set();
  let denyAllSessionPrefixes = false;
  if (
    session &&
    Object.prototype.hasOwnProperty.call(session, "exactPrefixes") &&
    !isPlainObject(session.exactPrefixes)
  ) {
    denyAllSessionPrefixes = true;
  }
  if (isPlainObject(session?.exactPrefixes)) {
    for (const [command, exact] of Object.entries(session.exactPrefixes)) {
      const key = normalizeExactCommand(command);
      if (key.length === 0) {
        denyAllSessionPrefixes = true;
      } else if (exact === true) exactPrefixes.add(key);
      else denyExactPrefixes.add(key);
    }
  }
  if (exactPrefixes.size > 0) prefixSources.exactPrefixes = exactPrefixes;
  if (denyExactPrefixes.size > 0)
    prefixSources.denyExactPrefixes = denyExactPrefixes;
  // True when a settings doc still carries the legacy `bash_allow` key
  // with NO usable `security.prefixes` — the gate keeps serving that doc's
  // allowlist from the legacy key (per-document fallback), so the status
  // line must say so instead of silently omitting those entries.
  const legacyBashAllow = { project: false, global: false };
  const pathView = {
    session: null,
    sessionEntries: new Map(),
    entries: new Map(),
  };

  try {
    // Session scopes: the store holds ONE value per key — a blanket
    // string OR a per-entry object. Parse both forms; the RESOLUTION walk
    // gets the combined {blanket, entries} shape (per-entry beats blanket).
    const prefixSession = parseSessionScope(session?.prefixes);
    if (denyAllSessionPrefixes) {
      prefixSession.blanket = "deny";
      prefixSession.entries.set("", "deny");
    }
    if (prefixSession.blanket || prefixSession.entries.size > 0)
      prefixSources.session = prefixSession;
    const pathSession = parseSessionScope(session?.paths);
    pathView.session = pathSession.blanket;
    // Session path keys are normalized with the single keying rule so an
    // exact-match lookup works against any stored spelling.
    for (const [rawKey, policy] of pathSession.entries.entries()) {
      const key = normalizePathPolicyKey(cwd, rawKey);
      if (key) pathView.sessionEntries.set(key, policy);
      else pathView.session = "deny";
    }
    if (pathSession.entries.has("")) {
      // The malformed empty key denies the blanket; valid allow entries must
      // not re-open individual paths through the per-entry-first walk.
      for (const [key, policy] of pathView.sessionEntries) {
        if (policy === "allow") pathView.sessionEntries.delete(key);
      }
    }

    if (resolved) {
      const globalDoc = parsePrefixDoc(securityRaw(resolved.global)?.prefixes);
      prefixSources.global = globalDoc?.global ?? null;
      legacyBashAllow.global =
        globalDoc === null && resolved.global?.bash_allow !== undefined;
      let repoKey = null;
      try {
        repoKey = canonicalRepoKey(cwd);
      } catch {
        /* unknown cwd → no repo-scope entry */
      }
      prefixSources.repo =
        (repoKey && globalDoc?.repos && globalDoc.repos.get(repoKey)) || null;
      if (trusted) {
        const projectDoc = parsePrefixScope(
          securityRaw(resolved.project)?.prefixes,
        );
        prefixSources.project = projectDoc ?? null;
        legacyBashAllow.project =
          projectDoc === null && resolved.project?.bash_allow !== undefined;
      }
      // path entries: trusted project first (wins), then global — the
      // first scope to claim a normalized key keeps it.
      const projectEntries = trusted
        ? pathPolicyObject(securityRaw(resolved.project)?.paths)
        : null;
      const globalEntries = pathPolicyObject(
        securityRaw(resolved.global)?.paths,
      );
      if (projectEntries)
        for (const [rawKey, policy] of projectEntries.entries()) {
          const key = normalizePathPolicyKey(cwd, rawKey);
          if (key && !pathView.entries.has(key))
            pathView.entries.set(key, { policy, source: "project" });
        }
      if (globalEntries)
        for (const [rawKey, policy] of globalEntries.entries()) {
          const key = normalizePathPolicyKey(cwd, rawKey);
          if (key && !pathView.entries.has(key))
            pathView.entries.set(key, { policy, source: "global" });
        }
    }
  } catch {
    /* keep the fail-closed defaults */
  }
  return { prefixSources, pathView, legacyBashAllow };
}

/**
 * Walk the prefix policy scopes for one command segment. First-wins:
 * session per-entry (longest matching prefix WITHIN the session set) →
 * session blanket → trusted project → global-file repo-key → global-file
 * "global" → env (allow only). Within every other scope the longest
 * matching prefix wins, too. `sources.session` accepts both the loaded
 * view shape ({blanket, entries} | null) and the legacy blanket string.
 * Exact approvals are an allow overlay for the complete normalized raw
 * command, independently of the ordinary session entry or blanket policy.
 * A marked allow entry remains exact-only for sibling segments; marked
 * ask/deny entries retain their ordinary word-boundary behavior. Exact
 * matches are identified with `exact: true` so the permission gate can
 * distinguish an off-allowlist dangerous_tool approval from an ordinary
 * built-in safe prefix.
 * @returns {PrefixPolicyResult}
 */
function effectivePrefixPolicyForSourcesUnsafe(segment, sources) {
  if (!isPlainObject(sources))
    return { policy: null, prefix: null, source: null };
  const normalizedSegment =
    typeof segment === "string" ? segment.trimStart() : segment;
  const exactSessionPrefixes = new Set();
  const denyExactSessionPrefixes = new Set();
  const collectExact = (raw, target) => {
    if (!raw || (typeof raw !== "object" && typeof raw !== "function")) return;
    try {
      if (typeof raw[Symbol.iterator] === "function") {
        for (const command of raw) {
          const key = normalizeExactCommand(command);
          if (key.length === 0) denyExactSessionPrefixes.add("");
          else target.add(key);
        }
      } else if (typeof raw.has === "function") {
        // Compatibility with minimal hand-built ReadonlySet-like objects.
        for (const command of [normalizedSegment, segment]) {
          if (typeof command === "string" && raw.has(command)) {
            const key = normalizeExactCommand(command);
            if (key.length === 0) denyExactSessionPrefixes.add("");
            else target.add(key);
          }
        }
      }
    } catch {
      denyExactSessionPrefixes.add("");
    }
  };
  collectExact(sources.exactPrefixes, exactSessionPrefixes);
  collectExact(sources.denyExactPrefixes, denyExactSessionPrefixes);
  // Also accept hand-built object maps, not just the loaded Sets.
  if (isPlainObject(sources.exactPrefixes)) {
    const exactEntries = Object.entries(sources.exactPrefixes);
    const isCollection =
      typeof sources.exactPrefixes[Symbol.iterator] === "function" ||
      typeof sources.exactPrefixes.has === "function";
    if (!isCollection && exactEntries.length === 0)
      denyExactSessionPrefixes.add("");
    for (const [command, exact] of exactEntries) {
      const key = normalizeExactCommand(command);
      if (key.length === 0 || exact !== true) denyExactSessionPrefixes.add(key);
      else exactSessionPrefixes.add(key);
    }
  }
  if (isPlainObject(sources.denyExactPrefixes)) {
    for (const command of Object.keys(sources.denyExactPrefixes)) {
      denyExactSessionPrefixes.add(normalizeExactCommand(command));
    }
  }
  if (
    denyExactSessionPrefixes.has("") ||
    (typeof normalizedSegment === "string" &&
      normalizedSegment.length > 0 &&
      denyExactSessionPrefixes.has(normalizedSegment))
  ) {
    // A corrupt exact marker is a deny, never an invitation to fall through
    // to an ordinary session/settings allow for the same command.
    return { policy: "deny", prefix: null, source: "session" };
  }
  if (
    typeof normalizedSegment === "string" &&
    normalizedSegment.length > 0 &&
    exactSessionPrefixes.has(normalizedSegment)
  )
    return {
      policy: "allow",
      prefix: normalizedSegment,
      source: "session",
      exact: true,
    };

  /** @returns {PrefixPolicyMatch | null} */
  const inScope = (map, exactCommands = null) => {
    if (!map) return null;
    /** @type {PrefixPolicyMatch | null} */
    let best = null;
    try {
      const entries =
        typeof map.entries === "function"
          ? map.entries()
          : isPlainObject(map)
            ? Object.entries(map)[Symbol.iterator]()
            : null;
      if (!entries) return { prefix: "", policy: "deny" };
      for (const [rawPrefix, rawPolicy] of entries) {
        const prefix = typeof rawPrefix === "string" ? rawPrefix : "";
        const policy = parseSecurityPolicy(rawPolicy) ?? "deny";
        if (prefix.length === 0) return { prefix: "", policy: "deny" };
        // The exact overlay above handles the one approved command. Skip a
        // marked ALLOW entry for every sibling; ask/deny entries must still
        // participate in ordinary longest-prefix matching.
        if (policy === "allow" && exactCommands?.has(prefix)) continue;
        if (
          matchPolicyPrefix(normalizedSegment, prefix) &&
          (!best || prefix.length > best.prefix.length)
        )
          best = { prefix, policy };
      }
    } catch {
      return { prefix: "", policy: "deny" };
    }
    return best;
  };
  // Session scope: the per-entry set first (same within-scope rule —
  // longest match wins), then the blanket. Both report source "session".
  const sessionScope = normalizeSessionSources(sources.session);
  if (sessionScope) {
    if (sessionScope.entries.has(""))
      return { policy: "deny", prefix: null, source: "session" };
    const perEntry = inScope(sessionScope.entries, exactSessionPrefixes);
    if (perEntry && perEntry.prefix !== "")
      return {
        policy: perEntry.policy,
        prefix: perEntry.prefix,
        source: "session",
      };
    if (perEntry) return { policy: "deny", prefix: null, source: "session" };
    if (sessionScope.blanket)
      return { policy: sessionScope.blanket, prefix: null, source: "session" };
  }
  const project = inScope(sources.project);
  if (project && project.prefix !== "")
    return {
      policy: project.policy,
      prefix: project.prefix,
      source: "project",
    };
  if (project) return { policy: "deny", prefix: null, source: "project" };
  const repo = inScope(sources.repo);
  if (repo && repo.prefix !== "")
    return { policy: repo.policy, prefix: repo.prefix, source: "repo" };
  if (repo) return { policy: "deny", prefix: null, source: "repo" };
  const global = inScope(sources.global);
  if (global && global.prefix !== "")
    return { policy: global.policy, prefix: global.prefix, source: "global" };
  if (global) return { policy: "deny", prefix: null, source: "global" };
  if (Array.isArray(sources.env))
    for (const prefix of sources.env)
      if (matchPolicyPrefix(normalizedSegment, prefix))
        return { policy: "allow", prefix, source: "env" };
  return { policy: null, prefix: null, source: null };
}

/**
 * Never-throws boundary for malformed hand-built/source objects.
 * @returns {PrefixPolicyResult}
 */
export function effectivePrefixPolicyForSources(segment, sources) {
  try {
    return effectivePrefixPolicyForSourcesUnsafe(segment, sources);
  } catch {
    return { policy: "deny", prefix: null, source: "session" };
  }
}

/**
 * Convenience wrapper: load the views for (cwd, sessionId) and walk one
 * segment. Hot paths should prefer loadSecurityViews +
 * effectivePrefixPolicyForSources (one read per decision batch).
 */
export function effectivePrefixPolicy(segment, cwd, sessionId) {
  const { prefixSources } = loadSecurityViews(cwd, sessionId);
  return effectivePrefixPolicyForSources(segment, prefixSources);
}

/**
 * Convenience wrapper: the effective path-policy view for one batch.
 * `session` is the /insecure-session blanket (applies to every path);
 * `sessionEntries` is the /insecure-session per-path map (exact match
 * beats the blanket); `entries` maps normalized path keys to
 * {policy, source} (trusted project → global). Callers that also need
 * prefix sources should use loadSecurityViews.
 */
export function effectivePathPolicies(cwd, sessionId) {
  return loadSecurityViews(cwd, sessionId).pathView;
}
