// Spawn-whitelist / dir-policy for the little-coder fleet web-UI
// (requirement 4): the dashboard may only launch sessions under
// allowlisted directories.
//
// Extracted from webui-state.mjs (split — behavior unchanged). Plain
// dependency-light ESM (node:fs + node:os + node:path): importable both
// from jiti-loaded TS extensions (types in the sibling
// webui-dir-policy.d.mts) and from plain-.mjs scripts.

import { lstatSync, mkdirSync, readlinkSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, dirname, relative, sep } from "node:path";
import { canonicalizePath as canonicalizePolicyPath } from "./security-policy.mjs";

/**
 * Symlink-hop bound for the allowlist walk (mirrors the kernel's
 * MAXSYMLINKS): a symlink loop (a → b → a) must fail closed after a
 * bounded number of hops, never spin.
 */
const MAX_SYMLINK_HOPS = 40;

/** True when the raw path contains a `..` component (not just a suffix). */
function hasParentComponent(p) {
  return typeof p === "string" && p.split(/[\\/]+/).includes("..");
}

/**
 * Component-wise canonicalization shared with the permission policy. Unlike
 * path.resolve/realpathSync's JavaScript fallback, this resolves a symlink
 * before a following `..`, and retains missing suffixes for mkdir.
 * @param {string} p
 * @returns {string | null}
 */
function canonicalizeRaw(p) {
  try {
    return canonicalizePolicyPath(process.cwd(), p);
  } catch {
    return null;
  }
}

/**
 * Expand a leading `~` / `~/x` to the user's home dir; everything else is
 * anchored at the process cwd without lexically collapsing `..`. Keeping the
 * raw components is load-bearing: `link/..` must reach the kernel canonicalizer
 * in that order rather than becoming the link's lexical parent first.
 * @param {string} p
 * @returns {string}
 */
export function expandHome(p) {
  if (typeof p !== "string" || p.trim().length === 0) return "";
  const trimmed = p.trim();
  if (trimmed === "~") return homedir();
  if (trimmed.startsWith("~/") || (sep === "\\" && trimmed.startsWith("~\\"))) {
    return `${homedir()}${sep}${trimmed.slice(2)}`;
  }
  return isAbsolute(trimmed) ? trimmed : `${process.cwd()}${sep}${trimmed}`;
}

/**
 * Realpath every resolvable allowed dir; unresolvable (missing) entries are
 * kept separately — a candidate EQUAL to a missing allowed root is allowed
 * (the spawn's mkdir -p creates it), checked by exact expanded-path match.
 * @returns {{resolved: string[], unresolved: string[]}}
 */
function resolvedPrefixes(allowedDirs) {
  const resolved = [];
  const unresolved = [];
  for (const raw of allowedDirs) {
    const expanded = expandHome(String(raw));
    let pre = realpathOrNull(expanded);
    let unresolvedPath = expanded;
    if (hasParentComponent(expanded)) {
      // A raw `..` may be relative to a symlink target, not to the lexical
      // parent. Canonicalize before classifying the prefix as missing.
      const canonical = canonicalizeRaw(expanded);
      if (canonical === null) continue; // loop/unreadable → no grant
      unresolvedPath = canonical;
      pre = realpathOrNull(canonical);
    }
    if (pre !== null) resolved.push(pre);
    else if (unresolvedPath.length > 0) unresolved.push(unresolvedPath);
  }
  return { resolved, unresolved };
}

/**
 * Prefix check (symlink-safe): `p` (already realpath-resolved) must be
 * equal to an allowed dir or strictly inside one (the `+ sep` suffix
 * blocks `~/projects` matching `~/projects-evil`).
 * @param {string} p
 * @param {string[]} prefixes resolved allowed dirs
 * @returns {boolean}
 */
function insidePrefix(p, prefixes) {
  for (const pre of prefixes) {
    if (p === pre || pre === "/" || p.startsWith(pre + sep)) return true;
  }
  return false;
}

