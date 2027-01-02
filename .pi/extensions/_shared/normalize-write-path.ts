import { realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, parse, sep } from "node:path";
import { canonicalizeAbsolutePath } from "./atomic-write.mjs";

// Shared write-path normalization (extracted from write-guard so its
// consumers — write-guard itself, permission-gate, and session-delete —
// couple to one explicit module instead of reaching across extensions.)
//
// NOTE: this dir intentionally has no `index.ts`, so the launcher's
// extension auto-discovery skips it — it is a library, not an extension.

export interface NormalizedWritePath {
  path: string;
  rewrittenFrom?: string;
}

interface PreparedPath {
  raw: string;
  cwdRaw: string;
  rewrittenFrom?: string;
}

function errorCode(error: unknown): string | undefined {
  return error && typeof error === "object" && "code" in error
    ? String((error as NodeJS.ErrnoException).code)
    : undefined;
}

function isMissingError(error: unknown): boolean {
  const code = errorCode(error);
  return code === "ENOENT" || code === "ENOTDIR";
}

function resolutionError(raw: string, cause?: unknown): Error {
  const error = new Error(`cannot resolve write path: ${raw}`);
  if (cause !== undefined) (error as Error & { cause?: unknown }).cause = cause;
  return error;
}

/** Split without path.resolve/join erasing raw `..` components. */
function pathParts(value: string): { root: string; components: string[] } {
  const root = parse(value).root;
  const separator = sep === "\\" ? /[\\/]+/ : /\/+/;
  return {
    root,
    components: value
      .slice(root.length)
      .split(separator)
      .filter((component) => component.length > 0),
  };
}

/** Append one raw component without allowing path.join to collapse `..`. */
function appendRaw(parent: string, component: string): string {
  if (parent.length === 0) return component;
  return parent.endsWith(sep)
    ? `${parent}${component}`
    : `${parent}${sep}${component}`;
}

function absoluteCwd(cwd: string): string {
  const base = cwd || process.cwd();
  return isAbsolute(base) ? base : appendRaw(process.cwd(), base);
}

/** Expand only the home forms handled by the historical write guard. */
function expandTilde(raw: string): string {
  if (raw === "~") return homedir();
  if (raw.startsWith("~/")) return `${homedir()}${sep}${raw.slice(2)}`;
  return raw;
}

function preparePath(inputPath: string, cwd: string): PreparedPath {
  if (typeof inputPath !== "string")
    throw new TypeError("path must be a string");
  const cwdRaw = absoluteCwd(cwd);
  let rawInput = inputPath;
  let rewrittenFrom: string | undefined;

  // Keep the historical root-anchored bare-filename rewrite. Everything else
  // stays raw until the component-wise canonicalizer has seen its `..` items.
  if (/^\/[^/]+$/.test(inputPath)) {
    rewrittenFrom = inputPath;
    rawInput = inputPath.slice(1);
  }

  const homeRelative = rawInput === "~" || rawInput.startsWith("~/");
  let raw =
    isAbsolute(rawInput) || homeRelative
      ? rawInput
      : rawInput.length === 0
        ? cwdRaw
        : appendRaw(cwdRaw, rawInput);
  raw = expandTilde(raw);
  if (!isAbsolute(raw)) raw = appendRaw(cwdRaw, raw);
  return { raw, cwdRaw, rewrittenFrom };
}

function hasTrailingSeparator(value: string): boolean {
  const root = parse(value).root;
  if (value.length <= root.length) return false;
  return value.endsWith(sep) || (sep === "\\" && value.endsWith("/"));
}

function isCwdPrefix(prefix: string, cwdRaw: string): boolean {
  if (prefix === cwdRaw) return true;
  const base = cwdRaw.endsWith(sep) ? cwdRaw : `${cwdRaw}${sep}`;
  if (prefix === base) return true;
  if (!prefix.startsWith(base)) return false;
  const rest = prefix.slice(base.length);
  return rest
    .split(sep === "\\" ? /[\\/]+/ : /\/+/)
    .every((component) => component === "" || component === ".");
}

function realpath(path: string): string {
  const nativeRealpath = realpathSync.native;
  return typeof nativeRealpath === "function"
    ? nativeRealpath(path)
    : realpathSync(path);
}

/**
 * A missing ordinary component followed by `.` or `..` is not a lexical
 * no-op: the kernel cannot resolve that component. Check every raw prefix
 * before a dot component with realpath, after following any preceding
 * symlinks. The cwd itself is
 * allowed to be a not-yet-existing lexical base for compatibility with
 * callers that normalize prospective workspace paths.
 */
