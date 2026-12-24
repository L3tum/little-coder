// Internal helper functions extracted from little-coder.mjs for testability.
// The launcher runs top-level code on import (preflight, FS access, await),
// so we isolate these pure helpers into their own module.

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { updateSettingsFile } from "../.pi/extensions/_shared/settings-write.mjs";

// Re-exported for the launcher's pi-better-openai.json stamp (step 8), which
// writes the same way as settings.json: locked + atomic + malformed-refusal.
export { updateSettingsFile };

// Package root resolved from the launcher's own position.
// Importers from tests will override this; the real launcher sets it before importing.
let _pkgRoot = null;

/** @param {string} root - Override the package root (used by the launcher) */
export function setPkgRoot(root) {
  _pkgRoot = root;
}

export function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf-8"));
  } catch {
    return null;
  }
}

export function resolveExtensionEntry(resourcePath) {
  if (!existsSync(resourcePath)) return null;
  try {
    if (!statSync(resourcePath).isDirectory()) return resourcePath;
    for (const name of ["index.ts", "index.js", "index.mjs", "index.cjs"]) {
      const candidate = join(resourcePath, name);
      if (existsSync(candidate)) return candidate;
    }
    const pkg = readJson(join(resourcePath, "package.json"));
    if (typeof pkg?.main === "string") {
      const mainPath = resolve(resourcePath, pkg.main);
      if (existsSync(mainPath)) return mainPath;
    }
    const codeFiles = readdirSync(resourcePath)
      .filter((name) => /\.(?:[cm]?js|ts)$/.test(name))
      .filter((name) => !name.endsWith(".d.ts"))
      .sort();
    if (codeFiles.length === 1) return join(resourcePath, codeFiles[0]);
  } catch {
    return null;
  }
  return resourcePath;
}

export function addPiResources(args, flag, baseDir, resources) {
  if (!Array.isArray(resources)) return;
  for (const resource of resources) {
    if (typeof resource !== "string" || resource.length === 0) continue;
    const requestedPath = resolve(baseDir, resource);
    // Directory-entry resolution (index.ts/package.json main/...) is only
    // meaningful for --extension: a future --prompt-template/--theme caller
    // must receive the exact file path it asked for, not a resolved entry.
    const resolvedPath =
      flag === "--extension"
        ? resolveExtensionEntry(requestedPath)
        : requestedPath;
    if (!resolvedPath || !existsSync(resolvedPath)) {
      console.warn(
        `little-coder: skipping missing ${flag.slice(2)} resource ${requestedPath}`,
      );
      continue;
    }
    args.push(flag, resolvedPath);
  }
}

export function bundledPackageArgs(pkgJson, opts = {}) {
  const { subagentMode = false } = opts;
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

  for (const packageName of packageNames) {
    if (typeof packageName !== "string" || packageName.length === 0) continue;
    if (subagentMode && packageName === "pi-ask-user") continue;
    const pkgJsonPath = join(
      pkgRoot,
      "node_modules",
      ...packageName.split("/"),
      "package.json",
    );
    const depPkgJson = readJson(pkgJsonPath);
    if (!depPkgJson) {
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
    const depRoot = dirname(pkgJsonPath);
    addPiResources(args, "--extension", depRoot, manifest.extensions);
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
 * Resolve pi's agent dir: PI_CODING_AGENT_DIR (with `~` / `~/...` expansion)
 * or the default ~/.pi/agent.
 */
export function resolveAgentDir() {
  const agentDirEnv = process.env.PI_CODING_AGENT_DIR;
  if (agentDirEnv && agentDirEnv.trim().length > 0) {
    return agentDirEnv === "~"
      ? homedir()
      : agentDirEnv.startsWith("~/")
        ? homedir() + agentDirEnv.slice(1)
        : agentDirEnv;
  }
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
export async function stampGlobalSettings({ agentDir, version, label }) {
  await mkdir(agentDir, { recursive: true });
  const settingsPath = join(agentDir, "settings.json");
  // Pre-read: used ONLY to compute the no-op guard (skip a pointless lock +
  // write when the stamps are already current). The actual write re-reads
  // under the lock and applies the idempotent mutations to that fresh doc.
  // A malformed file makes the guard unknown (→ attempt the write); the
  // shared writer re-reads under the lock, REFUSES the malformed file
  // (never clobbers it), and the refusal below names the full path.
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
