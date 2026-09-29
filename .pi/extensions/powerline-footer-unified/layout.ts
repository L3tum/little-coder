import type { Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import {
  collectHiddenExtensionStatusKeys,
  getNotificationExtensionStatuses,
  mergeSegmentsWithCustomItems,
} from "./powerline-config.ts";
import type {
  CustomStatusItem,
  PresetDef,
  SegmentContext,
  StatusLineSegmentId,
} from "./types.ts";
import { renderSegment } from "./segments.ts";
import { getSeparator } from "./separators.ts";
import { ansi, getFgAnsiCode } from "./colors.ts";
import type { PowerlineCtx, PowerlineState } from "./state.ts";

// ═══════════════════════════════════════════════════════════════════════════
// Status Line Builder
// ═══════════════════════════════════════════════════════════════════════════

/** Render a single segment and return its content with width */
export function renderSegmentWithWidth(
  segId: StatusLineSegmentId,
  ctx: SegmentContext,
): { content: string; width: number; visible: boolean } {
  const rendered = renderSegment(segId, ctx);
  if (!rendered.visible || !rendered.content) {
    return { content: "", width: 0, visible: false };
  }
  return {
    content: rendered.content,
    width: visibleWidth(rendered.content),
    visible: true,
  };
}

/** Build content string from pre-rendered parts */
export function buildContentFromParts(
  parts: string[],
  presetDef: PresetDef,
): string {
  if (parts.length === 0) return "";
  const separatorDef = getSeparator(presetDef.separator);
  const sepAnsi = getFgAnsiCode("sep");
  const sep = separatorDef.left;
  return " " + parts.join(` ${sepAnsi}${sep}${ansi.reset} `) + ansi.reset + " ";
}

/**
 * Responsive segment layout - fits segments into top bar, overflows to secondary row.
 * When terminal is wide enough, secondary segments move up to top bar.
 * When narrow, top bar segments overflow down to secondary row.
 */
export function computeResponsiveLayout(
  ctx: SegmentContext,
  presetDef: PresetDef,
  availableWidth: number,
  customItems: readonly CustomStatusItem[],
): { topContent: string; secondaryContent: string } {
  const separatorDef = getSeparator(presetDef.separator);
  const sepWidth = visibleWidth(separatorDef.left) + 2; // separator + spaces around it

  // Get all segments: primary first, then secondary
  const mergedSegments = mergeSegmentsWithCustomItems(presetDef, customItems);
  const primaryIds = [
    ...mergedSegments.leftSegments,
    ...mergedSegments.rightSegments,
  ];
  const secondaryIds = mergedSegments.secondarySegments;
  const allSegmentIds = [...primaryIds, ...secondaryIds];

  // Render all segments and get their widths
  const renderedSegments: { content: string; width: number }[] = [];
  for (const segId of allSegmentIds) {
    const { content, width, visible } = renderSegmentWithWidth(segId, ctx);
    if (visible) {
      renderedSegments.push({ content, width });
    }
  }

  if (renderedSegments.length === 0) {
    return { topContent: "", secondaryContent: "" };
  }

  // Calculate how many segments fit in top bar
  // Account for: leading space (1) + trailing space (1) = 2 chars overhead
  const baseOverhead = 2;
  let currentWidth = baseOverhead;
  const topSegments: string[] = [];
  const overflowSegments: { content: string; width: number }[] = [];
  let overflow = false;

  for (const seg of renderedSegments) {
    const neededWidth = seg.width + (topSegments.length > 0 ? sepWidth : 0);

    if (!overflow && currentWidth + neededWidth <= availableWidth) {
      topSegments.push(seg.content);
      currentWidth += neededWidth;
    } else {
      overflow = true;
      overflowSegments.push(seg);
    }
  }

  // Fit overflow segments into secondary row (same width constraint)
  // Stop at first non-fitting segment to preserve ordering
  let secondaryWidth = baseOverhead;
  const secondarySegments: string[] = [];

  for (const seg of overflowSegments) {
    const neededWidth =
      seg.width + (secondarySegments.length > 0 ? sepWidth : 0);
    if (secondaryWidth + neededWidth <= availableWidth) {
      secondarySegments.push(seg.content);
      secondaryWidth += neededWidth;
    } else {
      break;
    }
  }

  return {
    topContent: buildContentFromParts(topSegments, presetDef),
    secondaryContent: buildContentFromParts(secondarySegments, presetDef),
  };
}

// ═══════════════════════════════════════════════════════════════════════════
// Widget line renderers + widget installation
// ═══════════════════════════════════════════════════════════════════════════

export interface LineRenderers {
  renderPowerlineStatusLines(width: number): string[];
  renderPowerlineTopLines(width: number, theme: Theme): string[];
  renderPowerlineSecondaryLines(width: number, theme: Theme): string[];
  renderBashTranscriptLines(width: number, theme: Theme): string[];
  renderLastPromptLines(width: number): string[];
  installPowerlineWidgets(ctx: PowerlineCtx): void;
}

export interface LineRendererDeps {
  getResponsiveLayout(
    width: number,
    theme: Theme,
  ): { topContent: string; secondaryContent: string };
  requestStatusRender(delayMs?: number): void;
  resetLayoutCache(): void;
}

export function createLineRenderers(
  state: PowerlineState,
  deps: LineRendererDeps,
): LineRenderers {
  function renderPowerlineStatusLines(width: number): string[] {
    if (!state.currentCtx || !state.footerDataRef) return [];

    const statuses = state.footerDataRef.getExtensionStatuses();
    if (!statuses || statuses.size === 0) return [];
    const hiddenExtensionStatusKeys = collectHiddenExtensionStatusKeys(
      state.config.customItems,
    );

    const notifications: string[] = [];
    for (const value of getNotificationExtensionStatuses(
      statuses,
      hiddenExtensionStatusKeys,
    )) {
      const lineContent = ` ${value}`;
      if (visibleWidth(lineContent) <= width) {
        notifications.push(lineContent);
      }
    }

    return notifications;
  }

  function renderPowerlineTopLines(width: number, theme: Theme): string[] {
    if (!state.currentCtx) return [];

    const layout = deps.getResponsiveLayout(width, theme);
    return layout.topContent ? [layout.topContent] : [];
  }

  function renderPowerlineSecondaryLines(
    width: number,
    theme: Theme,
  ): string[] {
    if (!state.currentCtx) return [];

    const layout = deps.getResponsiveLayout(width, theme);
    return layout.secondaryContent ? [layout.secondaryContent] : [];
  }

  function renderBashTranscriptLines(width: number, theme: Theme): string[] {
    if (!state.bashModeActive) return [];

    const snapshot = state.bashTranscript.getSnapshot();
    if (snapshot.commands.length === 0) return [];

    const lines: string[] = [];
    if (snapshot.truncatedCommands > 0) {
      lines.push(
        ` ${theme.fg("dim", `… ${snapshot.truncatedCommands} earlier command${snapshot.truncatedCommands === 1 ? "" : "s"} truncated`)}`,
      );
    }

    const recentCommands = snapshot.commands.slice(-4);
    for (const command of recentCommands) {
      const promptGlyph =
        (state.bashSession?.state.shellName ?? "shell") === "fish" ? ">" : "$";
      const status =
        command.exitCode === null
          ? theme.fg("accent", "running")
          : command.exitCode === 0
            ? theme.fg("success", "ok")
            : theme.fg("error", `exit ${command.exitCode}`);
      const commandLine = truncateToWidth(
        command.command.replace(/\s+/g, " ").trim(),
        Math.max(8, width - 8),
        "…",
      );
      lines.push(
        ` ${theme.fg("accent", promptGlyph)} ${commandLine} ${theme.fg("dim", "(")}${status}${theme.fg("dim", ")")}`,
      );

      const outputTail = command.output.slice(-6);
      for (const outputLine of outputTail) {
        lines.push(
          `   ${truncateToWidth(outputLine, Math.max(1, width - 3), "…")}`,
        );
      }
    }

    return lines.slice(-16);
  }

  function renderLastPromptLines(width: number): string[] {
    if (state.bashModeActive || !state.showLastPrompt || !state.lastUserPrompt)
      return [];

    const prefix = ` ${getFgAnsiCode("sep")}↳${ansi.reset} `;
    const availableWidth = width - visibleWidth(prefix);
    if (availableWidth < 10) return [];

    let promptText = state.lastUserPrompt.replace(/\s+/g, " ").trim();
    if (!promptText) return [];

    promptText = truncateToWidth(promptText, availableWidth, "…");

    const styledPrompt = `${getFgAnsiCode("sep")}${promptText}${ansi.reset}`;
    const line = `${prefix}${styledPrompt}`;
    return [truncateToWidth(line, width, "…")];
  }

  function installPowerlineWidgets(ctx: PowerlineCtx) {
    ctx.ui.setWidget(
      "powerline-status",
      () => ({
        dispose() {},
        invalidate() {
          deps.requestStatusRender();
        },
        render(width: number): string[] {
          return renderPowerlineStatusLines(width);
        },
      }),
      { placement: "aboveEditor" },
    );

    ctx.ui.setWidget(
      "powerline-top",
      (_tui: import("@earendil-works/pi-tui").TUI, theme: Theme) => ({
        dispose() {},
        invalidate() {
          deps.resetLayoutCache();
        },
        render(width: number): string[] {
          return renderPowerlineTopLines(width, theme);
        },
      }),
      { placement: "aboveEditor" },
    );

    ctx.ui.setWidget(
      "powerline-secondary",
      (_tui: import("@earendil-works/pi-tui").TUI, theme: Theme) => ({
        dispose() {},
        invalidate() {
          deps.resetLayoutCache();
        },
        render(width: number): string[] {
          return renderPowerlineSecondaryLines(width, theme);
        },
      }),
      { placement: "belowEditor" },
    );

    ctx.ui.setWidget(
      "powerline-bash-transcript",
      (_tui: import("@earendil-works/pi-tui").TUI, theme: Theme) => ({
        dispose() {},
        invalidate() {},
        render(width: number): string[] {
          return renderBashTranscriptLines(width, theme);
        },
      }),
      { placement: "belowEditor" },
    );

    ctx.ui.setWidget(
      "powerline-last-prompt",
      () => ({
        dispose() {},
        invalidate() {},
        render(width: number): string[] {
          return renderLastPromptLines(width);
        },
      }),
      { placement: "belowEditor" },
    );
  }

  return {
    renderPowerlineStatusLines,
    renderPowerlineTopLines,
    renderPowerlineSecondaryLines,
    renderBashTranscriptLines,
    renderLastPromptLines,
    installPowerlineWidgets,
  };
}
