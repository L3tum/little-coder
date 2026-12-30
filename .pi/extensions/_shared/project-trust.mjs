// Shared, pi-faithful project-trust resolution for little-coder extensions
// that need a non-interactive, fail-closed decision (permission-gate's
// project-scope bash_allow gate, benchmark-profiles' project-scope model
// profiles).
//
// Mirrors pi's `resolveProjectTrusted` / `findNearestTrustEntry`
// (dist/core/trust-manager.js) WITHOUT importing the pi runtime:
//   - pi's ProjectTrustStore is only reachable through the package root
//     barrel (the exports map has no subpath), which drags the entire
//     runtime into each extension's jiti instance;
//   - every ProjectTrustStore.get() takes a synchronous file lock, which a
//     read-only lookup does not need.
//
// PI-VERSION PIN: this reads/writes `~/.pi/agent/trust.json` and honors
// `defaultProjectTrust` per the pi ~0.80.x trust model (boolean-or-null map
// keyed by canonical absolute path, nearest-ancestor decision). If pi changes
// the trust store's on-disk format (e.g. a new field, a different key
// scheme, or a versioned file), re-verify this module against the new
// dist/core/trust-manager.js — a format drift here silently fails closed
// (wrong trust decision), which is safe but surprising.
//
// Deliberate divergence (do not "simplify" to ctx.isProjectTrusted()):
//   - little-coder has no prompt here. pi's "ask" default would prompt in
//     its own flow; for us "ask" / "never" / unknown => not trusted.
//   - Session-level trust granted via pi's interactive prompt is NOT honored
//     by this gate (it only reads trust.json + defaultProjectTrust).
//
// No read lock: pi writes trust.json with a plain (non-atomic) writeFileSync,
// so a torn read during a concurrent /trust decision is possible; the parse
// error is caught and the decision fails closed to defaultProjectTrust.
//
// Unit-testable and cheap under jiti; no pi runtime imports.
//
// Shipped as plain `.mjs` (types in the sibling `.d.mts`) so the plain-.mjs
// launcher can import it natively, exactly like settings-write.mjs.

import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { getAgentDir } from "./little-coder-settings.mjs";
import { canonicalizePath, isPathWithin } from "./atomic-write.mjs";

/**
 * Canonical key for "the current repo": the real, absolute launch
 * directory (realpath, matching how pi's trust.json canonicalizes cwd
 * paths; falls back to resolve() if realpath fails).
 * @param {string} cwd
 * @returns {string}
 */
export function canonicalRepoKey(cwd) {
  try {
    const canonical = canonicalizePath(cwd);
    // Never lexically collapse an invalid raw alias back to its repo: doing
    // so could make a looped link/.. inherit the repo's settings. The trust
    // resolver separately marks the case invalid and fails closed.
    return canonical.path || resolve(cwd);
  } catch {
    return resolve(cwd);
  }
}

/** Absolute spelling which deliberately retains raw `..` components. */
function absoluteRaw(cwd) {
  if (typeof cwd !== "string") return resolve(String(cwd ?? ""));
  return isAbsolute(cwd) ? cwd : `${process.cwd()}${sep}${cwd}`;
}

function trustFile(agentDir) {
  // getAgentDir() may contain a symlink/.. alias. Canonicalize the directory
  // before appending the fixed filename so join cannot erase that ordering.
  const canonical = canonicalizePath(agentDir);
  if (canonical.invalid || canonical.dangling) return null;
  return join(canonical.path, "trust.json");
}

/**
 * Read the nearest stored trust decision for `cwd` from
 * `<agentDir>/trust.json` (pi's trust store: a flat map of canonical
 * directory path -> true | false | null).
 *
 * pi-exact semantics (trust-manager.js `findNearestTrustEntry` +
 * `readTrustFile`):
 *   - walk from the canonicalized cwd up through ancestors;
 *   - the nearest entry that is strictly `true` or `false` wins;
 *   - `null` entries (a "trust parent" decision clears the child) are
 *     skipped and the walk CONTINUES upward;
 *   - any value that is not true/false/null is an invalid store (pi's
 *     readTrustFile throws) -> returned as null here (fail closed);
 *   - missing file, malformed JSON, non-object root -> null (no decision).
 *
 * Never throws.
 *
 * @param {string} agentDir
 * @param {string} cwd
 * @returns {boolean | null}
 */
