import type {
  ExtensionAPI,
  ReadonlyFooterDataProvider,
} from "@earendil-works/pi-coding-agent";
import { BashTranscriptStore } from "./bash-mode/transcript.ts";
import { BashCompletionEngine } from "./bash-mode/completion.ts";
import { createSubagentActivity } from "./subagent-tracker.ts";
import { createDangerousActivity } from "./dangerous-tracker.ts";
import {
  createEmptyUsageScan,
  parseBashModeSettings,
  readPersistedStashHistory,
  readSettings,
  PRESET_NAMES,
} from "./gather.ts";
import { parsePowerlineConfig } from "./powerline-config.ts";
import { resolveShortcutConfig } from "./shortcuts-config.ts";
import {
  EDITOR_STATUS_DEFER_MS,
  STATUS_RENDER_DEBOUNCE_MS,
  type PowerlineCtx,
  type PowerlineState,
} from "./state.ts";
import { createRenderScheduler } from "./render-scheduler.ts";
import { createWelcomeDismissScheduler } from "./welcome-dismiss.ts";
import { createOpenAIUsageController } from "./openai-usage.ts";
import { createSegmentContextBuilder } from "./segment-context.ts";
import { createLineRenderers } from "./layout.ts";
import { createStashController } from "./stash.ts";
import { createChatJumpController } from "./chat-jump.ts";
import { createBashController } from "./bash-controller.ts";
import { createFixedEditorController } from "./fixed-editor-controller.ts";
import { createWelcomeSetup, type WelcomeSetup } from "./welcome-setup.ts";
import { installFooterStatusRepaintHook } from "./footer-repaint.ts";
import { createEditorSetup } from "./editor-setup.ts";
import { createCommandHandlers } from "./commands.ts";
import { createEventHooks } from "./hooks.ts";

// little-coder augments pi's ExtensionContext at runtime with a settings
// manager (compaction settings, …) that pi's published types do not declare.
// Every ctx in this extension is a pi ExtensionContext plus that addition.

// ═══════════════════════════════════════════════════════════════════════════
// Powerline footer (orchestrator)
//
// All behaviour lives in focused submodules:
//   - state.ts: the shared mutable state box + timing constants
//   - gather.ts: settings/prompts/usage data gathering
//   - segment-context.ts: segment context + responsive layout cache
//   - segments.ts / layout.ts: segment definitions + line/widget renderers
//   - stash.ts / chat-jump.ts / bash-controller.ts: interaction controllers
//   - fixed-editor-controller.ts: terminal split compositor
//   - welcome-setup.ts / welcome-dismiss.ts / render-scheduler.ts
//   - editor-setup.ts: custom editor factory + input/render wrappers
//   - commands.ts / hooks.ts: pi.registerCommand / pi.on wiring
//   - openai-usage.ts: Codex usage refresh
// This file owns the startup config, the state box, and the wiring.
// ═══════════════════════════════════════════════════════════════════════════

