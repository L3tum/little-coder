import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { shouldAppendAgentsMd } from "../.pi/extensions/_shared/process-policy.mjs";
import {
  hasPlannotatorExtension,
  withPlanModeToolsArgv,
} from "../.pi/extensions/_shared/plannotator-tools.mjs";
import {
  checkForUpdate,
  isValidSemver,
  readCacheAllowStale,
  refreshUpdateCache,
} from "./update-check.mjs";

// ---------------------------------------------------------------------------
// Shared spawn/AGENTS.md policy
// ---------------------------------------------------------------------------
// The heap cap (LITTLE_CODER_MAX_OLD_SPACE_MB) and the base-vs-project
// AGENTS.md guard live in .pi/extensions/_shared/process-policy.mjs — a
// neutral shared module so NO extension layer imports from bin/ (the old
// runner/inspect -> bin/launcher-helpers.mjs imports were a layering
// inversion). Re-exported here so the launcher's import surface is
// unchanged.
export {
  defaultOldSpaceMb,
  heapCapArg,
  resolveMaxOldSpaceMb,
  shouldAppendAgentsMd,
} from "../.pi/extensions/_shared/process-policy.mjs";

/**
 * @deprecated Renamed to `shouldAppendAgentsMd` (the identical function,
 * same import). Kept only as a back-compat seam so out-of-tree importers
 * of the shipped `bin/` helpers keep working across the rename — the
 * launchers themselves use the new name.
 */
export { shouldAppendAgentsMd as shouldAppendSystemPrompt } from "../.pi/extensions/_shared/process-policy.mjs";

// Renders the LITTLE_CODER_TIMING=1 launcher phase line:
//   little-coder launch timing: discovery=3ms updatecheck=0ms updateprompt=0ms settings=1ms spawn=5ms total=12ms
// `marks` are PER-PHASE durations in ms (deltas between successive
// recordPhase marks, so the phases sum to ≈ total); `total` is wall
// clock from t0.
export function formatLaunchTiming(marks) {
  // NaN/undefined-safe: a missing or non-finite mark renders as 0ms instead of
  // "NaNms" (e.g. a phase that was skipped before its mark was recorded).
  const ms = (v) => `${Number.isFinite(v) ? Math.max(0, Math.round(v)) : 0}ms`;
  return (
    "little-coder launch timing: " +
    `discovery=${ms(marks.discovery)} ` +
    `updatecheck=${ms(marks.updatecheck)} ` +
    `updateprompt=${ms(marks.updateprompt)} ` +
    `settings=${ms(marks.settings)} ` +
    `spawn=${ms(marks.spawn)} ` +
    `total=${ms(marks.total)}`
  );
}

/**
 * Run the little-coder update phase shared by the Node and Pi-Bolt launchers.
 *
 * The check is cache-only on the launch critical path. A stale cache is
 * refreshed in the background for the next launch; an invalid/missing package
 * version skips the check rather than comparing against a bogus version.
 * `recordPhase` receives the same phase names as the launcher timing line.
 *
 * @param {{ pkgJson: { version?: unknown }, recordPhase: (phase: string) => void }} options
 * @returns {Promise<boolean>} true when an update completed and the launcher
 *   should exit instead of spawning pi.
 */
export async function runLauncherUpdateCheck({ pkgJson, recordPhase }) {
  if (!isValidSemver(pkgJson?.version)) {
    recordPhase("updateprompt");
    return false;
  }

  // Read once so the foreground comparison and background refresh see the
  // same snapshot. Both APIs are best-effort; a corrupt cache simply means no
  // notice for this launch.
  let cachedUpdate = null;
  try {
    cachedUpdate = readCacheAllowStale();
  } catch {
    cachedUpdate = null;
  }
  void refreshUpdateCache({ cache: cachedUpdate }); // never rejects
  const exitAfterCheck = await checkForUpdate(pkgJson.version, {
    cache: cachedUpdate,
    onDecide: () => recordPhase("updatecheck"),
  });
  if (exitAfterCheck) return true;
  recordPhase("updateprompt");
  return false;
}

/**
 * Compose the pi argv shared by the Node and Pi-Bolt launchers.
 *
 * --no-update-check is a little-coder-only flag. Both launchers strip it before
 * forwarding so pi never receives the launcher-only option.
 */
