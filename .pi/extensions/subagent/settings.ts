/**
 * Subagent user-settings store + per-agent model/thinking overrides.
 *
 * Extracted from the subagent extension entry module so that programmatic
 * pipeline callers (mode-commands) can honor the user's configured
 * `little_coder.subagent_models` / `subagent_thinking` overrides without
 * importing a sibling extension's registration entry point.
 *
 * Leaf module: no TUI, no tool schemas, no side effects at import. ALL
 * writes go through the shared locked writer
 * (_shared/settings-write.mjs updateSettingsFile) — the same lock the
 * launcher's quietStartup stamp and the permission-gate /allow writer take
 * (an unlocked full-document read → write on <agentDir>/settings.json raced
 * those writers into lost updates and clobbered a malformed file).
 */

import * as path from "node:path";
import {
  getAgentDir,
  readGlobalSettingsDoc,
  clearGlobalSettingsDocCache,
  getMaxConcurrency as sharedGetMaxConcurrency,
  getQueueMaxWaitMs as sharedGetQueueMaxWaitMs,
  getMaxQueuedSubagents as sharedGetMaxQueuedSubagents,
} from "../_shared/little-coder-settings.mjs";
import { updateSettingsFile } from "../_shared/settings-write.mjs";
import type { AgentConfig } from "./agents.js";

export type SubagentLevel =
  "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export const LEVELS: SubagentLevel[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

export function settingsPath(): string {
  // Honor PI_CODING_AGENT_DIR via the single shared resolver
  // (_shared/little-coder-settings.mjs getAgentDir — same convention as
  // bin/little-coder.mjs step 8 and agents.ts getUserAgentsDir): the env var
  // points at the agent DIRECTORY (with `~`/`~/x` expansion), and the
  // settings file is <agentDir>/settings.json.
  return path.join(getAgentDir(), "settings.json");
}

/**
 * Read the global settings document (`$PI_CODING_AGENT_DIR/settings.json` or
 * `~/.pi/agent/settings.json`) through the SINGLE shared freshness-cached
 * reader (_shared/little-coder-settings.mjs readGlobalSettingsDoc —
 * path-keyed mtime/size key, successful reads only; it replaced this
 * module's former mtime-only cache, which was strictly less sensitive).
 * A non-object JSON root (null, a string, an array) is not settings:
 * handing it back would crash `s.little_coder ??= {}` / `.little_coder`
 * downstream, so fall back to an empty object. Anything object-shaped is
 * returned as-is — unknown keys and schema drift are contained by the
 * typeof/LEVELS guards in the getters. Never throws.
 */
export function readSettings(): PiSettings {
  const doc = readGlobalSettingsDoc();
  return doc !== null && typeof doc === "object" && !Array.isArray(doc)
    ? (doc as PiSettings)
    : ({} as PiSettings);
}

/** Test helper: drop the shared freshness cache so the next read re-reads
 *  disk (the freshness key normally invalidates on any real write; this is
 *  for tests that rewrite a file with identical mtime+size). */
export function __resetSettingsCache(): void {
  clearGlobalSettingsDocCache();
}

/**
 * Shape of the `little_coder` namespace in the agent settings file. Validated
 * by the typeof/LEVELS guards in the getters below (a no-op schema on top
 * would only add an import — both branches of readSettings return the raw
 * parsed object).
 */
