import { glob as fsGlob, realpath } from "node:fs/promises";
import { isAbsolute, sep } from "node:path";
import { normalizeBound } from "./limits.ts";
import { canonicalizePath } from "../_shared/security-policy.mjs";
import {
  NonRegularFileError,
  captureBaseIdentity,
  openContainedFile,
  validateContainedFile,
  type BaseIdentity,
  type OpenedContainedFile,
} from "./fd-containment.ts";

// Bounded file globbing. The naive `for await (…glob…) { if (len>=500) break }`
// only caps MATCHES — it does nothing about the WALK. Run from a huge root
// (e.g. a home directory with macOS Library / caches / node_modules), fs.glob
// recursively descends everything, and its internal traversal state grows until
// the Node process OOMs (heap, not the model's context) — long before 500
// matches are found if matches are sparse. fs.glob exposes no signal/abort and
// no depth/scan cap, so we bound it through the one hook it does call for every
// entry: `exclude`. We use it to (a) prune heavy/irrelevant directories so they
// are never descended, and (b) meter total entries scanned — once the budget is
// hit, exclude everything, which winds the walk down.

/** Directories never worth descending for a file search — pruned at the dir
 *  level (returning true from `exclude` on a directory stops descent), which is
 *  what keeps a home-directory glob from exhausting memory. */
export const DEFAULT_HEAVY_DIRS: ReadonlySet<string> = new Set([
  // version control
  ".git",
  ".hg",
  ".svn",
  // dependencies / language caches
  "node_modules",
  ".venv",
  "venv",
  "__pycache__",
  ".tox",
  ".mypy_cache",
  ".pytest_cache",
  ".gradle",
  ".cargo",
  "vendor",
  "Pods",
  // build output
  "dist",
  "build",
  "out",
  "target",
  ".next",
  ".nuxt",
  ".output",
  ".svelte-kit",
  // tool caches
  ".cache",
  ".npm",
  ".pnpm-store",
  ".yarn",
  ".turbo",
  // macOS / system heavies that blow up a home-dir walk
  "Library",
  "Applications",
  ".Trash",
  "Photos Library.photoslibrary",
]);

export interface GlobOptions {
  /** Base directory. Defaults to "." beneath opts.cwd (or process.cwd). */
  base?: string;
  /** Event working directory used to resolve an omitted or relative base. */
  cwd?: string;
  maxScan?: number;
  maxMatches?: number;
  heavyDirs?: ReadonlySet<string>;
}

export interface GlobOutcome {
  matches: string[];
  scanned: number;
  /** the walk was cut short at maxScan entries (results may be incomplete) */
  scanTruncated: boolean;
  /** matches were capped at maxMatches */
  matchTruncated: boolean;
  /** Discovery-time canonical base path and directory identity. */
  base: BaseIdentity;
}

/** Render-only input retains compatibility with hand-built display fixtures. */
export type GlobOutcomeRenderInput = Omit<GlobOutcome, "base"> & {
  base?: BaseIdentity;
};

export const DEFAULT_MAX_SCAN = 200_000;
export const DEFAULT_MAX_MATCHES = 500;

export function normalizeMaxScan(value: unknown): number {
  return normalizeBound(value, DEFAULT_MAX_SCAN, DEFAULT_MAX_SCAN);
}

export function normalizeMaxMatches(value: unknown): number {
  return normalizeBound(value, DEFAULT_MAX_MATCHES, DEFAULT_MAX_MATCHES);
}

export function normalizeGlobBase(base: string, cwd?: string): string {
  // fs.glob does not expand ~. Keep every other spelling intact unless an
  // event cwd was supplied: relative bases then retain their raw link/..
  // components while being anchored at the same directory as the permission
  // gate. The one-argument form preserves the historical relative output.
  if (base.startsWith("~")) {
    return canonicalizePath(cwd || process.cwd(), base);
  }
  if (cwd && !isAbsolute(base)) {
    if (base === "" || base === ".") return cwd;
    return `${cwd}${sep}${base}`;
  }
  return base;
}

function matchCandidate(match: string, cwd?: string): string {
  return cwd && !isAbsolute(match) ? `${cwd}${sep}${match}` : match;
}

/** Open and validate a match immediately before a reader uses its handle. */
export async function openContainedMatchWithinBase(
  match: string,
  base: string,
  cwd?: string,
  discoveryBase?: BaseIdentity,
): Promise<OpenedContainedFile> {
  const normalizedBase = normalizeGlobBase(base, cwd);
  if (discoveryBase) {
    // Keep the discovery-time path/dev/ino token, but re-resolve the exact
    // normalized base spelling supplied for this read. openContainedFile
    // checks both the current path and directory identity before and after
    // its final no-follow open.
    return openContainedFile(matchCandidate(match, cwd), {
      ...discoveryBase,
      source: normalizedBase,
    });
  }
  const canonicalBase = await realpath(normalizedBase);
  return openContainedFile(matchCandidate(match, cwd), canonicalBase);
}

/** Backwards-compatible canonical-path check with the same descriptor
 * validation used by glob discovery and findRead. */
export async function realpathMatchWithinBase(
  match: string,
  base: string,
  cwd?: string,
): Promise<string> {
  const canonicalBase = await realpath(normalizeGlobBase(base, cwd));
  return validateContainedFile(matchCandidate(match, cwd), canonicalBase);
}

