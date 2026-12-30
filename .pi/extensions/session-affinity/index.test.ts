import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { clearLittleCoderScopeCache } from "../_shared/little-coder-settings.mjs";
import {
  normalizeHeaderSpec,
  resolveSessionAffinity,
  applySessionHeaders,
} from "./index.js";

// session-affinity: stamp the pi session id onto every provider request as
// x-session-id (overridable), so llama-swap / Basalt / OpenRouter / gateways
// can keep one conversation pinned to one backend's cache. Covers the two
// pure cores exhaustively, then drives the REAL registered handler.

describe("normalizeHeaderSpec", () => {
  const cases: Array<[string, unknown, string[] | null]> = [
    ["off word", "off", null],
    ["none word", "NONE", null],
    ["empty string", "", null],
    ["whitespace", "   ", null],
    ["false literal", false, null],
    ["zero", 0, null],
    ["true → default", true, ["x-session-id"]],
    ["single", "x-session-id", ["x-session-id"]],
    ["comma + trim + lower", "X-Session-Id , X-Foo", ["x-session-id", "x-foo"]],
    ["dedupe", "a,A", ["a"]],
    ["array", ["A", " b "], ["a", "b"]],
    ["empty array", [], null],
    ["array blanks", ["", "  "], null],
    ["unknown type fails closed", 42, null],
    ["object fails closed", { a: 1 }, null],
  ];
  for (const [name, input, want] of cases) {
    it(name, () => expect(normalizeHeaderSpec(input)).toEqual(want));
  }
});

describe("resolveSessionAffinity", () => {
  it("defaults to x-session-id with nothing configured", () => {
    expect(resolveSessionAffinity({}, undefined)).toEqual({
      enabled: true,
      headers: ["x-session-id"],
    });
  });
  it("env kill switch disables (off/0/false)", () => {
    for (const v of ["off", "0", "false", "no"]) {
      expect(
        resolveSessionAffinity({ LITTLE_CODER_SESSION_AFFINITY: v }, [
          "x-session-id",
        ]).enabled,
      ).toBe(false);
    }
  });
  it("env kill switch beats an explicit header list", () => {
    expect(
      resolveSessionAffinity(
        {
          LITTLE_CODER_SESSION_AFFINITY: "off",
          LITTLE_CODER_SESSION_ID_HEADERS: "a,b",
        },
        undefined,
      ).enabled,
    ).toBe(false);
  });
  it("env header list beats settings", () => {
    expect(
      resolveSessionAffinity({ LITTLE_CODER_SESSION_ID_HEADERS: "x-a,X-B" }, [
        "from-settings",
      ]),
    ).toEqual({ enabled: true, headers: ["x-a", "x-b"] });
  });
  it("a PRESENT empty env list disables, overriding settings", () => {
    expect(
      resolveSessionAffinity({ LITTLE_CODER_SESSION_ID_HEADERS: "" }, [
        "x-session-id",
      ]).enabled,
    ).toBe(false);
  });
  it("falls to the settings value when env is unset", () => {
    expect(
      resolveSessionAffinity({}, ["x-session-affinity", "x-session-id"]),
    ).toEqual({
      enabled: true,
      headers: ["x-session-affinity", "x-session-id"],
    });
  });
  it("settings false disables", () => {
    expect(resolveSessionAffinity({}, false).enabled).toBe(false);
  });
  it("undefined settings → default, not disabled", () => {
    expect(resolveSessionAffinity({}, undefined).headers).toEqual([
      "x-session-id",
    ]);
  });
});

describe("applySessionHeaders", () => {
  it("sets the header when absent", () => {
    const h: Record<string, string | null> = { authorization: "Bearer x" };
    applySessionHeaders(h, "sess-123", ["x-session-id"]);
    expect(h).toEqual({
      authorization: "Bearer x",
      "x-session-id": "sess-123",
    });
  });
  it("never overrides an existing header (any casing)", () => {
    for (const key of ["x-session-id", "X-Session-ID", "X-Session-Id"]) {
      const h: Record<string, string | null> = { [key]: "mine" };
      applySessionHeaders(h, "sess", ["x-session-id"]);
      expect(h[key]).toBe("mine");
      expect(Object.keys(h)).toEqual([key]);
    }
  });
  it("respects an explicit null delete (present → skip)", () => {
    const h: Record<string, string | null> = { "x-session-id": null };
    applySessionHeaders(h, "sess", ["x-session-id"]);
    expect(h).toEqual({ "x-session-id": null });
  });
  it("sets multiple configured headers", () => {
    const h: Record<string, string | null> = {};
    applySessionHeaders(h, "s", ["x-session-id", "x-session-affinity"]);
    expect(h).toEqual({ "x-session-id": "s", "x-session-affinity": "s" });
  });
  it("no-ops on empty/undefined session id", () => {
    for (const sid of ["", undefined]) {
      const h: Record<string, string | null> = {};
      applySessionHeaders(h, sid as string | undefined, ["x-session-id"]);
      expect(h).toEqual({});
    }
  });
  it("does not throw on a non-object header record", () => {
    expect(() =>
      applySessionHeaders(undefined as never, "s", ["x-session-id"]),
    ).not.toThrow();
  });
});

