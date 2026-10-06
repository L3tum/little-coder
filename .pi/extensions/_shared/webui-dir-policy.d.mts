// Type declarations for webui-dir-policy.mjs (fleet web-UI spawn whitelist
// / dir allowlist, requirement 4). Sibling `.d.mts` next to the `.mjs`:
// under the repo's `moduleResolution: "bundler"`, a `./webui-dir-policy.mjs`
// import from TS resolves to this declaration (TS maps `.mjs` → `.d.mts`).

/**
 * Expand a leading `~` / `~/x` to the user's home dir; otherwise resolve
 * against the process cwd. Empty/invalid input → "".
 */
export function expandHome(p: string): string;

/**
 * Spawn-whitelist check (pure w.r.t. fs state, fail-closed): after
 * realpath on BOTH sides, the candidate must be equal to an allowed dir
 * or strictly inside one (`+ sep` blocks `~/projects` matching
 * `~/projects-evil`). A non-existent candidate (a new project dir the
 * spawn will create) is accepted by resolving the nearest EXISTING
 * ancestor and re-attaching the missing tail (a candidate equal to an
 * allowed root itself is allowed when that root is missing). Empty
 * allowlist allows nothing. Never throws.
 */
export function isAllowedDir(candidate: string, allowedDirs: string[]): boolean;

/**
 * Spawn-dir preparation — the ONE place that enforces "create only after
 * the allow check": allow check (fail-closed) → `mkdir -p` → post-mkdir
 * `realpathSync` re-verification (a symlink swap between the check and the
 * mkdir resolves outside the allowlist → refused). Never throws.
 * @returns `path` is the realpath of the created/verified dir.
 */
export function ensureSpawnDir(
  candidate: string,
  allowedDirs: string[],
): { ok: true; path: string } | { ok: false; error: string };
