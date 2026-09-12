import { describe, expect, it, beforeEach, afterEach } from "vitest";
import {
  mkdtempSync,
  rmSync,
  writeFileSync,
  readFileSync,
  symlinkSync,
  realpathSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDirWhitelist } from "./web-ui-dirs.ts";

const tmpRoots: string[] = [];
const prevAgentDir = process.env.PI_CODING_AGENT_DIR;

function mkTmp(name: string): string {
  const p = mkdtempSync(join(tmpdir(), `lc-webui-dirs-${name}-`));
  tmpRoots.push(p);
  return p;
}

function settingsPath(): string {
  return join(process.env.PI_CODING_AGENT_DIR!, "settings.json");
}

function readSettings(): Record<string, unknown> {
  return JSON.parse(readFileSync(settingsPath(), "utf-8")) as Record<
    string,
    unknown
  >;
}

beforeEach(() => {
  process.env.PI_CODING_AGENT_DIR = mkTmp("agent");
});

afterEach(() => {
  if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
  while (tmpRoots.length > 0) {
    const p = tmpRoots.pop()!;
    rmSync(p, { recursive: true, force: true });
  }
});

describe("web-ui-dirs whitelist (createDirWhitelist)", () => {
  it("add on a symlink resolves to the realpath and dedupes a second add of the target", async () => {
    const target = mkTmp("target");
    const link = join(mkTmp("links"), "link");
    symlinkSync(target, link);
    const wl = createDirWhitelist();

    const r1 = await wl.add(link);
    expect(r1).toEqual({ ok: true });
    // Persist the RESOLVED path, not the link.
    expect(wl.list()).toEqual([realpathSync(target)]);
    // A second add of the symlink's TARGET is a no-op dedupe (one entry).
    const r2 = await wl.add(target);
    expect(r2).toEqual({ ok: true });
    expect(wl.list()).toEqual([realpathSync(target)]);
  });

  it("remove matches by resolved path", async () => {
    const target = mkTmp("target");
    const link = join(mkTmp("links"), "link");
    symlinkSync(target, link);
    const wl = createDirWhitelist();
    await wl.add(link);
    expect(wl.list()).toEqual([realpathSync(target)]);

    // rm via the TARGET removes the entry added via the link.
    const r = await wl.remove(target);
    expect(r).toEqual({ ok: true });
    expect(wl.list()).toEqual([]);
    // A second remove is a friendly error, not a crash.
    const r2 = await wl.remove(target);
    expect(r2.ok).toBe(false);
    expect(r2.error).toContain("not in the allowlist");
  });

  it("a corrupt (Array) little_coder namespace is replaced wholesale, not spread", async () => {
    // Hand-corrupted settings: little_coder is an Array — spreading it into
    // an object must never happen (it would clobber the file).
    writeFileSync(
      settingsPath(),
      JSON.stringify({ little_coder: ["junk", 1], other: "kept" }),
    );
    const dir = mkTmp("spawn");
    const wl = createDirWhitelist();

    const r = await wl.add(dir);
    expect(r).toEqual({ ok: true });

    const doc = readSettings();
    expect(Array.isArray(doc.little_coder)).toBe(false);
    expect(doc.little_coder).toEqual({
      web_ui_allowed_dirs: [realpathSync(dir)],
    });
    // Other top-level keys survive the wholesale namespace replacement.
    expect(doc.other).toBe("kept");
  });
});
