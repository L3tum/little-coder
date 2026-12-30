import { afterEach, describe, expect, test } from "bun:test";
import { htmlToMarkdown, TurndownService } from "./html-to-markdown.ts";
import { urlToMarkdown } from "./url-to-markdown.ts";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("vendored htmlToMarkdown fallback", () => {
  test("converts common Markdown structures and preserves the compatibility export", () => {
    const html = "<h1>Hello</h1><p>World <strong>again</strong></p>";
    expect(htmlToMarkdown(html)).toBe("# Hello\n\nWorld **again**");
    expect(new TurndownService().turndown(html)).toBe("# Hello\n\nWorld **again**");

    expect(htmlToMarkdown("<ol start=\"3\"><li>Three</li><li>Four</li></ol>"))
      .toBe("3. Three\n4. Four");
    expect(htmlToMarkdown("<ul><li>One<ul><li>Sub</li></ul></li><li>Two</li></ul>"))
      .toBe("- One\n  - Sub\n- Two");
    expect(htmlToMarkdown("<ul><li><input type=\"checkbox\" checked> Done</li><li><input type=\"checkbox\"> Todo</li></ul>"))
      .toBe("- [x] Done\n- [ ] Todo");
  });

  test("handles full documents, entities, tables, and fenced code", () => {
    const document = "<!doctype html><html><head><title>metadata</title><style>hidden</style><script>also hidden</script></head><body><h2>Body</h2><p>A &amp; B <unknown>keep me</unknown></p><table><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr></table></body></html>";
    const markdown = htmlToMarkdown(document);
    expect(markdown).toContain("## Body");
    expect(markdown).toContain("A & B keep me");
    expect(markdown).toContain("| A | B |\n| --- | --- |\n| 1 | 2 |");
    expect(markdown).not.toContain("metadata");
    expect(markdown).not.toContain("hidden");

    expect(htmlToMarkdown("<pre><code class=\"language-ts\">const x = 1;\n```</code></pre>"))
      .toBe("````ts\nconst x = 1;\n```\n````");
    expect(htmlToMarkdown("<p>Use <code>a`b</code></p>")).toBe("Use ``a`b``");
  });

  test("always returns a string for empty, malformed, and unknown markup", () => {
    for (const input of ["", "plain *text*", "<p>unterminated", "<div><span>keep</span>"]) {
      const result = htmlToMarkdown(input);
      expect(typeof result).toBe("string");
      expect(() => result.trim()).not.toThrow();
    }
    expect(htmlToMarkdown("<p>unterminated")).toContain("unterminated");
    expect(htmlToMarkdown("<div><span>keep</span>")).toContain("keep");
  });

  test("bounds recursive conversion without losing the source", () => {
    const deep = `${"<div>".repeat(110)}keep${"</div>".repeat(110)}`;
    expect(htmlToMarkdown(deep)).toBe(deep);

    const oversized = `x`.repeat(10 * 1024 * 1024 + 1);
    expect(htmlToMarkdown(oversized)).toBe(oversized);
  });
});

describe("HTML conversion callers", () => {
  test("urlToMarkdown returns converted Markdown rather than undefined", async () => {
    globalThis.fetch = (async () =>
      new Response("<h1>Hello</h1><p>World</p>", {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      })) as typeof fetch;

    const result = await urlToMarkdown("http://127.0.0.1:65534/page", { useJina: false });
    expect(result.source).toBe("fetch+turndown");
    expect(result.markdown).toBe("# Hello\n\nWorld");
    expect(result.markdown.trim()).toBe("# Hello\n\nWorld");
  });
});
