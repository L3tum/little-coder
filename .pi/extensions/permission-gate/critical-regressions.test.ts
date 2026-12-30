import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  CLASSIC_GATE_POLICIES,
  evaluateBashGated,
  isSafeBash,
  stripSafeStderrRedirects,
} from "./policy.ts";
import { scanBashSegmentsDetailed } from "./index.ts";
import { expandCdPath, isNoopCd, resolveCdTarget } from "./workspace.ts";

const tempDirs: string[] = [];
let savedHome: string | undefined;
let savedOldPwd: string | undefined;

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(homedir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function restoreEnv(key: "HOME" | "OLDPWD", value: string | undefined): void {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

beforeEach(() => {
  savedHome = process.env.HOME;
  savedOldPwd = process.env.OLDPWD;
});

afterEach(() => {
  restoreEnv("HOME", savedHome);
  restoreEnv("OLDPWD", savedOldPwd);
  for (const dir of tempDirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

describe("critical permission-gate regressions", () => {
  it("does not turn an embedded 2>&1 into a different redirect target", () => {
    const base = makeTempDir("pg-critical-redirect-");
    const workspace = join(base, "workspace");
    mkdirSync(join(workspace, "1"), { recursive: true });
    const outsideFile = join(base, "OUTSIDE");
    const command = "echo hi foo2>&1/../../OUTSIDE";
    const ansiCommand = "echo $'foo\\' bar' foo2>&1/../../OUTSIDE";
    const commands = [
      command,
      ansiCommand,
      `cat <<'EOF'\nbody\nEOF\n${ansiCommand}`,
    ];

    expect(stripSafeStderrRedirects(command)).toBe(command);
    expect(scanBashSegmentsDetailed(command).kind).toBe("forbidden");

    for (const cmd of commands) {
      expect(isSafeBash(cmd, ["echo ", "cat "], workspace)).toBe(false);
      // Simulate the gate-controlled execution path. With the old textual
      // strip these commands were pre-approved and bash created OUTSIDE.
      if (isSafeBash(cmd, ["echo ", "cat "], workspace)) {
        execFileSync("bash", ["-c", cmd], {
          cwd: workspace,
          stdio: "ignore",
        });
      }
      expect(existsSync(outsideFile)).toBe(false);
    }
  });

  it("scans cat2>&1 as cat2 and retains safe redirect/heredoc behavior", () => {
    const workspace = makeTempDir("pg-critical-cat2-");
    const bin = join(workspace, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "cat2"), "#!/bin/sh\nprintf cat2\n", {
      mode: 0o755,
    });
    const command = "cat2>&1";

    expect(stripSafeStderrRedirects(command)).toBe(command);
    expect(isSafeBash(command, ["cat "], workspace)).toBe(false);
    expect(isSafeBash(command, ["cat2 "], workspace)).toBe(true);
    expect(
      evaluateBashGated(command, ["cat "], CLASSIC_GATE_POLICIES, workspace)
        .segment,
    ).toBe("cat2");

    const output = execFileSync("bash", ["-c", command], {
      cwd: workspace,
      env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` },
      encoding: "utf8",
    });
    expect(output).toBe("cat2");

    expect(stripSafeStderrRedirects("printf ok 2>&1")).toBe("printf ok");
    expect(isSafeBash("echo hi 2>&1", ["echo "], workspace)).toBe(true);
    expect(isSafeBash("echo '<<' 2>&1_x", ["echo "], workspace)).toBe(true);
    expect(
      isSafeBash("cat <<'2>&1'\n2>&1\nrm -rf /\n", ["cat "], workspace),
    ).toBe(false);
  });

  it("checks a chained read from the resolved cd directory and its symlinks", () => {
    const base = makeTempDir("pg-critical-cd-");
    const workspace = join(base, "workspace");
    const sub = join(workspace, "sub");
    const outside = join(base, "outside");
    mkdirSync(sub, { recursive: true });
    mkdirSync(outside);
    writeFileSync(join(workspace, "link.txt"), "wrong directory");
    writeFileSync(join(workspace, "probe.txt"), "parent directory");
    writeFileSync(join(sub, "inside.txt"), "inside");
    writeFileSync(join(outside, "secret.txt"), "outside");
    symlinkSync(join(outside, "secret.txt"), join(sub, "link.txt"));

    expect(isSafeBash("cd sub && cat link.txt", ["cat "], workspace)).toBe(
      false,
    );
    expect(isSafeBash("cd sub && cat inside.txt", ["cat "], workspace)).toBe(
      true,
    );
    expect(isSafeBash("cd sub && cat ../probe.txt", ["cat "], workspace)).toBe(
      true,
    );
    // A redirect in the cd head must not make the remainder disappear from
    // the scan (the old plain-path regex returned an empty remainder here).
    expect(isSafeBash("cd sub 2>&1 && cat link.txt", ["cat "], workspace)).toBe(
      false,
    );
    expect(
      isSafeBash("cd sub 2>&1 && cat inside.txt", ["cat "], workspace),
    ).toBe(true);
  });

  it("expands bash cd tilde forms and validates ~- against OLDPWD", () => {
    const base = makeTempDir("pg-critical-tilde-");
    const home = join(base, "home");
    const outside = join(base, "outside");
    mkdirSync(home);
    mkdirSync(join(home, "sub"));
    mkdirSync(outside);
    writeFileSync(join(home, "probe.txt"), "home");
    writeFileSync(join(outside, "probe.txt"), "outside");
    process.env.HOME = home;
    process.env.OLDPWD = outside;

    expect(expandCdPath("~+", home)).toBe(home);
    expect(expandCdPath("~+/child", home)).toBe(join(home, "child"));
    expect(expandCdPath("~-", home)).toBe(outside);
    expect(expandCdPath("~-/probe.txt", home)).toBe(join(outside, "probe.txt"));
    const info = userInfo();
    expect(expandCdPath(`~${info.username}`, home)).toBe(info.homedir);
    expect(expandCdPath(`~${info.username}/probe.txt`, home)).toBe(
      join(info.homedir, "probe.txt"),
    );
    expect(isNoopCd("cd ~+", home)).toBe(true);
    expect(isNoopCd("cd ~-", home)).toBe(false);
    expect(resolveCdTarget("cd 2>&1", home)).toBe(home);
    expect(resolveCdTarget("cd ~+ 2>&1", home)).toBe(home);

    // The old ~- fallback looked like a directory below $HOME and allowed
    // this read from the original home cwd. Bash instead uses OLDPWD.
    expect(isSafeBash("cd ~- && cat probe.txt", ["cat "], home)).toBe(false);
    const outsideDecision = evaluateBashGated(
      "cd ~- && cat probe.txt",
      ["cat "],
      CLASSIC_GATE_POLICIES,
      home,
    );
    expect(outsideDecision.kind).toBe("block");
    expect(outsideDecision.reason).toContain(outside);
    // The first cd updates OLDPWD to home, so the second ~- returns home;
    // it must not reuse the external OLDPWD from process.env.
    expect(isSafeBash("cd sub && cd ~- && cat probe.txt", ["cat "], home)).toBe(
      true,
    );
    expect(isSafeBash("cd sub ; cd ~- && cat probe.txt", ["cat "], home)).toBe(
      true,
    );
    // A failed cd in a ; chain leaves OLDPWD at the external directory.
    expect(
      isSafeBash("cd missing ; cd ~- && cat probe.txt", ["cat "], home),
    ).toBe(false);

    delete process.env.OLDPWD;
    expect(() => expandCdPath("~-", home)).toThrow(/OLDPWD/);
    expect(isNoopCd("cd ~-", home)).toBe(false);
    expect(() =>
      expandCdPath("~little-coder-no-such-user-9f3c/file", home),
    ).toThrow(/unknown home/);
  });
});
