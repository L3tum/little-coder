// @vitest-environment jsdom
//
// DOM-level tests for the fleet dashboard client (www/app.js, with www/esc.js
// loaded first, in index.html order).
//
// app.js is a plain browser script (no module exports, no exports guard).
// It is evaluated through browser-script-harness.ts (function-scoped
// `new Function` plus a file-URL sourceURL for V8 coverage) after the jsdom
// document is set up from index.html and the browser APIs jsdom lacks are
// stubbed on the global scope:
//   • EventSource — tiny fake with a test helper to emit {event, data} SSE
//     frames and to fire open/error so app.js's reconnect logic runs.
//   • fetch — capturing stub that routes each /api/ops body to a canned
//     JSON response (shapes match server.mjs: stream_ticket, children,
//     tail, ops results; fleet.update / entry frames ride the fake SSE).
//   • prompt / confirm — stubbed so op-button paths are deterministic.
//
// Every test boots the app fresh (fake timers on, DOM + fakes re-installed),
// so tests are isolated, deterministic and need no network or real ports.
//
// esc.js unit coverage (<, >, &, quotes) lives in the adjacent esc.test.ts;
// here we additionally cover esc() through a real app.js render path with a
// hostile member name.
import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { evaluateBrowserScript } from "./browser-script-harness.js";

const here = dirname(fileURLToPath(import.meta.url));
// esc.js is a module script in the browser; for the classic eval below the
// `export { esc };` line is stubbed out (no-op outside a module) — the
// `window.esc` assignment at the bottom is what app.js actually relies on.
const ESC_SRC = readFileSync(join(here, "esc.js"), "utf8").replace(
  /^\s*export\s*\{\s*esc\s*\};?\s*$/m,
  "",
);
const APP_SRC = readFileSync(join(here, "app.js"), "utf8");
// index.html minus its <script> tags — the scripts are re-eval'd by boot().
const INDEX_HTML = readFileSync(join(here, "index.html"), "utf8").replace(
  /<script[\s\S]*?<\/script>/g,
  "",
);

// ── EventSource fake ───────────────────────────────────────────────────────
class FakeEventSource {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 2;
  static instances: FakeEventSource[] = [];

  readonly url: string;
  readyState = FakeEventSource.CONNECTING;
  onerror: ((e?: unknown) => void) | null = null;
  private listeners = new Map<string, ((e: { data: string }) => void)[]>();

  constructor(url: string) {
    this.url = url;
    FakeEventSource.instances.push(this);
  }

  addEventListener(type: string, fn: (e: { data: string }) => void): void {
    const arr = this.listeners.get(type) ?? [];
    arr.push(fn);
    this.listeners.set(type, arr);
  }
  removeEventListener(): void {}
  close(): void {
    this.readyState = FakeEventSource.CLOSED;
  }

  // test helpers ──────────────────────────────────────────────────────────
  /** Emit a server-sent frame: `event: <event>\ndata: <data>`. */
  emit(event: string, data: string): void {
    for (const fn of this.listeners.get(event) ?? []) fn({ data });
  }
  /** Mark the stream open (fires the "open" event app.js listens for). */
  fireOpen(): void {
    this.readyState = FakeEventSource.OPEN;
    this.emit("open", "");
  }
  /** Simulate a disconnect: onerror with NO data → app.js reconnect path. */
  fail(): void {
    if (this.onerror) this.onerror();
  }
}

// ── fetch stub ─────────────────────────────────────────────────────────────
type FetchCall = {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown> | string | undefined;
};
type Canned = { status: number; json: unknown };

let fetchCalls: FetchCall[] = [];
let fetchRoute: (c: FetchCall) => Canned = defaultRoute;

const opOf = (c: FetchCall): string | undefined =>
  (c.body as Record<string, unknown> | undefined)?.op as string | undefined;

// Canned responses matching server.mjs reply shapes for the ops the tests
// touch. Anything else gets a bare { ok: true }.
function defaultRoute(c: FetchCall): Canned {
  switch (opOf(c)) {
    case "stream_ticket":
      // Unique ticket per mint — mirrors the server's one-shot tickets, so
      // two EventSource URLs can never collide in a test. `passwordSet`
      // mirrors the server's trust-model bit (default: no password).
      return {
        status: 200,
        json: {
          ok: true,
          ticket: `ticket-${fetchCalls.length}`,
          passwordSet: false,
        },
      };
    case "children":
      return {
        status: 200,
        json: { ok: true, children: [], allowedDirs: [] },
      };
    case "tail":
      return {
        status: 200,
        json: { ok: true, history: [], historyLimit: 200 },
      };
    case "owner_models":
      return {
        status: 200,
        json: {
          ok: true,
          models: [{ provider: "p", id: "m" }],
          current: { provider: "p", id: "m" },
        },
      };
    case "owner_thinking":
      return {
        status: 200,
        json: { ok: true, levels: ["off", "low", "medium"], level: "low" },
      };
    case "owner_tools":
      return {
        status: 200,
        json: {
          ok: true,
          active: ["read"],
          all: [{ name: "read" }, { name: "bash" }],
        },
      };
    case "owner_usage":
      return {
        status: 200,
        json: {
          ok: true,
          usage: { percent: 12, tokens: null, contextWindow: null },
          isIdle: true,
        },
      };
    case "owner_commands":
      return { status: 200, json: { ok: true, commands: [] } };
    case "child_get_commands":
      return { status: 200, json: { ok: true, commands: [] } };
    case "child_get_entries":
      return { status: 200, json: { ok: true, data: { entries: [] } } };
    case "child_ext_pending":
      return { status: 200, json: { ok: true, requests: [] } };
    case "dirs":
      return { status: 200, json: { ok: true, dirs: [] } };
    default:
      return { status: 200, json: { ok: true } };
  }
}

// ── boot: fresh document + fakes, eval esc.js then app.js ─────────────────
let docHidden = false;

const tick = (): Promise<void> => new Promise((r) => queueMicrotask(r));
const flush = async (n = 8): Promise<void> => {
  for (let i = 0; i < n; i++) await tick();
};

async function boot(
  opts: {
    route?: (c: FetchCall) => Canned;
  } = {},
): Promise<FakeEventSource> {
  vi.useFakeTimers();
  fetchCalls = [];
  fetchRoute = opts.route ?? defaultRoute;
  sessionStorage.clear();
  FakeEventSource.instances = [];
  docHidden = false;

  // DOM from index.html (scripts stripped; re-eval'd below in order).
  document.open();
  document.write(INDEX_HTML);
  document.close();
  Object.defineProperty(document, "hidden", {
    configurable: true,
    get: () => docHidden,
  });

  vi.stubGlobal("EventSource", FakeEventSource);
  // jsdom lacks Element.prototype.scrollIntoView (the slash palette scrolls
  // the active row into view; a no-op stub keeps the DOM-level tests honest).
  if (!Element.prototype.scrollIntoView)
    Element.prototype.scrollIntoView =
      (() => {}) as typeof Element.prototype.scrollIntoView;
  vi.stubGlobal(
    "fetch",
    async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = String(input);
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(init.headers ?? {}))
        headers[k.toLowerCase()] = String(v);
      let body: FetchCall["body"];
      if (typeof init.body === "string") {
        try {
          body = JSON.parse(init.body) as Record<string, unknown>;
        } catch {
          body = init.body;
        }
      }
      const call: FetchCall = {
        method: (init.method ?? "GET").toUpperCase(),
        url,
        headers,
        body,
      };
      fetchCalls.push(call);
      const { status, json } = fetchRoute(call);
      return {
        status,
        ok: status >= 200 && status < 300,
        json: async () => json,
      } as unknown as Response;
    },
  );
  vi.stubGlobal("prompt", () => null);
  vi.stubGlobal("confirm", () => true);

  // index.html order: esc.js (module) first, then app.js (classic).
  evaluateBrowserScript(ESC_SRC, join(here, "esc.js"));
  evaluateBrowserScript(APP_SRC, join(here, "app.js"));
  await flush();
  return FakeEventSource.instances[FakeEventSource.instances.length - 1];
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const member = (over: Record<string, unknown>): Record<string, unknown> => ({
  pid: 200,
  cwd: "/srv/work",
  sessionName: null,
  sessionFile: null,
  mode: "code",
  slotHeld: false,
  token: "tok",
  ...over,
});

const connBadge = () => document.getElementById("conn")!.textContent;

// ── AUTH GATE ──────────────────────────────────────────────────────────────
// Credential custody rule under test: the browser stores NOTHING. Ops
// carry no credential header (the server's HttpOnly session cookie
// authenticates the browser); the raw password exists only inside the
// auth-prompt submit, for the duration of one handshake fetch.
describe("auth gate", () => {
  const streamTicket401 =
    (error: string): ((c: FetchCall) => Canned) =>
    (c) =>
      opOf(c) === "stream_ticket"
        ? { status: 401, json: { ok: false, error } }
        : defaultRoute(c);

  it("shows the password prompt when a 401 arrives with no credential", async () => {
    await boot({ route: streamTicket401("password required") });
    const overlay = document.getElementById("authOverlay");
    expect(overlay).not.toBeNull();
    expect(overlay!.querySelector(".auth-error")!.textContent).toBe(
      "password required",
    );
    // The failing call carried no password header (nothing was stored).
    const mint = fetchCalls.find((c) => opOf(c) === "stream_ticket")!;
    expect(mint.method).toBe("POST");
    expect(mint.url).toBe("/api/ops");
    expect(mint.headers["x-web-ui-password"]).toBeUndefined();
  });

  it("routine ops carry NO credential header and write no storage", async () => {
    await boot();
    const ops = fetchCalls.filter((c) => c.url === "/api/ops");
    expect(ops.length).toBeGreaterThan(0); // stream_ticket + children, …
    for (const c of ops) {
      expect(c.headers["x-web-ui-password"]).toBeUndefined();
      expect(c.headers["x-web-ui-token"]).toBeUndefined();
    }
    expect(sessionStorage.getItem("webuiAuthPassword")).toBeNull();
    // The mint succeeded, so the stream opened (cookie auth in the real
    // browser is invisible to the client code — no header, no state).
    expect(FakeEventSource.instances).toHaveLength(1);
    expect(FakeEventSource.instances[0].url).toMatch(/^\/events\?ticket=/);
  });

  it("a stale password left in sessionStorage by an older build is purged at boot and never sent", async () => {
    // Simulates an upgrade: the previous client stored the raw password
    // under this key. The new client must wipe the residue and never read
    // or replay it.
    sessionStorage.setItem("webuiAuthPassword", "stale-pw");
    await boot();
    expect(sessionStorage.getItem("webuiAuthPassword")).toBeNull();
    for (const c of fetchCalls) {
      expect(c.headers["x-web-ui-password"]).toBeUndefined();
    }
  });

  it("Unlock authenticates with a ONE-SHOT header, persists nothing, then reloads", async () => {
    // jsdom logs the not-implemented navigation to console.error.
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    let handshakes = 0;
    await boot({
      route: (c) => {
        if (
          opOf(c) === "stream_ticket" &&
          c.headers["x-web-ui-password"] === "correct-horse"
        ) {
          handshakes++;
          return {
            status: 200,
            json: { ok: true, ticket: "t-1", passwordSet: true },
          };
        }
        return streamTicket401("password required")(c);
      },
    });
    const input =
      document.querySelector<HTMLInputElement>("#authOverlay input")!;
    const btn = document.querySelector<HTMLButtonElement>(
      "#authOverlay button",
    )!;
    input.value = "correct-horse";
    btn.click();
    await flush();
    // Exactly one request ever carried the password: the handshake.
    const pwCalls = fetchCalls.filter(
      (c) => c.headers["x-web-ui-password"] === "correct-horse",
    );
    expect(pwCalls).toHaveLength(1);
    expect(opOf(pwCalls[0])).toBe("stream_ticket");
    expect(handshakes).toBe(1);
    // Nothing was persisted — the session lives in the server's HttpOnly
    // cookie (invisible to this stub), never in web storage.
    expect(sessionStorage.getItem("webuiAuthPassword")).toBeNull();
    // …and the password field was wiped after the attempt.
    expect(input.value).toBe("");
    // Success triggers the location.reload() re-sync on the cookie.
    expect(
      spy.mock.calls.some((c) =>
        String(c[0]).includes("Not implemented: navigation"),
      ),
    ).toBe(true);
    spy.mockRestore();
  });

  it("a wrong password shows an inline error, stores nothing, and does NOT reload", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    await boot({ route: streamTicket401("password required") });
    const input =
      document.querySelector<HTMLInputElement>("#authOverlay input")!;
    const btn = document.querySelector<HTMLButtonElement>(
      "#authOverlay button",
    )!;
    input.value = "wrong-horse";
    btn.click();
    await flush();
    const errEl = document.querySelector("#authOverlay .auth-error")!;
    expect(errEl.textContent).toBe("wrong password");
    expect(sessionStorage.getItem("webuiAuthPassword")).toBeNull();
    expect(btn.disabled).toBe(false);
    expect(
      spy.mock.calls.some((c) => String(c[0]).includes("Not implemented")),
    ).toBe(false);
    spy.mockRestore();
  });
});

