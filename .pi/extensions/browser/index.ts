import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "@sinclair/typebox";

// Port of local/tools/browser.py. Playwright-powered Browser* tools with
// per-session lazy Page launch, chunked Readability extract, history stack,
// graceful degradation when Playwright isn't installed.
//
// To enable: `npm install playwright && npx playwright install chromium`.
// Without those the tools register but return a clear error.

const CHUNK_SIZE = 2048;

// BrowserHistory displays only the last HISTORY_LIMIT urls, so the session's
// history array is capped at that same window (one shared constant so cap and
// display can't drift).
export const HISTORY_LIMIT = 20;

// Cap on the readable page text kept in extractCache per session: the stored
// string is truncated at set time, and the extract footer's total/has_more/
// past-end are all derived from the stored string, so they stay consistent.
export const EXTRACT_CACHE_MAX = 256 * 1024;

/** Push a url onto a session history, keeping only the last HISTORY_LIMIT. */
export function pushHistory(history: string[], url: string): void {
  history.push(url);
  if (history.length > HISTORY_LIMIT) {
    history.splice(0, history.length - HISTORY_LIMIT);
  }
}

/**
 * SSRF guard (Security M3): true when `host` is a local/private address the
 * agent browser must never be pointed at — loopback (127.0.0.0/8, ::1,
 * `localhost` and `*.localhost`), link-local (169.254.0.0/16, fe80::/16), or
 * RFC1918 (10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16), including
 * IPv4-mapped IPv6 forms (`::ffff:127.0.0.1`). Called with
 * `new URL(url).hostname` from the BrowserNavigate path.
 *
 * A prompt-injected model must not be able to steer the browser at the
 * password-less loopback dashboard (or any other local service).
 *
 * NOTE: hostname → IP resolution is deliberately NOT checked — that would
 * require DNS, and public hostnames that resolve to local addresses (e.g.
 * `127.0.0.1.nip.io`) are out of scope for this guard.
 */
export function isRestrictedLocalAddress(host: string): boolean {
  const h = (host ?? "")
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, ""); // URL.hostname keeps IPv6 literals bracketed
  if (!h) return false;

  // Loopback hostnames: `localhost` and any `*.localhost` suffix.
  if (h === "localhost" || h.endsWith(".localhost")) return true;

  // IPv4 literal.
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h)) {
    const parts = h.split(".").map(Number);
    if (parts.some((p) => p > 255)) return false; // not a real IPv4 address
    const [a, b] = parts;
    return (
      a === 127 || // 127.0.0.0/8 (loopback)
      (a === 169 && b === 254) || // 169.254.0.0/16 (link-local)
      a === 10 || // 10.0.0.0/8 (RFC1918)
      (a === 172 && b >= 16 && b <= 31) || // 172.16.0.0/12 (RFC1918)
      (a === 192 && b === 168) // 192.168.0.0/16 (RFC1918)
    );
  }

  // IPv6 literal.
  if (h.includes(":")) {
    const groups = expandIpv6Groups(h);
    if (groups) {
      // IPv4-mapped (`::ffff:a.b.c.d`): `new URL` normalizes these to hex
      // (e.g. `::ffff:127.0.0.1` → `::ffff:7f00:1`), so recover the embedded
      // IPv4 from the last 32 bits and run the IPv4 checks above.
      if (
        groups[0] === 0 &&
        groups[1] === 0 &&
        groups[2] === 0 &&
        groups[3] === 0 &&
        groups[4] === 0 &&
        groups[5] === 0xffff
      ) {
        return isRestrictedLocalAddress(
          `${groups[6] >> 8}.${groups[6] & 0xff}.${groups[7] >> 8}.${groups[7] & 0xff}`,
        );
      }
      // ::1 (loopback), :: (unspecified — "this host"), fe80::/16 (link-local).
      const prefixZero = groups.slice(0, 7).every((g) => g === 0);
      if (prefixZero && groups[7] === 1) return true;
      if (groups.every((g) => g === 0)) return true;
      if ((groups[0] & 0xffc0) === 0xfe80) return true;
    }
  }

  // Public hostname (or an unparseable literal): allowed — see the DNS note
  // above.
  return false;
}

/** Hostname of a raw URL string, "" when it cannot be parsed. */
function urlHostname(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname;
  } catch {
    return "";
  }
}