/**
 * The same prefix check for UNRESOLVED (missing) allowed roots — the raw
 * expanded paths, since there is no realpath to compare against. Needed
 * for a candidate that is a SUBPATH of a missing root (e.g. the spawn
 * shape /<missing-root>/<proj>, whose nearest existing ancestor is "/"):
 * an exact match alone would only accept the root itself.
 * @param {string} p
 * @param {string[]} roots unresolved (missing) allowed roots
 * @returns {boolean}
 */
function insideUnresolvedRoot(p, roots) {
  for (const root of roots) {
    if (p === root || p.startsWith(root + sep)) return true;
  }
  return false;
}

/**
 * Spawn-whitelist check (pure with respect to fs state, fail-closed):
 * the candidate, after realpath (symlink resolution) on BOTH sides, must
 * be equal to an allowed dir or strictly inside one. A NON-EXISTENT
 * candidate (a new project dir the spawn will create) is accepted by
 * resolving the NEAREST EXISTING ANCESTOR and re-attaching the missing
 * tail — the tail cannot contain symlinks (it does not exist), so that
 * is the best possible resolution; a candidate equal to a missing
 * allowed root is allowed (the spawn will create it). An empty allowlist
 * allows nothing. Never throws.
 *
 * SYMLINK INVARIANT (do not weaken): the walk-up decides existence at
 * each level with lstat, NOT realpath — a broken symlink lstats fine
 * while realpath returns null for it exactly as for a plain missing
 * path. Conflating the two let a candidate like /allowed/evil/x with
 * evil → /missing-target be silently skipped, the tail re-attached to
 * /allowed, and the predicate return TRUE for an out-of-list path. Now a
 * symlink component is resolved (readlinkSync; relative targets resolve
 * against the link's parent) and the RESOLVED TARGET is re-checked with
 * the strict rules (symlinkTargetAllowed): outside target → refused,
 * broken link → fails closed (its absent target can never be verified),
 * link chain → hop-bounded (MAX_SYMLINK_HOPS).
 *
 * ENFORCEMENT INVARIANT: this predicate is a GATE, not a creator. Every
 * path creation in the web-UI flow goes through ensureSpawnDir (allow
 * check → mkdir → post-mkdir re-verify), NEVER through isAllowedDir
 * alone.
 * @param {string} candidate
 * @param {string[]} allowedDirs
 * @returns {boolean}
 */
