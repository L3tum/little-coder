import { afterEach, describe, expect, it } from "vitest";
import {
  eraseEntireScreen,
  TerminalSplitCompositor,
  type TerminalLike,
} from "./terminal-split.ts";
import {
  CURSOR_MARKER,
  FAKE_CURSOR_END,
  FAKE_CURSOR_START,
  renderFixedEditorCluster,
} from "./cluster.ts";
import type { FixedEditorClusterRender } from "./cluster.ts";

// Regression tests for the fixed-editor cluster paint (df3dbca follow-up).
//
// The cluster occupies the bottom N rows of the terminal; the TUI frame owns
// every row above it. When the cluster shrinks (the canonical case: pi clears
// the working-indicator line from its statusContainer at agent_end), the
// frame gains exactly one row and its full redraw writes the last reply line
// onto the old footer's top row. The compositor then emits the cluster paint
// AFTER the frame bytes in the same write, so any "erase the old region"
// pass there destroys the frame content the user just received.
//
// pi-tui-side half of the contract (pinned build:
// @earendil-works/pi-tui@0.85.1): the no-erase guarantee above rests on the
// TUI full-redrawing when the frame height changes. That holds on the
// ALT-screen renderer — dist/tui-alt-screen.js:1450 full-redraws on ANY
// width or height change (previousScreenWidth/previousScreenHeight
// mismatch) — which is the renderer this extension uses (install() enters
// the alternate screen unconditionally). The MAIN-screen renderer
// (dist/tui-main-screen.js:306) is different: in Termux sessions it SKIPS
// the height-change full render (the software keyboard would replay the
// whole history on every toggle) and applies a line-diff pass instead, which
// writes nothing when the frame's line count is unchanged. A future pi-tui
// upgrade that changes either renderer's height-change semantics must
// re-verify this contract before the no-erase paint is trusted again.

const ROWS = 40;
const COLS = 80;

// Every install() registers a process.once("exit") cleanup handler and
// replaces the terminal's rows getter. The tests' compositors are torn down
// after each test so those registrations never outlive the test.
let activeCompositor: TerminalSplitCompositor | null = null;

afterEach(() => {
  activeCompositor?.dispose();
  activeCompositor = null;
});

const cursorOn = (row: number): string => "\x1b[" + row + ";1H";

function makeCompositor(initialLines: string[], rootLines: string[] = []) {
  const written: string[] = [];
  let inputListener: ((data: string) => void) | null = null;
  const terminal = {
    columns: COLS,
    write(data: string) {
      written.push(data);
    },
    written,
  } as unknown as TerminalLike & { written: string[] };
  // `rows` must be a getter (as on real terminals) so the compositor's
  // readRows uses the captured original getter instead of the installed
  // override (which would recurse).
  Object.defineProperty(terminal, "rows", {
    configurable: true,
    get: () => ROWS,
  });
  let lines = [...initialLines];
  const renderCluster = (
    _width: number,
    _terminalRows: number,
  ): FixedEditorClusterRender => ({ lines: [...lines], cursor: null });
  const compositor = new TerminalSplitCompositor({
    tui: {
      children: [],
      addInputListener: (fn: (data: string) => void) => {
        inputListener = fn;
        return () => {};
      },
      hasOverlay: () => false,
      requestRender: () => {},
      doRender: () => {},
      render: () => rootLines,
    } as any,
    terminal,
    renderCluster,
    getShowHardwareCursor: () => false,
    mouseScroll: false,
  });
  compositor.install();
  activeCompositor = compositor;
  const lastWrite = (): string => {
    const entry = written[written.length - 1];
    if (typeof entry !== "string") {
      throw new Error("no terminal write captured");
    }
    return entry;
  };
  return {
    compositor,
    terminal,
    setLines(next: string[]) {
      lines = [...next];
    },
    feedInput(data: string) {
      if (!inputListener) {
        throw new Error("input listener not registered");
      }
      inputListener(data);
    },
    lastWrite,
  };
}

const CLEAR_ROW_36 = "\x1b[36;1H\x1b[2K";

