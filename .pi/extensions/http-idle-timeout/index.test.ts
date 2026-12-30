import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer } from "node:http";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EnvHttpProxyAgent,
  getGlobalDispatcher,
  setGlobalDispatcher,
} from "undici";
import {
  applyHttpIdleTimeoutMs,
  DEFAULT_CHILD_HTTP_IDLE_TIMEOUT_MS,
  installHttpIdleTimeout,
  parseHttpIdleTimeoutMs,
  resolveHttpIdleTimeoutMs,
} from "../_shared/http-idle-timeout.mjs";
import {
  clearGlobalSettingsDocCache,
  clearLittleCoderScopeCache,
} from "../_shared/little-coder-settings.mjs";
import { _clearTrustCacheForTests } from "../_shared/project-trust.mjs";
import { createMockPi } from "../_shared/test-mock.ts";
import extension, { parseTimeoutArg } from "./index.ts";

/**
 * Tests for the HTTP idle-timeout alignment.
 *
 * Two layers, because the claim has two halves:
 *   (a) RESOLUTION — which ms this process should use (env → setting → pi's
 *       own key → the child-only default), incl. the opt-out; and
 *   (b) ENFORCEMENT — that rewriting pi's installed dispatcher actually
 *       changes what a request experiences. (b) is the premise the whole fix
 *       rests on (undici builds each Client lazily from the Agent's stored
 *       options bag, and copies the numbers into each live Client), so it is
 *       tested against REAL undici and a real socket that answers late, not
 *       against a mock.
 */

// ── (a) resolution ────────────────────────────────────────────────────────

describe("parseHttpIdleTimeoutMs", () => {
  it("accepts pi's own spellings", () => {
    expect(parseHttpIdleTimeoutMs(0)).toBe(0);
    expect(parseHttpIdleTimeoutMs(900000)).toBe(900000);
    expect(parseHttpIdleTimeoutMs(1500.7)).toBe(1500);
    expect(parseHttpIdleTimeoutMs("900000")).toBe(900000);
    expect(parseHttpIdleTimeoutMs(" 900000 ")).toBe(900000);
    expect(parseHttpIdleTimeoutMs("disabled")).toBe(0);
    expect(parseHttpIdleTimeoutMs("DISABLED")).toBe(0);
  });

  it("treats our extra off-words as disabled and empties as unset", () => {
    expect(parseHttpIdleTimeoutMs("off")).toBe(0);
    expect(parseHttpIdleTimeoutMs("none")).toBe(0);
    expect(parseHttpIdleTimeoutMs("")).toBeNull();
    expect(parseHttpIdleTimeoutMs("   ")).toBeNull();
    expect(parseHttpIdleTimeoutMs(undefined)).toBeNull();
    expect(parseHttpIdleTimeoutMs(null)).toBeNull();
  });

  it("rejects junk and negatives (so a typo cannot disable the timeout silently)", () => {
    expect(parseHttpIdleTimeoutMs(-1)).toBeNull();
    expect(parseHttpIdleTimeoutMs(NaN)).toBeNull();
    expect(parseHttpIdleTimeoutMs(Infinity)).toBeNull();
    expect(parseHttpIdleTimeoutMs("five minutes")).toBeNull();
    expect(parseHttpIdleTimeoutMs({})).toBeNull();
    expect(parseHttpIdleTimeoutMs(true)).toBeNull();
  });
});

