// Shared lock-FREE atomic JSON writer: 0600 temp file + rename, exclusive
// temp creation (O_EXCL), and symlink-refusing temp paths (O_NOFOLLOW on
// POSIX).
//
// This is the protocol half of settings-write.mjs with the LOCK removed, so
// callers that deliberately write WITHOUT the shared settings lock (today:
// the launcher's update-check cache — a non-settings file, best-effort,
// never worth dragging proper-lockfile into the launcher's module graph)
// still get the same atomicity + symlink-refusal protocol. Callers that
// write a settings file MUST use settings-write.mjs's updateSettingsFile
// (which takes the shared lock around a read-modify-write and delegates
// every byte here).
//
// Plain dependency-light ESM: the plain-.mjs launcher can import it natively
// and jiti-loaded TS extensions import it through settings-write.mjs's
// re-export (typed via the sibling settings-write.d.mts).

import fs, {
  closeSync,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";

// Node's ESM wrapper for node:fs does not expose the O_* open flags as
// named exports (plain `import { O_WRONLY } from "node:fs"` is a
// SyntaxError in ESM, and undefined under vite-node) — read them from
// fs.constants, which is the platform-correct source under both ESM and
// CJS (jiti). Same convention as little-coder-settings.mjs.
const O_WRONLY = fs.constants.O_WRONLY;
const O_CREAT = fs.constants.O_CREAT;
const O_EXCL = fs.constants.O_EXCL;
const O_NOFOLLOW = fs.constants.O_NOFOLLOW;

const MAX_SYMLINK_HOPS = 40;

function errorCode(err) {
  return err && typeof err === "object" && "code" in err
    ? String(err.code)
    : undefined;
}

function isMissingError(err) {
  const code = errorCode(err);
  return code === "ENOENT" || code === "ENOTDIR";
}

function invalidCanonical(path) {
  return { path, exists: false, dangling: true, invalid: true };
}

function joinTail(base, tail) {
  return tail.reduce((path, part) => join(path, part), base);
}

/**
 * Resolve a path without losing dangling symlinks. realpathSync alone cannot
 * distinguish a missing path from a broken link; the lstat walk can. Missing
 * ordinary tails are retained (callers may create them), while a symlink whose
 * target is missing is marked dangling and is never silently created through.
 *
 * @returns {{path: string, exists: boolean, dangling: boolean, invalid: boolean}}
 */
function canonicalize(abs, seen, hops) {
  if (hops > MAX_SYMLINK_HOPS || seen.has(abs)) return invalidCanonical(abs);
  seen.add(abs);
  try {
    return {
      path: realpathSync(abs),
      exists: true,
      dangling: false,
      invalid: false,
    };
  } catch (err) {
    if (!isMissingError(err)) return invalidCanonical(abs);
  }

  const tail = [];
  let current = abs;
  for (;;) {
    let st;
    try {
      // lstat, not existsSync: a dangling link still exists as a directory
      // entry and must not be mistaken for an absent path component.
      st = lstatSync(current);
    } catch (err) {
      if (!isMissingError(err)) return invalidCanonical(abs);
      const parent = dirname(current);
      if (parent === current) return invalidCanonical(abs);
      tail.unshift(basename(current));
      current = parent;
      continue;
    }

    if (st.isSymbolicLink()) {
      let raw;
      try {
        raw = readlinkSync(current);
      } catch {
        return invalidCanonical(abs);
      }
      const target = resolve(dirname(current), raw);
      const resolved = canonicalize(target, seen, hops + 1);
      const path = joinTail(resolved.path, tail);
      if (resolved.invalid || resolved.dangling || !resolved.exists) {
        return {
          path,
          exists: false,
          dangling: true,
          invalid: resolved.invalid,
        };
      }
      if (tail.length > 0) {
        try {
          if (!statSync(resolved.path).isDirectory()) {
            return invalidCanonical(path);
          }
        } catch {
          return invalidCanonical(path);
        }
      }
      return {
        path,
        exists: tail.length === 0,
        dangling: false,
        invalid: false,
      };
    }

    if (tail.length > 0 && !st.isDirectory()) return invalidCanonical(abs);
    let real;
    try {
      real = realpathSync(current);
    } catch {
      return invalidCanonical(abs);
    }
    return {
      path: joinTail(real, tail),
      exists: tail.length === 0,
      dangling: false,
      invalid: false,
    };
  }
}

/**
 * Canonicalize an existing or not-yet-created path, including symlinked
 * ancestors. The returned `dangling` flag is true for broken links and link
 * loops; `invalid` also covers unreadable/non-directory path components.
 * This is shared by the atomic writer, workflow storage, and trust resolution.
 */
export function canonicalizePath(value) {
  if (typeof value !== "string" || value.length === 0) {
    return invalidCanonical(resolve(String(value ?? "")));
  }
  try {
    return canonicalize(resolve(value), new Set(), 0);
  } catch {
    return invalidCanonical(resolve(value));
  }
}

/** True when candidate is root or one of its descendants (canonical paths). */
export function isPathWithin(root, candidate) {
  if (typeof root !== "string" || typeof candidate !== "string") return false;
  try {
    const rel = relative(root, candidate);
    return (
      rel === "" ||
      (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
    );
  } catch {
    return false;
  }
}

function sameIdentity(a, b) {
  return (
    a !== null &&
    a !== undefined &&
    b !== null &&
    b !== undefined &&
    a.dev === b.dev &&
    a.ino === b.ino
  );
}

function closeDirectoryAnchor(anchor) {
  if (anchor?.fd === undefined) return;
  try {
    closeSync(anchor.fd);
  } catch {
    /* best-effort descriptor cleanup */
  }
}

let directoryAnchorSupported;

function openDirectoryAnchor(path, expectedStat) {
  if (process.platform !== "linux") return null;
  if (directoryAnchorSupported === undefined) {
    try {
      statSync("/proc/self/fd");
      directoryAnchorSupported = true;
    } catch {
      directoryAnchorSupported = false;
    }
  }
  if (!directoryAnchorSupported) return null;
  let fd;
  try {
    fd = openSync(
      path,
      fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0),
    );
    const st = fstatSync(fd);
    if (expectedStat && !sameIdentity(st, expectedStat)) {
      throw new Error(`directory inode changed before anchored write: ${path}`);
    }
    const anchorPath = `/proc/self/fd/${fd}`;
    const anchorStat = statSync(anchorPath);
    if (!sameIdentity(st, anchorStat)) {
      throw new Error(`directory anchor resolved incorrectly: ${path}`);
    }
    return { fd, path: anchorPath, stat: st };
  } catch (err) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* already closed */
      }
    }
    throw err;
  }
}

