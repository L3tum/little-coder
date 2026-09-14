// @vitest-environment jsdom
//
// DOM-level tests for the fleet dashboard client (www/app.js, with www/esc.js
// loaded first, in index.html order).
//
// app.js is a plain browser script (no module exports, no exports guard).
// It is evaluated with `new Function(src)()` after the jsdom document is set
// up from index.html and the browser APIs jsdom lacks are stubbed on the
// global scope:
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
      // two EventSource URLs can never collide in a test.
      return {
        status: 200,
        json: { ok: true, ticket: `ticket-${fetchCalls.length}` },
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
    password?: string;
    route?: (c: FetchCall) => Canned;
  } = {},
): Promise<FakeEventSource> {
  vi.useFakeTimers();
  fetchCalls = [];
  fetchRoute = opts.route ?? defaultRoute;
  sessionStorage.clear();
  if (opts.password) sessionStorage.setItem("webuiAuthPassword", opts.password);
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
  new Function(ESC_SRC)();
  new Function(APP_SRC)();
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
describe("auth gate", () => {
  const streamTicket401 =
    (error: string): ((c: FetchCall) => Canned) =>
    (c) =>
      opOf(c) === "stream_ticket"
        ? { status: 401, json: { ok: false, error } }
        : defaultRoute(c);

  it("shows the password prompt when a 401 arrives with no stored password", async () => {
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

  it("sends the stored RAW password as X-Web-UI-Password on every ops call", async () => {
    await boot({ password: "hunter2-raw" });
    const ops = fetchCalls.filter((c) => c.url === "/api/ops");
    expect(ops.length).toBeGreaterThan(0); // stream_ticket + children, …
    for (const c of ops) {
      expect(c.headers["x-web-ui-password"]).toBe("hunter2-raw");
      expect(c.headers["x-web-ui-token"]).toBeUndefined();
    }
    // The mint succeeded, so the stream opened.
    expect(FakeEventSource.instances).toHaveLength(1);
    expect(FakeEventSource.instances[0].url).toMatch(/^\/events\?ticket=/);
  });

  it("a 401 with a stored password clears storage and re-prompts", async () => {
    await boot({
      password: "stale-pw",
      route: streamTicket401("password mismatch"),
    });
    expect(sessionStorage.getItem("webuiAuthPassword")).toBeNull();
    const overlay = document.getElementById("authOverlay");
    expect(overlay).not.toBeNull();
    expect(overlay!.querySelector(".auth-error")!.textContent).toBe(
      "password mismatch",
    );
  });

  it("Unlock stores the raw password and triggers the location.reload re-sync", async () => {
    // jsdom logs the not-implemented navigation to console.error.
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    await boot({ route: streamTicket401("password required") });
    const input =
      document.querySelector<HTMLInputElement>("#authOverlay input")!;
    const btn = document.querySelector<HTMLButtonElement>(
      "#authOverlay button",
    )!;
    input.value = "correct-horse";
    btn.click();
    // The RAW password is stored (server re-derives the PBKDF2 digest).
    expect(sessionStorage.getItem("webuiAuthPassword")).toBe("correct-horse");
    expect(
      spy.mock.calls.some((c) =>
        String(c[0]).includes("Not implemented: navigation"),
      ),
    ).toBe(true);
    spy.mockRestore();
  });
});

// ── FLEET LIST ─────────────────────────────────────────────────────────────
describe("fleet list", () => {
  it("renders member rows from a fleet.update frame; a second frame updates and removes", async () => {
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
          member({ pid: 200, sessionFile: "/srv/work/sess.jsonl" }),
        ],
      }),
    );
    await flush();
    const rows = document.querySelectorAll("#fleet tbody tr[data-pid]");
    expect(rows).toHaveLength(2);
    const r100 = document.querySelector('tr[data-pid="100"]')!;
    expect(r100.textContent).toContain("100");
    expect(r100.textContent).toContain("owner-sess");
    expect(r100.querySelector(".badge.owner")).not.toBeNull();
    expect(r100.querySelector(".state-running")).not.toBeNull();
    const r200 = document.querySelector('tr[data-pid="200"]')!;
    expect(r200.textContent).toContain("/srv/work/sess.jsonl");
    expect(r200.querySelector(".state-idle")).not.toBeNull();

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
    expect(document.querySelector('tr[data-pid="200"]')).toBeNull();
    const r100b = document.querySelector('tr[data-pid="100"]')!;
    expect(r100b.textContent).toContain("/home/tom/owner/moved");
    expect(r100b.querySelector(".state-idle")).not.toBeNull();
    expect(r100b.querySelector(".state-running")).toBeNull();
  });

  it("renders slotDegraded rows: uncounted alone, or running + uncounted marker when both", async () => {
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
    const r200 = document.querySelector('tr[data-pid="200"]')!;
    expect(r200.querySelector(".state-running")).toBeNull();
    expect(r200.querySelector(".state-idle")).toBeNull();
    expect(r200.querySelector(".state-degraded")!.textContent).toBe(
      "uncounted",
    );
    // BOTH flags → running PLUS the uncounted secondary marker.
    const r300 = document.querySelector('tr[data-pid="300"]')!;
    expect(r300.querySelector(".state-running")!.textContent).toBe("running");
    expect(r300.querySelector(".state-idle")).toBeNull();
    expect(r300.querySelector(".state-degraded")!.textContent).toBe("⚠");
    // neither → plain idle, no degraded marker.
    const r400 = document.querySelector('tr[data-pid="400"]')!;
    expect(r400.querySelector(".state-idle")).not.toBeNull();
    expect(r400.querySelector(".state-degraded")).toBeNull();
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
    document.querySelector('tr[data-pid="300"]')!.click();
    await flush();
    expect(badges().querySelector(".badge.running")).not.toBeNull();
    expect(badges().querySelector(".badge.degraded")!.textContent).toBe(
      "uncounted",
    );
    expect(badges().querySelector(".badge.idle")).toBeNull();
    // Degraded only → uncounted badge, no running badge.
    document.querySelector('tr[data-pid="200"]')!.click();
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
    const row = document.querySelector('tr[data-pid="31337"]')!;
    expect(row).not.toBeNull();
    expect(row.querySelector("img")).toBeNull();
    expect(row.innerHTML).not.toContain("<img");
    // The raw (decoded) name is still displayed as text.
    expect(row.textContent).toContain(hostile);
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
    document.querySelector(`tr[data-pid="${pid}"]`)!.click();
    await flush();
    // TUI member pane: attached-terminal controls + send composer.
    expect(document.querySelector('[data-tctl="abort"]')).not.toBeNull();
    expect(
      document.getElementById("composer")!.classList.contains("hidden"),
    ).toBe(false);
  }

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
    row!.click();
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