describe("resolveHttpIdleTimeoutMs precedence", () => {
  const CHILD = { subagent: true };

  it("env wins over everything", () => {
    expect(
      resolveHttpIdleTimeoutMs({
        envValue: 1000,
        settingValue: 2000,
        piValue: 3000,
        ...CHILD,
      }),
    ).toEqual({ ms: 1000, source: "env" });
  });

  it("setting wins over pi's key", () => {
    expect(
      resolveHttpIdleTimeoutMs({ settingValue: 2000, piValue: 3000, ...CHILD }),
    ).toEqual({ ms: 2000, source: "setting" });
  });

  it("pi's own key is honored (it is what children never get to read)", () => {
    expect(resolveHttpIdleTimeoutMs({ piValue: 3000, ...CHILD })).toEqual({
      ms: 3000,
      source: "pi",
    });
    // An explicit pi "disabled" is honored as 0, not treated as unset.
    expect(resolveHttpIdleTimeoutMs({ piValue: "disabled", ...CHILD })).toEqual(
      {
        ms: 0,
        source: "pi",
      },
    );
  });

  it("nothing configured: children get the raised default, the parent is left alone", () => {
    expect(resolveHttpIdleTimeoutMs(CHILD)).toEqual({
      ms: DEFAULT_CHILD_HTTP_IDLE_TIMEOUT_MS,
      source: "default-child",
    });
    expect(resolveHttpIdleTimeoutMs({ subagent: false })).toEqual({
      ms: null,
      source: "pi-default",
    });
    expect(resolveHttpIdleTimeoutMs({})).toEqual({
      ms: null,
      source: "pi-default",
    });
  });

  it("an explicit 0 (disabled) is a decision, not 'unset', in either role", () => {
    expect(resolveHttpIdleTimeoutMs({ settingValue: 0 })).toEqual({
      ms: 0,
      source: "setting",
    });
    expect(
      resolveHttpIdleTimeoutMs({ envValue: "0", subagent: false }),
    ).toEqual({ ms: 0, source: "env" });
  });

  it("a malformed setting falls through instead of disabling enforcement", () => {
    expect(
      resolveHttpIdleTimeoutMs({
        settingValue: "abc",
        piValue: 60000,
        ...CHILD,
      }),
    ).toEqual({ ms: 60000, source: "pi" });
  });
});

describe("LITTLE_CODER_NO_HTTP_IDLE_TIMEOUT opt-out", () => {
  const saved = process.env.LITTLE_CODER_NO_HTTP_IDLE_TIMEOUT;
  afterEach(() => {
    if (saved === undefined) {
      delete process.env.LITTLE_CODER_NO_HTTP_IDLE_TIMEOUT;
    } else {
      process.env.LITTLE_CODER_NO_HTTP_IDLE_TIMEOUT = saved;
    }
  });

  it("beats an explicit env value in a child", () => {
    process.env.LITTLE_CODER_NO_HTTP_IDLE_TIMEOUT = "1";
    expect(
      resolveHttpIdleTimeoutMs({ envValue: 900000, subagent: true }),
    ).toEqual({ ms: null, source: "off" });
  });

  it("only triggers on a truthy flag", () => {
    process.env.LITTLE_CODER_NO_HTTP_IDLE_TIMEOUT = "0";
    expect(resolveHttpIdleTimeoutMs({ subagent: true }).source).toBe(
      "default-child",
    );
    process.env.LITTLE_CODER_NO_HTTP_IDLE_TIMEOUT = "";
    expect(resolveHttpIdleTimeoutMs({ subagent: true }).source).toBe(
      "default-child",
    );
  });
});

// ── resolution against real settings files ────────────────────────────────