/**
 * Run a synchronous filesystem operation with the directory pinned by an fd.
 * On Linux, /proc/self/fd/<fd> keeps rename/unlink anchored to the original
 * directory even if its pathname is replaced during the operation. Other
 * platforms use the checked pathname fallback.
 */
export function withDirectoryAnchor(path, expectedStat, callback) {
  if (process.platform !== "linux") {
    const st = statSync(path);
    if (expectedStat && !sameIdentity(st, expectedStat)) {
      throw new Error(`directory inode changed before operation: ${path}`);
    }
    return callback(path, st);
  }
  const anchor = openDirectoryAnchor(path, expectedStat);
  if (anchor === null) {
    const st = statSync(path);
    if (expectedStat && !sameIdentity(st, expectedStat)) {
      throw new Error(`directory inode changed before operation: ${path}`);
    }
    return callback(path, st);
  }
  try {
    return callback(anchor.path, anchor.stat);
  } finally {
    closeDirectoryAnchor(anchor);
  }
}

function lstatOrNull(path) {
  try {
    return lstatSync(path);
  } catch (err) {
    if (isMissingError(err)) return null;
    throw err;
  }
}

/** Reject links and aliases at a write destination, including dangling ones. */
function assertWriteDestination(path) {
  const st = lstatOrNull(path);
  if (st === null) return null;
  if (st.isSymbolicLink()) {
    throw new Error(`refusing to write through symlink: ${path}`);
  }
  if (!st.isFile()) {
    throw new Error(`refusing to write non-regular file: ${path}`);
  }
  if (st.nlink > 1) {
    throw new Error(`refusing to write hard-linked inode: ${path}`);
  }
  return st;
}

function readDestinationSnapshot(path, expectedStat) {
  const fd = openSync(path, fs.constants.O_RDONLY | (O_NOFOLLOW ?? 0));
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.nlink > 1 || !sameIdentity(st, expectedStat)) {
      throw new Error(`destination changed before rollback snapshot: ${path}`);
    }
    return { buf: readFileSync(fd), mode: st.mode };
  } finally {
    try {
      closeSync(fd);
    } catch {
      /* best-effort close */
    }
  }
}

