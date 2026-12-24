import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { BashTranscriptStore } from "./bash-mode/transcript.ts";
import { BashCompletionEngine } from "./bash-mode/completion.ts";
import {
  detectCustomCompactionEnabled,
  getRecentAgentContext,
  getUsageTokenTotal,
  isRecord,
  isSessionAssistantMessage,
  parseBashModeSettings,
  readPersistedStashHistory,
  readSettings,
  PRESET_NAMES,
} from "./gather.ts";
import { resolveShortcutConfig } from "./shortcuts-config.ts";
import {
  applySubagentEnd,
  applySubagentStart,
  applySubagentUpdate,
  createSubagentActivity,
} from "./subagent-tracker.ts";
import {
  createDangerousActivity,
  refreshDangerousActivity,
} from "./dangerous-tracker.ts";
import { parsePowerlineConfig } from "./powerline-config.ts";
import { invalidateGitBranch, invalidateGitStatus } from "./git-status.ts";
import {
  initVibeManager,
  onVibeAgentEnd,
  onVibeAgentStart,
  onVibeBeforeAgentStart,
  onVibeToolCall,
} from "./working-vibes.ts";
import {
  CONTEXT_STATUS_RENDER_MS,
  type PowerlineCtx,
  type PowerlineState,
} from "./state.ts";
import type { RenderScheduler } from "./render-scheduler.ts";
import type { WelcomeDismissScheduler } from "./welcome-dismiss.ts";
import type { OpenAIUsageController } from "./openai-usage.ts";
import type { EditorSetup } from "./editor-setup.ts";
import type { WelcomeSetup } from "./welcome-setup.ts";

// ═══════════════════════════════════════════════════════════════════════════
// pi.on event handlers
// ═══════════════════════════════════════════════════════════════════════════

/**
 * How long after a badge-tool call ends the footer re-reads the shared
 * dangerous-call store. The permission gate marks the store FIRE-AND-FORGET
 * (off the command path), so the write typically lands a few ms AFTER the
 * tool_execution events — this is the grace window that catches it.
 * Exported for the wiring test (it drives the timer explicitly).
 */
export const DANGEROUS_BADGE_REREAD_MS = 250;

export interface EventHooks {
  register(pi: ExtensionAPI): void;
}

export interface EventHooksDeps {
  state: PowerlineState;
  openai: OpenAIUsageController;
  editorSetup: EditorSetup;
  welcome: WelcomeSetup;
  fixedEditorTeardown(options?: { resetExtendedKeyboardModes?: boolean }): void;
  statusRenderScheduler: RenderScheduler;
  welcomeDismissScheduler: WelcomeDismissScheduler<PowerlineCtx>;
  requestStatusRender(delayMs?: number): void;
  requestImmediateStatusRender(options?: { deferDuringTyping?: boolean }): void;
  resetLayoutCache(): void;
}