// Minimal structural typing for the Playwright route handler — avoids
// requiring @types/playwright at build time (same reason as the `any`
// cast on the dynamic import in ensureSession).
interface RouteGuard {
  request: () => { url: () => string };
  abort: (reason?: string) => Promise<void>;
  continue: () => Promise<void>;
}

/** Expand an IPv6 literal (compressed `::` forms, optional zone id, and
 *  tail-mixed IPv4 like `::ffff:127.0.0.1`) into 8 16-bit groups, or null
 *  when it is not a well-formed IPv6 literal. */
function expandIpv6Groups(h: string): number[] | null {
  const zone = h.indexOf("%"); // zone ids are irrelevant for reachability
  if (zone !== -1) h = h.slice(0, zone);

  // Tail-mixed IPv4 (e.g. `::ffff:127.0.0.1`): the dotted quad must be the
  // LAST segment; convert it to the two 16-bit groups it represents. A
  // trailing colon on the hex part is the compression marker (the v4's
  // separator colon was the second member of a `::` pair).
  const firstDot = h.indexOf(".");
  let v4Tail: [number, number] | null = null;
  let hexPart = h;
  if (firstDot !== -1) {
    const lastColon = h.lastIndexOf(":");
    if (lastColon === -1 || firstDot < lastColon) return null;
    const octets = h.slice(lastColon + 1).split(".");
    if (
      octets.length !== 4 ||
      octets.some((o) => !/^\d{1,3}$/.test(o) || Number(o) > 255)
    )
      return null;
    const n = octets.map(Number);
    v4Tail = [(n[0] << 8) | n[1], (n[2] << 8) | n[3]];
    hexPart = h.slice(0, lastColon);
    if (hexPart.endsWith(":")) hexPart = hexPart.slice(0, -1) + "::";
  }
  if (!/^[0-9a-f:]*$/.test(hexPart)) return null;

  const parse = (s: string): number[] | null => {
    if (s === "") return [];
    const parts = s.split(":");
    if (parts.some((p) => !/^[0-9a-f]{1,4}$/.test(p))) return null;
    return parts.map((p) => parseInt(p, 16));
  };

  if (v4Tail) {
    // The v4 tail occupies the final two groups; the hex prefix must fill
    // the other six.
    const halves = hexPart.split("::");
    if (halves.length > 2) return null;
    if (halves.length === 1) {
      const groups = parse(hexPart);
      return groups && groups.length === 6 ? [...groups, ...v4Tail] : null;
    }
    const left = parse(halves[0]);
    const right = parse(halves[1]);
    if (!left || !right || left.length + right.length > 6) return null;
    return [
      ...left,
      ...Array<number>(6 - left.length - right.length).fill(0),
      ...right,
      ...v4Tail,
    ];
  }

  const halves = hexPart.split("::");
  if (halves.length > 2) return null;
  if (halves.length === 1) {
    const groups = parse(hexPart);
    return groups && groups.length === 8 ? groups : null;
  }
  const left = parse(halves[0]);
  const right = parse(halves[1]);
  if (!left || !right || left.length + right.length > 7) return null;
  return [
    ...left,
    ...Array<number>(8 - left.length - right.length).fill(0),
    ...right,
  ];
}

// Inlined "Readability-lite": remove heavy structural nodes and collapse
// whitespace. Passed to page.evaluate as a real function (not a string) —
// Playwright silently returns undefined when given a string function literal
// like `"() => {...}"` because it evaluates to a function *value*, not an
// invocation. `document` is only defined in the page context.
function readablePageText(): string {
  const doc = (globalThis as any).document;
  const clone = doc.body.cloneNode(true);
  const drop = clone.querySelectorAll(
    "script, style, noscript, iframe, nav, header, footer, aside, form",
  );
  drop.forEach((n: any) => n.remove());
  const text = (clone.innerText || "").replace(/\n{3,}/g, "\n\n").trim();
  return text;
}
function fallbackPageText(): string {
  const doc = (globalThis as any).document;
  return doc.body ? doc.body.innerText : "";
}

interface BrowserSession {
  pw: any;
  browser: any;
  context: any;
  page: any;
  history: string[];
  extractCache: Map<string, string>;
  error: string;
}

const sessions = new Map<string, BrowserSession>();

function sessionKey(): string {
  return process.env.LITTLE_CODER_SESSION_ID || "default";
}

function headful(): boolean {
  return !!process.env.BROWSER_HEADFUL;
}