export function isAllowedDir(candidate, allowedDirs) {
  if (typeof candidate !== "string" || candidate.trim().length === 0) {
    return false;
  }
  if (!Array.isArray(allowedDirs) || allowedDirs.length === 0) return false;
  const prefixes = resolvedPrefixes(allowedDirs);
  if (prefixes.resolved.length === 0 && prefixes.unresolved.length === 0) {
    return false;
  }
  let expanded = expandHome(candidate);
  if (hasParentComponent(expanded) && hasInvalidPathComponent(expanded)) {
    return false;
  }
  if (hasParentComponent(expanded)) {
    // Do not let path.resolve/join erase link/.. before the symlink is
    // followed. The shared policy canonicalizer handles missing suffixes too.
    const canonical = canonicalizeRaw(expanded);
    if (canonical === null) return false;
    expanded = canonical;
  }
  const abs = realpathOrNull(expanded);
  if (abs !== null) return insidePrefix(abs, prefixes.resolved);
  // Missing candidate: walk up to the nearest EXISTING ancestor and
  // re-attach the missing tail to its realpath. Fails closed when no
  // ancestor resolves (cannot happen on a normal fs — the root exists).
  // A candidate EXACTLY EQUAL to a missing allowed root is allowed too —
  // the spawn will create it (the tail check below would also accept it,
  // but only if some ancestor happens to be under a RESOLVED prefix).
  //
  // lstat (not realpath) decides existence at each level so a broken
  // symlink on the path is HANDLED (strict target check) instead of
  // being skipped as a plain missing component (see SYMLINK INVARIANT
  // above).
  let anc = expanded;
  for (;;) {
    let st = null;
    try {
      st = lstatSync(anc);
    } catch {
      st = null;
    }
    if (st !== null) {
      if (st.isSymbolicLink()) {
        // Symlink component on the path: resolve the target and apply
        // the STRICT allowlist check to it (one direction, no fs-root
        // grant, hop-bounded) — a broken link's absent target fails
        // closed, an outside target is refused.
        const target = resolveLinkTarget(anc);
        if (target === null) return false; // unreadable link → fail closed
        return symlinkTargetAllowed(target, prefixes, 0);
      }
      // Nearest existing (non-symlink) ancestor: re-attach the missing
      // tail to its realpath and run the prefix checks (the original
      // behavior for symlink-free paths).
      const ancReal = realpathOrNull(anc); // non-null: lstat succeeded
      const tail = relative(anc, expanded);
      // Root-special-case the join: `"/" + sep + tail` yields "//tail",
      // which matches no prefix and no unresolved root — a MISSING allowed
      // root directly under / (e.g. /projects) would be refused even though
      // the spawn's mkdir -p would create it. "/" + tail is the correct
      // absolute path when the nearest existing ancestor IS the root.
      //
      // PORTABILITY NOTE (Linux-focused assumption — no code change): the
      // root landing above is a special case, NOT a grant. A MISSING
      // candidate directly under / (e.g. /newproj) lands its nearest
      // existing ancestor on / and is allowed ONLY through an explicit
      // "/" allowlist entry (insidePrefix's `pre === "/"` arm); under
      // any other allowlist (e.g. ~/projects) both the resolved-prefix
      // and the unresolved-root checks fail and the candidate is
      // REFUSED. (On Windows the join would yield "//tail" and refuse
      // likewise; that walk is not the one that matters — the project is
      // procfs-based / Linux-focused.) The symlink-target check
      // (symlinkTargetAllowed) deliberately has NO such root grant, where
      // the same grant would let a broken link fail OPEN.
      const hypothetical =
        ancReal === "/" ? "/" + tail : ancReal + (tail ? sep + tail : "");
      return (
        insidePrefix(hypothetical, prefixes.resolved) ||
        insideUnresolvedRoot(hypothetical, prefixes.unresolved)
      );
    }
    const parent = dirname(anc);
    if (parent === anc) return false; // fs root reached, nothing resolved
    anc = parent;
  }
}

/**
 * Resolve a symlink's target to an absolute path: absolute targets as
 * is; relative targets against the link's parent dir. Null when the
 * link is unreadable (the caller fails closed).
 * @param {string} linkPath
 * @returns {string | null}
 */
function rawLinkTarget(linkPath) {
  try {
    const raw = readlinkSync(linkPath);
    return isAbsolute(raw) ? raw : `${dirname(linkPath)}${sep}${raw}`;
  } catch {
    return null;
  }
}

function resolveLinkTarget(linkPath) {
  const target = rawLinkTarget(linkPath);
  if (target === null) return null;
  if (hasParentComponent(target)) {
    // The link target itself must be resolvable by the kernel. In particular,
    // file/.. and missing/.. are not silently repaired by canonicalization.
    if (
      realpathKernelOrNull(target) === null ||
      hasInvalidPathComponent(target)
    ) {
      return null;
    }
    // Preserve link/.. ordering instead of letting path.join collapse it
    // prematurely after the target has been verified.
    return canonicalizeRaw(target);
  }
  return target;
}

/**
 * Strict allowlist check for a SYMLINK TARGET (see the SYMLINK INVARIANT
 * on isAllowedDir). Stricter than the top-level candidate check on
 * purpose:
 *   - ONE direction only: the target must be under (or equal to) an
 *     allowlist entry — never a SUPERtree of one (the top-level check's
 *     missing-root re-attachment would otherwise let a link pointing at
 *     a parent of an entry expose the whole parent tree);
 *   - NO fs-root grant: a target whose nearest existing ancestor is the
 *     fs root itself (a broken link straight under /) is NOT verified
 *     inside any entry — the broken-link-under-/ shape fails closed here;
 *   - HOP-BOUNDED: a symlink loop fails closed after MAX_SYMLINK_HOPS.
 * @param {string} target the link's resolved (absolute) target path
 * @param {{resolved: string[], unresolved: string[]}} prefixes from resolvedPrefixes
 * @param {number} hop symlink hops resolved so far (loop bound)
 * @returns {boolean}
 */
