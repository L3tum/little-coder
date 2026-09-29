// Type declarations for session-files.mjs (the shared session-directory
// listing primitive). Sibling `.d.mts` next to the `.mjs`: under the
// repo's `moduleResolution: "bundler"`, a `./session-files.mjs` import
// from TS resolves to this declaration (TS maps `.mjs` → `.d.mts`).

/** The concrete file-level facts every session-listing consumer needs. */
export interface SessionFileInfo {
  /** Absolute path to the `.jsonl` session file. */
  path: string;
  /** File basename (e.g. `2026-01-01T00-00-00_001.jsonl`). */
  name: string;
  /** File size in bytes. */
  size: number;
  /** Last-modified time (ms since epoch). */
  mtimeMs: number;
  /**
   * The parent dir name when it is pi's encoded cwd dir (`--…--`);
   * undefined for files directly under the sessions root (or any other
   * non-encoded parent).
   */
  cwdKey?: string;
}

export interface ListSessionFilesOptions {
  /**
   * List only this cwd's session subdir
   * (`<agentDir>/sessions/--<encoded cwd>--/`, pi's canonical encoding).
   */
  cwd?: string;
  /**
   * Walk subdirectories (deterministic sorted-name DFS). Default false:
   * list a single dir in raw readdir order, ignoring subdirectories.
   */
  recursive?: boolean;
  /** Stop early when aborted (checked between entries). */
  signal?: AbortSignal;
}

/**
 * pi's canonical cwd → session-dir encoding: `<agentDir>/sessions/
 * --<encoded cwd>--/` (strip one leading `/` or `\`, map every `/` `\`
 * `:` to `-`).
 */
export function sessionDirForCwd(cwd: string, agentDir?: string): string;

/**
 * List session files under `<agentDir>/sessions/` (or the cwd-scoped
 * subdir when `opts.cwd` is given). Missing dir → [] (never throws).
 * Consumers do their own sorting/caps/post-processing.
 */
export function listSessionFiles(
  agentDir?: string,
  opts?: ListSessionFilesOptions,
): SessionFileInfo[];

/**
 * Async (fs/promises) twin of listSessionFiles — same semantics; the
 * webui resume-picker path uses it so bounded I/O never blocks the owner
 * event loop. Never rejects.
 */
export function listSessionFilesAsync(
  agentDir?: string,
  opts?: ListSessionFilesOptions,
): Promise<SessionFileInfo[]>;
