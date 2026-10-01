// Type declarations for launcher-helpers.mjs (testable launcher primitives
// shared by bin/little-coder.mjs and, for the base-vs-project AGENTS.md
// dedupe guard, by .pi/extensions/subagent/runner.ts). Sibling `.d.mts` next
// to the `.mjs`: under the repo's `moduleResolution: "bundler"`, a
// `../../../bin/launcher-helpers.mjs` import from TS resolves to this
// declaration (TS maps `.mjs` → `.d.mts`).

/**
 * Renders the LITTLE_CODER_TIMING=1 launcher phase line.
 */
export function formatLaunchTiming(marks: Record<string, number>): string;

/**
 * Sets the quiet/offline subagent environment variables on `env` (mutates and
 * returns it).
 */
export function applySubAgentEnv(
  env: Record<string, string | undefined>,
): Record<string, string | undefined>;

/** True when `path` is a bundled branding extension entry point. */
export function isBrandingExtensionPath(path: string): boolean;

/**
 * Whether the cwd project AGENTS.md should be appended ON TOP of the base
 * system prompt: true when the append file exists and either the base file
 * is missing or the two resolve to different real files (symlink-aware, so
 * a cwd AGENTS.md symlinked to the bundled one is not loaded twice).
 */
export function shouldAppendSystemPrompt(
  systemPromptPath: string | undefined | null,
  appendPromptPath: string | undefined | null,
): boolean;

/**
 * Enumerates bundled `.pi/extensions/<name>/index.ts` entries as
 * `--extension <path>` arg pairs, skipping `_`-prefixed entries and (in
 * subagent mode) the branding extension.
 */
export function discoverBundledExtensionArgs(
  extDir: string,
  options?: {
    subagentMode?: boolean;
    resolveExtensionEntry?: (path: string) => string;
  },
): string[];
