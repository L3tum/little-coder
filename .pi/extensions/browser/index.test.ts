// Tests for the browser extension's memory caps:
// (a) pushHistory keeps the session history at HISTORY_LIMIT (20) entries.
// (b) BrowserExtract truncates the stored page text at EXTRACT_CACHE_MAX
//     (256KB) at set time; the footer's total/has_more/past-end are derived
//     from the stored string, so a >256KB page walks to a consistent end.
// (c) isRestrictedLocalAddress (SSRF guard, Security M3): BrowserNavigate
//     must refuse local/private targets (loopback, link-local, RFC1918).
import { describe, expect, it, vi } from "vitest";

const BIG_TEXT = "x".repeat(300 * 1024); // > 256KB

vi.mock("playwright", () => {
  const fakePage = {
    setDefaultTimeout: vi.fn(),
    route: vi.fn(async () => {}),
    goto: vi.fn(async () => ({ status: () => 200 })),
    url: vi.fn(() => "https://example.com/page"),
    title: vi.fn(async () => "Example"),
    evaluate: vi.fn(async () => BIG_TEXT),
    waitForLoadState: vi.fn(async () => {}),
  };
  const fakeContext = {
    newPage: vi.fn(async () => fakePage),
    close: vi.fn(async () => {}),
  };
  const fakeBrowser = {
    newContext: vi.fn(async () => fakeContext),
    close: vi.fn(async () => {}),
  };
  const chromium = { launch: vi.fn(async () => fakeBrowser) };
  return { chromium, default: { chromium }, __fakePage: fakePage };
});

import browserExtension, {
  HISTORY_LIMIT,
  EXTRACT_CACHE_MAX,
  pushHistory,
  isRestrictedLocalAddress,
} from "./index.ts";
import { __fakePage } from "playwright";

const fakePage: any = __fakePage;

describe("pushHistory", () => {
  it("caps the array at HISTORY_LIMIT and keeps the most recent in order", () => {
    expect(HISTORY_LIMIT).toBe(20);
    const history: string[] = [];
    for (let i = 1; i <= 25; i++) {
      pushHistory(history, `https://example.com/p${i}`);
    }
    expect(history.length).toBe(20);
    expect(history[0]).toBe("https://example.com/p6");
    expect(history[19]).toBe("https://example.com/p25");
    // Stays in order and at the cap for further pushes.
    pushHistory(history, "https://example.com/p26");
    expect(history.length).toBe(20);
    expect(history[0]).toBe("https://example.com/p7");
    expect(history[19]).toBe("https://example.com/p26");
  });

  it("does not truncate below the limit", () => {
    const history: string[] = [];
    for (let i = 1; i <= 3; i++)
      pushHistory(history, `https://example.com/p${i}`);
    expect(history).toEqual([
      "https://example.com/p1",
      "https://example.com/p2",
      "https://example.com/p3",
    ]);
  });
});

function registerBrowserTools() {
  const tools = new Map<string, any>();
  const pi: any = {
    on: vi.fn(),
    registerTool: (t: any) => {
      tools.set(t.name, t);
    },
    registerCommand: vi.fn(),
    appendEntry: vi.fn(),
  };
  browserExtension(pi);
  return tools;
}

