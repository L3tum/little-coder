import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Browser, BrowserContext, Page } from "playwright";
import { Type } from "@sinclair/typebox";
import { lookup } from "node:dns/promises";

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
 * agent browser must never be pointed at — loopback (127.0.0.0/8, ::1),
 * "this host"/unspecified (0.0.0.0/8, ::), `localhost` and `*.localhost`,
 * link-local (169.254.0.0/16, fe80::/16), or
 * RFC1918 (10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16), including
 * IPv4-mapped IPv6 forms (`::ffff:127.0.0.1`) and the deprecated
 * IPv4-compatible `::/96` form (`::127.0.0.1`). Called with
 * `new URL(url).hostname` from the BrowserNavigate path, and with every IP
 * a public hostname RESOLVES to (see `resolvedRestrictedIp` below).
 *
 * A prompt-injected model must not be able to steer the browser at the
 * password-less loopback dashboard (or any other local service).
 *
 * NOTE: the literal-IP check is only the first line — a public hostname can
 * RESOLVE to a local address (the published `127.0.0.1.nip.io` /
 * `*.sslip.io` services). `resolvedRestrictedIp` runs the OS resolver and
 * re-applies THIS guard to every answer (failing closed); the residual
 * DNS-rebinding TOCTOU (a name resolving differently between that check
 * and Chromium's own lookup) needs socket-level pinning, which Playwright
 * does not expose, so it is accepted and documented there.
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
      a === 0 || // 0.0.0.0/8 ("this host" — routes to the local machine)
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
      // Deprecated IPv4-compatible form `::a.b.c.d` / `::x:y` (::/96):
      // the last two groups carry an embedded IPv4 — same recovery as the
      // ::ffff:/96 mapped case above (unroutable on modern stacks, but the
      // check is one line and closes the form entirely).
      if (groups.slice(0, 6).every((g) => g === 0)) {
        return isRestrictedLocalAddress(
          `${groups[6] >> 8}.${groups[6] & 0xff}.${groups[7] >> 8}.${groups[7] & 0xff}`,
        );
      }
    }
  }

  // Public hostname (or an unparseable literal): allowed at the literal-IP
  // layer — the DNS layer (resolvedRestrictedIp) still checks where it
  // resolves to.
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

// DNS layer of the SSRF guard (best effort): resolves a PUBLIC hostname —
// literals and localhost-style names are already rejected by
// isRestrictedLocalAddress — and returns the first restricted IP among the
// answers, so names that RESOLVE to loopback/link-local/RFC1918 (the
// published 127.0.0.1.nip.io / *.sslip.io services and kin) are blocked
// like literals. A resolver error fails CLOSED: Chromium could not connect
// to an unresolvable name either, and a resolver outage must not become a
// guard bypass. Residual (accepted, documented in isRestrictedLocalAddress):
// DNS REBINDING — the name could resolve public here and local in
// Chromium's later lookup; full protection needs socket-level pinning.
const defaultDnsLookupAll = async (hostname: string): Promise<string[]> => {
  const addrs = await lookup(hostname, { all: true });
  return addrs.map((a) => a.address);
};
let dnsLookupAll: (hostname: string) => Promise<string[]> = defaultDnsLookupAll;

/** Test hook: replace (or restore with null) the DNS resolver seam. */
export function __setDnsLookupForTests(
  fn: ((hostname: string) => Promise<string[]>) | null,
): void {
  dnsLookupAll = fn ?? defaultDnsLookupAll;
}

/**
 * First restricted IP among `hostname`'s resolved addresses ("" when the
 * name resolves only to public addresses). Throws (the resolver's error)
 * when the name cannot be resolved — callers fail closed on that.
 */
