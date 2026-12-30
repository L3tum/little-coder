import type {
  KeybindingsManager,
  ReadonlyFooterDataProvider,
  Theme,
} from "@earendil-works/pi-coding-agent";
import type {
  AutocompleteProvider,
  EditorTheme,
  TUI,
} from "@earendil-works/pi-tui";
import {
  BashAutocompleteProvider,
  ModeAwareAutocompleteProvider,
  OneOffBashAutocompleteProvider,
  getOneOffBashCommandContext,
} from "./bash-mode/completion.ts";
import { BashModeEditor } from "./bash-mode/editor.ts";
import {
  restorePromptHistory,
  snapshotPromptHistory,
  trackPromptHistory,
} from "./prompt-history.ts";
import { getShellCwd, getShellPath } from "./bash-controller.ts";
import { isStashShortcutInput } from "./stash.ts";
import { getCurrentEditorText, hasNonWhitespaceText } from "./gather.ts";
import { ansi, getFgAnsiCode } from "./colors.ts";
import type { LineRenderers } from "./layout.ts";
import type { FixedEditorController } from "./fixed-editor-controller.ts";
import type { BashController } from "./bash-controller.ts";
import type { ChatJumpController } from "./chat-jump.ts";
import type { StashController } from "./stash.ts";
import type { WelcomeSetup } from "./welcome-setup.ts";
import type { PowerlineCtx, PowerlineState } from "./state.ts";
import { runFooterStatusRepaintRestore } from "./footer-repaint.ts";

// ═══════════════════════════════════════════════════════════════════════════
// Custom editor setup (BashModeEditor factory + input/render wrappers)
// ═══════════════════════════════════════════════════════════════════════════

export interface EditorSetup {
  setup(ctx: PowerlineCtx): void;
}

export interface EditorSetupDeps {
  requestStatusRender(delayMs?: number): void;
  renderers: LineRenderers;
  fixedEditor: FixedEditorController;
  bash: BashController;
  chatJump: ChatJumpController;
  stash: StashController;
  welcome: WelcomeSetup;
  footerRepaint: { install(footerData: ReadonlyFooterDataProvider): void };
}