export default function powerlineFooter(pi: ExtensionAPI) {
  const startupSettings = readSettings();
  const bashModeSettings = parseBashModeSettings(startupSettings);

  const state: PowerlineState = {
    config: parsePowerlineConfig(startupSettings.powerline, PRESET_NAMES),
    customCompactionEnabled: false,
    resolvedShortcuts: resolveShortcutConfig(startupSettings),
    bashModeSettings,

    enabled: true,
    sessionStartTime: Date.now(),
    sessionGeneration: 0,
    currentCtx: null,
    footerDataRef: null,
    getThinkingLevelFn: null,
    currentThinkingLevel: null,
    liveAssistantUsage: null,
    subagentUsage: null,
    subagentActivity: createSubagentActivity(),
    dangerousActivity: createDangerousActivity(),
    openaiUsageSnapshot: undefined,
    openaiUsageTimer: undefined,
    openaiUsageAbortController: undefined,
    isStreaming: false,
    tuiRef: null,
    restoreFooterStatusRepaintHook: null,
    fixedEditorCompositor: null,
    fixedStatusContainer: null,
    fixedEditorContainer: null,
    fixedWidgetContainerAbove: null,
    fixedWidgetContainerBelow: null,
    stashShortcutInputUnsubscribe: null,
    dismissWelcomeOverlay: null,
    welcomeHeaderActive: false,
    welcomeOverlayShouldDismiss: false,
    lastUserPrompt: "",
    showLastPrompt: true,
    stashedEditorText: null,
    stashedPromptHistory: readPersistedStashHistory(),
    currentEditor: null,
    bashModeActive: false,
    bashTranscript: new BashTranscriptStore(bashModeSettings),
    bashCompletionEngine: new BashCompletionEngine(),
    bashSession: null,

    lastLayoutWidth: 0,
    lastLayoutResult: null,
    lastLayoutTimestamp: 0,
    layoutDirty: true,
    forceNextLayoutRecompute: false,
    lastEditorInputAt: 0,

    usageScan: createEmptyUsageScan(),
  };

  // ── Render scheduling ─────────────────────────────────────────────

  let welcomeRef: WelcomeSetup | null = null;
  const welcomeDismissScheduler = createWelcomeDismissScheduler({
    dismiss: (ctx: PowerlineCtx) => welcomeRef?.dismiss(ctx),
    getGeneration: () => state.sessionGeneration,
    isEnabled: () => state.enabled,
  });

  const statusRenderScheduler = createRenderScheduler(() => {
    const msSinceInput = Date.now() - state.lastEditorInputAt;
    if (
      state.layoutDirty &&
      !state.forceNextLayoutRecompute &&
      msSinceInput < EDITOR_STATUS_DEFER_MS
    ) {
      statusRenderScheduler.schedule(
        Math.max(0, EDITOR_STATUS_DEFER_MS - msSinceInput),
      );
      return;
    }

    state.tuiRef?.requestRender();
  }, STATUS_RENDER_DEBOUNCE_MS);

  const resetLayoutCache = () => {
    state.lastLayoutResult = null;
    state.layoutDirty = true;
  };

  const requestStatusRender = (delayMs?: number) => {
    state.layoutDirty = true;
    statusRenderScheduler.schedule(delayMs);
  };

  const requestImmediateStatusRender = (
    options: { deferDuringTyping?: boolean } = {},
  ) => {
    state.layoutDirty = true;
    if (
      options.deferDuringTyping !== false &&
      Date.now() - state.lastEditorInputAt < EDITOR_STATUS_DEFER_MS
    ) {
      statusRenderScheduler.schedule();
      return;
    }

    state.forceNextLayoutRecompute = true;
    statusRenderScheduler.cancel();
    statusRenderScheduler.schedule(0);
  };

  // ── Controllers ───────────────────────────────────────────────────

  const openai = createOpenAIUsageController(state, {
    requestImmediateStatusRender,
  });

  const segmentCtxBuilder = createSegmentContextBuilder(state);

  const renderers = createLineRenderers(state, {
    getResponsiveLayout: segmentCtxBuilder.getResponsiveLayout,
    requestStatusRender,
    resetLayoutCache,
  });

  const chatJump = createChatJumpController(state);

  const bash = createBashController(state, { requestStatusRender });

  const stash = createStashController(state, {
    jumpChatToBottom: (ctx) => chatJump.jumpChatToBottom(ctx),
    jumpToChatMessage: (ctx, role, direction) =>
      chatJump.jumpToChatMessage(ctx, role, direction),
    setBashModeActive: (value, ctx) => bash.setBashModeActive(value, ctx),
  });

  const fixedEditor = createFixedEditorController(state, {
    copyTextToClipboard: (ctx, text, successMessage) =>
      stash.copyTextToClipboard(ctx, text, successMessage),
    renderers,
  });

  const welcome = createWelcomeSetup(state, welcomeDismissScheduler);
  welcomeRef = welcome;

  const editorSetup = createEditorSetup(state, {
    requestStatusRender,
    renderers,
    fixedEditor,
    bash,
    chatJump,
    stash,
    welcome,
    footerRepaint: {
      install: (footerData: ReadonlyFooterDataProvider) =>
        installFooterStatusRepaintHook(
          state,
          footerData,
          requestImmediateStatusRender,
        ),
    },
  });

  const fixedEditorTeardown = (options?: {
    resetExtendedKeyboardModes?: boolean;
  }) => fixedEditor.teardown(options);

  const commands = createCommandHandlers({
    state,
    editorSetup,
    bash,
    stash,
    fixedEditor,
    fixedEditorTeardown,
    statusRenderScheduler,
    welcomeDismissScheduler,
    requestStatusRender,
    resetLayoutCache,
  });

  const hooks = createEventHooks({
    state,
    openai,
    editorSetup,
    welcome,
    fixedEditorTeardown,
    statusRenderScheduler,
    welcomeDismissScheduler,
    requestStatusRender,
    requestImmediateStatusRender,
    resetLayoutCache,
  });

  // Track session start
  hooks.register(pi);

  // Commands + shortcuts
  commands.register(pi);
}
