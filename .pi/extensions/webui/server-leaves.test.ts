import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import * as server from "./server.mjs";
import * as auth from "./server-auth.mjs";
import * as fleet from "./server-fleet.mjs";
import * as sse from "./server-sse.mjs";
import * as ops from "./server-ops.mjs";
import * as staticLeaf from "./server-static.mjs";
import * as tail from "./server-tail.mjs";

describe("WebUI server leaf boundaries", () => {
  it("preserves every extracted server.mjs export as the same function/value", () => {
    const cases = [
      [
        server,
        auth,
        [
          "sanitizeErrorMessage",
          "AUTH_FAIL_LIMIT",
          "AUTH_FAIL_WINDOW_MS",
          "createAuthThrottle",
          "__getWebUiAuthThrottleRegistry",
          "resetWebUiAuthThrottles",
        ],
      ],
      [server, sse, ["createSseRegistry"]],
      [server, fleet, ["buildFleetSnapshot"]],
      [server, tail, ["TAIL_HISTORY_LIMIT"]],
    ] as const;

    for (const [barrel, leaf, names] of cases) {
      for (const name of names) {
        expect(
          (barrel as Record<string, unknown>)[name],
          `${name} barrel re-export`,
        ).toBe((leaf as Record<string, unknown>)[name]);
      }
    }
  });

  it("keeps fixed-window auth semantics in the auth leaf", () => {
    let now = 0;
    const throttle = auth.createAuthThrottle({
      limit: 2,
      windowMs: 100,
      now: () => now,
    });
    try {
      throttle.recordFailure("127.0.0.1");
      expect(throttle.isThrottled("127.0.0.1")).toBe(false);
      throttle.recordFailure("127.0.0.1");
      expect(throttle.isThrottled("127.0.0.1")).toBe(true);
      now = 101;
      expect(throttle.isThrottled("127.0.0.1")).toBe(false);
    } finally {
      auth.resetWebUiAuthThrottles();
    }
  });

  it("builds the RPC registry leaf with direct tail operations", () => {
    const registry = ops.buildOpRegistry({ CHILD_OPS: {} });
    expect(registry.has("workflow.run")).toBe(true);
    expect(registry.get("tail")?.direct).toBe(true);
    expect(registry.get("child_spawn")).toBeUndefined();
  });

  it("serves static files through the focused CSP/ETag leaf", () => {
    const dir = mkdtempSync(join(tmpdir(), "webui-static-leaf-"));
    try {
      writeFileSync(join(dir, "index.html"), "<html>ok</html>");
      const handler = staticLeaf.createStaticHandler(dir);
      const res = new EventEmitter() as ServerResponse;
      const writeHead = vi.fn();
      const end = vi.fn();
      Object.assign(res, { writeHead, end });
      handler(res, { headers: {} } as IncomingMessage, "/");
      expect(writeHead).toHaveBeenCalledWith(
        200,
        expect.objectContaining({
          "Content-Security-Policy": expect.stringContaining(
            "frame-ancestors 'none'",
          ),
        }),
      );
      const etag = writeHead.mock.calls[0]?.[1]?.ETag;
      const cached = new EventEmitter() as ServerResponse;
      const cachedHead = vi.fn();
      Object.assign(cached, { writeHead: cachedHead, end: vi.fn() });
      handler(
        cached,
        { headers: { "if-none-match": etag } } as IncomingMessage,
        "/",
      );
      expect(cachedHead).toHaveBeenCalledWith(
        304,
        expect.objectContaining({ ETag: etag }),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("allowlists static filenames and contains every realpath", () => {
    const dir = mkdtempSync(join(tmpdir(), "webui-static-security-"));
    const outside = mkdtempSync(join(tmpdir(), "webui-static-outside-"));
    try {
      writeFileSync(join(dir, "index.html"), "<html>ok</html>");
      writeFileSync(join(dir, "secret.js"), "do not expose");
      writeFileSync(join(dir, "wf-history.js"), "history asset");
      writeFileSync(join(outside, "outside.js"), "outside secret");
      // app.js is an allowed public filename, but its target is outside the
      // static root and must not be served through that symlink.
      symlinkSync(join(outside, "outside.js"), join(dir, "app.js"));
      const handler = staticLeaf.createStaticHandler(dir);
      const request = (pathname: string) => {
        const res = new EventEmitter() as ServerResponse;
        const writeHead = vi.fn();
        const end = vi.fn();
        Object.assign(res, { writeHead, end });
        handler(res, { headers: {} } as IncomingMessage, pathname);
        return { writeHead, end };
      };

      const unknown = request("/secret.js");
      expect(unknown.writeHead).toHaveBeenCalledWith(
        404,
        expect.objectContaining({ "Content-Type": "text/plain" }),
      );
      const escaped = request("/app.js");
      expect(escaped.writeHead).toHaveBeenCalledWith(
        403,
        expect.objectContaining({ "Content-Type": "text/plain" }),
      );
      expect(escaped.end).toHaveBeenCalledWith("forbidden");
      expect(escaped.end.mock.calls.flat().join("")).not.toContain(
        "outside secret",
      );

      // A symlink whose realpath stays inside the root remains usable.
      symlinkSync(join(dir, "index.html"), join(dir, "workflow.html"));
      const inside = request("/workflow.html");
      expect(inside.writeHead).toHaveBeenCalledWith(
        200,
        expect.objectContaining({ ETag: expect.any(String) }),
      );
      const history = request("/wf-history.js");
      expect(history.writeHead).toHaveBeenCalledWith(
        200,
        expect.objectContaining({ ETag: expect.any(String) }),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("drops an SSE consumer that exceeds the leaf registry cap", () => {
    const res = new EventEmitter() as ServerResponse;
    const write = vi.fn(() => false);
    const end = vi.fn();
    Object.assign(res, { write, end });
    const registry = sse.createSseRegistry({ maxBufferedBytes: 4 });
    const conn = registry.add(res);

    registry.send(conn, "12345");

    expect(conn.dropped).toBe(true);
    expect(registry.size()).toBe(0);
    expect(end).toHaveBeenCalledOnce();
  });
});