export function composeLauncherArgv({
  pkgRoot,
  rawUserArgs,
  extArgs,
  packageArgs,
  cwd = process.cwd(),
}) {
  const agentsMd = join(pkgRoot, "AGENTS.md");
  const cwdAgentsMd = join(cwd, "AGENTS.md");
  const appendCwdAgents = shouldAppendAgentsMd(agentsMd, cwdAgentsMd);

  const args = [
    "--no-context-files",
    "--no-extensions",
    ...(existsSync(agentsMd) ? ["--system-prompt", agentsMd] : []),
    ...(appendCwdAgents ? ["--append-system-prompt", cwdAgentsMd] : []),
    ...extArgs,
    ...packageArgs,
    ...rawUserArgs.filter((arg) => arg !== "--no-update-check"),
  ];
  // Pi filters extension tools against the initial allowlist. Keep the
  // planner's phase tools in that registry whenever the planner is loaded;
  // its idle phase still strips them from the active tool set.
  return hasPlannotatorExtension([...extArgs, ...packageArgs, ...rawUserArgs])
    ? withPlanModeToolsArgv(args)
    : args;
}

/**
 * Forward the parent's terminal signals to a launcher child and mirror the
 * child's exit status/signal back to the parent. The close handler removes the
 * forwarders before re-raising a signal; otherwise the still-registered handler
 * would swallow the re-raised signal and the launcher would exit 0.
 */
export function wireLauncherChild(child, { label, childName }) {
  const forwarders = new Map();
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    const forward = () => {
      try {
        child.kill(signal);
      } catch {
        // The child is already gone.
      }
    };
    forwarders.set(signal, forward);
    process.on(signal, forward);
  }

  const removeForwarders = () => {
    for (const [signal, forward] of forwarders) {
      process.removeListener(signal, forward);
    }
  };

  child.on("error", (err) => {
    console.error(`${label}: failed to start ${childName}:`, err.message);
    process.exit(1);
  });

  child.on("close", (code, signal) => {
    if (signal) {
      removeForwarders();
      process.kill(process.pid, signal);
    } else {
      process.exit(code ?? 0);
    }
  });
}

export function isBrandingExtensionPath(path) {
  return /(?:^|[/\\])\.pi[/\\]extensions[/\\]branding[/\\]index\.ts$/.test(
    path,
  );
}

/** Ralph is interactive-only; nested launcher children must not load it. */
export function isRalphLoopExtensionPath(path) {
  return /(?:^|[/\\])\.pi[/\\]extensions[/\\]ralph-loop[/\\]index\.ts$/.test(
    path,
  );
}

function canonicalInside(root, candidate) {
  try {
    const rootReal = realpathSync(root);
    const candidateReal = realpathSync(candidate);
    const rel = relative(rootReal, candidateReal);
    if (
      rel !== "" &&
      (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel))
    ) {
      return null;
    }
    return candidateReal;
  } catch {
    return null;
  }
}

export function discoverBundledExtensionArgs(
  extDir,
  { subagentMode = false, resolveExtensionEntry = (p) => p } = {},
) {
  const extArgs = [];
  if (!existsSync(extDir)) return extArgs;
  for (const name of readdirSync(extDir).sort()) {
    // Defense-in-depth: never treat `_`-prefixed entries (e.g. an accidental
    // `_shared/index.ts`) as loadable extensions — they are shared/support
    // code, not top-level extensions (auto-discovery skips them upstream too).
    if (name.startsWith("_")) continue;
    const subdir = join(extDir, name);
    try {
      const subdirReal = canonicalInside(extDir, subdir);
      if (!subdirReal || !statSync(subdirReal).isDirectory()) continue;
      const idx = canonicalInside(subdirReal, join(subdirReal, "index.ts"));
      if (!idx) continue;
      const resolved = resolveExtensionEntry(idx, subdirReal);
      const resolvedReal = resolved
        ? canonicalInside(subdirReal, resolved)
        : null;
      if (!resolvedReal) continue;
      if (
        subagentMode &&
        (isBrandingExtensionPath(resolvedReal) ||
          isRalphLoopExtensionPath(resolvedReal))
      )
        continue;
      extArgs.push("--extension", resolvedReal);
    } catch {
      // skip unreadable entries
    }
  }
  return extArgs;
}