export interface LittleCoderSettings {
  subagent_thinking?: Record<string, SubagentLevel>;
  subagent_models?: Record<string, string>;
  subagent_level?: SubagentLevel;
  /** Global machine-wide cap on concurrent pi instances (default 8). */
  max_concurrency?: number;
  /**
   * Cap on how many phases of a single programmatic pipeline run in
   * parallel (/max-pipeline-concurrency): the /review-style themed reviews
   * start at most this many of their 7 reviewers, and the deep-plan dual
   * plan review is clamped to it as well. Re-read by
   * mode-commands/pipeline.ts at the start of EVERY parallel phase group
   * (each fan-out); missing/invalid → the default 4 (same as the subagent
   * tool's parallel-task ceiling).
   * Distinct from max_concurrency: that one is the machine-wide slot-pool
   * cap, this one only limits one pipeline's own fan-out.
   */
  max_pipeline_concurrency?: number;
  /**
   * Bounded queue wait (ms) before a queued request degrades to running
   * WITHOUT a slot (uncounted). Read by _shared/concurrency.mjs
   * readQueueMaxWaitMs() and by getQueueMaxWaitMs() below — BOTH thin
   * wrappers over the single canonical reader
   * (_shared/little-coder-settings.mjs getQueueMaxWaitMs()), so there is
   * nothing to keep in sync. Missing/invalid → the 10-minute default. Must
   * stay finite: the bound is the nested-delegation deadlock breaker (no
   * "wait forever"); capped at 1 hour.
   */
  concurrency_queue_max_wait_ms?: number;
  /**
   * Cap on concurrent ACTIVE (queued + running) subagent runs within this
   * ONE process (default 64; 0 = unlimited). The subagent runner refuses a
   * runAgent call PAST the cap with a retryable "too many subagent runs
   * active" error — before it ever enters the machine-wide slot queue.
   * A fan-out far above the slot pool otherwise queues hundreds of waiters
   * whose deadline (concurrency_queue_max_wait_ms) would end in a refusal
   * anyway — backpressure at the entry is earlier and cheaper.
   */
  max_queued_subagents?: number;
  [key: string]: unknown;
}

/** Default global max concurrency (single source: _shared/little-coder-settings.mjs). */
export { DEFAULT_MAX_CONCURRENCY } from "../_shared/little-coder-settings.mjs";
/**
 * Default pipeline fan-out cap (matches runner.ts
 * DEFAULT_SUBAGENT_CONCURRENCY — the ceiling the subagent tool's OWN
 * parallel tasks keep using — so the two surfaces start at the same value
 * and diverge only when the user configures the pipeline explicitly).
 */
export const DEFAULT_PIPELINE_CONCURRENCY = 4;
/** Default bounded queue wait (ms; single source: _shared/little-coder-settings.mjs). */
export { DEFAULT_QUEUE_MAX_WAIT_MS } from "../_shared/little-coder-settings.mjs";
/** Cap for the queue wait (ms; single source: _shared/little-coder-settings.mjs). */
export { MAX_QUEUE_WAIT_MS as MAX_QUEUE_MAX_WAIT_MS } from "../_shared/little-coder-settings.mjs";

export interface PiSettings {
  little_coder?: LittleCoderSettings;
  [key: string]: unknown;
}

/** PiSettings with the little_coder namespace guaranteed present. */
export type PiSettingsWithLC = PiSettings & {
  little_coder: LittleCoderSettings;
};

/** Result of a little-coder settings write (mirrors the shared writer). */
export type SettingsWriteResult = { ok: true } | { ok: false; error: string };

/**
 * Read-modify-write ONE mutation into the `little_coder` namespace through
 * the shared locked writer (updateSettingsFile): the whole read-modify-
 * write runs under the proper-lockfile settings lock and the bytes are
 * written with the shared atomic protocol (0600 temp + rename, O_EXCL |
 * O_NOFOLLOW). A malformed existing settings.json is REFUSED, never
 * clobbered — the pre-migration unlocked writer here read → {} → wrote on
 * any parse failure, which contradicted the shared writer's contract.
 *
 * Never rejects: a failed write (lock exhaustion, malformed file, …) is
 * returned as { ok: false, error } so a /subagent-* command can report it
 * instead of crashing. `mutate` receives the little_coder namespace (a
 * fresh object when the file has none — a non-object stored namespace is
 * normalized away) and modifies it in place.
 */
export async function mutateLittleCoderSettings(
  mutate: (lc: LittleCoderSettings) => void,
): Promise<SettingsWriteResult> {
  const res = await updateSettingsFile(settingsPath(), (doc) => {
    const rawLc = doc.little_coder;
    const lc =
      rawLc !== null && typeof rawLc === "object" && !Array.isArray(rawLc)
        ? (rawLc as LittleCoderSettings)
        : ({} as LittleCoderSettings);
    mutate(lc);
    doc.little_coder = lc;
  });
  // Invalidate the shared freshness cache so the next read picks up fresh
  // data (a skipped no-op write leaves disk unchanged — the freshness key
  // would then be a hit; invalidating is harmless and matches the old
  // mtime-cache behavior).
  clearGlobalSettingsDocCache();
  return res.ok
    ? { ok: true }
    : { ok: false, error: res.error ?? "unknown settings write error" };
}