async function resolvedRestrictedIp(hostname: string): Promise<string> {
  for (const ip of await dnsLookupAll(hostname)) {
    if (isRestrictedLocalAddress(ip)) return ip;
  }
  return "";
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

// The extract functions below run inside the browser page via
// page.evaluate (as real functions, not strings), where `document` exists
// but the Node-side TypeScript environment has no DOM lib — so the minimal
// structural shape of the DOM nodes they touch is declared here.
interface PageElement {
  remove(): void;
}
interface PageNodeList {
  forEach(callback: (node: PageElement) => void): void;
}
interface PageBody extends PageElement {
  cloneNode(deep: boolean): PageBody;
  querySelectorAll(selector: string): PageNodeList;
  innerText: string;
}
interface PageDocument {
  body: PageBody;
}

/** The page's `document` (only defined when these functions run in-page). */
function pageDocument(): PageDocument {
  return (globalThis as typeof globalThis & { document: PageDocument })
    .document;
}

// Inlined "Readability-lite": remove heavy structural nodes and collapse
// whitespace. Passed to page.evaluate as a real function (not a string) —
// Playwright silently returns undefined when given a string function literal
// like `"() => {...}"` because it evaluates to a function *value*, not an
// invocation. `document` is only defined in the page context.
function readablePageText(): string {
  const doc = pageDocument();
  const clone = doc.body.cloneNode(true);
  const drop = clone.querySelectorAll(
    "script, style, noscript, iframe, nav, header, footer, aside, form",
  );
  drop.forEach((n) => n.remove());
  const text = (clone.innerText || "").replace(/\n{3,}/g, "\n\n").trim();
  return text;
}
function fallbackPageText(): string {
  const doc = pageDocument();
  return doc.body ? doc.body.innerText : "";
}

interface BrowserSession {
  pw: typeof import("playwright") | null;
  browser: Browser | null;
  context: BrowserContext | null;
  page: Page | null;
  history: string[];
  extractCache: Map<string, string>;
  error: string;
  idleTimer: ReturnType<typeof setTimeout> | null;
  /** In-flight tool-op count (beginOp/endOp); the idle timer only arms at 0. */
  busy: number;
  /** In-flight launch promise shared by concurrent callers — the race fix. */
  launching: Promise<void> | null;
}

const sessions = new Map<string, BrowserSession>();

/** The ARIA role literals playwright's `getByRole` accepts, extracted from
 *  its own signature (BrowserClick takes the role as a user string; the
 *  cast below is type-level only — invalid roles surface as tool errors). */
type AriaRole = Parameters<Page["getByRole"]>[0];

function sessionKey(): string {
  return process.env.LITTLE_CODER_SESSION_ID || "default";
}

// Idle release: a browser session with no tool use for
// LITTLE_CODER_BROWSER_IDLE_MINUTES (default 5; 0 disables; invalid -> 5;
// windows beyond the 2^31-1 ms setTimeout max, ~24.8 days, are clamped to
// that max — see MAX_IDLE_TIMER_DELAY_MS below)
// is torn down (resetBrowserSession) so the chromium process does not sit
// resident for the whole pi session. Mirrors the LSP idle-shutdown idiom
// (lsp/index.ts), where the shutdown timer is armed when activity
// transitions TO idle: the timer is armed only when the session's in-flight
// tool-op count drops back to 0 (the last handler's finally), and any new
// operation disarms it — so an operation, however long (or concurrent with
// another), can never outlive the window and get its page closed
// mid-flight. The timer is also identity-aware: it only resets the session
// OBJECT it was armed for, never a fresh session that replaced a detached
// one (and resetBrowserSession nulls the handles on the detached object,
// so a completion in flight at reset time can't re-arm a stale timer).
// Cost of a reset: one lazy relaunch (~1-2s) on the next browser tool
// call, through the existing ensureSession path.
const BROWSER_IDLE_ENV = "LITTLE_CODER_BROWSER_IDLE_MINUTES";
const DEFAULT_BROWSER_IDLE_MINUTES = 5;
// Node does NOT merely clamp setTimeout delays above 2^31-1 ms: per Node's
// timers docs, such a delay is SET TO 1 MS (the timer fires immediately).
// The idle window is therefore clamped to this bound — without the clamp,
// an absurdly large (but valid) LITTLE_CODER_BROWSER_IDLE_MINUTES value
// would tear the session down ~1 ms after arming instead of degrading to
// the maximum window.
const MAX_IDLE_TIMER_DELAY_MS = 2 ** 31 - 1;

/** Idle window in integer minutes; `0` disables, fractional/negative/invalid -> default 5. */
export function browserIdleMinutes(): number {
  const raw = process.env[BROWSER_IDLE_ENV];
  if (raw === undefined || raw.trim() === "") {
    return DEFAULT_BROWSER_IDLE_MINUTES;
  }
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) return DEFAULT_BROWSER_IDLE_MINUTES;
  return n; // 0 = disabled; minimum effective window is 1 minute
}

