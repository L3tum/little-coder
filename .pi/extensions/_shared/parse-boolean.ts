/**
 * Lenient boolean parsing for env vars / CLI flags / settings values.
 *
 * Moved out of subagent/depth.ts, where it was a depth-config helper,
 * because four extensions (subagent, mm-placeholder-guard,
 * session-store-meter, llama-cpp-provider) parse boolean env/flag values
 * the exact same way and each was reaching INTO the subagent extension to
 * reuse it. A leaf in _shared keeps one parser with zero
 * extension→extension edges. Pure function — no module state, so a
 * per-importer jiti copy is behaviorally identical (see the jiti rule in
 * _shared/subprocess.ts).
 */

/**
 * Parse a boolean from a raw env/flag/settings value: booleans pass
 * through; strings are trimmed + lowercased and matched against the usual
 * truthy/falsy spellings ("1/true/yes/on", "0/false/no/off"). Returns
 * null for anything else (callers then apply their own default).
 */
export function parseBoolean(raw: unknown): boolean | null {
  if (typeof raw === "boolean") return raw;
  if (typeof raw !== "string") return null;
  const normalized = raw.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  return null;
}
