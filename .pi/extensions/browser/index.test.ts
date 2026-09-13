// Tests for the browser extension's memory caps:
// (a) pushHistory keeps the session history at HISTORY_LIMIT (20) entries.
// (b) BrowserExtract truncates the stored page text at EXTRACT_CACHE_MAX
//     (256KB) at set time; the footer's total/has_more/past-end are derived
//     from the stored string, so a >256KB page walks to a consistent end.
import { describe, expect, it, vi } from "vitest";

const BIG_TEXT = "x".repeat(300 * 1024); // > 256KB

vi.mock("playwright", () => {
  const fakePage = {
    setDefaultTimeout: vi.fn(),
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
  return { chromium, default: { chromium } };
});

import browserExtension, {
  HISTORY_LIMIT,
  EXTRACT_CACHE_MAX,
  pushHistory,
} from "./index.ts";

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