function symlinkTargetAllowed(target, prefixes, hop) {
  if (hop > MAX_SYMLINK_HOPS) return false; // symlink loop → fail closed
  // Existing target: containment on the real location, one direction.
  // (An existing target can never sit under a MISSING root — the root
  // would exist too — so only resolved prefixes apply here.)
  // CORNER (fail-closed, rare): a target whose only claim on the list is
  // a MISSING root reached through this symlink is therefore refused,
  // even when mkdir -p would land inside the root's real location — a
  // broken link falls through to the unresolved-root walk below.
  const rp = realpathOrNull(target);
  if (rp !== null) {
    return insidePrefix(rp, prefixes.resolved);
  }
  // Broken link (target absent): walk up to the target's nearest
  // EXISTING ancestor (lstat — chained symlinks re-resolve, hop-
  // bounded), re-attach the missing tail to the ancestor's realpath,
  // and run the one-directional prefix checks on the result. The fs
  // root grants nothing (no root special case beyond an explicit "/"
  // entry): a missing target straight under / is not under any entry.
  let probe = target;
  for (;;) {
    let st = null;
    try {
      st = lstatSync(probe);
    } catch {
      st = null;
    }
    if (st !== null) {
      if (st.isSymbolicLink()) {
        const next = resolveLinkTarget(probe);
        if (next === null) return false; // unreadable link → fail closed
        // The tail below the link lands under `next`, so verifying
        // `next` itself (recursively) verifies the target.
        return symlinkTargetAllowed(next, prefixes, hop + 1);
      }
      const ancReal = realpathOrNull(probe); // non-null: lstat succeeded
      const tail = relative(probe, target);
      const hypothetical =
        ancReal === "/" ? "/" + tail : ancReal + (tail ? sep + tail : "");
      return (
        insidePrefix(hypothetical, prefixes.resolved) ||
        insideUnresolvedRoot(hypothetical, prefixes.unresolved)
      );
    }
    const parent = dirname(probe);
    if (parent === probe) return false; // fs root → nothing to verify
    probe = parent;
  }
}

/**
 * realpath that returns null (instead of throwing) when the path does not
 * exist or is not a string. @param {unknown} p @returns {string | null}
 */
function realpathOrNull(p) {
  if (typeof p !== "string" || p.length === 0) return null;
  try {
    // The native implementation follows symlink/.. in kernel order. The
    // JavaScript fallback is retained for platforms/mocks without .native;
    // raw .. paths are canonicalized by the component-wise helper above.
    if (typeof realpathSync.native === "function") {
      return realpathSync.native(p);
    }
    return realpathSync(p);
  } catch {
    return null;
  }
}

/** Native realpath for dangling-link detection, with a mock-friendly fallback. */
function realpathKernelOrNull(p) {
  if (typeof p !== "string" || p.length === 0) return null;
  try {
    if (typeof realpathSync.native === "function") {
      return realpathSync.native(p);
    }
    // The JS fallback can collapse link/.. lexically. Canonicalize only in
    // that fallback; production always takes the native branch above.
    const canonical = hasParentComponent(p) ? canonicalizeRaw(p) : p;
    return realpathSync(canonical ?? p);
  } catch {
    return null;
  }
}

/**
 * Reject invalid components encountered anywhere in the raw path. The
 * component-wise canonicalizer intentionally retains missing write targets,
 * but a dangling symlink is always invalid, and a regular file is invalid
 * when a following `..` requires directory traversal (`broken/..`,
 * `file/..`). Ordinary session-file paths remain supported. Walk with
 * dirname (not path.join/resolve, which would erase raw ..).
 */