async function ensureSession(): Promise<BrowserSession> {
  const key = sessionKey();
  let sess = sessions.get(key);
  if (!sess) {
    sess = {
      pw: null,
      browser: null,
      context: null,
      page: null,
      history: [],
      extractCache: new Map(),
      error: "",
    };
    sessions.set(key, sess);
  }
  if (sess.page || sess.error) return sess;
  try {
    // Optional runtime dep; cast avoids requiring @types/playwright at build time
    const playwright: any = await import("playwright" as any);
    const browser = await playwright.chromium.launch({ headless: !headful() });
    const context = await browser.newContext({
      userAgent: "Mozilla/5.0 (little-coder research agent)",
      viewport: { width: 1280, height: 900 },
    });
    const page = await context.newPage();
    page.setDefaultTimeout(20_000);
    // Network-level SSRF guard (Security M3 hardening): abort ANY request —
    // including redirects and page-initiated subresources — whose host is a
    // local/private address. The up-front URL check in BrowserNavigate cannot
    // see where a public URL redirects to (or what the page fetches); this
    // closes that gap at the network layer.
    await page.route("**/*", async (route: RouteGuard) => {
      const reqUrl: string = route.request().url();
      if (
        (reqUrl.startsWith("http://") || reqUrl.startsWith("https://")) &&
        isRestrictedLocalAddress(urlHostname(reqUrl))
      ) {
        await route.abort("blockedbyclient");
        return;
      }
      await route.continue();
    });
    sess.pw = playwright;
    sess.browser = browser;
    sess.context = context;
    sess.page = page;
  } catch (e: any) {
    if (
      e?.code === "ERR_MODULE_NOT_FOUND" ||
      /Cannot find module 'playwright'/.test(e?.message ?? "")
    ) {
      sess.error =
        "Playwright is not installed. Run: npm install playwright && npx playwright install chromium";
    } else {
      sess.error = `Browser launch failed: ${e?.message ?? e}`;
    }
  }
  return sess;
}

export async function resetBrowserSession(sessionId?: string): Promise<void> {
  const key = sessionId ?? sessionKey();
  const sess = sessions.get(key);
  if (!sess) return;
  sessions.delete(key);
  try {
    if (sess.page) await sess.page.close();
  } catch {}
  try {
    if (sess.context) await sess.context.close();
  } catch {}
  try {
    if (sess.browser) await sess.browser.close();
  } catch {}
}

function errorResult(text: string) {
  return {
    content: [{ type: "text" as const, text }],
    details: {},
    isError: true,
  };
}
function textResult(text: string) {
  return { content: [{ type: "text" as const, text }], details: {} };
}