export function createEventHooks(deps: EventHooksDeps): EventHooks {
  const state = deps.state;

  const mightChangeGitBranch = (cmd: string): boolean => {
    const gitBranchPatterns = [
      /\bgit\s+(checkout|switch|branch\s+-[dDmM]|merge|rebase|pull|reset|worktree)/,
      /\bgit\s+stash\s+(pop|apply)/,
    ];
    return gitBranchPatterns.some((p) => p.test(cmd));
  };

  function register(pi: ExtensionAPI) {
    // Dangerous-scope badge plumbing (see dangerous-tracker.ts): read this
    // session's shared-store record and re-render only when the visible
    // snapshot changed. Fail-safe end to end — the refresh never throws,
    // and a store failure just keeps the last-known badge.
    const sessionIdFor = (ctx: unknown): string | null => {
      try {
        const s = (
          ctx as { sessionManager?: { getSessionId?: () => unknown } }
        )?.sessionManager?.getSessionId?.();
        return typeof s === "string" ? s : null;
      } catch {
        return null;
      }
    };
    // A badge refresh may only ever fold the record of the session the footer
    // IS showing. pi hands out a ctx per event, but the session id inside it
    // is stable for the life of a session, so a ctx that carries a DIFFERENT
    // id belongs to a previous session (a tool_execution_end that lands after
    // a restart) and folding it would stamp the old session's flags onto the
    // new footer. Fail-open when either side has no id: a ctx without a
    // sessionManager must never switch the badge off.
    const isFooterSession = (ctx: unknown): boolean => {
      const current = sessionIdFor(state.currentCtx);
      if (current === null) return true;
      const mine = sessionIdFor(ctx);
      return mine === null || mine === current;
    };
    const refreshDangerousFor = (ctx: unknown): void => {
      if (!isFooterSession(ctx)) return;
      if (refreshDangerousActivity(state.dangerousActivity, sessionIdFor(ctx)))
        deps.requestStatusRender();
    };
    // The delayed re-read is the ONLY timer on the badge path, and it is the
    // only one that can outlive its session: the gate's mark is fire-and-
    // forget, so the callback runs up to DANGEROUS_BADGE_REREAD_MS after the
    // tool event. A session_start/session_tree/session_shutdown inside that
    // window swaps state.dangerousActivity for a FRESH box, and the pending
    // callback still closes over the OLD ctx — reading through it would paint
    // the PREVIOUS session's flags onto the NEW session's footer (stale
    // bleed). Two independent belts, both cheap:
    //   1. the handle is cancelled wherever dangerousActivity is reset, and
    //   2. the callback bails unless the session it was scheduled for is
    //      still the footer's session — checked BOTH by session generation
    //      (bumped by session_start/shutdown; authoritative even when pi
    //      hands the same sessionManager object to every ctx) and by session
    //      id (catches a branch/new session inside one generation).
    // Only one re-read is ever in flight (a newer badge call replaces it).
    let dangerousRereadTimer: ReturnType<typeof setTimeout> | null = null;
    const cancelDangerousReread = (): void => {
      if (dangerousRereadTimer === null) return;
      clearTimeout(dangerousRereadTimer);
      dangerousRereadTimer = null;
    };
    const scheduleDangerousReread = (ctx: unknown): void => {
      const ownerSessionId = sessionIdFor(ctx);
      const ownerGeneration = state.sessionGeneration;
      cancelDangerousReread();
      dangerousRereadTimer = setTimeout(() => {
        dangerousRereadTimer = null;
        if (state.sessionGeneration !== ownerGeneration) return;
        // Belt 2 lives in refreshDangerousFor (isFooterSession), which also
        // covers the case where the footer's session id moved within one
        // generation (a branch).
        if (ownerSessionId !== sessionIdFor(state.currentCtx)) return;
        refreshDangerousFor(ctx);
      }, DANGEROUS_BADGE_REREAD_MS);
    };
    const isDangerousBadgeTool = (toolName: string): boolean =>
      toolName === "bash" ||
      toolName === "Bash" ||
      toolName === "dangerous_tool";

    pi.on("session_start", async (event, ctx) => {
      state.bashSession?.dispose();
      state.bashSession = null;
      state.sessionGeneration++;
      state.sessionStartTime = Date.now();
      state.currentCtx = ctx;
      state.customCompactionEnabled = detectCustomCompactionEnabled(ctx.cwd);
      state.lastUserPrompt = "";
      state.isStreaming = false;
      state.liveAssistantUsage = null;
      state.subagentUsage = null;
      state.subagentActivity = createSubagentActivity();
      cancelDangerousReread();
      state.dangerousActivity = createDangerousActivity();
      refreshDangerousFor(ctx);
      state.stashedEditorText = null;

      const settings = readSettings(ctx.cwd);
      state.bashModeSettings = parseBashModeSettings(settings);
      state.resolvedShortcuts = resolveShortcutConfig(settings);
      state.showLastPrompt = settings.showLastPrompt !== false;
      state.config = parsePowerlineConfig(settings.powerline, PRESET_NAMES);
      state.stashedPromptHistory = readPersistedStashHistory();
      state.bashModeActive = false;
      state.bashTranscript = new BashTranscriptStore(state.bashModeSettings);
      state.bashCompletionEngine = new BashCompletionEngine();

      state.getThinkingLevelFn =
        typeof ctx.thinkingLevel !== "undefined"
          ? () => ctx.thinkingLevel as string
          : null;
      state.currentThinkingLevel = state.getThinkingLevelFn?.() ?? null;

      if (ctx.hasUI) {
        ctx.ui.setStatus("stash", undefined);
      }

      // Initialize vibe manager (needs modelRegistry from ctx)
      initVibeManager(ctx);

      if (state.enabled && ctx.hasUI) {
        deps.editorSetup.setup(ctx);
        if (event.reason === "startup") {
          if (settings.quietStartup === true) {
            deps.welcome.setupHeader(ctx);
          } else {
            deps.welcome.setupOverlay(ctx);
          }
        } else {
          deps.welcome.dismiss(ctx);
        }
      }

      void deps.openai.refresh(ctx);
      deps.openai.startTimer(ctx);
    });

    pi.on("session_shutdown", async () => {
      state.sessionGeneration++;
      cancelDangerousReread();
      state.dismissWelcomeOverlay?.();
      state.dismissWelcomeOverlay = null;
      state.welcomeHeaderActive = false;
      state.welcomeOverlayShouldDismiss = false;
      deps.welcomeDismissScheduler.cancel();
      deps.statusRenderScheduler.cancel();
      state.restoreFooterStatusRepaintHook?.();
      state.restoreFooterStatusRepaintHook = null;
      deps.fixedEditorTeardown({ resetExtendedKeyboardModes: true });
      state.stashShortcutInputUnsubscribe?.();
      state.stashShortcutInputUnsubscribe = null;
      state.bashSession?.dispose();
      state.bashSession = null;
      state.bashModeActive = false;
      state.currentCtx = null;
      state.footerDataRef = null;
      state.getThinkingLevelFn = null;
      state.currentThinkingLevel = null;
      state.liveAssistantUsage = null;
      state.subagentUsage = null;
      state.subagentActivity = createSubagentActivity();
      state.dangerousActivity = createDangerousActivity();
      deps.openai.stop();
      state.tuiRef = null;
      state.currentEditor = null;
      deps.resetLayoutCache();
    });

    // Invalidate git status on file changes, trigger re-render on potential branch changes
    pi.on("tool_result", async (event) => {
      // delete is included: it changes the working tree just like
      // write/edit (the powerline footer's git status must refresh).
      if (
        event.toolName === "write" ||
        event.toolName === "edit" ||
        event.toolName === "delete"
      ) {
        invalidateGitStatus();
      }
      // Check for bash commands that might change git branch
      if (event.toolName === "bash" && event.input?.command) {
        const cmd = String(event.input.command);
        if (mightChangeGitBranch(cmd)) {
          // Invalidate caches since working tree state changes with branch
          invalidateGitStatus();
          invalidateGitBranch();
          // Small delay to let git update, then re-render
          setTimeout(() => deps.requestStatusRender(), 100);
        }
      }
    });

    // Accumulate subagent usage so it shows in the footer
    pi.on("tool_result", async (event) => {
      if (event.toolName !== "subagent") return;
      const details = event.details;
      if (!isRecord(details) || !Array.isArray(details.results)) return;
      let input = 0,
        output = 0,
        cacheRead = 0,
        cacheWrite = 0,
        cost = 0;
      for (const r of details.results) {
        if (!r?.usage) continue;
        input += r.usage.input || 0;
        output += r.usage.output || 0;
        cacheRead += r.usage.cacheRead || 0;
        cacheWrite += r.usage.cacheWrite || 0;
        cost += r.usage.cost || 0;
      }
      if (!state.subagentUsage) {
        state.subagentUsage = {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          cost: 0,
        };
      }
      state.subagentUsage.input += input;
      state.subagentUsage.output += output;
      state.subagentUsage.cacheRead += cacheRead;
      state.subagentUsage.cacheWrite += cacheWrite;
      state.subagentUsage.cost += cost;
      deps.requestStatusRender();
    });

    // Live subagent activity for the `subagents` segment: pi emits the
    // start/update/end triple for EVERY tool call (gate-blocked and aborted
    // paths included — same pairing the tool-timeout extension relies on),
    // keyed by toolCallId, so the running count can never leak.
    pi.on("tool_execution_start", async (event) => {
      if (event.toolName !== "subagent") return;
      if (
        applySubagentStart(state.subagentActivity, event.toolCallId, event.args)
      )
        deps.requestStatusRender();
    });

    pi.on("tool_execution_update", async (event) => {
      if (event.toolName !== "subagent") return;
      if (
        applySubagentUpdate(
          state.subagentActivity,
          event.toolCallId,
          event.partialResult,
        )
      )
        deps.requestStatusRender();
    });

    pi.on("tool_execution_end", async (event) => {
      if (event.toolName !== "subagent") return;
      if (
        applySubagentEnd(
          state.subagentActivity,
          event.toolCallId,
          event.result,
          event.isError,
        )
      )
        deps.requestStatusRender();
    });

    // Dangerous-scope badge for the `dangerous` segment: the gate marks
    // the shared store during its tool_call hook (fire-and-forget — the
    // write lands ~ms later, deliberately OFF the command path) and
    // inside dangerous_tool execute. The start/end pair covers blocked
    // and executed calls alike (pi emits the triple on every path); the
    // delayed re-read catches the async mark landing after the event.
    pi.on("tool_execution_start", async (event, ctx) => {
      if (!isDangerousBadgeTool(event.toolName)) return;
      refreshDangerousFor(ctx);
    });
    pi.on("tool_execution_end", async (event, ctx) => {
      if (!isDangerousBadgeTool(event.toolName)) return;
      refreshDangerousFor(ctx);
      scheduleDangerousReread(ctx);
    });

    // Also catch user escape commands (! prefix)
    // Note: This fires BEFORE execution, so we use a longer delay and multiple re-renders
    // to ensure we catch the update after the command completes.
    pi.on("user_bash", async (event) => {
      if (mightChangeGitBranch(event.command)) {
        // Invalidate immediately so next render fetches fresh data
        invalidateGitStatus();
        invalidateGitBranch();
        // Multiple staggered re-renders to catch fast and slow commands
        setTimeout(() => deps.requestStatusRender(), 100);
        setTimeout(() => deps.requestStatusRender(), 300);
        setTimeout(() => deps.requestStatusRender(), 500);
      }
    });

    pi.on("model_select", async (event, ctx) => {
      state.currentCtx = ctx;
      state.openaiUsageSnapshot = undefined;
      void deps.openai.refresh(ctx, event.model.id);
      deps.requestStatusRender();
    });

    pi.on("thinking_level_select", async (event, ctx) => {
      state.currentCtx = ctx;
      state.currentThinkingLevel =
        state.getThinkingLevelFn?.() ??
        (typeof event.level === "string" ? event.level : null);
      deps.requestImmediateStatusRender({ deferDuringTyping: false });
    });

    pi.on("session_tree", async (_event, ctx) => {
      state.currentCtx = ctx;
      state.currentThinkingLevel = null;
      state.liveAssistantUsage = null;
      state.subagentUsage = null;
      state.subagentActivity = createSubagentActivity();
      cancelDangerousReread();
      state.dangerousActivity = createDangerousActivity();
      refreshDangerousFor(ctx);
      deps.requestImmediateStatusRender({ deferDuringTyping: false });
    });

    // Generate themed working message before agent starts (has access to user's prompt)
    pi.on("before_agent_start", async (event, ctx) => {
      state.lastUserPrompt = event.prompt;
      if (ctx.hasUI) {
        onVibeBeforeAgentStart(event.prompt, ctx.ui.setWorkingMessage);
      }
    });

    // Track streaming state (footer only shows status during streaming)
    // Also dismiss welcome when agent starts responding (handles `p "command"` case)
    pi.on("agent_start", async (_event, ctx) => {
      state.isStreaming = true;
      state.liveAssistantUsage = null;
      onVibeAgentStart();
      deps.welcome.dismiss(ctx);
      state.currentCtx = ctx;
    });

    pi.on("message_update", async (event, ctx) => {
      if (
        isSessionAssistantMessage(event.message) &&
        event.message.stopReason !== "error" &&
        event.message.stopReason !== "aborted" &&
        getUsageTokenTotal(event.message.usage) > 0
      ) {
        state.liveAssistantUsage = event.message.usage;
        state.currentCtx = ctx;
        state.layoutDirty = true;
        deps.statusRenderScheduler.schedule(CONTEXT_STATUS_RENDER_MS);
      }
    });

    pi.on("message_end", async (event, ctx) => {
      state.currentCtx = ctx;
      if (isSessionAssistantMessage(event.message)) {
        if (
          event.message.stopReason === "error" ||
          event.message.stopReason === "aborted"
        ) {
          state.liveAssistantUsage = null;
        } else if (getUsageTokenTotal(event.message.usage) > 0) {
          state.liveAssistantUsage = event.message.usage;
        }
      }
      deps.requestImmediateStatusRender({ deferDuringTyping: false });
    });

    pi.on("turn_end", async (_event, ctx) => {
      state.currentCtx = ctx;
      void deps.openai.refresh(ctx);
      deps.requestImmediateStatusRender({ deferDuringTyping: false });
    });

    // Also dismiss on tool calls (agent is working) + refresh vibe if rate limit allows
    pi.on("tool_call", async (event, ctx) => {
      deps.welcome.dismiss(ctx);
      if (ctx.hasUI) {
        // Extract recent agent context from session for richer vibe generation
        const agentContext = getRecentAgentContext(ctx);
        onVibeToolCall(
          event.toolName,
          event.input,
          ctx.ui.setWorkingMessage,
          agentContext,
        );
      }
    });

    pi.on("agent_end", async (_event, ctx) => {
      state.isStreaming = false;
      state.liveAssistantUsage = null;
      state.currentCtx = ctx;
      if (ctx.hasUI) {
        onVibeAgentEnd(ctx.ui.setWorkingMessage); // working-vibes internal state + reset message
        if (state.stashedEditorText !== null) {
          if (ctx.ui.getEditorText().trim() === "") {
            ctx.ui.setEditorText(state.stashedEditorText);
            state.stashedEditorText = null;
            ctx.ui.setStatus("stash", undefined);
            ctx.ui.notify("Stash restored", "info");
          } else {
            ctx.ui.notify(
              "Stash preserved — clear editor then Alt+S to restore",
              "info",
            );
          }
        }
      }
      deps.requestStatusRender();
    });
  }

  return { register };
}