describe("readHttpIdleTimeoutConfig (settings scopes)", () => {
  let home: string;
  let pkg: string;
  const saved: Record<string, string | undefined> = {};
  const keys = [
    "PI_CODING_AGENT_DIR",
    "LITTLE_CODER_PKG_ROOT",
    "LITTLE_CODER_HTTP_IDLE_TIMEOUT_MS",
    "LITTLE_CODER_SUBAGENT",
    "LITTLE_CODER_NO_HTTP_IDLE_TIMEOUT",
  ];

  beforeEach(() => {
    for (const k of keys) saved[k] = process.env[k];
    home = mkdtempSync(join(tmpdir(), "lc-hit-home-"));
    pkg = mkdtempSync(join(tmpdir(), "lc-hit-pkg-"));
    process.env.PI_CODING_AGENT_DIR = home;
    process.env.LITTLE_CODER_PKG_ROOT = pkg;
    for (const k of [
      "LITTLE_CODER_HTTP_IDLE_TIMEOUT_MS",
      "LITTLE_CODER_SUBAGENT",
      "LITTLE_CODER_NO_HTTP_IDLE_TIMEOUT",
    ])
      delete process.env[k];
    clearLittleCoderScopeCache();
    clearGlobalSettingsDocCache();
  });

  afterEach(() => {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    rmSync(home, { recursive: true, force: true });
    rmSync(pkg, { recursive: true, force: true });
    clearLittleCoderScopeCache();
    clearGlobalSettingsDocCache();
  });

  const writeGlobal = (doc: unknown) =>
    writeFileSync(join(home, "settings.json"), JSON.stringify(doc));

  it("picks up little_coder.http_idle_timeout_ms from the global scope", async () => {
    const { readHttpIdleTimeoutConfig } =
      await import("../_shared/http-idle-timeout.mjs");
    writeGlobal({ little_coder: { http_idle_timeout_ms: 123456 } });
    expect(readHttpIdleTimeoutConfig().settingValue).toBe(123456);
  });

  it("picks up pi's top-level httpIdleTimeoutMs", async () => {
    const { readHttpIdleTimeoutConfig } =
      await import("../_shared/http-idle-timeout.mjs");
    writeGlobal({ httpIdleTimeoutMs: 60000, little_coder: {} });
    const cfg = readHttpIdleTimeoutConfig();
    expect(cfg.piValue).toBe(60000);
    expect(cfg.settingValue).toBeUndefined();
  });

  it("drives the end-to-end decision from files alone", async () => {
    const { readHttpIdleTimeoutConfig } =
      await import("../_shared/http-idle-timeout.mjs");
    writeGlobal({
      httpIdleTimeoutMs: 60000,
      little_coder: { http_idle_timeout_ms: "disabled" },
    });
    expect(resolveHttpIdleTimeoutMs(readHttpIdleTimeoutConfig())).toEqual({
      ms: 0,
      source: "setting",
    });
  });

  it("ignores an untrusted project scope for this key", async () => {
    const { readHttpIdleTimeoutConfig } =
      await import("../_shared/http-idle-timeout.mjs");
    writeGlobal({ little_coder: { http_idle_timeout_ms: 1000 } });
    const proj = mkdtempSync(join(tmpdir(), "lc-hit-proj-"));
    try {
      mkdirSync(join(proj, ".pi"), { recursive: true });
      writeFileSync(
        join(proj, ".pi", "settings.json"),
        JSON.stringify({ little_coder: { http_idle_timeout_ms: 999000 } }),
      );
      // No project-trust grant recorded in the global doc → the project
      // value must not be readable.
      expect(readHttpIdleTimeoutConfig(proj).settingValue).toBe(1000);
      // With a trust grant recorded, the project value wins.
      writeGlobal({
        little_coder: { http_idle_timeout_ms: 1000 },
        defaultProjectTrust: "always",
      });
      clearLittleCoderScopeCache();
      _clearTrustCacheForTests();
      expect(readHttpIdleTimeoutConfig(proj).settingValue).toBe(999000);
    } finally {
      _clearTrustCacheForTests();
      rmSync(proj, { recursive: true, force: true });
    }
  });
});

// ── (b) enforcement, against real undici ──────────────────────────────────

/** The dispatcher shape pi builds in core/http-dispatcher.js. */
function piShapedDispatcher(timeoutMs: number) {
  const d = new EnvHttpProxyAgent({
    allowH2: false,
    proxyTunnel: true,
    bodyTimeout: timeoutMs,
    headersTimeout: timeoutMs,
    connect: { autoSelectFamilyAttemptTimeout: 2000 },
  });
  // pi's withUndiciErrorListener equivalent (see the module doc).
  try {
    (d as unknown as { on: (e: string, cb: () => void) => void }).on(
      "error",
      () => {},
    );
  } catch {
    /* not an EventEmitter in this undici version — pi guards the same way */
  }
  return d;
}

