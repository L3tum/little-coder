// Type declarations for process-policy.mjs (shared spawn/AGENTS.md policy:
// the per-process heap cap and the base-vs-project AGENTS.md dedupe guard).
// Sibling `.d.mts` next to the `.mjs`: under the repo's
// `moduleResolution: "bundler"`, a `.mjs` import from TS resolves to this
// declaration (TS maps `.mjs` → `.d.mts`).

/** Hard ceiling (MB) for the machine-derived default old-space cap. */
export const MAX_DEFAULT_OLD_SPACE_MB: number;

/** Floor (MB) so 1-4 GB machines still get a usable cap. */
export const MIN_DEFAULT_OLD_SPACE_MB: number;

/**
 * Largest accepted cap (MB): 2^43. Above it the V8 byte product
 * (`mb × 2^20`) overflows 64 bits (node crashes at startup or falls back
 * to a ~47 MB heap), so such input resolves to the machine-derived default.
 */
export const MAX_ACCEPTED_OLD_SPACE_MB: number;

/**
 * Machine-derived default old-space cap in MB:
 * `min(4096, max(512, floor(totalMemMB / 4)))`.
 */
export function defaultOldSpaceMb(totalMemBytes?: number): number;

/**
 * Resolved Node old-space cap in MB for the given environment (defaults to
 * `process.env`): `LITTLE_CODER_MAX_OLD_SPACE_MB` unset/empty/invalid/
 * negative or above MAX_ACCEPTED_OLD_SPACE_MB -> the machine-derived default
 * (`defaultOldSpaceMb`), `0` -> 0 (cap disabled). Fail-safe: capped.
 */
export function resolveMaxOldSpaceMb(
  env?: Record<string, string | undefined>,
  totalMemBytes?: number,
): number;

/**
 * The `--max-old-space-size=<mb>` node CLI flag for the resolved cap, or
 * null when the cap is disabled (env value `0`). Prepend it as the first
 * argv element of a node spawn.
 */
export function heapCapArg(
  env?: Record<string, string | undefined>,
  totalMemBytes?: number,
): string | null;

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