export function littleCoderSettings(): PiSettingsWithLC {
  const s = readSettings();
  s.little_coder ??= {};
  return s as PiSettingsWithLC;
}

export function getSubagentLevel(): SubagentLevel {
  const raw = readSettings().little_coder?.subagent_level;
  return raw && LEVELS.includes(raw) ? raw : "medium";
}

/**
 * Read `little_coder.max_concurrency` (global machine-wide cap on
 * concurrent pi instances). Thin wrapper over the canonical shared getter
 * (_shared/little-coder-settings.mjs `getMaxConcurrency()` — the SINGLE
 * reader; _shared/concurrency.mjs readMaxConcurrency() wraps the same
 * getter, so there is nothing left to "keep in sync"). Invalid /
 * non-positive → default 8; a fractional value ≥ 1 is floored to an
 * integer.
 *
 * Note: the slot pool (concurrency.mjs) applies a RAM-aware EFFECTIVE cap
 * (effectiveMaxConcurrency: free-memory budget per slot, floor 2) that can
 * only lower this value; the /max-concurrency command reports the effective
 * cap when it binds.
 */
export function getMaxConcurrency(): number {
  return sharedGetMaxConcurrency();
}

export async function setMaxConcurrency(
  value: number,
): Promise<SettingsWriteResult> {
  return mutateLittleCoderSettings((lc) => {
    lc.max_concurrency = value;
  });
}

/**
 * Read `little_coder.max_pipeline_concurrency` (cap on how many phases of
 * one programmatic pipeline fan out in parallel). Cross-reference:
 * mode-commands/pipeline.ts calls getMaxPipelineConcurrency() at the start
 * of EVERY parallel phase group (each fan-out — the same live-edit
 * convention as readUserWaitTools: a mid-run edit applies to the next
 * fan-out, which may belong to a pipeline already running). Invalid /
 * non-positive → default 4; a fractional value ≥ 1 is floored to an
 * integer.
 *
 * Unlike max_concurrency the floor here is 1: a fan-out of 1 simply runs a
 * pipeline's phases sequentially — no self-deadlock concern (each phase
 * still acquires its own slot from the machine-wide pool, and the running
 * session holds its own).
 */
export function getMaxPipelineConcurrency(): number {
  const raw = readSettings().little_coder?.max_pipeline_concurrency;
  if (typeof raw === "number" && Number.isFinite(raw) && raw >= 1) {
    return Math.floor(raw);
  }
  return DEFAULT_PIPELINE_CONCURRENCY;
}

export async function setMaxPipelineConcurrency(
  value: number,
): Promise<SettingsWriteResult> {
  return mutateLittleCoderSettings((lc) => {
    lc.max_pipeline_concurrency = value;
  });
}

/**
 * Read `little_coder.concurrency_queue_max_wait_ms` (bounded queue wait,
 * ms). Thin wrapper over the canonical shared getter
 * (_shared/little-coder-settings.mjs `getQueueMaxWaitMs()` — the SINGLE
 * reader; _shared/concurrency.mjs readQueueMaxWaitMs() wraps the same
 * getter, so there is nothing left to "keep in sync"). Invalid /
 * non-positive → DEFAULT_QUEUE_MAX_WAIT_MS; clamped to
 * MAX_QUEUE_MAX_WAIT_MS.
 */
export function getQueueMaxWaitMs(): number {
  return sharedGetQueueMaxWaitMs();
}

/**
 * Read `little_coder.max_queued_subagents` — cap on concurrent ACTIVE
 * (queued + running) subagent runs within this process. Thin wrapper over
 * the canonical shared getter
 * (_shared/little-coder-settings.mjs `getMaxQueuedSubagents()`).
 */
export function getMaxQueuedSubagents(): number {
  return sharedGetMaxQueuedSubagents();
}

export async function setQueueMaxWaitMs(
  value: number,
): Promise<SettingsWriteResult> {
  return mutateLittleCoderSettings((lc) => {
    lc.concurrency_queue_max_wait_ms = value;
  });
}

export async function setSubagentLevel(
  level: SubagentLevel,
): Promise<SettingsWriteResult> {
  return mutateLittleCoderSettings((lc) => {
    lc.subagent_level = level;
  });
}

