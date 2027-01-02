import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { homedir } from "node:os";
import { createHash } from "node:crypto";
import { getToolPath } from "../_shared/get-tool-path.ts";
import {
  atomicWriteText,
  type AtomicWriteOptions,
} from "../_shared/atomic-write.mjs";

interface ToolCallEvent {
  toolName?: string;
  input?: Record<string, unknown>;
  args?: Record<string, unknown>;
}

// Port of checkpoint/hooks.py. Snapshots a file's contents before a Write
// or Edit tool modifies it. First-write-wins per session (don't re-backup
// a file already tracked this session). Backups land in
// ~/.little-coder/checkpoints/<session>/. The tracked map is BOUNDED: a
// long-lived process accumulates one entry per session forever, so at most
// MAX_TRACKED_SESSIONS sessions are kept (Map insertion order) — the
// oldest-inserted is evicted first, never the current session.
const MAX_TRACKED_SESSIONS = 10;

// Backups are capped: checkpointing a multi-GB file synchronously (and
// keeping a private copy of it) is not worth it — big blobs are not what
// this safety net is for.
const MAX_BACKUP_BYTES = 5 * 1024 * 1024; // 5 MiB
let currentSessionId = "default";

const tracked = new Map<string, Set<string>>(); // sessionId -> absolute paths

/**
 * Test hook: reset the bounded tracked map, and invoke the backup path
 * directly with an arbitrary session id — the handler flow can only insert
 * the CURRENT session (and the current session is always the newest entry,
 * so the "never evict the current session" guard is unreachable through
 * the handlers and needs a direct call to exercise). The optional race guard
 * is exposed for deterministic replacement-race tests.
 */
export const __checkpointTest = {
  resetTracked: (): void => {
    tracked.clear();
  },
  backupIfNeeded,
};

function isWithin(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
  );
}

// Create and canonicalize one direct child at a time. Checking each level
// before creating the next prevents a symlink at any level from redirecting
// a later mkdir or write outside the checkpoint hierarchy.
function ensureChildDirectory(parent: string, name: string): string {
  const candidate = resolve(parent, name);
  if (dirname(candidate) !== parent) {
    throw new Error("unsafe checkpoint directory");
  }

  let real: string;
  try {
    real = realpathSync(candidate);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    // The parent is canonical and exists, so this creates only a direct
    // child. A dangling symlink instead fails with EEXIST and is skipped.
    mkdirSync(candidate, { mode: 0o700 });
    real = realpathSync(candidate);
  }

  if (
    real === parent ||
    !isWithin(parent, real) ||
    !statSync(real).isDirectory()
  ) {
    throw new Error("unsafe checkpoint directory");
  }
  return real;
}

function checkpointDir(sessionId: string): string {
  const home = realpathSync(homedir());
  const littleCoder = ensureChildDirectory(home, ".little-coder");
  const root = ensureChildDirectory(littleCoder, "checkpoints");
  return ensureChildDirectory(root, sessionId);
}

export function safeName(filePath: string): string {
  const sanitized = filePath.replace(/[^A-Za-z0-9._-]/g, "_");
  // 8-char prefix hash: the sanitized tail alone can collide for files in
  // different directories that share the last 200 path chars — the old
  // tail-only name silently overwrote the older backup.
  const hash = createHash("sha256").update(filePath).digest("hex").slice(0, 8);
  return `${hash}_${sanitized.slice(-200)}`;
}

function writeBackup(
  sessionId: string,
  filePath: string,
  content: string | Buffer,
  absent: boolean,
  raceGuard?: AtomicWriteOptions["guard"],
): void {
  const dir = checkpointDir(sessionId);
  const target = join(dir, safeName(filePath) + (absent ? ".absent" : ""));
  const parentIdentity = statSync(dir);
  const parentUnchanged = (): boolean => {
    const real = realpathSync(dir);
    const current = statSync(real);
    return (
      real === dir &&
      current.isDirectory() &&
      current.dev === parentIdentity.dev &&
      current.ino === parentIdentity.ino
    );
  };
  const guard: NonNullable<AtomicWriteOptions["guard"]> = (paths) => {
    if (raceGuard?.(paths) === false) return false;
    // Verify the canonical parent after the race seam too. The shared writer
    // uses this check for its post-rename rollback as well as before rename.
    return parentUnchanged();
  };
  // The shared writer rejects symlink and hard-link destinations and pins
  // this canonical session directory for the actual temp write and rename.
  // Supplying the captured identity also rejects a parent replaced before
  // the anchor is opened. Buffer input is copied byte-for-byte by the writer.
  atomicWriteText(target, content, {
    mode: 0o600,
    directoryMode: 0o700,
    expectedParent: dir,
    expectedParentPath: dir,
    expectedParentExisted: true,
    expectedParentIdentity: parentIdentity,
    guard,
  });
}

function backupIfNeeded(
  sessionId: string,
  filePath: string,
  raceGuard?: AtomicWriteOptions["guard"],
): void {
  if (!sessionId || !filePath) return;
  let session = tracked.get(sessionId);
  if (!session) {
    session = new Set();
    tracked.set(sessionId, session);
    // Bound the map: evict the oldest-inserted session (never the current
    // one — it must keep first-write-wins for the life of the session).
    while (tracked.size > MAX_TRACKED_SESSIONS) {
      const oldest = tracked.keys().next().value;
      if (oldest === undefined) break;
      if (oldest === currentSessionId) break; // current session pins the cap
      tracked.delete(oldest);
    }
  }
  if (session.has(filePath)) return;
  try {
    if (existsSync(filePath)) {
      // Size check before reading — a huge file must not be pulled into
      // memory (or checkpointed) just to be skipped.
      if (statSync(filePath).size > MAX_BACKUP_BYTES) return;
      writeBackup(
        sessionId,
        filePath,
        readFileSync(filePath),
        false,
        raceGuard,
      );
    } else {
      // Sentinel: file didn't exist before modification
      writeBackup(sessionId, filePath, "", true, raceGuard);
    }
    // A failed attempt must remain eligible for a later retry. Only a
    // successful content/sentinel write establishes first-write-wins.
    session.add(filePath);
  } catch {
    // Silent — checkpointing is best-effort and fails closed on unsafe paths.
  }
}

export default function (pi: ExtensionAPI) {
  pi.on("session_start", async (_event, ctx) => {
    currentSessionId =
      ctx.sessionManager.getSessionFile()?.split("/").pop() ?? "default";
  });

  pi.on("tool_call", async (event) => {
    const name = (event as ToolCallEvent).toolName;
    if (
      name !== "write" &&
      name !== "Write" &&
      name !== "edit" &&
      name !== "Edit"
    ) {
      return;
    }
    const input =
      (event as ToolCallEvent).input ?? (event as ToolCallEvent).args;
    const filePath = getToolPath(input);
    if (filePath) {
      backupIfNeeded(currentSessionId, filePath);
    }
  });
}
