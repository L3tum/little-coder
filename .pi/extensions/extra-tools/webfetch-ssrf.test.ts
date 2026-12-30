// SSRF posture of the two outbound fetch tools (webfetch / websearch).
// Hermetic: every hop goes through a mocked global fetch or a mocked DNS
// resolver seam (plus one real 127.0.0.1 http.Server used ONLY to count
// that it receives zero requests). Nothing here touches the internet.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import extraTools, { FETCH_READ_CAP_BYTES } from "./index.ts";
import {
  MAX_REDIRECT_HOPS,
  __setDnsLookupForTests,
} from "../_shared/url-guard.ts";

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

/** Stub global fetch with a recorder; returns the array of requested hrefs. */
function mockFetch(
  handler: (u: URL, callIndex: number) => Response | Promise<Response>,
): string[] {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: unknown) => {
      const href =
        typeof input === "string" ? input : String((input as URL).href);
      const index = calls.length;
      calls.push(href);
      return handler(new URL(href), index);
    }),
  );
  return calls;
}

describe("webfetch SSRF guard", () => {
  beforeEach(() => {
    // Default resolver posture: every name resolves PUBLIC — tests that
    // need restricted answers or failures override per-test.
    __setDnsLookupForTests(async () => ["93.184.215.14"]);
  });
  afterEach(() => {
    __setDnsLookupForTests(null);
    vi.unstubAllGlobals();
  });

  const blocked = [
    "http://169.254.169.254/latest/meta-data/",
    "http://127.0.0.1:3000/events",
    "http://localhost:3000/events",
    "http://[::1]:3000/events",
    "http://10.1.2.3/admin",
    "http://192.168.0.1/",
    "http://172.16.5.4/",
    "http://100.64.0.1/", // CGNAT — fetch policy (see _shared/url-guard.ts)
    "http://[fe80::1]/",
    "http://[fc00::1]/",
    "http://[fdff:ffff::1]/",
    "http://[::ffff:127.0.0.1]/",
    "http://[::ffff:10.0.0.1]/",
    "http://0.0.0.0/",
  ];
  for (const url of blocked) {
    it(`blocks ${url} without issuing any request`, async () => {
      const calls = mockFetch(() => new Response("must never run"));
      const result = await registeredTool("webfetch").execute("id", { url });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toMatch(/blocked/i);
      expect(calls).toEqual([]);
    });
  }

  const bypasses = [
    "HTTP://127.0.0.1", // case-variant scheme
    "http://2130706433", // decimal IPv4
    "http://0x7f000001", // hex IPv4
    "http://127.1", // short-form IPv4
    "http://0177.0.0.1", // octal IPv4
    "http://[::1]", // bracketed IPv6 loopback
    "\thttp://127.0.0.1", // leading control char (parser strips it)
    "http://127.\t0.0.1", // embedded tab (parser strips it)
    "http://evil.com@127.0.0.1/", // userinfo trick — host really IS loopback
    "file:///etc/passwd",
    "gopher://127.0.0.1:11211/",
  ];
  for (const url of bypasses) {
    it(`rejects bypass attempt ${JSON.stringify(url)} without any request`, async () => {
      const calls = mockFetch(() => new Response("must never run"));
      const result = await registeredTool("webfetch").execute("id", { url });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toMatch(
        /blocked|not allowed|is not a valid URL/i,
      );
      expect(calls).toEqual([]);
    });
  }

  it("pins the parser as authority for the `evil.com#/@127.0.0.1` trick: the CHECKED host is evil.com, and an internal resolution is blocked", async () => {
    // WHATWG parses this host as evil.com (the fragment can never smuggle a
    // new authority); it is dangerous exactly when evil.com's zone points
    // internal — which the DNS layer then catches.
    __setDnsLookupForTests(async (h) =>
      h === "evil.com" ? ["127.0.0.1"] : ["93.184.215.14"],
    );
    const calls = mockFetch(() => new Response("must never run"));
    const result = await registeredTool("webfetch").execute("id", {
      url: "http://evil.com#/@127.0.0.1/",
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("evil.com");
    expect(result.content[0].text).toMatch(/resolves to a local/i);
    expect(calls).toEqual([]);
  });

  it("fetches the same trick as plain evil.com when the zone resolves public", async () => {
    const calls = mockFetch(() => new Response("public body"));
    const result = await registeredTool("webfetch").execute("id", {
      url: "http://evil.com#/@127.0.0.1/",
    });
    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toBe("public body");
    expect(new URL(calls[0]).hostname).toBe("evil.com");
  });

  it("blocks a hostname that RESOLVES to a restricted address (mocked resolver)", async () => {
    __setDnsLookupForTests(async (h) =>
      h === "goodguy.example" ? ["93.184.215.14", "127.0.0.1"] : ["8.8.8.8"],
    );
    const calls = mockFetch(() => new Response("must never run"));
    const result = await registeredTool("webfetch").execute("id", {
      url: "https://goodguy.example/data",
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/resolves to a local/i);
    expect(calls).toEqual([]);
  });

  it("fails closed when the resolver errors", async () => {
    __setDnsLookupForTests(async () => {
      throw new Error("resolver down");
    });
    const calls = mockFetch(() => new Response("must never run"));
    const result = await registeredTool("webfetch").execute("id", {
      url: "https://wellsaid.example/",
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/fails closed/i);
    expect(calls).toEqual([]);
  });

  // Contract pinned by this test: the guard refuses the FIRST hop
  // (127.0.0.1) before fetch() is ever called, so the redirect never gets a
  // chance to aim hop 1 at the metadata IP — server-side hit count stays
  // ZERO, i.e. not even the first request is issued. (The public-first-hop
  // variant that pins the per-hop re-check is the next test.)
  it("redirect-to-internal via a real local server: hop 0 is refused pre-flight; the server sees 0 requests", async () => {
    let hits = 0;
    const server = createServer((_req, res) => {
      hits++;
      res.writeHead(302, {
        location: "http://169.254.169.254/latest/meta-data/",
      });
      res.end();
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    try {
      const port = (server.address() as AddressInfo).port;
      const fetchSpy = vi.fn();
      vi.stubGlobal("fetch", fetchSpy); // must never be invoked at all
      const result = await registeredTool("webfetch").execute("id", {
        url: `http://127.0.0.1:${port}/redirect-to-metadata`,
      });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toMatch(/blocked/i);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(hits).toBe(0);
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((e) => (e ? reject(e) : resolve())),
      );
    }
  });

  it("stops a redirect at hop 1 when its hostname resolves to ULA", async () => {
    __setDnsLookupForTests(async (hostname) =>
      hostname === "pub.example.com" ? ["93.184.215.14"] : ["fc00::1"],
    );
    const calls = mockFetch((u) =>
      u.pathname === "/"
        ? new Response("", {
            status: 302,
            headers: { location: "https://ula.example/private" },
          })
        : new Response("must never be fetched"),
    );
    const result = await registeredTool("webfetch").execute("id", {
      url: "https://pub.example.com/",
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("fc00::1");
    expect(calls).toEqual(["https://pub.example.com/"]);
  });

  it("a public first hop that 302s to the metadata IP is stopped at hop 1 — the second request is NEVER issued", async () => {
    const calls = mockFetch((u) =>
      u.pathname === "/"
        ? new Response("", {
            status: 302,
            headers: { location: "http://169.254.169.254/latest/meta-data/" },
          })
        : new Response("must never be fetched"),
    );
    const result = await registeredTool("webfetch").execute("id", {
      url: "https://pub.example.com/",
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("169.254.169.254");
    expect(calls).toEqual(["https://pub.example.com/"]);
  });

  it("resolves a RELATIVE redirect Location against the current hop and re-checks it", async () => {
    const calls = mockFetch((u) =>
      u.pathname === "/"
        ? new Response("", {
            status: 302,
            // Legal relative hop that happens to MENTION 127.0.0.1 in the
            // path — the parsed host stays pub.example.com and must be
            // re-checked (and pass), proving Locations go through the full
            // checklist rather than a string scan.
            headers: { location: "/deep/127.0.0.1" },
          })
        : new Response("final body"),
    );
    const result = await registeredTool("webfetch").execute("id", {
      url: "https://pub.example.com/",
    });
    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toBe("final body");
    expect(calls).toEqual([
      "https://pub.example.com/",
      "https://pub.example.com/deep/127.0.0.1",
    ]);
  });

  it("exceeding the redirect hop limit is a clear error, not a silent truncation", async () => {
    const calls = mockFetch(
      (_u, i) =>
        new Response("", {
          status: 302,
          headers: { location: `/hop${i + 2}` },
        }),
    );
    const result = await registeredTool("webfetch").execute("id", {
      url: "https://pub.example.com/",
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(
      new RegExp(`redirect limit \\(${MAX_REDIRECT_HOPS} hops\\) exceeded`),
    );
    expect(calls.length).toBe(MAX_REDIRECT_HOPS + 1);
  });

  it("happy path still works for a public host", async () => {
    const calls = mockFetch(() => new Response("public body"));
    const result = await registeredTool("webfetch").execute("id", {
      url: "https://pub.example.com/doc",
    });
    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toBe("public body");
    expect(calls.length).toBe(1);
  });

  it("an oversized body STOPS ACCUMULATING at the byte cap and aborts the stream", async () => {
    let enqueuedBytes = 0;
    let cancelled = false;
    const stream = new ReadableStream({
      pull(controller) {
        const chunk = new Uint8Array(16 * 1024).fill(0x61);
        enqueuedBytes += chunk.byteLength;
        controller.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(stream)),
    );
    const result = await registeredTool("webfetch").execute("id", {
      url: "https://pub.example.com/gigabytes",
    });
    expect(result.isError).toBeUndefined();
    // The stream was CANCELLED (not drained) and the read stopped near the
    // cap — the gigabytes never became a JS string.
    expect(cancelled).toBe(true);
    expect(enqueuedBytes).toBeLessThanOrEqual(FETCH_READ_CAP_BYTES * 2);
    expect(result.content[0].text.length).toBeLessThanOrEqual(25_000);
  });
});

describe("websearch SSRF guard (same pipeline)", () => {
  beforeEach(() => {
    __setDnsLookupForTests(async () => ["93.184.215.14"]);
  });
  afterEach(() => {
    __setDnsLookupForTests(null);
    vi.unstubAllGlobals();
  });

  it("stops a redirect from the search host at an internal target", async () => {
    const calls = mockFetch(
      () =>
        new Response("", {
          status: 302,
          headers: { location: "http://169.254.169.254/latest/meta-data/" },
        }),
    );
    const result = await registeredTool("websearch").execute("id", {
      query: "whatever",
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("169.254.169.254");
    expect(calls.length).toBe(1); // second request never issued
  });

  it("happy path still renders DuckDuckGo results", async () => {
    const html =
      '<div class="result__title"><a href="https://one.example/">Result One</a></div>' +
      '<div class="result__snippet">First snippet</div>';
    mockFetch(
      () => new Response(html, { headers: { "Content-Type": "text/html" } }),
    );
    const result = await registeredTool("websearch").execute("id", {
      query: "one",
    });
    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toContain("Result One");
    expect(result.content[0].text).toContain("https://one.example/");
    expect(result.content[0].text).toContain("First snippet");
  });
});