function assertTempIdentity(tmp, expected) {
  const st = lstatOrNull(tmp);
  if (
    st === null ||
    !st.isFile() ||
    st.isSymbolicLink() ||
    st.nlink !== 1 ||
    !sameIdentity(st, expected)
  ) {
    throw new Error(`atomic temp was replaced during write: ${tmp}`);
  }
}

/**
 * Open the temp file exclusively (O_EXCL: never truncate a pre-existing
 * temp; O_NOFOLLOW: never follow a planted symlink). A stale temp left by
 * a crashed writer (pid reuse, or crash between create and rename) makes
 * the first open fail EEXIST — unlink it once and retry; a second failure
 * (e.g. a racing writer recreated it in between) is rethrown raw.
 */
function openTmpExclusive(tmp) {
  try {
    return openSync(tmp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600);
  } catch (err) {
    if (errorCode(err) === "EEXIST") {
      const st = lstatOrNull(tmp);
      // Never delete or follow a planted symlink. A hard-linked stale temp is
      // also refused: unlinking one name must not make an alias look writable.
      if (st?.isSymbolicLink()) throw err;
      if (st !== null && (!st.isFile() || st.nlink > 1)) {
        throw new Error(`refusing unsafe atomic temp: ${tmp}`, { cause: err });
      }
      // Do not unlink a different inode (or a newly planted symlink) that
      // replaced the entry between open and this check.
      const current = lstatOrNull(tmp);
      if (current?.isSymbolicLink()) throw err;
      if (current !== null && !sameIdentity(current, st)) throw err;
      if (current !== null && (!current.isFile() || current.nlink > 1)) {
        throw new Error(`refusing unsafe atomic temp: ${tmp}`, { cause: err });
      }
      try {
        unlinkSync(tmp);
      } catch {
        /* already gone */
      }
      return openSync(tmp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600);
    }
    throw err;
  }
}

/** Create a write parent without losing a dangling link or changing inode. */
function ensureParent(
  parentInput,
  directoryMode,
  expectedBefore = null,
  expectedStat = null,
) {
  const before = canonicalizePath(parentInput);
  if (before.invalid || before.dangling) {
    throw new Error(`unsafe or dangling write parent: ${parentInput}`);
  }
  if (before.exists && !statSync(before.path).isDirectory()) {
    throw new Error(`write parent is not a directory: ${parentInput}`);
  }
  if (expectedBefore) {
    const beforeStat = before.exists ? statSync(before.path) : null;
    if (
      expectedBefore.invalid ||
      expectedBefore.dangling ||
      before.path !== expectedBefore.path ||
      (expectedBefore.exists && !sameIdentity(beforeStat, expectedStat))
    ) {
      throw new Error(`write parent changed before directory creation`);
    }
  }
  mkdirSync(before.path, {
    recursive: true,
    mode: directoryMode ?? 0o777,
  });
  // mkdir -p follows symlinks. Re-resolve the original alias and require the
  // same canonical parent; a replacement in this window aborts before temp
  // creation rather than writing into a newly substituted outside directory.
  const after = canonicalizePath(parentInput);
  if (
    after.invalid ||
    after.dangling ||
    after.path !== before.path ||
    !statSync(after.path).isDirectory()
  ) {
    throw new Error(
      `write parent changed during directory creation: ${parentInput}`,
    );
  }
  const real = realpathSync(after.path);
  const st = statSync(real);
  if (!st.isDirectory())
    throw new Error(`write parent is not a directory: ${parentInput}`);
  if (
    expectedBefore &&
    (after.path !== expectedBefore.path ||
      (expectedBefore.exists && !sameIdentity(st, expectedStat)))
  ) {
    throw new Error(`write parent changed during directory creation`);
  }
  return { input: parentInput, path: real, stat: st };
}

function assertParentUnchanged(parent) {
  const current = canonicalizePath(parent.input);
  if (current.invalid || current.dangling || current.path !== parent.path) {
    throw new Error(`write parent was replaced: ${parent.input}`);
  }
  const st = statSync(parent.path);
  if (!st.isDirectory() || !sameIdentity(st, parent.stat)) {
    throw new Error(`write parent inode was replaced: ${parent.input}`);
  }
}