// ── FLEET WALL ─────────────────────────────────────────────────────────────
describe("fleet wall", () => {
  it("renders a card per member from a fleet.update frame; a second frame updates and removes", async () => {
    const es = await boot();
    es.fireOpen();
    await flush();
    expect(connBadge()).toBe("live");

    es.emit(
      "fleet.update",
      JSON.stringify({
        owner: { pid: 100, cwd: "/home/tom/owner" },
        members: [
          member({
            pid: 100,
            cwd: "/home/tom/owner",
            sessionName: "owner-sess",
            slotHeld: true,
          }),
          member({
            pid: 200,
            cwd: "/srv/work",
            sessionFile: "/srv/work/sess.jsonl",
          }),
        ],
      }),
    );
    await flush();
    const cards = document.querySelectorAll("#wall .card[data-pid]");
    expect(cards).toHaveLength(2);
    const c100 = document.querySelector('.card[data-pid="100"]')!;
    expect(c100.textContent).toContain("100");
    expect(c100.textContent).toContain("owner-sess");
    expect(c100.querySelector(".badge.owner")).not.toBeNull();
    expect(c100.querySelector(".state-running")).not.toBeNull();
    const c200 = document.querySelector('.card[data-pid="200"]')!;
    // No sessionName → the card title falls back to the cwd basename.
    expect(c200.querySelector(".card-title")!.textContent).toBe("work");
    expect(c200.querySelector(".state-idle")).not.toBeNull();

    // Second frame: 200 removed, 100 moved + released its slot.
    es.emit(
      "fleet.update",
      JSON.stringify({
        owner: { pid: 100, cwd: "/home/tom/owner" },
        members: [
          member({
            pid: 100,
            cwd: "/home/tom/owner/moved",
            sessionName: "owner-sess",
            slotHeld: false,
          }),
        ],
      }),
    );
    await flush();
    expect(document.querySelector('.card[data-pid="200"]')).toBeNull();
    const c100b = document.querySelector('.card[data-pid="100"]')!;
    expect(c100b.querySelector(".state-idle")).not.toBeNull();
    expect(c100b.querySelector(".state-running")).toBeNull();
  });

  it("renders the lost-prompts section for crashed-queued prompts; removes it once recovered", async () => {
    const es = await boot();
    es.fireOpen();
    await flush();

    es.emit(
      "fleet.update",
      JSON.stringify({
        owner: { pid: 100, cwd: "/home/tom/owner" },
        members: [],
        lostPrompts: [
          {
            pid: 4242,
            sessionFile: "/srv/work/sess.jsonl",
            submittedAt: "2026-01-01T00:00:00.000Z",
            prompt: "fix the build <b>please</b>",
          },
        ],
      }),
    );
    await flush();
    const lost = document.querySelector("#wall .card.lost-prompts");
    expect(lost).not.toBeNull();
    // The prompt text renders verbatim but ESCAPED (no markup injection).
    expect(lost!.querySelector(".lost-prompt-item pre")!.textContent).toBe(
      "fix the build <b>please</b>",
    );
    expect(lost!.querySelector(".lost-prompt-item b")).toBeNull();
    // It is NOT a member card: the pid-keyed wall diff never matches it.
    expect(lost!.querySelector("[data-pid]")).toBeNull();

    // An identical frame is a no-op (signature diff) — one section stays.
    es.emit(
      "fleet.update",
      JSON.stringify({
        owner: { pid: 100, cwd: "/home/tom/owner" },
        members: [],
        lostPrompts: [
          {
            pid: 4242,
            sessionFile: "/srv/work/sess.jsonl",
            submittedAt: "2026-01-01T00:00:00.000Z",
            prompt: "fix the build <b>please</b>",
          },
        ],
      }),
    );
    await flush();
    expect(document.querySelectorAll("#wall .card.lost-prompts")).toHaveLength(
      1,
    );

    // Next frame without lostPrompts (recovered / reaped) → section gone.
    es.emit(
      "fleet.update",
      JSON.stringify({
        owner: { pid: 100, cwd: "/home/tom/owner" },
        members: [],
      }),
    );
    await flush();
    expect(document.querySelector("#wall .card.lost-prompts")).toBeNull();
  });

  it("danger badge renders from snapshot.dangerous, updates with the count, clears when reaped; detail pane too", async () => {
    const es = await boot();
    es.fireOpen();
    await flush();
    const frame = (dangerous: unknown[]) =>
      JSON.stringify({
        owner: { pid: 100, cwd: "/home/tom/owner" },
        members: [member({ pid: 100, sessionName: "owner" })],
        dangerous,
      });
    es.emit(
      "fleet.update",
      frame([
        {
          sessionId: "s-1",
          pid: 100,
          count: 2,
          lastCommand: "rm -rf /",
          lastDecision: "denied",
          lastSeen: "2026-01-01T00:00:00.000Z",
        },
      ]),
    );
    await flush();
    const card = () => document.querySelector('.card[data-pid="100"]')!;
    const badge = () => card().querySelector(".badge.danger");
    expect(badge()).not.toBeNull();
    expect(badge()!.textContent).toBe("\u26a02");
    expect(badge()!.getAttribute("title")).toContain("rm -rf /");
    expect(badge()!.getAttribute("title")).toContain("denied");
    // Detail pane carries the same badge.
    ((card() as any).click as any)();
    await flush();
    expect(
      document.getElementById("detailBadges")!.querySelector(".badge.danger"),
    ).not.toBeNull();
    // A growing count re-renders the card (the badge is in the card sig).
    es.emit(
      "fleet.update",
      frame([
        {
          sessionId: "s-1",
          pid: 100,
          count: 3,
          lastCommand: "dd if=/dev/zero of=/dev/sda",
          lastDecision: "auto-allowed",
          lastSeen: "2026-01-01T00:05:00.000Z",
        },
      ]),
    );
    await flush();
    expect(badge()!.textContent).toBe("\u26a03");
    expect(badge()!.getAttribute("title")).toContain("auto-allowed");
    // Reaped / cleared flags → badge disappears (frame without it).
    es.emit("fleet.update", frame([]));
    await flush();
    expect(badge()).toBeNull();
  });

  it("renders slotDegraded cards: uncounted alone, or running (degraded badge lives in the detail pane)", async () => {
    const es = await boot();
    es.emit(
      "fleet.update",
      JSON.stringify({
        owner: { pid: 100, cwd: "/home/tom/owner" },
        members: [
          member({ pid: 200, slotHeld: false, slotDegraded: true }),
          member({ pid: 300, slotHeld: true, slotDegraded: true }),
          member({ pid: 400, slotHeld: false, slotDegraded: false }),
        ],
      }),
    );
    await flush();
    // degraded only → "uncounted", not running, not idle.
    const c200 = document.querySelector('.card[data-pid="200"]')!;
    expect(c200.querySelector(".state-running")).toBeNull();
    expect(c200.querySelector(".state-idle")).toBeNull();
    expect(c200.querySelector(".state-degraded")!.textContent).toBe(
      "uncounted",
    );
    // BOTH flags → running state on the card (running wins the single state
    // slot; the uncounted marker is a detail-pane badge, tested below).
    const c300 = document.querySelector('.card[data-pid="300"]')!;
    expect(c300.querySelector(".state-running")!.textContent).toBe("running");
    expect(c300.querySelector(".state-idle")).toBeNull();
    // neither → plain idle, no degraded marker.
    const c400 = document.querySelector('.card[data-pid="400"]')!;
    expect(c400.querySelector(".state-idle")).not.toBeNull();
    expect(c400.querySelector(".state-degraded")).toBeNull();
  });

  it("detail badges: running + uncounted when both flags, uncounted alone when degraded only", async () => {
    const es = await boot();
    es.emit(
      "fleet.update",
      JSON.stringify({
        owner: { pid: 100, cwd: "/home/tom/owner" },
        members: [
          member({ pid: 100, sessionName: "owner", slotHeld: true }),
          member({
            pid: 200,
            cwd: "/srv/work",
            slotHeld: false,
            slotDegraded: true,
          }),
          member({
            pid: 300,
            cwd: "/srv/work",
            slotHeld: true,
            slotDegraded: true,
          }),
        ],
      }),
    );
    await flush();
    const badges = () => document.getElementById("detailBadges")!;
    // Both flags → running badge AND the uncounted (degraded) badge.
    ((document.querySelector('.card[data-pid="300"]')! as any).click as any)();
    await flush();
    expect(badges().querySelector(".badge.running")).not.toBeNull();
    expect(badges().querySelector(".badge.degraded")!.textContent).toBe(
      "uncounted",
    );
    expect(badges().querySelector(".badge.idle")).toBeNull();
    // Degraded only → uncounted badge, no running badge.
    ((document.querySelector('.card[data-pid="200"]')! as any).click as any)();
    await flush();
    expect(badges().querySelector(".badge.running")).toBeNull();
    expect(badges().querySelector(".badge.degraded")!.textContent).toBe(
      "uncounted",
    );
    expect(badges().querySelector(".badge.idle")).toBeNull();
  });

  it("escapes hostile member sessionName/cwd — no markup injection (esc.js)", async () => {
    const es = await boot();
    const hostile = "<img src=x onerror=alert(1)>\";'&";
    es.emit(
      "fleet.update",
      JSON.stringify({
        owner: null,
        members: [
          member({
            pid: 31337,
            cwd: '/tmp/evil" id=x',
            sessionName: hostile,
          }),
        ],
      }),
    );
    await flush();
    const card = document.querySelector('.card[data-pid="31337"]')!;
    expect(card).not.toBeNull();
    expect(card.querySelector("img")).toBeNull();
    expect(card.innerHTML).not.toContain("<img");
    // The raw (decoded) name is still displayed as text.
    expect(card.textContent).toContain(hostile);
  });
});

