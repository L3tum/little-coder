/**
 * Advisor settings accessors for `little_coder.advisor_model`.
 *
 * Leaf module: no TUI, no tool schemas, no side effects at import. The shared
 * delegation settings module owns the settings path, freshness-cached reads,
 * locked namespace mutation, and freshness-cache invalidation.
 */

import {
  mutateLittleCoderSettings,
  readSettings,
  type SettingsWriteResult,
} from "../_shared/delegation/settings.js";

export type { SettingsWriteResult };
export {
  settingsPath as advisorSettingsPath,
  __resetSettingsCache as __resetAdvisorSettingsCache,
} from "../_shared/delegation/settings.js";

/**
 * Read `little_coder.advisor_model`. A non-string or blank stored value is
 * treated as unset, so settings-file schema drift never crashes a reader.
 */
export function getAdvisorModel(): string | undefined {
  const raw = readSettings().little_coder?.advisor_model;
  return typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
}

/** Persist `little_coder.advisor_model` through the shared locked writer. */
export async function setAdvisorModel(
  model: string,
): Promise<SettingsWriteResult> {
  return mutateLittleCoderSettings((lc) => {
    lc.advisor_model = model;
  });
}

/** Remove `little_coder.advisor_model` while preserving all other settings. */
export async function clearAdvisorModel(): Promise<SettingsWriteResult> {
  return mutateLittleCoderSettings((lc) => {
    delete lc.advisor_model;
  });
}
