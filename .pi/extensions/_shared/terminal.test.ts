/**
 * Unit tests for stripAnsi: CSI, OSC, control-byte stripping, and plain
 * text pass-through.
 */
import { describe, expect, it } from "vitest";
import { stripAnsi } from "./terminal.js";

describe("stripAnsi", () => {
  it("strips CSI sequences (SGR colors, cursor moves)", () => {
    expect(stripAnsi("\x1b[31mred\x1b[0m")).toBe("red");
    expect(stripAnsi("\x1b[1;32m\x1b[40mbold green on black\x1b[0m")).toBe(
      "bold green on black",
    );
    expect(stripAnsi("\x1b[2J\x1b[Hclear")).toBe("clear");
  });

  it("strips OSC sequences (title set via ST and BEL)", () => {
    // OSC with BEL terminator.
    expect(stripAnsi("\x1b]0;title\x07body")).toBe("body");
    // OSC with ST (ESC \\) terminator.
    expect(stripAnsi("\x1b]0;title\x1b\\body")).toBe("body");
  });

  it("strips stray control bytes", () => {
    // NUL, BS, VT, FF, ESC (standalone), DEL.
    expect(stripAnsi("a\u0000b\u0008c\u000bd\u000ce\u001bf\u007fg")).toBe(
      "abcdefg",
    );
  });

  it("leaves plain text unchanged", () => {
    const s = "hello world — no escapes here (100%)";
    expect(stripAnsi(s)).toBe(s);
  });

  it("handles empty string and mixed content", () => {
    expect(stripAnsi("")).toBe("");
    expect(stripAnsi("a\x1b[1mb\x1b[0mc")).toBe("abc");
  });
});
