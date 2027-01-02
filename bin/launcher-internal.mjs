// Internal helper functions extracted from little-coder.mjs for testability.
// The launcher runs top-level code on import (preflight, FS access, await),
// so we isolate these pure helpers into their own module.

import { existsSync, readFileSync, realpathSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import {
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
  win32,
} from "node:path";
import { updateSettingsFile } from "../.pi/extensions/_shared/settings-write.mjs";
import { resolveExtensionEntry as resolveSharedExtensionEntry } from "../.pi/extensions/_shared/delegation/runner-cli.js";

// Re-exported for the launcher's pi-better-openai.json stamp (step 8), which
// writes the same way as settings.json: locked + atomic + malformed-refusal.
export { updateSettingsFile };

// Package root resolved from the launcher's own position.
// Importers from tests will override this; the real launcher sets it before importing.
/** @type {string | null} */
let _pkgRoot = null;

/** @param {string | null} root - Override the package root (used by the launcher) */
export function setPkgRoot(root) {
  _pkgRoot = root;
}

/**
 * @param {string} path
 * @returns {any} Dynamic value produced by JSON.parse.
 */
export function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf-8"));
  } catch {
    return null;
  }
}

/** @param {string} value */
function hasParentSegment(value) {
  return value.split(/[\\/]/).includes("..");
}

/** @param {string} value */
function isAbsoluteResource(value) {
  return (
    isAbsolute(value) ||
    win32.isAbsolute(value) ||
    value.startsWith("/") ||
    value.startsWith("\\")
  );
}

/**
 * @param {string} root
 * @param {string} candidate
 */
function isInside(root, candidate) {
  const rel = relative(root, candidate);
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
  );
}

