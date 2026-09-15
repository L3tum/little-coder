// Owner controls (P3) — first-class actions against the OWNING session, backed
// by the module-scope `pi` (ExtensionAPI) facade plus the `session_start`
// retained ctx.
//
// Validated by the retained-ctx spike (plans/webui-implementation-plan-v2.md,
// P3 spike 1): pi re-fires `session_start` on TUI `/new` and `/resume`, so the
// retained ctx is re-pointed to the fresh session each time; and both the
// retained ctx and the factory `pi` facade stay LIVE across that switch (no
// "stale ctx" throws). So these controls are safe to call from the 250 ms ops
// poll at any time.
//
// Each function returns a JSON-serializable result, or throws an Error whose
// message is user-facing (the server maps thrown Errors to HTTP 4xx).

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { buildPalette, type SlashPaletteEntry } from "./slash-palette.ts";

/** The subset of the retained ExtensionContext the controls rely on. */
export interface RetainedCtx {
  isIdle(): boolean;
  abort(): void;
  compact(options?: unknown): void;
  shutdown(): void;
  getContextUsage(): unknown;
  modelRegistry: { getAvailable(): Array<AvailableModel> };
  model?: { provider: string; id: string; name?: string } | null;
  cwd?: string;
}

/** Shape of the objects `pi.modelRegistry.getAvailable()` returns (subset used here). */
export interface AvailableModel {
  provider?: string;
  id?: string;
  name?: string;
}

export interface ModelInfo {
  provider: string;
  id: string;
  name?: string;
}

/** Canonical thinking levels (mirrors pi's THINKING_LEVEL_OPTIONS in dist/core/defaults.js). */
export const THINKING_LEVELS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;

export interface OwnerControls {
  listModels(): Promise<{ models: ModelInfo[]; current: ModelInfo | null }>;
  setModel(
    provider: string,
    id: string,
  ): Promise<{ provider: string; id: string; ok: boolean }>;
  getThinking(): { level: string; levels: string[] };
  setThinking(level: string): { level: string };
  getTools(): { active: string[]; all: string[] };
  setTools(names: string[]): { active: string[] };
  rename(name: string): { ok: true };
  compact(): { ok: true };
  stop(): { ok: true };
  quit(): { ok: true };
  usage(): Record<string, unknown> | null;
  isIdle(): boolean;
  commands(): SlashPaletteEntry[];
}

function toModelInfo(m: AvailableModel): ModelInfo {
  return {
    provider: String(m.provider ?? ""),
    id: String(m.id ?? ""),
    ...(typeof m.name === "string" ? { name: m.name } : {}),
  };
}

/**
 * @param pi the module-scope ExtensionAPI (factory arg).
 * @param getCtx a getter for the current retained ctx (re-pointed on every
 *   `session_start`); returns null before the first `session_start`.
 */
export function createOwnerControls(
  pi: ExtensionAPI,
  getCtx: () => RetainedCtx | null,
): OwnerControls {
  function requireCtx(): RetainedCtx {
    const c = getCtx();
    if (!c) throw new Error("session not ready (no session yet)");
    return c;
  }

  function requireString(v: unknown, what: string): string {
    if (typeof v !== "string" || v.length === 0) {
      throw new Error(`${what} must be a non-empty string`);
    }
    return v;
  }

  return {
    async listModels() {
      const c = requireCtx();
      const models = c.modelRegistry.getAvailable().map(toModelInfo);
      const current = c.model
        ? {
            provider: c.model.provider,
            id: c.model.id,
            ...(c.model.name ? { name: c.model.name } : {}),
          }
        : null;
      return { models, current };
    },

    async setModel(provider, id) {
      requireString(provider, "provider");
      requireString(id, "model id");
      const c = requireCtx();
      const available = c.modelRegistry.getAvailable();
      const model = available.find(
        (m) => m.provider === provider && m.id === id,
      );
      if (!model) {
        throw new Error(`model ${provider}/${id} is not in the available list`);
      }
      const ok = await pi.setModel(model as never);
      if (!ok) {
        throw new Error(
          `set model failed (no API key available for ${provider}/${id}?)`,
        );
      }
      return { provider, id, ok: true };
    },

    getThinking() {
      const level = pi.getThinkingLevel();
      return { level, levels: [...THINKING_LEVELS] };
    },

    setThinking(level) {
      if (
        !THINKING_LEVELS.includes(level as (typeof THINKING_LEVELS)[number])
      ) {
        throw new Error(
          `thinking level must be one of: ${THINKING_LEVELS.join(", ")}`,
        );
      }
      pi.setThinkingLevel(level as never);
      return { level };
    },

    getTools() {
      const active = pi.getActiveTools();
      const all = pi
        .getAllTools()
        .map((t) => (t as { name?: string }).name as string);
      return { active, all };
    },

    setTools(names) {
      if (!Array.isArray(names) || names.some((n) => typeof n !== "string")) {
        throw new Error("tools must be an array of tool names");
      }
      const all = new Set(
        pi.getAllTools().map((t) => (t as { name?: string }).name as string),
      );
      for (const n of names) {
        if (!all.has(n)) throw new Error(`unknown tool: ${n}`);
      }
      pi.setActiveTools(names);
      return { active: pi.getActiveTools() };
    },

    rename(name) {
      requireString(name, "session name");
      pi.setSessionName(name);
      return { ok: true as const };
    },

    compact() {
      requireCtx().compact();
      return { ok: true as const };
    },

    stop() {
      requireCtx().abort();
      return { ok: true as const };
    },

    quit() {
      requireCtx().shutdown();
      return { ok: true as const };
    },

    usage() {
      try {
        const u = requireCtx().getContextUsage();
        return (u as Record<string, unknown> | null) ?? null;
      } catch {
        return null;
      }
    },

    isIdle() {
      try {
        return requireCtx().isIdle();
      } catch {
        return true;
      }
    },

    commands() {
      let runtime: Array<{
        name: string;
        description?: string;
        argumentHint?: string;
        source?: string;
      }> = [];
      try {
        runtime = pi.getCommands() as never;
      } catch {
        runtime = [];
      }
      return buildPalette(runtime);
    },
  };
}
