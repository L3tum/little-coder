import { describe, expect, it, beforeEach, afterEach } from "vitest";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  symlinkSync,
  realpathSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  resetBashLimitMemo,
  isWithinDirectory,
  resolveBashMaxBytes,
  resolveWorkspaceCwd,
} from "./index.ts";

describe("isWithinDirectory", () => {
  const root = "/home/me/proj";

  it("accepts root and descendants", () => {
    expect(isWithinDirectory(root, root)).toBe(true);
    expect(isWithinDirectory(root, "/home/me/proj/src")).toBe(true);
    expect(isWithinDirectory(root, "/home/me/proj/src/lib")).toBe(true);
  });

  it("rejects parents and siblings", () => {
    expect(isWithinDirectory(root, "/home/me")).toBe(false);
    expect(isWithinDirectory(root, "/home/me/other")).toBe(false);
  });
});

describe("resolveWorkspaceCwd", () => {
  const cwd = "/home/me/proj";

  it("defaults empty cwd to current cwd", () => {
    expect(resolveWorkspaceCwd("", cwd)).toEqual({ ok: true, path: cwd });
  });

  it("accepts relative subdirectories", () => {
    expect(resolveWorkspaceCwd("src", cwd)).toEqual({
      ok: true,
      path: "/home/me/proj/src",
    });
    expect(resolveWorkspaceCwd("./src/lib", cwd)).toEqual({
      ok: true,
      path: "/home/me/proj/src/lib",
    });
  });

  it("accepts absolute paths inside workspace", () => {
    expect(resolveWorkspaceCwd("/home/me/proj/src", cwd)).toEqual({
      ok: true,
      path: "/home/me/proj/src",
    });
  });

  it("rejects parent traversal and external paths", () => {
    expect(resolveWorkspaceCwd("..", cwd)).toEqual({
      ok: false,
      reason:
        "Error: bash.cwd must be the current working directory or one of its subdirectories. Rejected: /home/me",
    });
    expect(resolveWorkspaceCwd("/tmp", cwd)).toEqual({
      ok: false,
      reason:
        "Error: bash.cwd must be the current working directory or one of its subdirectories. Rejected: /tmp",
    });
  });
});

describe("resolveWorkspaceCwd symlink containment", () => {
  let root: string;
  let outside: string;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "bash-cwd-link-root-")));
    outside = realpathSync(
      mkdtempSync(join(tmpdir(), "bash-cwd-link-outside-")),
    );
    mkdirSync(join(root, "inside"));
    mkdirSync(join(outside, "nested"));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  it("rejects a symlink escape and preserves link/.. kernel ordering", () => {
    symlinkSync(join(outside, "nested"), join(root, "escape"), "dir");
    expect(resolveWorkspaceCwd("escape", root).ok).toBe(false);

    // Lexical path.resolve would collapse this to root and incorrectly allow
    // it. The kernel follows escape -> outside/nested, then .. -> outside.
    const ordered = resolveWorkspaceCwd("escape/..", root);
    expect(ordered.ok).toBe(false);
    expect((ordered as any).reason as any).toContain(outside);
  });

  it("accepts an internal link/.. that resolves back to the workspace", () => {
    symlinkSync(join(root, "inside"), join(root, "inner"), "dir");
    expect(resolveWorkspaceCwd("inner/..", root)).toEqual({
      ok: true,
      path: root,
    });
  });

  it("fails closed for a symlink loop", () => {
    symlinkSync("loop-b", join(root, "loop-a"));
    symlinkSync("loop-a", join(root, "loop-b"));
    expect(resolveWorkspaceCwd("loop-a", root).ok).toBe(false);
  });
});

describe("resolveBashMaxBytes", () => {
  const tmpRoots: string[] = [];
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  const prevPkgRoot = process.env.LITTLE_CODER_PKG_ROOT;

  function mkTmp(name: string): string {
    const p = mkdtempSync(join(tmpdir(), `bash-cwd-${name}-`));
    tmpRoots.push(p);
    return p;
  }

  function writeJson(path: string, value: unknown): void {
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, JSON.stringify(value, null, 2));
  }

  let agentDir: string;
  let projectCwd: string;

  beforeEach(() => {
    agentDir = mkTmp("agent");
    process.env.PI_CODING_AGENT_DIR = agentDir;
    process.env.LITTLE_CODER_PKG_ROOT = mkTmp("pkg");
    projectCwd = mkTmp("proj");
    resetBashLimitMemo();
  });

  afterEach(() => {
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    if (prevPkgRoot === undefined) delete process.env.LITTLE_CODER_PKG_ROOT;
    else process.env.LITTLE_CODER_PKG_ROOT = prevPkgRoot;
    resetBashLimitMemo();
    while (tmpRoots.length > 0) {
      const p = tmpRoots.pop()!;
      rmSync(p, { recursive: true, force: true });
    }
  });

  it("defaults to 4096 when no settings exist", () => {
    expect(resolveBashMaxBytes(projectCwd)).toBe(4096);
  });

  it("honors the global settings value", () => {
    writeJson(join(agentDir, "settings.json"), {
      little_coder: { bash_max_output_bytes: 8192 },
    });
    expect(resolveBashMaxBytes(projectCwd)).toBe(8192);
  });

  it("prefers the project scope only when the repo is trusted", () => {
    writeJson(join(projectCwd, ".pi", "settings.json"), {
      little_coder: { bash_max_output_bytes: 2048 },
    });
    // Untrusted: project scope ignored → default.
    expect(resolveBashMaxBytes(projectCwd)).toBe(4096);
    // Trusted via defaultProjectTrust: project value wins.
    writeJson(join(agentDir, "settings.json"), {
      defaultProjectTrust: "always",
      little_coder: { bash_max_output_bytes: 8192 },
    });
    expect(resolveBashMaxBytes(projectCwd)).toBe(2048);
  });

  it("falls back to the default on invalid values", () => {
    writeJson(join(agentDir, "settings.json"), {
      little_coder: { bash_max_output_bytes: "4096" },
    });
    expect(resolveBashMaxBytes(projectCwd)).toBe(4096);
    writeJson(join(agentDir, "settings.json"), {
      little_coder: { bash_max_output_bytes: -1 },
    });
    expect(resolveBashMaxBytes(projectCwd)).toBe(4096);
  });

  it("clamps out-of-range values into the [256, 1048576] window", () => {
    writeJson(join(agentDir, "settings.json"), {
      little_coder: { bash_max_output_bytes: 100 },
    });
    expect(resolveBashMaxBytes(projectCwd)).toBe(256);
    writeJson(join(agentDir, "settings.json"), {
      little_coder: { bash_max_output_bytes: 99999999 },
    });
    expect(resolveBashMaxBytes(projectCwd)).toBe(1048576);
  });

  it("picks up settings edits without a memo reset (freshness key)", () => {
    expect(resolveBashMaxBytes(projectCwd)).toBe(4096);
    writeJson(join(agentDir, "settings.json"), {
      little_coder: { bash_max_output_bytes: 16384 },
    });
    expect(resolveBashMaxBytes(projectCwd)).toBe(16384);
  });
});