describe("BrowserExtract cache cap", () => {
  it("truncates a >256KB page at EXTRACT_CACHE_MAX and footers stay consistent", async () => {
    expect(EXTRACT_CACHE_MAX).toBe(256 * 1024);

    const tools = registerBrowserTools();
    expect(tools.has("enableBrowserTools")).toBe(true);
    await tools.get("enableBrowserTools").execute("t1", {});
    const extract = tools.get("BrowserExtract");
    expect(extract).toBeDefined();

    const nextRe = /next=(\d+|null)/;
    const totalRe = /total=(\d+)/;
    let cursor: string | null = "0";
    let last = "";
    let steps = 0;

    while (cursor !== null) {
      const res = await extract.execute("t1", { cursor });
      last = res.content[0].text;
      // The capped page must never report a past-end cursor while walking.
      expect(last).not.toContain("past end");
      expect(last).not.toContain("isError");
      const m = nextRe.exec(last);
      expect(m, `missing footer in: ${last.slice(-200)}`).not.toBeNull();
      cursor = m![1] === "null" ? null : m![1];
      steps++;
      // 262144 / 2048 = 128 chunks, exactly.
      expect(steps).toBeLessThanOrEqual(
        Math.ceil(EXTRACT_CACHE_MAX / 2048) + 1,
      );
    }

    expect(steps).toBe(EXTRACT_CACHE_MAX / 2048); // 128
    // Final footer reflects the capped stored length, not the original page.
    expect(last).toContain(`total=${EXTRACT_CACHE_MAX}`);
    expect(last).not.toContain(`total=${BIG_TEXT.length}`);
    expect(last).not.toContain("has_more=true");
    const totalMatch = totalRe.exec(last);
    expect(totalMatch![1]).toBe(String(EXTRACT_CACHE_MAX));
  });
});

