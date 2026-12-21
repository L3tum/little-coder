import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

export const CURSOR_MARKER = "\x1b_pi:c\x07";
// pi >= 1.x draws the editor's fake cursor with private APC markers that the
// TUI normally resolves to standard reverse video (ESC[7m ... ESC[27m) right
// before terminal output (pi-tui's resolveFakeCursors). The fixed-editor
// cluster re-renders editor lines OUTSIDE that path, so we resolve them here;
// terminals that do not silently ignore unknown APC sequences (Windows
// Terminal via conpty) otherwise print literal "pi:fc"/"pi:/fc" garbage in the
// input box and corrupt the line's rendering.
export const FAKE_CURSOR_START = "\x1b_pi:fc\x07";
export const FAKE_CURSOR_END = "\x1b_pi:/fc\x07";
// CURSOR_MARKER + FAKE_CURSOR_START + text + FAKE_CURSOR_END (pi-tui's
// FOCUSED_FAKE_CURSOR pattern).
const FOCUSED_FAKE_CURSOR =
  /(\x1b_pi:c\x07)\x1b_pi:fc\x07(.*?)(?:\x1b_pi:\/fc\x07|$)/s;

function resolveFakeCursorMarkers(
  line: string,
  showHardwareCursor: boolean,
): string {
  if (!line.includes(FAKE_CURSOR_START) && !line.includes(FAKE_CURSOR_END)) {
    return line;
  }
  // When the hardware cursor is shown at the marker position, the fake cursor
  // directly after CURSOR_MARKER is redundant — the terminal cursor is drawn
  // there. Drop it (keeps CURSOR_MARKER + plain text), matching pi-tui's
  // resolveFakeCursor() semantics.
  const resolved = showHardwareCursor
    ? line.replace(FOCUSED_FAKE_CURSOR, "$1$2")
    : line;
  return resolved
    .split(FAKE_CURSOR_START)
    .join("\x1b[7m")
    .split(FAKE_CURSOR_END)
    .join("\x1b[27m");
}

function resolveFakeCursorMarkersInLines(
  lines: string[],
  showHardwareCursor: boolean,
): string[] {
  return lines.map((line) =>
    resolveFakeCursorMarkers(line, showHardwareCursor),
  );
}

export interface FixedEditorClusterInput {
  width: number;
  terminalRows: number;
  statusLines?: string[];
  topLines?: string[];
  editorLines: string[];
  secondaryLines?: string[];
  transcriptLines?: string[];
  lastPromptLines?: string[];
  /**
   * pi-tui's showHardwareCursor state at render time. Controls whether the
   * focused fake cursor (directly after CURSOR_MARKER) is dropped in favor
   * of the hardware cursor, exactly like pi-tui's own resolution path.
   */
  showHardwareCursor?: boolean;
}

export interface FixedEditorCursor {
  row: number;
  col: number;
}

export interface FixedEditorClusterRender {
  lines: string[];
  cursor: FixedEditorCursor | null;
}

function normalizeLines(lines: string[] | undefined, width: number): string[] {
  if (!lines || width <= 0) return [];

  return lines
    .filter((line) => line !== undefined && line !== null)
    .map((line) =>
      visibleWidth(line) > width
        ? truncateToWidth(line, width, "", true)
        : line,
    );
}

function takeTail(lines: string[], count: number): string[] {
  if (count <= 0) return [];
  return lines.length <= count ? lines : lines.slice(lines.length - count);
}

function capEditorLines(lines: string[], count: number): string[] {
  if (count <= 0) return [];
  if (lines.length <= count) return lines;

  const cursorRow = lines.findIndex((line) => line.includes(CURSOR_MARKER));
  if (cursorRow !== -1) {
    const start = Math.max(
      0,
      Math.min(cursorRow - count + 1, lines.length - count),
    );
    return lines.slice(start, start + count);
  }

  const selectedRow = lines.findIndex((line) =>
    line
      .replace(/\x1b\[[0-9;]*m/g, "")
      .trimStart()
      .startsWith("→ "),
  );
  if (selectedRow === -1) {
    return lines.slice(0, count);
  }

  const start = Math.max(
    0,
    Math.min(selectedRow - Math.floor(count / 2), lines.length - count),
  );
  return lines.slice(start, start + count);
}

function extractCursor(lines: string[]): FixedEditorClusterRender {
  let cursor: FixedEditorCursor | null = null;
  const cleaned = lines.map((line, row) => {
    const markerIndex = line.indexOf(CURSOR_MARKER);
    if (markerIndex === -1) return line;

    if (!cursor) {
      cursor = {
        row,
        col: visibleWidth(line.slice(0, markerIndex)),
      };
    }

    return (
      line.slice(0, markerIndex) +
      line.slice(markerIndex + CURSOR_MARKER.length)
    );
  });

  return { lines: cleaned, cursor };
}

export function renderFixedEditorCluster(
  input: FixedEditorClusterInput,
): FixedEditorClusterRender {
  const width = Math.max(1, input.width);
  const maxRows = Math.max(1, input.terminalRows - 1);

  const showHardwareCursor = input.showHardwareCursor === true;
  const statusLines = normalizeLines(input.statusLines, width);
  const topLines = normalizeLines(input.topLines, width);
  const editorSource = resolveFakeCursorMarkersInLines(
    normalizeLines(input.editorLines, width),
    showHardwareCursor,
  );
  const secondaryLines = resolveFakeCursorMarkersInLines(
    normalizeLines(input.secondaryLines, width),
    showHardwareCursor,
  );
  const transcriptLines = resolveFakeCursorMarkersInLines(
    normalizeLines(input.transcriptLines, width),
    showHardwareCursor,
  );
  const lastPromptLines = resolveFakeCursorMarkersInLines(
    normalizeLines(input.lastPromptLines, width),
    showHardwareCursor,
  );

  const editorLines = capEditorLines(editorSource, maxRows);
  let remaining = maxRows - editorLines.length;

  const top = takeTail(topLines, remaining);
  remaining -= top.length;

  const secondary = takeTail(secondaryLines, remaining);
  remaining -= secondary.length;

  const lastPrompt = takeTail(lastPromptLines, remaining);
  remaining -= lastPrompt.length;

  const status = takeTail(statusLines, remaining);
  remaining -= status.length;

  const transcript = takeTail(transcriptLines, remaining);

  return extractCursor([
    ...status,
    ...top,
    ...editorLines,
    ...secondary,
    ...transcript,
    ...lastPrompt,
  ]);
}
