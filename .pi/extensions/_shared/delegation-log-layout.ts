// Sidecar path derivation and directory creation.
// All producers and consumers use these helpers so run ids, phase labels,
// and session ids map to the same on-disk locations.

import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, statSync, type Stats } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import {
  canonicalizePath,
  isPathWithin,
  withDirectoryAnchor,
  // @ts-expect-error atomic-write.mjs is the shared plain-JS implementation.
} from "./atomic-write.mjs";
import { atomicWriteJson, atomicWriteText } from "./settings-write.mjs";

// ---------------------------------------------------------------------------
// Sidecar layout
// ---------------------------------------------------------------------------

/** Collision-safe run id: `Date.now()` + 3 random hex bytes. Single source of
 * truth for the runId format shared by the subagent tool, the pipelines,
 * sidecar filenames, the state.json run dirs, the orphan-scan runId walk,
 * and the notified.json dedupe — if the format drifts, the scans stop
 * matching. */
export function makeRunId(): string {
  return `${Date.now()}-${randomBytes(3).toString("hex")}`;
}

/**
 * Sanitize an arbitrary name (session id, agent name, phase label) for use
 * as a single path segment — the `checkpoint.safeName` pattern
 * (checkpoint/index.ts): anything outside [A-Za-z0-9._-] becomes `_`.
 */
export function safeFilePart(name: string): string {
  return String(name).replace(/[^A-Za-z0-9._-]/g, "_");
}

/**
 * Cap on the raw phase-label length fed into a sidecar filename. Phase
 * labels are short agent/phase names ("RESEARCH", "COMPOSE (DRAFT)",
 * "REVIEW-SYNTHESIS"), so the cap exists only to keep a pathological
 * label from bloating the filename past filesystem limits.
 */
export const PHASE_FILE_PART_MAX_LEN = 64;

/**
 * The ONLY derivation from a phase label to its sidecar path segment:
 * String-coerce, cap at PHASE_FILE_PART_MAX_LEN, then safeFilePart.
 * The ledger entry's transcriptPath, the on-disk sidecar file, and any
 * reader must all go through this function — the same label must yield
 * the SAME segment at every derivation site, because a drift (a different
 * sanitization or cap at one site) silently disables crash recovery: the
 * run-state marker/ledger would point at a transcript file the reader
 * never finds (or write one it never reads).
 */
export function phaseFilePart(phase: string): string {
  return safeFilePart(String(phase).slice(0, PHASE_FILE_PART_MAX_LEN));
}

/**
 * Root of the sidecar tree: `~/.little-coder/delegations`, or
 * `LITTLE_CODER_DELEGATIONS_DIR` when set (a `~` prefix is expanded to the
 * home dir, mirroring the `PI_CODING_AGENT_DIR` convention). Tests use the
 * env override to point the tree at a temp dir — on win32 `os.homedir()`
 * ignores `$HOME`, so without the override those tests would have to skip.
 */
export function delegationsRoot(): string {
  const env = process.env.LITTLE_CODER_DELEGATIONS_DIR;
  if (env && env.trim()) {
    const v = env.trim();
    if (v === "~") return homedir();
    if (v.startsWith("~/") || v.startsWith("~\\")) {
      return join(homedir(), v.slice(2));
    }
    return v;
  }
  return join(homedir(), ".little-coder", "delegations");
}

/**
 * Per-session sidecar dir: `~/.little-coder/delegations/<sanitizedSessionId>`.
 * Returns `undefined` (never throws) for a null/empty session id — an
 * in-memory session simply has no on-disk sidecars.
 */
export function delegationDir(
  sessionId: string | null | undefined,
): string | undefined {
  if (!sessionId) return undefined;
  return runDir(delegationsRoot(), String(sessionId));
}

/**
 * The one safe derivation for a run directory. Normal callers pass the raw
 * run id and get the same sanitized path segment as every other writer. The
 * `exact` form is for names obtained from readdir (already on disk): it never
 * sanitizes them, which lets shutdown rewrite the exact directory it scanned
 * even when a crafted marker's recorded run id differs from its dir name.
 *
 * Both forms reject dots-only segments and verify that the resolved result is
 * a direct child of `root`; a crafted id therefore cannot escape the sidecar
 * tree through `..`, an absolute path, or a separator.
 */
export interface RunDirOptions {
  exact?: boolean;
}

