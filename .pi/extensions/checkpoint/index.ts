import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { createHash } from "node:crypto";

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
 * the handlers and needs a direct call to exercise).
 */
export const __checkpointTest = {
  resetTracked: (): void => {
    tracked.clear();
  },
  backupIfNeeded,
};

function checkpointDir(sessionId: string): string {
  const dir = join(homedir(), ".little-coder", "checkpoints", sessionId);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

export function safeName(filePath: string): string {
  const sanitized = filePath.replace(/[^A-Za-z0-9._-]/g, "_");
  // 8-char prefix hash: the sanitized tail alone can collide for files in
  // different directories that share the last 200 path chars — the old
  // tail-only name silently overwrote the older backup.
  const hash = createHash("sha256").update(filePath).digest("hex").slice(0, 8);
  return `${hash}_${sanitized.slice(-200)}`;
}

function backupIfNeeded(sessionId: string, filePath: string): void {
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
  session.add(filePath);
  try {
    if (existsSync(filePath)) {
      // Size check before reading — a huge file must not be pulled into
      // memory (or checkpointed) just to be skipped.
      if (statSync(filePath).size > MAX_BACKUP_BYTES) return;
      const content = readFileSync(filePath);
      writeFileSync(
        join(checkpointDir(sessionId), safeName(filePath)),
        content,
        { mode: 0o600 },
      );
    } else {
      // Sentinel: file didn't exist before modification
      writeFileSync(
        join(checkpointDir(sessionId), safeName(filePath) + ".absent"),
        "",
        { mode: 0o600 },
      );
    }
  } catch {
    // Silent — checkpointing is best-effort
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
    const filePath = input?.file_path;
    if (typeof filePath === "string") {
      backupIfNeeded(currentSessionId, filePath);
    }
  });
}
