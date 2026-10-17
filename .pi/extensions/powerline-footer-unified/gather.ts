import type { AssistantMessage } from "@earendil-works/pi-ai";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { readFileSync, existsSync, mkdirSync } from "node:fs";
import { tailWindowEntries } from "../_shared/entry-stream.mjs";
import { listSessionFiles } from "../_shared/session-files.mjs";
import { join, dirname } from "node:path";
import { homedir } from "node:os";
import {
  atomicWriteJson,
  updateSettingsFile,
} from "../_shared/settings-write.mjs";
import { PRESETS } from "./presets.ts";
import type { PowerlineConfig } from "./powerline-config.ts";
import {
  nextPowerlineSettingWithOptions,
  nextPowerlineSettingWithPreset,
} from "./powerline-config.ts";
import type { StatusLinePreset } from "./types.ts";
import type { PowerlineCtx } from "./state.ts";
import type { BashModeEditor } from "./bash-mode/editor.ts";
import type { BashModeSettings } from "./bash-mode/types.ts";
import {
  parseShortcutOverride,
  reservedShortcuts,
  shortcutUsageKey,
} from "./shortcuts-config.ts";

// little-coder augments pi's ExtensionContext at runtime with a settings
// manager (compaction settings, …) that pi's published types do not declare.

// ═══════════════════════════════════════════════════════════════════════════
// Session usage helpers
// ═══════════════════════════════════════════════════════════════════════════

export type SessionAssistantUsage = AssistantMessage["usage"];

export interface SubagentUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
}

export function getUsageTokenTotal(usage: SessionAssistantUsage): number {
  const totalTokens =
    "totalTokens" in usage && typeof usage.totalTokens === "number"
      ? usage.totalTokens
      : 0;
  return (
    totalTokens ||
    usage.input + usage.output + usage.cacheRead + usage.cacheWrite
  );
}

export function hasSessionAssistantUsage(
  value: unknown,
): value is SessionAssistantUsage {
  if (!isRecord(value)) {
    return false;
  }

  if (
    typeof value.input !== "number" ||
    typeof value.output !== "number" ||
    typeof value.cacheRead !== "number" ||
    typeof value.cacheWrite !== "number"
  ) {
    return false;
  }

  return isRecord(value.cost) && typeof value.cost.total === "number";
}

export function isSessionAssistantMessage(
  value: unknown,
): value is AssistantMessage {
  return (
    isRecord(value) &&
    value.role === "assistant" &&
    hasSessionAssistantUsage(value.usage) &&
    (value.stopReason === undefined || typeof value.stopReason === "string")
  );
}

export function isOpenAISubscriptionModel(ctx: PowerlineCtx): boolean {
  if (
    !ctx.model ||
    (ctx.model.provider !== "openai" && ctx.model.provider !== "openai-codex")
  )
    return false;
  return ctx.modelRegistry?.isUsingOAuth?.(ctx.model) ?? false;
}

// ═══════════════════════════════════════════════════════════════════════════
// Incremental session usage scan
// ═══════════════════════════════════════════════════════════════════════════
// The footer used to re-walk the ENTIRE session branch on every layout
// recompute (every 250 ms idle / 1 s streaming — the most frequent
// non-cached work in the product). Now only the tail appended since the
// last scan is walked. A full rescan happens when the branch shrinks or
// is replaced (compaction, branch rollback, session switch) — detected
// by reference identity of the boundary event, which also catches pi
// rebuilding the branch array with fresh object copies.

export type SessionUsageScan = {
  count: number;
  lastEvent: unknown;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
  lastAssistant: AssistantMessage | undefined;
  thinkingLevel: string | null;
};

export const createEmptyUsageScan = (): SessionUsageScan => ({
  count: 0,
  lastEvent: null,
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  cost: 0,
  lastAssistant: undefined,
  thinkingLevel: null,
});

