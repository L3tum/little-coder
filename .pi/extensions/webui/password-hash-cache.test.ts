/**
 * P1: the web-UI password-hash read is consulted on EVERY /api/* and /events
 * request (the server's lazy getPasswordHash callback), so the CACHED reader
 * must reuse the parsed value while the settings file is unchanged and pick a
 * set/clear up on the next request. We verify caching transparently via the
 * real fs seam: count the readFileSync calls the (destructured) import in
 * little-coder-settings.mjs sees. A module mock with a runtime counter is the
 * only seam (node:fs exports are not spy-able in-place) — a cache HIT performs
 * no readFileSync at all.
 */
import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, writeFileSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  readWebUiPasswordHash,
  readWebUiPasswordHashCached,
} from "../_shared/webui-state.mjs";

const fsReadState = vi.hoisted(() => ({ paths: [] as string[] }));
vi.mock("node:fs", async (importOriginal) => {
  const actual: any = await importOriginal();
  return {
    ...actual,
    readFileSync: (p: any, ...rest: any[]) => {
      fsReadState.paths.push(String(p));
      return actual.readFileSync(p, ...rest);
    },
  };
});

/** How many readFileSync calls hit the given (settings) path so far. */
function readsTo(path: string): number {
  return fsReadState.paths.filter((p) => p === path).length;
}

const tmpRoots: string[] = [];
const prevAgentDir = process.env.PI_CODING_AGENT_DIR;

function mkTmp(name: string): string {
  const p = mkdtempSync(join(tmpdir(), `lc-${name}-`));
  tmpRoots.push(p);
  return p;
}

beforeEach(() => {
  process.env.PI_CODING_AGENT_DIR = mkTmp("pwd-cache");
  fsReadState.paths = [];
});

afterEach(() => {
  if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
  while (tmpRoots.length > 0) {
    const p = tmpRoots.pop()!;
    rmSync(p, { recursive: true, force: true });
  }
});

describe("readWebUiPasswordHashCached (P1)", () => {
  it("sees the set password, reuses the parse while unchanged, picks up a change", () => {
    const sp = join(process.env.PI_CODING_AGENT_DIR!, "settings.json");
    const rec1 = { v: 2, salt: "00", iter: 1000, hash: "aa" };
    const rec2 = { v: 2, salt: "11", iter: 1000, hash: "bb" };
    // Explicit, distinct mtimes (1 s apart) so the mtimeMs freshness key
    // flips even on a coarse-mtime filesystem — mirrors the set/clear flow,
    // whose atomic rename also changes mtime.
    const t = Date.now();

    writeFileSync(
      sp,
      JSON.stringify({ little_coder: { web_ui_password_hash: rec1 } }),
    );
    utimesSync(sp, new Date(t), new Date(t));

    // First request: reads + parses the settings file, sees the password.
    expect(readWebUiPasswordHashCached()).toEqual(rec1);
    expect(readsTo(sp)).toBe(1);

    // Repeated requests within the TTL + unchanged mtime → NO re-read.
    expect(readWebUiPasswordHashCached()).toEqual(rec1);
    expect(readWebUiPasswordHashCached()).toEqual(rec1);
    expect(readsTo(sp)).toBe(1); // the parse was reused, not re-read

    // A set/clear rewrites the settings file (new mtimeMs) → the next request
    // re-reads and picks up the new value with no restart.
    writeFileSync(
      sp,
      JSON.stringify({ little_coder: { web_ui_password_hash: rec2 } }),
    );
    utimesSync(sp, new Date(t + 1_000_000), new Date(t + 1_000_000));
    expect(readWebUiPasswordHashCached()).toEqual(rec2);
    expect(readsTo(sp)).toBe(2); // re-read only on the mtime change
  });

  it("caches a legitimate null (no password → open) so idle requests are free", () => {
    const sp = join(process.env.PI_CODING_AGENT_DIR!, "settings.json");
    writeFileSync(sp, JSON.stringify({ little_coder: {} }));
    expect(readWebUiPasswordHashCached()).toBeNull();
    expect(readsTo(sp)).toBe(1);
    expect(readWebUiPasswordHashCached()).toBeNull();
    expect(readWebUiPasswordHashCached()).toBeNull();
    expect(readsTo(sp)).toBe(1); // the null was cached too
  });

  it("returns null when the settings file is missing", () => {
    expect(readWebUiPasswordHashCached()).toBeNull();
    // A missing file is cached as "absent"; a second call still returns null.
    expect(readWebUiPasswordHashCached()).toBeNull();
  });

  it("delegates to the pure reader (same value), and a malformed value is returned as-is", () => {
    const sp = join(process.env.PI_CODING_AGENT_DIR!, "settings.json");
    const rec = { v: 2, salt: "cc", iter: 1, hash: "dd" };
    writeFileSync(
      sp,
      JSON.stringify({ little_coder: { web_ui_password_hash: rec } }),
    );
    // The cached reader must return exactly what the pure reader returns —
    // it memoizes the PARSED value, never normalizing it (fail-closed
    // validation stays in the server).
    expect(readWebUiPasswordHashCached()).toEqual(rec);
    expect(readWebUiPasswordHash()).toEqual(rec);
  });
});
