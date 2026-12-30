// Type declarations for launcher-helpers.mjs (testable launcher primitives
// used by bin/little-coder.mjs and bin/little-coder-bolt.mjs). The shared
// spawn/AGENTS.md policy (heap cap + AGENTS.md dedupe guard) moved to
// .pi/extensions/_shared/process-policy.mjs — re-exported below so the
// launcher's import surface is unchanged.

import type { ChildProcess } from "node:child_process";

/**
 * Renders the LITTLE_CODER_TIMING=1 launcher phase line.
 */
export function formatLaunchTiming(marks: Record<string, number>): string;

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

/** Run the shared little-coder update phase. */
export function runLauncherUpdateCheck(options: {
  pkgJson: { version?: string };
  recordPhase: (phase: string) => void;
}): Promise<boolean>;

/** Compose the shared Node/Pi-Bolt pi argument vector. */
export function composeLauncherArgv(options: {
  pkgRoot: string;
  rawUserArgs: string[];
  extArgs: string[];
  packageArgs: string[];
  cwd?: string;
}): string[];

/** Forward parent signals and mirror the child's exit status or signal. */
export function wireLauncherChild(
  child: ChildProcess,
  options: { label: string; childName: string },
): void;

/** True when `path` is a bundled branding extension entry point. */
export function isBrandingExtensionPath(path: string): boolean;

/** True when `path` is the interactive-only ralph-loop entry point. */
export function isRalphLoopExtensionPath(path: string): boolean;

/**
 * Enumerates bundled `.pi/extensions/<name>/index.ts` entries as
 * `--extension <path>` arg pairs, skipping `_`-prefixed entries and (in
 * subagent mode) the branding and ralph-loop extensions.
 */
export function discoverBundledExtensionArgs(
  extDir: string,
  options?: {
    subagentMode?: boolean;
    resolveExtensionEntry?: (
      path: string,
      packageRoot: string,
    ) => string | null;
  },
): string[];
