import type { PowerlineCtx, PowerlineState } from "./state.ts";
import { OPENAI_USAGE_REFRESH_MS } from "./state.ts";
import { isOpenAISubscriptionModel } from "./gather.ts";
import {
  parseUsageSnapshot,
  requestCodexUsage,
} from "./vendor/pi-better-openai/usage.ts";

// ═══════════════════════════════════════════════════════════════════════════
// OpenAI (Codex) usage refresh
// ═══════════════════════════════════════════════════════════════════════════

export interface OpenAIUsageController {
  refresh(ctx: PowerlineCtx, modelId?: string): Promise<void>;
  startTimer(ctx: PowerlineCtx): void;
  /** Stop the timer, abort in-flight requests, drop the snapshot. */
  stop(): void;
}

export function createOpenAIUsageController(
  state: PowerlineState,
  deps: { requestImmediateStatusRender: () => void },
): OpenAIUsageController {
  async function refresh(ctx: PowerlineCtx, modelId = ctx.model?.id) {
    if (!isOpenAISubscriptionModel(ctx)) {
      state.openaiUsageSnapshot = undefined;
      deps.requestImmediateStatusRender();
      return;
    }

    state.openaiUsageAbortController?.abort();
    const controller = new AbortController();
    state.openaiUsageAbortController = controller;
    try {
      const usage = await requestCodexUsage(controller.signal);
      if (usage) {
        state.openaiUsageSnapshot = parseUsageSnapshot(usage, modelId);
      }
    } catch {
      // Keep the previous snapshot; the next timer/turn will retry.
    } finally {
      if (state.openaiUsageAbortController === controller) {
        state.openaiUsageAbortController = undefined;
      }
      deps.requestImmediateStatusRender();
    }
  }

  function startTimer(ctx: PowerlineCtx) {
    if (state.openaiUsageTimer) clearInterval(state.openaiUsageTimer);
    state.openaiUsageTimer = setInterval(
      () => void refresh(ctx),
      OPENAI_USAGE_REFRESH_MS,
    );
  }

  function stop() {
    state.openaiUsageSnapshot = undefined;
    if (state.openaiUsageTimer) clearInterval(state.openaiUsageTimer);
    state.openaiUsageTimer = undefined;
    state.openaiUsageAbortController?.abort();
    state.openaiUsageAbortController = undefined;
  }

  return { refresh, startTimer, stop };
}