export async function setSubagentModel(
  agent: string,
  model: string,
): Promise<SettingsWriteResult> {
  return mutateLittleCoderSettings((lc) => {
    lc.subagent_models ??= {};
    lc.subagent_models[agent] = model;
  });
}

export function getSubagentModels(): Record<string, string> {
  const raw = readSettings().little_coder?.subagent_models;
  return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
}

export function subagentModel(
  agent: string,
  models?: Record<string, unknown>,
): string | undefined {
  // Named override wins over the "all" fallback (same precedence as
  // subagentThinking): /subagent-model-all X then /subagent-model writer Y
  // must give writer Y, not X. Keys are matched case-insensitively
  // (entryForKey) so legacy/hand-edited lowercase keys still apply to
  // canonical agents ("research" → RESEARCH).
  const m = models ?? getSubagentModels();
  return (
    pickModelEntry(entryForKey(m, agent)) ??
    pickModelEntry(entryForKey(m, "all"))
  );
}

/**
 * Case-insensitive settings-key lookup (ToUpper), exact key first. Keys
 * written by /subagent-* commands are canonical agent names (or "all"),
 * but keys written before case-insensitive matching landed — or hand-edited
 * — may differ in case. With several case-variant keys the first match in
 * object key order wins (the same determinism rule as findAgentByName in
 * agents.ts). Returns undefined when no key matches at all.
 */
function entryForKey(map: Record<string, unknown>, key: string): unknown {
  if (key in map) return map[key];
  const upper = key.toUpperCase();
  const found = Object.keys(map).find((k) => k.toUpperCase() === upper);
  return found !== undefined ? map[found] : undefined;
}

function pickModelEntry(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function pickThinkingEntry(value: unknown): SubagentLevel | undefined {
  return typeof value === "string" && LEVELS.includes(value as SubagentLevel)
    ? (value as SubagentLevel)
    : undefined;
}

export async function setSubagentThinking(
  agent: string,
  thinking: SubagentLevel,
): Promise<SettingsWriteResult> {
  return mutateLittleCoderSettings((lc) => {
    lc.subagent_thinking ??= {};
    lc.subagent_thinking[agent] = thinking;
  });
}

export function getSubagentThinkingSettings(): Record<string, SubagentLevel> {
  const raw = readSettings().little_coder?.subagent_thinking;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  return Object.fromEntries(
    Object.entries(raw).filter(
      (entry): entry is [string, SubagentLevel] =>
        typeof entry[1] === "string" &&
        LEVELS.includes(entry[1] as SubagentLevel),
    ),
  );
}

export function subagentThinking(
  agent: string,
  thinking?: Record<string, unknown>,
): SubagentLevel | undefined {
  // Case-insensitive key match like subagentModel (see entryForKey).
  const s = thinking ?? getSubagentThinkingSettings();
  return (
    pickThinkingEntry(entryForKey(s, agent)) ??
    pickThinkingEntry(entryForKey(s, "all"))
  );
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/**
 * Apply the user's per-agent model/thinking overrides (from the
 * `little_coder.subagent_models` / `subagent_thinking` settings) to a list of
 * agent configs, returning new objects. Single entry point both the subagent
 * tool and the programmatic pipeline use to honor configured overrides
 * without leaking the raw per-agent lookups.
 *
 * Reads the settings file ONCE for the whole list (callers may pass an
 * already-read PiSettings as `settings`): readSettings() pays one lstat per
 * call (the shared freshness cache skips the read, not the stat), and a
 * 7-agent pipeline fan-out would otherwise pay a blocking stat per agent. The pick
 * logic is the SAME subagentModel/subagentThinking precedence the
 * single-agent command paths (/subagent-model, /subagent-thinking) use, so
 * the two surfaces cannot drift.
 */
export function applySubagentOverrides(
  agents: AgentConfig[],
  settings: PiSettings = readSettings(),
): AgentConfig[] {
  const models = asRecord(settings.little_coder?.subagent_models);
  const thinking = asRecord(settings.little_coder?.subagent_thinking);
  return agents.map((a) => ({
    ...a,
    model: subagentModel(a.name, models) ?? a.model,
    thinking: subagentThinking(a.name, thinking) ?? a.thinking,
  }));
}
