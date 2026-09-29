import { type Theme } from "@earendil-works/pi-coding-agent";
import {
  KeybindingsManager,
  SelectList,
  truncateToWidth,
  type SelectItem,
  type TUI,
  isKeyRelease,
  matchesKey,
} from "@earendil-works/pi-tui";
import { copyClipboardText } from "./clipboard.ts";
import {
  buildStashPreview,
  getCurrentEditorText,
  hasNonWhitespaceText,
  persistStashHistory,
  pushStashHistory,
  readRecentProjectPrompts,
  PROJECT_PROMPT_HISTORY_LIMIT,
  STASH_PREVIEW_WIDTH,
} from "./gather.ts";
import { matchesConfiguredShortcut } from "./shortcuts.ts";
import {
  CHAT_JUMP_SHORTCUTS,
  type ChatJumpShortcutAction,
  type PowerlineShortcutAction,
} from "./shortcuts-config.ts";
import type { PowerlineCtx, PowerlineState } from "./state.ts";

// ═══════════════════════════════════════════════════════════════════════════
// Stash + prompt history controller
// ═══════════════════════════════════════════════════════════════════════════

export function isStashShortcutInput(data: string): boolean {
  if (isKeyRelease(data)) return false;

  return (
    data === "ß" ||
    data === "\x1bs" ||
    data === "\x1bS" ||
    /^\x1b\[(?:83|115)(?::\d*)?(?::\d*)?;3(?::\d+)?u$/.test(data) ||
    data === "\x1b[27;3;115~" ||
    data === "\x1b[27;3;83~" ||
    matchesKey(data, "alt+s")
  );
}

function overlaySelectListTheme(theme: Theme) {
  return {
    selectedPrefix: (text: string) => theme.fg("accent", text),
    selectedText: (text: string) => theme.fg("accent", text),
    description: (text: string) => theme.fg("muted", text),
    scrollInfo: (text: string) => theme.fg("dim", text),
    noMatch: (text: string) => theme.fg("warning", text),
  };
}

async function showSelectOverlay(
  ctx: PowerlineCtx,
  title: string,
  hint: string,
  items: SelectItem[],
  maxVisible: number,
): Promise<SelectItem | null> {
  return ctx.ui.custom(
    (
      tui: TUI,
      theme: Theme,
      _keybindings: KeybindingsManager,
      done: (result: SelectItem | null) => void,
    ) => {
      const selectList = new SelectList(
        items,
        maxVisible,
        overlaySelectListTheme(theme),
      );
      const border = (text: string) => theme.fg("dim", text);
      const wrapRow = (text: string, innerWidth: number): string => {
        return `${border("│")}${truncateToWidth(text, innerWidth, "…", true)}${border("│")}`;
      };

      selectList.onSelect = (item: SelectItem) => done(item);
      selectList.onCancel = () => done(null);

      return {
        render: (width: number) => {
          const innerWidth = Math.max(1, width - 2);
          const lines: string[] = [];

          lines.push(border(`╭${"─".repeat(innerWidth)}╮`));
          lines.push(
            wrapRow(theme.fg("accent", theme.bold(title)), innerWidth),
          );
          lines.push(border(`├${"─".repeat(innerWidth)}┤`));

          for (const line of selectList.render(innerWidth)) {
            lines.push(wrapRow(line, innerWidth));
          }

          lines.push(border(`├${"─".repeat(innerWidth)}┤`));
          lines.push(wrapRow(theme.fg("dim", hint), innerWidth));
          lines.push(border(`╰${"─".repeat(innerWidth)}╯`));

          return lines;
        },
        invalidate: () => selectList.invalidate(),
        handleInput: (data: string) => {
          selectList.handleInput(data);
          tui.requestRender();
        },
      };
    },
    {
      overlay: true,
      // Default anchor is "center" — the old verticalAlign/horizontalAlign
      // overlayOptions are no longer part of pi-tui's OverlayOptions.
    },
  ) as Promise<SelectItem | null>;
}

export interface StashControllerDeps {
  jumpChatToBottom(ctx: PowerlineCtx): void;
  jumpToChatMessage(
    ctx: PowerlineCtx,
    role: "user" | "assistant",
    direction: "previous" | "next",
  ): void;
  setBashModeActive(value: boolean, ctx: PowerlineCtx): Promise<void>;
}

export interface StashController {
  addStashHistoryEntry(text: string): void;
  copyTextToClipboard(
    ctx: PowerlineCtx,
    text: string,
    successMessage?: string,
  ): Promise<boolean>;
  getEditorTextForClipboard(ctx: PowerlineCtx): string | null;
  selectStashedPromptFromHistory(ctx: PowerlineCtx): Promise<string | null>;
  selectProjectPromptFromHistory(
    ctx: PowerlineCtx,
    prompts: string[],
  ): Promise<string | null>;
  selectPromptHistorySource(
    ctx: PowerlineCtx,
    stashCount: number,
    projectPromptCount: number,
  ): Promise<"stash" | "project" | null>;
  insertSelectedPromptHistoryEntry(
    ctx: PowerlineCtx,
    selected: string,
  ): Promise<void>;
  isPromptHistoryShortcutInput(data: string): boolean;
  getChatJumpShortcutAction(data: string): ChatJumpShortcutAction | null;
  getPowerlineShortcutAction(data: string): PowerlineShortcutAction | null;
  runPowerlineShortcut(
    ctx: PowerlineCtx,
    action: PowerlineShortcutAction,
  ): void;
  stashOrRestoreEditorText(ctx: PowerlineCtx): void;
  openStashHistory(ctx: PowerlineCtx): Promise<void>;
}

export function createStashController(
  state: PowerlineState,
  deps: StashControllerDeps,
): StashController {
  function addStashHistoryEntry(text: string): void {
    const changed = pushStashHistory(state.stashedPromptHistory, text);
    if (!changed) {
      return;
    }

    persistStashHistory(state.stashedPromptHistory);
  }

  async function copyTextToClipboard(
    ctx: PowerlineCtx,
    text: string,
    successMessage?: string,
  ): Promise<boolean> {
    // Non-blocking: the vendored copyToClipboard used execSync for the X11
    // tools and could freeze the TUI for up to 10 s when they hung.
    // See clipboard.ts.
    const ok = await copyClipboardText(text).catch(() => false);
    if (ok && successMessage) {
      ctx.ui.notify(successMessage, "info");
    }
    return ok;
  }

  function getEditorTextForClipboard(ctx: PowerlineCtx): string | null {
    const text = getCurrentEditorText(ctx, state.currentEditor);
    if (hasNonWhitespaceText(text)) {
      return text;
    }

    ctx.ui.notify("Editor is empty", "info");
    return null;
  }

  async function selectStashedPromptFromHistory(
    ctx: PowerlineCtx,
  ): Promise<string | null> {
    const historyItems = [...state.stashedPromptHistory];
    const items: SelectItem[] = historyItems.map((entry, index) => ({
      value: String(index),
      label: `#${index + 1} ${buildStashPreview(entry, STASH_PREVIEW_WIDTH)}`,
    }));

    const selected = await showSelectOverlay(
      ctx,
      "Stash history",
      "↑↓ navigate • enter insert • esc cancel",
      items,
      Math.min(items.length, 10),
    );
    if (!selected) return null;

    const i = Number.parseInt(selected.value, 10);
    return historyItems[i] ?? null;
  }

  async function selectProjectPromptFromHistory(
    ctx: PowerlineCtx,
    prompts: string[],
  ): Promise<string | null> {
    const items: SelectItem[] = prompts.map((entry, index) => ({
      value: String(index),
      label: `#${index + 1} ${buildStashPreview(entry, STASH_PREVIEW_WIDTH)}`,
    }));

    const selected = await showSelectOverlay(
      ctx,
      "Recent project prompts",
      "↑↓ navigate • enter insert • esc cancel",
      items,
      Math.min(items.length, 10),
    );
    if (!selected) return null;

    const i = Number.parseInt(selected.value, 10);
    return prompts[i] ?? null;
  }

  async function selectPromptHistorySource(
    ctx: PowerlineCtx,
    stashCount: number,
    projectPromptCount: number,
  ): Promise<"stash" | "project" | null> {
    const items: SelectItem[] = [];

    if (stashCount > 0) {
      items.push({
        value: "stash",
        label: "Stashed prompts",
        description: `${stashCount} saved`,
      });
    }

    if (projectPromptCount > 0) {
      items.push({
        value: "project",
        label: "Recent project prompts",
        description: `${projectPromptCount} recent`,
      });
    }

    if (items.length === 0) {
      return null;
    }

    if (items.length === 1) {
      return items[0]?.value === "project" ? "project" : "stash";
    }

    const selected = await showSelectOverlay(
      ctx,
      "Prompt history",
      "↑↓ navigate • enter open • esc cancel",
      items,
      items.length,
    );
    if (!selected) return null;

    return selected.value === "project" ? "project" : "stash";
  }

  async function insertSelectedPromptHistoryEntry(
    ctx: PowerlineCtx,
    selected: string,
  ): Promise<void> {
    const currentText = getCurrentEditorText(ctx, state.currentEditor);
    if (!hasNonWhitespaceText(currentText)) {
      ctx.ui.setEditorText(selected);
      ctx.ui.notify("Inserted prompt", "info");
      return;
    }

    const action = await ctx.ui.select("Insert prompt", [
      "Replace",
      "Append",
      "Cancel",
    ]);

    if (action === "Replace") {
      ctx.ui.setEditorText(selected);
      ctx.ui.notify("Replaced editor with prompt", "info");
      return;
    }

    if (action === "Append") {
      const separator =
        currentText.endsWith("\n") || selected.startsWith("\n") ? "" : "\n";
      ctx.ui.setEditorText(`${currentText}${separator}${selected}`);
      ctx.ui.notify("Appended prompt", "info");
    }
  }

  function isPromptHistoryShortcutInput(data: string): boolean {
    return (
      matchesConfiguredShortcut(data, state.resolvedShortcuts.stashHistory) ||
      (state.resolvedShortcuts.stashHistory === "ctrl+alt+h" &&
        (/^\x1b\[104(?::\d*)?(?::\d*)?;7(?::\d+)?u$/.test(data) ||
          data === "\x1b[27;7;104~" ||
          data === "\x1b[27;7;72~"))
    );
  }

  function getChatJumpShortcutAction(
    data: string,
  ): ChatJumpShortcutAction | null {
    return (
      CHAT_JUMP_SHORTCUTS.find(({ shortcutKey }) =>
        matchesConfiguredShortcut(data, state.resolvedShortcuts[shortcutKey]),
      )?.action ?? null
    );
  }

  function getPowerlineShortcutAction(
    data: string,
  ): PowerlineShortcutAction | null {
    if (isKeyRelease(data)) return null;

    if (isPromptHistoryShortcutInput(data)) {
      return { kind: "stashHistory" };
    }
    if (matchesConfiguredShortcut(data, state.resolvedShortcuts.copyEditor)) {
      return { kind: "copyEditor" };
    }
    if (matchesConfiguredShortcut(data, state.resolvedShortcuts.cutEditor)) {
      return { kind: "cutEditor" };
    }
    if (
      matchesConfiguredShortcut(data, state.bashModeSettings.toggleShortcut)
    ) {
      return { kind: "bashMode" };
    }

    const chatJumpAction = getChatJumpShortcutAction(data);
    return chatJumpAction ? { kind: "chat", action: chatJumpAction } : null;
  }

  function runPowerlineShortcut(
    ctx: PowerlineCtx,
    action: PowerlineShortcutAction,
  ): void {
    if (action.kind === "stashHistory") {
      void openStashHistory(ctx);
      return;
    }

    if (action.kind === "copyEditor" || action.kind === "cutEditor") {
      const text = getEditorTextForClipboard(ctx);
      if (!text) return;

      // Fire-and-forget: the success toast inside copyTextToClipboard is now
      // gated on the copy actually landing; cut keeps clearing the editor
      // unconditionally, as before.
      void copyTextToClipboard(
        ctx,
        text,
        action.kind === "copyEditor" ? "Copied editor text" : undefined,
      );
      if (action.kind === "cutEditor") {
        ctx.ui.setEditorText("");
        ctx.ui.notify("Cut editor text", "info");
      }
      return;
    }

    if (action.kind === "bashMode") {
      void deps.setBashModeActive(!state.bashModeActive, ctx);
      return;
    }

    if (action.action.kind === "bottom") {
      deps.jumpChatToBottom(ctx);
      return;
    }

    deps.jumpToChatMessage(ctx, action.action.role, action.action.direction);
  }

  function stashOrRestoreEditorText(ctx: PowerlineCtx): void {
    const rawText = getCurrentEditorText(ctx, state.currentEditor);
    const hasStash = state.stashedEditorText !== null;

    if (!hasNonWhitespaceText(rawText)) {
      if (!hasStash) {
        ctx.ui.notify("Nothing to stash", "info");
        return;
      }

      // hasStash ⇒ stashedEditorText !== null (no async gap between the
      // check above and this write).
      ctx.ui.setEditorText(state.stashedEditorText!);
      state.stashedEditorText = null;
      ctx.ui.setStatus("stash", undefined);
      ctx.ui.notify("Stash restored", "info");
      return;
    }

    state.stashedEditorText = rawText;
    addStashHistoryEntry(rawText);
    ctx.ui.setEditorText("");
    ctx.ui.setStatus("stash", "stash");
    ctx.ui.notify(hasStash ? "Stash updated" : "Text stashed", "info");
  }

  async function openStashHistory(ctx: PowerlineCtx): Promise<void> {
    let projectPrompts: string[] = [];

    try {
      projectPrompts = readRecentProjectPrompts(
        ctx.cwd,
        PROJECT_PROMPT_HISTORY_LIMIT,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      ctx.ui.notify(`Failed to load project prompts: ${message}`, "warning");
    }

    if (
      state.stashedPromptHistory.length === 0 &&
      projectPrompts.length === 0
    ) {
      ctx.ui.notify("No prompt history yet", "info");
      return;
    }

    const source = await selectPromptHistorySource(
      ctx,
      state.stashedPromptHistory.length,
      projectPrompts.length,
    );
    if (!source) {
      return;
    }

    const selected =
      source === "project"
        ? await selectProjectPromptFromHistory(ctx, projectPrompts)
        : await selectStashedPromptFromHistory(ctx);
    if (!selected) return;

    await insertSelectedPromptHistoryEntry(ctx, selected);
  }

  return {
    addStashHistoryEntry,
    copyTextToClipboard,
    getEditorTextForClipboard,
    selectStashedPromptFromHistory,
    selectProjectPromptFromHistory,
    selectPromptHistorySource,
    insertSelectedPromptHistoryEntry,
    isPromptHistoryShortcutInput,
    getChatJumpShortcutAction,
    getPowerlineShortcutAction,
    runPowerlineShortcut,
    stashOrRestoreEditorText,
    openStashHistory,
  };
}
