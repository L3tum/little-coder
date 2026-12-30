// Tests for the browser extension's memory caps:
// (a) pushHistory keeps the session history at HISTORY_LIMIT (20) entries.
// (b) BrowserExtract truncates the stored page text at EXTRACT_CACHE_MAX
//     (256KB) at set time; the footer's total/has_more/past-end are derived
//     from the stored string, so a >256KB page walks to a consistent end.
// (c) isRestrictedLocalAddress (SSRF guard, Security M3): BrowserNavigate
//     must refuse local/private targets (loopback, link-local, RFC1918, and
//     IPv6 ULA). CGNAT remains a deliberate browser allowance; route and CDP
// network guards apply the same policy to redirects and subresources.
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";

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
    close: vi.fn(async () => {}),
  };
  const fakeCdp = {
    on: vi.fn(),
    send: vi.fn(async () => {}),
    detach: vi.fn(async () => {}),
  };
  const fakeContext = {
    newPage: vi.fn(async () => fakePage),
    newCDPSession: vi.fn(async () => fakeCdp),
    close: vi.fn(async () => {}),
  };
  const fakeBrowser = {
    newContext: vi.fn(async () => fakeContext),
    close: vi.fn(async () => {}),
  };
  const chromium = { launch: vi.fn(async () => fakeBrowser) };
  return {
    chromium,
    default: { chromium },
    __fakePage: fakePage,
    __fakeBrowser: fakeBrowser,
    __fakeContext: fakeContext,
    __fakeCdp: fakeCdp,
  };
});

import browserExtension, {
  HISTORY_LIMIT,
  EXTRACT_CACHE_MAX,
  pushHistory,
  isRestrictedLocalAddress,
  browserIdleMinutes,
  ensureSession,
  resetBrowserSession,
  __getBrowserSessions,
  __setDnsLookupForTests,
} from "./index.ts";
import { chromium } from "playwright";
const { __fakePage, __fakeBrowser, __fakeContext, __fakeCdp } =
  (await import("playwright")) as any;

const fakePage: any = __fakePage;
const fakeCdp: any = __fakeCdp;

// Hermetic by default: every test in this file resolves hostnames through
// a fake (public) answer instead of the real OS resolver. Individual tests
// that exercise the DNS layer of the SSRF guard override the seam and the
// afterEach restores it.
beforeEach(() => {
  __setDnsLookupForTests(async () => ["93.184.215.14"]);
});
afterEach(() => {
  __setDnsLookupForTests(null);
});

