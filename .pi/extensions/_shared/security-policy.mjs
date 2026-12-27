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

import { lstatSync, readFileSync, readlinkSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { resolveLittleCoderSettings } from "./little-coder-settings.mjs";
import {
  canonicalRepoKey,
  isProjectTrustedFailClosed,
} from "./project-trust.mjs";
import { readSecuritySessionOverrides } from "./security-session.mjs";

/**
 * Parse one policy value. Returns "allow" | "deny" | "ask" or null for
 * anything else (non-strings, wrong case, unknown words). Never throws.
 * @param {unknown} value
 * @returns {"allow"|"deny"|"ask"|null}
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
 * policies → per-entry map (invalid values dropped, keys trimStart-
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
  if (typeof value === "string") {
    out.blanket = parseSecurityPolicy(value);
    return out;
  }
  if (isPlainObject(value))
    for (const [k, v] of Object.entries(value)) {
      const key = (typeof k === "string" ? k : "").trimStart();
      if (key.length === 0) continue;
      const p = parseSecurityPolicy(v);
      if (p) out.entries.set(key, p);
    }
  return out;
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
  if (typeof value === "string") {
    const p = parseSecurityPolicy(value);
    return p ? { blanket: p, entries: new Map() } : null;
  }
  if (isPlainObject(value)) {
    const blanket = parseSecurityPolicy(value.blanket);
    const entries = new Map();
    const raw = value.entries;
    const accept = (k, v) => {
      const key = (typeof k === "string" ? k : "").trimStart();
      if (key.length === 0) return;
      const p = parseSecurityPolicy(v);
      if (p) entries.set(key, p);
    };
    if (raw instanceof Map) for (const [k, v] of raw.entries()) accept(k, v);
    else if (isPlainObject(raw))
      for (const [k, v] of Object.entries(raw)) accept(k, v);
    return blanket || entries.size > 0 ? { blanket, entries } : null;
  }
  return null;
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

const MAX_SYMLINK_EXPANSIONS = 40;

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

/** Split an absolute (or symlink-target) path without path.resolve's
 * lexical collapsing of `..`.  The caller supplies the root separately so
 * a symlink target can change roots (notably on Windows). */
function pathParts(pathname) {
  const root = path.parse(pathname).root;
  const separator = path.sep === "\\" ? /[\\/]+/ : "/";
  return {
    root,
    components: pathname
      .slice(root.length)
      .split(separator)
      .filter((component) => component.length > 0),
  };
}

/**
 * Canonicalize an absolute path one component at a time.  In particular,
 * do not call path.resolve on the raw input: `link/..` must first resolve
 * `link`, then apply `..` to the link target.  Missing components are kept
 * lexically so a not-yet-created final destination can still be checked.
 */
function canonicalizeAbsolute(pathname) {
  const initial = pathParts(pathname);
  let root = initial.root;
  let current = root;
  let pending = initial.components;
  let expansions = 0;

  while (pending.length > 0) {
    const component = pending.shift();
    if (component.length === 0 || component === ".") continue;
    if (component === "..") {
      current = current === root ? root : path.dirname(current);
      continue;
    }

    const candidate = path.join(current, component);
    let stats;
    try {
      stats = lstatSync(candidate);
    } catch (error) {
      // A missing suffix is normal for write targets and policy keys.  Keep
      // processing the remaining components rather than requiring the whole
      // destination to exist.
      if (error?.code === "ENOENT" || error?.code === "ENOTDIR") {
        current = candidate;
        continue;
      }
      throw error;
    }

    if (!stats.isSymbolicLink()) {
      current = candidate;
      continue;
    }

    expansions += 1;
    if (expansions > MAX_SYMLINK_EXPANSIONS) {
      throw Object.assign(
        new Error(`Too many symlink expansions: ${pathname}`),
        { code: "ELOOP" },
      );
    }

    const target = readlinkSync(candidate);
    const targetParts = pathParts(target);
    if (path.isAbsolute(target)) {
      root = targetParts.root;
      current = root;
    }
    // For a relative target, current is already the directory containing
    // the link, which is exactly the base required for target/.. processing.
    pending = [...targetParts.components, ...pending];
  }

  return current;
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
export function canonicalizePath(cwd, rawPath) {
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

  // Preserve the raw spelling until canonicalizeAbsolute has seen every
  // component.  path.resolve(base, p) would incorrectly erase link/.. before
  // the link can be resolved.
  const raw = path.isAbsolute(p) ? p : `${absoluteBase}${path.sep}${p}`;
  return canonicalizeAbsolute(raw);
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
    return canonicalizePath(cwd, rawPath);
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
    /* no overrides */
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
  if (isPlainObject(session?.exactPrefixes)) {
    for (const [command, exact] of Object.entries(session.exactPrefixes)) {
      const key = normalizeExactCommand(command);
      if (exact === true && key.length > 0) exactPrefixes.add(key);
    }
  }
  if (exactPrefixes.size > 0) prefixSources.exactPrefixes = exactPrefixes;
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
    if (prefixSession.blanket || prefixSession.entries.size > 0)
      prefixSources.session = prefixSession;
    const pathSession = parseSessionScope(session?.paths);
    pathView.session = pathSession.blanket;
    // Session path keys are normalized with the single keying rule so an
    // exact-match lookup works against any stored spelling.
    for (const [rawKey, policy] of pathSession.entries.entries()) {
      const key = normalizePathPolicyKey(cwd, rawKey);
      if (key) pathView.sessionEntries.set(key, policy);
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
 * @returns {{policy: "allow"|"deny"|"ask"|null, prefix: string|null,
 *            source: "session"|"project"|"repo"|"global"|"env"|null,
 *            exact?: boolean}}
 */
export function effectivePrefixPolicyForSources(segment, sources) {
  if (!isPlainObject(sources))
    return { policy: null, prefix: null, source: null };
  const normalizedSegment =
    typeof segment === "string" ? segment.trimStart() : segment;
  const exactSessionPrefixes = new Set();
  const rawExactPrefixes = sources.exactPrefixes;
  if (
    rawExactPrefixes &&
    (typeof rawExactPrefixes === "object" ||
      typeof rawExactPrefixes === "function")
  ) {
    if (typeof rawExactPrefixes[Symbol.iterator] === "function") {
      for (const command of rawExactPrefixes) {
        const key = normalizeExactCommand(command);
        if (key.length > 0) exactSessionPrefixes.add(key);
      }
    } else if (typeof rawExactPrefixes.has === "function") {
      // Retain compatibility with minimal hand-built ReadonlySet-like
      // objects. Loaded sources are real Sets and take the branch above.
      for (const command of [normalizedSegment, segment]) {
        if (typeof command === "string" && rawExactPrefixes.has(command)) {
          const key = normalizeExactCommand(command);
          if (key.length > 0) exactSessionPrefixes.add(key);
        }
      }
    }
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

  const inScope = (map, exactCommands = null) => {
    let best = null;
    if (map)
      for (const [prefix, policy] of map.entries()) {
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
    return best;
  };
  // Session scope: the per-entry set first (same within-scope rule —
  // longest match wins), then the blanket. Both report source "session".
  const sessionScope = normalizeSessionSources(sources.session);
  if (sessionScope) {
    const perEntry = inScope(sessionScope.entries, exactSessionPrefixes);
    if (perEntry)
      return {
        policy: perEntry.policy,
        prefix: perEntry.prefix,
        source: "session",
      };
    if (sessionScope.blanket)
      return { policy: sessionScope.blanket, prefix: null, source: "session" };
  }
  const project = inScope(sources.project);
  if (project)
    return {
      policy: project.policy,
      prefix: project.prefix,
      source: "project",
    };
  const repo = inScope(sources.repo);
  if (repo) return { policy: repo.policy, prefix: repo.prefix, source: "repo" };
  const global = inScope(sources.global);
  if (global)
    return { policy: global.policy, prefix: global.prefix, source: "global" };
  if (Array.isArray(sources.env))
    for (const prefix of sources.env)
      if (matchPolicyPrefix(normalizedSegment, prefix))
        return { policy: "allow", prefix, source: "env" };
  return { policy: null, prefix: null, source: null };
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
