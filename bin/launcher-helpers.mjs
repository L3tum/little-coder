import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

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
 * launcher itself uses the new name.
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

export function applySubAgentEnv(env) {
  env.LITTLE_CODER_NO_UPDATE_CHECK = "1";
  env.PI_OFFLINE = "1";
  env.PI_SKIP_VERSION_CHECK = "1";
  env.CI = "1";
  env.LITTLE_CODER_SUBAGENT = "1";
  return env;
}

export function isBrandingExtensionPath(path) {
  return /(?:^|[/\\])\.pi[/\\]extensions[/\\]branding[/\\]index\.ts$/.test(
    path,
  );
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
    const idx = join(subdir, "index.ts");
    try {
      if (statSync(subdir).isDirectory() && existsSync(idx)) {
        const resolved = resolveExtensionEntry(idx);
        if (subagentMode && isBrandingExtensionPath(resolved)) continue;
        extArgs.push("--extension", resolved);
      }
    } catch {
      // skip unreadable entries
    }
  }
  return extArgs;
}