describe("isRestrictedLocalAddress (SSRF guard)", () => {
  it("blocks loopback: 127.0.0.0/8, ::1, localhost, *.localhost", () => {
    expect(isRestrictedLocalAddress("127.0.0.1")).toBe(true);
    expect(isRestrictedLocalAddress("127.8.15.200")).toBe(true);
    expect(isRestrictedLocalAddress("::1")).toBe(true);
    expect(isRestrictedLocalAddress("localhost")).toBe(true);
    expect(isRestrictedLocalAddress("LOCALHOST")).toBe(true);
    expect(isRestrictedLocalAddress("api.localhost")).toBe(true);
  });

  it("blocks link-local: 169.254.0.0/16 and fe80::/16", () => {
    expect(isRestrictedLocalAddress("169.254.0.1")).toBe(true);
    expect(isRestrictedLocalAddress("169.254.169.254")).toBe(true);
    expect(isRestrictedLocalAddress("fe80::1")).toBe(true);
    expect(isRestrictedLocalAddress("fe80::abcd:ef01")).toBe(true);
  });

  it("blocks RFC1918: 10/8, 172.16/12, 192.168/16 (boundaries respected)", () => {
    expect(isRestrictedLocalAddress("10.0.0.1")).toBe(true);
    expect(isRestrictedLocalAddress("10.255.255.255")).toBe(true);
    expect(isRestrictedLocalAddress("172.16.0.1")).toBe(true);
    expect(isRestrictedLocalAddress("172.31.255.255")).toBe(true);
    expect(isRestrictedLocalAddress("192.168.0.1")).toBe(true);
    expect(isRestrictedLocalAddress("192.168.255.255")).toBe(true);
    // Adjacent public ranges must stay open.
    expect(isRestrictedLocalAddress("9.255.255.255")).toBe(false);
    expect(isRestrictedLocalAddress("11.0.0.1")).toBe(false);
    expect(isRestrictedLocalAddress("172.15.255.255")).toBe(false);
    expect(isRestrictedLocalAddress("172.32.0.1")).toBe(false);
    expect(isRestrictedLocalAddress("192.169.0.1")).toBe(false);
  });

  it("blocks IPv4-mapped IPv6 loopback (raw and URL-normalized forms)", () => {
    expect(isRestrictedLocalAddress("::ffff:127.0.0.1")).toBe(true);
    // `new URL` normalizes ::ffff:127.0.0.1 to hex: ::ffff:7f00:1
    expect(isRestrictedLocalAddress("::ffff:7f00:1")).toBe(true);
    // A mapped PUBLIC address stays open.
    expect(isRestrictedLocalAddress("::ffff:8.8.8.8")).toBe(false);
  });

  it("allows public addresses and hostnames", () => {
    expect(isRestrictedLocalAddress("8.8.8.8")).toBe(false);
    expect(isRestrictedLocalAddress("1.1.1.1")).toBe(false);
    expect(isRestrictedLocalAddress("203.0.113.7")).toBe(false);
    // 100.64.0.0/10 (CGNAT) is deliberately NOT on the blocklist.
    expect(isRestrictedLocalAddress("100.64.0.1")).toBe(false);
    expect(isRestrictedLocalAddress("100.127.255.255")).toBe(false);
    expect(isRestrictedLocalAddress("example.com")).toBe(false);
    expect(isRestrictedLocalAddress("github.com")).toBe(false);
    expect(isRestrictedLocalAddress("2001:4860:4860::8888")).toBe(false);
    expect(isRestrictedLocalAddress("2606:4700:4700::1111")).toBe(false);
  });

  it("BrowserNavigate rejects local URLs with a clear error before touching the page", async () => {
    const tools = registerBrowserTools();
    await tools.get("enableBrowserTools").execute("t1", {});
    const nav = tools.get("BrowserNavigate");
    for (const url of [
      "http://127.0.0.1:15151/",
      "http://localhost:15151/",
      "http://[::1]/",
      "http://169.254.169.254/latest/meta-data/",
      "http://10.0.0.5/",
      "http://172.16.1.1/",
      "http://192.168.1.1/",
    ]) {
      const res = await nav.execute("t1", { url });
      expect(res.isError, url).toBe(true);
      expect(res.content[0].text, url).toContain("blocked");
      // The mocked page's goto must never run for a blocked URL — a
      // successful goto would yield a [status=…] text result.
      expect(res.content[0].text, url).not.toContain("[status=");
    }
    // Public URLs pass the guard and reach the (mocked) page.
    const ok = await nav.execute("t1", { url: "https://example.com/" });
    expect(ok.isError).toBeUndefined();
    expect(ok.content[0].text).toContain("[status=200]");
  });

  it("installs a network-level guard that aborts restricted requests and passes public ones", async () => {
    const tools = registerBrowserTools();
    await tools.get("enableBrowserTools").execute("t1", {});
    // A public navigation triggers session creation and route installation.
    await tools
      .get("BrowserNavigate")
      .execute("t1", { url: "https://example.com/" });
    expect(fakePage.route).toHaveBeenCalledWith("**/*", expect.any(Function));
    const [, handler] = fakePage.route.mock.calls[0];
    const mkRoute = (url: string) => ({
      request: () => ({ url: () => url }),
      abort: vi.fn(async () => {}),
      continue: vi.fn(async () => {}),
    });
    const bad = mkRoute("http://127.0.0.1:15151/admin");
    await handler(bad);
    expect(bad.abort).toHaveBeenCalledWith("blockedbyclient");
    expect(bad.continue).not.toHaveBeenCalled();
    const good = mkRoute("https://example.com/img.png");
    await handler(good);
    expect(good.continue).toHaveBeenCalled();
    expect(good.abort).not.toHaveBeenCalled();
    // Non-http schemes pass through untouched (no URL-parse crash).
    const odd = mkRoute("about:blank");
    await handler(odd);
    expect(odd.continue).toHaveBeenCalled();
    expect(odd.abort).not.toHaveBeenCalled();
  });

  it("blocks navigation that redirects to a local address", async () => {
    const tools = registerBrowserTools();
    await tools.get("enableBrowserTools").execute("t1", {});
    const nav = tools.get("BrowserNavigate");
    // Simulate a public URL whose redirect lands on loopback.
    fakePage.url.mockReturnValue("http://127.0.0.1/");
    try {
      const res = await nav.execute("t1", {
        url: "https://example.com/redirect",
      });
      expect(res.isError).toBe(true);
      expect(res.content[0].text).toContain("blocked");
      expect(res.content[0].text).toContain("redirected");
      expect(res.content[0].text).not.toContain("[status=");
    } finally {
      fakePage.url.mockReturnValue("https://example.com/page");
    }
  });
});
