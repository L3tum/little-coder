import { describe, expect, it } from "vitest";
import { rowText, sanitizeRender } from "./workflow-editor-render.js";
import type { Row } from "./workflow-editor-rows.js";

describe("workflow-editor-render: sanitizeRender (Security-M1)", () => {
  it("strips C0 control chars", () => {
    expect(sanitizeRender("a\u0001b")).toBe("ab");
    expect(sanitizeRender("\u007f")).toBe("");
  });

  it("strips C1 control chars", () => {
    expect(sanitizeRender("a\u0080b")).toBe("ab");
    expect(sanitizeRender("x\u009fy")).toBe("xy");
  });

  it("strips an ANSI CSI sequence as a whole", () => {
    expect(sanitizeRender("\x1b[31mred\x1b[0m")).toBe("red");
  });

  it("strips an OSC sequence as a whole", () => {
    expect(sanitizeRender("\x1b]0;title\x07x")).toBe("x");
  });

  it("keepNewline=false strips \\n", () => {
    expect(sanitizeRender("a\nb")).toBe("ab");
  });

  it("keepNewline=true preserves \\t and \\n while still stripping other C0/C1", () => {
    expect(sanitizeRender("a\tb\nc\u0001d\u0080e", true)).toBe("a\tb\ncde");
  });
});

describe("workflow-editor-render: rowText", () => {
  it("returns '' for a row without display()", () => {
    const row: Row = { id: "x", kind: "hint", label: "l", focusable: false };
    expect(rowText(row)).toBe("");
  });
});
