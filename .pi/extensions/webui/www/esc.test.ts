// @vitest-environment jsdom
//
// Unit test for the dashboard's HTML/attribute escaping (www/esc.js).
//
// The attribute-breakout case is the security one: values flow into
// value="${esc(x)}" for allowed dirs, session paths, model ids, tool names
// and extension-UI options — a dir name containing `"` is legal on Linux.
// @ts-expect-error -- untyped JavaScript test fixture
import { esc } from "./esc.js";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { evaluateBrowserScript } from "./browser-script-harness.js";

const here = dirname(fileURLToPath(import.meta.url));
const ESC_SRC = readFileSync(join(here, "esc.js"), "utf8").replace(
  /^\s*export\s*\{\s*esc\s*\};?\s*$/m,
  "",
);

describe("esc (dashboard HTML escaping)", () => {
  it("escapes the text-context specials", () => {
    expect(esc(`<img src=x onerror=alert(1)> & "co"`)).toBe(
      "&lt;img src=x onerror=alert(1)&gt; &amp; &quot;co&quot;",
    );
  });

  it("is safe in attribute context (double-quote breakout)", () => {
    const dir = '/tmp/evil" onmouseover="alert(1)//';
    const attr = `value="${esc(dir)}"`;
    // The attribute must stay a single value="..." pair: no unescaped quote
    // anywhere (the text may mention onmouseover — inert without a quote).
    // Hardcoded — not derived from esc(), so the test cannot be circular.
    expect(attr).toBe(`value="/tmp/evil&quot; onmouseover=&quot;alert(1)//"`);
    // The attribute must stay a single value="..." pair: the ONLY
    // double-quotes in the result are the attribute's own delimiters
    // (the dir's quote came back as &quot;, inert without a quote).
    expect(attr.match(/"/g)).toHaveLength(2);
  });

  it("is safe in attribute context (single-quote breakout)", () => {
    expect(esc(`a' onfocus='alert(1)`)).toBe("a&#39; onfocus=&#39;alert(1)");
  });

  it("passes plain paths through unchanged", () => {
    expect(esc("/home/tom/workspace/little-coder")).toBe(
      "/home/tom/workspace/little-coder",
    );
  });

  it("coerces null/undefined/non-strings", () => {
    expect(esc(null)).toBe("");
    expect(esc(undefined)).toBe("");
    expect(esc(42)).toBe("42");
  });

  it("loads safely when no window global exists", () => {
    vi.stubGlobal("window", undefined);
    expect(globalThis.window).toBeUndefined();
    try {
      expect(() =>
        evaluateBrowserScript(ESC_SRC, join(here, "esc.js")),
      ).not.toThrow();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
