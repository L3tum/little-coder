import {
  isKeyRelease,
  matchesKey,
  type TUI,
  truncateToWidth,
  visibleWidth,
} from "@earendil-works/pi-tui";
import { matchesConfiguredShortcut } from "../shortcuts.ts";
import type { FixedEditorClusterRender } from "./cluster.ts";

// The fixed-editor compositor monkey-patches TUI internals that the public
// TUI interface does not declare (doRender/compositeLineAt) and reads
// cursor/viewport internals. Declaring the surface explicitly makes that
// implementation dependency concrete (replaces the old `tui: any`).
interface TuiCompositorSurface {
  addInputListener: TUI["addInputListener"];
  hasOverlay(): boolean;
  requestRender(force?: boolean): void;
  doRender?: () => void;
  render?: (width: number) => string[];
  compositeLineAt?: (
    baseLine: string,
    overlayLine: string,
    startCol: number,
    overlayWidth: number,
    totalWidth: number,
  ) => string;
  hardwareCursorRow?: number;
  cursorRow?: number;
  previousViewportTop?: number;
}

export interface TerminalLike {
  columns: number;
  rows: number;
  kittyProtocolActive?: boolean;
  write(data: string): void;
}

interface KeyboardScrollShortcuts {
  up: string;
  down: string;
}

interface TerminalSplitCompositorOptions {
  tui: TuiCompositorSurface;
  terminal: TerminalLike;
  renderCluster: (
    width: number,
    terminalRows: number,
  ) => FixedEditorClusterRender;
  getShowHardwareCursor?: () => boolean;
  mouseScroll?: boolean;
  keyboardScrollShortcuts?: KeyboardScrollShortcuts;
  onCopySelection?: (text: string) => void;
}

interface PatchedRenderable {
  render(width: number): string[];
}

interface RenderPatch {
  target: PatchedRenderable;
  originalRender: (width: number) => string[];
}

interface RenderPassCluster {
  width: number;
  terminalRows: number;
  cluster: FixedEditorClusterRender;
}

type CompositeLineAt = (
  baseLine: string,
  overlayLine: string,
  startCol: number,
  overlayWidth: number,
  totalWidth: number,
) => string;

interface SgrMousePacket {
  code: number;
  col: number;
  row: number;
  final: "M" | "m";
}

interface SelectionPoint {
  line: number;
  col: number;
}

type SelectionArea = "root" | "cluster";

interface SelectionLocation {
  area: SelectionArea;
  point: SelectionPoint;
}

interface DisposeOptions {
  resetExtendedKeyboardModes?: boolean;
}

type ExtendedKeyboardMode = "kitty" | "modifyOtherKeys";

const CONTEXT_MENU_MOUSE_REPORTING_PAUSE_MS = 1200;
const CONTEXT_MENU_SELECTION_RESTORE_WINDOW_MS = 5000;
const CONTEXT_MENU_CLIPBOARD_RESTORE_INTERVAL_MS = 100;
const DOUBLE_CLICK_MS = 500;
const DEFAULT_KEYBOARD_SCROLL_SHORTCUTS: KeyboardScrollShortcuts = {
  up: "super+up",
  down: "super+down",
};

export function beginSynchronizedOutput(): string {
  return "\x1b[?2026h";
}

export function endSynchronizedOutput(): string {
  return "\x1b[?2026l";
}

export function setScrollRegion(top: number, bottom: number): string {
  return `\x1b[${top};${bottom}r`;
}

export function resetScrollRegion(): string {
  return "\x1b[r";
}

export function moveCursor(row: number, col: number): string {
  return `\x1b[${row};${col}H`;
}

function clearLine(): string {
  return "\x1b[2K";
}

// Erase the ENTIRE screen (ESC[2J) — the prefix pi-tui uses for forced
// full redraws (see write()).
export function eraseEntireScreen(): string {
  return "\x1b[2J";
}

function hideCursor(): string {
  return "\x1b[?25l";
}

function showCursor(): string {
  return "\x1b[?25h";
}

function enterAlternateScreen(): string {
  return "\x1b[?1049h";
}

function exitAlternateScreen(): string {
  return "\x1b[?1049l";
}

function enableAlternateScrollMode(): string {
  return "\x1b[?1007h";
}

function disableAlternateScrollMode(): string {
  return "\x1b[?1007l";
}

function enableMouseReporting(): string {
  return "\x1b[?1002h\x1b[?1006h";
}

function disableMouseReporting(): string {
  return "\x1b[?1006l\x1b[?1002l\x1b[?1000l";
}

function enableExtendedKeyboardMode(mode: ExtendedKeyboardMode): string {
  return mode === "kitty" ? "\x1b[>7u" : "\x1b[>4;2m";
}

function disableExtendedKeyboardMode(mode: ExtendedKeyboardMode): string {
  return mode === "kitty" ? "\x1b[<u" : "\x1b[>4;0m";
}

function resetExtendedKeyboardModes(): string {
  return "\x1b[<999u\x1b[>4;0m";
}

export function emergencyTerminalModeReset(): string {
  return (
    beginSynchronizedOutput() +
    resetScrollRegion() +
    disableMouseReporting() +
    enableAlternateScrollMode() +
    exitAlternateScreen() +
    resetExtendedKeyboardModes() +
    endSynchronizedOutput()
  );
}

