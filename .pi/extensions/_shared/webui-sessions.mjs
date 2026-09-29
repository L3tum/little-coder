// Session-file listing/scanning for the little-coder fleet web-UI (the
// cwd-scoped /resume picker + session display names).
//
// Extracted from webui-state.mjs (split — behavior unchanged). Plain
// dependency-light ESM (node:fs + the sibling session-files.mjs primitive
// for the shared listing step): importable both from jiti-loaded TS
// extensions (types in the sibling webui-sessions.d.mts) and from
// plain-.mjs scripts.

import { closeSync, openSync, readSync, statSync } from "node:fs";
import { open } from "node:fs/promises";
import { listSessionFilesAsync, sessionDirForCwd } from "./session-files.mjs";

// The cwd → session-dir encoding lives in the shared primitive (pi's
// canonical getDefaultSessionDirPath replica); re-exported so existing
// importers keep working.
export { sessionDirForCwd };

/**
 * Tail window (bytes) used to look up a session's display name from the END
 * of its JSONL file (the latest `session_info` entry). Bounded on purpose —
 * name lookup is display-only and must not read multi-GB session files.
 */
const SESSION_NAME_TAIL_BYTES = 256 * 1024;
/**
 * Cap on how many session files listSessionsForCwd stats + tail-reads (the
 * resume picker shows RECENT sessions; the cap bounds worst-case I/O to
 * 100 × 256 KB). Applied after the mtime-desc sort, so the kept entries
 * are the NEWEST. listSessionsForCwd is async (fs/promises) so this I/O
 * never blocks the owner event loop on the HTTP resume-picker path.
 */
export const SESSIONS_LIST_MAX = 100;

/**
 * List a member's own session files (for the cwd-scoped /resume picker):
 * `<agentDir>/sessions/--<encoded cwd>--/*.jsonl`, newest-first (mtime),
 * with the display name when recoverable from the file's `session_info`
 * entries (bounded tail read — display-only heuristic). At most
 * SESSIONS_LIST_MAX (100) NEWEST entries are stat + tail-read (the resume
 * picker only shows recent sessions; the cap bounds worst-case I/O to
 * 100 × 256 KB).
 *
 * ASYNC (fs/promises): the owner's HTTP server dispatches this on the
 * "sessions" RPC (resume picker), so a synchronous readdir/stat/open/read
 * loop of up to 100 × 256 KB would block the owner event loop for every
 * HTTP request in flight. The listing step (dir resolve + readdir +
 * .jsonl filter + stat) runs through the shared session-files.mjs
 * primitive; the mtime sort, the cap, and the name tail-reads stay local.
 * Same semantics as the former sync version: identical caps, newest-first
 * order, fail-soft — missing dir → [] and never throws.
 * @param {string} cwd
 * @param {{agentDir?: string}} [opts]
 * @returns {Promise<Array<{path: string, mtimeMs: number, name: string | null}>>}
 */
export async function listSessionsForCwd(cwd, opts) {
  const files = await listSessionFilesAsync(opts?.agentDir, { cwd });
  const out = [...files]
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, SESSIONS_LIST_MAX)
    .map((f) => ({ path: f.path, mtimeMs: f.mtimeMs, name: null }));
  for (const s of out) {
    s.name = await readSessionNameAsync(s.path);
  }
  return out;
}

/**
 * Parse the LATEST `session_info` entry's name out of a (possibly partial)
 * tail of a session file. `droppedPartialLine` (true when the file was
 * larger than the SESSION_NAME_TAIL_BYTES window) means the first line of
 * `text` is a fragment and is skipped. Pure (no I/O) — shared by the sync
 * and async tail readers below. Returns null when no name is recoverable.
 * @param {string} text
 * @param {boolean} droppedPartialLine
 * @returns {string | null}
 */
function parseSessionNameTail(text, droppedPartialLine) {
  if (droppedPartialLine) {
    const nl = text.indexOf("\n");
    if (nl >= 0) text = text.slice(nl + 1); // drop the partial first line
  }
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (entry && typeof entry === "object" && entry.type === "session_info") {
      const name = typeof entry.name === "string" ? entry.name.trim() : "";
      return name.length > 0 ? name : null;
    }
  }
  return null;
}

/**
 * Read the LATEST `session_info` entry's name from the END of a session
 * file (bounded read of the last SESSION_NAME_TAIL_BYTES bytes; when the
 * file is larger, the first partial line of the tail is dropped). Returns
 * null when absent/recoverable. Never throws.
 * @param {string} path
 * @returns {string | null}
 */
export function readSessionName(path) {
  let size;
  try {
    size = statSync(path).size;
  } catch {
    return null;
  }
  if (size === 0) return null;
  const len = Math.min(size, SESSION_NAME_TAIL_BYTES);
  let fd;
  try {
    fd = openSync(path, "r");
    const buf = Buffer.alloc(len);
    const bytesRead = readSync(fd, buf, 0, len, size - len);
    const text = buf.toString("utf-8", 0, bytesRead);
    return parseSessionNameTail(text, len < size);
  } catch {
    return null;
  } finally {
    try {
      closeSync(fd);
    } catch {
      // already closed
    }
  }
}

/**
 * Async (fs/promises) twin of readSessionName — identical bounded-tail
 * semantics, sharing parseSessionNameTail. Used by listSessionsForCwd so
 * the resume-picker path never blocks the owner event loop. Returns null
 * when absent/unrecoverable. Never rejects.
 * @param {string} path
 * @returns {Promise<string | null>}
 */
async function readSessionNameAsync(path) {
  let fh;
  try {
    fh = await open(path, "r");
    const size = (await fh.stat()).size;
    if (size === 0) return null;
    const len = Math.min(size, SESSION_NAME_TAIL_BYTES);
    const buf = Buffer.alloc(len);
    const { bytesRead } = await fh.read(buf, 0, len, size - len);
    const text = buf.toString("utf-8", 0, bytesRead);
    return parseSessionNameTail(text, len < size);
  } catch {
    return null;
  } finally {
    if (fh) {
      try {
        await fh.close();
      } catch {
        // already closed
      }
    }
  }
}