// ── WALL: TAILS, SUBAGENTS, DIAGNOSTICS ─────────────────────────────────────
describe("wall: tails, subagents, diagnostics", () => {
  const frame = (
    es: FakeEventSource,
    members: Record<string, unknown>[],
    owner: Record<string, unknown> | null = null,
  ): void => es.emit("fleet.update", JSON.stringify({ owner, members }));
  const entryFrame = (
    es: FakeEventSource,
    pid: number,
    content: string,
  ): void =>
    es.emit(
      "entry",
      JSON.stringify({
        pid,
        entry: { type: "message", message: { role: "user", content } },
      }),
    );
  const tailPids = (): number[] =>
    fetchCalls
      .filter((c) => opOf(c) === "tail")
      .map((c) => (c.body as Record<string, unknown>).pid as number);
  const untailPids = (): number[] =>
    fetchCalls
      .filter((c) => opOf(c) === "untail")
      .map((c) => (c.body as Record<string, unknown>).pid as number);

  it("subagent members group under their parent card (⌁N sub badge); unknown-parent subagents render standalone", async () => {
    const es = await boot();
    frame(es, [
      member({ pid: 100, sessionName: "parent", slotHeld: true }),
      member({
        pid: 200,
        subagent: true,
        parentPid: 100,
        sessionName: "sub-a",
      }),
      member({
        pid: 300,
        subagent: true,
        parentPid: 100,
        sessionName: "sub-b",
      }),
      // parentPid 999 is not a live member → degrades to a standalone
      // card with a `subagent` badge.
      member({
        pid: 400,
        subagent: true,
        parentPid: 999,
        sessionName: "orphan",
      }),
    ]);
    await flush();
    const cards = document.querySelectorAll("#wall .card[data-pid]");
    expect([...cards].map((c) => ((c as any).dataset as any).pid)).toEqual([
      "100",
      "400",
    ]);
    const c100 = document.querySelector('.card[data-pid="100"]')!;
    expect(c100.querySelector(".badge.subcount")!.textContent).toBe("⌁2 sub");
    expect(c100.querySelector(".badge.subagent")).toBeNull();
    const c400 = document.querySelector('.card[data-pid="400"]')!;
    expect(c400.querySelector(".badge.subagent")).not.toBeNull();
    expect(c400.querySelector(".badge.subcount")).toBeNull();
  });

  it("mini transcript renders only the last ~6 buffered entries", async () => {
    const es = await boot();
    es.fireOpen();
    await flush();
    frame(es, [member({ pid: 200 })]);
    await flush();
    for (let i = 1; i <= 10; i++) entryFrame(es, 200, `line ${i}`);
    await flush();
    const lines = document.querySelectorAll(
      '.card[data-pid="200"] .mini .line',
    );
    expect(lines).toHaveLength(6);
    expect(lines[0].textContent).toBe("you: line 5");
    expect(lines[5].textContent).toBe("you: line 10");
  });

  it("auto-tails a member when it appears and untails it when it is reaped", async () => {
    const es = await boot();
    es.fireOpen();
    await flush();
    frame(es, [member({ pid: 200 }), member({ pid: 300 })]);
    await flush();
    expect(tailPids()).toEqual([200, 300]);
    expect(untailPids()).toEqual([]);

    frame(es, [member({ pid: 200 })]);
    await flush();
    expect(untailPids()).toEqual([300]);
    expect(document.querySelector('.card[data-pid="300"]')).toBeNull();
    expect(document.querySelector('.card[data-pid="200"]')).not.toBeNull();
  });

  it("caps concurrent wall tails at 12 (all cards still render)", async () => {
    const es = await boot();
    es.fireOpen();
    await flush();
    frame(
      es,
      Array.from({ length: 15 }, (_, i) => member({ pid: 100 + i })),
    );
    await flush();
    expect(document.querySelectorAll("#wall .card[data-pid]")).toHaveLength(15);
    expect(tailPids()).toHaveLength(12);
    // Stable ranking: snapshot order breaks the all-inactive tie.
    expect(tailPids()).toEqual([
      100, 101, 102, 103, 104, 105, 106, 107, 108, 109, 110, 111,
    ]);
  });

  it("retails the most-recently-active member and untails the least active when the cap is full; evicted cards keep their last-known state", async () => {
    const es = await boot();
    es.fireOpen();
    await flush();
    frame(
      es,
      Array.from({ length: 15 }, (_, i) => member({ pid: 100 + i })),
    );
    await flush();
    expect(tailPids()).toHaveLength(12);

    // 111 is tailed → gets a live frame; 114 is NOT tailed (cap) → in
    // reality its frame can't arrive, but the ranking treats any entry
    // frame as activity. 114 then outranks every pid with no activity.
    entryFrame(es, 111, "stale line");
    entryFrame(es, 114, "fresh line");
    frame(
      es,
      Array.from({ length: 15 }, (_, i) => member({ pid: 100 + i })),
    );
    await flush();
    // 114 joins the tailed set; 110 (least active of the tailed) is
    // untail'd — 111 keeps its tail (activity beats 110's).
    expect(tailPids()).toContain(114);
    expect(untailPids()).toEqual([110]);
    // Eviction is tail-only: card 110 stays, showing its last-known
    // state (no entries ever → the "…" placeholder).
    const c110 = document.querySelector('.card[data-pid="110"]')!;
    expect(c110).not.toBeNull();
    expect(c110.querySelector(".mini")!.textContent).toBe("…");
    // …and the kept tail still drives its card.
    expect(
      document.querySelector('.card[data-pid="111"] .mini')!.textContent,
    ).toContain("stale line");
  });

  it("an entry frame without an entry payload is ignored (wall buffer untouched)", async () => {
    const es = await boot();
    es.fireOpen();
    await flush();
    frame(es, [member({ pid: 200 })]);
    await flush();
    const card = document.querySelector('.card[data-pid="200"]')!;
    const miniBefore = card.querySelector(".mini")!.innerHTML;
    es.emit("entry", JSON.stringify({ pid: 200 })); // no data.entry
    await flush();
    expect(card.querySelector(".mini")!.innerHTML).toBe(miniBefore);
    // …and a real frame still lands after the malformed one.
    entryFrame(es, 200, "after");
    await flush();
    expect(card.querySelector(".mini")!.textContent).toContain("after");
  });

  it("a repeated identical fleet frame does not rebuild the card DOM (signature skip)", async () => {
    const es = await boot();
    es.fireOpen();
    await flush();
    frame(es, [member({ pid: 200, sessionName: "sess" })]);
    await flush();
    const miniBefore = document.querySelector('.card[data-pid="200"] .mini')!;
    frame(es, [member({ pid: 200, sessionName: "sess" })]);
    await flush();
    // No-op frame → the .mini node survives (innerHTML was NOT rebuilt).
    expect(document.querySelector('.card[data-pid="200"] .mini')).toBe(
      miniBefore,
    );
    // A real change (new sessionName) → rebuild (fresh .mini node).
    frame(es, [member({ pid: 200, sessionName: "renamed" })]);
    await flush();
    expect(document.querySelector('.card[data-pid="200"] .mini')).not.toBe(
      miniBefore,
    );
    expect(
      document.querySelector('.card[data-pid="200"] .card-title')!.textContent,
    ).toBe("renamed");
  });

  it("the focused parent's subagent list skips no-op rebuilds on unrelated entry frames", async () => {
    const es = await boot();
    es.fireOpen();
    await flush();
    frame(es, [
      member({ pid: 100, sessionName: "parent" }),
      member({
        pid: 200,
        subagent: true,
        parentPid: 100,
        sessionName: "sub-a",
      }),
      member({ pid: 300, sessionName: "other" }),
    ]);
    await flush();
    ((document.querySelector('.card[data-pid="100"]')! as any).click as any)();
    await flush();
    const list = document.getElementById("subagentList")!;
    expect(list.classList.contains("hidden")).toBe(false);
    const rowBefore = list.querySelector(".sub-row");
    expect(rowBefore).not.toBeNull();

    // An entry from the UNRELATED member 300 → renderSubagentList is
    // called but nothing it renders changed → no rebuild (same node).
    entryFrame(es, 300, "unrelated");
    await flush();
    expect(list.querySelector(".sub-row")).toBe(rowBefore);

    // …and a frame from the sub itself changes its preview → rebuild.
    es.emit(
      "entry",
      JSON.stringify({
        pid: 200,
        entry: {
          type: "message",
          message: { role: "assistant", content: "sub output" },
        },
      }),
    );
    await flush();
    expect(list.querySelector(".sub-row")).not.toBe(rowBefore);
    expect(list.textContent).toContain("sub output");
  });

  it("dir chips render with the prefix hint", async () => {
    await boot({
      route: (c) =>
        opOf(c) === "children"
          ? {
              status: 200,
              json: {
                ok: true,
                children: [],
                allowedDirs: ["/srv/projects"],
              },
            }
          : defaultRoute(c),
    });
    const es = FakeEventSource.instances[FakeEventSource.instances.length - 1];
    // Chips render on the next fleet frame (renderDirChips runs there).
    es.emit(
      "fleet.update",
      JSON.stringify({ owner: null, members: [member({ pid: 200 })] }),
    );
    await flush();
    const chips = document.querySelectorAll("#dirChips .dir-chip");
    expect(chips).toHaveLength(1);
    expect(chips[0].textContent).toContain("↦");
    expect((chips[0] as any).title as any).toBe(
      "/srv/projects — everything under it is a valid spawn dir",
    );
  });

  it("dead-child cell renders dead (code N), and dead (SIGKILL) when exitSignal is present", async () => {
    await boot({
      route: (c) =>
        opOf(c) === "children"
          ? {
              status: 200,
              json: {
                ok: true,
                // Real `children` op shape (RpcChildRecord): dead records
                // carry exitCode/exitSignal/exited; stderrTail only when
                // non-empty + non-zero exit.
                children: [
                  {
                    id: 1,
                    pid: 901,
                    runtimePid: null,
                    cwd: "/a",
                    sessionFile: null,
                    status: "dead",
                    createdAt: 1,
                    pendingExt: 0,
                    exitCode: 1,
                    exitSignal: null,
                    exited: true,
                  },
                  {
                    id: 2,
                    pid: 902,
                    runtimePid: null,
                    cwd: "/b",
                    sessionFile: null,
                    status: "dead",
                    createdAt: 1,
                    pendingExt: 0,
                    exitCode: null,
                    exitSignal: "SIGKILL",
                    exited: true,
                  },
                  {
                    id: 3,
                    pid: 903,
                    runtimePid: null,
                    cwd: "/c",
                    sessionFile: null,
                    status: "dead",
                    createdAt: 1,
                    pendingExt: 0,
                    exitCode: null,
                    exitSignal: null,
                    exited: true,
                  },
                ],
                allowedDirs: [],
              },
            }
          : defaultRoute(c),
    });
    await flush();
    expect(document.querySelector('tr[data-child="1"]')!.textContent).toContain(
      "dead (code 1)",
    );
    // Signal kill → the signal, not a code.
    const row2 = document.querySelector('tr[data-child="2"]')!;
    expect(row2.textContent).toContain("dead (SIGKILL)");
    expect(row2.textContent).not.toContain("code");
    // Neither field → plain "dead" (legacy owners).
    const row3 = document.querySelector('tr[data-child="3"]')!;
    expect(row3.textContent).toContain("dead");
    expect(row3.textContent).not.toContain("(");
  });

  it("a subagent whose parent is not in the fleet renders a standalone card (subagent badge, no subcount)", async () => {
    const es = await boot();
    // Parent present → the sub is grouped (no card of its own).
    es.emit(
      "fleet.update",
      JSON.stringify({
        owner: null,
        members: [
          member({ pid: 100, sessionName: "parent" }),
          member({
            pid: 200,
            subagent: true,
            parentPid: 100,
            sessionName: "sub-a",
          }),
        ],
      }),
    );
    await flush();
    expect(document.querySelector('.card[data-pid="200"]')).toBeNull();
    // Parent leaves the fleet → the sub degrades to a standalone card.
    // A subagent with NO parentPid at all (unresolvable) takes the same
    // branch.
    es.emit(
      "fleet.update",
      JSON.stringify({
        owner: null,
        members: [
          member({
            pid: 200,
            subagent: true,
            parentPid: 100,
            sessionName: "sub-a",
          }),
          member({ pid: 300, subagent: true, sessionName: "sub-b" }),
        ],
      }),
    );
    await flush();
    const c200 = document.querySelector('.card[data-pid="200"]')!;
    expect(c200).not.toBeNull();
    expect(c200.querySelector(".badge.subagent")).not.toBeNull();
    expect(c200.querySelector(".badge.subcount")).toBeNull();
    const c300 = document.querySelector('.card[data-pid="300"]')!;
    expect(c300).not.toBeNull();
    expect(c300.querySelector(".badge.subagent")).not.toBeNull();
    expect(c300.querySelector(".badge.subcount")).toBeNull();
  });

  it("a same-id entry frame (same-path rewrite) does not duplicate the mini line", async () => {
    const es = await boot();
    es.fireOpen();
    await flush();
    es.emit(
      "fleet.update",
      JSON.stringify({ owner: null, members: [member({ pid: 200 })] }),
    );
    await flush();
    const withId = (id: string, content: string): void =>
      es.emit(
        "entry",
        JSON.stringify({
          pid: 200,
          entry: {
            id,
            type: "message",
            message: { role: "user", content },
          },
        }),
      );
    withId("e1", "v1");
    await flush();
    withId("e2", "v2");
    await flush();
    let lines = document.querySelectorAll('.card[data-pid="200"] .mini .line');
    expect([...lines].map((l) => l.textContent)).toEqual([
      "you: v1",
      "you: v2",
    ]);
    // A same-path session-file rewrite re-sends e1 (updated content):
    // the per-pid buffer de-dupes by id — e1 is REPLACED IN PLACE (order
    // preserved, e2 kept), no duplicate line.
    withId("e1", "v1-rewritten");
    await flush();
    lines = document.querySelectorAll('.card[data-pid="200"] .mini .line');
    expect([...lines].map((l) => l.textContent)).toEqual([
      "you: v1-rewritten",
      "you: v2",
    ]);
  });
});

// ── OP BUTTONS (member pane) ───────────────────────────────────────────────
describe("op buttons (member pane)", () => {
  async function openTuiMember(pid = 200): Promise<void> {
    const es = await boot();
    es.emit(
      "fleet.update",
      JSON.stringify({
        owner: { pid: 100, cwd: "/home/tom/owner" },
        members: [
          member({ pid: 100, sessionName: "owner", slotHeld: true }),
          member({ pid, cwd: "/srv/work" }),
        ],
      }),
    );
    await flush();
    (
      (document.querySelector(`.card[data-pid="${pid}"]`)! as any).click as any
    )();
    await flush();
    // TUI member pane: attached-terminal controls + send composer.
    expect(document.querySelector('[data-tctl="abort"]')).not.toBeNull();
    expect(
      document.getElementById("composer")!.classList.contains("hidden"),
    ).toBe(false);
  }

  it("web-rpc member pane: transcript only — no TUI controls, no composer (the child_* ops own it)", async () => {
    const es = await boot();
    es.emit(
      "fleet.update",
      JSON.stringify({
        owner: { pid: 100, cwd: "/home/tom/owner" },
        members: [
          member({ pid: 100, sessionName: "owner", slotHeld: true }),
          member({ pid: 300, cwd: "/srv/child", mode: "web-rpc" }),
        ],
      }),
    );
    await flush();
    ((document.querySelector(`.card[data-pid="300"]`)! as any).click as any)();
    await flush();
    // The pane opens with the web-rpc badge + the drive-from-the-table
    // notice (the transcript/tail is still the useful part) …
    expect(document.getElementById("detailBadges")!.textContent).toContain(
      "web-rpc",
    );
    expect(document.getElementById("memberNotice")!.textContent).toContain(
      "Web-UI children table",
    );
    // … and, unlike a TUI member, the TUI controls and composer are NOT
    // rendered (they would only resolve into the server's
    // "web-rpc children use the child_* ops" 400s).
    expect(document.querySelector('[data-tctl="abort"]')).toBeNull();
    expect(document.querySelector('[data-tctl="compact"]')).toBeNull();
    expect(
      document.getElementById("composer")!.classList.contains("hidden"),
    ).toBe(true);
  });

  it("Stop posts {op:'abort', pid} to /api/ops and toasts success", async () => {
    await openTuiMember(200);
    document.querySelector<HTMLButtonElement>('[data-tctl="abort"]')!.click();
    await flush();
    const call = fetchCalls.find((c) => opOf(c) === "abort")!;
    expect(call.url).toBe("/api/ops");
    expect(call.method).toBe("POST");
    expect(call.body).toEqual({ op: "abort", pid: 200 });
    expect(document.getElementById("toast")!.textContent).toBe("abort sent");
  });

  it("Compact posts {op:'compact', pid} (prompt cancelled → no customInstructions)", async () => {
    await openTuiMember(200);
    document.querySelector<HTMLButtonElement>('[data-tctl="compact"]')!.click();
    await flush();
    const call = fetchCalls.find((c) => opOf(c) === "compact")!;
    expect(call.url).toBe("/api/ops");
    expect(call.method).toBe("POST");
    expect(call.body).toEqual({ op: "compact", pid: 200 });
    expect("customInstructions" in (call.body as Record<string, unknown>)).toBe(
      false,
    );
  });

  it("an error response (queue full) renders app.js's error path (toast)", async () => {
    await openTuiMember(200);
    fetchRoute = (c) =>
      opOf(c) === "abort"
        ? {
            status: 200,
            json: { ok: false, error: "member ops queue is full" },
          }
        : defaultRoute(c);
    document.querySelector<HTMLButtonElement>('[data-tctl="abort"]')!.click();
    await flush();
    expect(document.getElementById("toast")!.textContent).toBe(
      "member ops queue is full",
    );
  });

  it("composer posts {op:'send', pid, text}; slash is refused; errors land in #composerError", async () => {
    await openTuiMember(200);
    const input =
      document.querySelector<HTMLTextAreaElement>("#composerInput")!;
    const send = () =>
      document.querySelector<HTMLButtonElement>("#sendBtn")!.click();

    input.value = "do the thing";
    send();
    await flush();
    const call = fetchCalls.find((c) => opOf(c) === "send")!;
    expect(call.url).toBe("/api/ops");
    expect(call.method).toBe("POST");
    expect(call.body).toEqual({ op: "send", pid: 200, text: "do the thing" });
    expect(input.value).toBe("");

    // Slash commands are terminal-only for attached TUI members.
    input.value = "/compact";
    send();
    await flush();
    expect(fetchCalls.filter((c) => opOf(c) === "send")).toHaveLength(1);
    expect(document.getElementById("composerError")!.textContent).toContain(
      "can't be sent from the web UI",
    );

    // Error path: a rejected send shows the error and keeps the text.
    input.value = "again";
    fetchRoute = (c) =>
      opOf(c) === "send"
        ? {
            status: 200,
            json: { ok: false, error: "member ops queue is full" },
          }
        : defaultRoute(c);
    send();
    await flush();
    expect(document.getElementById("composerError")!.textContent).toBe(
      "member ops queue is full",
    );
    expect(input.value).toBe("again");
  });
});

