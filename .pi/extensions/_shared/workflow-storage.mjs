/** Workflow file storage: scoped discovery, loading, atomic save, and delete. */

import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import {
  atomicWriteJson,
  canonicalizePath,
  isPathWithin,
  withDirectoryAnchor,
} from "./atomic-write.mjs";
import { getAgentDir, pkgSettingsRoot } from "./little-coder-settings.mjs";
import { isValidWorkflowName } from "./workflow-core.mjs";

// ---------------------------------------------------------------------------
// Storage (project→global→bundled first-hit-wins, atomic save, env override)
// ---------------------------------------------------------------------------

/**
 * Expand the `~` prefix used by workflow directory environment variables.
 * Relative paths are deliberately left relative, matching the existing
 * LITTLE_CODER_WORKFLOWS_DIR override behavior.
 */
function expandWorkflowsDir(value) {
  const v = value.trim();
  return v === "~"
    ? homedir()
    : v.startsWith("~/") || v.startsWith("~\\")
      ? join(homedir(), v.slice(2))
      : v;
}

/**
 * The package-shipped workflows directory, when this module is installed in
 * a package layout (<pkgRoot>/.pi/extensions/_shared/workflow-def.mjs).
 * Never infer a bundled directory from the caller's cwd: the fallback is
 * anchored to this module so an arbitrary project cannot become a package
 * workflow provider accidentally.
 *
 * @returns {string | null}
 */
function packageBundledWorkflowsDir() {
  try {
    const fallback = join(pkgSettingsRoot(), ".pi", "workflows");
    return statSync(fallback).isDirectory() ? fallback : null;
  } catch {
    return null;
  }
}

/** Resolve the configured bundled dir even when a single-dir override is active. */
function configuredBundledWorkflowsDir() {
  const env = process.env.LITTLE_CODER_BUNDLED_WORKFLOWS_DIR;
  return env && env.trim()
    ? expandWorkflowsDir(env)
    : packageBundledWorkflowsDir();
}

/**
 * The workflows tree. `LITTLE_CODER_WORKFLOWS_DIR` (test override) wins
 * outright; otherwise the per-scope dirs are:
 *   project: `<cwd>/.little-coder/workflows`
 *   global : `~/.little-coder/workflows`
 *   bundled: `$LITTLE_CODER_BUNDLED_WORKFLOWS_DIR`, or the package's
 *            `.pi/workflows` directory when that directory is available.
 * A `~` prefix on either environment override is expanded to the home dir.
 * The single-dir override disables bundled (`bundled: null`), so every
 * resolution/listing API ignores bundled while `override` is set.
 *
 * @param {string} [cwd]
 * @returns {{project: string, global: string, bundled: string | null, override: string | null}}
 */
export function workflowsDirs(cwd) {
  const effCwd = cwd ?? process.cwd();
  const overrideEnv = process.env.LITTLE_CODER_WORKFLOWS_DIR;
  if (overrideEnv && overrideEnv.trim()) {
    const expanded = expandWorkflowsDir(overrideEnv);
    return {
      project: expanded,
      global: expanded,
      bundled: null,
      override: expanded,
    };
  }
  const bundled = configuredBundledWorkflowsDir();
  return {
    project: join(effCwd, ".little-coder", "workflows"),
    global: join(homedir(), ".little-coder", "workflows"),
    bundled,
    override: null,
  };
}

/**
 * List the `.json` file names in ONE dir by PRESENCE: valid name + regular
 * file. Does NOT parse — a malformed file still counts as present (its name
 * owns the listing slot and shadows lower-precedence entries); the loadability check
 * is the caller's concern. Never throws.
 *
 * @param {string} dir
 * @returns {string[]}
 */
function listDirFileNames(dir) {
  const names = [];
  try {
    const st = statSync(dir);
    if (!st.isDirectory()) return [];
    for (const entry of readdirSync(dir)) {
      if (!entry.endsWith(".json")) continue;
      const name = entry.slice(0, -5);
      if (!isValidWorkflowName(name)) continue;
      try {
        if (!statSync(join(dir, entry)).isFile()) continue;
      } catch {
        continue;
      }
      names.push(name);
    }
  } catch {
    return [];
  }
  return names.sort();
}