function hasInvalidPathComponent(p) {
  let anc = p;
  let hops = 0;
  for (;;) {
    let st;
    try {
      st = lstatSync(anc);
    } catch {
      const parent = dirname(anc);
      if (parent === anc) return false;
      anc = parent;
      continue;
    }
    const suffix = p.slice(anc.length);
    if (st.isSymbolicLink()) {
      hops += 1;
      if (hops > MAX_SYMLINK_HOPS) return true;
      const target = rawLinkTarget(anc);
      const targetReal = target === null ? null : realpathKernelOrNull(target);
      if (targetReal === null) return true;
      try {
        // A file is a valid session-file candidate, but file/.. (or a
        // file/child/..) cannot be traversed as a directory by the kernel.
        if (
          !lstatSync(targetReal).isDirectory() &&
          hasParentComponent(suffix)
        ) {
          return true;
        }
      } catch {
        return true;
      }
    } else if (!st.isDirectory() && hasParentComponent(suffix)) {
      return true;
    }
    const parent = dirname(anc);
    if (parent === anc) return false;
    anc = parent;
  }
}

/**
 * Spawn-dir preparation — the ONE place that enforces "create only after
 * the allow check": allow check (fail-closed) → `mkdir -p` → post-mkdir
 * `realpathSync` RE-VERIFICATION. The re-verify is the two-line TOCTOU
 * guard: if the candidate path is swapped to a symlink pointing OUTSIDE
 * the allowlist between the check and the mkdir (or the created dir is
 * itself a link), realpath resolves the swap and the spawn is refused
 * instead of created in the escaped location. Callers (rpc-children
 * startChild) get a result, not an exception, so they can surface the
 * module's clear error messages verbatim.
 * @param {string} candidate spawn directory (may be `~`-prefixed)
 * @param {string[]} allowedDirs the spawn allowlist
 * @returns {{ok: true, path: string} | {ok: false, error: string}}
 */
export function ensureSpawnDir(candidate, allowedDirs) {
  const cwd = expandHome(candidate);
  // Check the RAW alias too: canonicalizing a dangling link/.. can otherwise
  // hide the broken link and make the canonical destination look allowed.
  if (hasParentComponent(cwd) && hasInvalidPathComponent(cwd)) {
    return {
      ok: false,
      error: `${cwd} is not in the allowed web-UI directory list — add it with /web-ui-dirs add ${cwd}`,
    };
  }
  // Canonicalize before both the allow decision and mkdir. In particular,
  // repo/link/.. where link -> outside/nested denotes outside, not repo.
  // mkdir on the raw alias could otherwise create outside/new before the
  // post-mkdir check had a chance to reject it.
  const canonical = canonicalizeRaw(cwd);
  if (canonical === null) {
    return {
      ok: false,
      error: `cannot canonicalize spawn dir ${cwd} (symlink loop or unreadable path)`,
    };
  }
  const allowPath = hasParentComponent(cwd) ? canonical : cwd;
  if (!isAllowedDir(allowPath, allowedDirs)) {
    return {
      ok: false,
      error: `${cwd} is not in the allowed web-UI directory list — add it with /web-ui-dirs add ${cwd}`,
    };
  }
  try {
    // Create the canonical destination, never the raw alias. This also makes
    // a missing suffix below a symlink land at the resolved target.
    mkdirSync(canonical, { recursive: true });
  } catch (err) {
    return {
      ok: false,
      error: `cannot create child cwd ${cwd}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  // Post-mkdir re-verification (TOCTOU): the allow check above saw the
  // path BEFORE the mkdir; a symlink swap in that window would have the
  // created dir resolving outside the allowlist. Fail closed.
  const real = realpathOrNull(canonical);
  if (real === null || !isAllowedDir(real, allowedDirs)) {
    return {
      ok: false,
      error: `spawn dir ${cwd} resolved outside the allowed web-UI directory list after creation (symlink?)`,
    };
  }
  return { ok: true, path: real };
}