function assertResolvableDotComponents(raw: string, cwdRaw: string): void {
  const { root, components } = pathParts(raw);
  let prefix = root;
  for (const component of components) {
    if (component === ".." || component === ".") {
      if (prefix !== root && !isCwdPrefix(prefix, cwdRaw)) {
        let resolved: string;
        try {
          resolved = realpath(prefix);
        } catch (error) {
          throw resolutionError(raw, error);
        }
        let st;
        try {
          st = statSync(resolved);
        } catch (error) {
          throw resolutionError(raw, error);
        }
        if (!st.isDirectory()) throw resolutionError(raw);
      }
    }
    prefix = appendRaw(prefix, component);
  }
}

function canonicalResult(raw: string): string {
  const result = canonicalizeAbsolutePath(raw);
  if (result.invalid || result.dangling) throw resolutionError(raw);
  return result.path;
}

function canonicalRaw(raw: string, cwdRaw: string): string {
  assertResolvableDotComponents(raw, cwdRaw);
  return canonicalResult(raw);
}

function assertParentDirectory(parent: string, raw: string): void {
  let st;
  try {
    st = statSync(parent);
  } catch (error) {
    // A missing parent is a valid not-yet-created write tail. unlink will
    // still report ENOENT if a tracked deletion target disappeared.
    if (isMissingError(error)) return;
    throw resolutionError(raw, error);
  }
  if (!st.isDirectory()) throw resolutionError(raw);
}

/** Split an absolute path without resolving its final directory entry. */
function splitFinalComponent(
  raw: string,
): { parent: string; final: string } | null {
  const root = parse(raw).root;
  if (raw === root || hasTrailingSeparator(raw)) return null;
  const rest = raw.slice(root.length);
  let index = -1;
  for (let i = rest.length - 1; i >= 0; i -= 1) {
    if (rest[i] === "/" || (sep === "\\" && rest[i] === "\\")) {
      index = i;
      break;
    }
  }
  if (index < 0) return { parent: root, final: rest };
  const final = rest.slice(index + 1);
  if (!final || final === "." || final === "..") return null;
  return { parent: raw.slice(0, root.length + index + 1), final };
}

function withRewrite(
  path: string,
  prepared: PreparedPath,
): NormalizedWritePath {
  return prepared.rewrittenFrom === undefined
    ? { path }
    : { path, rewrittenFrom: prepared.rewrittenFrom };
}

/**
 * Resolve a write `path` argument to a concrete on-disk path.
 *
 * The historical `"/<single-segment>"` rewrite is retained, but relative
 * paths are no longer passed through path.join: doing so would erase `..`
 * before symlink resolution. Existing symlinked ancestors are resolved in
 * kernel order, including `link/..`. A missing component before `.` or `..`,
 * a dangling link, a non-directory component, or a trailing directory separator
 * is rejected instead of being silently redirected to another file.
 */
export function normalizeWritePath(
  inputPath: string,
  cwd: string = process.cwd(),
): NormalizedWritePath {
  const prepared = preparePath(inputPath, cwd);
  if (hasTrailingSeparator(prepared.raw)) {
    throw resolutionError(prepared.raw);
  }
  return withRewrite(canonicalRaw(prepared.raw, prepared.cwdRaw), prepared);
}

/**
 * Canonicalize the directory entry that `unlink` will remove. Parent
 * directories are realpath-resolved in kernel order, while the final ordinary
 * component is deliberately left alone: unlinking a final symlink removes the
 * link, not its target. Dot-only final components are resolved for diagnostics
 * and subsequently fail as directories in unlink.
 */
export function normalizeDeletePath(
  inputPath: string,
  cwd: string = process.cwd(),
): NormalizedWritePath {
  const prepared = preparePath(inputPath, cwd);
  if (
    prepared.raw === parse(prepared.raw).root ||
    hasTrailingSeparator(prepared.raw)
  ) {
    throw resolutionError(prepared.raw);
  }
  const split = splitFinalComponent(prepared.raw);
  if (!split) {
    return withRewrite(canonicalRaw(prepared.raw, prepared.cwdRaw), prepared);
  }
  const parent = canonicalRaw(split.parent, prepared.cwdRaw);
  assertParentDirectory(parent, prepared.raw);
  return withRewrite(join(parent, split.final), prepared);
}