function parseKeyboardScrollDelta(
  data: string,
  shortcuts: KeyboardScrollShortcuts = DEFAULT_KEYBOARD_SCROLL_SHORTCUTS,
): number {
  if (isKeyRelease(data)) return 0;

  if (
    matchesConfiguredShortcut(data, shortcuts.up) ||
    matchesKey(data, "pageUp") ||
    matchesKey(data, "ctrl+shift+up") ||
    /^\x1b\[(?:5;9(?::[12])?~|1;6(?::[12])?A|57421;9(?::[12])?u|57419;6(?::[12])?u)$/.test(
      data,
    )
  )
    return 10;
  if (
    matchesConfiguredShortcut(data, shortcuts.down) ||
    matchesKey(data, "pageDown") ||
    matchesKey(data, "ctrl+shift+down") ||
    /^\x1b\[(?:6;9(?::[12])?~|1;6(?::[12])?B|57422;9(?::[12])?u|57420;6(?::[12])?u)$/.test(
      data,
    )
  )
    return -10;
  return 0;
}

function parseSgrMousePackets(data: string): SgrMousePacket[] | null {
  const pattern = /\x1b\[<(\d+);(\d+);(\d+)([Mm])/g;
  const packets: SgrMousePacket[] = [];
  let offset = 0;

  for (const match of data.matchAll(pattern)) {
    if (match.index !== offset) return null;
    offset = match.index + match[0].length;
    packets.push({
      code: Number(match[1]),
      col: Number(match[2]),
      row: Number(match[3]),
      final: match[4] as "M" | "m",
    });
  }

  return packets.length > 0 && offset === data.length ? packets : null;
}

function mouseBaseButton(code: number): number {
  return code & ~(4 | 8 | 16 | 32);
}

function mouseScrollDelta(packet: SgrMousePacket): number {
  if (packet.final !== "M") return 0;
  const baseButton = mouseBaseButton(packet.code);
  if (baseButton === 64) return 3;
  if (baseButton === 65) return -3;
  return 0;
}

function isLeftPress(packet: SgrMousePacket): boolean {
  return (
    packet.final === "M" &&
    mouseBaseButton(packet.code) === 0 &&
    (packet.code & 32) === 0
  );
}

function isLeftDrag(packet: SgrMousePacket): boolean {
  return (
    packet.final === "M" &&
    mouseBaseButton(packet.code) === 0 &&
    (packet.code & 32) !== 0
  );
}

function isRightPress(packet: SgrMousePacket): boolean {
  return (
    packet.final === "M" &&
    mouseBaseButton(packet.code) === 2 &&
    (packet.code & 32) === 0
  );
}

function isMouseRelease(packet: SgrMousePacket): boolean {
  return packet.final === "m";
}

function stripOscSequences(line: string): string {
  return line.replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, "");
}

function stripAnsi(line: string): string {
  return stripOscSequences(line).replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");
}

const graphemeSegmenter = new Intl.Segmenter(undefined, {
  granularity: "grapheme",
});

function sliceColumns(text: string, startCol: number, endCol: number): string {
  let col = 0;
  let result = "";
  for (const { segment } of graphemeSegmenter.segment(text)) {
    const width = Math.max(0, visibleWidth(segment));
    if (col >= startCol && col < endCol) {
      result += segment;
    }
    col += width;
  }
  return result;
}

function compareSelectionPoints(a: SelectionPoint, b: SelectionPoint): number {
  return a.line === b.line ? a.col - b.col : a.line - b.line;
}

function descriptorForRows(
  terminal: TerminalLike,
): PropertyDescriptor | undefined {
  let target: object | null = terminal;
  while (target) {
    const descriptor = Object.getOwnPropertyDescriptor(target, "rows");
    if (descriptor) return descriptor;
    target = Object.getPrototypeOf(target);
  }

  return undefined;
}

function readRows(
  terminal: TerminalLike,
  descriptor: PropertyDescriptor | undefined,
): number {
  if (descriptor?.get) {
    const value = descriptor.get.call(terminal);
    return typeof value === "number" && Number.isFinite(value) ? value : 24;
  }

  const value = Reflect.get(terminal, "rows");
  return typeof value === "number" && Number.isFinite(value) ? value : 24;
}

function sanitizeLine(line: string, width: number): string {
  return visibleWidth(line) > width
    ? truncateToWidth(line, width, "", true)
    : line;
}

function sanitizeOverlayBaseLine(line: string, width: number): string {
  return sanitizeLine(stripOscSequences(line), width);
}

function normalizeOverlayCompositionLine(line: string): string {
  return line.includes("\t") ? line.replace(/\t/g, "   ") : line;
}

export class TerminalSplitCompositor {
  private readonly tui: TuiCompositorSurface;
  private readonly terminal: TerminalLike;
  private readonly renderCluster: (
    width: number,
    terminalRows: number,
  ) => FixedEditorClusterRender;
  private readonly getShowHardwareCursor: () => boolean;
  private readonly mouseScroll: boolean;
  private readonly keyboardScrollShortcuts: KeyboardScrollShortcuts;
  private readonly onCopySelection: ((text: string) => void) | null;
  private extendedKeyboardMode: ExtendedKeyboardMode | null = null;
  private readonly rowsDescriptor: PropertyDescriptor | undefined;
  private readonly originalWrite: (data: string) => void;
  private readonly originalDoRender: (() => void) | null;
  private readonly originalRender: ((width: number) => string[]) | null;
  private originalCompositeLineAt: CompositeLineAt | null = null;
  private readonly patchedRenders: RenderPatch[] = [];
  private removeInputListener: (() => void) | null = null;
  private emergencyCleanup: (() => void) | null = null;
  private mouseReportingResumeTimer: ReturnType<typeof setTimeout> | null =
    null;
  private clipboardRestoreTimer: ReturnType<typeof setTimeout> | null = null;
  private installed = false;
  private disposed = false;
  private writing = false;
  private renderPassActive = false;
  private renderPassCluster: RenderPassCluster | null = null;
  private renderingCluster = false;
  private renderingScrollableRoot = false;
  private checkingOverlay = false;
  private scrollOffset = 0;
  private maxScrollOffset = 0;
  private lastRootLineCount = 0;
  private rootLines: string[] = [];
  private visibleRootStart = 0;
  private visibleScrollableRows = 0;
  private visibleRootLines: string[] = [];
  private visibleClusterLines: string[] = [];
  private selectionArea: SelectionArea | null = null;
  private selectionAnchor: SelectionPoint | null = null;
  private selectionFocus: SelectionPoint | null = null;
  private selectionDragging = false;
  private preserveSelectionFocusOnRelease = false;
  private lastLeftPress: {
    area: SelectionArea;
    line: number;
    at: number;
  } | null = null;
  private lastClusterPaint: {
    startRow: number;
    width: number;
    lines: string[];
    shown: boolean;
  } | null = null;

  constructor(options: TerminalSplitCompositorOptions) {
    this.tui = options.tui;
    this.terminal = options.terminal;
    this.renderCluster = options.renderCluster;
    this.getShowHardwareCursor = options.getShowHardwareCursor ?? (() => false);
    this.mouseScroll = options.mouseScroll !== false;
    this.keyboardScrollShortcuts =
      options.keyboardScrollShortcuts ?? DEFAULT_KEYBOARD_SCROLL_SHORTCUTS;
    this.onCopySelection = options.onCopySelection ?? null;
    this.rowsDescriptor = descriptorForRows(options.terminal);
    this.originalWrite = options.terminal.write.bind(options.terminal);
    this.originalDoRender =
      typeof options.tui.doRender === "function"
        ? options.tui.doRender.bind(options.tui)
        : null;
    this.originalRender =
      typeof options.tui.render === "function"
        ? options.tui.render.bind(options.tui)
        : null;
  }

  install(): void {
    if (this.installed) return;
    if (typeof this.terminal.write !== "function") {
      throw new Error(
        "[powerline-footer] Fixed editor compositor expected terminal.write(data) to exist",
      );
    }

    this.originalWrite(
      beginSynchronizedOutput() +
        enterAlternateScreen() +
        this.enableAlternateScreenKeyboardMode() +
        disableAlternateScrollMode() +
        (this.mouseScroll ? enableMouseReporting() : "") +
        endSynchronizedOutput(),
    );
    this.emergencyCleanup = () => {
      if (!this.disposed) {
        this.restoreTerminalStateForExit();
      }
    };
    process.once("exit", this.emergencyCleanup);

    Object.defineProperty(this.terminal, "rows", {
      configurable: true,
      get: () => this.getScrollableRows(),
    });

    if (this.originalRender) {
      this.tui.render = (width: number) => this.renderScrollableRoot(width);
    }

    if (typeof this.tui.addInputListener === "function") {
      this.removeInputListener = this.tui.addInputListener((data: string) =>
        this.handleInput(data),
      );
    }

    this.terminal.write = (data: string) => this.write(data);
    if (this.originalDoRender) {
      this.tui.doRender = () => {
        this.renderPassActive = true;
        this.renderPassCluster = null;
        try {
          this.originalDoRender?.();
          this.requestRepaint();
        } finally {
          this.renderPassActive = false;
          this.renderPassCluster = null;
        }
      };
    }
    if (typeof this.tui.compositeLineAt === "function") {
      this.originalCompositeLineAt = this.tui.compositeLineAt.bind(
        this.tui,
      ) as CompositeLineAt;
      this.tui.compositeLineAt = (
        baseLine: string,
        overlayLine: string,
        startCol: number,
        overlayWidth: number,
        totalWidth: number,
      ) =>
        this.originalCompositeLineAt?.(
          normalizeOverlayCompositionLine(baseLine),
          normalizeOverlayCompositionLine(overlayLine),
          startCol,
          overlayWidth,
          totalWidth,
        ) ?? "";
    }
    this.installed = true;
  }

  hideRenderable(target: PatchedRenderable): void {
    if (this.patchedRenders.some((patch) => patch.target === target)) return;
    const originalRender = target.render.bind(target);
    this.patchedRenders.push({ target, originalRender });
    target.render = () => [];
  }

  renderHidden(target: PatchedRenderable, width: number): string[] {
    const patch = this.patchedRenders.find(
      (candidate) => candidate.target === target,
    );
    const render = patch?.originalRender ?? target.render.bind(target);
    return render(width);
  }

  jumpToPreviousRootTarget(targetLines: readonly number[]): boolean {
    return this.jumpToRootTarget(targetLines, "previous");
  }

  jumpToNextRootTarget(targetLines: readonly number[]): boolean {
    return this.jumpToRootTarget(targetLines, "next");
  }

  jumpToRootBottom(): boolean {
    if (this.disposed || this.hasVisibleOverlay() || this.scrollOffset === 0)
      return false;

    this.clearSelection();
    this.lastLeftPress = null;
    this.scrollOffset = 0;
    this.requestRender();
    return true;
  }

  private jumpToRootTarget(
    targetLines: readonly number[],
    direction: "previous" | "next",
  ): boolean {
    if (this.disposed || targetLines.length === 0 || this.hasVisibleOverlay())
      return false;

    const start = this.visibleRootStart;
    const candidates =
      direction === "previous"
        ? targetLines.filter((line) => line < start).sort((a, b) => b - a)
        : targetLines.filter((line) => line > start).sort((a, b) => a - b);

    for (const target of candidates) {
      const nextOffset = Math.max(
        0,
        Math.min(
          this.lastRootLineCount -
            Math.max(1, this.visibleScrollableRows) -
            target,
          this.maxScrollOffset,
        ),
      );
      if (nextOffset === this.scrollOffset) continue;

      this.clearSelection();
      this.lastLeftPress = null;
      this.scrollOffset = nextOffset;
      this.requestRender();
      return true;
    }

    return false;
  }

  requestRepaint(): void {
    if (this.disposed) return;
    if (this.hasVisibleOverlay()) {
      // The TUI renders the full screen (including the cluster region)
      // while an overlay is visible; the cached paint is no longer valid.
      // Assumes pi-tui sets the overlay state before the render pass that
      // first paints it (its addOverlay → requestRender ordering).
      this.lastClusterPaint = null;
      return;
    }
    const rawRows = this.getRawRows();
    const width = Math.max(1, this.terminal.columns || 80);
    const cluster = this.getCluster(width, rawRows);
    const data = this.diffClusterPaint(cluster, rawRows, width);
    if (!data) return;

    this.originalWrite(
      beginSynchronizedOutput() + data + endSynchronizedOutput(),
    );
  }

  /**
   * Paint the fixed cluster region with per-line diffing.
   *
   * The TUI runs a render pass on every frame (e.g. while a spinner
   * animates), and the cluster carries stable content such as the
   * "Command not on the allowlist — run it?" prompt. Clearing and rewriting every
   * line on every pass makes that content visibly flicker on terminals
   * that do not composite synchronized output atomically, and it sends
   * the same bytes to the pty needlessly. Only repaint lines whose
   * content actually changed, and return an empty payload when nothing
   * changed so callers can skip the terminal write entirely.
   *
   * When the geometry changes (cluster grew/shrank, terminal resize) we
   * clear+write every NEW line but deliberately do not erase the previous
   * region. Every screen row is owned by exactly one writer this pass:
   * rows 1..(terminalRows - lines.length) by the TUI frame, and rows
   * startRow..terminalRows by this paint. A cluster-size change changes
   * the frame height, which on the ALT-screen renderer — the one this
   * extension uses (install() enters the alternate screen) — triggers
   * pi-tui's full redraw (pinned @earendil-works/pi-tui@0.85.1,
   * dist/tui-alt-screen.js:1450: full redraw on ANY width or height
   * change), so the frame has already rewritten every row it owns —
   * including the top rows of the old region when the cluster shrank.
   * Termux caveat (main-screen renderer only, never this extension's
   * path): pi-tui SKIPS the height-change full render in Termux sessions
   * (dist/tui-main-screen.js:306 — the software keyboard would replay the
   * whole history on every toggle) and falls back to a line-diff pass that
   * writes nothing when the frame's line count is unchanged, so the "frame
   * already rewrote its rows" guarantee does not hold on that renderer.
   * Erasing those rows here would destroy the frame content on the
   * production path: the classic case is the working-indicator line leaving
   * the cluster at agent_end, where the frame gains one row and its last
   * reply line lands exactly on the old footer's top row — the erase used
   * to wipe it out ("reply cut off until you scroll").
   */
  private diffClusterPaint(
    cluster: FixedEditorClusterRender,
    terminalRows: number,
    width: number,
  ): string {
    const lines = (this.decorateCluster(cluster).lines ?? []).map((line) =>
      sanitizeLine(line ?? "", width),
    );
    const last = this.lastClusterPaint;
    if (lines.length === 0) {
      // The cluster vanished entirely. The frame region now spans the
      // whole terminal and the TUI's full redraw (triggered by the height
      // change) clears it, so there is nothing to erase here — erasing
      // would destroy the frame content the write just emitted.
      this.lastClusterPaint = null;
      return "";
    }

    const startRow = Math.max(1, terminalRows - lines.length + 1);
    const wantCursor =
      this.getShowHardwareCursor() && cluster.cursor ? cluster.cursor : null;

    const sameGeometry =
      last !== null &&
      last.startRow === startRow &&
      last.width === width &&
      last.lines.length === lines.length;

    let data = "";

    if (!sameGeometry) {
      // Cluster grew/shrank or the terminal was resized: repaint every
      // line. Deliberately no erase of the previous region — see the
      // method doc above: the rows the old region released belong to the
      // frame, which just repainted them this pass.
      for (let i = 0; i < lines.length; i++) {
        data += moveCursor(startRow + i, 1) + clearLine() + lines[i];
      }
    } else {
      for (let i = 0; i < lines.length; i++) {
        if (lines[i] !== last.lines[i]) {
          data += moveCursor(startRow + i, 1) + clearLine() + lines[i];
        }
      }
    }

    // The TUI hides the hardware cursor on every render pass, so the
    // cluster must re-show it on every paint whenever it wants it
    // visible; otherwise only hide it if this paint just showed it.
    if (wantCursor) {
      data +=
        moveCursor(startRow + wantCursor.row, Math.max(1, wantCursor.col + 1)) +
        showCursor();
    } else if (last?.shown) {
      data += hideCursor();
    }

    this.lastClusterPaint = {
      startRow,
      width,
      lines,
      shown: wantCursor !== null,
    };

    // Keep the terminal scroll region at full screen, as every paint
    // previously did (writes above the cluster region set a partial
    // region and rely on the paint resetting it).
    if (data) data = resetScrollRegion() + data;

    return data;
  }

  dispose(options: DisposeOptions = {}): void {
    if (this.disposed) return;
    this.disposed = true;
    this.lastClusterPaint = null;

    for (const patch of this.patchedRenders.splice(0)) {
      patch.target.render = patch.originalRender;
    }

    this.removeInputListener?.();
    this.removeInputListener = null;
    if (this.emergencyCleanup) {
      process.removeListener("exit", this.emergencyCleanup);
      this.emergencyCleanup = null;
    }
    if (this.mouseReportingResumeTimer) {
      clearTimeout(this.mouseReportingResumeTimer);
      this.mouseReportingResumeTimer = null;
    }
    if (this.clipboardRestoreTimer) {
      clearTimeout(this.clipboardRestoreTimer);
      this.clipboardRestoreTimer = null;
    }

    this.terminal.write = this.originalWrite;
    if (this.originalDoRender) {
      this.tui.doRender = this.originalDoRender;
    }
    if (this.originalRender) {
      this.tui.render = this.originalRender;
    }
    if (this.originalCompositeLineAt) {
      this.tui.compositeLineAt = this.originalCompositeLineAt;
      this.originalCompositeLineAt = null;
    }
    if (this.rowsDescriptor) {
      Object.defineProperty(this.terminal, "rows", this.rowsDescriptor);
    } else {
      Reflect.deleteProperty(this.terminal, "rows");
    }

    this.restoreTerminalState(options);
  }

  private getRawRows(): number {
    return Math.max(2, readRows(this.terminal, this.rowsDescriptor));
  }

  private getScrollableRows(): number {
    if (
      this.disposed ||
      this.writing ||
      this.renderingCluster ||
      this.checkingOverlay ||
      this.hasVisibleOverlay()
    ) {
      return this.getRawRows();
    }

    const rawRows = this.getRawRows();
    const width = Math.max(1, this.terminal.columns || 80);
    const cluster = this.getCluster(width, rawRows);
    return Math.max(1, rawRows - cluster.lines.length);
  }

  private renderScrollableRoot(width: number): string[] {
    if (!this.originalRender || this.disposed || this.renderingScrollableRoot) {
      return this.originalRender?.(width) ?? [];
    }

    if (this.hasVisibleOverlay()) {
      return this.originalRender(width).map((line) =>
        sanitizeOverlayBaseLine(line, Math.max(1, width)),
      );
    }

    this.renderingScrollableRoot = true;
    try {
      const start = this.refreshRootWindow(width);
      return this.visibleRootLines.map((line, index) => {
        return this.renderSelectionHighlight(line, start + index, "root");
      });
    } finally {
      this.renderingScrollableRoot = false;
    }
  }

  private refreshRootWindow(width: number): number {
    if (!this.originalRender) return this.updateVisibleRootWindow();

    const rawRows = this.getRawRows();
    const renderWidth = Math.max(1, width);
    const cluster = this.getCluster(renderWidth, rawRows);
    const scrollableRows = Math.max(1, rawRows - cluster.lines.length);
    const lines = this.originalRender(renderWidth);
    this.rootLines = lines;
    if (
      this.scrollOffset > 0 &&
      this.lastRootLineCount > 0 &&
      lines.length > this.lastRootLineCount
    ) {
      this.scrollOffset += lines.length - this.lastRootLineCount;
    }
    this.lastRootLineCount = lines.length;
    this.maxScrollOffset = Math.max(0, lines.length - scrollableRows);
    this.scrollOffset = Math.max(
      0,
      Math.min(this.scrollOffset, this.maxScrollOffset),
    );

    return this.updateVisibleRootWindow(scrollableRows);
  }

  private handleInput(
    data: string,
  ): { consume?: boolean; data?: string } | undefined {
    if (this.disposed || this.hasVisibleOverlay()) return undefined;

    const mousePackets = this.mouseScroll ? parseSgrMousePackets(data) : null;
    if (mousePackets) {
      for (const packet of mousePackets) {
        this.handleMousePacket(packet);
      }
      return { consume: true };
    }

    const keyboardDelta = parseKeyboardScrollDelta(
      data,
      this.keyboardScrollShortcuts,
    );
    if (keyboardDelta === 0) return undefined;

    this.scrollBy(keyboardDelta);
    return { consume: true };
  }

  private handleMousePacket(packet: SgrMousePacket): void {
    const delta = mouseScrollDelta(packet);
    if (delta !== 0) {
      this.selectionDragging = false;
      this.scrollBy(delta);
      return;
    }

    const location = this.selectionLocationForPacket(packet);

    if (isRightPress(packet)) {
      this.selectionDragging = false;
      this.preserveSelectionFocusOnRelease = false;
      const selectedText = this.isLocationInsideSelection(location)
        ? this.getSelectedText()
        : "";
      if (selectedText) {
        this.onCopySelection?.(selectedText);
        this.lastLeftPress = null;
        this.pauseMouseReportingForContextMenu(selectedText);
        return;
      }

      this.clearSelection();
      this.lastLeftPress = null;
      this.pauseMouseReportingForContextMenu();
      return;
    }

    if (this.scrollSelectionAtViewportEdge(packet)) return;
    if (this.selectionDragging && isMouseRelease(packet)) {
      this.finishSelection(packet, location);
      return;
    }

    if (!location) return;

    if (isLeftPress(packet)) {
      this.startSelection(location);
      return;
    }

    if (
      this.selectionDragging &&
      isLeftDrag(packet) &&
      location.area === this.selectionArea
    ) {
      this.lastLeftPress = null;
      this.preserveSelectionFocusOnRelease = false;
      this.selectionFocus = location.point;
      this.requestRender();
      return;
    }
  }

  private updateVisibleRootWindow(
    scrollableRows = this.visibleScrollableRows,
  ): number {
    const rows = Math.max(1, scrollableRows);
    const start = Math.max(0, this.rootLines.length - rows - this.scrollOffset);
    const visibleLines = this.rootLines.slice(start, start + rows);
    while (visibleLines.length < rows) {
      visibleLines.push("");
    }

    this.visibleRootStart = start;
    this.visibleScrollableRows = rows;
    this.visibleRootLines = visibleLines;
    return start;
  }

  private finishSelection(
    packet: SgrMousePacket,
    location: SelectionLocation | null,
  ): void {
    if (!this.preserveSelectionFocusOnRelease) {
      this.selectionFocus =
        location?.area === this.selectionArea
          ? location.point
          : this.clampedSelectionPointForPacket(packet, this.selectionArea);
    }

    this.preserveSelectionFocusOnRelease = false;
    this.selectionDragging = false;
    const selectedText = this.getSelectedText();
    if (selectedText) {
      this.lastLeftPress = null;
      this.onCopySelection?.(selectedText);
    } else {
      this.clearSelection();
    }
    this.requestRender();
  }

  private startSelection(location: SelectionLocation): void {
    const now = Date.now();
    const line = location.point.line;
    if (
      this.lastLeftPress &&
      this.lastLeftPress.area === location.area &&
      this.lastLeftPress.line === line &&
      now - this.lastLeftPress.at <= DOUBLE_CLICK_MS
    ) {
      this.selectionArea = location.area;
      this.selectionAnchor = { line, col: 0 };
      this.selectionFocus = {
        line,
        col: this.selectionLineWidth(location.area, line),
      };
      this.selectionDragging = true;
      this.preserveSelectionFocusOnRelease = true;
      this.lastLeftPress = null;
      this.requestRender();
      return;
    }

    this.selectionArea = location.area;
    this.selectionAnchor = location.point;
    this.selectionFocus = location.point;
    this.selectionDragging = true;
    this.preserveSelectionFocusOnRelease = false;
    this.lastLeftPress = { area: location.area, line, at: now };
    this.requestRender();
  }

  private selectionLocationForPacket(
    packet: SgrMousePacket,
  ): SelectionLocation | null {
    if (packet.row < 1) return null;

    const col = Math.max(0, packet.col - 1);
    if (packet.row <= this.visibleScrollableRows) {
      return {
        area: "root",
        point: { line: this.visibleRootStart + packet.row - 1, col },
      };
    }

    const clusterLine = packet.row - this.visibleScrollableRows - 1;
    if (clusterLine >= this.visibleClusterLines.length) return null;

    return {
      area: "cluster",
      point: { line: clusterLine, col },
    };
  }

  private scrollSelectionAtViewportEdge(packet: SgrMousePacket): boolean {
    if (
      !this.selectionDragging ||
      this.selectionArea !== "root" ||
      !isLeftDrag(packet)
    )
      return false;

    const delta =
      packet.row <= 1 ? 1 : packet.row >= this.visibleScrollableRows ? -1 : 0;
    if (delta === 0) return false;

    const nextOffset = Math.max(
      0,
      Math.min(this.scrollOffset + delta, this.maxScrollOffset),
    );
    if (nextOffset === this.scrollOffset) return false;

    this.lastLeftPress = null;
    this.preserveSelectionFocusOnRelease = true;
    this.scrollOffset = nextOffset;
    const start = this.updateVisibleRootWindow();
    const edgeLine =
      delta > 0 ? start : start + Math.max(0, this.visibleScrollableRows - 1);
    this.selectionFocus = {
      line: edgeLine,
      col: Math.max(0, packet.col - 1),
    };
    this.requestRender();
    return true;
  }

  private clampedSelectionPointForPacket(
    packet: SgrMousePacket,
    area: SelectionArea | null,
  ): SelectionPoint {
    if (area === "cluster") {
      return {
        line: Math.max(
          0,
          Math.min(
            packet.row - this.visibleScrollableRows - 1,
            this.visibleClusterLines.length - 1,
          ),
        ),
        col: Math.max(0, packet.col - 1),
      };
    }

    const row = Math.max(1, Math.min(packet.row, this.visibleScrollableRows));
    return {
      line: this.visibleRootStart + row - 1,
      col: Math.max(0, packet.col - 1),
    };
  }

  private renderSelectionHighlight(
    line: string,
    lineIndex: number,
    area: SelectionArea,
  ): string {
    const range = this.getSelectionRangeForLine(lineIndex, area);
    if (!range) return line;

    const plain = stripAnsi(line);
    const startCol = Math.max(0, Math.min(range.startCol, visibleWidth(plain)));
    const endCol = Math.max(
      startCol,
      Math.min(range.endCol, visibleWidth(plain)),
    );
    if (startCol === endCol) return line;

    const before = sliceColumns(plain, 0, startCol);
    const selected = sliceColumns(plain, startCol, endCol);
    const after = sliceColumns(plain, endCol, Number.POSITIVE_INFINITY);
    return `${before}\x1b[7m${selected}\x1b[27m${after}`;
  }

  private selectionLineWidth(area: SelectionArea, lineIndex: number): number {
    const lines =
      area === "root" ? this.visibleRootLines : this.visibleClusterLines;
    const firstLine = area === "root" ? this.visibleRootStart : 0;
    return visibleWidth(stripAnsi(lines[lineIndex - firstLine] ?? ""));
  }

  private getSelectedText(): string {
    if (!this.selectionArea || !this.selectionAnchor || !this.selectionFocus)
      return "";

    const start =
      compareSelectionPoints(this.selectionAnchor, this.selectionFocus) <= 0
        ? this.selectionAnchor
        : this.selectionFocus;
    const end =
      start === this.selectionAnchor
        ? this.selectionFocus
        : this.selectionAnchor;
    if (start.line === end.line && start.col === end.col) return "";

    const lines =
      this.selectionArea === "root" ? this.rootLines : this.visibleClusterLines;
    const selected: string[] = [];
    for (let lineIndex = start.line; lineIndex <= end.line; lineIndex++) {
      const line = stripAnsi(lines[lineIndex] ?? "");
      const startCol = lineIndex === start.line ? start.col : 0;
      const endCol =
        lineIndex === end.line ? end.col : Number.POSITIVE_INFINITY;
      selected.push(sliceColumns(line, startCol, endCol));
    }

    return selected
      .join("\n")
      .replace(/[ \t]+$/gm, "")
      .trimEnd();
  }

  private getSelectionRangeForLine(
    lineIndex: number,
    area: SelectionArea,
  ): { startCol: number; endCol: number } | null {
    if (
      this.selectionArea !== area ||
      !this.selectionAnchor ||
      !this.selectionFocus
    )
      return null;

    const start =
      compareSelectionPoints(this.selectionAnchor, this.selectionFocus) <= 0
        ? this.selectionAnchor
        : this.selectionFocus;
    const end =
      start === this.selectionAnchor
        ? this.selectionFocus
        : this.selectionAnchor;
    if (lineIndex < start.line || lineIndex > end.line) return null;

    return {
      startCol: lineIndex === start.line ? start.col : 0,
      endCol: lineIndex === end.line ? end.col : Number.POSITIVE_INFINITY,
    };
  }

  private isLocationInsideSelection(
    location: SelectionLocation | null,
  ): boolean {
    if (!location || location.area !== this.selectionArea) return false;
    const range = this.getSelectionRangeForLine(
      location.point.line,
      location.area,
    );
    return Boolean(
      range &&
      location.point.col >= range.startCol &&
      location.point.col < range.endCol,
    );
  }

  private scrollBy(delta: number): void {
    const width = Math.max(1, this.terminal.columns || 80);
    this.refreshRootWindow(width);

    const nextOffset = Math.max(
      0,
      Math.min(this.scrollOffset + delta, this.maxScrollOffset),
    );
    if (nextOffset === this.scrollOffset) return;

    this.clearSelection();
    this.lastLeftPress = null;
    this.scrollOffset = nextOffset;
    this.repaintScrollableViewport(width);
    this.requestRender();
  }

  private requestRender(): void {
    if (typeof this.tui.requestRender === "function") {
      this.tui.requestRender();
    }
  }

  private repaintScrollableViewport(width: number): void {
    if (this.disposed || this.writing || this.hasVisibleOverlay()) return;

    const rawRows = this.getRawRows();
    const cluster = this.getCluster(width, rawRows);
    const scrollableRows = Math.max(1, rawRows - cluster.lines.length);
    const start = this.updateVisibleRootWindow(scrollableRows);
    let buffer =
      beginSynchronizedOutput() +
      setScrollRegion(1, scrollableRows) +
      moveCursor(1, 1);

    for (let row = 0; row < scrollableRows; row++) {
      if (row > 0) buffer += "\r\n";
      buffer += clearLine();
      buffer += sanitizeLine(
        this.renderSelectionHighlight(
          this.visibleRootLines[row] ?? "",
          start + row,
          "root",
        ),
        width,
      );
    }

    buffer +=
      this.diffClusterPaint(cluster, rawRows, width) || resetScrollRegion();
    buffer += endSynchronizedOutput();
    this.originalWrite(buffer);
  }

  private pauseMouseReportingForContextMenu(
    textToRestoreToClipboard: string | null = null,
  ): void {
    if (this.mouseReportingResumeTimer) {
      clearTimeout(this.mouseReportingResumeTimer);
    }
    if (this.clipboardRestoreTimer) {
      clearTimeout(this.clipboardRestoreTimer);
      this.clipboardRestoreTimer = null;
    }

    this.originalWrite(
      beginSynchronizedOutput() +
        disableMouseReporting() +
        endSynchronizedOutput(),
    );
    this.mouseReportingResumeTimer = setTimeout(() => {
      this.mouseReportingResumeTimer = null;
      if (!this.disposed) {
        this.originalWrite(
          beginSynchronizedOutput() +
            enableMouseReporting() +
            endSynchronizedOutput(),
        );
      }
    }, CONTEXT_MENU_MOUSE_REPORTING_PAUSE_MS);

    if (
      typeof this.mouseReportingResumeTimer === "object" &&
      "unref" in this.mouseReportingResumeTimer
    ) {
      this.mouseReportingResumeTimer.unref();
    }

    const restoreClipboard = this.onCopySelection;
    if (!textToRestoreToClipboard || !restoreClipboard) return;

    let remainingRestores = Math.ceil(
      CONTEXT_MENU_SELECTION_RESTORE_WINDOW_MS /
        CONTEXT_MENU_CLIPBOARD_RESTORE_INTERVAL_MS,
    );
    const scheduleClipboardRestore = () => {
      this.clipboardRestoreTimer = setTimeout(() => {
        this.clipboardRestoreTimer = null;
        if (this.disposed) return;

        remainingRestores -= 1;
        if (this.getSelectedText() !== textToRestoreToClipboard) return;

        restoreClipboard(textToRestoreToClipboard);
        if (remainingRestores > 0) {
          scheduleClipboardRestore();
        }
      }, CONTEXT_MENU_CLIPBOARD_RESTORE_INTERVAL_MS);

      if (
        typeof this.clipboardRestoreTimer === "object" &&
        "unref" in this.clipboardRestoreTimer
      ) {
        this.clipboardRestoreTimer.unref();
      }
    };

    scheduleClipboardRestore();
  }

  private clearSelection(): void {
    this.selectionArea = null;
    this.selectionAnchor = null;
    this.selectionFocus = null;
    this.selectionDragging = false;
    this.preserveSelectionFocusOnRelease = false;
  }

  private activeExtendedKeyboardMode(): ExtendedKeyboardMode | null {
    if (this.terminal.kittyProtocolActive === true) return "kitty";
    if (Reflect.get(this.terminal, "_modifyOtherKeysActive") === true)
      return "modifyOtherKeys";
    return null;
  }

  private enableAlternateScreenKeyboardMode(): string {
    this.extendedKeyboardMode = this.activeExtendedKeyboardMode();
    return this.extendedKeyboardMode
      ? enableExtendedKeyboardMode(this.extendedKeyboardMode)
      : "";
  }

  private restoreTerminalState(options: DisposeOptions = {}): void {
    const activeMode =
      this.extendedKeyboardMode ?? this.activeExtendedKeyboardMode();
    const restoreMainScreenMode =
      !options.resetExtendedKeyboardModes &&
      this.extendedKeyboardMode === null &&
      activeMode !== null;

    this.originalWrite(
      beginSynchronizedOutput() +
        resetScrollRegion() +
        (this.mouseScroll ? disableMouseReporting() : "") +
        (activeMode ? disableExtendedKeyboardMode(activeMode) : "") +
        enableAlternateScrollMode() +
        exitAlternateScreen() +
        (restoreMainScreenMode && activeMode
          ? enableExtendedKeyboardMode(activeMode)
          : "") +
        (options.resetExtendedKeyboardModes
          ? resetExtendedKeyboardModes()
          : "") +
        endSynchronizedOutput(),
    );
  }

  private restoreTerminalStateForExit(): void {
    try {
      this.restoreTerminalState({ resetExtendedKeyboardModes: true });
    } catch {
      // Process-exit cleanup cannot report useful errors and must not throw.
    }
  }

  private write(data: string): void {
    if (this.disposed || this.writing) {
      this.originalWrite(data);
      return;
    }
    if (this.hasVisibleOverlay()) {
      // Overlay renders own over the cluster region; invalidate the
      // cached paint so the next cluster paint is a full repaint.
      // Assumes pi-tui sets the overlay state before the render pass
      // that first paints it (its addOverlay → requestRender ordering).
      this.lastClusterPaint = null;
      this.originalWrite(data);
      return;
    }

    this.writing = true;
    try {
      const rawRows = this.getRawRows();
      const width = Math.max(1, this.terminal.columns || 80);
      const cluster = this.getCluster(width, rawRows);
      const reservedRows = cluster.lines.length;

      if (reservedRows === 0 || rawRows <= 2) {
        this.originalWrite(data);
        return;
      }

      const scrollBottom = Math.max(1, rawRows - reservedRows);

      // pi-tui's forced full redraw (requestRender(true) after suspend/
      // resume, external-editor return, /reload, or this extension's own
      // install()) starts the frame with ESC[2J — erase the ENTIRE screen,
      // including the cluster region this extension owns below
      // scrollBottom. The diff-based cluster paint below would then emit
      // nothing when the cluster content is byte-identical to the last
      // paint, leaving the border/footer region blank until the next
      // cluster geometry change (e.g. the input wrapping to a second
      // line). Re-entrant alternate-screen entry clears the screen the
      // same way. Treat either as a full wipe of our region and force a
      // full cluster repaint in the same write.
      if (
        data.includes(eraseEntireScreen()) ||
        data.includes(enterAlternateScreen())
      ) {
        this.lastClusterPaint = null;
      }

      const hardwareCursorRow =
        typeof this.tui.hardwareCursorRow === "number"
          ? this.tui.hardwareCursorRow
          : typeof this.tui.cursorRow === "number"
            ? this.tui.cursorRow
            : 0;
      const viewportTop =
        typeof this.tui.previousViewportTop === "number"
          ? this.tui.previousViewportTop
          : 0;
      const screenRow = Math.max(
        1,
        Math.min(scrollBottom, hardwareCursorRow - viewportTop + 1),
      );
      const clusterPaint =
        this.diffClusterPaint(cluster, rawRows, width) || resetScrollRegion();
      const buffer =
        beginSynchronizedOutput() +
        setScrollRegion(1, scrollBottom) +
        moveCursor(screenRow, 1) +
        data +
        clusterPaint +
        endSynchronizedOutput();

      this.originalWrite(buffer);
    } finally {
      this.writing = false;
    }
  }

  private getCluster(
    width: number,
    terminalRows: number,
  ): FixedEditorClusterRender {
    if (
      this.renderPassActive &&
      this.renderPassCluster?.width === width &&
      this.renderPassCluster.terminalRows === terminalRows
    ) {
      return this.renderPassCluster.cluster;
    }

    const cluster = this.withClusterRender(() =>
      this.renderCluster(width, terminalRows),
    );
    this.visibleClusterLines = cluster.lines;
    if (this.renderPassActive) {
      this.renderPassCluster = { width, terminalRows, cluster };
    }
    return cluster;
  }

  private decorateCluster(
    cluster: FixedEditorClusterRender,
  ): FixedEditorClusterRender {
    if (this.selectionArea !== "cluster") return cluster;

    return {
      ...cluster,
      lines: cluster.lines.map((line, index) =>
        this.renderSelectionHighlight(line, index, "cluster"),
      ),
    };
  }

  private withClusterRender<T>(render: () => T): T {
    const wasRenderingCluster = this.renderingCluster;
    this.renderingCluster = true;
    try {
      return render();
    } finally {
      this.renderingCluster = wasRenderingCluster;
    }
  }

  private hasVisibleOverlay(): boolean {
    if (this.checkingOverlay) return false;

    this.checkingOverlay = true;
    try {
      if (typeof this.tui.hasOverlay === "function" && this.tui.hasOverlay()) {
        return true;
      }

      const overlayStack = Reflect.get(this.tui, "overlayStack");
      if (!Array.isArray(overlayStack)) {
        return false;
      }

      return overlayStack.some((entry) => entry && entry.hidden !== true);
    } finally {
      this.checkingOverlay = false;
    }
  }
}