describe("TerminalSplitCompositor cluster paint", () => {
  it("does not erase frame content when the cluster shrinks (agent_end working indicator)", () => {
    // Cluster with the working-indicator line: 5 lines -> footer rows 36..40.
    const { terminal, setLines, lastWrite } = makeCompositor([
      "working-line",
      "status-line",
      "sep-top",
      "editor-line",
      "sep-bottom",
    ]);

    // Render pass 1: frame height 35 (rows 1..35), footer painted at 36..40.
    terminal.write(cursorOn(35) + "OLD CHAT LINE");
    expect(lastWrite()).toContain("working-line");

    // agent_end: pi clears the working indicator -> cluster shrinks to 4
    // lines -> frame height 36. The TUI full redraw writes the last reply
    // line onto row 36 (the old footer's top row).
    setLines(["status-line", "sep-top", "editor-line", "sep-bottom"]);
    terminal.write(cursorOn(36) + "LAST REPLY LINE");

    const buffer = lastWrite();
    expect(buffer).toContain("LAST REPLY LINE");
    // The old region's top row (36) is frame territory in this pass: it must
    // NOT be cleared anywhere in this buffer after the frame wrote it.
    expect(buffer).not.toContain(CLEAR_ROW_36);
    // The footer itself is repainted at rows 37..40.
    expect(buffer).toContain(cursorOn(37));
    expect(buffer).toContain("editor-line");
  });

  it("scroll repaint clears+writes the scrollable region FIRST, then merges the cluster paint (repaintScrollableViewport)", () => {
    // A root window long enough to scroll: 50 root lines, 4-line cluster,
    // 40 rows => 36 scrollable rows, maxScrollOffset 50-36 = 14.
    const root = Array.from({ length: 50 }, (_, i) => "ROOT-LINE-" + (i + 1));
    const { feedInput, terminal, lastWrite } = makeCompositor(
      ["status-line", "sep-top", "editor-line", "sep-bottom"],
      root,
    );

    // PageUp scrolls 10 lines up: visible window becomes ROOT-LINE-5..40.
    feedInput("\x1b[5~");
    const buffer = lastWrite();

    // The scrollable region (rows 1..36) is bounded, then cleared+written
    // line by line IN THE SAME WRITE (home cursor + \r\n advancement) — so
    // this paint never depends on the TUI frame having just rewritten
    // those rows (the ordering guarantee of the third diffClusterPaint
    // call site).
    expect(buffer).toContain("\x1b[1;36r");
    expect(buffer).toContain(cursorOn(1) + "\x1b[2KROOT-LINE-5");
    expect(buffer).toContain("\r\n" + "\x1b[2KROOT-LINE-40");
    // The diffClusterPaint output is merged into the SAME write, AFTER the
    // scrollable-region bytes: it resets the partial scroll region first
    // (ESC[r), then clear+writes the footer lines at rows 37..40.
    expect(buffer).toContain("\x1b[2KROOT-LINE-40" + "\x1b[r");
    expect(buffer).toContain(cursorOn(37) + "\x1b[2Kstatus-line");
    expect(buffer).toContain(cursorOn(40) + "\x1b[2Ksep-bottom");
    expect(buffer.indexOf("ROOT-LINE-5")).toBeLessThan(
      buffer.indexOf(cursorOn(37)),
    );
    // Region + cluster went out as ONE synchronized write.
    expect(
      terminal.written.filter((w) => w.includes("ROOT-LINE-5")).length,
    ).toBe(1);

    // Scrolling back down repaints the changed root window (ROOT-LINE-15..50);
    // the cluster is unchanged, so diffClusterPaint emits nothing and the
    // write appends the scroll-region reset instead.
    feedInput("\x1b[6~");
    const buffer2 = lastWrite();
    expect(buffer2).toContain(cursorOn(1) + "\x1b[2KROOT-LINE-15");
    expect(buffer2).toContain("\x1b[r");
    expect(buffer2).not.toContain("status-line");
  });

  it("repaints the new footer region when the cluster grows", () => {
    const { terminal, setLines, lastWrite } = makeCompositor([
      "status-line",
      "sep-top",
      "editor-line",
      "sep-bottom",
    ]);

    // 4-line cluster: frame owns rows 1..36 (reply last line at row 36).
    terminal.write(cursorOn(36) + "BOTTOM CHAT LINE");
    expect(lastWrite()).toContain("status-line");

    // The working indicator appears -> cluster grows to 5 lines -> footer
    // rows 36..40, frame rows 1..35.
    setLines([
      "working-line",
      "status-line",
      "sep-top",
      "editor-line",
      "sep-bottom",
    ]);
    terminal.write(cursorOn(35) + "NEW CHAT LINE");

    const buffer = lastWrite();
    expect(buffer).toContain("working-line");
    expect(buffer).toContain(cursorOn(36) + "\x1b[2Kworking-line");
    // Row 35 is frame territory in this pass and must not be erased.
    expect(buffer).not.toContain(cursorOn(35) + "\x1b[2K");
  });

  it("only repaints changed lines when the geometry is stable (no flicker)", () => {
    const { terminal, setLines, lastWrite } = makeCompositor([
      "working-line",
      "status-line",
      "sep-top",
      "editor-line",
      "sep-bottom",
    ]);

    terminal.write("PASS-1");

    setLines([
      "working-line-2",
      "status-line",
      "sep-top",
      "editor-line",
      "sep-bottom",
    ]);
    terminal.write("PASS-2");

    const buffer = lastWrite();
    expect(buffer).toContain("working-line-2");
    // Unchanged lines must not be re-emitted (the df3dbca anti-flicker
    // guarantee this change must not regress).
    expect(buffer).not.toContain("status-line");
    expect(buffer).not.toContain("editor-line");
  });

  it("repaints the whole cluster region when the frame erases the screen (ESC[2J) and the content is unchanged", () => {
    const { terminal, lastWrite } = makeCompositor([
      "status-line",
      "sep-top",
      "editor-line",
      "sep-bottom",
    ]);

    // Steady-state paint: records lastClusterPaint (rows 37..40).
    terminal.write("PASS-1");
    expect(lastWrite()).toContain("status-line");

    // pi-tui's forced full redraw (requestRender(true) after suspend/resume,
    // external-editor return, /reload, or this extension's own install())
    // starts the frame with ESC[2J, which erases the ENTIRE screen —
    // including the cluster region this extension owns. The cluster content
    // is byte-identical to the last paint, so the diff-only paint would
    // emit nothing and leave the border/footer region blank until the next
    // geometry change (e.g. the input wrapping to a second line). The
    // cluster must be fully repainted in the same write.
    terminal.write(eraseEntireScreen() + cursorOn(1) + "FRAME LINE 1");

    const buffer = lastWrite();
    expect(buffer).toContain("\x1b[2Kstatus-line");
    expect(buffer).toContain("\x1b[2Ksep-top");
    expect(buffer).toContain("\x1b[2Keditor-line");
    expect(buffer).toContain("\x1b[2Ksep-bottom");
  });

  it("repaints the whole cluster region when the frame re-enters the alternate screen (ESC[?1049h)", () => {
    const { terminal, lastWrite } = makeCompositor([
      "status-line",
      "sep-top",
      "editor-line",
      "sep-bottom",
    ]);

    terminal.write("PASS-1");
    expect(lastWrite()).toContain("status-line");

    // Re-entrant alternate-screen entry clears the screen the same way
    // ESC[2J does.
    terminal.write("\x1b[?1049h" + cursorOn(1) + "FRAME LINE 1");

    const buffer = lastWrite();
    expect(buffer).toContain("\x1b[2Kstatus-line");
    expect(buffer).toContain("\x1b[2Ksep-bottom");
  });

  it("emits nothing when the cluster vanishes (no erase of frame rows)", () => {
    // The requestRepaint entry point (the doRender-wrapper path) is what
    // keeps this scenario covered.
    const { compositor, terminal, setLines } = makeCompositor([
      "working-line",
      "status-line",
      "sep-top",
      "editor-line",
      "sep-bottom",
    ]);

    terminal.write("PASS-1");
    const writesBefore = terminal.written.length;

    setLines([]);
    compositor.requestRepaint();

    // No bytes may have been emitted for the vanished region: erasing it
    // here would clear rows the frame now owns.
    expect(terminal.written.length).toBe(writesBefore);
  });
});