// ── OP BUTTONS (child pane) ────────────────────────────────────────────────
describe("op buttons (child pane)", () => {
  async function openChildPane(id = 7): Promise<void> {
    await boot({
      route: (c) =>
        opOf(c) === "children"
          ? {
              status: 200,
              json: {
                ok: true,
                children: [
                  {
                    id,
                    pid: 900 + id,
                    cwd: "/srv/child",
                    sessionFile: null,
                    status: "ready",
                    pendingExt: 0,
                  },
                ],
                allowedDirs: [],
              },
            }
          : defaultRoute(c),
    });
    await flush();
    const row = document.querySelector(`tr[data-child="${id}"]`);
    expect(row).not.toBeNull();
    expect(row!.textContent).toContain(`pid ${900 + id}`);
    ((row! as any).click as any)();
    await flush();
    expect(document.getElementById("controls")!.textContent).toContain(
      `Child ${id}`,
    );
  }

  it("Stop posts {op:'child_abort', id}; an error toasts via app.js's error path", async () => {
    await openChildPane(7);
    document.querySelector<HTMLButtonElement>('[data-cctl="stop"]')!.click();
    await flush();
    const call = fetchCalls.find((c) => opOf(c) === "child_abort")!;
    expect(call.url).toBe("/api/ops");
    expect(call.method).toBe("POST");
    expect(call.body).toEqual({ op: "child_abort", id: 7 });

    fetchRoute = (c) =>
      opOf(c) === "child_abort"
        ? {
            status: 200,
            json: { ok: false, error: "child queue full (token mismatch?)" },
          }
        : defaultRoute(c);
    document.querySelector<HTMLButtonElement>('[data-cctl="stop"]')!.click();
    await flush();
    expect(document.getElementById("toast")!.textContent).toBe(
      "child queue full (token mismatch?)",
    );
    // Tear down the pane (also clears the poll intervals).
    document.querySelector<HTMLAnchorElement>("#closeDetail")!.click();
    await flush();
  });
});

// ── SSE RECONNECT ──────────────────────────────────────────────────────────
describe("SSE reconnect", () => {
  it("re-opens the stream with a FRESH ticket after a disconnect error", async () => {
    const es1 = await boot();
    expect(FakeEventSource.instances).toHaveLength(1);
    expect(es1.url).toMatch(/^\/events\?ticket=/);
    es1.fireOpen();
    await flush();
    expect(connBadge()).toBe("live");

    es1.fail();
    await flush();
    expect(es1.readyState).toBe(FakeEventSource.CLOSED);
    expect(FakeEventSource.instances).toHaveLength(2);
    const es2 = FakeEventSource.instances[1];
    expect(es2.url).toMatch(/^\/events\?ticket=/);
    expect(es2.url).not.toBe(es1.url); // one-shot ticket: re-minted
    expect(connBadge()).toBe("reconnecting…");

    es2.fireOpen();
    await flush();
    expect(connBadge()).toBe("live");
  });

  it("backs off one 2500 ms beat when the server is unreachable, then reconnects", async () => {
    await boot({
      route: () => {
        throw new Error("connect ECONNREFUSED");
      },
    });
    const mints = () =>
      fetchCalls.filter((c) => opOf(c) === "stream_ticket").length;
    expect(mints()).toBe(1);
    expect(FakeEventSource.instances).toHaveLength(0);

    vi.advanceTimersByTime(2500);
    await flush();
    expect(mints()).toBe(2); // retried on the beat, still down

    fetchRoute = defaultRoute; // server back up
    vi.advanceTimersByTime(2500);
    await flush();
    expect(mints()).toBe(3);
    expect(FakeEventSource.instances).toHaveLength(1);
  });
});

// ── ADAPTIVE POLL (document.hidden × sseConnected) ─────────────────────────
describe("adaptive children poll", () => {
  it("skips while hidden with SSE live; still polls while hidden with SSE down; polls when visible", async () => {
    const es = await boot();
    es.fireOpen();
    await flush();
    const polls = () => fetchCalls.filter((c) => opOf(c) === "children").length;
    expect(polls()).toBe(2); // initial fetch + one on "open"

    docHidden = true;
    vi.advanceTimersByTime(2500);
    await flush();
    expect(polls()).toBe(2); // hidden + SSE live → tick skipped

    es.fail(); // SSE down; reconnect in flight (new ES still CONNECTING)
    await flush();
    expect(FakeEventSource.instances[1].readyState).toBe(
      FakeEventSource.CONNECTING,
    );
    vi.advanceTimersByTime(2500);
    await flush();
    expect(polls()).toBe(3); // hidden + SSE down → poll is the fallback

    docHidden = false;
    FakeEventSource.instances[1].fireOpen();
    await flush();
    expect(polls()).toBe(4); // "open" re-fetches children
    vi.advanceTimersByTime(2500);
    await flush();
    expect(polls()).toBe(5); // visible → poll runs even with SSE live
  });
});

// ── ESC.JS INTEGRATION ─────────────────────────────────────────────────────
describe("esc.js integration", () => {
  it("is exposed on window before app.js runs and escapes the specials", async () => {
    await boot();
    expect(typeof (window as unknown as { esc?: unknown }).esc).toBe(
      "function",
    );
    const esc = (window as unknown as { esc: (s: string) => string }).esc;
    expect(esc('<a b="c">&\'')).toBe("&lt;a b=&quot;c&quot;&gt;&amp;&#39;");
  });
});

// ── ESC KEY LAYERING ─────────────────────────────────────────────────────────
describe("Esc key layering", () => {
  const esc = (): void =>
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    ) as any;
  const overlay = (): HTMLElement => document.getElementById("focusOverlay")!;
  const dialog = (): HTMLElement => document.getElementById("spawnDialog")!;

  async function wallWithOpenPane(): Promise<void> {
    const es = await boot();
    es.emit(
      "fleet.update",
      JSON.stringify({
        owner: { pid: 100, cwd: "/home/tom/owner" },
        members: [
          member({ pid: 100, sessionName: "owner", slotHeld: true }),
          member({ pid: 200, cwd: "/srv/work" }),
        ],
      }),
    );
    await flush();
    ((document.querySelector('.card[data-pid="200"]')! as any).click as any)();
    await flush();
    expect(overlay().classList.contains("hidden")).toBe(false);
  }

  it("Esc in the focus overlay returns to the wall (not the launcher)", async () => {
    await wallWithOpenPane();
    esc();
    await flush();
    // Back to the wall: overlay gone, cards visible — and the spawn dialog
    // (the "launcher") was never opened.
    expect(overlay().classList.contains("hidden")).toBe(true);
    expect(document.querySelectorAll("#wall .card[data-pid]")).toHaveLength(2);
    expect(dialog().classList.contains("hidden")).toBe(true);
  });

  it("Esc on the wall with the spawn dialog open closes the dialog, not the wall", async () => {
    await wallWithOpenPane();
    esc(); // overlay → wall
    await flush();
    document.getElementById("newSessionBtn")!.click();
    await flush();
    expect(dialog().classList.contains("hidden")).toBe(false);
    esc();
    await flush();
    expect(dialog().classList.contains("hidden")).toBe(true);
    // The wall itself is the base view — it survives.
    expect(document.querySelectorAll("#wall .card[data-pid]")).toHaveLength(2);
    expect(overlay().classList.contains("hidden")).toBe(true);
  });
});

// ── NESTED SUBAGENT FOCUS ───────────────────────────────────────────────────
describe("nested subagent focus", () => {
  it("focusing a subagent under a parent, Esc returns to the PARENT screen (not the wall)", async () => {
    const es = await boot();
    es.emit(
      "fleet.update",
      JSON.stringify({
        owner: { pid: 100, cwd: "/home/tom/owner" },
        members: [
          member({ pid: 100, sessionName: "parent", slotHeld: true }),
          member({
            pid: 200,
            subagent: true,
            parentPid: 100,
            sessionName: "sub-a",
          }),
        ],
      }),
    );
    await flush();
    // Open the parent screen; its subagent list shows sub-a.
    ((document.querySelector('.card[data-pid="100"]')! as any).click as any)();
    await flush();
    const overlay = document.getElementById("focusOverlay")!;
    const subagentList = document.getElementById("subagentList")!;
    expect(overlay.classList.contains("hidden")).toBe(false);
    expect(subagentList.classList.contains("hidden")).toBe(false);
    // Click the subagent row → nested focus on the sub.
    ((document.querySelector(".sub-row")! as any).click as any)();
    await flush();
    expect(document.getElementById("detailTitle")!.textContent).toContain(
      "200",
    );
    // Esc → back to the PARENT screen (overlay still open, sub list back).
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    await flush();
    expect(overlay.classList.contains("hidden")).toBe(false);
    expect(document.getElementById("detailTitle")!.textContent).toContain(
      "100",
    );
    expect(subagentList.classList.contains("hidden")).toBe(false);
    // A second Esc → the wall.
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    await flush();
    expect(overlay.classList.contains("hidden")).toBe(true);
  });
});

// ── SLASH DROP-DOWN ─────────────────────────────────────────────────────────
describe("slash drop-down", () => {
  const SLASH_ROUTE = (c: FetchCall): Canned =>
    opOf(c) === "owner_commands"
      ? {
          status: 200,
          json: {
            ok: true,
            commands: [
              {
                name: "compact",
                drivable: "control",
                description: "compact the context",
              },
              {
                name: "stop",
                drivable: "control",
                description: "stop the run",
              },
              {
                name: "new",
                drivable: "terminal",
                description: "new session (terminal)",
              },
            ],
          },
        }
      : defaultRoute(c);
  const key = (k: string): void =>
    document
      .getElementById("slashSearch")!
      .dispatchEvent(
        new KeyboardEvent("keydown", { key: k, bubbles: true }),
      ) as any;

  async function openOwnerPane(): Promise<void> {
    const es = await boot({ route: SLASH_ROUTE });
    es.emit(
      "fleet.update",
      JSON.stringify({
        owner: { pid: 100, cwd: "/home/tom/owner" },
        members: [member({ pid: 100, sessionName: "owner", slotHeld: true })],
      }),
    );
    await flush();
    ((document.querySelector('.card[data-pid="100"]')! as any).click as any)();
    await flush();
    expect(
      document.getElementById("slashWrap")!.classList.contains("hidden"),
    ).toBe(false);
  }

  it("opens, filters, ArrowUp/ArrowDown navigates, Enter dispatches the selected command", async () => {
    await openOwnerPane();
    const panel = document.getElementById("slashPanel")!;
    document.getElementById("slashBtn")!.click();
    await flush();
    expect(panel.classList.contains("hidden")).toBe(false);
    const items = () => panel.querySelectorAll(".slash-item");
    expect(items()).toHaveLength(3);
    expect(items()[0].classList.contains("active")).toBe(true);

    // Filter narrows the list (control-first ordering preserved).
    const search = document.getElementById("slashSearch")!;
    (search as any).value = "sto";
    search.dispatchEvent(new Event("input"));
    await flush();
    expect(items()).toHaveLength(1);
    expect(items()[0].textContent).toContain("/stop");

    // Reset the filter; ArrowDown/ArrowUp move the active row.
    (search as any).value = "";
    search.dispatchEvent(new Event("input"));
    await flush();
    expect(items()).toHaveLength(3);
    key("ArrowDown");
    await flush();
    expect(items()[1].classList.contains("active")).toBe(true);
    key("ArrowUp");
    await flush();
    expect(items()[0].classList.contains("active")).toBe(true);

    // Enter dispatches the selected (active) command: /stop → owner stop.
    key("ArrowDown");
    await flush();
    key("Enter");
    await flush();
    const call = fetchCalls.find((c) => opOf(c) === "owner_control");
    expect(call).toBeDefined();
    expect((call!.body as Record<string, unknown>).name).toBe("stop");
    expect(panel.classList.contains("hidden")).toBe(true);
  });

  it("Enter on a terminal-only command toasts and dispatches nothing", async () => {
    await openOwnerPane();
    document.getElementById("slashBtn")!.click();
    await flush();
    const search = document.getElementById("slashSearch")!;
    (search as any).value = "new";
    search.dispatchEvent(new Event("input"));
    await flush();
    key("Enter");
    await flush();
    expect(document.getElementById("toast")!.textContent).toContain(
      "terminal-only",
    );
    expect(fetchCalls.filter((c) => opOf(c) === "owner_control")).toHaveLength(
      0,
    );
  });

  it("Rename posts {op:'owner_control', name:'rename', sessionName} — the new name gets its OWN field", async () => {
    // Wire contract, client half (server half: server.test.ts "rename
    // control forwards body.sessionName"). server.mjs's owner_control
    // switch consumes `name` as the DISCRIMINATOR and reads the new name
    // from body.sessionName — the original client sent the name in a
    // second `name` key, which overwrote "rename" and killed every rename
    // as "unknown control". If this ever fails, the wire changed on one
    // side: fix the client, or update server.mjs AND its test together.
    await openOwnerPane();
    vi.stubGlobal("prompt", () => "  new-name  "); // boot() stubbed null (cancel)
    document.querySelector<HTMLButtonElement>('[data-ctl="rename"]')!.click();
    await flush();
    const call = fetchCalls.find((c) => opOf(c) === "owner_control")!;
    expect(call.url).toBe("/api/ops");
    expect(call.body).toEqual({
      op: "owner_control",
      name: "rename",
      sessionName: "new-name", // trimmed by app.js's ownerAction
    });
  });

  it("spawn dialog: typing a dir clears the select; picking the select clears the input (and re-loads resume sessions)", async () => {
    await boot({
      route: (c) =>
        opOf(c) === "dirs"
          ? { status: 200, json: { ok: true, dirs: ["/srv/projects"] } }
          : defaultRoute(c),
    });
    await flush();
    document.getElementById("newSessionBtn")!.click();
    await flush();
    const dialog = document.getElementById("spawnDialog")!;
    expect(dialog.classList.contains("hidden")).toBe(false);
    const sel = document.getElementById("spawnDir") as HTMLSelectElement;
    const input = document.getElementById("spawnDirCustom") as HTMLInputElement;
    // Picking the select clears the typed path (mutual exclusivity).
    input.value = "/srv/typed";
    input.dispatchEvent(new Event("input"));
    await flush();
    sel.value = "/srv/projects";
    sel.dispatchEvent(new Event("change"));
    await flush();
    expect(input.value).toBe("");
    // …and the debounced resume picker fires for the effective cwd.
    vi.advanceTimersByTime(150);
    await flush();
    const sessions = fetchCalls.filter((c) => opOf(c) === "sessions");
    expect(sessions.length).toBeGreaterThan(0);
    expect(
      (sessions[sessions.length - 1].body as Record<string, unknown>).cwd,
    ).toBe("/srv/projects");
    // Typing a dir clears the select.
    input.value = "/srv/projects/sub";
    input.dispatchEvent(new Event("input"));
    await flush();
    expect(sel.value).toBe("");
  });
});

