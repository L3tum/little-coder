import { describe, expect, it, beforeEach, afterEach } from "vitest";
import {
  mkdtempSync,
  rmSync,
  writeFileSync,
  readFileSync,
  existsSync,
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

function storedDirs(): string[] {
  return (
    readSettings().little_coder as {
      web_ui_allowed_dirs: string[];
    }
  ).web_ui_allowed_dirs;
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

  it("deduplicates canonical aliases under the settings lock", async () => {
    const target = mkTmp("locked-target");
    const link = join(mkTmp("locked-links"), "link");
    symlinkSync(target, link);
    const wl = createDirWhitelist();

    const results = await Promise.all([wl.add(target), wl.add(link)]);
    expect(results).toEqual([{ ok: true }, { ok: true }]);
    expect(storedDirs()).toEqual([realpathSync(target)]);
  });

  it("remove deletes every duplicate and dedupes the survivors", async () => {
    const target = mkTmp("duplicate-target");
    const other = mkTmp("duplicate-other");
    const link = join(mkTmp("duplicate-links"), "link");
    symlinkSync(target, link);
    writeFileSync(
      settingsPath(),
      JSON.stringify({
        little_coder: {
          web_ui_allowed_dirs: [target, link, target, other, other],
        },
      }),
    );
    const wl = createDirWhitelist();

    expect(await wl.remove(target)).toEqual({ ok: true });
    expect(storedDirs()).toEqual([realpathSync(other)]);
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

  it("refuses to allowlist the filesystem root and persists nothing", async () => {
    const wl = createDirWhitelist();
    const r = await wl.add("/");
    expect(r.ok).toBe(false);
    expect(r.error).toContain("refusing to allowlist a system directory");
    expect(wl.list()).toEqual([]);
    expect(existsSync(settingsPath())).toBe(false);
  });

  it("refuses shared top-level system roots (but not their sub-paths)", async () => {
    const wl = createDirWhitelist();
    if (process.platform === "win32") {
      const r = await wl.add("C:\\");
      expect(r.ok).toBe(false);
      expect(r.error).toContain("refusing to allowlist a system directory");
    } else {
      // Pick roots that exist on this platform (guarded for CI images
      // where some top-level dirs are absent).
      const existing = ["/etc", "/tmp", "/usr", "/var"].filter(existsSync);
      expect(existing.length).toBeGreaterThan(0);
      for (const root of existing) {
        const r = await wl.add(root);
        expect(r.ok).toBe(false);
        expect(r.error).toContain(
          `refusing to allowlist a system directory: ${root}`,
        );
      }
    }
    expect(wl.list()).toEqual([]);
    // A sub-path of a refused root (mkTmp lives under /tmp) is still
    // allowlistable — only the exact root is refused.
    const sub = mkTmp("subpath");
    expect(await wl.add(sub)).toEqual({ ok: true });
    expect(wl.list()).toEqual([realpathSync(sub)]);
  });

  it("still allowlists a normal project-like directory", async () => {
    const dir = mkTmp("proj");
    const wl = createDirWhitelist();
    expect(await wl.add(dir)).toEqual({ ok: true });
    expect(wl.list()).toEqual([realpathSync(dir)]);
  });
});