/**
 * Mark the START of a browser tool operation: count it in-flight and
 * disarm any armed idle timer, so the idle window never counts down while
 * an operation is in flight (a long operation — or one running concurrently
 * with another that finished earlier — can never outlive the window and
 * get its page closed mid-flight).
 */
function beginOp(sess: BrowserSession): void {
  sess.busy += 1;
  if (sess.idleTimer) {
    clearTimeout(sess.idleTimer);
    sess.idleTimer = null;
  }
}

/**
 * Mark the END of a browser tool operation (each handler's finally). Once
 * the LAST in-flight operation has finished, (re)arm the idle-reset timer —
 * the window is measured from the last completion, and only starts counting
 * when nothing is in flight. Arms only while THIS session object is still
 * the one in the per-key map (a resetBrowserSession in flight detaches it)
 * and its page is live, and the timer fires only for the same object — a
 * detached session can never tear down a fresh one that took its key.
 * The timer is .unref()'d so it never keeps a print-mode (subagent)
 * process alive.
 */
function endOp(key: string, sess: BrowserSession): void {
  sess.busy = Math.max(0, sess.busy - 1);
  if (sess.busy > 0) return; // more ops in flight — the window starts later
  if (sessions.get(key) !== sess) return; // detached by a reset — never re-arm
  if (!sess.page) return;
  if (sess.idleTimer) {
    clearTimeout(sess.idleTimer);
    sess.idleTimer = null;
  }
  const minutes = browserIdleMinutes();
  if (minutes <= 0) return; // disabled
  const timer = setTimeout(
    () => {
      sess.idleTimer = null;
      if (sessions.get(key) !== sess) return; // replaced since arming
      void resetBrowserSession(key);
    },
    Math.min(minutes * 60 * 1000, MAX_IDLE_TIMER_DELAY_MS),
  );
  timer.unref?.();
  sess.idleTimer = timer;
}

function headful(): boolean {
  return !!process.env.BROWSER_HEADFUL;
}

/** True when `e` is the module-resolution failure for a missing playwright
 *  install (the same `code`/`message` checks the original catch made, on an
 *  `unknown` value). */
function isModuleNotFoundError(e: unknown): boolean {
  if (typeof e !== "object" || e === null) return false;
  const err = e as { code?: unknown; message?: unknown };
  return (
    err.code === "ERR_MODULE_NOT_FOUND" ||
    (err.message !== null &&
      err.message !== undefined &&
      /Cannot find module 'playwright'/.test(String(err.message)))
  );
}

/** Text form of a caught value for error messages: its `message` when
 *  present, else its string form — the same output the previous
 *  `${e?.message ?? e}` template produced. */
function errorText(e: unknown): string {
  const message = (e as { message?: unknown } | null)?.message;
  return message !== null && message !== undefined
    ? String(message)
    : String(e);
}

/**
 * Launch chromium + context + page and attach the handles onto `sess`
 * (or set sess.error on failure). Extracted from ensureSession so
 * concurrent callers can share a single in-flight launch via
 * sess.launching instead of each launching a chromium (Performance P-4).
 */