// ── CHILDREN TABLE: SIG SKIP + DETAILS PRESERVATION ────────────────────────
describe("children table no-op poll", () => {
  const DEAD_CHILD_ROUTE = (c: FetchCall): Canned =>
    opOf(c) === "children"
      ? {
          status: 200,
          json: {
            ok: true,
            children: [
              {
                id: 1,
                pid: 901,
                runtimePid: null,
                cwd: "/a",
                sessionFile: null,
                status: "dead",
                createdAt: 1,
                pendingExt: 0,
                exitCode: 1,
                exitSignal: null,
                exited: true,
                stderrTail: "boom\nsecond line",
              },
            ],
            allowedDirs: [],
          },
        }
      : defaultRoute(c);

  it("an unchanged poll does not rebuild the row and keeps an expanded stderr <details> open", async () => {
    await boot({ route: DEAD_CHILD_ROUTE });
    await flush();
    const row = document.querySelector('tr[data-child="1"]')!;
    expect(row).not.toBeNull();
    const details = row.querySelector("details.stderr-tail")!;
    (details as any).open = true; // the user expanded "why did the spawn die"
    // Next 2.5 s poll with UNCHANGED data → signature skip.
    vi.advanceTimersByTime(2500);
    await flush();
    expect(document.querySelector('tr[data-child="1"]')).toBe(row); // not rebuilt
    expect(
      (document.querySelector('tr[data-child="1"] details.stderr-tail')! as any)
        .open as any,
    ).toBe(true); // still open
  });

  it("a CHANGED poll rebuilds the table but re-applies the open <details>", async () => {
    let stderr = "boom\nsecond line";
    const route = (c: FetchCall): Canned =>
      opOf(c) === "children"
        ? {
            status: 200,
            json: {
              ok: true,
              children: [
                {
                  id: 1,
                  pid: 901,
                  runtimePid: null,
                  cwd: "/a",
                  sessionFile: null,
                  status: "dead",
                  createdAt: 1,
                  pendingExt: 0,
                  exitCode: 1,
                  exitSignal: null,
                  exited: true,
                  stderrTail: stderr,
                },
              ],
              allowedDirs: [],
            },
          }
        : defaultRoute(c);
    await boot({ route });
    await flush();
    const details = document.querySelector("details.stderr-tail")!;
    (details as any).open = true;
    // Data changes (stderr tail grows) → the signature changes → rebuild.
    stderr = "boom\nsecond line\nthird line";
    vi.advanceTimersByTime(2500);
    await flush();
    const rebuilt = document.querySelector('tr[data-child="1"]')!;
    expect(
      (rebuilt.querySelector("details.stderr-tail")! as any).open as any,
    ).toBe(true);
    expect(rebuilt.textContent).toContain("third line");
  });
});

// ── SSE NON-401 TICKET RETRY ───────────────────────────────────────────────
describe("SSE non-401 ticket retry", () => {
  it("a 500 on stream_ticket schedules a backoff retry and re-creates the EventSource", async () => {
    await boot({
      route: (c) =>
        opOf(c) === "stream_ticket"
          ? { status: 500, json: { ok: false, error: "ticket mint failed" } }
          : defaultRoute(c),
    });
    const mints = () =>
      fetchCalls.filter((c) => opOf(c) === "stream_ticket").length;
    expect(mints()).toBe(1);
    expect(FakeEventSource.instances).toHaveLength(0); // stream dead

    // Base backoff beat (2500 ms): the ticket is re-minted…
    vi.advanceTimersByTime(2500);
    await flush();
    expect(mints()).toBe(2);
    // …still failing → next delay doubled to 5000 ms. Server recovers:
    fetchRoute = defaultRoute;
    vi.advanceTimersByTime(5000);
    await flush();
    expect(mints()).toBe(3);
    expect(FakeEventSource.instances).toHaveLength(1); // EventSource re-created
  });

  it("a 429 (ticket cap) behaves the same: retried with backoff, not fatal", async () => {
    await boot({
      route: (c) =>
        opOf(c) === "stream_ticket"
          ? { status: 429, json: { ok: false, error: "too many tickets" } }
          : defaultRoute(c),
    });
    const mints = () =>
      fetchCalls.filter((c) => opOf(c) === "stream_ticket").length;
    expect(mints()).toBe(1);
    vi.advanceTimersByTime(2500);
    await flush();
    expect(mints()).toBe(2); // retried — the wall does not freeze forever
  });

  it("a 401 still takes the re-login path (auth prompt, NO backoff retry)", async () => {
    await boot({
      route: (c) =>
        opOf(c) === "stream_ticket"
          ? { status: 401, json: { ok: false, error: "password required" } }
          : defaultRoute(c),
    });
    const mints = () =>
      fetchCalls.filter((c) => opOf(c) === "stream_ticket").length;
    expect(document.getElementById("authOverlay")).not.toBeNull();
    // Even well past the base beat: no ticket re-mint (the prompt's
    // location.reload() is the recovery, not a retry loop).
    vi.advanceTimersByTime(60000);
    await flush();
    expect(mints()).toBe(1);
  });
});

// ── TAIL-CAP HYSTERESIS ────────────────────────────────────────────────────
describe("tail-cap hysteresis", () => {
  const frame = (
    es: FakeEventSource,
    members: Record<string, unknown>[],
  ): void => es.emit("fleet.update", JSON.stringify({ owner: null, members }));
  const entryFrame = (es: FakeEventSource, pid: number): void =>
    es.emit(
      "entry",
      JSON.stringify({
        pid,
        entry: { type: "message", message: { role: "user", content: "x" } },
      }),
    );
  const tailPids = (): number[] =>
    fetchCalls
      .filter((c) => opOf(c) === "tail")
      .map((c) => (c.body as Record<string, unknown>).pid as number);
  const untailPids = (): number[] =>
    fetchCalls
      .filter((c) => opOf(c) === "untail")
      .map((c) => (c.body as Record<string, unknown>).pid as number);

  it("two members oscillating around the cap boundary converge once, then stop churning", async () => {
    const es = await boot();
    es.fireOpen();
    await flush();
    // 13 members → 12 tailed (100..111); 112 sits untailed at the
    // boundary, one rank behind tailed 111 — the thrash scenario: two
    // members trading rank 12 ↔ 13.
    const members13 = Array.from({ length: 13 }, (_, i) =>
      member({ pid: 100 + i }),
    );
    frame(es, members13);
    await flush();
    expect(tailPids()).toEqual([
      100, 101, 102, 103, 104, 105, 106, 107, 108, 109, 110, 111,
    ]);
    expect(untailPids()).toEqual([]);

    // Oscillate the boundary pair: 112 (untailed) ↔ 111 (tailed) each take
    // a turn being the most active member.
    const untailsBefore = untailPids().length;
    for (const pid of [112, 111, 112, 111, 112, 111, 112]) {
      entryFrame(es, pid);
      frame(es, members13);
      await flush();
    }
    // Convergence: at most ONE untail per oscillating member (111 is
    // evicted when 112 first qualifies, 110 when 111 comes back) — NOT one
    // untail+tail per poll. From the third tick on the tail set is stable.
    expect(untailPids()).toHaveLength(untailsBefore + 2);
    expect(new Set(untailPids())).toEqual(new Set([111, 110]));
    // The tail set now holds the boundary pair plus the static core, and
    // the hard cap (12) is preserved. (Current set = reduce tail/untail
    // POSTs in call order — a pid untail'd then re-tail'd stays in.)
    const tailed = new Set<number>();
    for (const c of fetchCalls) {
      const op = opOf(c);
      const pid = (c.body as Record<string, unknown>).pid as number;
      if (op === "tail") tailed.add(pid);
      if (op === "untail") tailed.delete(pid);
    }
    expect(tailed.size).toBe(12); // cap preserved (12 + focused pane; none focused here)
    expect(tailed.has(111) && tailed.has(112)).toBe(true);
    // …and one more full oscillation produces ZERO new tail/untail POSTs
    // (the "flap" the hysteresis rule exists to kill).
    const tailsAfter = tailPids().length;
    const untailsAfter = untailPids().length;
    entryFrame(es, 112);
    frame(es, members13);
    await flush();
    entryFrame(es, 111);
    frame(es, members13);
    await flush();
    expect(tailPids()).toHaveLength(tailsAfter);
    expect(untailPids()).toHaveLength(untailsAfter);
  });
});

// ── DEAD-CHILD SPAWN GUARD ─────────────────────────────────────────────────
describe("dead-child spawn guard", () => {
  it("selecting a dead child does not open a pane; a live child still does", async () => {
    await boot({
      route: (c) =>
        opOf(c) === "children"
          ? {
              status: 200,
              json: {
                ok: true,
                children: [
                  {
                    id: 1,
                    pid: 901,
                    runtimePid: null,
                    cwd: "/a",
                    sessionFile: null,
                    status: "dead",
                    createdAt: 1,
                    pendingExt: 0,
                    exitCode: 3,
                    exitSignal: null,
                    exited: true,
                  },
                  {
                    id: 2,
                    pid: 902,
                    runtimePid: null,
                    cwd: "/b",
                    sessionFile: null,
                    status: "ready",
                    createdAt: 1,
                    pendingExt: 0,
                  },
                ],
                allowedDirs: [],
              },
            }
          : defaultRoute(c),
    });
    await flush();
    const overlay = document.getElementById("focusOverlay")!;
    // Dead row: visible "dead (code 3)" hint + dead-row affordance, and a
    // click is a NO-OP (no pane for a dead child).
    const deadRow = document.querySelector('tr[data-child="1"]')!;
    expect(deadRow.classList.contains("dead-row")).toBe(true);
    expect(deadRow.textContent).toContain("dead (code 3)");
    ((deadRow as any).click as any)();
    await flush();
    expect(overlay.classList.contains("hidden")).toBe(true); // pane did NOT open
    // Live row: still a pane action.
    ((document.querySelector('tr[data-child="2"]')! as any).click as any)();
    await flush();
    expect(overlay.classList.contains("hidden")).toBe(false);
    expect(document.getElementById("controls")!.textContent).toContain(
      "Child 2",
    );
  });

  it("doSpawn does not open a pane for a child that dies in its refresh window (dead hint instead)", async () => {
    await boot({
      route: (c) => {
        const op = opOf(c);
        if (op === "child_spawn")
          return {
            status: 200,
            json: { ok: true, id: 1, pid: 901, sessionFile: null },
          };
        if (op === "children")
          return {
            status: 200,
            json: {
              ok: true,
              children: [
                {
                  id: 1,
                  pid: 901,
                  runtimePid: null,
                  cwd: "/srv/child",
                  sessionFile: null,
                  status: "dead",
                  createdAt: 1,
                  pendingExt: 0,
                  exitCode: 3,
                  exitSignal: null,
                  exited: true,
                },
              ],
              allowedDirs: ["/srv/child"],
            },
          };
        return defaultRoute(c);
      },
    });
    await flush();
    // Spawn into a typed dir (allowlisted via the children op's allowedDirs).
    (document.getElementById("spawnDirCustom") as HTMLInputElement).value =
      "/srv/child";
    document.getElementById("spawnBtn")!.click();
    await flush(); // spawn op + first children refresh
    // The ~400 ms pane-open beat: the child is dead by now → the row's
    // dead hint, no pane, no child-pane polling.
    vi.advanceTimersByTime(400);
    await flush();
    const overlay = document.getElementById("focusOverlay")!;
    expect(overlay.classList.contains("hidden")).toBe(true); // pane did NOT open
    expect(document.getElementById("toast")!.textContent).toContain(
      "dead (code 3)",
    );
    expect(
      fetchCalls.filter((c) => opOf(c) === "child_get_entries"),
    ).toHaveLength(0);
  });
});