/**
 * Read + parse ONE workflow file (`<dir>/<name>.json`) and return its
 * document, or null when the file is absent, unparseable, or parses to a
 * non-object (bare scalar / array) — the exact loadability predicate the
 * storage walk uses. Each call touches at most one file. Never throws.
 *
 * @param {string} dir
 * @param {string} name
 * @returns {object | null}
 */
function readWorkflowDoc(dir, name) {
  try {
    const p = join(dir, `${name}.json`);
    if (!existsSync(p)) return null;
    const parsed = JSON.parse(readFileSync(p, "utf-8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/**
 * The ONE listing pass behind listWorkflows and listWorkflowsWithDocs —
 * the two must never drift, so both project this single source. Walks
 * project → global → bundled and yields, in listing order (project files by
 * file PRESENCE first, then global files not owned by a project file, then
 * bundled-only files), one entry per visible name:
 *  - `scope`: the EFFECTIVE resolution loadWorkflow performs — "project"
 *    when the project file loads, "global" when a malformed project copy
 *    falls through to a loadable same-named global or bundled file; "bundled"
 *    when only the bundled copy loads; and "project" (degenerate — loading
 *    it fails with a clear error) when no copy loads; under the
 *    LITTLE_CODER_WORKFLOWS_DIR override the tree is a single dir and every
 *    entry is "project"
 *  - `doc`: the parsed document of the name's GOVERNING file (the one
 *    loadWorkflow would return), or null when that governing file is not
 *    loadable (a malformed project entry with no loadable same-named
 *    global or bundled file).
 * Every workflow file is read+parsed AT MOST ONCE. Never throws.
 *
 * @param {string} [cwd]
 * @returns {{name: string, scope: "project"|"global"|"bundled", doc: object | null}[]}
 */
function listWorkflowEntries(cwd) {
  const dirs = workflowsDirs(cwd);
  /** @type {{name: string, scope: "project"|"global"|"bundled", doc: object | null}[]} */
  const out = [];
  // Override: project===global — the loadable names of that single dir
  // are the whole answer and every entry is "project". In particular, do
  // not fall through to bundled while the override is active.
  if (dirs.override) {
    for (const name of listDirFileNames(dirs.project)) {
      const doc = readWorkflowDoc(dirs.project, name);
      if (doc === null) continue;
      out.push({ name, scope: "project", doc });
    }
    return out;
  }

  const projectFiles = listDirFileNames(dirs.project);
  const globalFiles = listDirFileNames(dirs.global);
  const bundledFiles = dirs.bundled ? listDirFileNames(dirs.bundled) : [];
  const projectNames = new Set(projectFiles);
  const globalNames = new Set(globalFiles);
  // Cache by directory + name so the listing pass reads each file at most
  // once even when two configured scopes happen to alias the same path.
  const docCache = new Map();
  const readDoc = (dir, name) => {
    const key = `${dir}\0${name}`;
    if (!docCache.has(key)) docCache.set(key, readWorkflowDoc(dir, name));
    return docCache.get(key);
  };
  const readBundled = (name) =>
    dirs.bundled ? readDoc(dirs.bundled, name) : null;

  // Project names are by file PRESENCE, so a malformed project file still
  // owns its name in the listing. Resolution falls through malformed files
  // to global and then bundled, exactly like resolveWorkflow.
  for (const name of projectFiles) {
    const doc = readDoc(dirs.project, name);
    if (doc !== null) {
      out.push({ name, scope: "project", doc });
      continue;
    }
    const globalDoc = readDoc(dirs.global, name);
    if (globalDoc !== null) {
      out.push({ name, scope: "global", doc: globalDoc });
      continue;
    }
    const bundledDoc = readBundled(name);
    out.push(
      bundledDoc === null
        ? { name, scope: "project", doc: null }
        : { name, scope: "bundled", doc: bundledDoc },
    );
  }

  // A global-only malformed file retains the historical behavior of not
  // being listed when it has no loadable bundled fallback. If bundled does
  // have one, the effective bundled document is listed instead.
  for (const name of globalFiles) {
    if (projectNames.has(name)) continue; // project file owns the name
    const doc = readDoc(dirs.global, name);
    if (doc !== null) {
      out.push({ name, scope: "global", doc });
      continue;
    }
    const bundledDoc = readBundled(name);
    if (bundledDoc !== null) {
      out.push({ name, scope: "bundled", doc: bundledDoc });
    }
  }

  // Bundled-only names are visible when loadable. Project/global presence
  // owns the name even when their copies are malformed (handled above).
  for (const name of bundledFiles) {
    if (projectNames.has(name) || globalNames.has(name)) continue;
    const doc = readDoc(dirs.bundled, name);
    if (doc !== null) out.push({ name, scope: "bundled", doc });
  }
  return out;
}

/**
 * List all visible workflows: the union of project + global + bundled,
 * project → global → bundled first-hit-wins BY NAME (a `.json` file present
 * in an earlier scope owns the name — even when that copy is malformed).
 * The scope label follows the EFFECTIVE resolution loadWorkflow performs:
 * "project", "global", or "bundled" when that copy loads, and "project"
 * (degenerate — loading it fails with a clear error) when a project entry
 * has no loadable fallback. Under the LITTLE_CODER_WORKFLOWS_DIR override
 * the tree is a single dir and every entry is "project". Never throws.
 *
 * @param {string} [cwd]
 * @returns {{name: string, scope: "project"|"global"|"bundled"}[]}
 */
export function listWorkflows(cwd) {
  // The {name, scope} projection of the shared listing pass (the same
  // pass listWorkflowsWithDocs returns with the docs attached).
  return listWorkflowEntries(cwd).map(({ name, scope }) => ({ name, scope }));
}

/**
 * listWorkflows WITH the parsed documents: the SAME {name, scope}
 * projection as listWorkflows (same order, same labels, including the
 * malformed-project/shadow rules) plus `doc` — the parsed document of the
 * name's governing file, or null when that name's governing file is not
 * loadable (a malformed project entry with no loadable same-named global
 * or bundled file). Single pass: every workflow file is read+parsed at most
 * once.
 * listWorkflows itself stays the cheap completion-path projection — it
 * never parses more than the shared pass already must for the labels.
 * Never throws.
 *
 * @param {string} [cwd]
 * @returns {{name: string, scope: "project"|"global"|"bundled", doc: object | null}[]}
 */
export function listWorkflowsWithDocs(cwd) {
  return listWorkflowEntries(cwd);
}

/**
 * The single resolution pass shared by loadWorkflow, workflowScope, and
 * loadWorkflowWithScope: walk project → global → bundled (a single dir when
 * the LITTLE_CODER_WORKFLOWS_DIR override is set) and return the first file
 * that exists AND parses to a non-array object, tagged with its scope. A
 * file that is absent, unparseable, or parses to a non-object (bare scalar /
 * array) does NOT shadow: resolution continues to the next scope. Each file
 * is read+parsed at most once. Never throws.
 *
 * @param {string | undefined} cwd
 * @param {string} name
 * @returns {{scope: "project"|"global"|"bundled", doc: object} | null}
 */
function resolveWorkflow(cwd, name) {
  if (!isValidWorkflowName(name)) return null;
  const dirs = workflowsDirs(cwd);
  // With the env override, project===global — check that dir once and do
  // not fall through to bundled. Otherwise preserve first-hit-wins order.
  /** @type {["project" | "global" | "bundled", string][]} */
  const scopes = dirs.override
    ? [["project", dirs.project]]
    : [
        ["project", dirs.project],
        ["global", dirs.global],
      ];
  if (!dirs.override && dirs.bundled) {
    scopes.push(["bundled", dirs.bundled]);
  }
  for (const [scope, dir] of scopes) {
    const doc = readWorkflowDoc(dir, name);
    if (doc !== null) return { scope, doc };
    // Unparseable or a non-object JSON value: treat as absent so a
    // broken project file cannot shadow a loadable global.
  }
  return null;
}

/**
 * Load one workflow by name. Walks project → global → bundled (a single dir
 * when the LITTLE_CODER_WORKFLOWS_DIR override is set) and returns the first
 * file that exists AND parses to a non-array object. A file that is absent,
 * unparseable, or parses to a non-object (bare scalar / array) does NOT
 * shadow: resolution continues to the next scope. Returns the
 * parsed document, or null when nothing loadable exists. Delegates to
 * resolveWorkflow (shared with workflowScope / loadWorkflowWithScope).
 * Never throws.
 *
 * @param {string | undefined} cwd
 * @param {string} name
 * @returns {object | null}
 */
export function loadWorkflow(cwd, name) {
  const resolved = resolveWorkflow(cwd, name);
  return resolved ? resolved.doc : null;
}

/**
 * The storage scope loadWorkflow(cwd, name) would resolve `name` from,
 * or null when loadWorkflow would return null: "project", "global", or
 * "bundled" according to project → global → bundled first-hit-wins. Mirrors
 * loadWorkflow's exact resolution — an absent, unparseable, or non-object
 * file falls through to the next scope — so the two never disagree (they
 * share resolveWorkflow). Never throws.
 *
 * @param {string | undefined} cwd
 * @param {string} name
 * @returns {"project" | "global" | "bundled" | null}
 */
export function workflowScope(cwd, name) {
  const resolved = resolveWorkflow(cwd, name);
  return resolved ? resolved.scope : null;
}

/**
 * Load one workflow by name AND report the scope it came from — the
 * single-pass equivalent of calling loadWorkflow(cwd, name) +
 * workflowScope(cwd, name) (which otherwise walk the same dirs and
 * read+parse the same file twice). Resolution is byte-for-byte
 * loadWorkflow's: same name validation, same override handling, same
 * project-first / broken-file-fallthrough. Returns the name as passed
 * (validated) plus scope + doc, or null when loadWorkflow would return
 * null. Never throws.
 *
 * @param {string | undefined} cwd
 * @param {string} name
 * @returns {{name: string, scope: "project"|"global"|"bundled", doc: object} | null}
 */
export function loadWorkflowWithScope(cwd, name) {
  const resolved = resolveWorkflow(cwd, name);
  return resolved ? { name, scope: resolved.scope, doc: resolved.doc } : null;
}

function workflowLstat(path) {
  try {
    return lstatSync(path);
  } catch (err) {
    if (err && (err.code === "ENOENT" || err.code === "ENOTDIR")) return null;
    throw err;
  }
}

function sameWorkflowIdentity(a, b) {
  return (
    a !== null &&
    a !== undefined &&
    b !== null &&
    b !== undefined &&
    a.dev === b.dev &&
    a.ino === b.ino
  );
}

/** @returns {{ok: false, error: string}} */
function storageRootError(error) {
  return { ok: false, error };
}

/**
 * Resolve a writable storage root and prove that its canonical location stays
 * inside the project (cwd) or global (home) boundary. Missing ordinary tails
 * are allowed so save can create them; dangling links and escaping symlinked
 * ancestors are not. The stat identity lets callers detect root replacement.
 */
/** @returns {any} */
function storageRootSnapshot(dir, boundary, rejectRootSymlink = false) {
  try {
    const absDir = resolve(dir);
    const absBoundary = resolve(boundary);
    if (!isPathWithin(absBoundary, absDir)) {
      return storageRootError(`storage root is outside its boundary: ${dir}`);
    }
    const canonicalBoundary = canonicalizePath(absBoundary);
    const canonicalDir = canonicalizePath(absDir);
    if (
      canonicalBoundary.invalid ||
      canonicalBoundary.dangling ||
      canonicalDir.invalid ||
      canonicalDir.dangling
    ) {
      return storageRootError(
        `storage root contains a dangling symlink: ${dir}`,
      );
    }
    if (!isPathWithin(canonicalBoundary.path, canonicalDir.path)) {
      return storageRootError(
        `storage root symlink resolves outside its boundary: ${dir}`,
      );
    }
    if (rejectRootSymlink) {
      const link = workflowLstat(absDir);
      if (link?.isSymbolicLink()) {
        return storageRootError(`storage root must not be a symlink: ${dir}`);
      }
    }
    const st = canonicalDir.exists ? statSync(canonicalDir.path) : null;
    if (st !== null && !st.isDirectory()) {
      return storageRootError(`storage root is not a directory: ${dir}`);
    }
    return {
      ok: true,
      value: {
        path: canonicalDir.path,
        boundary: canonicalBoundary.path,
        stat: st,
      },
    };
  } catch (err) {
    return storageRootError(err instanceof Error ? err.message : String(err));
  }
}

function storageBoundary(dirs, cwd, scope) {
  if (dirs.override) return resolve(dirs.project);
  return scope === "global" ? homedir() : resolve(cwd ?? process.cwd());
}

function storageRootMatches(before, after, allowCreation = false) {
  if (!after.ok || before.path !== after.value.path) return false;
  if (before.stat !== null) {
    return (
      after.value.stat !== null &&
      sameWorkflowIdentity(before.stat, after.value.stat)
    );
  }
  // A missing root may be created by the atomic writer for save, but it must
  // still exist afterward. For delete, an unexpected newly-created root is a
  // replacement race and is refused.
  return allowCreation ? after.value.stat !== null : after.value.stat === null;
}

const AGENT_CONTROL_WORKFLOW_FILES = ["settings.json", "trust.json"];

/**
 * True when `path` is, or aliases, one of pi's global agent-control files or
 * a lock-sidecar directory (including every descendant).
 *
 * Lock sidecars are directories, so a workflow root may be the sidecar itself
 * or a symlink to it. Check both literal and canonical paths: the literal
 * check protects direct roots and missing descendants, while the canonical
 * check catches symlinked roots, ancestors, and workflow-file aliases. Keep
 * the literal and canonical form of the agent dir too, since that dir may
 * itself be reached through a symlink.
 *
 * The existing exact-file comparisons below also protect settings.json and
 * trust.json reached through symlinks or hard links. The parent comparison
 * covers a control file that has not been created yet.
 */
function isAgentControlWorkflowPath(agentDir, path) {
  if (typeof agentDir !== "string" || typeof path !== "string") return false;
  try {
    const absolutePath = resolve(path);
    const candidateCanonical = canonicalizePath(path);
    const lockDirs = AGENT_CONTROL_WORKFLOW_FILES.map(
      (file) => `${join(agentDir, file)}.lock`,
    );
    for (const lockDir of lockDirs) {
      const lockAbsolute = resolve(lockDir);
      const lockCanonical = canonicalizePath(lockAbsolute).path;
      // Compare all four representations. In particular, a missing lock
      // sidecar still has a useful lexical path, and a symlinked file alias
      // can canonicalize to a descendant even when its final file is absent.
      for (const root of [lockAbsolute, lockCanonical]) {
        if (
          isPathWithin(root, absolutePath) ||
          isPathWithin(root, candidateCanonical.path)
        ) {
          return true;
        }
      }
    }

    const expectedFiles = AGENT_CONTROL_WORKFLOW_FILES.map((file) =>
      join(agentDir, file),
    );
    if (expectedFiles.some((expected) => absolutePath === resolve(expected))) {
      return true;
    }

    const candidateStat = workflowLstat(path);
    for (const expected of expectedFiles) {
      const expectedAbsolute = resolve(expected);
      const expectedCanonical = canonicalizePath(expectedAbsolute);
      if (
        candidateCanonical.path === expectedAbsolute ||
        (!candidateCanonical.invalid &&
          !expectedCanonical.invalid &&
          candidateCanonical.path === expectedCanonical.path)
      ) {
        return true;
      }
      // A hard link is another alias for the same read-only inode.
      if (sameWorkflowIdentity(candidateStat, workflowLstat(expected))) {
        return true;
      }
    }

    // A missing destination has no final-file inode or canonical target to
    // compare. A same-named file directly below a canonical alias of the
    // agent directory still resolves to the agent-control destination.
    if (!AGENT_CONTROL_WORKFLOW_FILES.includes(basename(path))) return false;
    const candidateParent = canonicalizePath(dirname(path));
    const agentParent = canonicalizePath(agentDir);
    return (
      !candidateParent.invalid &&
      !candidateParent.dangling &&
      !agentParent.invalid &&
      !agentParent.dangling &&
      candidateParent.path === agentParent.path
    );
  } catch {
    return false;
  }
}

/** True when a candidate file is the read-only bundled file for `name`. */
function isBundledWorkflowPath(bundledDir, path, name) {
  if (typeof bundledDir !== "string") return false;
  try {
    const expected = join(bundledDir, `${name}.json`);
    if (resolve(path) === resolve(expected)) return true;

    // Compare canonical targets even for a missing file or a dangling link.
    // This covers a writable symlink to the package JSON and a symlinked
    // writable directory, including links whose target has not been created.
    const candidateCanonical = canonicalizePath(path);
    const expectedCanonical = canonicalizePath(expected);
    if (
      !candidateCanonical.invalid &&
      !expectedCanonical.invalid &&
      candidateCanonical.path === expectedCanonical.path
    ) {
      return true;
    }

    // A not-yet-created candidate below a symlinked directory still aliases
    // the bundled directory. Compare the canonical parents, not just strings.
    const candidateParent = canonicalizePath(dirname(path));
    const bundledParent = canonicalizePath(bundledDir);
    if (
      !candidateParent.invalid &&
      !candidateParent.dangling &&
      !bundledParent.invalid &&
      !bundledParent.dangling &&
      candidateParent.path === bundledParent.path
    ) {
      return true;
    }

    // A hard link is a second write/delete path to the same read-only inode.
    const candidateStat = workflowLstat(path);
    const expectedStat = workflowLstat(expected);
    return sameWorkflowIdentity(candidateStat, expectedStat);
  } catch {
    return false;
  }
}

/**
 * Save a workflow to a scope — PROJECT by default, or GLOBAL when
 * `scope === "global"` (mkdir -p, atomic tmp+rename 0600). BUNDLED is
 * read-only: an explicit `scope === "bundled"` save creates a PROJECT
 * override instead, so it can never modify the package-shipped file. The
 * name must already be valid (validateWorkflow enforces it). The
 * register/unregister commands pass the scope in which the workflow was
 * FOUND so writable workflows persist in place. Returns
 * `{ ok: true, path }` or `{ ok: false, error }`. Never throws.
 *
 * @param {string | undefined} cwd
 * @param {object} doc
 * @param {"project"|"global"|"bundled"} [scope]
 * @returns {{ok: true, path: string} | {ok: false, error: string}}
 */
export function saveWorkflow(cwd, doc, scope = "project") {
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    return { ok: false, error: "workflow must be a JSON object" };
  }
  if (typeof doc.name !== "string" || !isValidWorkflowName(doc.name)) {
    return { ok: false, error: "workflow name is invalid" };
  }
  const dirs = workflowsDirs(cwd);
  // Deliberately map bundled to project: bundled files are package data and
  // must never be rewritten by an editor or a registration command.
  const writableScope = scope === "global" ? "global" : "project";
  const dir = dirs[writableScope];
  const p = join(dir, `${doc.name}.json`);
  const bundledDir = dirs.bundled ?? configuredBundledWorkflowsDir();
  const agentDir = getAgentDir();
  /** @returns {{ok: false, error: string}} */
  const readOnly = () => ({
    ok: false,
    error: "bundled workflows are read-only; save a project override",
  });
  /** @returns {{ok: false, error: string}} */
  const agentControlReadOnly = () => ({
    ok: false,
    error: "global agent-control files are read-only",
  });
  // Check the read-only alias before root containment so an override pointing
  // directly at the bundled tree retains the established read-only refusal.
  if (isBundledWorkflowPath(bundledDir, p, doc.name)) return readOnly();
  if (isAgentControlWorkflowPath(agentDir, p)) {
    return agentControlReadOnly();
  }

  const boundary = storageBoundary(dirs, cwd, writableScope);
  const initial = storageRootSnapshot(dir, boundary, Boolean(dirs.override));
  if (!initial.ok) return initial;
  const root = initial.value;
  const canonicalPath = join(root.path, `${doc.name}.json`);
  if (isBundledWorkflowPath(bundledDir, canonicalPath, doc.name)) {
    return readOnly();
  }
  if (isAgentControlWorkflowPath(agentDir, canonicalPath)) {
    return agentControlReadOnly();
  }

  const expectedIdentity = root.stat;
  const guard = (paths) => {
    const current = storageRootSnapshot(dir, boundary, Boolean(dirs.override));
    if (!current.ok) throw new Error(current.error);
    if (!storageRootMatches(root, current, true)) {
      throw new Error("storage root was replaced during workflow save");
    }
    if (
      isBundledWorkflowPath(bundledDir, p, doc.name) ||
      isBundledWorkflowPath(bundledDir, canonicalPath, doc.name) ||
      (paths?.destination &&
        isBundledWorkflowPath(bundledDir, paths.destination, doc.name))
    ) {
      throw new Error(
        "bundled workflows are read-only; save a project override",
      );
    }
    if (
      isAgentControlWorkflowPath(agentDir, p) ||
      isAgentControlWorkflowPath(agentDir, canonicalPath) ||
      (paths?.destination &&
        isAgentControlWorkflowPath(agentDir, paths.destination))
    ) {
      throw new Error("global agent-control files are read-only");
    }
    return true;
  };

  try {
    // Write through the canonical root. The guard runs immediately before and
    // after rename, closing the root-symlink replacement window; atomic-write
    // independently checks the destination inode and temp inode.
    atomicWriteJson(canonicalPath, doc, {
      directoryMode: 0o700,
      expectedParent: root.path,
      expectedParentPath: root.path,
      expectedParentExisted: expectedIdentity !== null,
      expectedParentIdentity: expectedIdentity ?? undefined,
      guard,
    });
    const finalRoot = storageRootSnapshot(
      dir,
      boundary,
      Boolean(dirs.override),
    );
    if (!finalRoot.ok) return finalRoot;
    if (!storageRootMatches(root, finalRoot, true)) {
      return storageRootError("storage root changed during workflow save");
    }
    if (
      isBundledWorkflowPath(bundledDir, p, doc.name) ||
      isBundledWorkflowPath(bundledDir, canonicalPath, doc.name)
    ) {
      return readOnly();
    }
    if (
      isAgentControlWorkflowPath(agentDir, p) ||
      isAgentControlWorkflowPath(agentDir, canonicalPath)
    ) {
      return agentControlReadOnly();
    }
    return { ok: true, path: p };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Delete a workflow from the writable scopes (project first, then global).
 * Bundled files are never candidates. With an explicit `scope` of "project"
 * or "global" only that scope's file is a candidate (the TUI editor passes
 * it so an UNTRUSTED project deleting a visible GLOBAL workflow never
 * touches a hidden project-scope file of the same name); explicit "bundled"
 * is a no-op/not-found. Without a scope the historical project → global
 * resolution applies, so existing two-argument callers (webui server, tests)
 * are unchanged. Returns `{ ok: true }` when a file was removed,
 * `{ ok: false, error: "not found" }` when no writable candidate has it.
 * Never throws.
 *
 * @param {string | undefined} cwd
 * @param {string} name
 * @param {"project"|"global"|"bundled"} [scope] restrict deletion to one scope
 * @returns {{ok: true} | {ok: false, error: string}}
 */
export function deleteWorkflow(cwd, name, scope) {
  if (!isValidWorkflowName(name)) {
    return { ok: false, error: "workflow name is invalid" };
  }
  const dirs = workflowsDirs(cwd);
  const bundledDir = dirs.bundled ?? configuredBundledWorkflowsDir();
  const agentDir = getAgentDir();
  const candidateScopes =
    scope === "bundled"
      ? []
      : scope === "project" || scope === "global"
        ? [scope]
        : dirs.override
          ? ["project"]
          : ["project", "global"];
  for (const candidateScope of candidateScopes) {
    const dir = dirs[candidateScope];
    const p = join(dir, `${name}.json`);
    // Also protect against a caller configuring the bundled path as the
    // project/global override path. Keep this check first for the established
    // read-only/not-found behavior when an alias points at the bundled tree.
    if (isBundledWorkflowPath(bundledDir, p, name)) continue;
    if (isAgentControlWorkflowPath(agentDir, p)) continue;

    const boundary = storageBoundary(dirs, cwd, candidateScope);
    const initial = storageRootSnapshot(dir, boundary, Boolean(dirs.override));
    if (!initial.ok) return initial;
    const root = initial.value;
    const canonicalPath = join(root.path, `${name}.json`);
    if (isBundledWorkflowPath(bundledDir, canonicalPath, name)) continue;
    if (isAgentControlWorkflowPath(agentDir, canonicalPath)) continue;

    try {
      const aliasStat = workflowLstat(p);
      if (aliasStat?.isSymbolicLink()) {
        return {
          ok: false,
          error: "delete failed: refusing to delete a symlinked workflow",
        };
      }
      let st = workflowLstat(canonicalPath);
      if (st === null) {
        if (aliasStat !== null) {
          return { ok: false, error: "delete failed: storage root changed" };
        }
        const current = storageRootSnapshot(
          dir,
          boundary,
          Boolean(dirs.override),
        );
        if (!current.ok) return current;
        if (!storageRootMatches(root, current)) {
          return { ok: false, error: "delete failed: storage root changed" };
        }
        continue;
      }
      if (st.isSymbolicLink()) {
        return {
          ok: false,
          error: "delete failed: refusing to delete a symlinked workflow",
        };
      }
      if (st.nlink > 1) {
        const bundledStat = bundledDir
          ? workflowLstat(join(bundledDir, `${name}.json`))
          : null;
        if (sameWorkflowIdentity(st, bundledStat)) continue;
        return {
          ok: false,
          error: "delete failed: refusing to delete a hard-linked inode",
        };
      }

      // Pin the root directory before the final inode check and unlink. The
      // fd-backed path remains in the original root if the alias is replaced
      // between the check and unlink; the post-check still reports the race.
      if (root.stat === null) {
        const current = storageRootSnapshot(
          dir,
          boundary,
          Boolean(dirs.override),
        );
        if (!current.ok) return current;
        if (!storageRootMatches(root, current)) {
          return { ok: false, error: "delete failed: storage root changed" };
        }
        continue;
      }
      let removed = false;
      withDirectoryAnchor(root.path, root.stat, (anchorPath) => {
        const anchoredPath = join(anchorPath, `${name}.json`);
        const current = storageRootSnapshot(
          dir,
          boundary,
          Boolean(dirs.override),
        );
        if (!current.ok) throw new Error(current.error);
        if (!storageRootMatches(root, current)) {
          throw new Error("delete failed: storage root changed");
        }
        if (
          isBundledWorkflowPath(bundledDir, p, name) ||
          isBundledWorkflowPath(bundledDir, canonicalPath, name) ||
          isBundledWorkflowPath(bundledDir, anchoredPath, name)
        ) {
          return;
        }
        if (
          isAgentControlWorkflowPath(agentDir, p) ||
          isAgentControlWorkflowPath(agentDir, canonicalPath) ||
          isAgentControlWorkflowPath(agentDir, anchoredPath)
        ) {
          return;
        }
        st = workflowLstat(anchoredPath);
        if (st === null) return;
        if (st.isSymbolicLink() || st.nlink > 1 || !st.isFile()) {
          throw new Error("delete failed: unsafe workflow inode");
        }
        const bundledStat = bundledDir
          ? workflowLstat(join(bundledDir, `${name}.json`))
          : null;
        if (sameWorkflowIdentity(st, bundledStat)) return;
        unlinkSync(anchoredPath);
        removed = true;
      });
      if (!removed) continue;
      const after = storageRootSnapshot(dir, boundary, Boolean(dirs.override));
      if (!after.ok) return after;
      if (!storageRootMatches(root, after)) {
        return { ok: false, error: "delete failed: storage root changed" };
      }
      return { ok: true };
    } catch {
      return { ok: false, error: "delete failed" };
    }
  }
  return { ok: false, error: "not found" };
}
