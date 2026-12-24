/**
 * Advisor settings store — the single `little_coder.advisor_model` key in the
 * GLOBAL settings document ($PI_CODING_AGENT_DIR/settings.json, resolved by
 * the shared _shared/little-coder-settings.mjs getAgentDir()).
 *
 * Writes go through the shared locked writer (_shared/settings-write.mjs
 * updateSettingsFile) — the SAME one the subagent extension's
 * mutateLittleCoderSettings (which backs /subagent-model) delegates to:
 * proper-lockfile around the read-modify-write, atomic 0600 temp + rename,
 * malformed documents REFUSED (never clobbered), never rejects (a failed
 * write resolves { ok: false, error }). The advisor can therefore never
 * clobber another little_coder key, and concurrent /allow, /subagent-model
 * or launcher writers cannot clobber this one.
 *
 * The mutation wrapper mirrors subagent/settings.ts's mutateLittleCoderSettings
 * VERBATIM (namespace normalization + freshness-cache invalidation after the
 * write + the never-rejects shape). It is re-implemented rather than imported
 * on purpose: the extension-import boundary (eslint-plugin-extension-imports
 * no-cross-extension-import, allow-list = the subagent/api barrel only)
 * forbids importing a sibling extension's settings module, and the barrel
 * does not export the writer. Same FILE, same LOCK, same protocol — the only
 * duplication is the ~15-line wrapper, kept behavior-identical on purpose.
 *
 * KEY CONTRACT: `little_coder.advisor_model` is a single string in pi's
 * `--model` spelling (`provider/model`), or absent when unset. Reads are
 * guarded (typeof + non-blank), so schema drift never crashes a reader.
 *
 * Leaf module: no TUI, no tool schemas, no side effects at import.
 */

import * as path from "node:path";
import {
  clearGlobalSettingsDocCache,
  getAgentDir,
  readGlobalSettingsDoc,
} from "../_shared/little-coder-settings.mjs";
import { updateSettingsFile } from "../_shared/settings-write.mjs";

/** Result of a little-coder settings write (mirrors subagent/settings.ts's
 *  SettingsWriteResult, which mirrors the shared writer). */
export type SettingsWriteResult = { ok: true } | { ok: false; error: string };

/** The advisor-relevant slice of the `little_coder` settings namespace. */
interface LittleCoderNamespace {
  advisor_model?: string;
  [key: string]: unknown;
}

/** <agentDir>/settings.json — the same document /subagent-model writes. */
export function advisorSettingsPath(): string {
  return path.join(getAgentDir(), "settings.json");
}

/** Read the raw `little_coder` namespace from the freshness-cached global
 *  document. A non-object namespace is treated as absent. Never throws. */
function readLittleCoderNamespace(): LittleCoderNamespace | undefined {
  const doc = readGlobalSettingsDoc();
  const ns =
    doc !== null && typeof doc === "object" && !Array.isArray(doc)
      ? (doc as { little_coder?: unknown }).little_coder
      : undefined;
  return ns !== null && typeof ns === "object" && !Array.isArray(ns)
    ? (ns as LittleCoderNamespace)
    : undefined;
}

/**
 * Read-modify-write ONE mutation into the `little_coder` namespace through
 * the shared locked writer. Mirrors subagent/settings.ts exactly: a
 * non-object stored namespace is normalized away (fresh object), the write
 * runs under the settings lock, and the shared freshness cache is
 * invalidated afterwards so the next read re-reads disk (a skipped no-op
 * write leaves the freshness key a hit — invalidating is harmless and
 * matches the subagent wrapper).
 */
async function mutateLittleCoder(
  mutate: (lc: LittleCoderNamespace) => void,
): Promise<SettingsWriteResult> {
  const res = await updateSettingsFile(advisorSettingsPath(), (doc) => {
    const rawLc = doc.little_coder;
    const lc =
      rawLc !== null && typeof rawLc === "object" && !Array.isArray(rawLc)
        ? (rawLc as LittleCoderNamespace)
        : ({} as LittleCoderNamespace);
    mutate(lc);
    doc.little_coder = lc;
  });
  clearGlobalSettingsDocCache();
  return res.ok
    ? { ok: true }
    : { ok: false, error: res.error ?? "unknown settings write error" };
}

/**
 * Read `little_coder.advisor_model`. A non-string or blank stored value is
 * treated as unset (the subagent getters' containment rule: settings-file
 * drift never crashes a reader). Never throws.
 */
export function getAdvisorModel(): string | undefined {
  const raw = readLittleCoderNamespace()?.advisor_model;
  return typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
}

/** Persist `little_coder.advisor_model` through the shared locked writer. */
export async function setAdvisorModel(
  model: string,
): Promise<SettingsWriteResult> {
  return mutateLittleCoder((lc) => {
    lc.advisor_model = model;
  });
}

/** Remove `little_coder.advisor_model` (idempotent: clearing an unset key
 *  is a no-op write, still { ok: true }). */
export async function clearAdvisorModel(): Promise<SettingsWriteResult> {
  return mutateLittleCoder((lc) => {
    delete lc.advisor_model;
  });
}

/** Test helper: drop the shared global-settings freshness cache so the next
 *  read re-reads disk (the freshness key normally invalidates on any real
 *  write; this covers tests that rewrite the file with identical
 *  mtime+size). Same underlying cache the subagent readers use. */
export function __resetAdvisorSettingsCache(): void {
  clearGlobalSettingsDocCache();
}