// ── RENDERMINI SIGNATURE SKIP ──────────────────────────────────────────────
describe("renderMini signature skip", () => {
  it("an entry that does not change the visible mini lines keeps .line node identity", async () => {
    const es = await boot();
    es.fireOpen();
    await flush();
    es.emit(
      "fleet.update",
      JSON.stringify({ owner: null, members: [member({ pid: 200 })] }),
    );
    await flush();
    es.emit(
      "entry",
      JSON.stringify({
        pid: 200,
        entry: { type: "message", message: { role: "user", content: "hello" } },
      }),
    );
    await flush();
    const lineBefore = document.querySelector(
      '.card[data-pid="200"] .mini .line',
    )!;
    expect(lineBefore.textContent).toBe("you: hello");
    // A non-message entry type renders no mini line → renderMini is
    // called but the visible lines are unchanged → no-op skip.
    es.emit(
      "entry",
      JSON.stringify({ pid: 200, entry: { type: "noise", foo: 1 } }),
    );
    await flush();
    expect(document.querySelector('.card[data-pid="200"] .mini .line')).toBe(
      lineBefore,
    ); // SAME node — not rebuilt
    // …and a real message still re-renders (fresh nodes).
    es.emit(
      "entry",
      JSON.stringify({
        pid: 200,
        entry: { type: "message", message: { role: "user", content: "again" } },
      }),
    );
    await flush();
    const lines = () =>
      document.querySelectorAll('.card[data-pid="200"] .mini .line');
    expect(lines()).toHaveLength(2); // "hello" + "again" both visible
    expect(lines()[0]).not.toBe(lineBefore); // rebuilt — fresh nodes
    expect(lines()[1].textContent).toBe("you: again");
  });
});

// ── TRUST-MODEL BANNER (no-password dashboard) ─────────────────────────────
describe("trust-model banner", () => {
  const banner = (): HTMLElement => document.getElementById("trustBanner")!;

  it("is visible on a fresh tab when no password is in use", async () => {
    await boot();
    expect(banner().classList.contains("hidden")).toBe(false);
    expect(banner().textContent).toContain(
      "Dashboard is not password-protected",
    );
  });

  it("is hidden after dismiss, and a later fleet frame does not re-show it", async () => {
    await boot();
    expect(banner().classList.contains("hidden")).toBe(false);
    document.getElementById("trustBannerClose")!.click();
    expect(banner().classList.contains("hidden")).toBe(true);
    const es = FakeEventSource.instances[FakeEventSource.instances.length - 1];
    es.emit(
      "fleet.update",
      JSON.stringify({ owner: null, members: [member({ pid: 200 })] }),
    );
    await flush();
    expect(banner().classList.contains("hidden")).toBe(true);
  });

  it("is hidden when a password is in use (server reports passwordSet)", async () => {
    await boot({
      route: (c) =>
        opOf(c) === "stream_ticket"
          ? {
              status: 200,
              json: { ok: true, ticket: "t-1", passwordSet: true },
            }
          : defaultRoute(c),
    });
    expect(banner().classList.contains("hidden")).toBe(true);
  });

  it("is hidden once a 401 proves the server HAS a password set", async () => {
    await boot({
      route: (c) =>
        opOf(c) === "stream_ticket"
          ? { status: 401, json: { ok: false, error: "password required" } }
          : defaultRoute(c),
    });
    // The auth prompt owns the 401; the banner must be gone too.
    expect(document.getElementById("authOverlay")).not.toBeNull();
    expect(banner().classList.contains("hidden")).toBe(true);
  });
});

// ── TAIL-CAP POLICY (computeTailSet — pure) ────────────────────────────────
// Direct unit tests of the wall's admission policy. The harness evaluates
// app.js in the same function scope as before, so top-level names reach the
// tests only via the window hooks app.js installs
// (window.computeTailSet / window.sig).
interface TailPolicy {
  computeTailSet: (
    members: { pid: number }[],
    currentTails: Set<number>,
    activitySeq: Map<number, number>,
    focusedPid: number | null,
  ) => Set<number>;
  sig: (...fields: unknown[]) => string;
}
const policy = (): TailPolicy => window as unknown as TailPolicy;

describe("tail-cap policy (computeTailSet, pure)", () => {
  const members15 = () =>
    Array.from({ length: 15 }, (_, i) => ({ pid: 100 + i }));

  it("admits exactly 12 of 15 members when the tail set is empty (cap boundary)", async () => {
    await boot();
    const next = policy().computeTailSet(
      members15(),
      new Set(),
      new Map(),
      null,
    );
    expect(next.size).toBe(12);
    // Stable ranking: snapshot order breaks the all-inactive tie.
    expect([...next].sort((a, b) => a - b)).toEqual([
      100, 101, 102, 103, 104, 105, 106, 107, 108, 109, 110, 111,
    ]);
  });

  it("a boundary member does not flap: no admission at the boundary, exactly one once comfortable (LRU eviction)", async () => {
    await boot();
    const { computeTailSet } = policy();
    const members13 = Array.from({ length: 13 }, (_, i) => ({ pid: 100 + i }));
    const tailed = new Set(members13.slice(0, 12).map((m) => m.pid));
    // 112 sits at rank 11 (cap−1 … cap−hysteresis zone): cap full + not
    // comfortable → NO tail. This is the no-flap rule: one lucky entry at
    // the boundary earns nothing.
    let act = new Map<number, number>([[111, 1]]);
    let next = computeTailSet(members13, tailed, act, null);
    expect(next.has(112)).toBe(false);
    expect(next.size).toBe(12);
    // One more entry jumps 112 to rank 0 (comfortable) → admitted exactly
    // once, with the LRU tailed member (110) evicted. Cap preserved.
    act = new Map<number, number>([
      [111, 1],
      [112, 2],
    ]);
    next = computeTailSet(members13, tailed, act, null);
    expect(next.has(112)).toBe(true);
    expect(next.has(110)).toBe(false);
    expect(next.size).toBe(12);
    // Converged: with the same activities, re-ranking alone changes
    // nothing (tailed members are never evicted by re-ranking).
    expect(computeTailSet(members13, next, act, null)).toEqual(next);
  });

  it("the focused pane keeps its tail when the cap is full (12 + focused pane)", async () => {
    await boot();
    const { computeTailSet } = policy();
    const members13 = Array.from({ length: 13 }, (_, i) => ({ pid: 100 + i }));
    // Cap full WITHOUT the focused member (it was evicted earlier): it
    // earns the 13th concurrent tail — its pane must stay live.
    const tailed = new Set(members13.slice(0, 12).map((m) => m.pid));
    const next = computeTailSet(members13, tailed, new Map(), 112);
    expect(next.has(112)).toBe(true);
    expect(next.size).toBe(13); // 12 + focused pane
    // And a focused member is never the eviction victim: cap full + a
    // comfortable newcomer → the LRU NON-focused tailed member goes;
    // the newcomer takes the victim's slot, so the set stays at the cap
    // (focused was already one of the 12 — no 13th slot here).
    const next2 = computeTailSet(
      members13,
      new Set([100, 101, 102, 103, 104, 105, 106, 107, 108, 109, 110, 111]),
      new Map<number, number>([[112, 5]]),
      111,
    );
    expect(next2.has(111)).toBe(true); // focused — exempt
    expect(next2.has(110)).toBe(false); // LRU non-focused victim
    expect(next2.has(112)).toBe(true);
    expect(next2.size).toBe(12); // cap preserved
  });

  it("a reap frees a slot: the next pass admits the best untailed member", async () => {
    await boot();
    const { computeTailSet } = policy();
    // Pass 1: 15 members, empty set → first 12 by stable rank.
    const pass1 = computeTailSet(members15(), new Set(), new Map(), null);
    expect(pass1.size).toBe(12);
    // Member 100 left the fleet (the caller reaps it out of the tail set
    // before the next pass). The freed slot admits 112 — a member that
    // the previous pass would have refused at the boundary.
    const members14 = members15().filter((m) => m.pid !== 100);
    const tailed14 = new Set([...pass1].filter((p) => p !== 100));
    const pass2 = computeTailSet(members14, tailed14, new Map(), null);
    expect(pass2.has(112)).toBe(true);
    expect(pass2.size).toBe(12);
  });

  it("eviction order: the LRU tailed member is the victim (ranked best-first)", async () => {
    await boot();
    const { computeTailSet } = policy();
    const members15 = Array.from({ length: 15 }, (_, i) => ({ pid: 100 + i }));
    const tailed = new Set(members15.slice(0, 12).map((m) => m.pid));
    // 114 is the most active (rank 0 → comfortable admission); among the
    // TAILED members 111 is the least recently active (105 is tailed with
    // activity 1, so it is NOT the LRU victim).
    const act = new Map<number, number>([
      [114, 5],
      [105, 1],
    ]);
    const next = computeTailSet(members15, tailed, act, null);
    expect(next.has(114)).toBe(true);
    expect(next.has(111)).toBe(false); // LRU tailed — evicted
    expect(next.has(105)).toBe(true); // tailed + more active — kept
    expect(next.size).toBe(12);
  });
});

// ── SIG HELPER (pure) ──────────────────────────────────────────────────────
describe("sig helper", () => {
  it("joins fields with a stable separator (null/undefined → empty string)", async () => {
    await boot();
    const { sig } = policy();
    expect(sig(1, null, "a", undefined, 2)).toBe("1\u0000\u0000a\u0000\u00002");
    expect(sig("x")).toBe("x");
    expect(sig()).toBe("");
  });
});