describe("applyHttpIdleTimeoutMs against real undici + a slow socket", () => {
  const original = getGlobalDispatcher();
  const savedEnv: Record<string, string | undefined> = {};
  let home: string;

  // Hermetic resolution: an EMPTY agent dir, so "nothing is configured" means
  // nothing on THIS machine, not "nothing in the developer's real settings".
  beforeEach(() => {
    for (const k of [
      "PI_CODING_AGENT_DIR",
      "LITTLE_CODER_PKG_ROOT",
      "LITTLE_CODER_SUBAGENT",
      "LITTLE_CODER_HTTP_IDLE_TIMEOUT_MS",
      "LITTLE_CODER_NO_HTTP_IDLE_TIMEOUT",
    ])
      savedEnv[k] = process.env[k];
    home = mkdtempSync(join(tmpdir(), "lc-hit-e2e-"));
    writeFileSync(join(home, "settings.json"), JSON.stringify({}));
    process.env.PI_CODING_AGENT_DIR = home;
    process.env.LITTLE_CODER_PKG_ROOT = home;
    delete process.env.LITTLE_CODER_SUBAGENT;
    delete process.env.LITTLE_CODER_HTTP_IDLE_TIMEOUT_MS;
    delete process.env.LITTLE_CODER_NO_HTTP_IDLE_TIMEOUT;
    clearLittleCoderScopeCache();
    clearGlobalSettingsDocCache();
  });

  afterEach(async () => {
    setGlobalDispatcher(original);
    for (const k of Object.keys(savedEnv)) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    rmSync(home, { recursive: true, force: true });
    clearLittleCoderScopeCache();
    clearGlobalSettingsDocCache();
  });

  async function startServer(
    delayMs: number,
  ): Promise<{ url: string; stop: () => Promise<void> }> {
    const srv = createServer((_req, res) => {
      setTimeout(() => {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("first token");
      }, delayMs);
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const port = (srv.address() as { port: number }).port;
    return {
      url: `http://127.0.0.1:${port}/slow`,
      stop: () =>
        new Promise<void>((r) => {
          srv.closeAllConnections?.();
          srv.close(() => r());
        }),
    };
  }

  it("rewrites the timeout in place: a late header that used to abort now succeeds", async () => {
    const { url, stop } = await startServer(1200);
    const dispatcher = piShapedDispatcher(300);
    setGlobalDispatcher(dispatcher);
    try {
      // Baseline: 300 ms headers timeout is genuinely in force (this is the
      // failure mode a pipeline phase hits at pi's 5-min default).
      await expect(fetch(url)).rejects.toThrow();

      const res = applyHttpIdleTimeoutMs(6000);
      expect(res.ok).toBe(true);
      expect(res.patched.length).toBeGreaterThan(0);
      // pi's dispatcher object is reused, not replaced.
      expect(getGlobalDispatcher()).toBe(dispatcher);

      const r = await fetch(url);
      expect(r.status).toBe(200);
      expect(await r.text()).toBe("first token");
    } finally {
      await stop();
    }
  }, 20000);

  it("re-rewriting shrinks it again, so a later decision is not sticky", async () => {
    const { url, stop } = await startServer(1200);
    setGlobalDispatcher(piShapedDispatcher(6000));
    try {
      expect(applyHttpIdleTimeoutMs(9000).ok).toBe(true);
      expect((await fetch(url)).status).toBe(200); // generous: survives

      // The connection is warm now, so the tightening must reach the live
      // Client instance the Pool keeps in its client array (not just the
      // option bags that future clients would read).
      const tighten = applyHttpIdleTimeoutMs(250);
      expect(tighten.ok).toBe(true);
      expect(tighten.patched.join("|")).toMatch(/#\d+\]\[headers timeout\]/u);

      await expect(fetch(url)).rejects.toThrow(); // tightened: fails again
    } finally {
      await stop();
    }
  }, 20000);

  it("0 disables the timeout entirely", async () => {
    const { url, stop } = await startServer(1500);
    setGlobalDispatcher(piShapedDispatcher(300));
    try {
      await expect(fetch(url)).rejects.toThrow();
      expect(applyHttpIdleTimeoutMs(0).ok).toBe(true);
      expect((await fetch(url)).status).toBe(200);
    } finally {
      await stop();
    }
  }, 20000);

  it("installHttpIdleTimeout enforces the resolved decision for a child", async () => {
    process.env.LITTLE_CODER_SUBAGENT = "1";
    const { url, stop } = await startServer(1200);
    setGlobalDispatcher(piShapedDispatcher(300));
    try {
      const res = installHttpIdleTimeout();
      // Nothing configured (empty settings dir) → the raised child default,
      // and the slow socket now answers successfully instead of aborting.
      expect(res.source).toBe("default-child");
      expect(res.ms).toBe(DEFAULT_CHILD_HTTP_IDLE_TIMEOUT_MS);
      expect(res.applied).toBe(true);
      expect((await fetch(url)).status).toBe(200);
    } finally {
      await stop();
    }
  }, 20000);

  it("leaves pi alone in an interactive session when nothing is configured", async () => {
    const dispatcher = piShapedDispatcher(300);
    setGlobalDispatcher(dispatcher);
    const res = installHttpIdleTimeout();
    expect(res).toMatchObject({ ms: null, applied: false });
    // Untouched: still pi's 300 ms (read back off the same object), and the
    // dispatcher object itself is the one pi installed.
    expect(getGlobalDispatcher()).toBe(dispatcher);
    expect(readTimeoutsFrom(dispatcher).every((v) => v === 300)).toBe(true);
  });
});

/** Walk a dispatcher the same way the module does and collect timeout numbers. */
function readTimeoutsFrom(root: unknown): number[] {
  const out: number[] = [];
  const seen = new Set<unknown>();
  const queue: unknown[] = [root];
  while (queue.length && out.length < 64) {
    const node = queue.shift();
    if (!node || typeof node !== "object" || seen.has(node)) continue;
    seen.add(node);
    for (const sym of Object.getOwnPropertySymbols(node as object)) {
      const name = String(sym.description);
      const value = (node as Record<symbol, unknown>)[sym];
      if (name === "headers timeout" || name === "body timeout") {
        if (typeof value === "number") out.push(value);
      } else if (name === "options" && value && typeof value === "object") {
        for (const f of ["headersTimeout", "bodyTimeout"] as const) {
          const v = (value as Record<string, unknown>)[f];
          if (typeof v === "number") out.push(v);
        }
      } else if (value instanceof Map) {
        for (const v of value.values()) queue.push(v);
      } else if (
        value &&
        (typeof value === "object" || typeof value === "function")
      ) {
        queue.push(value);
      }
    }
  }
  return out;
}

describe("applyHttpIdleTimeoutMs internals", () => {
  it("patches both the stored options bag and a live client's own fields", () => {
    const kOptions = Symbol("options");
    const kClients = Symbol("clients");
    const kHeaders = Symbol("headers timeout");
    const kBody = Symbol("body timeout");
    const kNoProxy = Symbol("no proxy agent");

    const client: Record<symbol, unknown> = {
      [kHeaders]: 300000,
      [kBody]: 300000,
      dispatch() {},
    } as any;
    const innerAgent: Record<symbol, unknown> = {
      [kOptions]: {
        headersTimeout: 300000,
        bodyTimeout: 300000,
        allowH2: false,
      },
      [kClients]: new Map([["http://x#http1-only", client]]),
      dispatch() {},
    } as any;
    const root: Record<symbol, unknown> = {
      [kNoProxy]: innerAgent,
      dispatch() {},
    } as any;

    const res = applyHttpIdleTimeoutMs(900000, root as never);
    expect(res.ok).toBe(true);
    expect(
      (innerAgent[kOptions] as Record<string, unknown>).headersTimeout,
    ).toBe(900000);
    expect((innerAgent[kOptions] as Record<string, unknown>).bodyTimeout).toBe(
      900000,
    );
    expect(client[kHeaders]).toBe(900000);
    expect(client[kBody]).toBe(900000);
    expect(res.patched.join("|")).toMatch(/clients:/);
  });

  it("is idempotent: a second pass reports nothing left to change", () => {
    const kOptions = Symbol("options");
    const root: Record<symbol, unknown> = {
      dispatch() {},
      [Symbol("no proxy agent")]: {
        dispatch() {},
        [kOptions]: { headersTimeout: 5000, bodyTimeout: 5000 },
      },
    } as any;
    expect(applyHttpIdleTimeoutMs(5000, root as never).ok).toBe(true);
    const second = applyHttpIdleTimeoutMs(5000, root as never);
    expect(second.ok).toBe(true); // already at the value — that IS success
    expect(second.patched).toEqual([]);
    expect(second.already).toBeGreaterThanOrEqual(2);
  });

  it("fails safe on a dispatcher that holds no timeouts (never throws)", () => {
    const res = applyHttpIdleTimeoutMs(1000, { dispatch() {} } as never);
    expect(res.ok).toBe(false);
    expect(res.patched).toEqual([]);
    expect(res.reason).toMatch(/no headersTimeout/u);
  });

  it("refuses invalid ms and a missing dispatcher", () => {
    expect(applyHttpIdleTimeoutMs(-5).ok).toBe(false);
    expect(applyHttpIdleTimeoutMs(1.5).ok).toBe(false);
    expect(applyHttpIdleTimeoutMs("900" as never).ok).toBe(false);
    expect(applyHttpIdleTimeoutMs(1000, undefined as never).ok).toBe(false);
  });

  it("survives a cyclic dispatcher graph (bounded walk)", () => {
    const kOptions = Symbol("options");
    const a: any = {
      dispatch() {},
      [kOptions]: { headersTimeout: 1, bodyTimeout: 1 },
    };
    a[Symbol("no proxy agent")] = a;
    const res = applyHttpIdleTimeoutMs(7000, a);
    expect(res.ok).toBe(true);
    expect(a[kOptions].headersTimeout).toBe(7000);
    expect(a[kOptions].bodyTimeout).toBe(7000);
  });

  it("reaches live clients through undici's Pool client ARRAY", () => {
    // Mirrors the real 8.x shape discovered against undici: Agent → clients
    // Map → Pool → clients ARRAY → Client (whose own symbol fields govern a
    // warm connection).
    const kOptions = Symbol("options");
    const kClients = Symbol("clients");
    const kHeaders = Symbol("headers timeout");
    const kBody = Symbol("body timeout");
    const warm = { [kHeaders]: 300000, [kBody]: 300000, dispatch() {} };
    const pool = {
      [kOptions]: { headersTimeout: 300000, bodyTimeout: 300000 },
      [kClients]: [warm],
      dispatch() {},
    };
    const agent = {
      [kOptions]: { headersTimeout: 300000, bodyTimeout: 300000 },
      [kClients]: new Map([["http://h#http1-only", pool]]),
      dispatch() {},
    };
    const root = { [Symbol("no proxy agent")]: agent, dispatch() {} };

    const res = applyHttpIdleTimeoutMs(900000, root);
    expect(res.ok).toBe(true);
    expect(warm[kHeaders]).toBe(900000);
    expect(warm[kBody]).toBe(900000);
    expect(pool[kOptions].headersTimeout).toBe(900000);
    expect(res.patched.filter((p) => p.includes("#0")).length).toBe(2);
  });

  it("does not scribble on class instances the walk happens to reach", () => {
    class Socketish {
      constructor() {
        (this as any).dispatch = () => {};
        (this as any).headersTimeout = 5; // a dispatcher's own field: in scope
      }
    }
    class NotAnOptionsBag {
      constructor() {
        (this as any).headersTimeout = 5;
        (this as any).bodyTimeout = 6;
      }
    }
    const dispatcher: { dispatch: () => void; [key: symbol]: unknown } = {
      dispatch() {},
      [Symbol("no proxy agent")]: {
        dispatch() {},
        [Symbol("options")]: { headersTimeout: 5, bodyTimeout: 6 },
      },
    };
    const kSocket = Symbol("socket");
    const kPool = Symbol("pool");
    type Bag = { headersTimeout: number; bodyTimeout: number };
    // A non-plain, non-dispatcher object with numeric timeout fields must be
    // left alone even though it is reachable.
    dispatcher[kSocket] = new NotAnOptionsBag();
    const socketish = new Socketish();
    dispatcher[kPool] = socketish;

    applyHttpIdleTimeoutMs(900, dispatcher);
    expect((dispatcher[kSocket] as Bag).headersTimeout).toBe(5); // untouched
    expect((dispatcher[kSocket] as Bag).bodyTimeout).toBe(6); // untouched
    expect((socketish as any).headersTimeout as any).toBe(900); // a dispatcher's field is in scope
  });
});

// ── the extension's wiring ────────────────────────────────────────────────

describe("http-idle-timeout extension", () => {
  const saved: Record<string, string | undefined> = {};
  let home: string;

  beforeEach(() => {
    for (const k of [
      "PI_CODING_AGENT_DIR",
      "LITTLE_CODER_PKG_ROOT",
      "LITTLE_CODER_SUBAGENT",
      "LITTLE_CODER_HTTP_IDLE_TIMEOUT_MS",
      "LITTLE_CODER_NO_HTTP_IDLE_TIMEOUT",
      "LITTLE_CODER_HTTP_IDLE_TIMEOUT_DEBUG",
    ])
      saved[k] = process.env[k];
    home = mkdtempSync(join(tmpdir(), "lc-hit-ext-"));
    process.env.PI_CODING_AGENT_DIR = home;
    process.env.LITTLE_CODER_PKG_ROOT = home;
    delete process.env.LITTLE_CODER_NO_HTTP_IDLE_TIMEOUT;
    delete process.env.LITTLE_CODER_HTTP_IDLE_TIMEOUT_DEBUG;
    delete process.env.LITTLE_CODER_HTTP_IDLE_TIMEOUT_MS;
    writeFileSync(join(home, "settings.json"), JSON.stringify({}));
    clearLittleCoderScopeCache();
    clearGlobalSettingsDocCache();
  });

  afterEach(() => {
    for (const k of Object.keys(saved)) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    rmSync(home, { recursive: true, force: true });
    clearLittleCoderScopeCache();
    clearGlobalSettingsDocCache();
  });

  function register() {
    const { pi, handlers } = createMockPi();
    const commands: Record<
      string,
      {
        description: string;
        handler: (args: string, ctx: unknown) => Promise<void>;
      }
    > = {};
    (pi.registerCommand as ReturnType<typeof vi.fn>).mockImplementation(
      (name: string, def: never) => {
        commands[name] = def;
      },
    );
    extension(pi as never);
    return { pi, handlers, commands };
  }

  const makeCtx = (hasUI = true) => ({
    hasUI,
    ui: { notify: vi.fn() },
  });

  it("registers the command and a before_agent_start hook", () => {
    const { commands, handlers } = register();
    expect(commands["http-idle-timeout"]).toBeTruthy();
    expect(commands["http-idle-timeout"].description).toMatch(/idle timeout/u);
    expect(handlers["before_agent_start"]).toHaveLength(1);
  });

  it("logs the decision and its source under the debug switch", () => {
    process.env.LITTLE_CODER_SUBAGENT = "1";
    process.env.LITTLE_CODER_HTTP_IDLE_TIMEOUT_DEBUG = "true";
    const seen: string[] = [];
    const spy = vi
      .spyOn(console, "error")
      .mockImplementation((...args: unknown[]) => {
        seen.push(args.join(" "));
      });
    try {
      setGlobalDispatcher(piShapedDispatcher(300000));
      register();
    } finally {
      spy.mockRestore();
      delete process.env.LITTLE_CODER_HTTP_IDLE_TIMEOUT_DEBUG;
    }
    expect(seen.length).toBe(1);
    expect(seen[0]).toContain("[http-idle-timeout] init:");
    expect(seen[0]).toContain("15 min");
    expect(seen[0]).toContain("subagent child");
    expect(seen[0]).toMatch(/\d+ field/u);
  });

  it("stays quiet without the debug switch", () => {
    process.env.LITTLE_CODER_SUBAGENT = "1";
    delete process.env.LITTLE_CODER_HTTP_IDLE_TIMEOUT_DEBUG;
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      setGlobalDispatcher(piShapedDispatcher(300000));
      register();
    } finally {
      const calls = spy.mock.calls.length;
      spy.mockRestore();
      expect(calls).toBe(0);
    }
  });

  it("applies the child default at init when it is a subagent", () => {
    process.env.LITTLE_CODER_SUBAGENT = "1";
    const dispatcher = piShapedDispatcher(300000);
    setGlobalDispatcher(dispatcher);
    register();
    expect(
      readTimeoutsFrom(dispatcher).every(
        (v) => v === DEFAULT_CHILD_HTTP_IDLE_TIMEOUT_MS,
      ),
    ).toBe(true);
  });

  it("does not touch an interactive session's dispatcher when nothing is configured", () => {
    delete process.env.LITTLE_CODER_SUBAGENT;
    const dispatcher = piShapedDispatcher(300000);
    setGlobalDispatcher(dispatcher);
    register();
    expect(readTimeoutsFrom(dispatcher).every((v) => v === 300000)).toBe(true);
  });

  it("applies an explicit env value in an interactive session too", () => {
    delete process.env.LITTLE_CODER_SUBAGENT;
    process.env.LITTLE_CODER_HTTP_IDLE_TIMEOUT_MS = "45000";
    const dispatcher = piShapedDispatcher(300000);
    setGlobalDispatcher(dispatcher);
    register();
    expect(readTimeoutsFrom(dispatcher).every((v) => v === 45000)).toBe(true);
  });

  it("honors pi's own httpIdleTimeoutMs in a child", () => {
    process.env.LITTLE_CODER_SUBAGENT = "1";
    writeFileSync(
      join(home, "settings.json"),
      JSON.stringify({ httpIdleTimeoutMs: 120000 }),
    );
    clearGlobalSettingsDocCache();
    const dispatcher = piShapedDispatcher(300000);
    setGlobalDispatcher(dispatcher);
    register();
    expect(readTimeoutsFrom(dispatcher).every((v) => v === 120000)).toBe(true);
  });

  it("re-applies after pi rebuilds the dispatcher (interactive settings change)", async () => {
    delete process.env.LITTLE_CODER_SUBAGENT;
    process.env.LITTLE_CODER_HTTP_IDLE_TIMEOUT_MS = "45000";
    setGlobalDispatcher(piShapedDispatcher(300000));
    const { handlers } = register();

    // pi re-configured the dispatcher (as interactive-mode does on a settings
    // change) — with the ORIGINAL 5-min values.
    const rebuilt = piShapedDispatcher(300000);
    setGlobalDispatcher(rebuilt);
    await handlers["before_agent_start"][0]({});
    expect(readTimeoutsFrom(rebuilt).every((v) => v === 45000)).toBe(true);
  });

  it("is a no-op per turn when nothing changed (does not touch the dispatcher)", async () => {
    process.env.LITTLE_CODER_SUBAGENT = "1";
    const dispatcher = piShapedDispatcher(300000);
    setGlobalDispatcher(dispatcher);
    const { handlers } = register();
    const before = readTimeoutsFrom(dispatcher).join(",");
    await handlers["before_agent_start"][0]({});
    await handlers["before_agent_start"][0]({});
    expect(readTimeoutsFrom(dispatcher).join(",")).toBe(before);
  });

  it("/http-idle-timeout reports the effective value and its source", async () => {
    process.env.LITTLE_CODER_SUBAGENT = "1";
    const { commands } = register();
    const ctx = makeCtx();
    await commands["http-idle-timeout"].handler("", ctx);
    const msg = String(ctx.ui.notify.mock.calls[0][0]);
    expect(msg).toMatch(/Effective: 15 min/u);
    expect(msg).toMatch(/subagent child/u);
    expect(ctx.ui.notify.mock.calls[0][1]).toBe("info");
  });

  it("/http-idle-timeout 900s writes the setting and applies it live", async () => {
    process.env.LITTLE_CODER_SUBAGENT = "1";
    const dispatcher = piShapedDispatcher(300000);
    setGlobalDispatcher(dispatcher);
    const { commands } = register();
    const ctx = makeCtx();
    await commands["http-idle-timeout"].handler("900s", ctx);
    expect(readTimeoutsFrom(dispatcher).every((v) => v === 900000)).toBe(true);
    const doc = JSON.parse(readFileSync(join(home, "settings.json"), "utf-8"));
    expect(doc.little_coder.http_idle_timeout_ms).toBe(900000);
    expect(String(ctx.ui.notify.mock.calls.at(-1)![0])).toMatch(
      /900000|15 min/u,
    );
  });

  it("/http-idle-timeout disabled writes 0", async () => {
    const { commands } = register();
    await commands["http-idle-timeout"].handler("disabled", makeCtx());
    clearGlobalSettingsDocCache();
    const { readHttpIdleTimeoutConfig } =
      await import("../_shared/http-idle-timeout.mjs");
    expect(readHttpIdleTimeoutConfig().settingValue).toBe(0);
  });

  it("/http-idle-timeout off removes the key and falls back", async () => {
    writeFileSync(
      join(home, "settings.json"),
      JSON.stringify({ little_coder: { http_idle_timeout_ms: 5000 } }),
    );
    clearLittleCoderScopeCache();
    const { commands } = register();
    await commands["http-idle-timeout"].handler("off", makeCtx());
    clearLittleCoderScopeCache();
    const doc = JSON.parse(readFileSync(join(home, "settings.json"), "utf-8"));
    expect("http_idle_timeout_ms" in (doc.little_coder ?? {})).toBe(false);
  });

  it("rejects an unusable value without writing anything", async () => {
    writeFileSync(
      join(home, "settings.json"),
      JSON.stringify({ little_coder: {} }),
    );
    clearLittleCoderScopeCache();
    const { commands } = register();
    const ctx = makeCtx();
    await commands["http-idle-timeout"].handler("five minutes", ctx);
    expect(ctx.ui.notify.mock.calls[0][1]).toBe("error");
    const doc = JSON.parse(readFileSync(join(home, "settings.json"), "utf-8"));
    expect(doc.little_coder).toEqual({});
  });
});

describe("parseTimeoutArg", () => {
  it("understands the documented spellings", () => {
    expect(parseTimeoutArg("900000")).toBe(900000);
    expect(parseTimeoutArg("900s")).toBe(900000);
    expect(parseTimeoutArg("15m")).toBe(900000);
    expect(parseTimeoutArg(" 15 min ")).toBe(900000);
    expect(parseTimeoutArg("2sec")).toBe(2000);
    expect(parseTimeoutArg("500ms")).toBe(500);
    expect(parseTimeoutArg("disabled")).toBe(0);
    expect(parseTimeoutArg("0")).toBe(0);
    expect(parseTimeoutArg("off")).toBe(-1);
    expect(parseTimeoutArg("pi")).toBe(-1);
    expect(parseTimeoutArg("")).toBeNull();
    expect(parseTimeoutArg("soon")).toBeNull();
    expect(parseTimeoutArg("15h")).toBeNull();
    expect(parseTimeoutArg("-5")).toBeNull();
  });
});
