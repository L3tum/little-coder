import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import extraTools from "./index.ts";
import { __setDnsLookupForTests } from "../_shared/url-guard.ts";

function registeredTool(name: string): any {
  const tools = new Map<string, any>();
  const pi: any = {
    getAllTools: () => [],
    registerCommand: () => {},
    registerTool: (tool: any) => tools.set(tool.name, tool),
  };
  extraTools(pi);
  return tools.get(name);
}

describe("webfetch tool", () => {
  beforeEach(() => {
    // Hermetic: the SSRF guard resolves domain hosts before connecting —
    // pin the resolver seam to a public address so these tests never touch
    // the real DNS.
    __setDnsLookupForTests(async () => ["93.184.215.14"]);
  });
  afterEach(() => {
    __setDnsLookupForTests(null);
    vi.unstubAllGlobals();
  });

  it("truncates large bodies to 25K chars without an error result", async () => {
    const tool = registeredTool("webfetch");
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response("a".repeat(100_000))),
    );
    const result = await tool.execute("id", {
      url: "https://example.com/large",
    });
    expect(result.isError).toBeUndefined();
    const text = result.content[0].text;
    expect(text.length).toBeLessThanOrEqual(25_000);
  });

  it("returns small plain-text bodies verbatim without truncation", async () => {
    const tool = registeredTool("webfetch");
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response("hello web")),
    );
    const result = await tool.execute("id", { url: "https://example.com" });
    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toBe("hello web");
  });

  it("strips HTML tags from html content-type responses", async () => {
    const tool = registeredTool("webfetch");
    const html =
      "<html><head><style>body { color: red; }</style></head>" +
      "<body><script>var x = 1;</script><h1>Title</h1><p>Some text</p></body></html>";
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(html, {
          headers: { "Content-Type": "text/html; charset=utf-8" },
        }),
      ),
    );
    const result = await tool.execute("id", {
      url: "https://example.com/page",
    });
    expect(result.isError).toBeUndefined();
    const text = result.content[0].text;
    expect(text).toBe("Title Some text");
    expect(text).not.toContain("<");
  });

  it("returns an error result when fetch rejects", async () => {
    const tool = registeredTool("webfetch");
    vi.stubGlobal(
      "fetch",
      vi.fn().mockRejectedValue(new Error("network down")),
    );
    const result = await tool.execute("id", { url: "https://example.com" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("network down");
  });
});
