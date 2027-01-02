import { EventEmitter } from "node:events";
import { linkSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createStaticHandler } from "./server-static.mjs";

// node:fs named exports cannot be spied on in place. This wrapper provides a
// deterministic swap immediately before the static leaf reads its asset. The
// hardened leaf reads an fd; the old path-based leaf followed the new symlink.
const swapState = vi.hoisted(() => ({
  armed: false,
  path: "",
  outside: "",
  swapped: false,
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual: any = await importOriginal();
  return {
    ...actual,
    readFileSync: (p: any, ...rest: any[]) => {
      if (swapState.armed && !swapState.swapped) {
        actual.unlinkSync(swapState.path);
        actual.symlinkSync(swapState.outside, swapState.path);
        swapState.swapped = true;
      }
      return actual.readFileSync(p, ...rest);
    },
  };
});

const tmpRoots: string[] = [];

function mkTmp(name: string): string {
  const path = mkdtempSync(join(tmpdir(), `lc-webui-static-${name}-`));
  tmpRoots.push(path);
  return path;
}

function request(
  handler: ReturnType<typeof createStaticHandler>,
  pathname: string,
) {
  const res = new EventEmitter() as ServerResponse;
  const writeHead = vi.fn();
  const end = vi.fn();
  Object.assign(res, { writeHead, end });
  handler(res, { headers: {} } as IncomingMessage, pathname);
  return { writeHead, end };
}

afterEach(() => {
  swapState.armed = false;
  swapState.path = "";
  swapState.outside = "";
  swapState.swapped = false;
  while (tmpRoots.length > 0) {
    rmSync(tmpRoots.pop()!, { recursive: true, force: true });
  }
});

describe("WebUI static descriptor reads", () => {
  it("keeps a delayed outside symlink swap on the opened descriptor", () => {
    const dir = mkTmp("swap-root");
    const outside = mkTmp("swap-outside");
    const file = join(dir, "index.html");
    const outsideFile = join(outside, "secret.js");
    const inside = "<html>INSIDE SAFE</html>";
    writeFileSync(file, inside);
    writeFileSync(outsideFile, "OUTSIDE SECRET");

    swapState.path = file;
    swapState.outside = outsideFile;
    swapState.swapped = false;
    swapState.armed = true;

    const result = request(createStaticHandler(dir), "/");

    expect(swapState.swapped).toBe(true);
    expect(result.writeHead).toHaveBeenCalledWith(
      200,
      expect.objectContaining({ ETag: expect.any(String) }),
    );
    const body = result.end.mock.calls[0]?.[0]?.toString();
    expect(body).toBe(inside);
    expect(body).not.toContain("OUTSIDE SECRET");
  });

  it("rejects a hard-link-only alias to outside content", () => {
    const dir = mkTmp("hard-root");
    const outside = mkTmp("hard-outside");
    const outsideFile = join(outside, "secret.js");
    writeFileSync(outsideFile, "OUTSIDE SECRET");
    linkSync(outsideFile, join(dir, "app.js"));

    const result = request(createStaticHandler(dir), "/app.js");

    expect(result.writeHead).toHaveBeenCalledWith(
      403,
      expect.objectContaining({ "Content-Type": "text/plain" }),
    );
    const body = result.end.mock.calls.flat().join("");
    expect(body).not.toContain("OUTSIDE SECRET");
  });
});