function registerBrowserTools(pi: ExtensionAPI): void {
  pi.registerTool({
    name: "BrowserNavigate",
    label: "BrowserNavigate",
    description:
      "Navigate the browser to a URL. Must start with http:// or https://.",
    parameters: Type.Object({
      url: Type.String({ description: "URL to navigate to" }),
    }),
    async execute(_id, { url }) {
      const u = (url ?? "").trim();
      if (!u) return errorResult("Error: url is required");
      if (!u.startsWith("http://") && !u.startsWith("https://")) {
        return errorResult("Error: url must start with http:// or https://");
      }
      let parsed: URL;
      try {
        parsed = new URL(u);
      } catch {
        return errorResult(`Error: ${u} is not a valid URL`);
      }
      // SSRF guard (Security M3), first line: the agent browser is a research
      // tool, not a local-service probe. Reject loopback/link-local/RFC1918
      // targets so a prompt-injected model can't point it at the password-less
      // loopback dashboard or other local services. (Redirects and
      // subresources are covered by the network-level route guard installed
      // in ensureSession, plus the post-goto final-URL check below.)
      if (isRestrictedLocalAddress(parsed.hostname)) {
        return errorResult(
          `Error: navigation to ${parsed.hostname} is blocked — local/` +
            `private addresses (loopback, link-local, RFC1918) are off-limits ` +
            `for the agent browser: a prompt-injected model must not be able to ` +
            `reach local services such as the loopback dashboard. Use a public ` +
            `address or hostname instead.`,
        );
      }
      const sess = await ensureSession();
      if (sess.error) return errorResult(`Error: ${sess.error}`);
      try {
        const resp = await sess.page.goto(u, { waitUntil: "domcontentloaded" });
        // Defense in depth: a redirect that lands on a local address must not
        // stick (the network guard aborts such requests; this catches any
        // residual case, e.g. a non-http landing URL the route never saw).
        const finalUrl = sess.page.url();
        if (isRestrictedLocalAddress(urlHostname(finalUrl))) {
          return errorResult(
            `Error: navigation to ${u} was blocked — it redirected to a ` +
              `local/private address (${finalUrl}), which is off-limits for ` +
              `the agent browser.`,
          );
        }
        pushHistory(sess.history, finalUrl);
        sess.extractCache.clear();
        const status = resp ? resp.status() : "?";
        const title = await sess.page.title();
        return textResult(`[status=${status}] ${finalUrl}\ntitle: ${title}`);
      } catch (e: any) {
        return errorResult(`Error navigating to ${u}: ${e?.message ?? e}`);
      }
    },
  });

  pi.registerTool({
    name: "BrowserClick",
    label: "BrowserClick",
    description:
      "Click an element by CSS selector, or by ARIA role (with optional accessible name).",
    parameters: Type.Object({
      selector: Type.Optional(Type.String({ description: "CSS selector" })),
      role: Type.Optional(
        Type.String({ description: "ARIA role (e.g. button, link)" }),
      ),
      name: Type.Optional(
        Type.String({ description: "Accessible name for role" }),
      ),
    }),
    async execute(_id, { selector, role, name }) {
      const sel = (selector ?? "").trim();
      const r = (role ?? "").trim();
      const n = (name ?? "").trim();
      if (!sel && !r) {
        return errorResult(
          "Error: provide either 'selector' or 'role' (+ optional 'name')",
        );
      }
      const sess = await ensureSession();
      if (sess.error) return errorResult(`Error: ${sess.error}`);
      try {
        const loc = r
          ? n
            ? sess.page.getByRole(r, { name: n })
            : sess.page.getByRole(r)
          : sess.page.locator(sel);
        await loc.first().click();
        await sess.page.waitForLoadState("domcontentloaded", {
          timeout: 10_000,
        });
        pushHistory(sess.history, sess.page.url());
        sess.extractCache.clear();
        return textResult(`clicked. url=${sess.page.url()}`);
      } catch (e: any) {
        return errorResult(`Error clicking: ${e?.message ?? e}`);
      }
    },
  });

  pi.registerTool({
    name: "BrowserType",
    label: "BrowserType",
    description:
      "Fill a form field by selector. Optionally submit by pressing Enter.",
    parameters: Type.Object({
      selector: Type.String({ description: "CSS selector of the input" }),
      text: Type.String({ description: "Text to type" }),
      submit: Type.Optional(
        Type.Boolean({ description: "Press Enter after typing" }),
      ),
    }),
    async execute(_id, { selector, text, submit }) {
      const sel = (selector ?? "").trim();
      const t = text ?? "";
      if (!sel) return errorResult("Error: selector is required");
      const sess = await ensureSession();
      if (sess.error) return errorResult(`Error: ${sess.error}`);
      try {
        await sess.page.fill(sel, t);
        if (submit) {
          await sess.page.press(sel, "Enter");
          await sess.page.waitForLoadState("domcontentloaded", {
            timeout: 10_000,
          });
          pushHistory(sess.history, sess.page.url());
          sess.extractCache.clear();
        }
        return textResult(
          `typed ${t.length} chars into ${sel}${submit ? " + Enter" : ""}`,
        );
      } catch (e: any) {
        return errorResult(`Error typing: ${e?.message ?? e}`);
      }
    },
  });

  pi.registerTool({
    name: "BrowserScroll",
    label: "BrowserScroll",
    description:
      "Scroll the current page up or down by a pixel amount (default 800px down).",
    parameters: Type.Object({
      direction: Type.Optional(Type.String({ description: "up or down" })),
      amount: Type.Optional(
        Type.Integer({ description: "Pixels (default 800)" }),
      ),
    }),
    async execute(_id, { direction, amount }) {
      const dir = ((direction ?? "down") as string).toLowerCase();
      const amt = typeof amount === "number" ? amount : 800;
      const sess = await ensureSession();
      if (sess.error) return errorResult(`Error: ${sess.error}`);
      const dy = dir === "down" ? amt : -amt;
      try {
        await sess.page.evaluate(`window.scrollBy(0, ${dy})`);
        return textResult(`scrolled ${dir} by ${amt}px`);
      } catch (e: any) {
        return errorResult(`Error scrolling: ${e?.message ?? e}`);
      }
    },
  });

  pi.registerTool({
    name: "BrowserExtract",
    label: "BrowserExtract",
    description:
      "Extract the current page's readable text. Returns a 2KB chunk with cursor+has_more " +
      "so one page can't swamp context. Call repeatedly with the last 'next=' cursor.",
    parameters: Type.Object({
      cursor: Type.Optional(
        Type.String({ description: "Byte offset to start from (default 0)" }),
      ),
    }),
    async execute(_id, { cursor }) {
      const sess = await ensureSession();
      if (sess.error) return errorResult(`Error: ${sess.error}`);
      try {
        if (!sess.extractCache.has("full")) {
          let text: string = await sess.page.evaluate(readablePageText);
          if (!text) text = await sess.page.evaluate(fallbackPageText);
          sess.extractCache.set(
            "full",
            (text ?? "").slice(0, EXTRACT_CACHE_MAX),
          );
        }
        const full = sess.extractCache.get("full") ?? "";
        const startRaw = parseInt((cursor ?? "0") as string, 10);
        const start = Number.isFinite(startRaw) ? startRaw : 0;
        if (start < 0 || start >= full.length) {
          return textResult(
            `[cursor=${start} past end (length=${full.length})]`,
          );
        }
        const end = Math.min(start + CHUNK_SIZE, full.length);
        const chunk = full.slice(start, end);
        const hasMore = end < full.length;
        const footerBits = [
          `cursor=${start}`,
          `next=${hasMore ? end : "null"}`,
          `total=${full.length}`,
        ];
        if (hasMore) footerBits.push("has_more=true");
        return textResult(`${chunk}\n[${footerBits.join(" ")}]`);
      } catch (e: any) {
        return errorResult(`Error extracting: ${e?.message ?? e}`);
      }
    },
  });

  pi.registerTool({
    name: "BrowserBack",
    label: "BrowserBack",
    description: "Navigate back in the browser's history.",
    parameters: Type.Object({}),
    async execute() {
      const sess = await ensureSession();
      if (sess.error) return errorResult(`Error: ${sess.error}`);
      try {
        await sess.page.goBack({ waitUntil: "domcontentloaded" });
        sess.extractCache.clear();
        return textResult(`back. url=${sess.page.url()}`);
      } catch (e: any) {
        return errorResult(`Error going back: ${e?.message ?? e}`);
      }
    },
  });

  pi.registerTool({
    name: "BrowserHistory",
    label: "BrowserHistory",
    description: "List the last 20 URLs visited in this session.",
    parameters: Type.Object({}),
    async execute() {
      const sess = await ensureSession();
      if (sess.error) return errorResult(`Error: ${sess.error}`);
      if (sess.history.length === 0)
        return textResult("(no pages visited yet)");
      const lines = sess.history
        .slice(-HISTORY_LIMIT)
        .map((u, i) => `${i + 1}. ${u}`);
      return textResult(lines.join("\n"));
    },
  });
}

