import {
  resolveKey,
  resolveLittleCoderSettings,
} from "../_shared/little-coder-settings.mjs";
import { isProjectTrustedFailClosed } from "../_shared/project-trust.mjs";

export interface ModelRef {
  id?: string;
  provider?: string;
}

export type TodoMode = "auto" | "on" | "off";

export interface TodoConfig {
  mode: TodoMode;
  patterns: string[];
}

export const DEFAULT_TODO_MODEL_PATTERNS = [
  "nemochonk",
  "mistral-5-nano",
  "m5n",
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseMode(value: unknown): TodoMode | undefined {
  if (value === true) return "on";
  if (value === false) return "off";
  if (typeof value !== "string") return undefined;
  switch (value.trim().toLowerCase()) {
    case "auto":
      return "auto";
    case "on":
    case "true":
    case "1":
    case "all":
      return "on";
    case "off":
    case "false":
    case "0":
    case "disabled":
      return "off";
    default:
      return undefined;
  }
}

function normalizePatterns(value: unknown, fallback: string[]): string[] {
  let raw: unknown[];
  if (typeof value === "string") {
    raw = value.split(",");
  } else if (Array.isArray(value)) {
    raw = value;
  } else {
    return [...fallback];
  }
  const patterns = raw
    .filter((pattern): pattern is string => typeof pattern === "string")
    .map((pattern) => pattern.trim().toLowerCase())
    .filter((pattern) => pattern.length > 0);
  return [...new Set(patterns)];
}

/** Parse the settings-file shape without touching the filesystem. */
export function parseTodoConfig(value: unknown): TodoConfig {
  let mode: TodoMode = "auto";
  let patterns = [...DEFAULT_TODO_MODEL_PATTERNS];
  if (isRecord(value)) {
    mode = parseMode(value.enabled) ?? mode;
    patterns = normalizePatterns(value.models ?? value.patterns, patterns);
  } else {
    mode = parseMode(value) ?? mode;
  }
  return { mode, patterns };
}

/** Match a provider/model against the configured substring patterns. */
export function todoModelMatches(
  model: ModelRef | undefined,
  patterns: readonly string[],
): boolean {
  if (!model) return false;
  const haystack = `${model.provider ?? ""} ${model.id ?? ""}`.toLowerCase();
  return patterns.some(
    (pattern) => pattern === "*" || haystack.includes(pattern),
  );
}

/**
 * Decide whether the generic todo tool belongs in the active tool set.
 * Plannotator's submit tool marks its planning phase; todo yields to that
 * approval workflow instead of competing with it.
 */
export function shouldActivateTodo(
  model: ModelRef | undefined,
  config: TodoConfig,
  activeTools: readonly string[],
): boolean {
  if (config.mode === "off") return false;
  if (activeTools.includes("plannotator_submit_plan")) return false;
  if (config.mode === "on") return true;
  return todoModelMatches(model, config.patterns);
}

/** Read todo settings with the harness's normal trust and env precedence. */
export function readTodoConfig(cwd: string): TodoConfig {
  let config = parseTodoConfig(undefined);
  try {
    const resolved = resolveLittleCoderSettings(cwd);
    const trusted = isProjectTrustedFailClosed(
      cwd,
      resolved.defaultProjectTrust,
    );
    const configured = resolveKey(resolved, "todo", trusted);
    if (configured !== undefined) config = parseTodoConfig(configured);
  } catch {
    // Settings are optional; environment and defaults still work.
  }

  const littleCoderMode = parseMode(process.env.LITTLE_CODER_TODO);
  if (littleCoderMode) config.mode = littleCoderMode;
  if (process.env.PI_NEMOCHONK_TOOLS === "0") {
    // The upstream kill switch is an unconditional safety valve.
    config.mode = "off";
  }

  const envPatterns = process.env.LITTLE_CODER_TODO_MODELS;
  if (envPatterns !== undefined) {
    config.patterns = normalizePatterns(envPatterns, config.patterns);
  }
  return { mode: config.mode, patterns: [...config.patterns] };
}
