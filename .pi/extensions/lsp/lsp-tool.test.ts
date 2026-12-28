import { describe, expect, it } from "vitest";
import type { DocumentSymbol } from "vscode-languageserver-protocol";
import {
  MAX_SYMBOL_LINES,
  compactSymbolDetails,
  formatSymbolLines,
} from "./lsp-tool.ts";

function symbol(name: string, children: DocumentSymbol[] = []): DocumentSymbol {
  const range = {
    start: { line: 0, character: 0 },
    end: { line: 0, character: name.length },
  };
  return { name, kind: 13, range, selectionRange: range, children };
}

describe("LSP symbols result bounds", () => {
  it("caps model-facing lines and reports how many were omitted", () => {
    const lines = Array.from(
      { length: MAX_SYMBOL_LINES + 25 },
      (_, i) => `symbol${i}`,
    );
    const text = formatSymbolLines(lines);

    expect(text.split("\n")).toHaveLength(MAX_SYMBOL_LINES + 1);
    expect(text).toContain("25 more symbols");
    expect(text).toContain("use query to narrow the result");
  });

  it("preserves the existing empty-result messages", () => {
    expect(formatSymbolLines([])).toBe("No symbols found.");
    expect(formatSymbolLines([], "needle")).toBe(
      'No symbols matching "needle".',
    );
  });

  it("strips nested children and bounds persisted symbol details", () => {
    const nested = symbol("nested");
    const symbols = Array.from({ length: MAX_SYMBOL_LINES + 1 }, (_, i) =>
      symbol(`symbol${i}`, i === 0 ? [nested] : []),
    );
    const details = compactSymbolDetails(symbols);

    expect(details).toHaveLength(MAX_SYMBOL_LINES);
    expect(details.every((entry) => entry.children?.length === 0)).toBe(true);
    expect(symbols[0].children).toEqual([nested]);
  });
});