function checkExpectedParent(parent, options, expectedBefore, expectedStat) {
  if (expectedBefore) {
    if (
      expectedBefore.invalid ||
      expectedBefore.dangling ||
      expectedBefore.path !== parent.path
    ) {
      throw new Error(`write parent is outside the expected storage root`);
    }
    if (expectedBefore.exists && !sameIdentity(parent.stat, expectedStat)) {
      throw new Error(`write parent inode changed before rename`);
    }
  }
  if (
    options.expectedParentIdentity !== undefined &&
    !sameIdentity(parent.stat, options.expectedParentIdentity)
  ) {
    throw new Error(`write parent inode changed before rename`);
  }
}

function writeAll(fd, buf) {
  let offset = 0;
  while (offset < buf.length) {
    const written = writeSync(fd, buf, offset, buf.length - offset);
    if (written <= 0) throw new Error("atomic write made no progress");
    offset += written;
  }
}

function rollbackAtomicDestination(
  destination,
  writeParent,
  base,
  tmpStat,
  previous,
  enabled,
) {
  if (!enabled) return;
  if (previous === null) {
    // The destination did not exist before rename. Remove only our new inode;
    // never unlink an entry substituted by another process.
    const st = lstatOrNull(destination);
    if (st !== null && !st.isSymbolicLink() && sameIdentity(st, tmpStat)) {
      unlinkSync(destination);
    }
    return;
  }

  const rollbackTmp = join(writeParent, `${base}.rollback-${process.pid}`);
  let rollbackFd;
  let rollbackStat = null;
  let rollbackRenamed = false;
  try {
    rollbackFd = openTmpExclusive(rollbackTmp);
    rollbackStat = fstatSync(rollbackFd);
    writeAll(rollbackFd, previous.buf);
    fchmodSync(rollbackFd, previous.mode & 0o777);
    try {
      closeSync(rollbackFd);
    } finally {
      rollbackFd = undefined;
    }
    assertTempIdentity(rollbackTmp, rollbackStat);
    renameSync(rollbackTmp, destination);
    rollbackRenamed = true;
  } finally {
    if (rollbackFd !== undefined) {
      try {
        closeSync(rollbackFd);
      } catch {
        /* already closed */
      }
    }
    if (!rollbackRenamed && rollbackStat !== null) {
      try {
        const st = lstatOrNull(rollbackTmp);
        if (
          st !== null &&
          !st.isSymbolicLink() &&
          sameIdentity(st, rollbackStat)
        ) {
          unlinkSync(rollbackTmp);
        }
      } catch {
        /* best-effort rollback cleanup */
      }
    }
  }
}