// (P2) Module-level memo for the parsed + validated trust map. readTrustDecision
// otherwise re-reads, re-parses, and re-validates the ENTIRE map (O(N) in trust
// entries) on every call — which is on the per-token-limit-turn path. Invalidate
// by file path + realpath + mtimeMs + ctimeMs + size + inode, so replacing
// trust.json through a symlink cannot reuse a stale map. ctime also catches
// in-place rewrites when mtime is restored. Accepted limitation: a content-only
// rewrite with identical mtimeMs, ctimeMs, size, and inode is undetectable on
// coarse-timestamp filesystems.
let trustMapMemo = {
  path: null,
  realPath: null,
  mtimeMs: null,
  ctimeMs: null,
  size: null,
  dev: null,
  ino: null,
  map: null,
};

/** Drop the trust-map memo (test isolation; the _ForTests seam pattern). */
export function _clearTrustCacheForTests() {
  trustMapMemo = {
    path: null,
    realPath: null,
    mtimeMs: null,
    ctimeMs: null,
    size: null,
    dev: null,
    ino: null,
    map: null,
  };
}

/** Read + parse + validate the trust map. null on any failure: missing file,
 * malformed JSON, non-object root, or an invalid value anywhere (pi's
 * readTrustFile treats a corrupt store as "no decision", fail closed). */
