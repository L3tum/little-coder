import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  composeLauncherArgv,
  discoverBundledExtensionArgs,
  shouldAppendAgentsMd,
  shouldAppendSystemPrompt,
  isBrandingExtensionPath,
  isRalphLoopExtensionPath,
  formatLaunchTiming,
  defaultOldSpaceMb,
  resolveMaxOldSpaceMb,
  heapCapArg,
} from "./launcher-helpers.mjs";

/**
 * @param {string} root
 * @param {string} name
 */
function makeExt(root, name) {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "index.ts"), "export default function() {}\n");
}

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));

describe("launcher helpers", () => {
  it("keeps interactive-only extensions in normal mode and removes them in sub-agent mode", () => {
    const tmp = mkdtempSync(join(tmpdir(), "lc-launcher-test-"));
    try {
      const extDir = join(tmp, ".pi", "extensions");
      makeExt(extDir, "branding");
      makeExt(extDir, "ralph-loop");
      makeExt(extDir, "issue-agent");

      const normal = discoverBundledExtensionArgs(extDir, {
        subagentMode: false,
      });
      expect(normal.join("\n")).toContain("branding/index.ts");
      expect(normal.join("\n")).toContain("ralph-loop/index.ts");
      expect(normal.join("\n")).toContain("issue-agent/index.ts");

      const sub = discoverBundledExtensionArgs(extDir, { subagentMode: true });
      expect(sub.join("\n")).not.toContain("branding/index.ts");
      expect(sub.join("\n")).not.toContain("ralph-loop/index.ts");
      expect(sub.join("\n")).toContain("issue-agent/index.ts");
      expect(
        isRalphLoopExtensionPath("x/.pi/extensions/ralph-loop/index.ts"),
      ).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("does not append the same system prompt path twice", () => {
    const tmp = mkdtempSync(join(tmpdir(), "lc-prompt-test-"));
    try {
      const agents = join(tmp, "AGENTS.md");
      writeFileSync(agents, "prompt\n");
      expect(shouldAppendAgentsMd(agents, agents)).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("keeps shouldAppendSystemPrompt as a deprecated alias of shouldAppendAgentsMd", () => {
    // Back-compat seam for out-of-tree importers of the shipped bin/
    // helpers across the rename — the alias must stay pinned to the exact
    // same function (an alias that drifts to a copy would silently diverge).
    expect(shouldAppendSystemPrompt).toBe(shouldAppendAgentsMd);
  });

  it("appends different existing system prompt paths", () => {
    const tmp = mkdtempSync(join(tmpdir(), "lc-prompt-test-"));
    try {
      const base = join(tmp, "base.md");
      const append = join(tmp, "append.md");
      writeFileSync(base, "base\n");
      writeFileSync(append, "append\n");
      expect(shouldAppendAgentsMd(base, append)).toBe(true);
      expect(shouldAppendAgentsMd(base, join(tmp, "missing.md"))).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("does not append a symlink to the same system prompt", () => {
    const tmp = mkdtempSync(join(tmpdir(), "lc-prompt-test-"));
    try {
      const agents = join(tmp, "AGENTS.md");
      const link = join(tmp, "LINK.md");
      writeFileSync(agents, "prompt\n");
      symlinkSync(agents, link);
      expect(shouldAppendAgentsMd(agents, link)).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("launcher starts far enough to delegate --help to pi", () => {
    const result = spawnSync(
      process.execPath,
      [join(repoRoot, "bin", "little-coder.mjs"), "--help"],
      {
        cwd: repoRoot,
        env: { ...process.env, LITTLE_CODER_NO_UPDATE_CHECK: "1" },
        encoding: "utf8",
        timeout: 10_000,
      },
    );
    expect(result.error).toBeUndefined();
    expect(`${result.stdout}\n${result.stderr}`).not.toContain(
      "ReferenceError",
    );
    expect(result.status).toBe(0);
  });

  // ---- discoverBundledExtensionArgs edge cases ----

  it("returns empty array for empty directory", () => {
    const tmp = mkdtempSync(join(tmpdir(), "lc-launcher-test-"));
    try {
      const extDir = join(tmp, ".pi", "extensions");
      mkdirSync(extDir, { recursive: true });
      const args = discoverBundledExtensionArgs(extDir);
      expect(args).toEqual([]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("returns empty array for non-existent directory", () => {
    const args = discoverBundledExtensionArgs(join(tmpdir(), "no-such-dir"));
    expect(args).toEqual([]);
  });

  it("skips subdirectories without index.ts", () => {
    const tmp = mkdtempSync(join(tmpdir(), "lc-launcher-test-"));
    try {
      const extDir = join(tmp, ".pi", "extensions");
      mkdirSync(join(extDir, "has-index"), { recursive: true });
      writeFileSync(join(extDir, "has-index", "index.ts"), "code");
      mkdirSync(join(extDir, "no-index"), { recursive: true });
      writeFileSync(join(extDir, "no-index", "main.js"), "code");
      const args = discoverBundledExtensionArgs(extDir);
      expect(args.join("\n")).toContain("has-index");
      expect(args.join("\n")).not.toContain("no-index");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("skips file entries in extDir (only directories)", () => {
    const tmp = mkdtempSync(join(tmpdir(), "lc-launcher-test-"));
    try {
      const extDir = join(tmp, ".pi", "extensions");
      mkdirSync(extDir, { recursive: true });
      writeFileSync(join(extDir, "just-a-file.js"), "code");
      makeExt(extDir, "real-ext");
      const args = discoverBundledExtensionArgs(extDir);
      expect(args.join("\n")).toContain("real-ext");
      expect(args.join("\n")).not.toContain("just-a-file");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  // `_`-prefixed dirs are support/shared code, never loadable
  // extensions — a stray `_shared/index.ts` must not become a --extension arg.
  it("skips `_`-prefixed dirs while a normal sibling is still discovered", () => {
    const tmp = mkdtempSync(join(tmpdir(), "lc-launcher-test-"));
    try {
      const extDir = join(tmp, ".pi", "extensions");
      makeExt(extDir, "_shared");
      makeExt(extDir, "real-ext");
      const args = discoverBundledExtensionArgs(extDir);
      expect(args.join("\n")).toContain("real-ext/index.ts");
      expect(args.join("\n")).not.toContain("_shared");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  // ---- isBrandingExtensionPath ----

  it("matches standard unix branding path", () => {
    expect(
      isBrandingExtensionPath("/home/user/.pi/extensions/branding/index.ts"),
    ).toBe(true);
  });

  it("matches windows-style branding path", () => {
    expect(
      isBrandingExtensionPath(
        "C:\\Users\\user\\.pi\\extensions\\branding\\index.ts",
      ),
    ).toBe(true);
  });

  it("does not match non-branding extensions", () => {
    expect(
      isBrandingExtensionPath("/home/user/.pi/extensions/issue-agent/index.ts"),
    ).toBe(false);
    expect(
      isBrandingExtensionPath("/home/user/.pi/extensions/branding/main.ts"),
    ).toBe(false);
  });
});

// ---- composeLauncherArgv ----

describe("composeLauncherArgv", () => {
  it("shares prompt/extension ordering and strips the launcher-only update flag", () => {
    const tmp = mkdtempSync(join(tmpdir(), "lc-argv-test-"));
    try {
      const pkgRoot = join(tmp, "pkg");
      const cwd = join(tmp, "cwd");
      mkdirSync(pkgRoot, { recursive: true });
      mkdirSync(cwd, { recursive: true });
      const agentsMd = join(pkgRoot, "AGENTS.md");
      const cwdAgentsMd = join(cwd, "AGENTS.md");
      writeFileSync(agentsMd, "base\n");
      writeFileSync(cwdAgentsMd, "project\n");
      const extArgs = ["--extension", join(tmp, "ext", "index.ts")];
      const packageArgs = ["--extension", join(tmp, "pkg-ext", "index.js")];

      expect(
        composeLauncherArgv({
          pkgRoot,
          cwd,
          rawUserArgs: ["--print", "--no-update-check", "hello"],
          extArgs,
          packageArgs,
        }),
      ).toEqual([
        "--no-context-files",
        "--no-extensions",
        "--system-prompt",
        agentsMd,
        "--append-system-prompt",
        cwdAgentsMd,
        ...extArgs,
        ...packageArgs,
        "--print",
        "hello",
      ]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("keeps plannotator phase tools in an explicit initial allowlist", () => {
    const tmp = mkdtempSync(join(tmpdir(), "lc-argv-plannotator-"));
    try {
      const args = composeLauncherArgv({
        pkgRoot: join(tmp, "pkg"),
        cwd: join(tmp, "cwd"),
        rawUserArgs: ["--tools", "read", "--print"],
        extArgs: [],
        packageArgs: [
          "--extension",
          join(tmp, "vendor", "plannotator", "index.ts"),
        ],
      });
      const toolsIndex = args.indexOf("--tools");
      expect(args[toolsIndex + 1]).toBe(
        "read,plannotator_submit_plan,plannotator_mark_done",
      );

      const plannerPath = join(tmp, "vendor", "plannotator", "index.ts");
      const rawExtensionArgs = composeLauncherArgv({
        pkgRoot: join(tmp, "pkg"),
        cwd: join(tmp, "cwd"),
        rawUserArgs: ["--extension", plannerPath, "--tools", "read", "--print"],
        extArgs: [],
        packageArgs: [],
      });
      expect(rawExtensionArgs[rawExtensionArgs.indexOf("--tools") + 1]).toBe(
        "read,plannotator_submit_plan,plannotator_mark_done",
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

// ---- formatLaunchTiming (LITTLE_CODER_TIMING=1) ----

describe("formatLaunchTiming", () => {
  it("renders all phases in a single line", () => {
    const line = formatLaunchTiming({
      discovery: 3.4,
      updatecheck: 0.1,
      updateprompt: 0.1,
      settings: 1.9,
      spawn: 5.2,
      total: 12.7,
    });
    expect(line).toBe(
      "little-coder launch timing: " +
        "discovery=3ms updatecheck=0ms updateprompt=0ms settings=2ms spawn=5ms total=13ms",
    );
  });

  it("clamps negative/float values to whole milliseconds", () => {
    const line = formatLaunchTiming({
      discovery: -1,
      updatecheck: 0.4,
      updateprompt: 0.6,
      settings: 0.6,
      spawn: 1,
      total: 2.49,
    });
    expect(line).toBe(
      "little-coder launch timing: " +
        "discovery=0ms updatecheck=0ms updateprompt=1ms settings=1ms spawn=1ms total=2ms",
    );
  });

  // a missing/non-finite mark must render as 0ms, never "NaNms".
  it("renders 0ms for missing/non-finite marks (no NaN)", () => {
    const line = formatLaunchTiming({ discovery: 1, spawn: 2 });
    expect(line).toBe(
      "little-coder launch timing: " +
        "discovery=1ms updatecheck=0ms updateprompt=0ms settings=0ms spawn=2ms total=0ms",
    );
    expect(line).not.toContain("NaN");
  });
});

// ---- heap cap (LITTLE_CODER_MAX_OLD_SPACE_MB) ----

describe("defaultOldSpaceMb (machine-derived default)", () => {
  const GiB = 1024 ** 3;
  it.each([
    [1 * GiB, 512], // 256 MB quarter -> floor
    [2 * GiB, 512], // exactly 512 MB
    [4 * GiB, 1024],
    [8 * GiB, 2048],
    [16 * GiB, 4096],
    [64 * GiB, 4096], // ceiling
  ])("totalmem %i bytes -> %i MB", (bytes, mb) => {
    expect(defaultOldSpaceMb(bytes)).toBe(mb);
  });

  it("stays within [512, 4096] for the real machine totalmem", () => {
    const d = defaultOldSpaceMb();
    expect(d).toBeGreaterThanOrEqual(512);
    expect(d).toBeLessThanOrEqual(4096);
    expect(Number.isInteger(d)).toBe(true);
  });
});

describe("heapCapArg / resolveMaxOldSpaceMb", () => {
  const ENV = "LITTLE_CODER_MAX_OLD_SPACE_MB";
  // Deterministic totalmem for the table: 16 GiB -> quarter = 4096 (ceiling).
  const TOTALMEM = 16 * 1024 ** 3;
  const DEF = defaultOldSpaceMb(TOTALMEM); // 4096
  // [env value, expected flag, expected resolved MB]
  /** @type {Array<[string | undefined, string | null, number]>} */
  const table = [
    [undefined, `--max-old-space-size=${DEF}`, DEF], // unset -> machine default
    ["", `--max-old-space-size=${DEF}`, DEF], // empty -> machine default
    ["3000", "--max-old-space-size=3000", 3000], // valid value
    ["0", null, 0], // 0 -> cap disabled (V8 dynamic default)
    ["abc", `--max-old-space-size=${DEF}`, DEF], // invalid -> fail-safe default
    ["-5", `--max-old-space-size=${DEF}`, DEF], // negative -> fail-safe default
    ["2.5", `--max-old-space-size=${DEF}`, DEF], // non-integer -> fail-safe default
    ["1024", "--max-old-space-size=1024", 1024], // valid small value
    ["1e308", `--max-old-space-size=${DEF}`, DEF], // scientific notation -> Node exit 9 pre-fix -> fail-safe
    ["1e21", `--max-old-space-size=${DEF}`, DEF], // huge integer, scientific notation
    ["18446744073709551616", `--max-old-space-size=${DEF}`, DEF], // 2^64, decimal but > uint64 max
    ["8796093022208", "--max-old-space-size=8796093022208", 8796093022208], // 2^43 = MAX_ACCEPTED_OLD_SPACE_MB boundary still accepted (byte product fits signed 64-bit)
    ["8796093022209", `--max-old-space-size=${DEF}`, DEF], // 2^43+1: mb × 2^20 overflows V8's 64-bit byte count -> fail-safe default
    ["9007199254740991", `--max-old-space-size=${DEF}`, DEF], // 2^53-1: above the 2^43 acceptance ceiling
    ["9007199254740992", `--max-old-space-size=${DEF}`, DEF], // 2^53, first integer above MAX_SAFE_INTEGER
  ];
  it.each(table)("env %j -> flag %s (resolved %i MB)", (value, flag, mb) => {
    /** @type {NodeJS.ProcessEnv} */
    const env = { PATH: "/usr/bin" };
    if (value !== undefined) env[ENV] = value;
    expect(heapCapArg(env, TOTALMEM)).toBe(flag);
    expect(resolveMaxOldSpaceMb(env, TOTALMEM)).toBe(mb);
  });

  it("reads process.env by default (unset -> machine-derived default flag)", () => {
    const prev = process.env[ENV];
    delete process.env[ENV];
    try {
      // Same os.totalmem() this process sees: the expectation is
      // self-consistent without pinning a machine-specific number.
      expect(heapCapArg()).toBe(`--max-old-space-size=${defaultOldSpaceMb()}`);
      process.env[ENV] = "1536";
      expect(heapCapArg()).toBe("--max-old-space-size=1536");
      process.env[ENV] = "0";
      expect(heapCapArg()).toBeNull();
    } finally {
      if (prev === undefined) delete process.env[ENV];
      else process.env[ENV] = prev;
    }
  });
});

// ---- heap cap e2e (spawn argv) ----
// The table above pins RESOLUTION; this pins the e2e contract: the resolved
// --max-old-space-size flag is the FIRST argv element of the spawned pi child
// (before --import and the entry script), and the RESOLVED value is exported
// to the child's env (one knob drives both sides). The launcher is pointed
// at a stub pi entry (LITTLE_CODER_PI_ENTRY behind LITTLE_CODER_DEV); the
// launcher spawns the child with stdio "inherit", so the stub's probe line
// lands in the launcher's captured stderr.
describe("heap cap e2e (spawn argv)", () => {
  const PROBE = "LC_PROBE:";
  // [env value, expected --max-old-space-size in child execArgv
  // (null = absent), expected resolved env value in the child]
  /** @type {Array<[string, string | null, string]>} */
  const table = [
    ["1234", "--max-old-space-size=1234", "1234"],
    ["0", null, "0"], // 0 disables the cap: flag absent entirely
    // fail-safe default, end to end: the child runs on the same machine, so
    // it resolves the same defaultOldSpaceMb() as this process
    [
      "1e308",
      `--max-old-space-size=${defaultOldSpaceMb()}`,
      String(defaultOldSpaceMb()),
    ],
  ];
  it.each(table)(
    "env=%s -> child execArgv flag %s, child env=%s",
    (envValue, expectedFlag, expectedCapEnv) => {
      const tmp = mkdtempSync(join(tmpdir(), "lc-cap-e2e-"));
      try {
        // Stub pi entry: a valid standalone script that ignores all
        // forwarded pi args and reports the cap the launcher resolved.
        const stubPath = join(tmp, "stub-pi.mjs");
        writeFileSync(
          stubPath,
          'process.stderr.write("LC_PROBE:" + JSON.stringify({ execArgv: process.execArgv, capEnv: process.env.LITTLE_CODER_MAX_OLD_SPACE_MB ?? null }) + "\\n");\n',
        );
        const result = spawnSync(
          process.execPath,
          [join(repoRoot, "bin", "little-coder.mjs"), "--help"],
          {
            cwd: repoRoot,
            encoding: "utf8",
            timeout: 20_000,
            env: {
              ...process.env,
              LITTLE_CODER_NO_UPDATE_CHECK: "1",
              LITTLE_CODER_DEV: "1",
              LITTLE_CODER_PI_ENTRY: stubPath,
              PI_CODING_AGENT_DIR: join(tmp, "agent"),
              LITTLE_CODER_MAX_OLD_SPACE_MB: envValue,
            },
          },
        );
        expect(result.error).toBeUndefined();
        expect(result.status).toBe(0);
        const line = `${result.stdout}\n${result.stderr}`
          .split("\n")
          .find((l) => l.startsWith(PROBE));
        expect(line, "stub never reported an LC_PROBE line").toBeDefined();
        if (line === undefined)
          throw new Error("stub never reported an LC_PROBE line");
        const probe = JSON.parse(line.slice(PROBE.length));
        if (expectedFlag === null) {
          // 0 -> no --max-old-space-size entry in execArgv at all.
          expect(probe.execArgv).not.toContain(
            expect.stringContaining("--max-old-space-size"),
          );
        } else {
          expect(probe.execArgv[0]).toBe(expectedFlag);
        }
        expect(probe.capEnv).toBe(expectedCapEnv);
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    },
  );
});