// These checks are deliberately conservative for brace syntax. A standalone
// `..` between braces/commas/slashes is an alternative path component even
// when the raw token scan would miss it. The permission-gate performs full
// brace expansion for its user-facing validation; doing the same conservative
// check here also protects direct globFiles callers.
function patternHasParentTraversal(pattern: string): boolean {
  return (
    pattern.split(/[\\/]+/).includes("..") ||
    pattern.split(/[\\/,{}]+/).includes("..")
  );
}

function patternHasAbsoluteAlternative(pattern: string): boolean {
  if (isAbsolute(pattern)) return true;
  // An absolute alternative starts immediately after an opening brace or a
  // top-level comma. This may be conservative for braces embedded in a
  // filename, which is preferable to allowing an absolute match through.
  return /(?:^|[{,])(?:[\\/]|[A-Za-z]:[\\/])/.test(pattern);
}

export async function globFiles(
  pattern: string,
  opts: GlobOptions = {},
): Promise<GlobOutcome> {
  if (patternHasParentTraversal(pattern)) {
    throw new Error(`pattern escapes base: ${pattern}`);
  }
  if (patternHasAbsoluteAlternative(pattern)) {
    throw new Error(`absolute pattern ignores base: ${pattern}`);
  }

  const maxScan = normalizeMaxScan(opts.maxScan);
  const maxMatches = normalizeMaxMatches(opts.maxMatches);
  const heavy = opts.heavyDirs ?? DEFAULT_HEAVY_DIRS;
  const base = normalizeGlobBase(opts.base || ".", opts.cwd);
  const baseIdentity = await captureBaseIdentity(base);

  const matches: string[] = [];
  let scanned = 0;
  let scanTruncated = false;
  let matchTruncated = false;

  // Called for every entry the walk visits (files AND directories). Pruning a
  // directory here stops descent into it. Also our scan meter: once the budget
  // is spent, exclude everything so fs.glob stops adding work and ends.
  const exclude = (entry: unknown): boolean => {
    scanned++;
    if (scanned > maxScan) {
      scanTruncated = true;
      return true;
    }
    const name =
      typeof entry === "string"
        ? entry
        : String((entry as { name?: string })?.name ?? entry);
    return name.split(/[\\/]/).some((seg) => heavy.has(seg));
  };

  // `exclude` as a predicate isn't in every @types/node version's fs.glob
  // signature, but it's supported at runtime (Node 22+); cast to pass it through.
  for await (const m of fsGlob(pattern, {
    cwd: base,
    exclude,
  } as Parameters<typeof fsGlob>[1])) {
    const matched = String(m);
    // Do not path.join/resolve here: a raw `link/..` match must reach realpath
    // in kernel order. Absolute fs.glob results are already absolute and must
    // not be prefixed with base a second time.
    const candidate = isAbsolute(matched) ? matched : `${base}${sep}${matched}`;
    try {
      // Discovery opens every match too, so hard links and non-regular files
      // cannot slip through the later findRead open. Directory entries are
      // not file results and are skipped after their descriptor is checked.
      await validateContainedFile(candidate, baseIdentity);
    } catch (error) {
      if (error instanceof NonRegularFileError) continue;
      throw error;
    }

    // Check the zero bound before pushing. This also makes maxMatches=0 and
    // negative normalized bounds return no files instead of one accidental
    // match. Reaching the cap marks the walk as truncated, preserving the
    // existing outcome contract.
    if (matches.length >= maxMatches) {
      matchTruncated = true;
      break;
    }
    matches.push(candidate);
    if (matches.length >= maxMatches) {
      matchTruncated = true;
      break;
    }
  }

  matches.sort();
  return {
    matches,
    scanned,
    scanTruncated,
    matchTruncated,
    base: baseIdentity,
  };
}

/** Render a globFiles outcome as the tool's text output, with a one-line note
 *  when results were cut short so the model knows to narrow its search. */
export function renderGlobOutcome(
  o: GlobOutcomeRenderInput,
  maxScan = DEFAULT_MAX_SCAN,
  maxMatches = DEFAULT_MAX_MATCHES,
): string {
  const scanCap = normalizeMaxScan(maxScan);
  const matchCap = normalizeMaxMatches(maxMatches);
  if (o.matches.length === 0) {
    const scanNote = `search stopped after scanning ${scanCap} entries — narrow the base path; build/dependency/cache dirs are skipped automatically`;
    if (o.matchTruncated) {
      const notes = [
        `stopped at ${matchCap} matches — increase maxMatches to return them`,
      ];
      if (o.scanTruncated) notes.push(scanNote);
      return `No files matched\n… (${notes.join("; ")})`;
    }
    return o.scanTruncated
      ? `No files matched (${scanNote}).`
      : "No files matched";
  }
  let text = o.matches.join("\n");
  if (o.matchTruncated) {
    text += `\n… (stopped at ${matchCap} matches — narrow the pattern for the rest)`;
  }
  if (o.scanTruncated) {
    text += `\n… (search stopped after scanning ${scanCap} entries — results may be incomplete; narrow the base path)`;
  }
  return text;
}