export const applyUsageScanEvent = (
  scan: SessionUsageScan,
  e: Record<string, unknown>,
): void => {
  if (
    e.type === "thinking_level_change" &&
    typeof e.thinkingLevel === "string"
  ) {
    scan.thinkingLevel = e.thinkingLevel;
  }
  if (e.type !== "message" || !isSessionAssistantMessage(e.message)) return;
  const m = e.message;
  if (m.stopReason === "error" || m.stopReason === "aborted") return;
  scan.input += m.usage.input;
  scan.output += m.usage.output;
  scan.cacheRead += m.usage.cacheRead;
  scan.cacheWrite += m.usage.cacheWrite;
  scan.cost += m.usage.cost.total;
  if (getUsageTokenTotal(m.usage) > 0) scan.lastAssistant = m;
};

// ═══════════════════════════════════════════════════════════════════════════
// Settings file I/O
// ═══════════════════════════════════════════════════════════════════════════

export const CUSTOM_COMPACTION_STATUS_KEY = "compact-policy";

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function getSettingsPath(): string {
  const homeDir = process.env.HOME || process.env.USERPROFILE || homedir();
  return join(homeDir, ".pi", "agent", "settings.json");
}

function getProjectSettingsPath(cwd: string): string {
  return join(cwd, ".pi", "settings.json");
}

function getGlobalCompactionPolicyPath(): string {
  const homeDir = process.env.HOME || process.env.USERPROFILE || homedir();
  return join(homeDir, ".pi", "agent", "compaction-policy.json");
}

function getCustomCompactionExtensionPath(): string {
  const homeDir = process.env.HOME || process.env.USERPROFILE || homedir();
  return join(homeDir, ".pi", "agent", "extensions", "pi-custom-compaction");
}

export function mergeSettings(
  base: Record<string, unknown>,
  override: Record<string, unknown>,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...base };

  for (const [key, overrideValue] of Object.entries(override)) {
    const baseValue = merged[key];
    merged[key] =
      isRecord(baseValue) && isRecord(overrideValue)
        ? mergeSettings(baseValue, overrideValue)
        : overrideValue;
  }

  return merged;
}

function readSettingsFile(settingsPath: string): Record<string, unknown> {
  try {
    if (!existsSync(settingsPath)) {
      return {};
    }

    const parsed = JSON.parse(readFileSync(settingsPath, "utf-8"));
    if (!isRecord(parsed)) {
      console.debug(
        `[powerline-footer] Ignoring non-object settings at ${settingsPath}`,
      );
      return {};
    }

    return parsed;
  } catch (error) {
    // Settings are user-edited input. Log and keep the extension running with defaults
    // instead of crashing the UI during startup.
    console.debug(
      `[powerline-footer] Failed to read settings from ${settingsPath}:`,
      error,
    );
    return {};
  }
}

function readWritableSettingsFile(
  settingsPath: string,
): Record<string, unknown> | null {
  if (!existsSync(settingsPath)) {
    return {};
  }

  try {
    const parsed = JSON.parse(readFileSync(settingsPath, "utf-8"));
    if (!isRecord(parsed)) {
      console.debug(
        `[powerline-footer] Refusing to write settings to non-object file at ${settingsPath}`,
      );
      return null;
    }

    return parsed;
  } catch (error) {
    // Do not overwrite malformed user settings with partial data. Surface the failure
    // through the command handler so the user can fix the file intentionally.
    console.debug(
      `[powerline-footer] Failed to parse settings at ${settingsPath}:`,
      error,
    );
    return null;
  }
}

function readCompactionPolicyEnabled(configPath: string): boolean | undefined {
  if (!existsSync(configPath)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(configPath, "utf-8"));
    if (!isRecord(parsed) || typeof parsed.enabled !== "boolean") return false;
    return parsed.enabled;
  } catch (error) {
    console.debug(
      `[powerline-footer] Failed to read compaction policy from ${configPath}:`,
      error,
    );
    return false;
  }
}