/** @param {string} path @returns {string} */
function realRoot(path) {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/**
 * Return the canonical path only when the existing target stays in root.
 * @param {string} candidate
 * @param {string} root
 * @returns {string | null}
 */
function containedExistingPath(candidate, root) {
  try {
    if (!existsSync(candidate)) return null;
    const rootReal = realpathSync(root);
    const candidateReal = realpathSync(candidate);
    return isInside(rootReal, candidateReal) ? candidateReal : null;
  } catch {
    return null;
  }
}

/**
 * Shared with the subagent CLI so inherited directory entries use the same
 * package-boundary and index/package.json.main rules.
 * @param {string} resourcePath
 * @param {string} [packageRoot]
 * @returns {string | null}
 */
export function resolveExtensionEntry(resourcePath, packageRoot) {
  return resolveSharedExtensionEntry(resourcePath, packageRoot);
}

/**
 * @param {string[]} args
 * @param {string} flag
 * @param {string} baseDir
 * @param {unknown} resources
 */
export function addPiResources(args, flag, baseDir, resources) {
  if (!Array.isArray(resources)) return;
  const baseReal = realRoot(baseDir);
  for (const resource of resources) {
    if (typeof resource !== "string" || resource.length === 0) continue;
    const requestedPath = isAbsoluteResource(resource)
      ? resource
      : resolve(baseReal, resource);
    if (isAbsoluteResource(resource) || hasParentSegment(resource)) {
      console.warn(
        `little-coder: skipping missing ${flag.slice(2)} resource ${requestedPath}`,
      );
      continue;
    }
    const containedPath = resolve(baseReal, resource);
    if (!isInside(baseReal, containedPath)) {
      console.warn(
        `little-coder: skipping missing ${flag.slice(2)} resource ${containedPath}`,
      );
      continue;
    }
    // Directory-entry resolution (index.ts/package.json main/...) is the
    // extension path used by bundled pi manifests.
    const resolvedPath = resolveExtensionEntry(containedPath, baseReal);
    if (!resolvedPath || !existsSync(resolvedPath)) {
      console.warn(
        `little-coder: skipping missing ${flag.slice(2)} resource ${requestedPath}`,
      );
      continue;
    }
    args.push(flag, resolvedPath);
  }
}

/**
 * @param {Record<string, any> | null | undefined} pkgJson
 * @param {{subagentMode?: boolean}} [opts]
 * @returns {string[]}
 */
export function bundledPackageArgs(pkgJson, opts = {}) {
  const { subagentMode = false } = opts;
  /** @type {string[]} */
  const args = [];
  const packageNames = Array.isArray(pkgJson?.littleCoder?.packages)
    ? pkgJson.littleCoder.packages
    : [];

  const pkgRoot = _pkgRoot;
  if (!pkgRoot) {
    throw new Error(
      "bundledPackageArgs requires setPkgRoot() to be called first",
    );
  }

  const pkgRootReal = realRoot(pkgRoot);
  for (const packageName of packageNames) {
    if (typeof packageName !== "string" || packageName.length === 0) continue;
    if (
      isAbsoluteResource(packageName) ||
      hasParentSegment(packageName) ||
      packageName.includes("\\")
    ) {
      continue;
    }
    if (subagentMode && packageName === "pi-ask-user") continue;
    const pkgJsonPath = join(
      pkgRootReal,
      "node_modules",
      ...packageName.split("/"),
      "package.json",
    );
    const depRoot = dirname(pkgJsonPath);
    const canonicalPkgJson = containedExistingPath(
      pkgJsonPath,
      realRoot(depRoot),
    );
    const depPkgJson = canonicalPkgJson ? readJson(canonicalPkgJson) : null;
    if (!canonicalPkgJson || !depPkgJson) {
      // Missing/corrupt package.json for a declared bundled package. This
      // used to be a silent skip; with the vendored planner load-bearing
      // through the postinstall symlink (node_modules/@plannotator/pi-extension
      // -> vendor/plannotator), a planner that silently vanished from the
      // launch args is exactly what must NOT go unannounced.
      console.warn(
        `little-coder: bundled package ${packageName} not found under node_modules — skipping (run npm install / postinstall?)`,
      );
      continue;
    }
    const manifest = depPkgJson.pi;
    if (!manifest || typeof manifest !== "object") continue;
    addPiResources(
      args,
      "--extension",
      dirname(canonicalPkgJson),
      manifest.extensions,
    );
  }

  return args;
}

// ---- Global settings stamp protocol (shared by both launchers) --------
// Extracted from bin/little-coder.mjs (step 8) and bin/little-coder-bolt.mjs
// (step 6), which previously carried byte-identical copies of it:
//   1. <agentDir>/settings.json                     — quietStartup=true plus
//      lastChangelogVersion=<version> (only when `version` is non-empty);
//   2. <agentDir>/extensions/pi-better-openai.json  — footer.mode="off".
// Both writes go through updateSettingsFile above (locked + atomic +
// malformed-refusal — a corrupt file is never clobbered). `label`
// ("little-coder" / "little-coder-bolt") prefixes the refusal console.error
// line so each launcher names itself — the rendered messages are
// byte-identical to the pre-extraction per-launcher strings.

/**
 * Resolve pi's agent dir for one runtime.
 *
 * An explicitly supplied PI_CODING_AGENT_DIR always wins (with `~` /
 * `~/...` expansion). Without it, Node and Bolt both use the traditional
 * ~/.pi/agent location, so they share sessions, settings, and caches by default.
 *
 * @param {{ runtime?: "node" | "bolt" }} [options]
 * @returns {string}
 */
export function resolveAgentDir({ runtime = "node" } = {}) {
  const agentDirEnv = process.env.PI_CODING_AGENT_DIR;
  if (agentDirEnv && agentDirEnv.trim().length > 0) {
    return agentDirEnv === "~"
      ? homedir()
      : agentDirEnv.startsWith("~/")
        ? homedir() + agentDirEnv.slice(1)
        : agentDirEnv;
  }
  // Keep the runtime option for launcher compatibility; both runtimes share
  // the regular Pi agent directory unless the caller supplies an override.
  void runtime;
  return join(homedir(), ".pi", "agent");
}

/**
 * Stamp pi's global settings, best-effort: write failures (refusal, lock
 * exhaustion, read-only HOME) are logged with the `label` prefix and never
 * throw into the caller's spawn path.
 *
 * `version` (the launcher's bundled/built-on pi version) is stamped into
 * `lastChangelogVersion` only when non-empty. Both stamps are no-ops when
 * already current on disk (pre-read guard); the write itself re-reads under
 * the lock and applies the idempotent mutations to that fresh doc, so a
 * concurrent writer's change is not clobbered.
 */
/**
 * @param {{agentDir: string, version?: string, label: string}} options
 */
export async function stampGlobalSettings({ agentDir, version, label }) {
  await mkdir(agentDir, { recursive: true });
  const settingsPath = join(agentDir, "settings.json");
  // Pre-read: used ONLY to compute the no-op guard (skip a pointless lock +
  // write when the stamps are already current). The actual write re-reads
  // under the lock and applies the idempotent mutations to that fresh doc.
  // A malformed file makes the guard unknown (→ attempt the write); the
  // shared writer re-reads under the lock, REFUSES the malformed file
  // (never clobbers it), and the refusal below names the full path.
  /** @type {Record<string, any> | null} */
  let globalSettings = null; // null = missing file / malformed / non-object
  if (existsSync(settingsPath)) {
    try {
      const parsed = JSON.parse(readFileSync(settingsPath, "utf-8"));
      if (parsed && typeof parsed === "object") {
        globalSettings = parsed;
      }
    } catch {
      // corrupted JSON or non-object root: guard unknown, force the write
    }
  }
  const mutated =
    !globalSettings ||
    globalSettings.quietStartup !== true ||
    (version && globalSettings.lastChangelogVersion !== version);
  if (mutated) {
    // Async: the shared writer's ELOCKED retry loop must not
    // busy-wait the event loop. Best-effort — a refusal leaves the file
    // untouched and startup continues.
    const result = await updateSettingsFile(settingsPath, (doc) => {
      doc.quietStartup = true;
      if (version) {
        doc.lastChangelogVersion = version;
      }
    });
    if (!result.ok) {
      // Write-only refusal: the corrupt/locked file is left untouched and
      // startup continues. The writer's message is basename-only (it serves
      // any settings file), so name the full path here.
      console.error(
        `${label}: ${settingsPath} — ${result.error} (file left ` +
          `untouched). Fix it manually.`,
      );
    }
  }

  const extensionsDir = join(agentDir, "extensions");
  await mkdir(extensionsDir, { recursive: true });
  const betterOpenAIConfigPath = join(extensionsDir, "pi-better-openai.json");
  // Pre-read: no-op guard only (skip the write when footer.mode is already
  // off). A malformed file makes the guard unknown (→ attempt the write);
  // the shared writer re-reads under the lock and REFUSES a malformed file
  // (never clobbers it) — same protocol as settings.json.
  /** @type {Record<string, any> | null} */
  let betterOpenAIConfig = null; // null = missing file / malformed / non-object
  if (existsSync(betterOpenAIConfigPath)) {
    try {
      const parsed = JSON.parse(readFileSync(betterOpenAIConfigPath, "utf-8"));
      if (parsed && typeof parsed === "object") {
        betterOpenAIConfig = parsed;
      }
    } catch {
      // corrupted JSON or non-object root: guard unknown, force the write
    }
  }
  const footerConfig =
    betterOpenAIConfig?.footer && typeof betterOpenAIConfig.footer === "object"
      ? betterOpenAIConfig.footer
      : {};
  if (!betterOpenAIConfig || footerConfig.mode !== "off") {
    const result = await updateSettingsFile(betterOpenAIConfigPath, (doc) => {
      const footer =
        doc.footer && typeof doc.footer === "object" ? doc.footer : {};
      if (footer.mode !== "off") doc.footer = { ...footer, mode: "off" };
    });
    if (!result.ok) {
      // Write-only refusal: the corrupt/locked file is left untouched and
      // startup continues. The writer's message is basename-only (it serves
      // any settings file), so name the full path here.
      console.error(
        `${label}: ${betterOpenAIConfigPath} — ${result.error} (file left ` +
          `untouched). Fix it manually.`,
      );
    }
  }
}