// ── WORKFLOW STRIP: no-run poll backoff + workflow.list throttle ─────────
describe("workflow run-status strip + workflow.list throttle", () => {
  const DIR = "/srv/dir1";
  const CHILD_ID = 7;

  /** Canned responses for the ops the Run flow + strip poll touch (shapes
   *  match server.mjs). `run` is what workflow.status answers with — null
   *  until the child's run writes its state.json marker. */
  function wfRoute(
    run: Record<string, unknown> | null,
    allowedDirs: string[] = [DIR],
  ): (c: FetchCall) => Canned {
    return (c) => {
      const op = opOf(c);
      if (op === "children")
        return {
          status: 200,
          json: {
            ok: true,
            children: [
              {
                id: CHILD_ID,
                pid: 900 + CHILD_ID,
                cwd: "/srv/child",
                sessionFile: null,
                status: "ready",
                pendingExt: 0,
              },
            ],
            allowedDirs,
          },
        };
      if (op === "workflow.list")
        return {
          status: 200,
          json: { ok: true, workflows: [{ name: "my-wf", scope: "project" }] },
        };
      if (op === "workflow.get")
        return {
          status: 200,
          json: {
            ok: true,
            workflow: {
              name: "my-wf",
              nodes: { a: { type: "code" } },
              args: {},
            },
          },
        };
      if (op === "workflow.run")
        return {
          status: 200,
          json: {
            ok: true,
            childId: CHILD_ID,
            pid: 900 + CHILD_ID,
            sessionFile: null,
          },
        };
      if (op === "workflow.status")
        return { status: 200, json: { ok: true, run } };
      return defaultRoute(c);
    };
  }

  const wfStatusPolls = (): number =>
    fetchCalls.filter((c) => opOf(c) === "workflow.status").length;
  const wfListPolls = (): number =>
    fetchCalls.filter((c) => opOf(c) === "workflow.list").length;

  /** Drive the dashboard through a REAL Run: pick the dir, list workflows,
   *  open the Run dialog, confirm → the server's childId comes back, the
   *  pane opens, and (this tab launched the child) the run-status strip
   *  starts its 1 s workflow.status poll. */
  async function launchWorkflow(): Promise<void> {
    const wfDir = document.getElementById("wfDir") as HTMLSelectElement;
    wfDir.value = DIR;
    wfDir.dispatchEvent(new Event("change"));
    await flush();
    document.querySelector<HTMLButtonElement>('[data-wfa="run"]')!.click();
    await flush();
    document.getElementById("wfRunOkBtn")!.click();
    await flush();
    await flush(); // the first strip poll's fetch chain settles
    expect(document.getElementById("controls")!.textContent).toContain(
      `Child ${CHILD_ID}`,
    );
    const strip = document.getElementById("workflowRunStrip")!;
    expect(strip.classList.contains("hidden")).toBe(false);
  }

  it("disables Run confirmation when a named workflow.get is trust-refused", async () => {
    const base = wfRoute(null);
    await boot({
      route: (c) =>
        opOf(c) === "workflow.get"
          ? { status: 400, json: { ok: false, error: "project not trusted" } }
          : base(c),
    });
    const wfDir = document.getElementById("wfDir") as HTMLSelectElement;
    wfDir.value = DIR;
    wfDir.dispatchEvent(new Event("change"));
    await flush();
    document.querySelector<HTMLButtonElement>('[data-wfa="run"]')!.click();
    await flush();
    const ok = document.getElementById("wfRunOkBtn") as HTMLButtonElement;
    expect(ok.disabled).toBe(true);
    expect(document.getElementById("wfRunError")!.textContent).toContain(
      "project not trusted",
    );
    ok.click();
    await flush();
    expect(fetchCalls.some((c) => opOf(c) === "workflow.run")).toBe(false);
  });

  it("recovers an existing child's run from marker commandArgs + cwd", async () => {
    await boot({
      route: wfRoute({
        runId: "existing-run",
        command: "workflow",
        commandArgs: "my-wf",
        cwd: DIR,
        status: "running",
        nodes: { a: { status: "running" } },
      }),
    });
    const row = document.querySelector('tr[data-child="7"]')!;
    row.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await flush();
    await flush();
    const strip = document.getElementById("workflowRunStrip")!;
    expect(strip.classList.contains("hidden")).toBe(false);
    expect(strip.textContent).toContain("my-wf");
    expect(strip.textContent).toContain("existing-run");
    expect(
      fetchCalls.some(
        (c) =>
          opOf(c) === "workflow.get" &&
          (c.body as Record<string, unknown>).cwd === DIR,
      ),
    ).toBe(true);
    expect(wfStatusPolls()).toBeGreaterThan(0);
  });

  it("after 3 consecutive no-run polls the strip poll drops to 5 s; a detected run restores 1 s", async () => {
    await boot({ route: wfRoute(null) });
    await launchWorkflow();
    expect(wfStatusPolls()).toBe(1); // startWfStrip's immediate first poll
    expect(document.getElementById("workflowRunStrip")!.textContent).toContain(
      "no workflow run detected",
    );

    vi.advanceTimersByTime(1000);
    await flush();
    expect(wfStatusPolls()).toBe(2); // still the 1 s cadence

    vi.advanceTimersByTime(1000);
    await flush();
    expect(wfStatusPolls()).toBe(3); // 3rd no-run poll → 5 s cadence from here

    vi.advanceTimersByTime(4000);
    await flush();
    expect(wfStatusPolls()).toBe(3); // t+6000: the 5 s beat hasn't fired yet

    // A run appears (the child wrote its marker) — the 5 s beat sees it.
    fetchRoute = wfRoute({
      runId: "r1",
      status: "running",
      nodes: { a: { status: "running" } },
    });
    vi.advanceTimersByTime(1000);
    await flush();
    expect(wfStatusPolls()).toBe(4); // t+7000: the 5 s beat (1 s would be 7)
    expect(document.getElementById("workflowRunStrip")!.textContent).toContain(
      "r1",
    );

    vi.advanceTimersByTime(1000);
    await flush();
    expect(wfStatusPolls()).toBe(5); // t+8000: back to the 1 s cadence

    vi.advanceTimersByTime(1000);
    await flush();
    expect(wfStatusPolls()).toBe(6); // t+9000: still 1 s (5 s would stop at 5)
  });

  it("keeps polling through transient status failures and stops only on confirmed closure", async () => {
    await boot({ route: wfRoute(null) });
    await launchWorkflow();
    const app = (window as any).__wf;
    fetchRoute = (c) =>
      opOf(c) === "workflow.status"
        ? {
            status: 200,
            json: { ok: true, run: null, probe: "transient" },
          }
        : wfRoute(null)(c);
    vi.advanceTimersByTime(1000);
    await flush();
    expect(wfStatusPolls()).toBe(2);
    expect(app.state.wfTimer).not.toBeNull();

    fetchRoute = (c) =>
      opOf(c) === "workflow.status"
        ? {
            status: 200,
            json: {
              ok: true,
              run: null,
              probe: "closed",
              childStatus: "dead",
              exited: true,
            },
          }
        : wfRoute(null)(c);
    vi.advanceTimersByTime(1000);
    await flush();
    expect(wfStatusPolls()).toBe(3);
    expect(app.state.wfTimer).toBeNull();
    vi.advanceTimersByTime(10_000);
    await flush();
    expect(wfStatusPolls()).toBe(3);
  });

  it("deduplicates an in-flight status poll and bounds ordinary-child probing", async () => {
    await boot({ route: wfRoute(null) });
    const app = (window as any).__wf;
    document
      .querySelector('tr[data-child="7"]')!
      .dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await flush();
    let resolveStatus!: (value: unknown) => void;
    const pending = new Promise((resolve) => {
      resolveStatus = resolve;
    });
    fetchRoute = (c) =>
      opOf(c) === "workflow.status"
        ? { status: 200, json: pending }
        : wfRoute(null)(c);
    const before = wfStatusPolls();
    const first = app.pollWfStatus(7);
    const second = app.pollWfStatus(7);
    await flush();
    expect(wfStatusPolls()).toBe(before + 1);
    resolveStatus({ ok: true, run: null, probe: "transient" });
    await Promise.all([first, second]);
    await flush();

    // A fresh optional probe gets three confirmed no-run responses, then
    // retires its timer instead of issuing endless getSessionId IPC.
    fetchRoute = wfRoute(null);
    app.startWfStrip(7, true);
    await flush();
    for (let i = 0; i < 3; i++) {
      vi.advanceTimersByTime(1000);
      await flush();
    }
    expect(app.state.wfTimer).toBeNull();
    const stopped = wfStatusPolls();
    vi.advanceTimersByTime(10_000);
    await flush();
    expect(wfStatusPolls()).toBe(stopped);
  });

  it("reconciles run identity and invalidates wfDocFor after a version change", async () => {
    await boot({ route: wfRoute(null) });
    const app = (window as any).__wf;
    const state = app.state;
    state.lastChildren = [
      {
        id: 7,
        pid: 100,
        createdAt: 1,
        cwd: DIR,
        sessionFile: "/sessions/old.jsonl",
        sessionId: "old-session",
        sessionRevision: 1,
      },
    ];
    state.wfRuns.set(7, {
      name: "old-wf",
      cwd: "/old",
      runId: "r1",
      sessionId: "old-session",
      childPid: 100,
      childCreatedAt: 1,
      sessionFile: "/sessions/old.jsonl",
      sessionRevision: 1,
    });
    const info = app.wfInfoFromMarker(7, {
      runId: "r2",
      command: "workflow",
      commandArgs: "new-wf",
      cwd: DIR,
      sessionId: "new-session",
      status: "running",
    });
    expect(info.name).toBe("new-wf");
    expect(info.cwd).toBe(DIR);
    expect(state.wfRuns.get(7).runId).toBe("r2");

    // A reused child id with a new process identity cannot keep the old
    // name/cwd association, even when the marker has no name of its own.
    state.lastChildren[0].pid = 101;
    expect(
      app.wfInfoFromMarker(7, {
        runId: "r2",
        commandArgs: "wf",
        cwd: DIR,
        status: "running",
      }),
    ).toBeNull();
    expect(state.wfRuns.has(7)).toBe(false);

    let gets = 0;
    fetchRoute = (c) => {
      if (opOf(c) === "workflow.get") {
        gets += 1;
        return {
          status: 200,
          json: {
            ok: true,
            workflow: { nodes: { [gets === 1 ? "old" : "new"]: {} } },
          },
          workflowVersion: String(gets),
        };
      }
      return wfRoute(null)(c);
    };
    const first = await app.wfDocFor(DIR, "new-wf");
    const second = await app.wfDocFor(DIR, "new-wf");
    expect(first).toBe(second);
    expect(gets).toBe(1);
    app.observeWfDocVersion("2", DIR, "new-wf");
    const third = await app.wfDocFor(DIR, "new-wf");
    expect(third.nodes.new).toBeDefined();
    expect(gets).toBe(2);
  });

  it("retains a run when child metadata arrives and rejects a real replacement", async () => {
    await boot({ route: wfRoute(null) });
    const app = (window as any).__wf;
    const state = app.state;
    state.lastChildren = [
      { id: 7, pid: 100, createdAt: 1, cwd: DIR, status: "ready" },
    ];
    state.wfRuns.set(7, {
      name: "my-wf",
      cwd: DIR,
      runId: "r1",
      sessionId: "session-1",
      childPid: null,
      childCreatedAt: null,
      sessionFile: null,
      sessionRevision: null,
      launched: false,
    });
    const marker = {
      runId: "r1",
      command: "workflow",
      commandArgs: "my-wf",
      cwd: DIR,
      sessionId: "session-1",
      status: "running",
    };
    expect(app.wfInfoFromMarker(7, marker).name).toBe("my-wf");
    expect(state.wfRuns.get(7).runId).toBe("r1");

    state.wfRuns.set(7, {
      ...state.wfRuns.get(7),
      launched: true,
      childPid: 100,
      childCreatedAt: 1,
    });
    state.lastChildren[0].pid = 101;
    expect(app.wfInfoFromMarker(7, { ...marker, runId: null })).toBeNull();
    expect(state.wfRuns.has(7)).toBe(false);

    // The children-table reconciler must leave the same tombstone when it
    // removes the association before the next status response arrives.
    state.wfRuns.set(7, {
      name: "my-wf",
      cwd: DIR,
      runId: "r1",
      sessionId: "session-1",
      childPid: 100,
      childCreatedAt: 1,
      launched: false,
    });
    state.lastChildren[0].pid = 102;
    app.reconcileWfChildren(state.lastChildren);
    expect(state.wfRuns.has(7)).toBe(false);
    expect(app.wfInfoFromMarker(7, marker)).toBeNull();
  });

  it("parses /workflow-resume and retires optional probes on non-workflow markers", async () => {
    await boot({ route: wfRoute(null) });
    const app = (window as any).__wf;
    const resumed = app.wfInfoFromMarker(7, {
      runId: "resume-run",
      command: "workflow",
      commandArgs: "/workflow-resume my-wf",
      cwd: DIR,
      status: "running",
    });
    expect(resumed.name).toBe("my-wf");

    document
      .querySelector('tr[data-child="7"]')!
      .dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await flush();
    fetchRoute = (c) =>
      opOf(c) === "workflow.status"
        ? {
            status: 200,
            json: {
              ok: true,
              run: {
                command: "new_session",
                commandArgs: "/new",
                cwd: DIR,
                status: "running",
              },
            },
          }
        : wfRoute(null)(c);
    await app.pollWfStatus(7);
    await flush();
    expect(app.state.wfPollStopped).toBe(true);
    const stopped = wfStatusPolls();
    vi.advanceTimersByTime(10_000);
    await flush();
    expect(wfStatusPolls()).toBe(stopped);
  });

  it("discards an older pending doc when a newer version is observed", async () => {
    await boot({ route: wfRoute(null) });
    const app = (window as any).__wf;
    let gets = 0;
    let resolveGet!: (value: unknown) => void;
    const pending = new Promise((resolve) => {
      resolveGet = resolve;
    });
    fetchRoute = (c) => {
      if (opOf(c) === "workflow.get") {
        gets += 1;
        return { status: 200, json: pending };
      }
      return wfRoute(null)(c);
    };
    const first = app.wfDocFor(DIR, "my-wf");
    const second = app.wfDocFor(DIR, "my-wf");
    await flush();
    expect(gets).toBe(1);
    app.observeWfDocVersion("v2", DIR, "my-wf");
    resolveGet({
      ok: true,
      workflow: { nodes: { old: {} } },
      workflowVersion: "v1",
    });
    expect(await first).toBeNull();
    expect(await second).toBeNull();

    fetchRoute = (c) => {
      if (opOf(c) === "workflow.get") {
        gets += 1;
        return {
          status: 200,
          json: {
            ok: true,
            workflow: { nodes: { new: {} } },
            workflowVersion: "v2",
          },
        };
      }
      return wfRoute(null)(c);
    };
    const fresh = await app.wfDocFor(DIR, "my-wf");
    expect(fresh.nodes.new).toBeDefined();
    expect(gets).toBe(2);
  });

  it("keeps a Run pending across dialog close/reopen and registers a late child", async () => {
    await boot({ route: wfRoute(null) });
    const app = (window as any).__wf;
    app.openWfRunDialog(DIR, "my-wf");
    await flush();
    let resolveRun!: (value: unknown) => void;
    const pending = new Promise((resolve) => {
      resolveRun = resolve;
    });
    const base = wfRoute(null);
    fetchRoute = (c) =>
      opOf(c) === "workflow.run" ? { status: 200, json: pending } : base(c);
    app.doWfRun();
    await flush();
    expect(fetchCalls.filter((c) => opOf(c) === "workflow.run")).toHaveLength(
      1,
    );
    app.closeWfRunDialog();
    app.openWfRunDialog(DIR, "my-wf");
    await flush();
    app.doWfRun();
    await flush();
    expect(fetchCalls.filter((c) => opOf(c) === "workflow.run")).toHaveLength(
      1,
    );
    expect(
      (document.getElementById("wfRunOkBtn")! as any).disabled as any,
    ).toBe(true);

    resolveRun({ ok: true, childId: 7, pid: 907, sessionFile: null });
    await flush();
    await flush();
    expect(app.state.wfRuns.has(7)).toBe(true);
    expect(app.state.wfRunPending).toBe(false);
  });

  it("deduplicates workflow.list and ignores superseded responses", async () => {
    const base = wfRoute(null, [DIR, "/srv/dir2"]);
    const pending: Array<{
      cwd: string;
      resolve: (value: unknown) => void;
    }> = [];
    await boot({
      route: (c) => {
        if (opOf(c) === "workflow.list") {
          let resolve!: (value: unknown) => void;
          const json = new Promise((r) => {
            resolve = r;
          });
          pending.push({
            cwd: (c.body as Record<string, unknown>).cwd as string,
            resolve,
          });
          return { status: 200, json };
        }
        return base(c);
      },
    });
    const wfDir = document.getElementById("wfDir") as HTMLSelectElement;
    wfDir.value = DIR;
    wfDir.dispatchEvent(new Event("change"));
    wfDir.dispatchEvent(new Event("change"));
    await flush();
    expect(wfListPolls()).toBe(1);

    wfDir.value = "/srv/dir2";
    wfDir.dispatchEvent(new Event("change"));
    await flush();
    wfDir.value = DIR;
    wfDir.dispatchEvent(new Event("change"));
    await flush();
    expect(wfListPolls()).toBe(3);
    expect(pending.map((p) => p.cwd)).toEqual([DIR, "/srv/dir2", DIR]);

    pending[0].resolve({
      ok: true,
      workflows: [{ name: "stale", scope: "project" }],
    });
    await flush();
    expect(document.querySelector("#wfList tbody")!.textContent).not.toContain(
      "stale",
    );
    pending[2].resolve({
      ok: true,
      workflows: [{ name: "fresh", scope: "project" }],
    });
    await flush();
    expect(document.querySelector("#wfList tbody")!.textContent).toContain(
      "fresh",
    );
    pending[1].resolve({
      ok: true,
      workflows: [{ name: "other", scope: "project" }],
    });
    await flush();
  });

  it("workflow.list throttle: no auto re-list within 10 s of an unchanged allowlist; a changed allowlist lists immediately", async () => {
    await boot({ route: wfRoute(null) });
    const wfDir = document.getElementById("wfDir") as HTMLSelectElement;
    wfDir.value = DIR;
    wfDir.dispatchEvent(new Event("change"));
    await flush();
    expect(wfListPolls()).toBe(1); // the manual trigger stamps wfListAt

    for (let i = 1; i <= 3; i++) {
      vi.advanceTimersByTime(2500); // 2.5 s children ticks
      await flush();
      expect(wfListPolls(), `tick ${i} (t+${i * 2500} < 10000)`).toBe(1);
    }
    vi.advanceTimersByTime(2500); // t+10000: the list is exactly 10 s old
    await flush();
    expect(wfListPolls()).toBe(2); // auto re-list

    // An allowlist change is a real event → immediate re-list even though
    // the previous list is only 2.5 s old.
    fetchRoute = wfRoute(null, [DIR, "/srv/dir2"]);
    vi.advanceTimersByTime(2500);
    await flush();
    expect(wfListPolls()).toBe(3);
  });

  it("makes a workflow subagent node row open its transcript overlay", async () => {
    const path = "/delegations/session/run/worker-1.jsonl";
    const base = wfRoute({
      runId: "r1",
      command: "workflow",
      commandArgs: "my-wf",
      cwd: DIR,
      status: "running",
      nodes: { a: { status: "running", transcriptPaths: [path] } },
    });
    await boot({
      route: (c) =>
        opOf(c) === "delegation.transcript"
          ? {
              status: 200,
              json: {
                ok: true,
                history: [
                  {
                    type: "message",
                    message: {
                      role: "assistant",
                      content: [{ type: "text", text: "node child output" }],
                    },
                  },
                ],
                historyLimit: 200,
                truncated: false,
              },
            }
          : base(c),
    });
    document
      .querySelector('tr[data-child="7"]')!
      .dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await flush();
    await flush();
    const row = document.querySelector<HTMLElement>(".wf-node-subagent")!;
    expect(row).not.toBeNull();
    expect(row.textContent).toContain("transcript");
    row.click();
    await flush();
    expect(
      document
        .getElementById("delegationTranscriptOverlay")!
        .classList.contains("hidden"),
    ).toBe(false);
    expect(
      document.getElementById("delegationTranscriptEntries")!.textContent,
    ).toContain("node child output");
    expect(
      fetchCalls.some(
        (c) =>
          opOf(c) === "delegation.transcript" &&
          (c.body as Record<string, unknown>).path === path,
      ),
    ).toBe(true);
  });
});

