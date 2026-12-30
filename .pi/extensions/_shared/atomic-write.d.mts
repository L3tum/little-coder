// Type declarations for atomic-write.mjs, the lock-free atomic JSON/text
// writer and its path/canonicalization helpers. This sibling declaration is
// used by TypeScript importers under the repository's bundler resolution.

import type { Stats } from "node:fs";

/** Metadata returned by the canonicalization helpers. */
export interface CanonicalPath {
  /** Canonical absolute path, including a missing ordinary tail. */
  path: string;
  /** Whether the path exists after symlink resolution. */
  exists: boolean;
  /** Whether the path contains a dangling symlink or symlink loop. */
  dangling: boolean;
  /** Whether the path is unreadable or contains a non-directory component. */
  invalid: boolean;
  /** Internal missing-tail detail retained by absolute canonicalization. */
  missing?: boolean;
  /** Whether a non-directory component was encountered. */
  nonDirectory?: boolean;
}

/** Paths supplied to an atomic writer's race guard. */
export interface AtomicWriteGuardPaths {
  destination: string;
  tmp: string;
  parent: string;
}

/** Options understood by the lock-free atomic writers. */
export interface AtomicWriteOptions {
  /** Mode for directories created while writing. */
  directoryMode?: number;
  /** Mode for the new destination inode; defaults to 0600. */
  mode?: number;
  /**
   * Reject every symlinked ancestor of the destination. The destination
   * symlink itself is always refused, whether or not this option is set.
   */
  rejectSymlinkedParents?: boolean;
  /** Canonical parent captured before writing. */
  expectedParent?: string;
  /** Literal parent path captured before writing. */
  expectedParentPath?: string;
  /** Whether the literal expected parent existed when captured. */
  expectedParentExisted?: boolean;
  /** Identity of the expected parent, when it already existed. */
  expectedParentIdentity?: Stats | null;
  /** Race check run before and after rename; false rejects the replacement. */
  guard?: (paths: AtomicWriteGuardPaths) => boolean | void;
}

/**
 * Canonicalize an existing or not-yet-created absolute path in kernel order.
 * Missing paths and dangling symlinks are represented in the result rather
 * than thrown.
 */
export function canonicalizeAbsolutePath(value: unknown): CanonicalPath;

/**
 * Canonicalize a path, including symlinked ancestors. Raw `..` components are
 * processed only after preceding symlinks have been resolved.
 */
export function canonicalizePath(value: unknown): CanonicalPath;

/** True when candidate is root or one of its descendants (canonical paths). */
export function isPathWithin(root: unknown, candidate: unknown): boolean;

/**
 * Run a synchronous filesystem operation with the parent directory pinned by
 * an fd where the platform supports it. The callback receives the anchored
 * path and the directory's identity.
 */
export function withDirectoryAnchor<T>(
  path: string,
  expectedStat: Stats | null | undefined,
  callback: (path: string, stat: Stats) => T,
): T;

/** Atomically write `value` as pretty JSON to `path`. */
export function atomicWriteJson(
  path: string,
  value: unknown,
  options?: AtomicWriteOptions,
): void;

/** Atomically write text or the raw bytes in a Buffer to `path`. */
export function atomicWriteText(
  path: string,
  text: string | Buffer,
  options?: AtomicWriteOptions,
): void;