export default function (pi: ExtensionAPI) {
  let browserToolsEnabled = false;

  const enable = (): string => {
    if (!browserToolsEnabled) {
      registerBrowserTools(pi);
      browserToolsEnabled = true;
    }
    return browserToolsEnabled
      ? "Browser tools enabled: BrowserNavigate, BrowserClick, BrowserType, BrowserScroll, BrowserExtract, BrowserBack, BrowserHistory"
      : "Browser tools unavailable";
  };

  pi.on("session_shutdown", async () => {
    await resetBrowserSession();
  });

  pi.registerCommand("enable-browser-tools", {
    description: "Load Browser* tools into the active tool registry",
    handler: async (_args, ctx) => {
      const text = enable();
      if (ctx.hasUI) ctx.ui.notify(text, "info");
    },
  });

  pi.registerTool({
    name: "enableBrowserTools",
    label: "EnableBrowserTools",
    description:
      "Load Browser* tools into the active registry on demand. Prefer webfetch/websearch for non-interactive retrieval; enable Browser* only for interactive navigation, click, type, extract, history, or scroll workflows.",
    promptSnippet:
      "enableBrowserTools(): load BrowserNavigate/BrowserExtract/BrowserClick and related Browser* tools only for interactive browsing; use webfetch/websearch first for simple retrieval.",
    parameters: Type.Object({}),
    async execute() {
      return { content: [{ type: "text", text: enable() }], details: {} };
    },
  });
}
