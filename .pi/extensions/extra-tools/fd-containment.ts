import { constants, type Stats } from "node:fs";
import { lstat, open, realpath, stat, type FileHandle } from "node:fs/promises";
import { isAbsolute, relative, sep } from "node:path";

/** A file handle whose opened inode has been checked against an allowed root. */
export interface OpenedContainedFile {
  handle: FileHandle;
  /** The canonical match path used to open the handle. */
  canonicalPath: string;
}

/**
 * The base directory captured during glob discovery. `source` is the
 * normalized base spelling used to re-resolve the directory at read time;
 * `path` is its canonical path. dev/ino pin the directory itself, so replacing
 * a base symlink (or replacing a directory at the same path) is not a new
 * authorization.
 */
export interface BaseIdentity {
  source: string;
  path: string;
  dev: number;
  ino: number;
}

/** A non-regular match can be skipped by file-discovery callers. */
export class NonRegularFileError extends Error {
  readonly code = "ERR_NON_REGULAR_FILE";

  constructor(path: string) {
    super(`refusing non-regular file: ${path}`);
    this.name = "NonRegularFileError";
  }
}

/** Canonical-path containment, including the root itself. */
export function withinCanonicalRoot(root: string, target: string): boolean {
  const rel = relative(root, target);
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
  );
}