// Regression tests for pi >= 1.x fake-cursor marker resolution.
//
// pi 1.x draws the editor's fake cursor with private APC markers
// (ESC_pi:fc BEL ... ESC_pi:/fc BEL) that pi-tui resolves to standard
// reverse video (ESC[7m ... ESC[27m) right before terminal output. The
// fixed-editor cluster re-renders editor lines OUTSIDE that resolution
// path; if the raw markers ever reach the terminal, Windows Terminal via
// conpty prints literal "pi:fc"/"pi:/fc" text in the input box and the
// line's rendering breaks (the markers are unassigned ECMA-48 sequences).
describe("renderFixedEditorCluster fake-cursor markers", () => {
  it("resolves fake-cursor markers to reverse video when the hardware cursor is hidden", () => {
    const line = "ab" + FAKE_CURSOR_START + "c" + FAKE_CURSOR_END + "de";
    const { lines } = renderFixedEditorCluster({
      width: 80,
      terminalRows: 40,
      editorLines: ["> " + line],
      showHardwareCursor: false,
    });
    const joined = lines.join("\n");
    // No private marker bytes may survive into terminal output.
    expect(joined).not.toContain(FAKE_CURSOR_START);
    expect(joined).not.toContain(FAKE_CURSOR_END);
    expect(joined).not.toContain("\x1b_pi:");
    // The fake cursor must be standard SGR reverse video.
    expect(joined).toContain("> ab\x1b[7mc\x1b[27mde");
  });

  it("drops the focused fake cursor when the hardware cursor is shown (pi-tui semantics)", () => {
    // pi emits: CURSOR_MARKER + FAKE_CURSOR_START + <char> + FAKE_CURSOR_END
    const line =
      "ab" + CURSOR_MARKER + FAKE_CURSOR_START + "c" + FAKE_CURSOR_END + "de";
    const result = renderFixedEditorCluster({
      width: 80,
      terminalRows: 40,
      editorLines: ["> " + line],
      showHardwareCursor: true,
    });
    const joined = result.lines.join("\n");
    expect(joined).not.toContain(FAKE_CURSOR_START);
    expect(joined).not.toContain(FAKE_CURSOR_END);
    expect(joined).not.toContain(CURSOR_MARKER);
    expect(joined).not.toContain("\x1b[7m");
    expect(joined).toContain("> abcde");
    // Cursor at the marker's column: visibleWidth("> ab") = 4, first (only)
    // cluster line -> row 0.
    expect(result.cursor).toEqual({ row: 0, col: 4 });
  });

  it("passes through lines without markers unchanged", () => {
    const { lines } = renderFixedEditorCluster({
      width: 80,
      terminalRows: 40,
      editorLines: ["> plain line", "unrelated status"],
      showHardwareCursor: true,
    });
    expect(lines.join("\n")).toContain("> plain line");
    expect(lines.join("\n")).not.toContain("\x1b[7m");
  });

  it("resolves fake-cursor markers in secondaryLines exactly as in editorLines", () => {
    // resolveFakeCursorMarkersInLines covers all four content groups the
    // cluster renders (editor, secondary, transcript, lastPrompt) — the
    // editor group alone is exercised above. Pin the remaining three so a
    // regression that narrows the pass back to editorLines is caught.
    const line = "ab" + FAKE_CURSOR_START + "c" + FAKE_CURSOR_END + "de";
    const { lines } = renderFixedEditorCluster({
      width: 80,
      terminalRows: 40,
      editorLines: [],
      secondaryLines: ["> " + line],
      showHardwareCursor: false,
    });
    const joined = lines.join("\n");
    // Same guarantees as the editorLines case: marker bytes gone, cursor
    // character rendered as standard SGR reverse video.
    expect(joined).not.toContain(FAKE_CURSOR_START);
    expect(joined).not.toContain(FAKE_CURSOR_END);
    expect(joined).not.toContain("\x1b_pi:");
    expect(joined).toContain("> ab\x1b[7mc\x1b[27mde");
  });

  it("resolves fake-cursor markers in transcriptLines exactly as in editorLines", () => {
    const line = "ab" + FAKE_CURSOR_START + "c" + FAKE_CURSOR_END + "de";
    const { lines } = renderFixedEditorCluster({
      width: 80,
      terminalRows: 40,
      editorLines: [],
      transcriptLines: ["> " + line],
      showHardwareCursor: false,
    });
    const joined = lines.join("\n");
    expect(joined).not.toContain(FAKE_CURSOR_START);
    expect(joined).not.toContain(FAKE_CURSOR_END);
    expect(joined).not.toContain("\x1b_pi:");
    expect(joined).toContain("> ab\x1b[7mc\x1b[27mde");
  });

  it("resolves fake-cursor markers in lastPromptLines exactly as in editorLines", () => {
    const line = "ab" + FAKE_CURSOR_START + "c" + FAKE_CURSOR_END + "de";
    const { lines } = renderFixedEditorCluster({
      width: 80,
      terminalRows: 40,
      editorLines: [],
      lastPromptLines: ["> " + line],
      showHardwareCursor: false,
    });
    const joined = lines.join("\n");
    expect(joined).not.toContain(FAKE_CURSOR_START);
    expect(joined).not.toContain(FAKE_CURSOR_END);
    expect(joined).not.toContain("\x1b_pi:");
    expect(joined).toContain("> ab\x1b[7mc\x1b[27mde");
  });

  it("passes a bare CURSOR_MARKER through the resolver and reports it as the cursor position", () => {
    // A CURSOR_MARKER WITHOUT the FAKE_CURSOR_START/END pair is not a fake
    // cursor at all: pi-tui's resolveFakeCursor() early-returns for lines
    // without FAKE_CURSOR_START, so the resolution pass leaves the line
    // byte-identical (independent of showHardwareCursor). The marker is
    // then consumed by extractCursor, which mirrors pi-tui's
    // extractCursorPosition(): the marker's column is reported as the
    // hardware cursor position and the marker bytes are stripped from the
    // painted line.
    const line = "ab" + CURSOR_MARKER + "cde";
    const hardwareHidden = renderFixedEditorCluster({
      width: 80,
      terminalRows: 40,
      editorLines: ["> " + line],
      showHardwareCursor: false,
    });
    const hardwareShown = renderFixedEditorCluster({
      width: 80,
      terminalRows: 40,
      editorLines: ["> " + line],
      showHardwareCursor: true,
    });
    // The showHardwareCursor drop path only fires for the FOCUSED fake
    // cursor (marker immediately followed by FAKE_CURSOR_START), so a bare
    // marker yields identical output either way.
    expect(hardwareShown.lines.join("\n")).toBe(
      hardwareHidden.lines.join("\n"),
    );
    const joined = hardwareHidden.lines.join("\n");
    expect(joined).not.toContain(CURSOR_MARKER);
    expect(joined).not.toContain("\x1b_pi:");
    expect(joined).not.toContain("\x1b[7m");
    expect(joined).toContain("> abcde");
    // Cursor at the marker's column: visibleWidth("> ab") = 4, first (only)
    // cluster line -> row 0.
    expect(hardwareHidden.cursor).toEqual({ row: 0, col: 4 });
    expect(hardwareShown.cursor).toEqual({ row: 0, col: 4 });
  });

  it("converts an unterminated FAKE_CURSOR_START to reverse video without inventing an ESC[27m", () => {
    // FAKE_CURSOR_START with no matching END on the line: the resolver is a
    // faithful line-by-line translator of the marker protocol, so START
    // maps to ESC[7m exactly as when paired — it does not invent an ESC[27m
    // reset the line never emitted. pi always closes the pair before the
    // newline (its renderFakeCursor wraps the cursor char in START+END), so
    // this pins malformed-input behavior, not the common path. pi-tui's
    // resolveFakeCursor() performs the same unconditional
    // START -> ESC[7m replacement, i.e. the cluster's behavior is parity,
    // not an invention.
    const line = "ab" + FAKE_CURSOR_START + "c";
    const { lines, cursor } = renderFixedEditorCluster({
      width: 80,
      terminalRows: 40,
      editorLines: ["> " + line],
      showHardwareCursor: false,
    });
    const joined = lines.join("\n");
    expect(joined).not.toContain(FAKE_CURSOR_START);
    expect(joined).not.toContain("\x1b_pi:");
    // START translated to reverse video on...
    expect(joined).toContain("> ab\x1b[7mc");
    // ...and no END means no reverse-video-off may appear.
    expect(joined).not.toContain("\x1b[27m");
    // No CURSOR_MARKER was present, so no cursor position is reported.
    expect(cursor).toBeNull();
  });

  it("drops an unterminated focused fake cursor when the hardware cursor is shown", () => {
    // CURSOR_MARKER immediately followed by FAKE_CURSOR_START but no
    // FAKE_CURSOR_END: with showHardwareCursor, FOCUSED_FAKE_CURSOR's
    // (?:ESC_pi:/fc BEL|$) alternative lets end-of-line act as the
    // terminator, so replace(..., "$1$2") drops the unterminated START
    // entirely — the line ends up as marker + plain text with NO reverse
    // video. Correct because: when the hardware cursor is drawn at the
    // marker position the fake cursor is redundant (pi-tui drops it
    // wholesale), and emitting an unclosed ESC[7m for a malformed marker
    // would leak reverse video into subsequent lines (SGR state persists
    // past line boundaries), unlike the well-formed pair case which always
    // closes its own reverse video.
    const line = "ab" + CURSOR_MARKER + FAKE_CURSOR_START + "c";
    const { lines, cursor } = renderFixedEditorCluster({
      width: 80,
      terminalRows: 40,
      editorLines: ["> " + line],
      showHardwareCursor: true,
    });
    const joined = lines.join("\n");
    expect(joined).not.toContain(FAKE_CURSOR_START);
    expect(joined).not.toContain(CURSOR_MARKER);
    expect(joined).not.toContain("\x1b[7m");
    expect(joined).not.toContain("\x1b_pi:");
    expect(joined).toContain("> abc");
    // The marker still reports the cursor position before being stripped.
    expect(cursor).toEqual({ row: 0, col: 4 });
  });
});
