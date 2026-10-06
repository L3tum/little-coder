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
import { isAbsolute, dirname, join, relative, resolve, sep } from "node:path";

/**
 * Symlink-hop bound for the allowlist walk (mirrors the kernel's
 * MAXSYMLINKS): a symlink loop (a → b → a) must fail closed after a
 * bounded number of hops, never spin.
 */
const MAX_SYMLINK_HOPS = 40;

/**
 * Expand a leading `~` / `~/x` to the user's home dir; everything else is
 * resolved against the process cwd (matches getAgentDir's convention).
 * @param {string} p
 * @returns {string}
 */
export function expandHome(p) {
  if (typeof p !== "string" || p.trim().length === 0) return "";
  const trimmed = p.trim();
  if (trimmed === "~") return homedir();
  if (trimmed.startsWith("~/") || (sep === "\\" && trimmed.startsWith("~\\"))) {
    return join(homedir(), trimmed.slice(2));
  }
  return isAbsolute(trimmed) ? trimmed : resolve(trimmed);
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
    const pre = realpathOrNull(expanded);
    if (pre !== null) resolved.push(pre);
    else if (expanded.length > 0) unresolved.push(expanded);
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
  const expanded = expandHome(candidate);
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
function resolveLinkTarget(linkPath) {
  try {
    const raw = readlinkSync(linkPath);
    return raw.startsWith("/") ? raw : join(dirname(linkPath), raw);
  } catch {
    return null;
  }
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
    return realpathSync(p);
  } catch {
    return null;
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
  if (!isAllowedDir(cwd, allowedDirs)) {
    return {
      ok: false,
      error: `${cwd} is not in the allowed web-UI directory list — add it with /web-ui-dirs add ${cwd}`,
    };
  }
  try {
    mkdirSync(cwd, { recursive: true });
  } catch (err) {
    return {
      ok: false,
      error: `cannot create child cwd ${cwd}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  // Post-mkdir re-verification (TOCTOU): the allow check above saw the
  // path BEFORE the mkdir; a symlink swap in that window would have the
  // created dir resolving outside the allowlist. Fail closed.
  const real = realpathOrNull(cwd);
  if (real === null || !isAllowedDir(real, allowedDirs)) {
    return {
      ok: false,
      error: `spawn dir ${cwd} resolved outside the allowed web-UI directory list after creation (symlink?)`,
    };
  }
  return { ok: true, path: real };
}
