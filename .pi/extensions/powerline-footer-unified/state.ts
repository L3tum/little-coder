import type {
  ExtensionContext,
  ReadonlyFooterDataProvider,
} from "@earendil-works/pi-coding-agent";
import type { Component, TUI } from "@earendil-works/pi-tui";
import type { BashModeEditor } from "./bash-mode/editor.ts";
import type { PowerlineConfig } from "./powerline-config.ts";
import type { PowerlineShortcuts } from "./shortcuts-config.ts";
import type { BashModeSettings } from "./bash-mode/types.ts";
import type { BashTranscriptStore } from "./bash-mode/transcript.ts";
import type { BashCompletionEngine } from "./bash-mode/completion.ts";
import type { ManagedBashSession } from "./bash-mode/bash-session.ts";
import type { TerminalSplitCompositor } from "./fixed-editor/terminal-split.ts";
import type { UsageSnapshot } from "./vendor/pi-better-openai/usage.ts";
import type { SubagentActivity } from "./subagent-tracker.ts";
import type { DangerousActivity } from "./dangerous-tracker.ts";
import type {
  SessionAssistantUsage,
  SessionUsageScan,
  SubagentUsage,
} from "./gather.ts";

// little-coder augments pi's ExtensionContext at runtime with a settings
// manager (compaction settings, …) that pi's published types do not declare.
// Every ctx in this extension is a pi ExtensionContext plus that addition.
export type PowerlineCtx = ExtensionContext & {
  settingsManager?: {
    getCompactionSettings?: () => { enabled?: boolean } | undefined;
  };
};

// All mutable runtime state of the powerline footer extension, kept in one
// box so the focused submodules (gather, layout, stash, bash controller,
// editor setup, …) share it without owning it. The entry point (index.ts)
// creates the box and mutates it through the same fields the original
// single-module closure used.
export interface PowerlineState {
  config: PowerlineConfig;
  customCompactionEnabled: boolean;
  resolvedShortcuts: PowerlineShortcuts;
  bashModeSettings: BashModeSettings;

  enabled: boolean;
  sessionStartTime: number;
  sessionGeneration: number;
  currentCtx: PowerlineCtx | null;
  footerDataRef: ReadonlyFooterDataProvider | null;
  getThinkingLevelFn: (() => string) | null;
  currentThinkingLevel: string | null;
  liveAssistantUsage: SessionAssistantUsage | null;
  subagentUsage: SubagentUsage | null;
  /** Live subagent task activity (running / done / failed) for the
   *  `subagents` footer segment; session-branch scoped like subagentUsage. */
  subagentActivity: SubagentActivity;
  // Dangerous-scope call flags for this session (see dangerous-tracker.ts:
  // fed by the shared dangerous-call store, rendered by the `dangerous`
  // footer segment).
  dangerousActivity: DangerousActivity;
  openaiUsageSnapshot: UsageSnapshot | undefined;
  openaiUsageTimer: NodeJS.Timeout | undefined;
  openaiUsageAbortController: AbortController | undefined;
  isStreaming: boolean;
  tuiRef: TUI | null;
  restoreFooterStatusRepaintHook: (() => void) | null;
  fixedEditorCompositor: TerminalSplitCompositor | null;
  fixedStatusContainer: Component | null;
  fixedEditorContainer: Component | null;
  fixedWidgetContainerAbove: Component | null;
  fixedWidgetContainerBelow: Component | null;
  stashShortcutInputUnsubscribe: (() => void) | null;
  dismissWelcomeOverlay: (() => void) | null;
  welcomeHeaderActive: boolean;
  welcomeOverlayShouldDismiss: boolean;
  lastUserPrompt: string;
  showLastPrompt: boolean;
  stashedEditorText: string | null;
  stashedPromptHistory: string[];
  currentEditor: BashModeEditor | null;
  bashModeActive: boolean;
  bashTranscript: BashTranscriptStore;
  bashCompletionEngine: BashCompletionEngine;
  bashSession: ManagedBashSession | null;

  // Cache for the top and secondary powerline widgets.
  lastLayoutWidth: number;
  lastLayoutResult: {
    topContent: string;
    secondaryContent: string;
  } | null;
  lastLayoutTimestamp: number;
  layoutDirty: boolean;
  forceNextLayoutRecompute: boolean;
  lastEditorInputAt: number;

  // Incremental session usage scan (consumed by buildSegmentContext).
  usageScan: SessionUsageScan;
}

// Layout / render timing constants
export const LAYOUT_CACHE_TTL_MS = 250;
export const STREAMING_LAYOUT_CACHE_TTL_MS = 1000;
export const STATUS_RENDER_DEBOUNCE_MS = 33;
export const CONTEXT_STATUS_RENDER_MS = 250;
export const EDITOR_STATUS_DEFER_MS = 150;
export const OPENAI_USAGE_REFRESH_MS = 60_000;