// ---------------------------------------------------------------------------
// Idle release (LITTLE_CODER_BROWSER_IDLE_MINUTES): tool-completion
// re-arms a per-session .unref() timer (each handler's finally); when the
// timer fires, resetBrowserSession(key) tears down the (fake) browser and
// removes the session from the map.
// ---------------------------------------------------------------------------
describe("browser idle release (LITTLE_CODER_BROWSER_IDLE_MINUTES)", () => {
  let prevIdle: string | undefined;
  const MIN = 60 * 1000;

  beforeEach(async () => {
    vi.useFakeTimers();
    prevIdle = process.env.LITTLE_CODER_BROWSER_IDLE_MINUTES;
    delete process.env.LITTLE_CODER_BROWSER_IDLE_MINUTES;
    __fakeBrowser.close.mockReset();
    __fakeContext.close.mockReset();
    fakePage.close.mockReset();
    await resetBrowserSession();
    expect(__getBrowserSessions().size).toBe(0);
  });

  afterEach(async () => {
    await resetBrowserSession();
    vi.useRealTimers();
    if (prevIdle === undefined) {
      delete process.env.LITTLE_CODER_BROWSER_IDLE_MINUTES;
    } else {
      process.env.LITTLE_CODER_BROWSER_IDLE_MINUTES = prevIdle;
    }
  });

  it("tool use re-arms the timer; a fired timer resets the session and clears the map", async () => {
    process.env.LITTLE_CODER_BROWSER_IDLE_MINUTES = "5";
    const s1 = await ensureSession();
    expect(s1.page).toBe(fakePage);
    expect(__getBrowserSessions().size).toBe(1);

    const tools = registerBrowserTools();
    await tools.get("enableBrowserTools").execute("t1", {});

    // 4 minutes, then another tool use: the window restarts, so at 8
    // minutes since launch the session is still live.
    await vi.advanceTimersByTimeAsync(4 * MIN);
    await tools.get("BrowserHistory").execute("t1", {}); // tool use completes -> re-arm
    await vi.advanceTimersByTimeAsync(4 * MIN);
    expect(__fakeBrowser.close).not.toHaveBeenCalled();
    expect(__getBrowserSessions().size).toBe(1);

    // One more minute crosses the 5-minute idle window.
    await vi.advanceTimersByTimeAsync(1 * MIN);
    expect(__fakeBrowser.close).toHaveBeenCalledTimes(1);
    expect(__fakeContext.close).toHaveBeenCalledTimes(1);
    expect(fakePage.close).toHaveBeenCalledTimes(1);
    expect(__getBrowserSessions().size).toBe(0);
  });

  it("arms no timer at all when LITTLE_CODER_BROWSER_IDLE_MINUTES=0", async () => {
    process.env.LITTLE_CODER_BROWSER_IDLE_MINUTES = "0";
    const s1 = await ensureSession();
    expect(s1.page).toBe(fakePage);
    const tools = registerBrowserTools();
    await tools.get("enableBrowserTools").execute("t1", {});
    // A completion tries to re-arm but the window is disabled (0).
    await tools.get("BrowserHistory").execute("t1", {}); // tool use completes -> no arm
    await vi.advanceTimersByTimeAsync(60 * MIN); // 60 idle minutes
    expect(__fakeBrowser.close).not.toHaveBeenCalled();
    expect(__getBrowserSessions().size).toBe(1);
  });

  it("defaults to 5 minutes when the env var is unset", async () => {
    expect(browserIdleMinutes()).toBe(5);
    await ensureSession();
    const tools = registerBrowserTools();
    await tools.get("enableBrowserTools").execute("t1", {});
    await tools.get("BrowserHistory").execute("t1", {}); // tool use completes -> re-arm
    await vi.advanceTimersByTimeAsync(4 * MIN);
    expect(__fakeBrowser.close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1 * MIN);
    expect(__fakeBrowser.close).toHaveBeenCalledTimes(1);
    expect(__getBrowserSessions().size).toBe(0);
  });

  it("an in-flight operation outliving the window is never torn down mid-flight", async () => {
    process.env.LITTLE_CODER_BROWSER_IDLE_MINUTES = "1"; // 60000 ms window
    const tools = registerBrowserTools();
    await tools.get("enableBrowserTools").execute("t1", {});
    const nav = tools.get("BrowserNavigate");
    const key = process.env.LITTLE_CODER_SESSION_ID || "default";

    // Launch the session up front (same as the other idle tests) so the
    // tool call below takes the fast path and only has to await goto.
    await ensureSession();

    // Make the navigation PENDING: goto only resolves when we call
    // resolveGoto below, so the tool's operation spans whole idle windows.
    let resolveGoto: (v: { status: () => number }) => void = () => {};
    fakePage.goto.mockImplementation(
      () => new Promise((resolve) => (resolveGoto = resolve)),
    );
    fakePage.url.mockReturnValue("https://example.com/");
    fakePage.title.mockImplementation(async () => "t");
    const gotoCallsBefore = fakePage.goto.mock.calls.length;
    try {
      const pendingNav = nav.execute("t1", { url: "https://example.com/" });
      // Yield to a real macrotask (the fake clock's async tick) so the
      // handler's promise chain quiesces and it reaches the (pending) goto —
      // the operation is truly in flight before we advance the clock.
      await vi.advanceTimersByTimeAsync(0);
      expect(fakePage.goto.mock.calls.length).toBe(gotoCallsBefore + 1);

      // Two full idle windows pass while the operation is still pending —
      // pre-fix, the timer armed at ensureSession (operation START) would
      // have fired mid-operation and torn the page down.
      await vi.advanceTimersByTimeAsync(2 * 60 * 1000);
      expect(__getBrowserSessions().get(key)).toBeDefined();
      expect(fakePage.close).not.toHaveBeenCalled();

      // Complete the operation; the handler's finally re-arms the timer.
      resolveGoto({ status: () => 200 });
      const res = await pendingNav;
      expect(res.isError).toBeUndefined();
      expect(res.content[0].text).toContain("[status=200]");

      // After completion, the freshly armed 1-minute window does expire.
      await vi.advanceTimersByTimeAsync(61 * 1000);
      expect(__getBrowserSessions().get(key)).toBeUndefined();
      expect(fakePage.close).toHaveBeenCalledTimes(1);
    } finally {
      // Reset the fakes to their defaults (the describe's beforeEach only
      // resets the close mocks and the session map).
      fakePage.goto.mockImplementation(async () => ({ status: () => 200 }));
      fakePage.url.mockReturnValue("https://example.com/page");
      fakePage.title.mockImplementation(async () => "Example");
    }
  });

  it("a timer armed by a PRIOR completion can't tear down a later in-flight operation", async () => {
    process.env.LITTLE_CODER_BROWSER_IDLE_MINUTES = "1"; // 60000 ms window
    const tools = registerBrowserTools();
    await tools.get("enableBrowserTools").execute("t1", {});
    const nav = tools.get("BrowserNavigate");
    const key = process.env.LITTLE_CODER_SESSION_ID || "default";

    // Session live before any tool op (fast path for the ops below).
    await ensureSession();

    // Op 1 (short) completes: its finally arms the 1-minute idle timer.
    await tools.get("BrowserHistory").execute("t1", {});
    expect(__getBrowserSessions().get(key)).toBeDefined();

    // 50 s later, op 2 starts and stays PENDING across op 1's deadline.
    await vi.advanceTimersByTimeAsync(50 * 1000);
    let resolveGoto: (v: { status: () => number }) => void = () => {};
    fakePage.goto.mockImplementation(
      () => new Promise((resolve) => (resolveGoto = resolve)),
    );
    fakePage.url.mockReturnValue("https://example.com/");
    fakePage.title.mockImplementation(async () => "t");
    const gotoCallsBefore = fakePage.goto.mock.calls.length;
    try {
      const pendingNav = nav.execute("t1", { url: "https://example.com/" });
      // Yield to a real macrotask (the fake clock's async tick) so the
      // handler's promise chain quiesces and it reaches the (pending) goto —
      // the operation is truly in flight before we cross the deadline.
      await vi.advanceTimersByTimeAsync(0);
      expect(fakePage.goto.mock.calls.length).toBe(gotoCallsBefore + 1);

      // Cross op 1's armed deadline while op 2 is in flight. Pre-fix, the
      // timer armed at op 1's COMPLETION fired here and reset the session
      // — closing the page under the in-flight operation.
      await vi.advanceTimersByTimeAsync(11 * 1000);
      expect(__getBrowserSessions().get(key)).toBeDefined();
      expect(fakePage.close).not.toHaveBeenCalled();

      // Complete op 2: a fresh window is armed from THIS completion.
      resolveGoto({ status: () => 200 });
      const res = await pendingNav;
      expect(res.isError).toBeUndefined();
      expect(res.content[0].text).toContain("[status=200]");

      // And that fresh 1-minute window does expire once idle.
      await vi.advanceTimersByTimeAsync(61 * 1000);
      expect(__getBrowserSessions().get(key)).toBeUndefined();
      expect(fakePage.close).toHaveBeenCalledTimes(1);
    } finally {
      // Reset the fakes to their defaults (the describe's beforeEach only
      // resets the close mocks and the session map).
      fakePage.goto.mockImplementation(async () => ({ status: () => 200 }));
      fakePage.url.mockReturnValue("https://example.com/page");
      fakePage.title.mockImplementation(async () => "Example");
    }
  });

  it("completing the FIRST of two concurrent ops does not arm the idle timer (busy > 1)", async () => {
    process.env.LITTLE_CODER_BROWSER_IDLE_MINUTES = "1"; // 60000 ms window
    const tools = registerBrowserTools();
    await tools.get("enableBrowserTools").execute("t1", {});
    const nav = tools.get("BrowserNavigate");
    const key = process.env.LITTLE_CODER_SESSION_ID || "default";

    // Session live before any tool op (fast path for the ops below).
    await ensureSession();

    // Two concurrent navigations, each PENDING on its own goto (op A, op B):
    // every goto call defers to its own resolver so ops can complete
    // independently.
    const deferrals: Array<(v: { status: () => number }) => void> = [];
    fakePage.goto.mockImplementation(
      () => new Promise((resolve) => deferrals.push(resolve)),
    );
    fakePage.url.mockReturnValue("https://example.com/");
    fakePage.title.mockImplementation(async () => "t");
    try {
      const opA = nav.execute("t1", { url: "https://example.com/" });
      // Yield to a real macrotask (the fake clock's async tick) so op A's
      // promise chain quiesces and it reaches its (pending) goto.
      await vi.advanceTimersByTimeAsync(0);
      expect(deferrals).toHaveLength(1);
      const opB = nav.execute("t1", { url: "https://example.com/" });
      await vi.advanceTimersByTimeAsync(0); // same for op B
      expect(deferrals).toHaveLength(2);

      const sess = __getBrowserSessions().get(key);
      expect(sess).toBeDefined();
      expect(sess!.busy).toBe(2);

      // Op A completes while op B is still in flight: busy drops 2 -> 1, so
      // the idle window must NOT start counting yet (the core concurrency
      // invariant) — no timer is armed.
      deferrals[0]({ status: () => 200 });
      const resA = await opA;
      expect(resA.isError).toBeUndefined();
      expect(sess!.busy).toBe(1);
      expect(sess!.idleTimer).toBeNull();

      // Two full idle windows pass with op B still in flight: no reset.
      await vi.advanceTimersByTimeAsync(2 * 60 * 1000);
      expect(__getBrowserSessions().get(key)).toBe(sess);
      expect(fakePage.close).not.toHaveBeenCalled();

      // Op B completes: busy 1 -> 0 — NOW the window arms from THIS
      // completion, and that armed 1-minute window still expires.
      deferrals[1]({ status: () => 200 });
      const resB = await opB;
      expect(resB.isError).toBeUndefined();
      expect(sess!.busy).toBe(0);
      expect(sess!.idleTimer).not.toBeNull();
      await vi.advanceTimersByTimeAsync(61 * 1000);
      expect(__getBrowserSessions().get(key)).toBeUndefined();
      expect(fakePage.close).toHaveBeenCalledTimes(1);
    } finally {
      // Reset the fakes to their defaults (the describe's beforeEach only
      // resets the close mocks and the session map).
      fakePage.goto.mockImplementation(async () => ({ status: () => 200 }));
      fakePage.url.mockReturnValue("https://example.com/page");
      fakePage.title.mockImplementation(async () => "Example");
    }
  });

  it("a reset while an operation is in flight leaves no stale timer for the NEXT session", async () => {
    process.env.LITTLE_CODER_BROWSER_IDLE_MINUTES = "1"; // 60000 ms window
    const tools = registerBrowserTools();
    await tools.get("enableBrowserTools").execute("t1", {});
    const nav = tools.get("BrowserNavigate");
    const key = process.env.LITTLE_CODER_SESSION_ID || "default";

    const s1 = await ensureSession(); // session S1 live
    expect(s1.page).toBe(fakePage);

    // Op 1 goes in flight (pending goto) — then a reset (e.g.
    // session_shutdown) detaches S1 while the op is still running.
    let resolveGoto: (v: { status: () => number }) => void = () => {};
    fakePage.goto.mockImplementation(
      () => new Promise((resolve) => (resolveGoto = resolve)),
    );
    fakePage.url.mockReturnValue("https://example.com/");
    fakePage.title.mockImplementation(async () => "t");
    const gotoCallsBefore = fakePage.goto.mock.calls.length;
    try {
      const pendingNav = nav.execute("t1", { url: "https://example.com/" });
      // Yield to a real macrotask (the fake clock's async tick) so the
      // handler's promise chain quiesces and it reaches the (pending) goto.
      await vi.advanceTimersByTimeAsync(0);
      expect(fakePage.goto.mock.calls.length).toBe(gotoCallsBefore + 1);

      await resetBrowserSession();
      expect(__getBrowserSessions().size).toBe(0);
      expect(fakePage.close).toHaveBeenCalledTimes(1);
      // resetBrowserSession nulls the handles on the DETACHED object, so
      // op 1's late completion cannot re-arm an idle timer on it.
      expect(s1.page).toBeNull();

      // Op 1 completes against the detached session object: the page was
      // closed out from under it, so the op surfaces an error — it must not
      // hang or crash, and it must not re-arm the timer.
      resolveGoto({ status: () => 200 });
      const res = await pendingNav;
      expect(res.isError).toBe(true);

      // 5 s later a new tool op lazily relaunches: fresh session S2, whose
      // completion arms its OWN 1-minute window (deadline ~T=65 s).
      await vi.advanceTimersByTimeAsync(5 * 1000);
      const s2 = await ensureSession();
      expect(s2).not.toBe(s1);
      expect(s2.page).toBe(fakePage); // the fake reuses one page object
      await tools.get("BrowserHistory").execute("t1", {}); // completion -> arm S2's window

      // At T=62 s: pre-fix, op 1's finally had RE-ARMED a stale timer on
      // detached S1 (its page was never nulled), and it fired at T=60 s —
      // resetting S2 two seconds BEFORE S2's own window expired.
      await vi.advanceTimersByTimeAsync(57 * 1000);
      expect(__getBrowserSessions().get(key)).toBe(s2);
      expect(fakePage.close).toHaveBeenCalledTimes(1); // no second reset

      // S2's OWN window still expires 5 s later.
      await vi.advanceTimersByTimeAsync(5 * 1000 + 1);
      expect(__getBrowserSessions().get(key)).toBeUndefined();
      expect(fakePage.close).toHaveBeenCalledTimes(2);
    } finally {
      fakePage.goto.mockImplementation(async () => ({ status: () => 200 }));
      fakePage.url.mockReturnValue("https://example.com/page");
      fakePage.title.mockImplementation(async () => "Example");
    }
  });

  it("session_shutdown resets a live session and disarms the armed idle timer", async () => {
    process.env.LITTLE_CODER_BROWSER_IDLE_MINUTES = "5";
    const key = process.env.LITTLE_CODER_SESSION_ID || "default";
    const shutdownHandlers: Array<() => Promise<void>> = [];
    const tools = new Map<string, any>();
    const pi: any = {
      on: (event: string, handler: () => Promise<void>) => {
        if (event === "session_shutdown") shutdownHandlers.push(handler);
      },
      registerTool: (t: any) => {
        tools.set(t.name, t);
      },
      registerCommand: vi.fn(),
      appendEntry: vi.fn(),
    };
    browserExtension(pi);
    expect(shutdownHandlers).toHaveLength(1);

    await tools.get("enableBrowserTools").execute("t1", {});
    await tools.get("BrowserHistory").execute("t1", {}); // completion -> arms the 5-min timer
    expect(__getBrowserSessions().size).toBe(1);
    const s = __getBrowserSessions().get(key);
    expect(s!.idleTimer).not.toBeNull();

    // The extension must wire session_shutdown to resetBrowserSession:
    // close the handles, clear the map…
    await shutdownHandlers[0]();
    expect(__getBrowserSessions().size).toBe(0);
    expect(fakePage.close).toHaveBeenCalledTimes(1);
    expect(__fakeContext.close).toHaveBeenCalledTimes(1);
    expect(__fakeBrowser.close).toHaveBeenCalledTimes(1);
    // …and disarm the armed timer with it.
    expect(s!.idleTimer).toBeNull();
    await vi.advanceTimersByTimeAsync(6 * 60 * 1000);
    expect(fakePage.close).toHaveBeenCalledTimes(1); // no late reset
  });

  it("clamps windows beyond setTimeout's 2^31-1 ms max down to that bound", async () => {
    // 2^20 minutes (~2 years) exceeds setTimeout's 2^31-1 ms delay clamp
    // (~24.8 days); the armed timer must fire at the clamp, not earlier.
    process.env.LITTLE_CODER_BROWSER_IDLE_MINUTES = String(2 ** 20);
    const s1 = await ensureSession();
    expect(s1.page).toBe(fakePage);
    const tools = registerBrowserTools();
    await tools.get("enableBrowserTools").execute("t1", {});
    await tools.get("BrowserHistory").execute("t1", {}); // completion -> re-arm

    // 24 hours pass: nowhere near the clamped window.
    await vi.advanceTimersByTimeAsync(24 * 60 * MIN);
    expect(__fakeBrowser.close).not.toHaveBeenCalled();

    // Advance to exactly 2^31-1 ms since the (re)arm: fires at the clamp.
    await vi.advanceTimersByTimeAsync(2 ** 31 - 1 - 24 * 60 * MIN);
    expect(__fakeBrowser.close).toHaveBeenCalledTimes(1);
    expect(__getBrowserSessions().size).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Concurrent-launch race (Performance P-4): two ensureSession() calls in the
// same turn must share ONE in-flight launch (sess.launching) instead of each
// launching a chromium and leaking the loser's browser instance.
// ---------------------------------------------------------------------------
describe("ensureSession concurrent launch (Performance P-4)", () => {
  beforeEach(async () => {
    await resetBrowserSession();
    expect(__getBrowserSessions().size).toBe(0);
  });

  it("concurrent ensureSession() calls share a single launch (no duplicate chromium)", async () => {
    const before = ((chromium.launch as any).mock as any).calls.length;
    const [a, b] = await Promise.all([ensureSession(), ensureSession()]);
    // Exactly ONE chromium launch for both concurrent callers.
    expect(chromium.launch).toHaveBeenCalledTimes(before + 1);
    expect(a).toBe(b);
    expect(a.page).toBeTruthy();
    expect(a.page).toBe(fakePage);
    const key = process.env.LITTLE_CODER_SESSION_ID || "default";
    expect(__getBrowserSessions().size).toBe(1);
    expect(__getBrowserSessions().get(key)).toBe(a);
  });

  it("sequential ensureSession() calls launch once (regression)", async () => {
    const before = ((chromium.launch as any).mock as any).calls.length;
    const a = await ensureSession();
    expect(chromium.launch).toHaveBeenCalledTimes(before + 1);
    const mid = ((chromium.launch as any).mock as any).calls.length;
    const b = await ensureSession();
    // Second call takes the fast path: no further launch.
    expect(chromium.launch).toHaveBeenCalledTimes(mid);
    expect(b).toBe(a);
    expect(b.page).toBe(fakePage);
  });

  it("reset during an in-flight launch closes what the launch produces (no leaked chromium)", async () => {
    const launchBefore = ((chromium.launch as any).mock as any).calls.length;
    const browserCloseBefore = __fakeBrowser.close.mock.calls.length;
    const contextCloseBefore = __fakeContext.close.mock.calls.length;
    const pageCloseBefore = fakePage.close.mock.calls.length;
    // Hold the launch open: chromium.launch stays pending until released.
    let releaseLaunch: (b: unknown) => void = () => {};
    ((chromium.launch as any).mockImplementationOnce as any)(
      () => new Promise((resolve) => (releaseLaunch = resolve)),
    );
    try {
      const pending = ensureSession();
      // Wait until the launch is truly in flight (the extension's dynamic
      // import of the mocked playwright needs more than a few microtasks).
      await vi.waitFor(
        () =>
          expect(((chromium.launch as any).mock as any).calls.length).toBe(
            launchBefore + 1,
          ),
        { timeout: 2_000 },
      );

      // Reset while in flight: the map entry is gone; the handles are
      // still null, so the reset closes nothing yet.
      await resetBrowserSession();
      expect(__getBrowserSessions().size).toBe(0);

      // Let the launch finish against the (now detached) session object.
      releaseLaunch(__fakeBrowser);
      await pending;

      // ensureSession's launching .finally must have closed what the
      // launch produced instead of leaking the chromium process.
      expect(__fakeBrowser.close).toHaveBeenCalledTimes(browserCloseBefore + 1);
      expect(__fakeContext.close).toHaveBeenCalledTimes(contextCloseBefore + 1);
      expect(fakePage.close).toHaveBeenCalledTimes(pageCloseBefore + 1);
      expect(__getBrowserSessions().size).toBe(0);
    } finally {
      // Never leak the held-open once-implementation into later tests.
      releaseLaunch(__fakeBrowser);
      ((chromium.launch as any).mockImplementation as any)(
        async () => __fakeBrowser,
      );
    }
  });
});

describe("browserIdleMinutes (integer-only parse)", () => {
  let prevIdle: string | undefined;

  beforeEach(() => {
    prevIdle = process.env.LITTLE_CODER_BROWSER_IDLE_MINUTES;
  });

  afterEach(() => {
    if (prevIdle === undefined) {
      delete process.env.LITTLE_CODER_BROWSER_IDLE_MINUTES;
    } else {
      process.env.LITTLE_CODER_BROWSER_IDLE_MINUTES = prevIdle;
    }
  });

  it.each([
    ["abc", 5], // invalid
    ["-1", 5], // negative
    ["0.5", 5], // fractional (now invalid)
    ["0", 0], // disabled
    ["1", 1],
    ["5", 5],
    ["", 5],
  ])("env %j -> %d minutes", (raw, expected) => {
    process.env.LITTLE_CODER_BROWSER_IDLE_MINUTES = raw;
    expect(browserIdleMinutes()).toBe(expected);
  });

  it("env var unset -> 5 minutes (default)", () => {
    delete process.env.LITTLE_CODER_BROWSER_IDLE_MINUTES;
    expect(browserIdleMinutes()).toBe(5);
  });
});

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
  it("blocks loopback: 127.0.0.0/8, ::1, ::, localhost, *.localhost", () => {
    expect(isRestrictedLocalAddress("127.0.0.1")).toBe(true);
    expect(isRestrictedLocalAddress("127.8.15.200")).toBe(true);
    expect(isRestrictedLocalAddress("::1")).toBe(true);
    expect(isRestrictedLocalAddress("::")).toBe(true); // unspecified — "this host"
    expect(isRestrictedLocalAddress("localhost")).toBe(true);
    expect(isRestrictedLocalAddress("LOCALHOST")).toBe(true);
    expect(isRestrictedLocalAddress("api.localhost")).toBe(true);
  });

  it("blocks the deprecated IPv4-compatible ::/96 form (::7f00:1, ::127.0.0.1)", () => {
    expect(isRestrictedLocalAddress("::7f00:1")).toBe(true);
    expect(isRestrictedLocalAddress("::127.0.0.1")).toBe(true);
    expect(isRestrictedLocalAddress("::10.0.0.5")).toBe(true); // 10.0.0.0/8
    // A public-embedded form stays open.
    expect(isRestrictedLocalAddress("::8.8.8.8")).toBe(false);
    expect(isRestrictedLocalAddress("::203:9:1")).toBe(false);
  });

  it('blocks 0.0.0.0/8 ("this host" — the browser could steer/bind local services)', () => {
    expect(isRestrictedLocalAddress("0.0.0.0")).toBe(true);
    expect(isRestrictedLocalAddress("0.1.2.3")).toBe(true);
    expect(isRestrictedLocalAddress("0.255.255.255")).toBe(true);
    // IPv4-mapped form is checked too (recursion into the IPv4 octets).
    expect(isRestrictedLocalAddress("::ffff:0.0.0.1")).toBe(true);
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

  it("blocks IPv6 ULA fc00::/7 while preserving the CGNAT allowance", () => {
    expect(isRestrictedLocalAddress("fc00::1")).toBe(true);
    expect(isRestrictedLocalAddress("fd00::1")).toBe(true);
    expect(isRestrictedLocalAddress("fdff:ffff::1")).toBe(true);
    expect(isRestrictedLocalAddress("fbff:ffff::1")).toBe(false);
    expect(isRestrictedLocalAddress("fe00::1")).toBe(false);
    // CGNAT remains deliberately allowed by the browser policy.
    expect(isRestrictedLocalAddress("100.64.0.1")).toBe(false);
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
      "http://[::]/",
      "http://0.0.0.0:15151/",
      "http://169.254.169.254/latest/meta-data/",
      "http://10.0.0.5/",
      "http://172.16.1.1/",
      "http://192.168.1.1/",
      "http://[fc00::1]/",
      "http://[fdff:ffff::1]/",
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

  it("blocks hostnames that RESOLVE to local addresses (DNS layer of the SSRF guard)", async () => {
    const tools = registerBrowserTools();
    await tools.get("enableBrowserTools").execute("t1", {});
    const nav = tools.get("BrowserNavigate");
    // Pure literal checks never reach the resolver — the seam must not be
    // consulted for them (regression guard against over-resolution).
    const calls: string[] = [];
    __setDnsLookupForTests(async (h) => {
      calls.push(h);
      return ["127.0.0.1"];
    });
    const literal = await nav.execute("t1", { url: "http://127.0.0.1/" });
    expect(literal.isError).toBe(true);
    expect(calls).toEqual([]); // rejected before any DNS work
    // A name resolving to loopback is blocked, with the resolved IP named.
    const res1 = await nav.execute("t1", {
      url: "http://127.0.0.1.nip.io:5462/",
    });
    expect(res1.isError).toBe(true);
    expect(res1.content[0].text).toContain("127.0.0.1");
    // A mixed answer set (public + loopback) is blocked too.
    __setDnsLookupForTests(async () => ["8.8.8.8", "127.0.0.1"]);
    const res2 = await nav.execute("t1", { url: "http://example.com/" });
    expect(res2.isError).toBe(true);
    expect(res2.content[0].text).toContain("127.0.0.1");
    // A resolver failure fails CLOSED — an unresolvable name is blocked,
    // not let through to Chromium's own resolution.
    __setDnsLookupForTests(async () => {
      throw new Error("getaddrinfo EAI_AGAIN");
    });
    const res3 = await nav.execute("t1", { url: "http://example.com/" });
    expect(res3.isError).toBe(true);
    expect(res3.content[0].text).toContain("could not be resolved");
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
    // Parser normalization must not turn a malformed HTTP URL into a bypass.
    const malformed = mkRoute("\thttp://[");
    await handler(malformed);
    expect(malformed.abort).toHaveBeenCalledWith("blockedbyclient");
    expect(malformed.continue).not.toHaveBeenCalled();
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

describe("browser network guard DNS validation", () => {
  function mkRoute(url: string) {
    return {
      request: () => ({ url: () => url }),
      abort: vi.fn(async () => {}),
      continue: vi.fn(async () => {}),
    };
  }

  async function setupNetworkGuard() {
    await resetBrowserSession();
    fakePage.route.mockClear();
    fakePage.goto.mockReset();
    fakePage.goto.mockImplementation(async () => ({ status: () => 200 }));
    fakePage.url.mockReturnValue("https://example.com/page");
    fakePage.title.mockReset();
    fakePage.title.mockImplementation(async () => "Example");

    const tools = registerBrowserTools();
    await tools.get("enableBrowserTools").execute("t1", {});
    const nav = tools.get("BrowserNavigate");
    const initial = await nav.execute("t1", { url: "https://example.com/" });
    expect(initial.isError).toBeUndefined();
    expect(fakePage.route).toHaveBeenCalledTimes(1);
    return { handler: fakePage.route.mock.calls[0][1], nav };
  }

  afterEach(async () => {
    await resetBrowserSession();
    fakePage.goto.mockReset();
    fakePage.goto.mockImplementation(async () => ({ status: () => 200 }));
    fakePage.url.mockReturnValue("https://example.com/page");
    fakePage.title.mockReset();
    fakePage.title.mockImplementation(async () => "Example");
  });

  it("resolves redirect and subresource hostnames and blocks restricted DNS answers", async () => {
    const { handler } = await setupNetworkGuard();
    const resolved: string[] = [];
    __setDnsLookupForTests(async (hostname) => {
      resolved.push(hostname);
      if (hostname === "redirect.example") {
        return ["2001:4860:4860::8888", "fc00::1"];
      }
      if (hostname === "assets.example") return ["::ffff:127.0.0.1"];
      return ["93.184.215.14"];
    });

    // A redirect is a fresh request and must not rely on the original URL's
    // literal-only classification.
    const redirect = mkRoute("https://redirect.example/next");
    await handler(redirect);
    expect(redirect.abort).toHaveBeenCalledWith("blockedbyclient");
    expect(redirect.continue).not.toHaveBeenCalled();

    // Subresources use the same DNS seam; mapped IPv4 answers are checked too.
    const subresource = mkRoute("https://assets.example/app.js");
    await handler(subresource);
    expect(subresource.abort).toHaveBeenCalledWith("blockedbyclient");
    expect(subresource.continue).not.toHaveBeenCalled();

    const publicRoute = mkRoute("https://public.example/img.png");
    await handler(publicRoute);
    expect(publicRoute.continue).toHaveBeenCalled();
    expect(publicRoute.abort).not.toHaveBeenCalled();
    expect(resolved).toEqual([
      "redirect.example",
      "assets.example",
      "public.example",
    ]);
  });

  it("aborts a request when its DNS resolver fails, without continuing it", async () => {
    const { handler } = await setupNetworkGuard();
    __setDnsLookupForTests(async () => {
      throw new Error("DNS unavailable");
    });
    const route = mkRoute("https://public.example/subresource.js");
    await handler(route);
    expect(route.abort).toHaveBeenCalledWith("blockedbyclient");
    expect(route.continue).not.toHaveBeenCalled();
  });

  it("continues normal public navigation and does not re-resolve public IP literals", async () => {
    const { handler } = await setupNetworkGuard();
    const resolved: string[] = [];
    __setDnsLookupForTests(async (hostname) => {
      resolved.push(hostname);
      return ["93.184.215.14"];
    });
    const publicRoute = mkRoute("https://public.example/img.png");
    await handler(publicRoute);
    expect(publicRoute.continue).toHaveBeenCalled();

    const literal = mkRoute("https://[2001:4860:4860::8888]/img.png");
    await handler(literal);
    expect(literal.continue).toHaveBeenCalled();
    expect(literal.abort).not.toHaveBeenCalled();
    expect(resolved).toEqual(["public.example"]);
  });

  it("rechecks a redirected final hostname through the DNS seam", async () => {
    const { nav } = await setupNetworkGuard();
    fakePage.url.mockReturnValue("https://final.example/");
    __setDnsLookupForTests(async (hostname) =>
      hostname === "example.com" ? ["93.184.215.14"] : ["fd00::1"],
    );
    const result = await nav.execute("t1", {
      url: "https://example.com/redirect",
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("redirected");
    expect(result.content[0].text).toContain("fd00::1");
  });

  it("preserves public IPv6 navigation and the browser CGNAT allowance", async () => {
    const { handler, nav } = await setupNetworkGuard();
    const publicIpv6 = "https://[2001:4860:4860::8888]/";
    fakePage.url.mockReturnValue(publicIpv6);
    __setDnsLookupForTests(async () => {
      throw new Error("literals must not need DNS");
    });
    const navigation = await nav.execute("t1", { url: publicIpv6 });
    expect(navigation.isError).toBeUndefined();

    const cgnatLiteral = mkRoute("http://100.64.0.1/admin");
    await handler(cgnatLiteral);
    expect(cgnatLiteral.continue).toHaveBeenCalled();

    __setDnsLookupForTests(async (hostname) =>
      hostname === "cgnat.example" ? ["100.64.0.1"] : ["93.184.215.14"],
    );
    const cgnatName = mkRoute("https://cgnat.example/admin");
    await handler(cgnatName);
    expect(cgnatName.continue).toHaveBeenCalled();
    expect(cgnatName.abort).not.toHaveBeenCalled();
  });

  it("guards every Chromium Fetch redirect hop with DNS and fail-closed errors", async () => {
    await setupNetworkGuard();
    const registration = fakeCdp.on.mock.calls.find(
      ([event]: any[]) => event === "Fetch.requestPaused",
    );
    expect(registration).toBeDefined();
    const onPaused = registration![1] as (event: any) => void;
    fakeCdp.send.mockClear();

    __setDnsLookupForTests(async (hostname) => {
      if (hostname === "redirect.example") return ["fc00::1"];
      if (hostname === "broken.example") throw new Error("DNS down");
      return ["93.184.215.14"];
    });

    // Unlike page.route, Chromium's Fetch domain sees the redirect target.
    onPaused({
      requestId: "redirect-hop",
      request: { url: "https://redirect.example/next" },
    });
    await vi.waitFor(() =>
      expect(fakeCdp.send).toHaveBeenCalledWith("Fetch.failRequest", {
        requestId: "redirect-hop",
        errorReason: "BlockedByClient",
      }),
    );
    expect(fakeCdp.send).not.toHaveBeenCalledWith("Fetch.continueRequest", {
      requestId: "redirect-hop",
    });

    onPaused({
      requestId: "public-hop",
      request: { url: "https://public.example/img.png" },
    });
    await vi.waitFor(() =>
      expect(fakeCdp.send).toHaveBeenCalledWith("Fetch.continueRequest", {
        requestId: "public-hop",
      }),
    );

    onPaused({
      requestId: "broken-hop",
      request: { url: "https://broken.example/app.js" },
    });
    await vi.waitFor(() =>
      expect(fakeCdp.send).toHaveBeenCalledWith("Fetch.failRequest", {
        requestId: "broken-hop",
        errorReason: "BlockedByClient",
      }),
    );
  });
});
