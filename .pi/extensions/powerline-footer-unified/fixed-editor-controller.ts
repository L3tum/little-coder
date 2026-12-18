import type { Component, TUI } from "@earendil-works/pi-tui";
import { visibleWidth } from "@earendil-works/pi-tui";
import { renderFixedEditorCluster } from "./fixed-editor/cluster.ts";
import type { FixedEditorClusterRender } from "./fixed-editor/cluster.ts";
import {
  TerminalSplitCompositor,
  emergencyTerminalModeReset,
} from "./fixed-editor/terminal-split.ts";
import type { LineRenderers } from "./layout.ts";
import type { PowerlineCtx, PowerlineState } from "./state.ts";

// ═══════════════════════════════════════════════════════════════════════════
// Fixed editor compositor controller
// ═══════════════════════════════════════════════════════════════════════════

export interface FixedEditorController {
  teardown(options?: { resetExtendedKeyboardModes?: boolean }): void;
  install(ctx: PowerlineCtx, tui: TUI): void;
}

function findContainerWithChild(
  tui: TUI,
  child: Component,
): { container: Component; index: number } | null {
  const children: Component[] = Array.isArray(tui?.children)
    ? tui.children
    : [];
  const index = children.findIndex((candidate) => {
    const nested = (candidate as { children?: unknown } | null | undefined)
      ?.children;
    return Array.isArray(nested) && nested.includes(child);
  });
  if (index === -1) return null;

  return { container: children[index], index };
}

export interface FixedEditorControllerDeps {
  copyTextToClipboard(
    ctx: PowerlineCtx,
    text: string,
    successMessage?: string,
  ): Promise<boolean>;
  renderers: LineRenderers;
}

export function createFixedEditorController(
  state: PowerlineState,
  deps: FixedEditorControllerDeps,
): FixedEditorController {
  function teardown(options?: { resetExtendedKeyboardModes?: boolean }): void {
    const hadCompositor = state.fixedEditorCompositor !== null;
    state.fixedEditorCompositor?.dispose(options);
    if (!hadCompositor && options?.resetExtendedKeyboardModes) {
      try {
        process.stdout.write(emergencyTerminalModeReset());
      } catch {
        // Shutdown cleanup cannot surface useful terminal write failures.
      }
    }
    state.fixedEditorCompositor = null;
    state.fixedStatusContainer = null;
    state.fixedEditorContainer = null;
    state.fixedWidgetContainerAbove = null;
    state.fixedWidgetContainerBelow = null;
  }

  function install(ctx: PowerlineCtx, tui: TUI) {
    teardown();

    if (!ctx.hasUI || !state.config.fixedEditor) return;
    if (!tui?.terminal || typeof tui.terminal.write !== "function") {
      throw new Error(
        "[powerline-footer] Fixed editor compositor could not find tui.terminal.write()",
      );
    }
    if (!state.currentEditor) {
      throw new Error(
        "[powerline-footer] Fixed editor compositor expected the custom editor to be installed first",
      );
    }

    const editorContainerMatch = findContainerWithChild(
      tui,
      state.currentEditor,
    );
    if (!editorContainerMatch) {
      throw new Error(
        "[powerline-footer] Fixed editor compositor could not find the editor container in TUI children",
      );
    }

    const tuiChildren: Array<Component | undefined> = Array.isArray(
      tui.children,
    )
      ? tui.children
      : [];
    state.fixedEditorContainer = editorContainerMatch.container;
    const statusContainerCandidate =
      tuiChildren[editorContainerMatch.index - 2] ?? null;
    state.fixedStatusContainer =
      statusContainerCandidate &&
      typeof statusContainerCandidate.render === "function"
        ? statusContainerCandidate
        : null;
    state.fixedWidgetContainerAbove =
      tuiChildren[editorContainerMatch.index - 1] ?? null;
    state.fixedWidgetContainerBelow =
      tuiChildren[editorContainerMatch.index + 1] ?? null;

    const compositor: TerminalSplitCompositor = new TerminalSplitCompositor({
      tui,
      terminal: tui.terminal,
      mouseScroll: state.config.mouseScroll,
      keyboardScrollShortcuts: {
        up: state.resolvedShortcuts.scrollChatUp,
        down: state.resolvedShortcuts.scrollChatDown,
      },
      onCopySelection: (text: string) => deps.copyTextToClipboard(ctx, text),
      getShowHardwareCursor: () =>
        typeof tui.getShowHardwareCursor === "function" &&
        tui.getShowHardwareCursor(),
      renderCluster: (
        width: number,
        terminalRows: number,
      ): FixedEditorClusterRender => {
        const theme = state.currentCtx?.ui?.theme ?? ctx.ui.theme;
        const statusContainerLines: string[] = state.fixedStatusContainer
          ? compositor
              .renderHidden(state.fixedStatusContainer, width)
              .filter((line: string) => visibleWidth(line) > 0)
          : [];
        const aboveWidgetLines: string[] = state.fixedWidgetContainerAbove
          ? compositor.renderHidden(state.fixedWidgetContainerAbove, width)
          : [];
        const belowWidgetLines = state.fixedWidgetContainerBelow
          ? compositor.renderHidden(state.fixedWidgetContainerBelow, width)
          : [];
        return renderFixedEditorCluster({
          width,
          terminalRows,
          showHardwareCursor:
            typeof tui.getShowHardwareCursor === "function"
              ? tui.getShowHardwareCursor()
              : false,
          statusLines: [
            ...aboveWidgetLines,
            ...deps.renderers.renderPowerlineStatusLines(width),
            ...statusContainerLines,
          ],
          topLines: deps.renderers.renderPowerlineTopLines(width, theme),
          editorLines: state.fixedEditorContainer
            ? compositor.renderHidden(state.fixedEditorContainer, width)
            : [],
          secondaryLines: [
            ...deps.renderers.renderPowerlineSecondaryLines(width, theme),
            ...belowWidgetLines,
          ],
          transcriptLines: deps.renderers.renderBashTranscriptLines(
            width,
            theme,
          ),
          lastPromptLines: deps.renderers.renderLastPromptLines(width),
        });
      },
    });

    state.fixedEditorCompositor = compositor;
    if (state.fixedStatusContainer?.render)
      compositor.hideRenderable(state.fixedStatusContainer);
    if (state.fixedWidgetContainerAbove?.render)
      compositor.hideRenderable(state.fixedWidgetContainerAbove);
    compositor.hideRenderable(state.fixedEditorContainer);
    if (state.fixedWidgetContainerBelow?.render)
      compositor.hideRenderable(state.fixedWidgetContainerBelow);
    compositor.install();
    tui.requestRender(true);
  }

  return { teardown, install };
}