export function detectCustomCompactionEnabled(cwd: string): boolean {
  if (!existsSync(getCustomCompactionExtensionPath())) return false;

  const projectSetting = readCompactionPolicyEnabled(
    join(cwd, ".pi", "compaction-policy.json"),
  );
  if (projectSetting !== undefined) return projectSetting;

  return readCompactionPolicyEnabled(getGlobalCompactionPolicyPath()) ?? false;
}

export function readSettings(
  cwd: string = process.cwd(),
): Record<string, unknown> {
  return mergeSettings(
    readSettingsFile(getSettingsPath()),
    readSettingsFile(getProjectSettingsPath(cwd)),
  );
}

async function writePowerlineSetting(
  cwd: string,
  update: (existingPowerlineSetting: unknown) => unknown,
): Promise<boolean> {
  const globalSettingsPath = getSettingsPath();
  const projectSettingsPath = getProjectSettingsPath(cwd);
  const globalSettings = readWritableSettingsFile(globalSettingsPath);
  const projectSettings = readWritableSettingsFile(projectSettingsPath);

  if (globalSettings === null || projectSettings === null) {
    return Promise.resolve(false);
  }

  const writeToProject = Object.prototype.hasOwnProperty.call(
    projectSettings,
    "powerline",
  );
  const settingsPath = writeToProject
    ? projectSettingsPath
    : globalSettingsPath;

  // Locked read-modify-write through the shared settings writer (atomic
  // temp + rename, settings-dir lock, malformed-file refusal) — the raw
  // writeFileSync bypassed all of that (review Sec L3). The target-file
  // decision above stays a best-effort pre-read; the RMW itself is safe.
  const result = await updateSettingsFile(settingsPath, (settings) => {
    settings.powerline = update(settings.powerline);
  });
  if (!result.ok) {
    console.debug(
      `[powerline-footer] Failed to persist powerline setting to ${settingsPath}:`,
      result.error,
    );
    return false;
  }
  return true;
}

export function writePowerlinePresetSetting(
  preset: StatusLinePreset,
  cwd: string = process.cwd(),
): Promise<boolean> {
  return writePowerlineSetting(cwd, (existingPowerlineSetting) =>
    nextPowerlineSettingWithPreset(existingPowerlineSetting, preset),
  );
}

export function writePowerlineOptionSetting(
  cwd: string,
  updates: Partial<Pick<PowerlineConfig, "mouseScroll" | "fixedEditor">>,
  currentPreset: StatusLinePreset,
): Promise<boolean> {
  return writePowerlineSetting(cwd, (existingPowerlineSetting) =>
    nextPowerlineSettingWithOptions(
      existingPowerlineSetting,
      updates,
      currentPreset,
    ),
  );
}

const PRESET_NAMES = Object.keys(PRESETS) as StatusLinePreset[];

function isValidPreset(value: unknown): value is StatusLinePreset {
  return (
    typeof value === "string" &&
    Object.prototype.hasOwnProperty.call(PRESETS, value)
  );
}

export function normalizePreset(value: unknown): StatusLinePreset | null {
  if (typeof value !== "string") {
    return null;
  }

  const preset = value.trim().toLowerCase();
  return isValidPreset(preset) ? preset : null;
}

// ═══════════════════════════════════════════════════════════════════════════
// Stash + recent project prompts
// ═══════════════════════════════════════════════════════════════════════════

const STASH_HISTORY_LIMIT = 12;
export const PROJECT_PROMPT_HISTORY_LIMIT = 50;

// Per-session-file tail window when collecting recent project prompts
// (50 prompts x generous line size; bounds memory on multi-MB sessions).
const PROMPT_TAIL_BYTES = 1024 * 1024; // 1 MiB
export const STASH_PREVIEW_WIDTH = 72;

export function hasNonWhitespaceText(text: string): boolean {
  return text.trim().length > 0;
}

