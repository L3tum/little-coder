import type { Theme } from "@earendil-works/pi-coding-agent";
import {
  applyUsageScanEvent,
  createEmptyUsageScan,
  getUsageTokenTotal,
  isRecord,
  CUSTOM_COMPACTION_STATUS_KEY,
} from "./gather.ts";
import { collectHiddenExtensionStatusKeys } from "./powerline-config.ts";
import { getPreset } from "./presets.ts";
import { getDefaultColors } from "./theme.ts";
import { getGitStatus } from "./git-status.ts";
import { readCoreContextUsage } from "./context-usage.ts";
import { subagentActivityCounts } from "./subagent-tracker.ts";
import { dangerousActivityCounts } from "./dangerous-tracker.ts";
import { computeResponsiveLayout } from "./layout.ts";
import type { ColorScheme, SegmentContext } from "./types.ts";
import {
  LAYOUT_CACHE_TTL_MS,
  STREAMING_LAYOUT_CACHE_TTL_MS,
  EDITOR_STATUS_DEFER_MS,
  type PowerlineCtx,
  type PowerlineState,
} from "./state.ts";

// ═══════════════════════════════════════════════════════════════════════════
// Segment context builder + responsive layout cache
// ═══════════════════════════════════════════════════════════════════════════

export interface SegmentContextBuilder {
  buildSegmentContext(ctx: PowerlineCtx, theme: Theme): SegmentContext;
  getResponsiveLayout(
    width: number,
    theme: Theme,
  ): { topContent: string; secondaryContent: string };
}