function atomicWrite(path, buf, options) {
  const opts = options && typeof options === "object" ? options : {};
  const abs = resolve(path);
  const base = basename(abs);
  if (!base || base === "." || base === "..") {
    throw new Error(`invalid atomic write destination: ${path}`);
  }

  // Capture the expected root before mkdir/realpath can follow a replaced
  // symlink. Otherwise a missing root replaced by an outside symlink would
  // look valid when both sides are re-resolved after the replacement.
  let expectedParentBefore = null;
  let expectedParentStat = null;
  if (opts.expectedParentPath !== undefined) {
    // The caller captured this canonical path before its storage validation.
    // Keep that literal path even if it has since become a symlink; resolving
    // it again here would mistakenly make the outside replacement the baseline.
    const literal = resolve(opts.expectedParentPath);
    expectedParentBefore = {
      path: literal,
      exists: opts.expectedParentExisted === true,
      dangling: false,
      invalid: false,
    };
    expectedParentStat = expectedParentBefore.exists
      ? (opts.expectedParentIdentity ?? statSync(literal))
      : null;
  } else if (opts.expectedParent !== undefined) {
    expectedParentBefore = canonicalizePath(opts.expectedParent);
    if (expectedParentBefore.invalid || expectedParentBefore.dangling) {
      throw new Error(`write parent is outside the expected storage root`);
    }
    expectedParentStat = expectedParentBefore.exists
      ? statSync(expectedParentBefore.path)
      : null;
  }

  // Check the alias as written as well as its canonical destination. In
  // particular lstat catches a dangling final symlink that existsSync misses.
  assertWriteDestination(abs);
  const parent = ensureParent(
    dirname(abs),
    opts.directoryMode,
    expectedParentBefore,
    expectedParentStat,
  );
  assertWriteDestination(abs);
  checkExpectedParent(parent, opts, expectedParentBefore, expectedParentStat);

  // Pin the parent directory before creating the temp. On Linux the fd-backed
  // paths keep both temp creation and rename in this inode even if the caller's
  // symlink/path is replaced immediately before rename.
  const anchor = openDirectoryAnchor(parent.path, parent.stat);
  const writeParent = anchor?.path ?? parent.path;
  const destination = join(writeParent, base);
  const tmp = join(writeParent, `${base}.tmp-${process.pid}`);
  let fd;
  let tmpStat = null;
  let renamed = false;
  let previousDestination = null;
  let rollbackEnabled = false;
  const guard = () => {
    if (
      typeof opts.guard === "function" &&
      opts.guard({ destination, tmp, parent: writeParent }) === false
    ) {
      throw new Error("atomic write guard rejected a replacement race");
    }
  };
  try {
    assertWriteDestination(destination);
    fd = openTmpExclusive(tmp);
    tmpStat = fstatSync(fd);
    writeAll(fd, buf);
    try {
      closeSync(fd);
    } finally {
      fd = undefined;
    }

    assertTempIdentity(tmp, tmpStat);
    assertParentUnchanged(parent);
    assertWriteDestination(abs);
    assertWriteDestination(destination);
    checkExpectedParent(parent, opts, expectedParentBefore, expectedParentStat);
    guard();
    // The guard is a race seam for storage callers. Re-check every path after
    // it as a planted symlink or hard link may have appeared inside the callback.
    assertTempIdentity(tmp, tmpStat);
    assertParentUnchanged(parent);
    assertWriteDestination(abs);
    assertWriteDestination(destination);
    checkExpectedParent(parent, opts, expectedParentBefore, expectedParentStat);
    if (typeof opts.guard === "function") {
      rollbackEnabled = true;
      const destinationStat = assertWriteDestination(destination);
      if (destinationStat) {
        try {
          previousDestination = readDestinationSnapshot(
            destination,
            destinationStat,
          );
        } catch {
          // Preserve the old overwrite capability for unreadable files. A
          // rollback is unavailable, but the atomic rename itself is safe.
          rollbackEnabled = false;
          previousDestination = null;
        }
      } else {
        previousDestination = null;
      }
    }
    renameSync(tmp, destination);
    renamed = true;
    try {
      assertParentUnchanged(parent);
      assertWriteDestination(destination);
      guard();
    } catch (err) {
      // A post-rename race (including a bundled-alias swap) must not leave the
      // new bytes behind. Restore the previous destination through the same
      // pinned directory, or remove our new inode if there was no old file.
      try {
        rollbackAtomicDestination(
          destination,
          writeParent,
          base,
          tmpStat,
          previousDestination,
          rollbackEnabled,
        );
      } catch {
        /* preserve the original race error; rollback is best effort */
      }
      throw err;
    }
  } catch (err) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* already closed */
      }
    }
    if (!renamed && tmpStat !== null) {
      // Only unlink the inode we created. If another process replaced the temp
      // name with a symlink or a different file, leave that entry untouched.
      try {
        const st = lstatOrNull(tmp);
        if (st !== null && !st.isSymbolicLink() && sameIdentity(st, tmpStat)) {
          unlinkSync(tmp);
        }
      } catch {
        /* renamed, vanished, or a symlink we must not touch */
      }
    }
    throw err;
  } finally {
    closeDirectoryAnchor(anchor);
  }
}

/**
 * Atomically write `value` as pretty JSON to `path` (0o600 temp + rename,
 * O_EXCL | O_NOFOLLOW temp, parent dirs created). Destination symlinks
 * (including dangling links) and hard-linked inodes are refused. Synchronous —
 * any LOCK around the surrounding read-modify-write is the caller's concern.
 */
export function atomicWriteJson(path, value, options) {
  const buf = Buffer.from(JSON.stringify(value, null, 2) + "\n", "utf-8");
  atomicWrite(path, buf, options);
}

/**
 * Atomically write `text` verbatim to `path` (0o600 temp + rename, O_EXCL |
 * O_NOFOLLOW temp, parent dirs created). The sibling of atomicWriteJson for
 * plain-text artifacts (today: the pipeline phase-output sidecars in the
 * delegation tree) — a reader (a pipeline resume) must never observe a torn
 * half-write, so the same full-write + rename protocol applies. Synchronous;
 * throws on failure like atomicWriteJson (callers that need best-effort
 * behavior wrap it in try/catch).
 */
export function atomicWriteText(path, text, options) {
  atomicWrite(path, Buffer.from(text, "utf8"), options);
}
