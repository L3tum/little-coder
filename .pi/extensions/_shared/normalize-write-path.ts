import { isAbsolute, join } from "node:path";

// Shared write-path normalization (extracted from write-guard so its
// consumers — write-guard itself, permission-gate, and session-delete —
// couple to one explicit module instead of reaching across extensions.)
//
// NOTE: this dir intentionally has no `index.ts`, so the launcher's
// extension auto-discovery skips it — it is a library, not an extension.

/**
 * Resolve a write `path` argument to a concrete on-disk path.
 *
 * Two deterministic rewrites:
 *
 * 1. `"/<single-segment>"` (e.g. `/foo.md`) → `<cwd>/<single-segment>`.
 *    Background: the model has been seen to anchor at filesystem root when
 *    given an "Absolute file path" schema and no obvious directory context.
 *    Genuine system-path writes always include at least one intermediate
 *    directory (`/etc/X`, `/tmp/Y/Z`), so a root + bare filename is almost
 *    always a mistake. Rewriting to cwd matches user intent and avoids
 *    accidentally writing to `/`.
 *
 * 2. Bare filename / relative path (no leading slash) → resolved against cwd.
 *
 * Anything else (absolute path with at least one intermediate directory) is
 * left untouched.
 */
export function normalizeWritePath(
  inputPath: string,
  cwd: string = process.cwd(),
): { path: string; rewrittenFrom?: string } {
  if (/^\/[^/]+$/.test(inputPath)) {
    return { path: join(cwd, inputPath.slice(1)), rewrittenFrom: inputPath };
  }
  if (!isAbsolute(inputPath)) {
    return { path: join(cwd, inputPath) };
  }
  return { path: inputPath };
}