export function getCurrentEditorText(
  ctx: PowerlineCtx,
  editor: BashModeEditor | null | undefined,
): string {
  return editor?.getExpandedText?.() ?? ctx.ui.getEditorText();
}

export function buildStashPreview(text: string, maxWidth: number): string {
  const compact = text.replace(/\s+/g, " ").trim();
  if (!compact) return "(empty)";
  return truncateToWidth(compact, maxWidth, "…");
}

export function pushStashHistory(history: string[], text: string): boolean {
  if (!hasNonWhitespaceText(text)) return false;
  if (history[0] === text) return false;

  history.unshift(text);
  if (history.length > STASH_HISTORY_LIMIT) {
    history.length = STASH_HISTORY_LIMIT;
  }

  return true;
}

function getStashHistoryPath(): string {
  const homeDir = process.env.HOME || process.env.USERPROFILE || homedir();
  return join(
    homeDir,
    ".pi",
    "agent",
    "powerline-footer",
    "stash-history.json",
  );
}

function getPromptHistoryText(content: unknown): string {
  if (typeof content === "string") {
    return content.replace(/\s+/g, " ").trim();
  }

  if (!Array.isArray(content)) {
    return "";
  }

  const parts: string[] = [];
  for (const block of content) {
    if (
      !isRecord(block) ||
      block.type !== "text" ||
      typeof block.text !== "string"
    ) {
      continue;
    }
    parts.push(block.text);
  }

  return parts.join("\n").replace(/\s+/g, " ").trim();
}

export function readRecentProjectPrompts(cwd: string, limit: number): string[] {
  // Shared listing primitive: lists + stats the cwd-scoped session dir's
  // *.jsonl files, fail-soft (missing dir → []). The tail-window read and
  // prompt extraction below stay local.
  const homeDir = process.env.HOME || process.env.USERPROFILE || homedir();
  const sessionFiles = listSessionFiles(join(homeDir, ".pi", "agent"), {
    cwd,
  });

  const promptEntries: { text: string; timestamp: number }[] = [];

  for (const file of sessionFiles) {
    // Only the tail window of each session file is relevant to "recent
    // prompts" — a multi-MB session file must not be loaded into memory
    // just to list a handful of recent user messages.
    const entries = tailWindowEntries(file.path, file.size, PROMPT_TAIL_BYTES);
    if (!entries) continue;

    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i];
      if (
        !isRecord(entry) ||
        entry.type !== "message" ||
        !isRecord(entry.message) ||
        entry.message.role !== "user"
      ) {
        continue;
      }

      const text = getPromptHistoryText(entry.message.content);
      if (!hasNonWhitespaceText(text)) {
        continue;
      }

      const timestamp =
        typeof entry.message.timestamp === "number"
          ? entry.message.timestamp
          : typeof entry.timestamp === "string"
            ? Date.parse(entry.timestamp)
            : 0;

      promptEntries.push({
        text,
        timestamp: Number.isFinite(timestamp) ? timestamp : 0,
      });
    }
  }

  promptEntries.sort((a, b) => b.timestamp - a.timestamp);

  const prompts: string[] = [];
  const seen = new Set<string>();
  for (const entry of promptEntries) {
    if (seen.has(entry.text)) {
      continue;
    }

    seen.add(entry.text);
    prompts.push(entry.text);
    if (prompts.length >= limit) {
      return prompts;
    }
  }

  return prompts;
}

function normalizeStashHistoryEntries(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }

  const history: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") {
      continue;
    }

    if (!hasNonWhitespaceText(entry)) {
      continue;
    }

    if (history[history.length - 1] === entry) {
      continue;
    }

    history.push(entry);
    if (history.length >= STASH_HISTORY_LIMIT) {
      break;
    }
  }

  return history;
}

