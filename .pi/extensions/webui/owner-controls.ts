// Owner controls (P3) — first-class actions against the OWNING session, backed
// by the CURRENT instance's `pi` (ExtensionAPI) facade plus its
// `session_start` retained ctx, both resolved LAZILY through getters.
//
// pi re-fires `session_start` on TUI `/new` and `/resume` — and re-runs the
// extension FACTORY for the new session (fresh `pi` facade; the old one's
// runtime is invalidated, and using it throws "stale ctx"). So both the pi
// facade and the ctx must be re-pointed at the live instance on every
// `session_start`; the controls must never hold a captured reference to a
// previous session's `pi` or ctx.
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
 * @param getPi a getter for the CURRENT instance's ExtensionAPI (factory
 *   arg) — re-pointed on every `session_start`; returns null before the
 *   first `session_start` (or while detached between sessions).
 * @param getCtx a getter for the current retained ctx (re-pointed on every
 *   `session_start`); returns null before the first `session_start`.
 */
export function createOwnerControls(
  getPi: () => ExtensionAPI | null,
  getCtx: () => RetainedCtx | null,
): OwnerControls {
  function requireCtx(): RetainedCtx {
    const c = getCtx();
    if (!c) throw new Error("session not ready (no session yet)");
    return c;
  }

  function requirePi(): ExtensionAPI {
    const p = getPi();
    if (!p) throw new Error("session not ready (no session yet)");
    return p;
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
      const ok = await requirePi().setModel(model as never);
      if (!ok) {
        throw new Error(
          `set model failed (no API key available for ${provider}/${id}?)`,
        );
      }
      return { provider, id, ok: true };
    },

    getThinking() {
      const level = requirePi().getThinkingLevel();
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
      requirePi().setThinkingLevel(level as never);
      return { level };
    },

    getTools() {
      const pi = requirePi();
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
      const pi = requirePi();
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
      requirePi().setSessionName(name);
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
        runtime = requirePi().getCommands() as never;
      } catch {
        runtime = [];
      }
      return buildPalette(runtime);
    },
  };
}
