/**
 * Helpers for inheriting selected parent CLI flags in child subagent processes.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/**
 * @typedef {{allowPackageSource?: boolean, alwaysResolveRelative?: boolean, extensionResource?: boolean}} ResolvePathOptions
 * @typedef {{extensionArgs: string[], alwaysProxy: string[], fallbackModel?: string, fallbackThinking?: string, fallbackTools?: string, fallbackNoTools: boolean, fallbackSystemPrompt?: string}} InheritedCliArgs
 */

/** @param {string} value */
function looksLikeExplicitRelativePath(value) {
  return (
    value.startsWith("./") ||
    value.startsWith("../") ||
    value.startsWith(".\\") ||
    value.startsWith("..\\")
  );
}

/** @param {string} value */
function hasParentSegment(value) {
  return value.split(/[\\/]/).includes("..");
}

/**
 * @param {string} root
 * @param {string} candidate
 */
function isInside(root, candidate) {
  const rel = path.relative(root, candidate);
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
  );
}

/** @param {string} filePath @returns {string | null} */
function findPackageRoot(filePath) {
  /** @type {string} */
  let current;
  try {
    current =
      fs.existsSync(filePath) && fs.statSync(filePath).isDirectory()
        ? filePath
        : path.dirname(filePath);
  } catch {
    current = path.dirname(filePath);
  }
  for (;;) {
    try {
      if (fs.existsSync(path.join(current, "package.json"))) return current;
    } catch {
      return null;
    }
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

/** @param {string} value */
function isAbsoluteResource(value) {
  return (
    path.isAbsolute(value) ||
    path.win32.isAbsolute(value) ||
    value.startsWith("/") ||
    value.startsWith("\\")
  );
}

/**
 * @param {string} candidate
 * @param {string} root
 * @returns {string | null}
 */
function containedExistingResourcePath(candidate, root) {
  try {
    if (!fs.existsSync(candidate)) return null;
    const rootReal = fs.realpathSync(root);
    const candidateReal = fs.realpathSync(candidate);
    return isInside(rootReal, candidateReal) ? candidateReal : null;
  } catch {
    return null;
  }
}

/** @param {string} filePath @returns {{main?: unknown} | null} */
function readJsonResource(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

/**
 * Resolve an extension file or directory entry without allowing a manifest
 * or symlink to escape its declaring package. When packageRoot is omitted,
 * a directory is its own boundary and a file uses its parent.
 */
/**
 * @param {string} resourcePath
 * @param {string} [packageRoot]
 * @returns {string | null}
 */
export function resolveExtensionEntry(resourcePath, packageRoot) {
  try {
    if (!fs.existsSync(resourcePath)) return null;
    const root =
      packageRoot ??
      (fs.statSync(resourcePath).isDirectory()
        ? resourcePath
        : path.dirname(resourcePath));
    const rootReal = fs.realpathSync(root);
    const resourceReal = containedExistingResourcePath(resourcePath, rootReal);
    if (!resourceReal) return null;
    if (!fs.statSync(resourceReal).isDirectory()) return resourceReal;

    const resourceDir = resourceReal;
    let rejectedEntry = false;
    for (const name of ["index.ts", "index.js", "index.mjs", "index.cjs"]) {
      const candidate = path.join(resourceDir, name);
      if (!fs.existsSync(candidate)) continue;
      const canonical = containedExistingResourcePath(candidate, rootReal);
      if (canonical && fs.statSync(canonical).isFile()) return canonical;
      rejectedEntry = true;
    }

    const pkgPath = path.join(resourceDir, "package.json");
    if (fs.existsSync(pkgPath)) {
      const canonicalPkg = containedExistingResourcePath(pkgPath, rootReal);
      if (!canonicalPkg) {
        rejectedEntry = true;
      } else {
        const pkg = readJsonResource(canonicalPkg);
        if (typeof pkg?.main === "string") {
          if (
            pkg.main.length === 0 ||
            isAbsoluteResource(pkg.main) ||
            hasParentSegment(pkg.main)
          ) {
            return null;
          }
          const mainPath = path.resolve(resourceDir, pkg.main);
          if (fs.existsSync(mainPath)) {
            const canonicalMain = containedExistingResourcePath(
              mainPath,
              rootReal,
            );
            if (!canonicalMain || !fs.statSync(canonicalMain).isFile()) {
              return null;
            }
            return canonicalMain;
          }
        }
      }
    }

    const codeFiles = fs
      .readdirSync(resourceDir)
      .filter((name) => /\.(?:[cm]?js|ts)$/.test(name))
      .filter((name) => !name.endsWith(".d.ts"))
      .sort();
    /** @type {string[]} */
    const safeCodeFiles = [];
    for (const name of codeFiles) {
      const candidate = path.join(resourceDir, name);
      const canonical = containedExistingResourcePath(candidate, rootReal);
      if (canonical && fs.statSync(canonical).isFile()) {
        safeCodeFiles.push(canonical);
      } else {
        rejectedEntry = true;
      }
    }
    if (safeCodeFiles.length === 1) return safeCodeFiles[0];
    if (rejectedEntry) return null;
    return resourceDir;
  } catch {
    return null;
  }
}

/**
 * Canonicalize an inherited extension path without changing package-source
 * specifiers. Absolute paths remain supported for launcher-generated argv;
 * relative parent escapes are refused when the cwd declares a package.
 */
/**
 * @param {string} requestedPath
 * @param {string} originalValue
 * @returns {string | null}
 */
function canonicalExtensionPath(requestedPath, originalValue) {
  const absolute = path.resolve(requestedPath);
  let canonical;
  try {
    canonical = fs.realpathSync(absolute);
  } catch {
    canonical = absolute;
  }

  if (!path.isAbsolute(originalValue) && hasParentSegment(originalValue)) {
    // A relative parent segment is never a contained package resource, even
    // when normalization would happen to land back inside the package.
    if (findPackageRoot(process.cwd())) return null;
  }

  const declaringRoot = findPackageRoot(absolute);
  if (declaringRoot) {
    try {
      if (!isInside(fs.realpathSync(declaringRoot), canonical)) return null;
    } catch {
      return null;
    }
  }
  if (fs.existsSync(absolute)) {
    // The root fallback is intentionally permissive only when no declaring
    // package can be identified; explicit package roots remain strict.
    return resolveExtensionEntry(
      absolute,
      declaringRoot ?? path.parse(absolute).root,
    );
  }
  return canonical;
}

/**
 * @param {string} value
 * @param {ResolvePathOptions} [options]
 * @returns {string | null}
 */
function resolvePathArg(value, options = {}) {
  const {
    allowPackageSource = false,
    alwaysResolveRelative = false,
    extensionResource = false,
  } = options;
  if (!value) return value;
  if (
    allowPackageSource &&
    (value.startsWith("npm:") || value.startsWith("git:"))
  )
    return value;
  if (value.startsWith("~/")) value = path.join(os.homedir(), value.slice(2));
  /** @param {string} resolved */
  const finishResolved = (resolved) =>
    extensionResource ? canonicalExtensionPath(resolved, value) : resolved;
  if (path.isAbsolute(value)) return finishResolved(value);

  const resolved = path.resolve(process.cwd(), value);
  if (
    alwaysResolveRelative ||
    looksLikeExplicitRelativePath(value) ||
    path.extname(value) !== "" ||
    fs.existsSync(resolved)
  ) {
    return finishResolved(resolved);
  }
  return value;
}

/**
 * Parse process.argv into groups used for child pi invocations.
 *
 * - extensionArgs: forwarded with path resolution
 * - alwaysProxy: forwarded verbatim to every child
 * - fallbackModel/thinking/tools: used only when the agent file does not set them
 * - fallbackSystemPrompt: the parent's --system-prompt value (last occurrence
 *   wins, matching pi's parse semantics). Captured so the subagent runner can
 *   apply the SAME base-vs-project AGENTS.md dedupe the top-level launcher
 *   uses (bin/little-coder.mjs). --append-system-prompt is intentionally NOT
 *   captured/proxied: the runner composes each child's appends itself (the
 *   child's project AGENTS.md + the per-agent prompt, per delegation mode).
 */
/** @param {string[]} argv @returns {InheritedCliArgs} */
export function parseInheritedCliArgs(argv) {
  /** @type {string[]} */
  const extensionArgs = [];
  /** @type {string[]} */
  const alwaysProxy = [];
  /** @type {string | undefined} */
  let fallbackModel;
  /** @type {string | undefined} */
  let fallbackThinking;
  /** @type {string | undefined} */
  let fallbackTools;
  let fallbackNoTools = false;
  /** @type {string | undefined} */
  let fallbackSystemPrompt;

  let i = 2; // skip executable + script name
  while (i < argv.length) {
    const raw = argv[i];
    // Everything after -- is prompt text, not parent CLI configuration. The
    // child supplies its own -p task, so do not proxy the delimiter or any
    // flag-looking prompt tokens into its argv before that task.
    if (raw === "--") break;
    if (!raw.startsWith("-")) {
      i++;
      continue;
    }

    const eqIdx = raw.indexOf("=");
    const flagName = eqIdx !== -1 ? raw.slice(0, eqIdx) : raw;
    const inlineValue = eqIdx !== -1 ? raw.slice(eqIdx + 1) : undefined;

    const nextToken = argv[i + 1];
    const nextIsValue = nextToken !== undefined && !nextToken.startsWith("-");

    /** @returns {[string | undefined, number]} */
    const getValue = () => {
      if (inlineValue !== undefined) return [inlineValue, 1];
      if (nextIsValue) return [nextToken, 2];
      return [undefined, 1];
    };

    if (
      [
        "--mode",
        "--session",
        "--append-system-prompt",
        "--export",
        "--subagent-max-depth",
      ].includes(flagName)
    ) {
      const [, skip] = getValue();
      i += skip;
      continue;
    }

    if (["--subagent-prevent-cycles", "--list-models"].includes(flagName)) {
      const [, skip] = getValue();
      i += skip;
      continue;
    }

    if (
      [
        "--print",
        "-p",
        "--no-session",
        "--continue",
        "-c",
        "--resume",
        "-r",
        "--offline",
        "--help",
        "-h",
        "--version",
        "-v",
        "--no-subagent-prevent-cycles",
      ].includes(flagName)
    ) {
      i++;
      continue;
    }

    if (flagName === "--no-extensions" || flagName === "-ne") {
      extensionArgs.push(flagName);
      i++;
      continue;
    }

    if (flagName === "--extension" || flagName === "-e") {
      const [value, skip] = getValue();
      if (value !== undefined) {
        const resolved = resolvePathArg(value, {
          allowPackageSource: true,
          extensionResource: true,
        });
        if (resolved !== null) extensionArgs.push(flagName, resolved);
      }
      i += skip;
      continue;
    }

    if (["--skill", "--prompt-template", "--theme"].includes(flagName)) {
      const [value, skip] = getValue();
      if (value !== undefined) {
        const resolved = resolvePathArg(value);
        if (resolved !== null) alwaysProxy.push(flagName, resolved);
      }
      i += skip;
      continue;
    }

    if (flagName === "--session-dir") {
      const [value, skip] = getValue();
      if (value !== undefined) {
        const resolved = resolvePathArg(value, {
          alwaysResolveRelative: true,
        });
        if (resolved !== null) alwaysProxy.push(flagName, resolved);
      }
      i += skip;
      continue;
    }

    if (
      ["--provider", "--api-key", "--system-prompt", "--models"].includes(
        flagName,
      )
    ) {
      const [value, skip] = getValue();
      if (value !== undefined) alwaysProxy.push(flagName, value);
      if (flagName === "--system-prompt" && value !== undefined) {
        // pi keeps the LAST --system-prompt occurrence, so the dedupe base
        // must be the last one too (an earlier push stays proxied; pi there
        // applies last-wins as well).
        fallbackSystemPrompt = value;
      }
      i += skip;
      continue;
    }

    if (
      [
        "--no-skills",
        "-ns",
        "--no-prompt-templates",
        "-np",
        "--no-themes",
        "--verbose",
      ].includes(flagName)
    ) {
      alwaysProxy.push(flagName);
      i++;
      continue;
    }

    if (flagName === "--model") {
      const [value, skip] = getValue();
      if (value !== undefined) fallbackModel = value;
      i += skip;
      continue;
    }

    if (flagName === "--thinking") {
      const [value, skip] = getValue();
      if (value !== undefined) fallbackThinking = value;
      i += skip;
      continue;
    }

    if (flagName === "--tools" || flagName === "-t") {
      const [value, skip] = getValue();
      if (value !== undefined) fallbackTools = value;
      i += skip;
      continue;
    }

    if (flagName === "--no-tools" || flagName === "-nt") {
      fallbackNoTools = true;
      i++;
      continue;
    }

    if (inlineValue !== undefined) {
      alwaysProxy.push(flagName, inlineValue);
      i++;
      continue;
    }

    if (nextIsValue) {
      alwaysProxy.push(flagName, nextToken);
      i += 2;
      continue;
    }

    alwaysProxy.push(flagName);
    i++;
  }

  return {
    extensionArgs,
    alwaysProxy,
    fallbackModel,
    fallbackThinking,
    fallbackTools,
    fallbackNoTools,
    fallbackSystemPrompt,
  };
}