export function readPersistedStashHistory(): string[] {
  const stashHistoryPath = getStashHistoryPath();

  try {
    if (!existsSync(stashHistoryPath)) {
      return [];
    }

    const parsed = JSON.parse(readFileSync(stashHistoryPath, "utf-8"));
    if (!isRecord(parsed)) {
      console.debug(
        `[powerline-footer] Ignoring invalid stash history at ${stashHistoryPath}`,
      );
      return [];
    }

    return normalizeStashHistoryEntries(parsed.history);
  } catch (error) {
    console.debug(
      `[powerline-footer] Failed to read stash history from ${stashHistoryPath}:`,
      error,
    );
    return [];
  }
}

export function persistStashHistory(history: string[]): void {
  const stashHistoryPath = getStashHistoryPath();
  const payload = {
    version: 1,
    history: history.slice(0, STASH_HISTORY_LIMIT),
  };

  try {
    mkdirSync(dirname(stashHistoryPath), { recursive: true });
    atomicWriteJson(stashHistoryPath, payload);
  } catch (error) {
    console.debug(
      `[powerline-footer] Failed to persist stash history to ${stashHistoryPath}:`,
      error,
    );
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// Bash mode settings
// ═══════════════════════════════════════════════════════════════════════════

const DEFAULT_BASH_MODE_SETTINGS: BashModeSettings = {
  toggleShortcut: "ctrl+shift+b",
  transcriptMaxLines: 2000,
  transcriptMaxBytes: 512 * 1024,
};

export function parseBashModeSettings(
  settings: Record<string, unknown>,
): BashModeSettings {
  const raw = isRecord(settings.bashMode) ? settings.bashMode : {};

  const configuredToggleShortcut = parseShortcutOverride(raw.toggleShortcut);
  const toggleShortcut =
    configuredToggleShortcut &&
    !reservedShortcuts().has(shortcutUsageKey(configuredToggleShortcut))
      ? configuredToggleShortcut
      : DEFAULT_BASH_MODE_SETTINGS.toggleShortcut;

  if (configuredToggleShortcut && toggleShortcut !== configuredToggleShortcut) {
    console.debug(
      `[powerline-footer] Bash mode shortcut conflict: "${configuredToggleShortcut}" replaced with "${toggleShortcut}"`,
    );
  }
  const transcriptMaxLines =
    typeof raw.transcriptMaxLines === "number" &&
    Number.isFinite(raw.transcriptMaxLines)
      ? Math.max(100, Math.floor(raw.transcriptMaxLines))
      : DEFAULT_BASH_MODE_SETTINGS.transcriptMaxLines;
  const transcriptMaxBytes =
    typeof raw.transcriptMaxBytes === "number" &&
    Number.isFinite(raw.transcriptMaxBytes)
      ? Math.max(16 * 1024, Math.floor(raw.transcriptMaxBytes))
      : DEFAULT_BASH_MODE_SETTINGS.transcriptMaxBytes;

  return {
    toggleShortcut,
    transcriptMaxLines,
    transcriptMaxBytes,
  };
}

// ═══════════════════════════════════════════════════════════════════════════
// Agent context extraction
// ═══════════════════════════════════════════════════════════════════════════

// Helper to extract recent agent response text (skipping thinking blocks)
export function getRecentAgentContext(ctx: PowerlineCtx): string | undefined {
  const sessionEvents = ctx.sessionManager?.getBranch?.() ?? [];

  // Find the most recent assistant message
  for (let i = sessionEvents.length - 1; i >= 0; i--) {
    const e = sessionEvents[i];
    if (e.type === "message" && e.message?.role === "assistant") {
      const content = e.message.content;
      if (!Array.isArray(content)) continue;

      // Extract text content, skip thinking blocks
      for (const block of content) {
        if (block.type === "text" && block.text) {
          // Return first ~200 chars of non-empty text
          const text = block.text.trim();
          if (text.length > 0) {
            return text.slice(0, 200);
          }
        }
      }
    }
  }
  return undefined;
}

// Re-exported for the entry point's startup config parse
export { PRESET_NAMES };