export function runDir(
  root: string | null | undefined,
  id: string,
  options: RunDirOptions = {},
): string | undefined {
  if (!root || typeof id !== "string" || !id) return undefined;
  if (
    options.exact &&
    (id.includes("/") || id.includes("\\") || /^\.*$/.test(id))
  ) {
    return undefined;
  }
  const segment = options.exact ? id : safeFilePart(id);
  if (!segment || segment.includes("\0") || /^\.*$/.test(segment))
    return undefined;
  const rootAbsolute = resolve(root);
  const candidateAbsolute = resolve(rootAbsolute, segment);
  // A direct-child check is stronger than a prefix check: it rejects `..`,
  // absolute crafted ids, and any accidental nested path without rejecting
  // legitimate dots inside an otherwise safe segment.
  if (dirname(candidateAbsolute) !== rootAbsolute) return undefined;
  return join(root, segment);
}

/**
 * Per-session sidecar dir derived from a session manager (the one derivation
 * every producer/consumer must use — a drift silently disables crash recovery):
 * header id -> delegationDir. `undefined` for in-memory sessions (no id).
 */
export function sessionDelegationDir(
  sessionManager?: { getHeader?: () => unknown } | null,
): string | undefined {
  if (!sessionManager || typeof sessionManager !== "object") return undefined;
  try {
    const header = sessionManager.getHeader?.();
    if (!header || typeof header !== "object") return undefined;
    const id = (header as { id?: unknown }).id;
    if (typeof id !== "string" || !id) return undefined;
    return delegationDir(id);
  } catch {
    // A stale session manager must not turn shutdown/recovery into an
    // unhandled rejection. Treat it exactly like an in-memory session.
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// Alias-safe atomic writes and directory pinning
// ---------------------------------------------------------------------------

export interface AtomicWriteGuardPaths {
  destination: string;
  tmp: string;
  parent: string;
}

/** Options understood by atomic-write.mjs (re-exported by settings-write). */
export interface AtomicWriteOptions {
  directoryMode?: number;
  expectedParent?: string;
  expectedParentPath?: string;
  expectedParentExisted?: boolean;
  expectedParentIdentity?: Stats;
  guard?: (paths: AtomicWriteGuardPaths) => boolean | void;
}

export interface WriteParentPin {
  /** The path as supplied by the caller, retained for replacement checks. */
  alias: string;
  /** Canonical directory path used for the actual rename. */
  path: string;
  stat: Stats | null;
  existed: boolean;
}

type AtomicWriteJsonWithOptions = (
  path: string,
  value: unknown,
  options?: AtomicWriteOptions,
) => void;
type AtomicWriteTextWithOptions = (
  path: string,
  text: string | Buffer,
  options?: AtomicWriteOptions,
) => void;

const writeJsonAtomic =
  atomicWriteJson as unknown as AtomicWriteJsonWithOptions;
const writeTextAtomic =
  atomicWriteText as unknown as AtomicWriteTextWithOptions;

/** Typed wrappers for the lock-free writer's parent-pinning options. */
export function writeAtomicJson(
  path: string,
  value: unknown,
  options?: AtomicWriteOptions,
): void {
  writeJsonAtomic(path, value, options);
}

/** Buffer input is intentional: binding rollback must restore raw bytes. */
export function writeAtomicText(
  path: string,
  text: string | Buffer,
  options?: AtomicWriteOptions,
): void {
  writeTextAtomic(path, text, options);
}

function errorCode(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | null)?.code;
}

function missingError(err: unknown): boolean {
  const code = errorCode(err);
  return code === "ENOENT" || code === "ENOTDIR";
}

function lstatOrNull(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch (err) {
    if (missingError(err)) return null;
    throw err;
  }
}

function sameIdentity(a: Stats | null, b: Stats | null): boolean {
  return a !== null && b !== null && a.dev === b.dev && a.ino === b.ino;
}

/**
 * Canonicalize a directory without losing a dangling final symlink. When a
 * boundary is supplied, both the directory and boundary are canonicalized
 * before the containment check. `rejectSymlink` is used for delegation
 * session/run/phases aliases; ordinary cwd parents may legitimately contain
 * an in-boundary symlink.
 */
export function canonicalWriteParent(
  alias: string,
  boundary?: string,
  rejectSymlink = false,
): WriteParentPin | undefined {
  try {
    const absolute = resolve(alias);
    if (rejectSymlink && lstatOrNull(absolute)?.isSymbolicLink()) {
      return undefined;
    }
    const canonical = canonicalizePath(absolute);
    if (canonical.invalid || canonical.dangling) return undefined;
    if (boundary) {
      const root = canonicalizePath(boundary);
      if (
        root.invalid ||
        root.dangling ||
        !isPathWithin(root.path, canonical.path)
      ) {
        return undefined;
      }
    }
    const st = canonical.exists ? statSync(canonical.path) : null;
    if (st !== null && !st.isDirectory()) return undefined;
    return {
      alias: absolute,
      path: canonical.path,
      stat: st,
      existed: canonical.exists,
    };
  } catch {
    return undefined;
  }
}

/**
 * Create a missing canonical directory tail without following a planted
 * symlink. Each component is created through an fd-backed parent anchor on
 * Linux; the pathname checks also cover platforms without /proc anchors.
 */
function ensureDirectoryTree(pin: WriteParentPin): WriteParentPin | undefined {
  try {
    if (pin.existed) return pin;
    let ancestor = pin.path;
    const missing: string[] = [];
    for (;;) {
      const st = lstatOrNull(ancestor);
      if (st !== null) {
        if (!st.isDirectory() || st.isSymbolicLink()) return undefined;
        let currentPath = ancestor;
        let currentStat = st;
        for (const part of missing) {
          const nextPath = join(currentPath, part);
          withDirectoryAnchor(
            currentPath,
            currentStat,
            (anchorPath: string) => {
              const anchoredChild = join(anchorPath, part);
              const existing = lstatOrNull(anchoredChild);
              if (existing !== null) {
                if (!existing.isDirectory() || existing.isSymbolicLink()) {
                  throw new Error(`unsafe delegation directory: ${nextPath}`);
                }
              } else {
                // recursive:false is important: an existing dangling symlink
                // must be rejected, never followed while creating its target.
                mkdirSync(anchoredChild, { recursive: false, mode: 0o700 });
              }
            },
          );
          const nextStat = lstatOrNull(nextPath);
          if (
            nextStat === null ||
            !nextStat.isDirectory() ||
            nextStat.isSymbolicLink()
          ) {
            return undefined;
          }
          currentPath = nextPath;
          currentStat = nextStat;
        }
        return { ...pin, stat: currentStat, existed: true };
      }
      const parent = dirname(ancestor);
      if (parent === ancestor) return undefined;
      missing.unshift(basename(ancestor));
      ancestor = parent;
    }
  } catch {
    return undefined;
  }
}

/** Create and stat a write parent, then reject any replacement during setup. */
export function prepareWriteParent(
  alias: string,
  boundary?: string,
  rejectSymlink = false,
): WriteParentPin | undefined {
  const before = canonicalWriteParent(alias, boundary, rejectSymlink);
  if (!before) return undefined;
  const ensured = ensureDirectoryTree(before);
  if (!ensured || ensured.path !== before.path) return undefined;
  const after = canonicalWriteParent(alias, boundary, rejectSymlink);
  if (
    !after ||
    !after.existed ||
    after.path !== before.path ||
    !sameIdentity(ensured.stat, after.stat) ||
    (before.existed && !sameIdentity(before.stat, after.stat))
  ) {
    return undefined;
  }
  return after;
}

/**
 * Build atomic-writer options pinned to a prepared parent. The guard checks
 * both the caller's alias and the canonical inode before and after rename.
 */
export function pinnedWriteOptions(
  pin: WriteParentPin,
  boundary?: string,
  rejectSymlink = false,
  extraGuard?: (paths: AtomicWriteGuardPaths) => boolean | void,
): AtomicWriteOptions {
  return {
    expectedParent: pin.path,
    expectedParentPath: pin.path,
    expectedParentExisted: pin.existed,
    ...(pin.stat ? { expectedParentIdentity: pin.stat } : {}),
    guard: (paths) => {
      const current = canonicalWriteParent(pin.alias, boundary, rejectSymlink);
      if (
        !current ||
        !current.existed ||
        current.path !== pin.path ||
        !sameIdentity(pin.stat, current.stat)
      ) {
        return false;
      }
      return extraGuard?.(paths) ?? true;
    },
  };
}

// ---------------------------------------------------------------------------
// Delegation run sidecars
// ---------------------------------------------------------------------------

interface DelegationWritePins {
  rootAlias: string;
  root: WriteParentPin;
  session: WriteParentPin;
  run: WriteParentPin;
  phasesAlias: string;
  parent: WriteParentPin;
  phases: boolean;
}

function delegationRootAlias(sessionDir: string): string {
  const configured = delegationsRoot();
  return isPathWithin(resolve(configured), resolve(sessionDir))
    ? configured
    : sessionDir;
}

function samePin(before: WriteParentPin, after: WriteParentPin): boolean {
  return (
    before.path === after.path &&
    (!before.existed ||
      (after.existed && sameIdentity(before.stat, after.stat)))
  );
}

function readDelegationWritePins(
  sessionDir: string,
  runDirectory: string,
  phases: boolean,
): DelegationWritePins | undefined {
  try {
    if (
      dirname(resolve(runDirectory)) !== resolve(sessionDir) ||
      basename(runDirectory) === "." ||
      basename(runDirectory) === ".."
    ) {
      return undefined;
    }
    const rootAlias = delegationRootAlias(sessionDir);
    const root = canonicalWriteParent(rootAlias);
    const session = canonicalWriteParent(sessionDir, rootAlias, true);
    const run = canonicalWriteParent(runDirectory, sessionDir, true);
    const phasesAlias = join(runDirectory, "phases");
    const parent = phases
      ? canonicalWriteParent(phasesAlias, runDirectory, true)
      : run;
    if (!root || !session || !run || !parent) return undefined;
    // A symlinked run/phases alias must not silently redirect the sidecar to
    // a different directory, even when that target happens to be in-tree.
    if (run.path !== join(session.path, basename(runDirectory))) {
      return undefined;
    }
    if (phases && parent.path !== join(run.path, "phases")) {
      return undefined;
    }
    return { rootAlias, root, session, run, phasesAlias, parent, phases };
  } catch {
    return undefined;
  }
}

function delegationPinsMatch(
  before: DelegationWritePins,
  after: DelegationWritePins,
): boolean {
  return (
    before.rootAlias === after.rootAlias &&
    before.phases === after.phases &&
    before.phasesAlias === after.phasesAlias &&
    samePin(before.root, after.root) &&
    samePin(before.session, after.session) &&
    samePin(before.run, after.run) &&
    samePin(before.parent, after.parent)
  );
}

interface DelegationWriteTarget {
  destination: string;
  options: AtomicWriteOptions;
}

function delegationWriteTarget(
  sessionDir: string,
  runDirectory: string,
  filename: string,
  phases: boolean,
): DelegationWriteTarget | undefined {
  if (
    !sessionDir ||
    !runDirectory ||
    !filename ||
    basename(filename) !== filename ||
    filename === "." ||
    filename === ".."
  ) {
    return undefined;
  }
  const before = readDelegationWritePins(sessionDir, runDirectory, phases);
  if (!before) return undefined;
  const ensured = ensureDirectoryTree(before.parent);
  if (!ensured || ensured.path !== before.parent.path) return undefined;
  const after = readDelegationWritePins(sessionDir, runDirectory, phases);
  if (
    !after ||
    !delegationPinsMatch(before, after) ||
    !after.parent.existed ||
    !sameIdentity(ensured.stat, after.parent.stat)
  ) {
    return undefined;
  }
  const options = pinnedWriteOptions(
    after.parent,
    before.rootAlias,
    true,
    () => {
      const current = readDelegationWritePins(sessionDir, runDirectory, phases);
      return current !== undefined && delegationPinsMatch(after, current);
    },
  );
  return { destination: join(after.parent.path, filename), options };
}

/** Atomically write a state/result sidecar in a pinned delegation run dir. */
export function writeDelegationRunJson(
  sessionDir: string,
  runDirectory: string,
  filename: string,
  value: unknown,
  phases = false,
): void {
  const target = delegationWriteTarget(
    sessionDir,
    runDirectory,
    filename,
    phases,
  );
  if (!target) throw new Error("unsafe delegation write parent");
  writeAtomicJson(target.destination, value, target.options);
}

/** Atomically write a text sidecar, optionally below the run's phases dir. */
export function writeDelegationRunText(
  sessionDir: string,
  runDirectory: string,
  filename: string,
  text: string | Buffer,
  phases = false,
): void {
  const target = delegationWriteTarget(
    sessionDir,
    runDirectory,
    filename,
    phases,
  );
  if (!target) throw new Error("unsafe delegation write parent");
  writeAtomicText(target.destination, text, target.options);
}

/** Ensure the sidecar tree exists (mkdir -p, best-effort, mode 0o700). */
export function ensureDelegationDir(
  dir: string | null | undefined,
): string | undefined {
  if (!dir) return undefined;
  try {
    const rootAlias = delegationRootAlias(dir);
    const prepared = prepareWriteParent(dir, rootAlias, true);
    return prepared ? dir : undefined;
  } catch {
    return undefined;
  }
}
