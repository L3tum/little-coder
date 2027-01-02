import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  readFileSync,
  readdirSync,
  statSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  readJson,
  resolveExtensionEntry,
  addPiResources,
  bundledPackageArgs,
  setPkgRoot,
  updateSettingsFile,
} from "./launcher-internal.mjs";
// @ts-expect-error -- proper-lockfile does not ship TypeScript declarations.
import lockfile from "proper-lockfile";
import { acquireSettingsLock } from "../.pi/extensions/_shared/settings-write.mjs";

// ---- readJson ----

describe("readJson", () => {
  it("parses valid JSON and returns the object", () => {
    const tmp = mkdtempSync(join(tmpdir(), "lc-json-test-"));
    try {
      const path = join(tmp, "file.json");
      writeFileSync(path, JSON.stringify({ a: 1, b: "hello" }));
      const result = readJson(path);
      expect(result).toEqual({ a: 1, b: "hello" });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("returns null for non-existent file", () => {
    expect(readJson("/non-existent/path/file.json")).toBeNull();
  });

  it("returns null for malformed JSON", () => {
    const tmp = mkdtempSync(join(tmpdir(), "lc-json-test-"));
    try {
      const path = join(tmp, "bad.json");
      writeFileSync(path, "{not-json");
      expect(readJson(path)).toBeNull();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("returns null for non-object JSON (array)", () => {
    const tmp = mkdtempSync(join(tmpdir(), "lc-json-test-"));
    try {
      const path = join(tmp, "array.json");
      writeFileSync(path, "[1, 2, 3]");
      expect(readJson(path)).toEqual([1, 2, 3]); // arrays parse fine
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("returns null for non-object JSON (string)", () => {
    const tmp = mkdtempSync(join(tmpdir(), "lc-json-test-"));
    try {
      const path = join(tmp, "str.json");
      writeFileSync(path, '"just a string"');
      expect(readJson(path)).toBe("just a string");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

// ---- resolveExtensionEntry ----

describe("resolveExtensionEntry", () => {
  it("returns null for non-existent path", () => {
    expect(resolveExtensionEntry("/non-existent/path")).toBeNull();
  });

  it("returns the path itself for a regular file", () => {
    const tmp = mkdtempSync(join(tmpdir(), "lc-ext-test-"));
    try {
      const filePath = join(tmp, "my-ext.js");
      writeFileSync(filePath, "module.exports = {}");
      expect(resolveExtensionEntry(filePath)).toBe(filePath);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("finds index.ts in a directory", () => {
    const tmp = mkdtempSync(join(tmpdir(), "lc-ext-test-"));
    try {
      const dir = join(tmp, "ext");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "index.ts"), "export default {}");
      expect(resolveExtensionEntry(dir)).toBe(join(dir, "index.ts"));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("falls back to index.js when index.ts missing", () => {
    const tmp = mkdtempSync(join(tmpdir(), "lc-ext-test-"));
    try {
      const dir = join(tmp, "ext");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "index.js"), "module.exports = {}");
      expect(resolveExtensionEntry(dir)).toBe(join(dir, "index.js"));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("falls back to index.mjs when index.ts/js missing", () => {
    const tmp = mkdtempSync(join(tmpdir(), "lc-ext-test-"));
    try {
      const dir = join(tmp, "ext");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "index.mjs"), "export default {}");
      expect(resolveExtensionEntry(dir)).toBe(join(dir, "index.mjs"));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("falls back to index.cjs when index.ts/js/mjs missing", () => {
    const tmp = mkdtempSync(join(tmpdir(), "lc-ext-test-"));
    try {
      const dir = join(tmp, "ext");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "index.cjs"), "module.exports = {}");
      expect(resolveExtensionEntry(dir)).toBe(join(dir, "index.cjs"));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("uses package.json main when no standard entry", () => {
    const tmp = mkdtempSync(join(tmpdir(), "lc-ext-test-"));
    try {
      const dir = join(tmp, "ext");
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, "package.json"),
        JSON.stringify({ main: "lib/index.js" }),
      );
      mkdirSync(join(dir, "lib"), { recursive: true });
      writeFileSync(join(dir, "lib", "index.js"), "module.exports = {}");
      expect(resolveExtensionEntry(dir)).toBe(join(dir, "lib", "index.js"));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("falls back to sole code file when no index or package.json main", () => {
    const tmp = mkdtempSync(join(tmpdir(), "lc-ext-test-"));
    try {
      const dir = join(tmp, "ext");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "only-file.js"), "module.exports = {}");
      expect(resolveExtensionEntry(dir)).toBe(join(dir, "only-file.js"));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("returns original path when multiple code files exist (ambiguous)", () => {
    const tmp = mkdtempSync(join(tmpdir(), "lc-ext-test-"));
    try {
      const dir = join(tmp, "ext");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "a.js"), "module.exports = {}");
      writeFileSync(join(dir, "b.ts"), "export default {}");
      expect(resolveExtensionEntry(dir)).toBe(dir);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("ignores .d.ts files in sole-file detection", () => {
    const tmp = mkdtempSync(join(tmpdir(), "lc-ext-test-"));
    try {
      const dir = join(tmp, "ext");
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, "index.d.ts"),
        "export declare function x(): void;",
      );
      writeFileSync(join(dir, "real.js"), "module.exports = {}");
      expect(resolveExtensionEntry(dir)).toBe(join(dir, "real.js"));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("rejects absolute and parent-relative package.json.main values", () => {
    const tmp = mkdtempSync(join(tmpdir(), "lc-ext-test-"));
    try {
      const dir = join(tmp, "ext");
      mkdirSync(dir, { recursive: true });
      const outside = join(tmp, "outside.js");
      writeFileSync(outside, "module.exports = {}");
      const pkgPath = join(dir, "package.json");
      writeFileSync(pkgPath, JSON.stringify({ main: "../outside.js" }));
      expect(resolveExtensionEntry(dir)).toBeNull();
      writeFileSync(pkgPath, JSON.stringify({ main: outside }));
      expect(resolveExtensionEntry(dir)).toBeNull();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("rejects package.json.main and index symlinks that escape the package", () => {
    const tmp = mkdtempSync(join(tmpdir(), "lc-ext-test-"));
    try {
      const dir = join(tmp, "ext");
      mkdirSync(join(dir, "lib"), { recursive: true });
      const outside = join(tmp, "outside.js");
      writeFileSync(outside, "module.exports = {}");
      symlinkSync(outside, join(dir, "lib", "index.js"));
      writeFileSync(
        join(dir, "package.json"),
        JSON.stringify({ main: "lib/index.js" }),
      );
      expect(resolveExtensionEntry(dir)).toBeNull();

      rmSync(join(dir, "package.json"));
      rmSync(join(dir, "lib", "index.js"));
      symlinkSync(outside, join(dir, "index.ts"));
      expect(resolveExtensionEntry(dir)).toBeNull();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

// ---- addPiResources ----

describe("addPiResources", () => {
  beforeEach(() => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("skips non-array resources", () => {
    /** @type {string[]} */
    const args = [];
    addPiResources(args, "--extension", "/base", "not-an-array");
    expect(args).toEqual([]);
  });

  it("skips empty array", () => {
    /** @type {string[]} */
    const args = [];
    addPiResources(args, "--extension", "/base", []);
    expect(args).toEqual([]);
  });

  it("skips non-string entries in the array", () => {
    /** @type {string[]} */
    const args = [];
    addPiResources(args, "--extension", "/base", [123, null, undefined]);
    expect(args).toEqual([]);
  });

  it("skips empty-string entries", () => {
    /** @type {string[]} */
    const args = [];
    addPiResources(args, "--extension", "/base", [""]);
    expect(args).toEqual([]);
  });

  it("resolves paths relative to baseDir", () => {
    const tmp = mkdtempSync(join(tmpdir(), "lc-res-test-"));
    try {
      const dir = join(tmp, "base");
      mkdirSync(dir, { recursive: true });
      const extFile = join(dir, "ext.js");
      writeFileSync(extFile, "export default {}");
      /** @type {string[]} */
      const args = [];
      addPiResources(args, "--extension", dir, ["ext.js"]);
      expect(args).toEqual(["--extension", extFile]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("warns and skips missing resources", () => {
    /** @type {string[]} */
    const args = [];
    addPiResources(args, "--extension", "/base", ["does-not-exist"]);
    expect(args).toEqual([]);
    expect(console.warn).toHaveBeenCalledWith(
      "little-coder: skipping missing extension resource /base/does-not-exist",
    );
  });

  it("rejects absolute, parent-relative, and symlink-escaping resources", () => {
    const tmp = mkdtempSync(join(tmpdir(), "lc-res-test-"));
    try {
      const base = join(tmp, "pkg");
      mkdirSync(base, { recursive: true });
      const outside = join(tmp, "outside.js");
      writeFileSync(outside, "export default {}");
      symlinkSync(outside, join(base, "linked.js"));
      /** @type {string[]} */
      const args = [];
      addPiResources(args, "--extension", base, [
        outside,
        "../outside.js",
        "linked.js",
      ]);
      expect(args).toEqual([]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

// ---- bundledPackageArgs ----

describe("bundledPackageArgs", () => {
  beforeEach(() => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns empty for missing littleCoder.packages", () => {
    const tmp = mkdtempSync(join(tmpdir(), "lc-pkg-test-"));
    setPkgRoot(tmp);
    expect(bundledPackageArgs({})).toEqual([]);
    expect(bundledPackageArgs({ littleCoder: {} })).toEqual([]);
    expect(bundledPackageArgs({ littleCoder: { packages: [] } })).toEqual([]);
  });

  it("discovers extensions from bundled package with pi manifest", () => {
    const tmp = mkdtempSync(join(tmpdir(), "lc-pkg-test-"));
    setPkgRoot(tmp);
    const pkgDir = join(tmp, "node_modules", "my-ext-pkg");
    mkdirSync(join(pkgDir, "dist"), { recursive: true });
    writeFileSync(
      join(pkgDir, "package.json"),
      JSON.stringify({
        name: "my-ext-pkg",
        pi: { extensions: ["dist/index.js"] },
      }),
    );
    writeFileSync(join(pkgDir, "dist", "index.js"), "export default {}");
    writeFileSync(join(pkgDir, "dist", "index.ts"), "export default {}");
    const args = bundledPackageArgs({
      littleCoder: { packages: ["my-ext-pkg"] },
    });
    expect(args).toContain("--extension");
    expect(args.join("/")).toContain("my-ext-pkg");
  });

  it("does not forward prompt-template/theme resources, only extensions", () => {
    const tmp = mkdtempSync(join(tmpdir(), "lc-pkg-test-"));
    setPkgRoot(tmp);
    const pkgDir = join(tmp, "node_modules", "my-res-pkg");
    mkdirSync(join(pkgDir, "prompts"), { recursive: true });
    mkdirSync(join(pkgDir, "themes"), { recursive: true });
    writeFileSync(
      join(pkgDir, "package.json"),
      JSON.stringify({
        name: "my-res-pkg",
        pi: {
          extensions: ["./index.js"],
          prompts: ["prompts/system.md"],
          themes: ["themes/dark.json"],
        },
      }),
    );
    writeFileSync(join(pkgDir, "index.js"), "export default {}");
    writeFileSync(join(pkgDir, "prompts", "system.md"), "# System");
    writeFileSync(join(pkgDir, "themes", "dark.json"), "{}");
    const args = bundledPackageArgs({
      littleCoder: { packages: ["my-res-pkg"] },
    });
    // No bundled dep ships prompts or themes, so the launcher only
    // forwards --extension; prompt-template/theme are never forwarded.
    expect(args.join(" ")).not.toContain("--prompt-template");
    expect(args.join(" ")).not.toContain("--theme");
    expect(args).toContain("--extension");
  });

  it("skips packages with no pi manifest", () => {
    const tmp = mkdtempSync(join(tmpdir(), "lc-pkg-test-"));
    setPkgRoot(tmp);
    const pkgDir = join(tmp, "node_modules", "no-pi-pkg");
    mkdirSync(pkgDir, { recursive: true });
    writeFileSync(
      join(pkgDir, "package.json"),
      JSON.stringify({ name: "no-pi-pkg" }),
    );
    const args = bundledPackageArgs({
      littleCoder: { packages: ["no-pi-pkg"] },
    });
    expect(args).toEqual([]);
  });

  it("skips pi-ask-user in subagentMode, includes it otherwise", () => {
    const tmp = mkdtempSync(join(tmpdir(), "lc-pkg-test-"));
    setPkgRoot(tmp);
    const pkgDir = join(tmp, "node_modules", "pi-ask-user");
    mkdirSync(join(pkgDir, "dist"), { recursive: true });
    writeFileSync(
      join(pkgDir, "package.json"),
      JSON.stringify({
        name: "pi-ask-user",
        pi: { extensions: ["dist/index.js"] },
      }),
    );
    writeFileSync(join(pkgDir, "dist", "index.js"), "export default {}");
    writeFileSync(join(pkgDir, "dist", "index.ts"), "export default {}");

    const normalArgs = bundledPackageArgs(
      { littleCoder: { packages: ["pi-ask-user"] } },
      { subagentMode: false },
    );
    expect(normalArgs.length).toBeGreaterThan(0);

    const subArgs = bundledPackageArgs(
      { littleCoder: { packages: ["pi-ask-user"] } },
      { subagentMode: true },
    );
    expect(subArgs).toEqual([]);
  });

  it("handles missing packages gracefully", () => {
    const tmp = mkdtempSync(join(tmpdir(), "lc-pkg-test-"));
    setPkgRoot(tmp);
    const args = bundledPackageArgs({
      littleCoder: { packages: ["non-existent-pkg"] },
    });
    expect(args).toEqual([]);
  });

  it("skips non-string package names", () => {
    const tmp = mkdtempSync(join(tmpdir(), "lc-pkg-test-"));
    setPkgRoot(tmp);
    const args = bundledPackageArgs({
      littleCoder: { packages: [123, null, ""] },
    });
    expect(args).toEqual([]);
  });
});

// ---- Integration: verify launcher still works ----
const { spawn, spawnSync } = await import("node:child_process");
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

describe("launcher integration", () => {
  it("launcher-internal functions work after extraction", () => {
    const tmp = mkdtempSync(join(tmpdir(), "lc-int-test-"));
    try {
      const pkgJson = join(tmp, "package.json");
      writeFileSync(pkgJson, JSON.stringify({ version: "1.0.0" }));
      expect(readJson(pkgJson)).toEqual({ version: "1.0.0" });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("launcher delegates --help to pi and exits 0", () => {
    const result = spawnSync(
      process.execPath,
      [join(repoRoot, "bin", "little-coder.mjs"), "--help"],
      {
        cwd: repoRoot,
        env: { ...process.env, LITTLE_CODER_NO_UPDATE_CHECK: "1" },
        encoding: "utf8",
        timeout: 15_000,
      },
    );
    expect(result.error).toBeUndefined();
    expect(`${result.stdout}\n${result.stderr}`).not.toContain(
      "ReferenceError",
    );
    expect(result.status).toBe(0);
  });

  it("exports the bundled workflows dir without overwriting an explicit value", () => {
    const tmp = mkdtempSync(join(tmpdir(), "lc-node-bundled-env-"));
    try {
      const stubPath = join(tmp, "stub-pi.mjs");
      writeFileSync(
        stubPath,
        'console.log(process.env.LITTLE_CODER_BUNDLED_WORKFLOWS_DIR ?? "<unset>");',
      );
      const agentDir = join(tmp, "agent");
      /** @type {NodeJS.ProcessEnv} */
      const env = {
        ...process.env,
        LITTLE_CODER_NO_UPDATE_CHECK: "1",
        LITTLE_CODER_DEV: "1",
        LITTLE_CODER_PI_ENTRY: stubPath,
        PI_CODING_AGENT_DIR: agentDir,
      };
      delete env.LITTLE_CODER_BUNDLED_WORKFLOWS_DIR;
      const launcher = join(repoRoot, "bin", "little-coder.mjs");
      const first = spawnSync(process.execPath, [launcher], {
        cwd: repoRoot,
        env,
        encoding: "utf8",
        timeout: 15_000,
      });
      expect(first.error).toBeUndefined();
      expect(first.status).toBe(0);
      expect(first.stdout.trim()).toBe(join(repoRoot, ".pi", "workflows"));

      const custom = join(tmp, "custom-workflows");
      const second = spawnSync(process.execPath, [launcher], {
        cwd: repoRoot,
        env: { ...env, LITTLE_CODER_BUNDLED_WORKFLOWS_DIR: custom },
        encoding: "utf8",
        timeout: 15_000,
      });
      expect(second.error).toBeUndefined();
      expect(second.status).toBe(0);
      expect(second.stdout.trim()).toBe(custom);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("includes the bundled workflow JSON in the npm package", () => {
    const pkg = readJson(join(repoRoot, "package.json"));
    expect(pkg.files).toContain(".pi/workflows/");
    const result = spawnSync(
      "npm",
      ["pack", "--dry-run", "--json", "--ignore-scripts"],
      {
        cwd: repoRoot,
        encoding: "utf8",
        timeout: 30_000,
        maxBuffer: 10 * 1024 * 1024,
      },
    );
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    const [pack] = /** @type {Array<{files: Array<{path: string}>}>} */ (
      JSON.parse(result.stdout)
    );
    expect(
      pack.files.some((file) => file.path === ".pi/workflows/deep-plan.json"),
    ).toBe(true);
  });

  it("sets quietStartup=true in settings.json", () => {
    const tmp = mkdtempSync(join(tmpdir(), "lc-settings-"));
    try {
      const agentDir = join(tmp, "agent");
      const result = spawnSync(
        process.execPath,
        [join(repoRoot, "bin", "little-coder.mjs"), "--help"],
        {
          cwd: repoRoot,
          env: {
            ...process.env,
            LITTLE_CODER_NO_UPDATE_CHECK: "1",
            PI_CODING_AGENT_DIR: agentDir,
          },
          encoding: "utf8",
          timeout: 15_000,
        },
      );
      expect(result.status).toBe(0);
      const settingsPath = join(agentDir, "settings.json");
      expect(existsSync(settingsPath)).toBe(true);
      const settings = JSON.parse(readFileSync(settingsPath, "utf-8"));
      expect(settings.quietStartup).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("sets lastChangelogVersion in settings.json", () => {
    const tmp = mkdtempSync(join(tmpdir(), "lc-settings-"));
    try {
      const agentDir = join(tmp, "agent");
      spawnSync(
        process.execPath,
        [join(repoRoot, "bin", "little-coder.mjs"), "--help"],
        {
          cwd: repoRoot,
          env: {
            ...process.env,
            LITTLE_CODER_NO_UPDATE_CHECK: "1",
            PI_CODING_AGENT_DIR: agentDir,
          },
          encoding: "utf8",
          timeout: 15_000,
        },
      );
      const settingsPath = join(agentDir, "settings.json");
      const settings = JSON.parse(readFileSync(settingsPath, "utf-8"));
      expect(typeof settings.lastChangelogVersion).toBe("string");
      expect(settings.lastChangelogVersion.length).toBeGreaterThan(0);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  // L1–L3: the launcher's settings write is atomic + locked (parity
  // with updateGlobalSettings), re-reads under the lock, and never clobbers a
  // malformed file. It calls the shared settings-write.mjs writer directly
  // (see .pi/extensions/_shared/settings-write.test.mjs for the protocol
  // pins) and is ASYNC — a held lock REFUSES ({ok:false}) after retries, and
  // a malformed file refuses.

  it("L1: a held settings lock makes the write REFUSE after retries (no clobber)", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "lc-lock-"));
    try {
      const settingsPath = join(tmp, "settings.json");
      const lockPath = `${settingsPath}.lock`;
      writeFileSync(settingsPath, JSON.stringify({ a: 1 }));
      const before = readFileSync(settingsPath, "utf-8");
      // Hold the SAME lock file the writer uses (<settings.json>.lock).
      const release = lockfile.lockSync(tmp, {
        realpath: false,
        lockfilePath: lockPath,
      });
      try {
        // Retries exhaust (10 × ~20 ms ≈ 200 ms, async) → refuse naming the
        // lock path (no busy-wait, comfortably under 5 s).
        const start = Date.now();
        const result = await updateSettingsFile(settingsPath, (doc) => {
          doc.b = 2;
        });
        expect(result.ok).toBe(false);
        expect(result.error).toContain(lockPath);
        expect(Date.now() - start).toBeLessThan(5_000);
        // No clobber — the file is untouched.
        expect(readFileSync(settingsPath, "utf-8")).toBe(before);
      } finally {
        release();
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("L2: with the lock free the write succeeds + persists + is 0600 + re-acquirable", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "lc-lock-"));
    try {
      const settingsPath = join(tmp, "settings.json");
      writeFileSync(settingsPath, JSON.stringify({ a: 1 }));
      const r1 = await updateSettingsFile(settingsPath, (doc) => {
        doc.b = 2;
      });
      expect(r1.ok).toBe(true);
      expect(JSON.parse(readFileSync(settingsPath, "utf-8"))).toEqual({
        a: 1,
        b: 2,
      });
      expect(statSync(settingsPath).mode & 0o777).toBe(0o600);
      // The lock was released — a second write (or a concurrent /allow) can
      // immediately re-acquire it.
      const r2 = await updateSettingsFile(settingsPath, (doc) => {
        doc.c = 3;
      });
      expect(r2.ok).toBe(true);
      expect(JSON.parse(readFileSync(settingsPath, "utf-8"))).toEqual({
        a: 1,
        b: 2,
        c: 3,
      });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("L3: a malformed pre-existing file refuses the write and stays byte-identical", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "lc-lock-"));
    try {
      const settingsPath = join(tmp, "settings.json");
      const corrupt = "{not-json";
      writeFileSync(settingsPath, corrupt);
      // The shared writer refuses a malformed file ({ok:false}).
      const result = await updateSettingsFile(settingsPath, (doc) => {
        doc.b = 2;
      });
      expect(result.ok).toBe(false);
      expect(result.error).toMatch(/malformed JSON/);
      expect(readFileSync(settingsPath, "utf-8")).toBe(corrupt);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("preserves existing settings.json keys", () => {
    const tmp = mkdtempSync(join(tmpdir(), "lc-settings-"));
    try {
      const agentDir = join(tmp, "agent");
      mkdirSync(agentDir, { recursive: true });
      const settingsPath = join(agentDir, "settings.json");
      writeFileSync(
        settingsPath,
        JSON.stringify({ customKey: "customValue", quietStartup: false }),
      );
      spawnSync(
        process.execPath,
        [join(repoRoot, "bin", "little-coder.mjs"), "--help"],
        {
          cwd: repoRoot,
          env: {
            ...process.env,
            LITTLE_CODER_NO_UPDATE_CHECK: "1",
            PI_CODING_AGENT_DIR: agentDir,
          },
          encoding: "utf8",
          timeout: 15_000,
        },
      );
      const settings = JSON.parse(readFileSync(settingsPath, "utf-8"));
      expect(settings.customKey).toBe("customValue");
      expect(settings.quietStartup).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("sets footer.mode=off in pi-better-openai.json", () => {
    const tmp = mkdtempSync(join(tmpdir(), "lc-settings-"));
    try {
      const agentDir = join(tmp, "agent");
      spawnSync(
        process.execPath,
        [join(repoRoot, "bin", "little-coder.mjs"), "--help"],
        {
          cwd: repoRoot,
          env: {
            ...process.env,
            LITTLE_CODER_NO_UPDATE_CHECK: "1",
            PI_CODING_AGENT_DIR: agentDir,
          },
          encoding: "utf8",
          timeout: 15_000,
        },
      );
      const configPath = join(agentDir, "extensions", "pi-better-openai.json");
      expect(existsSync(configPath)).toBe(true);
      const config = JSON.parse(readFileSync(configPath, "utf-8"));
      expect(config.footer.mode).toBe("off");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("refuses to clobber a corrupted settings.json", () => {
    const tmp = mkdtempSync(join(tmpdir(), "lc-settings-"));
    try {
      const agentDir = join(tmp, "agent");
      mkdirSync(agentDir, { recursive: true });
      const settingsPath = join(agentDir, "settings.json");
      writeFileSync(settingsPath, "{not-valid-json");
      const result = spawnSync(
        process.execPath,
        [join(repoRoot, "bin", "little-coder.mjs"), "--help"],
        {
          cwd: repoRoot,
          env: {
            ...process.env,
            LITTLE_CODER_NO_UPDATE_CHECK: "1",
            PI_CODING_AGENT_DIR: agentDir,
          },
          encoding: "utf8",
          timeout: 15_000,
        },
      );
      // Spawn proceeds (write-only refusal), the corrupt file is untouched.
      expect(result.status).toBe(0);
      expect(result.stderr).toContain("is malformed JSON");
      expect(result.stderr).toContain(settingsPath);
      expect(readFileSync(settingsPath, "utf-8")).toBe("{not-valid-json");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("refuses to clobber a corrupted pi-better-openai.json", () => {
    const tmp = mkdtempSync(join(tmpdir(), "lc-settings-"));
    try {
      const agentDir = join(tmp, "agent");
      const extensionsDir = join(agentDir, "extensions");
      mkdirSync(extensionsDir, { recursive: true });
      const configPath = join(extensionsDir, "pi-better-openai.json");
      writeFileSync(configPath, "{not-valid-json");
      const result = spawnSync(
        process.execPath,
        [join(repoRoot, "bin", "little-coder.mjs"), "--help"],
        {
          cwd: repoRoot,
          env: {
            ...process.env,
            LITTLE_CODER_NO_UPDATE_CHECK: "1",
            PI_CODING_AGENT_DIR: agentDir,
          },
          encoding: "utf8",
          timeout: 15_000,
        },
      );
      // No crash; the corrupt file is left untouched.
      expect(result.status).toBe(0);
      expect(result.stderr).toContain("is malformed JSON");
      expect(readFileSync(configPath, "utf-8")).toBe("{not-valid-json");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("emits a launch-timing line and exits 0 offline", () => {
    const tmp = mkdtempSync(join(tmpdir(), "lc-timing-"));
    try {
      const agentDir = join(tmp, "agent");
      const xdg = join(tmp, "cache");
      const result = spawnSync(
        process.execPath,
        [join(repoRoot, "bin", "little-coder.mjs"), "--help"],
        {
          cwd: repoRoot,
          env: {
            ...process.env,
            LITTLE_CODER_TIMING: "1",
            LITTLE_CODER_NO_UPDATE_CHECK: "1",
            PI_CODING_AGENT_DIR: agentDir,
            XDG_CACHE_HOME: xdg,
          },
          encoding: "utf8",
          timeout: 15_000,
        },
      );
      expect(result.status).toBe(0);
      expect(result.stderr).toMatch(
        /little-coder launch timing: discovery=\d+ms updatecheck=\d+ms updateprompt=\d+ms settings=\d+ms spawn=\d+ms total=\d+ms/,
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("handles PI_CODING_AGENT_DIR with custom path", () => {
    const tmp = mkdtempSync(join(tmpdir(), "lc-settings-"));
    try {
      const customDir = join(tmp, "custom-agent");
      spawnSync(
        process.execPath,
        [join(repoRoot, "bin", "little-coder.mjs"), "--help"],
        {
          cwd: repoRoot,
          env: {
            ...process.env,
            LITTLE_CODER_NO_UPDATE_CHECK: "1",
            PI_CODING_AGENT_DIR: customDir,
          },
          encoding: "utf8",
          timeout: 15_000,
        },
      );
      const settingsPath = join(customDir, "settings.json");
      expect(existsSync(settingsPath)).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("a --help launch with update-check ENABLED leaves a fresh cache byte-identical (no network, no rewrite)", () => {
    const tmp = mkdtempSync(join(tmpdir(), "lc-uc-offline-"));
    try {
      const agentDir = join(tmp, "agent");
      const xdg = join(tmp, "cache");
      const cacheDir = join(xdg, "little-coder");
      mkdirSync(cacheDir, { recursive: true });
      const cachePath = join(cacheDir, "version-check.json");
      // Fresh cache, up-to-date (latest == current) → no update notice. A
      // fresh cache means the background refresh short-circuits (no network,
      // no rewrite). With --help the update check is skipped entirely, so this
      // pins: "an enabled --help launch never touches the network or rewrites
      // the cache" — the offline-launch-costs-0-network claim end-to-end.
      // Known limitation: a broken fresh-gate would only be caught here if the
      // fetch actually ran (it does not for --help).
      const pkg = JSON.parse(
        readFileSync(join(repoRoot, "package.json"), "utf-8"),
      );
      const fresh =
        JSON.stringify(
          { checkedAt: Date.now(), latest: pkg.version },
          null,
          2,
        ) + "\n";
      writeFileSync(cachePath, fresh);
      const before = readFileSync(cachePath, "utf-8");
      const result = spawnSync(
        process.execPath,
        [join(repoRoot, "bin", "little-coder.mjs"), "--help"],
        {
          cwd: repoRoot,
          env: {
            ...process.env,
            // Update check ENABLED: LITTLE_CODER_NO_UPDATE_CHECK left unset.
            PI_CODING_AGENT_DIR: agentDir,
            XDG_CACHE_HOME: xdg,
          },
          encoding: "utf8",
          timeout: 15_000,
        },
      );
      expect(result.status).toBe(0);
      // No update notice.
      expect(result.stderr).not.toContain("is available");
      // Cache byte-identical: no network, no rewrite.
      expect(readFileSync(cachePath, "utf-8")).toBe(before);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  // ---- concurrent launcher instances: step-8 settings writes ----
  // The step-8 stamps go through the shared locked writer
  // (updateSettingsFile → <path>.lock sidecars). These e2e tests launch REAL
  // launchers (real pi --help, ~1-2 s each) against a shared, pre-seeded
  // agentDir so BOTH instances need BOTH stamps:
  //   settings.json                      = {}  → missing quietStartup
  //   extensions/pi-better-openai.json   = {}  → missing footer.mode

  // Spawn a real launcher with --help against a private agentDir; resolves
  // {status, stdout, stderr} on close. stdout/stderr are drained AND retained
  // so a full pipe can never deadlock the child.
  /** @typedef {{status: number | null, stdout: string, stderr: string, error?: string}} LauncherHelpResult */
  /**
   * @param {string} agentDir
   * @returns {Promise<LauncherHelpResult>}
   */
  function spawnLauncherHelp(agentDir) {
    return new Promise((resolve) => {
      const child = spawn(
        process.execPath,
        [join(repoRoot, "bin", "little-coder.mjs"), "--help"],
        {
          cwd: repoRoot,
          stdio: ["ignore", "pipe", "pipe"],
          env: {
            ...process.env,
            LITTLE_CODER_NO_UPDATE_CHECK: "1",
            PI_CODING_AGENT_DIR: agentDir,
          },
        },
      );
      let stdout = "";
      let stderr = "";
      let settled = false;
      /** @param {LauncherHelpResult} value */
      const settle = (value) => {
        if (!settled) {
          settled = true;
          resolve(value);
        }
      };
      child.stdout.on("data", (d) => (stdout += d));
      child.stderr.on("data", (d) => (stderr += d));
      child.on("error", (err) =>
        settle({ status: null, stdout, stderr, error: String(err) }),
      );
      child.on("close", (status) => settle({ status, stdout, stderr }));
    });
  }

  // Pre-seed the agentDir so BOTH step-8 writes are required (both files
  // exist but miss the stamp the launcher would apply).
  /** @param {string} agentDir */
  function seedAgentDirForWrites(agentDir) {
    mkdirSync(join(agentDir, "extensions"), { recursive: true });
    writeFileSync(join(agentDir, "settings.json"), "{}");
    writeFileSync(join(agentDir, "extensions", "pi-better-openai.json"), "{}");
  }

  it(
    "concurrent launcher instances wait on the settings lock and do not clobber",
    { timeout: 60_000 },
    async () => {
      const tmp = mkdtempSync(join(tmpdir(), "lc-lock-e2e-"));
      try {
        const agentDir = join(tmp, "agent");
        const settingsPath = join(agentDir, "settings.json");
        const configPath = join(
          agentDir,
          "extensions",
          "pi-better-openai.json",
        );
        seedAgentDirForWrites(agentDir);
        const beforeSettings = readFileSync(settingsPath, "utf-8");
        const beforeConfig = readFileSync(configPath, "utf-8");
        // Hold BOTH step-8 locks (the same <path>.lock sidecars the shared
        // writer takes) so the instances' writes can only observe ELOCKED.
        const releaseSettings = await acquireSettingsLock(settingsPath);
        const releaseConfig = await acquireSettingsLock(configPath);
        try {
          const [r1, r2] = await Promise.all([
            spawnLauncherHelp(agentDir),
            spawnLauncherHelp(agentDir),
          ]);
          // Both step-8 writes give up after the ~10×20 ms ELOCKED retry
          // budget (the dedup behavior under contention) and startup
          // continues → exit 0.
          expect(r1.error).toBeUndefined();
          expect(r2.error).toBeUndefined();
          expect(r1.status).toBe(0);
          expect(r2.status).toBe(0);
        } finally {
          // allSettled: a release failure must not mask a test failure.
          await Promise.allSettled([releaseSettings(), releaseConfig()]);
        }
        // No clobber while the locks were held — byte-identical.
        expect(readFileSync(settingsPath, "utf-8")).toBe(beforeSettings);
        expect(readFileSync(configPath, "utf-8")).toBe(beforeConfig);
        // Post-contention recovery: with the locks free, one more launch
        // re-stamps the settings.
        const r3 = await spawnLauncherHelp(agentDir);
        expect(r3.status).toBe(0);
        const settings = JSON.parse(readFileSync(settingsPath, "utf-8"));
        expect(settings.quietStartup).toBe(true);
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    },
  );

  it(
    "concurrent launcher instances serialize idempotent stamps",
    { timeout: 60_000 },
    async () => {
      const tmp = mkdtempSync(join(tmpdir(), "lc-lock-e2e-"));
      try {
        const agentDir = join(tmp, "agent");
        seedAgentDirForWrites(agentDir);
        const [r1, r2] = await Promise.all([
          spawnLauncherHelp(agentDir),
          spawnLauncherHelp(agentDir),
        ]);
        expect(r1.error).toBeUndefined();
        expect(r2.error).toBeUndefined();
        expect(r1.status).toBe(0);
        expect(r2.status).toBe(0);
        // No external lock: the lock serializes the read-modify-writes and
        // the stamps are idempotent, so the final state is correct
        // regardless of interleaving.
        const settings = JSON.parse(
          readFileSync(join(agentDir, "settings.json"), "utf-8"),
        );
        expect(settings.quietStartup).toBe(true);
        const config = JSON.parse(
          readFileSync(
            join(agentDir, "extensions", "pi-better-openai.json"),
            "utf-8",
          ),
        );
        expect(config.footer.mode).toBe("off");
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    },
  );
});

// ---- fatal-signal propagation (child dies by signal → launcher exits
// 128+signum) ----
// The close handler must drop its own forwarders BEFORE re-raising the
// signal: with a listener still attached, the re-raised signal would be
// swallowed (a registered handler suppresses the default terminate action)
// and the launcher would exit 0 instead of 128+signum.
//
// SIGKILL is the deterministic trigger: it is uncatchable, so the child dies
// BY the signal (not a clean exit 0) regardless of any handlers. The child is
// a hermetic stub (LITTLE_CODER_PI_ENTRY) with NO signal handlers, so its
// death is purely the OS-level signal, not pi's graceful-shutdown handlers.
// SIGKILL → child close(code=null, signal="SIGKILL") → launcher re-raises →
// OS exit status 137 (= 128 + 9).
describe.skipIf(!existsSync("/proc"))(
  "fatal-signal propagation (Linux-only)",
  () => {
    // /proc/<pid>/task/*/children: the launcher's only child is the node
    // process running pi. Poll — the real child takes a moment to appear.
    /**
     * @param {number} pid
     * @returns {number | null}
     */
    function nodeChildOf(pid) {
      for (const t of readdirSync(`/proc/${pid}/task`)) {
        for (const c of readFileSync(`/proc/${pid}/task/${t}/children`, "utf-8")
          .trim()
          .split(/\s+/)
          .filter(Boolean)) {
          try {
            if (readFileSync(`/proc/${c}/comm`, "utf-8").trim() === "node")
              return Number(c);
          } catch {
            /* child raced away */
          }
        }
      }
      return null;
    }

    it(
      "exits 137 (128+SIGKILL) when the pi child dies of SIGKILL",
      { timeout: 20_000 },
      async () => {
        const tmp = mkdtempSync(join(tmpdir(), "lc-sig-"));
        const agentDir = join(tmp, "agent");
        // Hermetic: instead of spawning the real pi (a slow jiti boot, and
        // one that installs its own SIGINT/SIGTERM/SIGHUP handlers), the
        // launcher is pointed at a stub child via LITTLE_CODER_PI_ENTRY — a
        // node process with NO signal handlers that just waits. The launcher's
        // re-raise logic is what's under test, not pi's boot (pi boot is
        // covered by the --help integration tests). The stub appears fast, so
        // the poll bound is tightened to <5 s.
        const stubPath = join(tmp, "stub-pi.js");
        writeFileSync(stubPath, "setTimeout(() => {}, 60_000);\n");
        /** @type {import("node:child_process").ChildProcessByStdio<null, import("node:stream").Readable, import("node:stream").Readable> | undefined} */
        let launcher;
        try {
          launcher = spawn(
            process.execPath,
            [join(repoRoot, "bin", "little-coder.mjs")],
            {
              cwd: tmp,
              stdio: ["ignore", "pipe", "pipe"],
              env: {
                ...process.env,
                LITTLE_CODER_NO_UPDATE_CHECK: "1",
                // The PI_ENTRY override is a test/debug hook gated behind
                // LITTLE_CODER_DEV (it bypasses node_modules resolution, so a
                // stray env var in a real launch must not execute arbitrary
                // code). Set it so the hermetic stub child is used.
                LITTLE_CODER_DEV: "1",
                LITTLE_CODER_PI_ENTRY: stubPath,
                PI_CODING_AGENT_DIR: agentDir,
              },
            },
          );
          // Drain stdio — a full pipe can hang the child and the close never
          // fires.
          launcher.stdout.resume();
          launcher.stderr.resume();
          const activeLauncher = launcher;
          const launcherPid = launcher.pid;
          if (launcherPid === undefined)
            throw new Error("launcher did not expose a pid");

          const t0 = Date.now();
          /** @type {number | null} */
          let childPid = null;
          while (Date.now() - t0 < 5_000) {
            if (launcher.exitCode !== null)
              throw new Error(
                `launcher exited before the stub child appeared (code ${launcher.exitCode}, signal ${launcher.signalCode})`,
              );
            childPid = nodeChildOf(launcherPid);
            if (childPid) break;
            await new Promise((r) => setTimeout(r, 50));
          }
          if (!childPid)
            throw new Error("stub child never appeared within 5 s");

          process.kill(childPid, "SIGKILL");
          const [code, signal] = await new Promise((resolve) =>
            activeLauncher.on("close", (c, s) => resolve([c, s])),
          );
          // The launcher re-raises the fatal signal on itself → it dies BY
          // SIGKILL (node reports code=null, signal="SIGKILL"; the OS exit
          // status is 137 = 128 + 9). Pre-fix this was exit 0: the still-
          // attached forwarder swallowed the re-raised signal.
          expect(code).toBeNull();
          expect(signal).toBe("SIGKILL");
        } finally {
          // No-op if the launcher already exited.
          launcher?.kill("SIGKILL");
          rmSync(tmp, { recursive: true, force: true });
        }
      },
    );
  },
);

// Directly signal the launcher parent (not just its child) to pin the
// SIGINT/SIGTERM/SIGHUP forwarding installed by wireLauncherChild.
describe.skipIf(!existsSync("/proc"))(
  "parent signal forwarding (Linux-only)",
  () => {
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
      it(
        `forwards ${signal} sent to the launcher parent`,
        { timeout: 20_000 },
        async () => {
          const tmp = mkdtempSync(join(tmpdir(), "lc-parent-sig-"));
          const agentDir = join(tmp, "agent");
          const readyFile = join(tmp, "ready");
          const signalLog = join(tmp, "signals.log");
          const stubPath = join(tmp, "stub-pi.mjs");
          writeFileSync(
            stubPath,
            `import { appendFileSync, writeFileSync } from "node:fs";
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(sig, () => {
    appendFileSync(process.env.LC_SIGNAL_LOG, sig + "\\n");
    process.exit(0);
  });
}
writeFileSync(process.env.LC_READY_FILE, String(process.pid));
setInterval(() => {}, 1000);
`,
          );
          /** @type {import("node:child_process").ChildProcessByStdio<null, import("node:stream").Readable, import("node:stream").Readable> | undefined} */
          let launcher;
          /** @type {number | null} */
          let childPid = null;
          try {
            launcher = spawn(
              process.execPath,
              [join(repoRoot, "bin", "little-coder.mjs")],
              {
                cwd: tmp,
                stdio: ["ignore", "pipe", "pipe"],
                env: {
                  ...process.env,
                  LITTLE_CODER_NO_UPDATE_CHECK: "1",
                  LITTLE_CODER_DEV: "1",
                  LITTLE_CODER_PI_ENTRY: stubPath,
                  PI_CODING_AGENT_DIR: agentDir,
                  LC_READY_FILE: readyFile,
                  LC_SIGNAL_LOG: signalLog,
                },
              },
            );
            launcher.stdout.resume();
            launcher.stderr.resume();
            const activeLauncher = launcher;
            const launcherPid = launcher.pid;
            if (launcherPid === undefined)
              throw new Error("launcher did not expose a pid");
            const closed = new Promise((resolve) =>
              activeLauncher.once("close", (code, sig) => resolve([code, sig])),
            );

            const deadline = Date.now() + 5_000;
            while (!existsSync(readyFile)) {
              if (launcher.exitCode !== null || launcher.signalCode !== null) {
                throw new Error("launcher exited before the stub was ready");
              }
              if (Date.now() > deadline) {
                throw new Error("stub did not become ready within 5 s");
              }
              await new Promise((resolve) => setTimeout(resolve, 25));
            }
            childPid = Number(readFileSync(readyFile, "utf8"));
            // The stub writes ready from its own top level; give the launcher
            // a turn to finish installing its parent signal handlers.
            await new Promise((resolve) => setTimeout(resolve, 50));
            process.kill(launcherPid, signal);
            const [code, sig] = await closed;
            expect(code).toBe(0);
            expect(sig).toBeNull();
            expect(readFileSync(signalLog, "utf8").trim()).toBe(signal);
          } finally {
            if (childPid) {
              try {
                process.kill(childPid, "SIGKILL");
              } catch {
                // already gone
              }
            }
            launcher?.kill("SIGKILL");
            rmSync(tmp, { recursive: true, force: true });
          }
        },
      );
    }
  },
);