describe("browser-script edge branches", () => {
  it("renders message variants, tool calls, and system entries without dropping content", async () => {
    await boot();
    const app = (window as any).__wf;
    const entries = document.getElementById("entries")!;
    const append = (entry: unknown): boolean => app.appendEntry(entry);

    expect(append(null)).toBe(false);
    expect(
      append({
        id: "duplicate",
        type: "message",
        message: { role: "user", content: "first" },
      }),
    ).toBe(true);
    expect(
      append({
        id: "duplicate",
        type: "message",
        message: { role: "user", content: "ignored duplicate" },
      }),
    ).toBe(false);

    const circular: { self?: unknown } = {};
    circular.self = circular;
    append({
      id: "assistant-edge",
      type: "message",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "hello" },
          null,
          { type: "text", text: 42 },
          { type: "text", text: "world" },
          { type: "thinking", thinking: "because" },
          { type: "thinking", thinking: 7 },
          { type: "toolCall", name: "", arguments: circular },
          {
            type: "toolCall",
            name: "long",
            arguments: { value: "x".repeat(100) },
          },
        ],
      },
    });
    const assistant = entries.querySelector(
      '[data-entry-id="assistant-edge"]',
    )!;
    expect(assistant.querySelector(".text")!.textContent).toBe("hello\nworld");
    expect(assistant.querySelector(".think pre")!.textContent).toBe("because");
    expect(assistant.querySelectorAll(".toolcall")).toHaveLength(2);
    expect(assistant.querySelectorAll(".toolcall")[0].textContent).toContain(
      "⚙ tool {}",
    );
    expect(assistant.querySelectorAll(".toolcall")[1].textContent).toContain(
      "⚙ long",
    );
    expect(assistant.querySelectorAll(".toolcall")[1].textContent).toContain(
      "…",
    );

    append({
      id: "result-edge",
      type: "message",
      message: { role: "toolResult", content: "x".repeat(2001) },
    });
    const result = entries.querySelector('[data-entry-id="result-edge"]')!;
    expect(result.querySelector(".who")!.textContent).toBe("tool result");
    expect(result.querySelector("pre")!.textContent).toHaveLength(1998);
    expect(result.querySelector("pre")!.textContent!.endsWith("…")).toBe(true);

    append({
      id: "system-edge",
      type: "message",
      message: { role: "system", content: { not: "text" } },
    });
    expect(
      entries.querySelector('[data-entry-id="system-edge"]')!.textContent,
    ).toBe("system");

    append({ id: "model-edge", type: "model_change", modelId: "m2" });
    append({ id: "model-fallback", type: "model_change" });
    append({ id: "think-edge", type: "thinking_level_change" });
    append({ id: "compact-edge", type: "compaction" });
    append({
      id: "custom-message-edge",
      type: "custom_message",
      message: { role: "user", content: "custom body" },
    });
    expect(
      entries.querySelector('[data-entry-id="model-edge"]')!.textContent,
    ).toBe("model: m2");
    expect(
      entries.querySelector('[data-entry-id="model-fallback"]')!.textContent,
    ).toBe("model: changed");
    expect(
      entries.querySelector('[data-entry-id="think-edge"]')!.textContent,
    ).toBe("thinking: changed");
    expect(
      entries.querySelector('[data-entry-id="compact-edge"]')!.textContent,
    ).toBe("— context compacted —");
    expect(
      entries.querySelector('[data-entry-id="custom-message-edge"]')!
        .textContent,
    ).toContain("custom body");
    expect(append({ type: "custom", customType: "other", data: {} })).toBe(
      false,
    );
  });

  it("trims the transcript DOM once and keeps the marker while removing old ids", async () => {
    await boot();
    const app = (window as any).__wf;
    const entries = document.getElementById("entries")!;
    const entry = (i: number) => ({
      id: `trim-${i}`,
      type: "message",
      message: { role: "user", content: `line ${i}` },
    });
    for (let i = 0; i <= 300; i++) app.appendEntry(entry(i));
    expect(entries.querySelectorAll("[data-entry-id]")).toHaveLength(300);
    expect(entries.querySelector('[data-entry-id="trim-0"]')).toBeNull();
    expect(entries.querySelector("[data-trim-note]")).not.toBeNull();

    app.appendEntry(entry(301));
    expect(entries.querySelectorAll("[data-trim-note]")).toHaveLength(1);
    expect(entries.querySelector('[data-entry-id="trim-1"]')).toBeNull();
    expect(entries.querySelector('[data-entry-id="trim-301"]')).not.toBeNull();
    expect(app.state.seenIds.has("trim-0")).toBe(false);
    expect(app.state.seenIds.has("trim-301")).toBe(true);
  });

  it("keeps the wall tail buffer bounded at 200 entries", async () => {
    const es = await boot();
    es.emit(
      "fleet.update",
      JSON.stringify({ owner: null, members: [member({ pid: 200 })] }),
    );
    for (let i = 1; i <= 201; i++) {
      es.emit(
        "entry",
        JSON.stringify({
          pid: 200,
          entry: {
            type: "message",
            message: { role: "user", content: `line ${i}` },
          },
        }),
      );
    }
    await flush();
    const lines = document.querySelectorAll(
      '.card[data-pid="200"] .mini .line',
    );
    expect(lines).toHaveLength(6);
    expect(lines[0].textContent).toBe("you: line 196");
    expect(lines[5].textContent).toBe("you: line 201");
  });

  it("does not evict a focused tail when stale tails fill the cap", async () => {
    await boot();
    const stale = Array.from({ length: 12 }, (_, i) => 100 + i);
    const next = policy().computeTailSet(
      [{ pid: 2 }, { pid: 1 }],
      new Set(stale),
      new Map(),
      1,
    );
    expect(next.has(1)).toBe(true);
    expect(next.has(2)).toBe(false);
    expect(next.size).toBe(13);
  });

  it("truncates long directory labels and uses a pid when cwd has no basename", async () => {
    const longDir = `/srv/${"a".repeat(60)}/project`;
    await boot({
      route: (c) =>
        opOf(c) === "children"
          ? {
              status: 200,
              json: { ok: true, children: [], allowedDirs: [longDir] },
            }
          : defaultRoute(c),
    });
    const es = FakeEventSource.instances.at(-1)!;
    es.emit(
      "fleet.update",
      JSON.stringify({
        owner: null,
        members: [member({ pid: 400, cwd: "/", sessionName: null })],
      }),
    );
    await flush();
    const chip = document.querySelector("#dirChips .dir-chip")!;
    expect(chip.textContent).toContain("…");
    expect(chip.getAttribute("title")).toBe(
      `${longDir} — everything under it is a valid spawn dir`,
    );
    expect(
      document.querySelector('.card[data-pid="400"] .card-title')!.textContent,
    ).toBe("400");
  });

  it("renders owner control fallbacks and non-numeric/present usage values", async () => {
    await boot({
      route: (c) => {
        switch (opOf(c)) {
          case "owner_models":
            return {
              status: 200,
              json: {
                ok: true,
                models: [
                  { provider: "p", id: "a" },
                  { provider: "p", id: "b" },
                ],
                current: { provider: "p", id: "b" },
              },
            };
          case "owner_thinking":
            return {
              status: 200,
              json: { ok: true, levels: ["off", "low"], level: "low" },
            };
          case "owner_tools":
            return {
              status: 200,
              json: {
                ok: true,
                active: ["read"],
                all: [null, {}, { name: "read" }, { name: "bash" }],
              },
            };
          case "owner_usage":
            return {
              status: 200,
              json: {
                ok: true,
                usage: { percent: "12", tokens: 100, contextWindow: 1000 },
                isIdle: false,
              },
            };
          default:
            return defaultRoute(c);
        }
      },
    });
    const es = FakeEventSource.instances.at(-1)!;
    es.emit(
      "fleet.update",
      JSON.stringify({
        owner: { pid: 100, cwd: "/home/tom/owner" },
        members: [member({ pid: 100, sessionName: "owner" })],
      }),
    );
    await flush();
    ((document.querySelector('.card[data-pid="100"]')! as any).click as any)();
    await flush();
    const models = document.querySelectorAll<HTMLOptionElement>(
      "#oc-modelSel option",
    );
    expect(models).toHaveLength(2);
    expect(models[1].selected).toBe(true);
    expect(
      document.querySelector<HTMLSelectElement>("#oc-thinkSel")!.value,
    ).toBe("low");
    const tools = document.querySelectorAll<HTMLInputElement>(
      "#oc-tools input[type=checkbox]",
    );
    expect(tools).toHaveLength(2);
    expect(tools[0].checked).toBe(true);
    expect(tools[1].checked).toBe(false);
    expect(document.getElementById("oc-usage")!.textContent).toBe(
      "context — · 100/1000 · busy",
    );
  });
});

describe("delegated pipeline transcript links", () => {
  it("renders a fan-out ledger entry and opens every persisted child transcript", async () => {
    const first = "/delegations/session/run/child-1.jsonl";
    const second = "/delegations/session/run/child-2.jsonl";
    await boot({
      route: (c) => {
        if (opOf(c) === "delegation.transcript") {
          const path = (c.body as Record<string, unknown>).path;
          return {
            status: 200,
            json: {
              ok: true,
              history: [
                {
                  type: "message",
                  message: {
                    role: "assistant",
                    content: [{ type: "text", text: `transcript for ${path}` }],
                  },
                },
              ],
              historyLimit: 200,
              truncated: false,
            },
          };
        }
        return defaultRoute(c);
      },
    });
    const app = (window as any).__wf;
    app.appendEntry({
      id: "pipeline-node-1",
      type: "custom",
      customType: "workflow:run-state",
      data: {
        command: "workflow",
        phase: "worker",
        status: "ok",
        transcriptPaths: [first, second],
      },
    });
    const link = document.querySelector<HTMLButtonElement>(
      ".delegation-entry .transcript-link",
    )!;
    expect(link.textContent).toContain("transcripts (2)");
    link.click();
    await flush();

    const overlay = document.getElementById("delegationTranscriptOverlay")!;
    expect(overlay.classList.contains("hidden")).toBe(false);
    expect(
      document.querySelectorAll(".delegation-transcript-group"),
    ).toHaveLength(2);
    expect(
      document.getElementById("delegationTranscriptEntries")!.textContent,
    ).toContain(`transcript for ${first}`);
    expect(
      document.getElementById("delegationTranscriptEntries")!.textContent,
    ).toContain(`transcript for ${second}`);
    expect(
      fetchCalls.filter((c) => opOf(c) === "delegation.transcript"),
    ).toHaveLength(2);

    // The transcript is a second overlay; Escape closes only that layer.
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    expect(overlay.classList.contains("hidden")).toBe(true);
  });
});
