// Spawn-whitelist / dir-policy for the little-coder fleet web-UI
// (requirement 4): the dashboard may only launch sessions under
// allowlisted directories.
//
// Extracted from webui-state.mjs (split — behavior unchanged). Plain
// dependency-light ESM (node:fs + node:os + node:path): importable both
// from jiti-loaded TS extensions (types in the sibling
// webui-dir-policy.d.mts) and from plain-.mjs scripts.

import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve, sep } from "node:path";

/**
 * Expand a leading `~` / `~/x` to the user's home dir; everything else is
 * resolved against the process cwd (matches getAgentDir's convention).
 * @param {string} p
 * @returns {string}
 */
export function expandHome(p) {
  if (typeof p !== "string" || p.trim().length === 0) return "";
  const trimmed = p.trim();
  if (trimmed === "~") return homedir();
  if (trimmed.startsWith("~/") || (sep === "\\" && trimmed.startsWith("~\\"))) {
    return join(homedir(), trimmed.slice(2));
  }
  return isAbsolute(trimmed) ? trimmed : resolve(trimmed);
}

/**
 * Spawn-whitelist check (pure with respect to fs state, fail-closed):
 * the candidate must exist and, after realpath (symlink resolution) on
 * BOTH sides, be equal to an allowed dir or strictly inside one. The
 * `+ sep` suffix blocks `~/projects` matching `~/projects-evil`. An empty
 * allowlist allows nothing. Never throws.
 * @param {string} candidate
 * @param {string[]} allowedDirs
 * @returns {boolean}
 */
export function isAllowedDir(candidate, allowedDirs) {
  if (typeof candidate !== "string" || candidate.trim().length === 0) {
    return false;
  }
  if (!Array.isArray(allowedDirs) || allowedDirs.length === 0) return false;
  const abs = realpathOrNull(expandHome(candidate));
  if (abs === null) return false;
  for (const raw of allowedDirs) {
    const pre = realpathOrNull(expandHome(String(raw)));
    if (pre === null) continue;
    if (abs === pre || pre === "/" || abs.startsWith(pre + sep)) return true;
  }
  return false;
}

/**
 * realpath that returns null (instead of throwing) when the path does not
 * exist or is not a string. @param {unknown} p @returns {string | null}
 */
function realpathOrNull(p) {
  if (typeof p !== "string" || p.length === 0) return null;
  try {
    return realpathSync(p);
  } catch {
    return null;
  }
}
