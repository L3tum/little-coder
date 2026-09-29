// Type declarations for webui-sessions.mjs (fleet web-UI session-file
// listing/scanning: the cwd-scoped /resume picker + display names). Sibling
// `.d.mts` next to the `.mjs`: under the repo's `moduleResolution:
// "bundler"`, a `./webui-sessions.mjs` import from TS resolves to this
// declaration (TS maps `.mjs` → `.d.mts`).

/** Cap on how many session files listSessionsForCwd stats + tail-reads. */
export const SESSIONS_LIST_MAX: number;

/**
 * Pure replica of pi's cwd → session-dir encoding: `<agentDir>/sessions/
 * --<encoded cwd>--/` (strip one leading `/` or `\`, map every `/` `\` `:`
 * to `-`).
 */
export function sessionDirForCwd(cwd: string, agentDir?: string): string;

/**
 * List a member's own session files (cwd-scoped /resume picker), newest
 * first (mtime), with the display name when recoverable from the file's
 * latest `session_info` entry (bounded tail read). ASYNC (fs/promises): the
 * owner's HTTP resume-picker path dispatches this, so the capped I/O never
 * blocks the owner event loop. Missing dir → []. Never throws.
 */
export function listSessionsForCwd(
  cwd: string,
  opts?: { agentDir?: string },
): Promise<Array<{ path: string; mtimeMs: number; name: string | null }>>;

/**
 * Read the LATEST `session_info` entry's name from the END of a session
 * file (bounded tail read, SYNC — display-only; the resume-picker path
 * uses an internal async twin inside listSessionsForCwd). null when
 * absent. Never throws.
 */
export function readSessionName(path: string): string | null;
