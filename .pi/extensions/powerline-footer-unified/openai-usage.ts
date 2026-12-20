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
  /** Clear the interval only (keeps snapshot/abort state — the full teardown
   *  lives in stop()). */
  function stopTimer(): void {
    if (state.openaiUsageTimer) clearInterval(state.openaiUsageTimer);
    state.openaiUsageTimer = undefined;
  }

  /** The ctx to act on: the freshest one the hooks have seen (the timer's
   *  captured ctx goes stale across model switches otherwise). */
  function liveCtx(ctx: PowerlineCtx): PowerlineCtx {
    return state.currentCtx ?? ctx;
  }

  async function refresh(ctx: PowerlineCtx, modelId = ctx.model?.id) {
    const target = liveCtx(ctx);
    if (!isOpenAISubscriptionModel(target)) {
      // Nothing to poll while the active model is not an OpenAI
      // subscription: the snapshot renders ONLY then (cost segment, using-
      // Subscription branch), so a running timer would just wake every
      // OPENAI_USAGE_REFRESH_MS to repaint an unchanged footer. Stop it;
      // model_select / turn_end refreshes restart it on demand (below).
      stopTimer();
      if (state.openaiUsageSnapshot !== undefined) {
        state.openaiUsageSnapshot = undefined;
        deps.requestImmediateStatusRender();
      }
      return;
    }
    // Subscribed: keep the periodic refresh running (idempotent — this is
    // the "restart on demand" path for a model_select INTO a subscription
    // model when session_start found none and never started the timer).
    startTimer(target);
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
    const target = liveCtx(ctx);
    // Idle-cost gate: an OpenAI subscription model must be active, else no
    // interval at all (see refresh() for the symmetric stop).
    if (!isOpenAISubscriptionModel(target)) {
      stopTimer();
      return;
    }
    if (state.openaiUsageTimer) return; // already running — do not double-arm
    state.openaiUsageTimer = setInterval(() => {
      // Re-read state.currentCtx every tick: a mid-session model switch must
      // not leave the timer polling for the model captured at start.
      void refresh(liveCtx(target));
    }, OPENAI_USAGE_REFRESH_MS);
  }

  function stop() {
    state.openaiUsageSnapshot = undefined;
    stopTimer();
    state.openaiUsageAbortController?.abort();
    state.openaiUsageAbortController = undefined;
  }

  return { refresh, startTimer, stop };
}