async function launchInto(sess: BrowserSession): Promise<void> {
  try {
    // Dynamic import: playwright is resolved at runtime, and a missing
    // module is handled below (graceful degradation).
    const playwright = await import("playwright");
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
    await page.route("**/*", async (route) => {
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
  } catch (e: unknown) {
    if (isModuleNotFoundError(e)) {
      sess.error =
        "Playwright is not installed. Run: npm install playwright && npx playwright install chromium";
    } else {
      sess.error = `Browser launch failed: ${errorText(e)}`;
    }
  }
}

export async function ensureSession(): Promise<BrowserSession> {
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
      idleTimer: null,
      busy: 0,
      launching: null,
    };
    sessions.set(key, sess);
  }
  if (sess.page || sess.error) {
    // The idle timer is re-armed on operation COMPLETION (each tool's
    // finally, in endOp), not at ensureSession time.
    return sess;
  }
  // Share the in-flight launch: concurrent callers await the SAME promise
  // instead of each launching a chromium. The assignment happens in the
  // synchronous prefix (before any await), so two callers in the same
  // turn can never both see launching === null.
  if (!sess.launching) {
    sess.launching = launchInto(sess).finally(() => {
      sess.launching = null;
      // resetBrowserSession() can run while the launch is in flight
      // (today only via session_shutdown): it detached this session from
      // the map and closed only the handles it saw (still null mid-launch).
      // Close whatever the launch just produced so the chromium process
      // does not outlive the reset.
      if (
        sessions.get(key) !== sess &&
        (sess.page || sess.context || sess.browser)
      ) {
        // Same .catch() treatment as the context/browser closes below: a
        // rejecting page.close() must not surface as an unhandled rejection
        // in the pi host (it can only be rejected asynchronously — a plain
        // try/catch would not catch it).
        try {
          Promise.resolve(sess.page?.close()).catch(() => {});
        } catch {}
        Promise.resolve(sess.context?.close()).catch(() => {});
        Promise.resolve(sess.browser?.close()).catch(() => {});
      }
    });
  }
  await sess.launching;
  return sess;
}

/** Test hook: the live per-key session map (idle-timeout assertions). */
export function __getBrowserSessions(): Map<string, BrowserSession> {
  return sessions;
}

