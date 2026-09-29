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
 * Spawn-whitelist check (pure w.r.t. fs state, fail-closed): the candidate
 * must exist and, after realpath on BOTH sides, be equal to an allowed dir
 * or strictly inside one (`+ sep` blocks `~/projects` matching
 * `~/projects-evil`). Empty allowlist allows nothing. Never throws.
 */
export function isAllowedDir(candidate: string, allowedDirs: string[]): boolean;