export function createEditorSetup(
  state: PowerlineState,
  deps: EditorSetupDeps,
): EditorSetup {
  function setup(ctx: PowerlineCtx) {
    snapshotPromptHistory(state.currentEditor);
    if (!state.enabled) {
      return;
    }

    state.stashShortcutInputUnsubscribe?.();
    state.stashShortcutInputUnsubscribe =
      typeof ctx.ui.onTerminalInput === "function"
        ? ctx.ui.onTerminalInput((data: string) => {
            if (!state.enabled || !ctx.hasUI || state.tuiRef?.hasOverlay?.()) {
              return undefined;
            }
            if (isStashShortcutInput(data)) {
              deps.stash.stashOrRestoreEditorText(ctx);
              deps.welcome.scheduleDismiss(ctx);
              state.tuiRef?.requestRender();
              return { consume: true };
            }

            const powerlineShortcutAction =
              deps.stash.getPowerlineShortcutAction(data);
            if (!powerlineShortcutAction) {
              return undefined;
            }

            deps.stash.runPowerlineShortcut(ctx, powerlineShortcutAction);
            deps.welcome.scheduleDismiss(ctx);
            state.tuiRef?.requestRender();
            return { consume: true };
          })
        : null;

    deps.fixedEditor.teardown();
    ctx.ui.setWidget("powerline-top", undefined);
    ctx.ui.setWidget("powerline-secondary", undefined);
    ctx.ui.setWidget("powerline-bash-transcript", undefined);
    ctx.ui.setWidget("powerline-status", undefined);
    ctx.ui.setWidget("powerline-last-prompt", undefined);

    let autocompleteFixed = false;

    const editorFactory = (
      tui: TUI,
      editorTheme: EditorTheme,
      keybindings: KeybindingsManager,
    ) => {
      const editor = new BashModeEditor(tui, editorTheme, keybindings, {
        keybindings,
        isBashModeActive: () => state.bashModeActive,
        isShellRunning: () => state.bashSession?.state.running ?? false,
        onExitBashMode: () => {
          void deps.bash.setBashModeActive(false, ctx);
        },
        onSubmitCommand: (command) =>
          void deps.bash.runShellCommand(command, ctx),
        onEditorSubmit: () => deps.chatJump.followSubmittedEditorToBottom(),
        editorBoundaryShortcuts: {
          start: state.resolvedShortcuts.editorStart,
          end: state.resolvedShortcuts.editorEnd,
        },
        onInterrupt: () => {
          state.bashSession?.interrupt();
          ctx.ui.notify("Sent interrupt to shell", "info");
        },
        onNotify: (message, level = "info") => ctx.ui.notify(message, level),
        getHistoryEntries: (prefix) => deps.bash.getShellHistoryEntries(prefix),
        getHistoryCwd: () => getShellCwd(state),
        resolveGhostSuggestion: async (text, signal) => {
          const oneOffBash = getOneOffBashCommandContext(text);
          if (oneOffBash) {
            const ghost = await state.bashCompletionEngine.getGhostSuggestion(
              oneOffBash.command,
              getShellCwd(state),
              getShellPath(),
              signal,
            );
            return ghost
              ? { ...ghost, value: `${oneOffBash.prefix}${ghost.value}` }
              : null;
          }

          return state.bashCompletionEngine.getGhostSuggestion(
            text,
            getShellCwd(state),
            getShellPath(),
            signal,
          );
        },
      });

      const getInstalledAutocompleteProvider = ():
        AutocompleteProvider | undefined => {
        const candidate = Reflect.get(editor, "autocompleteProvider");
        if (!candidate || typeof candidate !== "object") {
          return undefined;
        }
        if (typeof Reflect.get(candidate, "getSuggestions") !== "function") {
          return undefined;
        }
        if (typeof Reflect.get(candidate, "applyCompletion") !== "function") {
          return undefined;
        }
        return candidate;
      };

      const attachAutocompleteProvider = (): boolean => {
        if (editor.hasWrappedProvider()) return true;
        const defaultProvider = getInstalledAutocompleteProvider();
        if (!defaultProvider) return false;

        const bashProvider = new BashAutocompleteProvider();
        const oneOffBashProvider = new OneOffBashAutocompleteProvider();
        editor.installAutocompleteProvider(
          new ModeAwareAutocompleteProvider(
            defaultProvider,
            bashProvider,
            oneOffBashProvider,
            () => state.bashModeActive,
          ),
        );
        return true;
      };

      let inheritedOnSubmit: unknown;
      Object.defineProperty(editor, "onSubmit", {
        configurable: true,
        get: () => inheritedOnSubmit,
        set(handler: unknown) {
          inheritedOnSubmit =
            typeof handler === "function"
              ? (text: string) => {
                  deps.chatJump.followSubmittedEditorToBottom();
                  handler(text);
                }
              : handler;
        },
      });

      state.currentEditor = editor;
      trackPromptHistory(editor);
      restorePromptHistory(editor);
      attachAutocompleteProvider();

      const originalHandleInput = editor.handleInput.bind(editor);
      editor.handleInput = (data: string) => {
        state.lastEditorInputAt = Date.now();

        if (isStashShortcutInput(data)) {
          deps.stash.stashOrRestoreEditorText(ctx);
          deps.welcome.scheduleDismiss(ctx);
          return;
        }

        const powerlineShortcutAction =
          deps.stash.getPowerlineShortcutAction(data);
        if (powerlineShortcutAction) {
          deps.stash.runPowerlineShortcut(ctx, powerlineShortcutAction);
          deps.welcome.scheduleDismiss(ctx);
          return;
        }

        if (!autocompleteFixed && !getInstalledAutocompleteProvider()) {
          autocompleteFixed = true;
          snapshotPromptHistory(editor);
          ctx.ui.setEditorComponent(editorFactory);
          if (state.config.fixedEditor) {
            deps.fixedEditor.install(ctx, tui);
          }
          state.currentEditor?.handleInput(data);
          return;
        }

        attachAutocompleteProvider();
        const followUpText = keybindings.matches(data, "app.message.followUp")
          ? getCurrentEditorText(ctx, editor)
          : "";
        deps.welcome.scheduleDismiss(ctx);
        originalHandleInput(data);
        if (
          hasNonWhitespaceText(followUpText) &&
          !hasNonWhitespaceText(getCurrentEditorText(ctx, editor))
        ) {
          deps.chatJump.followSubmittedEditorToBottom();
        }
      };

      const originalRender = editor.render.bind(editor);
      editor.render = (width: number): string[] => {
        if (width < 10) {
          return originalRender(width);
        }

        const bc = (s: string) => `${getFgAnsiCode("sep")}${s}${ansi.reset}`;
        const promptGlyph = state.bashModeActive ? "$" : ">";
        const prompt = `${ansi.getFgAnsi(200, 200, 200)}${promptGlyph}${ansi.reset}`;
        const promptPrefix = ` ${prompt} `;
        const contPrefix = "   ";
        const contentWidth = Math.max(1, width - 3);
        const lines = originalRender(contentWidth);

        if (lines.length === 0) return lines;

        let bottomBorderIndex = lines.length - 1;
        for (let i = lines.length - 1; i >= 1; i--) {
          const stripped = lines[i]?.replace(/\x1b\[[0-9;]*m/g, "") || "";
          if (stripped.length > 0 && /^─{3,}/.test(stripped)) {
            bottomBorderIndex = i;
            break;
          }
        }

        const result: string[] = [];
        result.push(" " + bc("─".repeat(width - 2)));

        for (let i = 1; i < bottomBorderIndex; i++) {
          const prefix = i === 1 ? promptPrefix : contPrefix;
          result.push(`${prefix}${lines[i] || ""}`);
        }

        if (bottomBorderIndex === 1) {
          result.push(`${promptPrefix}${" ".repeat(contentWidth)}`);
        }

        result.push(" " + bc("─".repeat(width - 2)));

        for (let i = bottomBorderIndex + 1; i < lines.length; i++) {
          result.push(lines[i] || "");
        }

        return result;
      };

      return editor;
    };

    ctx.ui.setEditorComponent(editorFactory);

    ctx.ui.setFooter(
      (tui: TUI, _theme: Theme, footerData: ReadonlyFooterDataProvider) => {
        state.footerDataRef = footerData;
        state.tuiRef = tui;
        deps.footerRepaint.install(footerData);
        // Keep this footer's own restoration callback. A stale footer can be
        // disposed after a newer footer has installed its replacement.
        const restoreFooterStatusRepaintHook =
          state.restoreFooterStatusRepaintHook;
        const unsub = footerData.onBranchChange(() =>
          deps.requestStatusRender(),
        );

        return {
          dispose() {
            unsub();
            const restored = runFooterStatusRepaintRestore(
              restoreFooterStatusRepaintHook,
            );
            if (
              restored &&
              state.restoreFooterStatusRepaintHook ===
                restoreFooterStatusRepaintHook
            ) {
              state.restoreFooterStatusRepaintHook = null;
            }
          },
          invalidate() {
            deps.requestStatusRender();
          },
          render(): string[] {
            return [];
          },
        };
      },
    );

    if (state.config.fixedEditor) {
      if (state.tuiRef) {
        deps.fixedEditor.install(ctx, state.tuiRef);
      }
    } else {
      deps.renderers.installPowerlineWidgets(ctx);
    }
  }

  return { setup };
}