// An in-flight launch on a RESET session completes against the detached
// session object (the map entry is gone; the next ensureSession creates a
// fresh session and launches fresh) — and ensureSession's launching
// .finally notices the detach and closes whatever the launch produced, so
// the chromium process does not outlive the reset.
export async function resetBrowserSession(sessionId?: string): Promise<void> {
  const key = sessionId ?? sessionKey();
  const sess = sessions.get(key);
  if (!sess) return;
  if (sess.idleTimer) {
    clearTimeout(sess.idleTimer);
    sess.idleTimer = null;
  }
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
  // Null the handles on the DETACHED object: a tool operation in flight at
  // reset time settles later against this same object, and its finally
  // (endOp) must not re-arm an idle timer for a session that is no longer
  // in the map (endOp's !sess.page guard). A launch that settles AFTER the
  // reset re-attaches fresh handles, which ensureSession's launching
  // .finally then closes (a double close is a no-op, caught).
  sess.pw = null;
  sess.browser = null;
  sess.context = null;
  sess.page = null;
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
      // SSRF guard (Security M3), second line: a public hostname can still
      // RESOLVE to a local address (127.0.0.1.nip.io / *.sslip.io) — re-run
      // the guard on every resolved IP before the first request. A resolver
      // failure fails closed (an unresolvable name is not navigable anyway).
      let resolvedIp: string;
      try {
        resolvedIp = await resolvedRestrictedIp(parsed.hostname);
      } catch (e: unknown) {
        return errorResult(
          `Error: navigation to ${parsed.hostname} is blocked — the hostname ` +
            `could not be resolved (${errorText(e)}). The SSRF guard fails ` +
            `closed: an unresolvable name cannot be navigated anyway.`,
        );
      }
      if (resolvedIp) {
        return errorResult(
          `Error: navigation to ${parsed.hostname} is blocked — it resolves ` +
            `to a local/private address (${resolvedIp}), which is off-limits ` +
            `for the agent browser under the same policy as literal local ` +
            `addresses.`,
        );
      }
      const sess = await ensureSession();
      if (sess.error) return errorResult(`Error: ${sess.error}`);
      beginOp(sess);
      try {
        const resp = await sess.page!.goto(u, {
          waitUntil: "domcontentloaded",
        });
        // Defense in depth: a redirect that lands on a local address must not
        // stick (the network guard aborts such requests; this catches any
        // residual case, e.g. a non-http landing URL the route never saw).
        const finalUrl = sess.page!.url();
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
        const title = await sess.page!.title();
        return textResult(`[status=${status}] ${finalUrl}\ntitle: ${title}`);
      } catch (e: unknown) {
        return errorResult(`Error navigating to ${u}: ${errorText(e)}`);
      } finally {
        endOp(sessionKey(), sess);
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
      beginOp(sess);
      try {
        const loc = r
          ? n
            ? sess.page!.getByRole(r as AriaRole, { name: n })
            : sess.page!.getByRole(r as AriaRole)
          : sess.page!.locator(sel);
        await loc.first().click();
        await sess.page!.waitForLoadState("domcontentloaded", {
          timeout: 10_000,
        });
        pushHistory(sess.history, sess.page!.url());
        sess.extractCache.clear();
        return textResult(`clicked. url=${sess.page!.url()}`);
      } catch (e: unknown) {
        return errorResult(`Error clicking: ${errorText(e)}`);
      } finally {
        endOp(sessionKey(), sess);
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
      beginOp(sess);
      try {
        await sess.page!.fill(sel, t);
        if (submit) {
          await sess.page!.press(sel, "Enter");
          await sess.page!.waitForLoadState("domcontentloaded", {
            timeout: 10_000,
          });
          pushHistory(sess.history, sess.page!.url());
          sess.extractCache.clear();
        }
        return textResult(
          `typed ${t.length} chars into ${sel}${submit ? " + Enter" : ""}`,
        );
      } catch (e: unknown) {
        return errorResult(`Error typing: ${errorText(e)}`);
      } finally {
        endOp(sessionKey(), sess);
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
      beginOp(sess);
      const dy = dir === "down" ? amt : -amt;
      try {
        await sess.page!.evaluate(`window.scrollBy(0, ${dy})`);
        return textResult(`scrolled ${dir} by ${amt}px`);
      } catch (e: unknown) {
        return errorResult(`Error scrolling: ${errorText(e)}`);
      } finally {
        endOp(sessionKey(), sess);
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
      beginOp(sess);
      try {
        if (!sess.extractCache.has("full")) {
          let text: string = await sess.page!.evaluate(readablePageText);
          if (!text) text = await sess.page!.evaluate(fallbackPageText);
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
      } catch (e: unknown) {
        return errorResult(`Error extracting: ${errorText(e)}`);
      } finally {
        endOp(sessionKey(), sess);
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
      beginOp(sess);
      try {
        await sess.page!.goBack({ waitUntil: "domcontentloaded" });
        sess.extractCache.clear();
        return textResult(`back. url=${sess.page!.url()}`);
      } catch (e: unknown) {
        return errorResult(`Error going back: ${errorText(e)}`);
      } finally {
        endOp(sessionKey(), sess);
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
      beginOp(sess);
      try {
        if (sess.history.length === 0)
          return textResult("(no pages visited yet)");
        const lines = sess.history
          .slice(-HISTORY_LIMIT)
          .map((u, i) => `${i + 1}. ${u}`);
        return textResult(lines.join("\n"));
      } finally {
        endOp(sessionKey(), sess);
      }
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