function readAndValidateTrustMap(file) {
  let raw;
  try {
    raw = readFileSync(file, "utf-8");
  } catch {
    return null; // missing or unreadable
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    return null;
  // Validate the whole map up front, like pi's readTrustFile.
  for (const value of Object.values(parsed)) {
    if (value !== true && value !== false && value !== null) return null;
  }
  return parsed;
}

/**
 * Workflow and agent content lives below these repository-controlled marker
 * directories. The marker lets trust resolution enforce a repository boundary
 * even when the content path itself is a symlink (or is below one).
 */
function markerRepositoryRoot(path) {
  const absolute = absoluteRaw(path);
  let best = null;
  for (const marker of [".little-coder", ".pi"]) {
    const withTail = `${sep}${marker}${sep}`;
    const exact = `${sep}${marker}`;
    let index = absolute.lastIndexOf(withTail);
    if (index < 0 && absolute.endsWith(exact)) {
      index = absolute.length - exact.length;
    }
    if (index < 0) continue;
    const root = dirname(absolute.slice(0, index + exact.length));
    if (best === null || root.length > best.length) best = root;
  }
  return best;
}

function contentRepositoryRoot(path) {
  const absolute = absoluteRaw(path);
  const markerRoot = markerRepositoryRoot(absolute);
  if (markerRoot !== null) return markerRoot;

  // Also cover file content outside the conventional marker directories. For
  // a file (including a symlink to one), use the nearest lexical parent before
  // any symlink as the repository boundary. Thus a link to a file inside the
  // repo can be canonicalized, while a link escaping that repo cannot inherit
  // trust from a broader parent such as /tmp.
  let targetIsFile = /\.(?:json|md)$/.test(absolute);
  try {
    const st = lstatSync(absolute);
    targetIsFile =
      st.isFile() || (st.isSymbolicLink() && statSync(absolute).isFile());
  } catch {
    // Missing .json/.md content is still a file-shaped trust target; other
    // missing paths retain the historical cwd behavior.
  }
  if (!targetIsFile) return null;

  let parent = dirname(absolute);
  for (;;) {
    try {
      const st = lstatSync(parent);
      if (st.isSymbolicLink()) return dirname(parent);
      if (st.isDirectory()) return parent;
    } catch {
      // Keep walking to the nearest existing lexical ancestor.
    }
    const next = dirname(parent);
    if (next === parent) return parent;
    parent = next;
  }
}

/** Canonical trust key plus a fail-closed repository-boundary check. */
function trustContext(cwd) {
  let absolute;
  try {
    absolute = absoluteRaw(cwd);
  } catch {
    return { valid: false, key: "" };
  }
  // Do not resolve() the raw alias here: doing so would turn link/.. into
  // the lexical repo before the component-wise canonicalizer can follow link.
  const canonical = canonicalizePath(absolute);
  if (canonical.invalid || canonical.dangling) {
    return { valid: false, key: canonical.path };
  }
  // If the lexical path is outside the repo but points at repository content,
  // use the canonical target's marker too. The reverse direction (an in-repo
  // link pointing outside) is rejected by the lexical marker above.
  const repo =
    markerRepositoryRoot(absolute) ??
    markerRepositoryRoot(canonical.path) ??
    contentRepositoryRoot(absolute);
  if (repo !== null) {
    const canonicalRepo = canonicalizePath(repo);
    if (
      canonicalRepo.invalid ||
      canonicalRepo.dangling ||
      !isPathWithin(canonicalRepo.path, canonical.path)
    ) {
      return { valid: false, key: canonical.path };
    }
  }
  return { valid: true, key: canonical.path };
}

function readTrustDecisionDetailed(agentDir, cwd) {
  const file = trustFile(agentDir);
  if (file === null) {
    return {
      map: new Map(),
      path: "",
      found: false,
      valid: false,
      decision: null,
    };
  }
  let mtimeMs;
  let ctimeMs;
  let size;
  let realPath = null;
  let dev = null;
  let ino = null;
  try {
    const st = statSync(file);
    mtimeMs = st.mtimeMs;
    ctimeMs = st.ctimeMs;
    size = st.size;
    realPath = realpathSync(file);
    dev = st.dev;
    ino = st.ino;
  } catch {
    mtimeMs = null; // file absent (or unreadable)
    ctimeMs = null;
    size = null;
  }
  // Memo hit (same file, same mtime + ctime + size) → reuse the validated map without
  // re-reading/re-parsing/re-validating. Miss → re-read and refresh the memo.
  if (
    trustMapMemo.path === file &&
    trustMapMemo.realPath === realPath &&
    trustMapMemo.mtimeMs === mtimeMs &&
    trustMapMemo.ctimeMs === ctimeMs &&
    trustMapMemo.size === size &&
    trustMapMemo.dev === dev &&
    trustMapMemo.ino === ino
  ) {
    return trustDecisionFromMap(trustMapMemo.map, cwd);
  }
  const map = readAndValidateTrustMap(file);
  trustMapMemo = {
    path: file,
    realPath,
    mtimeMs,
    ctimeMs,
    size,
    dev,
    ino,
    map,
  };
  return trustDecisionFromMap(map, cwd);
}

/**
 * Read the public nearest-ancestor decision. Invalid/out-of-repository content
 * returns null here; the matrix uses the detailed result below so it cannot
 * accidentally fall through to defaultProjectTrust = "always".
 */
export function readTrustDecision(agentDir, cwd) {
  return readTrustDecisionDetailed(agentDir, cwd).decision;
}

/**
 * Nearest-ancestor boolean walk over a validated map. The `valid` flag is
 * separate from `decision`: null means no stored decision, while valid=false
 * means the canonical content target escaped the repository or was unsafe.
 */
function trustDecisionFromMap(map, cwd) {
  if (typeof cwd !== "string" && !map) {
    // Preserve the historical no-store behavior for an omitted cwd: there is
    // no decision to canonicalize, so the caller's default still applies.
    return { decision: null, valid: true };
  }
  const context = trustContext(cwd);
  if (!context.valid) return { decision: null, valid: false };
  if (!map) return { decision: null, valid: true };
  let currentDir = context.key;
  for (;;) {
    if (Object.prototype.hasOwnProperty.call(map, currentDir)) {
      const value = map[currentDir];
      if (value === true || value === false) {
        return { decision: value, valid: true };
      }
    }
    // `null` (and absent) entries: keep walking upward.
    const parentDir = dirname(currentDir);
    if (parentDir === currentDir) return { decision: null, valid: true };
    currentDir = parentDir;
  }
}

/**
 * Trust matrix for honoring project-scope (untrusted repo) little-coder
 * settings.
 * (1) The stored trust.json decision for this cwd comes FIRST (pi-exact
 *     precedence): `true` -> trusted, `false` -> not trusted (an explicit
 *     distrust beats "always"), `null`/absent -> fall through to (2).
 * (2) defaultProjectTrust "always" -> trusted; "never" / "ask" / any
 *     unknown string -> not trusted (fail-closed; little-coder has no
 *     prompt here — pi would prompt on "ask").
 * (3) Ancestor walk (see readTrustDecision): a trusted PARENT directory
 *     grants project trust to every repo under it.
 * (4) Any read/parse failure fails closed (the matrix falls to (2)).
 *
 * @param {string} cwd
 * @param {string | null | undefined} defaultProjectTrust
 * @returns {boolean}
 */
export function isProjectTrustedFailClosed(cwd, defaultProjectTrust) {
  try {
    const result = readTrustDecisionDetailed(getAgentDir(), cwd);
    if (!result.valid) return false;
    if (result.decision === true) return true;
    if (result.decision === false) return false;
    return defaultProjectTrust === "always";
  } catch {
    return false;
  }
}