export function createSegmentContextBuilder(
  state: PowerlineState,
): SegmentContextBuilder {
  function buildSegmentContext(
    ctx: PowerlineCtx,
    theme: Theme,
  ): SegmentContext {
    const presetDef = getPreset(state.config.preset);
    const colors: ColorScheme = presetDef.colors ?? getDefaultColors();

    // Build usage stats and get thinking level from session — incrementally:
    // walk only the branch tail appended since the last scan; full rescan
    // when the branch shrinks or its boundary event was replaced.
    const sessionEvents = ctx.sessionManager?.getBranch?.() ?? [];
    const eventCount = sessionEvents.length;
    const needsFullRescan =
      eventCount === 0 ||
      eventCount < state.usageScan.count ||
      (state.usageScan.count > 0 &&
        sessionEvents[state.usageScan.count - 1] !== state.usageScan.lastEvent);
    if (needsFullRescan) state.usageScan = createEmptyUsageScan();
    for (let i = state.usageScan.count; i < eventCount; i++) {
      const e = sessionEvents[i];
      if (isRecord(e)) applyUsageScanEvent(state.usageScan, e);
    }
    state.usageScan.count = eventCount;
    state.usageScan.lastEvent =
      eventCount > 0 ? sessionEvents[eventCount - 1] : null;

    let input = state.usageScan.input,
      output = state.usageScan.output,
      cacheRead = state.usageScan.cacheRead,
      cacheWrite = state.usageScan.cacheWrite,
      cost = state.usageScan.cost;
    const lastAssistant = state.usageScan.lastAssistant;
    const thinkingLevelFromSession = state.usageScan.thinkingLevel;

    // Add subagent usage (from child processes) to the totals
    if (state.subagentUsage) {
      input += state.subagentUsage.input;
      output += state.subagentUsage.output;
      cacheRead += state.subagentUsage.cacheRead;
      cacheWrite += state.subagentUsage.cacheWrite;
      cost += state.subagentUsage.cost;
    }

    // Calculate context percentage.
    const latestUsage = state.isStreaming
      ? (state.liveAssistantUsage ?? lastAssistant?.usage)
      : lastAssistant?.usage;
    const coreContextUsage =
      state.isStreaming && state.liveAssistantUsage
        ? null
        : readCoreContextUsage(ctx);
    const contextTokens =
      coreContextUsage?.contextTokens ??
      (latestUsage ? getUsageTokenTotal(latestUsage) : 0);
    const contextWindow =
      coreContextUsage?.contextWindow ?? ctx.model?.contextWindow ?? 0;
    const contextPercent =
      coreContextUsage?.contextPercent ??
      (contextWindow > 0 ? (contextTokens / contextWindow) * 100 : 0);

    // Get git status (cached per cwd — ctx.cwd, not the process cwd: a
    // session switch re-points the footer's repo).
    const gitBranch = state.footerDataRef?.getGitBranch() ?? null;
    const gitStatus = getGitStatus(gitBranch, ctx.cwd);
    const extensionStatuses =
      state.footerDataRef?.getExtensionStatuses() ?? new Map();
    const customItemsById = new Map(
      state.config.customItems.map((item) => [item.id, item]),
    );
    const hiddenExtensionStatusKeys = collectHiddenExtensionStatusKeys(
      state.config.customItems,
    );

    // Check if using OAuth subscription
    const usingSubscription = ctx.model
      ? (ctx.modelRegistry?.isUsingOAuth?.(ctx.model) ?? false)
      : false;

    const thinkingLevel =
      state.currentThinkingLevel ??
      thinkingLevelFromSession ??
      state.getThinkingLevelFn?.() ??
      "off";

    return {
      model: ctx.model,
      thinkingLevel,
      sessionId: ctx.sessionManager?.getSessionId?.(),
      cwd: ctx.cwd,
      usageStats: { input, output, cacheRead, cacheWrite, cost },
      contextPercent,
      contextWindow,
      autoCompactEnabled:
        ctx.settingsManager?.getCompactionSettings?.()?.enabled ?? true,
      customCompactionEnabled:
        state.customCompactionEnabled ||
        extensionStatuses.has(CUSTOM_COMPACTION_STATUS_KEY),
      usingSubscription,
      openaiUsageSnapshot: state.openaiUsageSnapshot,
      sessionStartTime: state.sessionStartTime,
      shellModeActive: state.bashModeActive,
      shellRunning: state.bashSession?.state.running ?? false,
      shellName: state.bashSession?.state.shellName ?? null,
      shellCwd: state.bashSession?.state.cwd ?? null,
      subagents: subagentActivityCounts(state.subagentActivity),
      dangerous: dangerousActivityCounts(state.dangerousActivity),
      git: gitStatus,
      extensionStatuses,
      hiddenExtensionStatusKeys,
      customItemsById,
      options: presetDef.segmentOptions ?? {},
      theme,
      colors,
    };
  }

  /**
   * Get cached responsive layout or compute fresh one.
   * The segment context scans session state, so keep it stable across render bursts.
   */
  function getResponsiveLayout(
    width: number,
    theme: Theme,
  ): { topContent: string; secondaryContent: string } {
    if (!state.currentCtx) {
      return { topContent: "", secondaryContent: "" };
    }

    const now = Date.now();
    const cacheTtl = state.isStreaming
      ? STREAMING_LAYOUT_CACHE_TTL_MS
      : LAYOUT_CACHE_TTL_MS;

    if (state.lastLayoutResult && state.lastLayoutWidth === width) {
      const msSinceInput = now - state.lastEditorInputAt;
      const typingRecently = msSinceInput < EDITOR_STATUS_DEFER_MS;

      if (
        !state.forceNextLayoutRecompute &&
        typingRecently &&
        (state.layoutDirty || now - state.lastLayoutTimestamp >= cacheTtl)
      ) {
        return state.lastLayoutResult;
      }

      if (!state.layoutDirty && now - state.lastLayoutTimestamp < cacheTtl) {
        return state.lastLayoutResult;
      }
    }

    const presetDef = getPreset(state.config.preset);
    const segmentCtx = buildSegmentContext(state.currentCtx, theme);

    state.lastLayoutWidth = width;
    state.lastLayoutResult = computeResponsiveLayout(
      segmentCtx,
      presetDef,
      width,
      state.config.customItems,
    );
    state.lastLayoutTimestamp = now;
    state.layoutDirty = false;
    state.forceNextLayoutRecompute = false;

    return state.lastLayoutResult;
  }

  return { buildSegmentContext, getResponsiveLayout };
}