function sameIdentity(a: Stats, b: Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

function sameBaseIdentity(a: BaseIdentity, b: BaseIdentity): boolean {
  return a.path === b.path && a.dev === b.dev && a.ino === b.ino;
}

/** Capture the canonical base path and the identity of that directory. */
export async function captureBaseIdentity(base: string): Promise<BaseIdentity> {
  const path = await realpath(base);
  const stats = await stat(path);
  if (!stats.isDirectory()) {
    throw new Error(`glob base is not a directory: ${base}`);
  }
  return { source: base, path, dev: stats.dev, ino: stats.ino };
}

/**
 * Re-resolve the original base spelling and require both its canonical path
 * and directory inode to be the ones captured during discovery.
 */
export async function assertBaseIdentity(
  expected: BaseIdentity,
): Promise<void> {
  let current: BaseIdentity;
  try {
    current = await captureBaseIdentity(expected.source);
  } catch {
    throw new Error(`base directory changed during read: ${expected.source}`);
  }
  if (!sameBaseIdentity(current, expected)) {
    throw new Error(
      `base directory changed during read: ${expected.source} ` +
        `(expected ${expected.path} dev=${expected.dev} ino=${expected.ino}, ` +
        `got ${current.path} dev=${current.dev} ino=${current.ino})`,
    );
  }
}

function outsideBase(candidate: string, actual: string): Error {
  return new Error(
    `opened file resolves outside base: ${candidate} -> ${actual}`,
  );
}

/**
 * Fallback for platforms without a usable /proc/self/fd. The pathname is
 * resolved again and must still name the exact inode that was opened. The
 * final-component lstat also prevents a symlink swap from being followed by
 * this fallback check.
 */
async function portableOpenedLocation(
  requestedPath: string,
  openedStat: Stats,
): Promise<string> {
  const canonical = await realpath(requestedPath);
  const [currentStat, finalStat] = await Promise.all([
    stat(canonical),
    lstat(requestedPath),
  ]);
  if (
    finalStat.isSymbolicLink() ||
    !sameIdentity(currentStat, openedStat) ||
    !sameIdentity(finalStat, openedStat) ||
    currentStat.nlink !== 1 ||
    finalStat.nlink !== 1
  ) {
    throw new Error(`opened file identity changed: ${requestedPath}`);
  }
  return canonical;
}

/**
 * Return the canonical location of an already-open descriptor. Linux procfs
 * anchors the magic link to the opened file, even when a parent directory is
 * subsequently renamed or replaced. If procfs is unavailable, use the
 * inode-identity fallback instead of trusting a second pathname-only check.
 */
async function openedLocation(
  handle: FileHandle,
  requestedPath: string,
  openedStat: Stats,
): Promise<string> {
  if (process.platform === "linux") {
    const fdPath = `/proc/self/fd/${handle.fd}`;
    let fdStat: Stats | undefined;
    try {
      fdStat = await stat(fdPath);
    } catch {
      // The portable identity check below also works without procfs.
    }
    if (fdStat !== undefined) {
      if (!sameIdentity(fdStat, openedStat)) {
        throw new Error(
          `opened file descriptor identity mismatch: ${requestedPath}`,
        );
      }
      try {
        return await realpath(fdPath);
      } catch {
        // A deleted/renamed procfs target can make realpath fail. The
        // fallback will fail closed if the requested path no longer identifies
        // the same inode.
      }
    }
  }
  return portableOpenedLocation(requestedPath, openedStat);
}

/**
 * Open an already-realpathed candidate without following its final symlink.
 * The returned handle remains open; the caller owns closing it. Validation
 * failures close it before throwing.
 */
async function openCanonicalContainedFile(
  canonicalCandidate: string,
  canonicalBase: string,
  baseIdentity?: BaseIdentity,
): Promise<OpenedContainedFile> {
  const flags =
    constants.O_RDONLY |
    (constants.O_NOFOLLOW ?? 0) |
    (constants.O_NONBLOCK ?? 0);
  const handle = await open(canonicalCandidate, flags);
  try {
    const openedStat = await handle.stat();
    if (!openedStat.isFile()) {
      throw new NonRegularFileError(canonicalCandidate);
    }
    if (openedStat.nlink !== 1) {
      throw new Error(
        `refusing hard-linked file (nlink !== 1): ${canonicalCandidate}`,
      );
    }

    // Do not use the pathname-only realpath result as proof of containment:
    // a parent can be swapped between realpath and open. On Linux, validate
    // the location of the descriptor that will actually be read.
    const actualLocation = await openedLocation(
      handle,
      canonicalCandidate,
      openedStat,
    );
    if (!withinCanonicalRoot(canonicalBase, actualLocation)) {
      throw outsideBase(canonicalCandidate, actualLocation);
    }
    // The base may have been replaced while the candidate was being opened.
    // Recheck both its canonical path and directory identity before returning
    // the handle; the descriptor remains bound to the file actually read.
    if (baseIdentity) await assertBaseIdentity(baseIdentity);
    return { handle, canonicalPath: canonicalCandidate };
  } catch (error) {
    await handle.close().catch(() => {});
    throw error;
  }
}

/**
 * Resolve a match, check its canonical location, then open and validate the
 * actual file descriptor. Internal symlinks remain supported because the
 * realpath target is opened; outside targets are rejected before opening.
 */
export async function openContainedFile(
  candidate: string,
  canonicalBase: string | BaseIdentity,
): Promise<OpenedContainedFile> {
  const basePath =
    typeof canonicalBase === "string" ? canonicalBase : canonicalBase.path;
  const baseIdentity =
    typeof canonicalBase === "string" ? undefined : canonicalBase;
  // Validate the original base before resolving the match, then validate it
  // once more after the no-follow open. A read must never authorize a base
  // that was swapped in after discovery.
  if (baseIdentity) await assertBaseIdentity(baseIdentity);
  const canonicalCandidate = await realpath(candidate);
  if (!withinCanonicalRoot(basePath, canonicalCandidate)) {
    throw new Error(
      `glob match resolves outside base: ${candidate} -> ${canonicalCandidate}`,
    );
  }
  return openCanonicalContainedFile(canonicalCandidate, basePath, baseIdentity);
}

/** Validate and close a discovery handle, returning its canonical path. */
export async function validateContainedFile(
  candidate: string,
  canonicalBase: string | BaseIdentity,
): Promise<string> {
  const opened = await openContainedFile(candidate, canonicalBase);
  try {
    return opened.canonicalPath;
  } finally {
    await opened.handle.close();
  }
}
