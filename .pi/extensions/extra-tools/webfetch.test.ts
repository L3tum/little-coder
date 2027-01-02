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
    vi.useRealTimers();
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

  it("aborts the wait for DNS when the fetch timeout expires", async () => {
    vi.useFakeTimers();
    __setDnsLookupForTests(() => new Promise(() => {}));
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const tool = registeredTool("webfetch");
    let settled = false;
    const execution = tool
      .execute("id", { url: "https://slow-dns.example/" })
      .finally(() => {
        settled = true;
      });

    await vi.advanceTimersByTimeAsync(30_000);
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(true);
    const result = await execution;
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/abort/i);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("cancels a non-2xx response body before returning the HTTP error", async () => {
    let cancelled = false;
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("failure body"));
      },
      cancel() {
        cancelled = true;
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(stream, {
          status: 503,
          statusText: "Service Unavailable",
        }),
      ),
    );
    const result = await registeredTool("webfetch").execute("id", {
      url: "https://example.com/unavailable",
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("HTTP 503");
    expect(cancelled).toBe(true);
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