describe("registered before_provider_headers handler", () => {
  let handlers: Map<string, any[]>;
  let pi: any;
  let extension: (pi: any) => void;

  // Hermetic settings env: scratch dirs so we never read the developer's real
  // little_coder config, and a global settings.json we control.
  let agentDir: string;
  let pkgRoot: string;
  let cwd: string;
  const prev = {
    agent: process.env.PI_CODING_AGENT_DIR,
    pkg: process.env.LITTLE_CODER_PKG_ROOT,
    kill: process.env.LITTLE_CODER_SESSION_AFFINITY,
    hdrs: process.env.LITTLE_CODER_SESSION_ID_HEADERS,
  };

  function writeGlobalSettings(ns: Record<string, unknown>) {
    fs.writeFileSync(
      path.join(agentDir, "settings.json"),
      JSON.stringify({ little_coder: ns }),
    );
    clearLittleCoderScopeCache();
  }

  function makeCtx(sessionId: string | undefined) {
    return {
      cwd,
      sessionManager: { getSessionId: () => sessionId },
    };
  }

  async function fire(
    headers: Record<string, string | null>,
    sessionId: string | undefined,
  ) {
    const handler = handlers.get("before_provider_headers")![0];
    await handler(
      { type: "before_provider_headers", headers },
      makeCtx(sessionId),
    );
    return headers;
  }

  beforeEach(async () => {
    agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "sa-agent-"));
    pkgRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sa-pkg-"));
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), "sa-cwd-"));
    process.env.PI_CODING_AGENT_DIR = agentDir;
    process.env.LITTLE_CODER_PKG_ROOT = pkgRoot;
    delete process.env.LITTLE_CODER_SESSION_AFFINITY;
    delete process.env.LITTLE_CODER_SESSION_ID_HEADERS;
    clearLittleCoderScopeCache();

    handlers = new Map();
    pi = {
      on: vi.fn((event: string, handler: any) => {
        handlers.set(event, [...(handlers.get(event) ?? []), handler]);
      }),
    };
    const mod = await import("./index.js");
    extension = mod.default;
  });

  afterEach(() => {
    const restore = (k: string, v: string | undefined) => {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    };
    restore("PI_CODING_AGENT_DIR", prev.agent);
    restore("LITTLE_CODER_PKG_ROOT", prev.pkg);
    restore("LITTLE_CODER_SESSION_AFFINITY", prev.kill);
    restore("LITTLE_CODER_SESSION_ID_HEADERS", prev.hdrs);
    fs.rmSync(agentDir, { recursive: true, force: true });
    fs.rmSync(pkgRoot, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  it("registers the before_provider_headers handler", () => {
    extension(pi);
    expect(handlers.has("before_provider_headers")).toBe(true);
  });

  it("injects x-session-id by default", async () => {
    extension(pi);
    const h = await fire({ authorization: "Bearer k" }, "abc-123");
    expect(h["x-session-id"]).toBe("abc-123");
    expect(h["authorization"]).toBe("Bearer k");
  });

  it("leaves auth / explicit headers untouched", async () => {
    extension(pi);
    const h = await fire({ "X-Session-ID": "existing" }, "abc");
    expect(h["X-Session-ID"]).toBe("existing");
    expect(h["x-session-id"]).toBeUndefined();
  });

  it("does nothing without a session id", async () => {
    extension(pi);
    const h = await fire({}, undefined);
    expect(h).toEqual({});
  });

  it("honors the env kill switch", async () => {
    process.env.LITTLE_CODER_SESSION_AFFINITY = "off";
    extension(pi);
    const h = await fire({}, "abc");
    expect(h).toEqual({});
  });

  it("honors the env header-list override", async () => {
    process.env.LITTLE_CODER_SESSION_ID_HEADERS = "X-Session-Affinity";
    extension(pi);
    const h = await fire({}, "abc");
    expect(h["x-session-affinity"]).toBe("abc");
    expect(h["x-session-id"]).toBeUndefined();
  });

  it("honors the little_coder.session_id_headers global setting", async () => {
    writeGlobalSettings({ session_id_headers: ["x-tenant", "x-session-id"] });
    extension(pi);
    const h = await fire({}, "abc");
    expect(h).toEqual({ "x-tenant": "abc", "x-session-id": "abc" });
  });

  it("a settings false disables the whole feature", async () => {
    writeGlobalSettings({ session_id_headers: false });
    extension(pi);
    const h = await fire({}, "abc");
    expect(h).toEqual({});
  });

  it("a throwing sessionManager never crashes the request", async () => {
    extension(pi);
    const handler = handlers.get("before_provider_headers")![0];
    const ctx = {
      cwd,
      sessionManager: {
        getSessionId: () => {
          throw new Error("boom");
        },
      },
    };
    const headers: Record<string, string | null> = { a: "b" };
    await expect(
      handler({ type: "before_provider_headers", headers }, ctx),
    ).resolves.not.toThrow();
    expect(headers).toEqual({ a: "b" });
  });
});
