import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CLASSIC_GATE_POLICIES,
  DEFAULT_SANDBOX_POLICIES,
  evaluateBashGated,
} from "./index.js";

const outsideTarget = "/etc/passwd";
const fixtureRoots: string[] = [];

function makeWorkspace(relativeLink = false, target = outsideTarget): string {
  const root = mkdtempSync(join(tmpdir(), "pg-dash-review-"));
  fixtureRoots.push(root);
  const workspace = join(root, "workspace");
  mkdirSync(workspace);
  writeFileSync(join(workspace, "source.txt"), "source\n");
  // Use real symlinks so the regression exercises filesystem canonicalization.
  // The overwrite test executes only if the gate incorrectly allows it.
  symlinkSync(
    relativeLink ? relative(workspace, target) : target,
    join(workspace, "-"),
  );
  return workspace;
}

function makeDashFileWorkspace(): string {
  const root = mkdtempSync(join(tmpdir(), "pg-ln-review-"));
  fixtureRoots.push(root);
  const workspace = join(root, "workspace");
  mkdirSync(workspace);
  writeFileSync(join(workspace, "-"), "INSIDE\n");
  return workspace;
}

afterEach(() => {
  for (const root of fixtureRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function decision(command: string, workspace: string) {
  return evaluateBashGated(
    command,
    undefined,
    CLASSIC_GATE_POLICIES,
    workspace,
  );
}

function withBashAllow(allow: string, run: () => void): void {
  const previous = process.env.LITTLE_CODER_BASH_ALLOW;
  process.env.LITTLE_CODER_BASH_ALLOW = allow;
  try {
    run();
  } finally {
    if (previous === undefined) delete process.env.LITTLE_CODER_BASH_ALLOW;
    else process.env.LITTLE_CODER_BASH_ALLOW = previous;
  }
}

function withOutsideTarget(run: () => void): void {
  const previous = process.env.OUTSIDE;
  process.env.OUTSIDE = outsideTarget;
  try {
    run();
  } finally {
    if (previous === undefined) delete process.env.OUTSIDE;
    else process.env.OUTSIDE = previous;
  }
}

describe("bare-dash review regression", () => {
  it("canonicalizes a literal dash symlink for overwrite and filename commands", () => {
    const workspace = makeWorkspace();
    for (const command of [
      "cp source.txt -",
      "cp source.txt '-'",
      "cp -t - source.txt",
      "cp --target-directory=- source.txt",
      "mv source.txt -",
      'mv source.txt "-"',
      "mv -t - source.txt",
      "touch -",
      "touch '-'",
      "touch -- -",
      "ls -",
      "du -",
      "df -",
      "stat -",
      "realpath -",
      "readlink -",
      "mkdir -",
      "rmdir -",
      "find -",
      "pytest -",
    ]) {
      const result = decision(command, workspace);
      expect(result, command).toMatchObject({ kind: "block" });
      expect(result.reason, command).toContain("outside the workspace");
    }
  });

  it("does not allow an outside overwrite through a dash symlink", () => {
    const outsideRoot = mkdtempSync(join(homedir(), "pg-dash-outside-"));
    fixtureRoots.push(outsideRoot);
    const outsideFile = join(outsideRoot, "target.txt");
    writeFileSync(outsideFile, "outside\n");
    const workspace = makeWorkspace(false, outsideFile);
    const result = decision("cp source.txt -", workspace);
    if (result.kind === "allow") {
      execFileSync("cp", ["source.txt", "-"], { cwd: workspace });
    }
    expect(readFileSync(outsideFile, "utf8")).toBe("outside\n");
    expect(result.kind).toBe("block");
  });

  it("canonicalizes a relative dash symlink too", () => {
    const workspace = makeWorkspace(true);
    expect(decision("touch -", workspace).kind).toBe("block");
  });

  it("keeps dash as stdin for readers", () => {
    const workspace = makeWorkspace();
    for (const command of ["cat -", "grep x -", "grep -f - source.txt"]) {
      expect(decision(command, workspace), command).toMatchObject({
        kind: "allow",
      });
    }
  });

  it("handles dash produced by shell expansion in both operand roles", () => {
    const workspace = makeWorkspace();
    for (const command of [
      "DASH=-; touch $DASH",
      "DASH=-; cp source.txt $DASH",
      "DASH=-; mv source.txt $DASH",
    ]) {
      expect(decision(command, workspace), command).toMatchObject({
        kind: "block",
      });
    }
    for (const command of [
      "DASH=-; cat $DASH",
      "DASH=-; grep x $DASH",
      "DASH=-; python $DASH /etc/passwd",
    ]) {
      expect(decision(command, workspace), command).toMatchObject({
        kind: "allow",
      });
    }
  });

  it("fails closed for glob matches and preserves literal glob predicates", () => {
    const workspace = makeWorkspace();
    for (const command of ["cat ./-", "cat ./?", "cat ./[-]", "cat './?'"]) {
      expect(decision(command, workspace), command).not.toMatchObject({
        kind: "allow",
      });
    }
    expect(decision("find . -name '*.ts' -type f", workspace).kind).toBe(
      "allow",
    );
  });

  it("invalidates cached path proofs after ln can replace a symlink", () => {
    const workspace = makeDashFileWorkspace();
    withBashAllow("ln,command", () => {
      for (const command of [
        "cat ./- && ln -sf /etc/passwd - && cat ./-",
        "cat ./- && find . -name - -exec ln -sf /etc/passwd {} + && cat ./-",
        "cat ./- && command ln -sf /etc/passwd - && cat ./-",
      ]) {
        expect(decision(command, workspace).kind, command).not.toBe("allow");
      }
    });
  });

  it("invalidates after expanded find execs and env wrappers", () => {
    const workspace = makeDashFileWorkspace();
    // ??* must actually inject the -exec argv word, rather than merely
    // leaving an unexpanded glob for the boundary inspector to reject.
    writeFileSync(join(workspace, "-exec"), "");
    withBashAllow("ln,command,env", () => {
      for (const command of [
        `LN=ln; cat ./-; find . -name - -exec $LN -sf /etc/passwd {} +; cat ./-`,
        `cat ./- && find . -name - -printf '!' ??* ln -sf /etc/passwd {} + && cat ./-`,
        `cat ./- && find . -exec env ln -sf /etc/passwd - {} + && cat ./-`,
      ]) {
        expect(decision(command, workspace).kind, command).not.toBe("allow");
      }
    });
  });

  it("recognizes command and builtin wrappers but not lookup-only commands", () => {
    const workspace = makeDashFileWorkspace();
    withBashAllow("ln,command,builtin,env", () => {
      for (const wrapper of [
        "command",
        "builtin",
        "command builtin",
        "builtin command",
        "command -p",
      ]) {
        const mutation = `${wrapper} ln -sf /etc/passwd -`;
        const command = `cat ./- && ${mutation} && cat ./-`;
        expect(decision(command, workspace).kind, mutation).not.toBe("allow");
      }
      for (const lookup of [
        "command -v ln",
        "command -V ln",
        "command -pv ln",
        "find . -exec command -V ln {} +",
        "find . -exec env command -v ln {} +",
      ]) {
        const command = `cat ./- && ${lookup} && cat ./-`;
        expect(decision(command, workspace).kind, lookup).toBe("allow");
      }
    });
  });

  it("invalidates for every find exec verb and nested find execs", () => {
    const workspace = makeDashFileWorkspace();
    withBashAllow("ln,command", () => {
      for (const verb of ["-exec", "-execdir", "-ok", "-okdir"]) {
        const mutation = `find . -name - ${verb} ln -sf /etc/passwd {} +`;
        const command = `cat ./- && ${mutation} && cat ./-`;
        expect(decision(command, workspace).kind, mutation).not.toBe("allow");
      }
      const nested =
        "find . -exec find . -name - -execdir ln -sf /etc/passwd {} + {} +";
      expect(
        decision(`cat ./- && ${nested} && cat ./-`, workspace).kind,
        nested,
      ).not.toBe("allow");
    });
  });

  it("invalidates ln in every clause of a multi-exec find scope", () => {
    const workspace = makeDashFileWorkspace();
    // ??* must expand to the first -exec verb, not merely remain a glob.
    writeFileSync(join(workspace, "-exec"), "");
    withOutsideTarget(() => {
      withBashAllow("ln,/usr/bin/ln,command,builtin,env,/usr/bin/env", () => {
        const commands = [
          `find . -name - -exec ln -sf "$OUTSIDE" {} + -exec cat {} +`,
          `LN=ln; find . -name - -exec $LN -sf "$OUTSIDE" {} + -exec cat {} +`,
          `find . -name - -printf '!' ??* ln -sf "$OUTSIDE" {} + -exec cat {} +`,
          `find . -name - -exec env ln -sf "$OUTSIDE" {} + -exec cat {} +`,
          `find . -name - -exec command ln -sf "$OUTSIDE" {} + -exec cat {} +`,
          `find . -name - -exec builtin ln -sf "$OUTSIDE" {} + -exec cat {} +`,
          `env find . -name - -exec ln -sf "$OUTSIDE" {} + -exec cat {} +`,
          `command find . -name - -exec ln -sf "$OUTSIDE" {} + -exec cat {} +`,
          `/usr/bin/env find . -name - -exec ln -sf "$OUTSIDE" {} + -exec cat {} +`,
          `! find . -name - -exec ln -sf "$OUTSIDE" {} + -exec cat {} +`,
          `cat ./-; find . -name - -exec ln -sf "$OUTSIDE" {} + -exec cat {} +; echo ok`,
        ];
        for (const command of commands) {
          expect(decision(command, workspace).kind, command).not.toBe("allow");
          expect(
            evaluateBashGated(
              command,
              undefined,
              DEFAULT_SANDBOX_POLICIES,
              workspace,
            ).kind,
            command,
          ).toBe("ask");
        }
      });
    });
  });

  it("preserves explicit dangerous allow for marked ln scopes", () => {
    const workspace = makeDashFileWorkspace();
    const allow = {
      ...CLASSIC_GATE_POLICIES,
      dangerous: "allow" as const,
    };
    withOutsideTarget(() => {
      withBashAllow("ln,command,env", () => {
        for (const command of [
          `find . -name - -exec ln -sf "$OUTSIDE" {} + -exec cat {} +`,
          `find . -name - -exec cat {} + | ln -sf "$OUTSIDE" -`,
        ]) {
          const result = evaluateBashGated(
            command,
            undefined,
            allow,
            workspace,
          );
          expect(result.kind, command).toBe("allow");
          expect(result.dangerousAutoAllow, command).toBe(true);
        }
        expect(
          evaluateBashGated("rm -rf /", undefined, allow, workspace).kind,
        ).toBe("allow");
      });
    });
  });

  it("executes the multi-exec regression only when the gate fails open", () => {
    const workspace = makeDashFileWorkspace();
    withOutsideTarget(() => {
      withBashAllow("ln", () => {
        const command = `find . -name - -exec ln -sf "$OUTSIDE" {} + -exec cat {} +`;
        const result = decision(command, workspace);
        if (result.kind === "allow") {
          execFileSync("bash", ["-c", command], {
            cwd: workspace,
            env: process.env,
            stdio: "ignore",
          });
          // On the old fail-open path this proves that the first exec really
          // replaced the dash file with a link to the outside target.
          expect(readlinkSync(join(workspace, "-"))).toBe(outsideTarget);
        }
        expect(result.kind).not.toBe("allow");
      });
    });
  });

  it("invalidates a final pipeline ln overlapping find and cp readers", () => {
    const workspace = makeDashFileWorkspace();
    withOutsideTarget(() => {
      withBashAllow("ln,command,env", () => {
        for (const command of [
          `find . -name - -exec cat {} + | ln -sf "$OUTSIDE" -`,
          `cp ./- copy | ln -sf "$OUTSIDE" -`,
          `find . -name - -exec cat {} + | command ln -sf "$OUTSIDE" -`,
          `find . -name - -exec cat {} + | env ln -sf "$OUTSIDE" -`,
        ]) {
          expect(decision(command, workspace).kind, command).not.toBe("allow");
          expect(
            evaluateBashGated(
              command,
              undefined,
              DEFAULT_SANDBOX_POLICIES,
              workspace,
            ).kind,
            command,
          ).toBe("ask");
        }
      });
    });
  });

  it("fails closed when expansion hides an ln wrapper and through wrapped readers", () => {
    const workspace = makeDashFileWorkspace();
    const previousLn = process.env.LN;
    const previousLnOptions = process.env.LN_OPTIONS;
    process.env.LN = `ln -sf ${outsideTarget}`;
    process.env.LN_OPTIONS = `-sf ${outsideTarget}`;
    try {
      withBashAllow("ln,/usr/bin/ln,command,env", () => {
        for (const command of [
          `cat ./-; env $LN -; cat ./-`,
          `find . -name - -exec cat {} + | env $LN -`,
          `cat ./-; ln -sf ${outsideTarget} -; env cat ./-`,
          `ln $LN_OPTIONS -`,
          `/usr/bin/ln $LN_OPTIONS -`,
        ]) {
          expect(decision(command, workspace).kind, command).not.toBe("allow");
        }
      });
    } finally {
      if (previousLn === undefined) delete process.env.LN;
      else process.env.LN = previousLn;
      if (previousLnOptions === undefined) delete process.env.LN_OPTIONS;
      else process.env.LN_OPTIONS = previousLnOptions;
    }
  });

  it("does not invalidate for ln mentions in arguments", () => {
    const workspace = makeDashFileWorkspace();
    withBashAllow("ln,command,builtin,env", () => {
      for (const middle of [
        "echo ln",
        "command echo ln",
        "find . -name ln",
        "find . -exec echo ln {} +",
        "find . -exec 'ln -sf /etc/passwd -' {} +",
        "find . -exec command -v ln {} +",
        "find . -exec env echo ln {} +",
        "find . -name - -exec command -V ln {} + -exec cat {} +",
        "find . -name - -exec env command -v ln {} + -exec cat {} +",
        "find . -name - -exec 'ln -sf /etc/passwd -' {} + -exec cat {} +",
      ]) {
        const command = `cat ./- && ${middle} && cat ./-`;
        expect(decision(command, workspace).kind, middle).toBe("allow");
      }
    });
  });

  it("preserves ordinary ln and lookup-only pipeline behavior", () => {
    const workspace = makeDashFileWorkspace();
    withOutsideTarget(() => {
      withBashAllow("ln,command,env", () => {
        expect(decision("ln -sf $OUTSIDE -", workspace).kind).toBe("allow");
        for (const command of [
          `find . -name - -exec command -V ln {} + | cat`,
          `find . -name - -exec env command -v ln {} + | cat`,
          `echo ln | cat`,
        ]) {
          expect(decision(command, workspace).kind, command).toBe("allow");
        }
      });
    });
  });

  it("retains dash pattern and script slots without shifting operands", () => {
    const workspace = makeWorkspace();
    for (const command of [
      "grep - /etc/passwd",
      "rg - /etc/passwd",
      "sed - /etc/passwd",
      "awk - /etc/passwd",
      "fd - /etc/passwd",
    ]) {
      const result = decision(command, workspace);
      expect(result, command).toMatchObject({ kind: "block" });
      expect(result.reason, command).toContain("outside the workspace");
    }
    for (const command of [
      "python - /etc/passwd",
      "node - /etc/passwd",
      "ruby - /etc/passwd",
      "perl - /etc/passwd",
    ]) {
      expect(decision(command, workspace), command).toMatchObject({
        kind: "allow",
      });
    }
  });
});

describe("GNU env wrapper regressions", () => {
  it("finds ln through long abbreviations and short option clusters", () => {
    const workspace = makeDashFileWorkspace();
    const splitOptions = [
      "--s",
      "--sp",
      "--spl",
      "--spli",
      "--split",
      "--split-",
      "--split-s",
      "--split-st",
      "--split-str",
      "--split-strin",
      "--split-string",
    ];
    const mutations = [
      ...splitOptions.map((option) => `env ${option} 'ln -sf /etc/passwd -'`),
      "env --s='ln -sf /etc/passwd -'",
      "env --split-string='ln -sf /etc/passwd -'",
      "env -S 'ln -sf /etc/passwd -'",
      "env -S'ln -sf /etc/passwd -'",
      "env -vS 'ln -sf /etc/passwd -'",
      "env -vS'ln -sf /etc/passwd -'",
      "env -viS 'ln -sf /etc/passwd -'",
      "env -viS'ln -sf /etc/passwd -'",
      "env -ivS 'ln -sf /etc/passwd -'",
      "env -ivS'ln -sf /etc/passwd -'",
      "env -0vS 'ln -sf /etc/passwd -'",
      "env -S '-i ln -sf /etc/passwd -'",
      "env -S '-S ln -sf /etc/passwd -'",
      "env -S '-i -S ln -sf /etc/passwd -'",
      "env -S 'ln\\_-sf /etc/passwd -'",
      ...["--u", "--un", "--uns", "--unse", "--unset"].map(
        (option) => `env ${option} echo ln -sf /etc/passwd -`,
      ),
      ...["--a", "--ar", "--arg", "--argv", "--argv0"].map(
        (option) => `env ${option} echo ln -sf /etc/passwd -`,
      ),
      ...["--c", "--ch", "--chd", "--chdi", "--chdir"].map(
        (option) => `env ${option} . ln -sf /etc/passwd -`,
      ),
      "env --u=echo ln -sf /etc/passwd -",
      "env --un=echo ln -sf /etc/passwd -",
      "env --a=echo ln -sf /etc/passwd -",
      "env --ar=echo ln -sf /etc/passwd -",
      "env --c=. ln -sf /etc/passwd -",
      "env -u echo ln -sf /etc/passwd -",
      "env -iu echo ln -sf /etc/passwd -",
      "env -vu echo ln -sf /etc/passwd -",
      "env -ivu echo ln -sf /etc/passwd -",
      "env -0u echo ln -sf /etc/passwd -",
      "env -i0vu echo ln -sf /etc/passwd -",
      "env -iuecho ln -sf /etc/passwd -",
      "env -vuecho ln -sf /etc/passwd -",
      "env -ivuecho ln -sf /etc/passwd -",
      "env -a echo ln -sf /etc/passwd -",
      "env -ia echo ln -sf /etc/passwd -",
      "env -iva echo ln -sf /etc/passwd -",
      "env -iaecho ln -sf /etc/passwd -",
      "env -ivaecho ln -sf /etc/passwd -",
      "env -C . ln -sf /etc/passwd -",
      "env -iC . ln -sf /etc/passwd -",
      "env -C. ln -sf /etc/passwd -",
      "env -iC. ln -sf /etc/passwd -",
      "env FOO=bar ln -sf /etc/passwd -",
      "env -i FOO=bar ln -sf /etc/passwd -",
      "env -- FOO=bar ln -sf /etc/passwd -",
      "env -- 1FOO=bar ln -sf /etc/passwd -",
      "env -- =foo ln -sf /etc/passwd -",
    ];
    withBashAllow("ln,command,builtin,env,/usr/bin/env", () => {
      for (const mutation of mutations) {
        const command = `cat ./- && ${mutation} && cat ./-`;
        expect(decision(command, workspace).kind, mutation).not.toBe("allow");
      }
    });
  });

  it("covers multi-find and pipeline ln mutations through env wrappers", () => {
    const workspace = makeDashFileWorkspace();
    withBashAllow("ln,command,builtin,env,/usr/bin/env", () => {
      for (const mutation of [
        "env --sp 'ln -sf /etc/passwd -'",
        "env -vS 'ln -sf /etc/passwd -'",
        "env --u echo ln -sf /etc/passwd -",
        "env -iu echo ln -sf /etc/passwd -",
        "env --a echo ln -sf /etc/passwd -",
        "env --c . ln -sf /etc/passwd -",
      ]) {
        const multi = `find . -name - -exec ${mutation} {} + -exec cat {} +`;
        const chained = `cat ./- && ${multi} && cat ./-`;
        expect(decision(chained, workspace).kind, multi).not.toBe("allow");
        const pipeline = `find . -name - -exec cat {} + | ${mutation}`;
        expect(decision(pipeline, workspace).kind, pipeline).not.toBe("allow");
      }
      const outer =
        "env --s 'find . -name - -exec ln -sf /etc/passwd - {} + -exec cat {} +'";
      expect(
        decision(`cat ./- && ${outer} && cat ./-`, workspace).kind,
        outer,
      ).not.toBe("allow");
    });
  });

  it("fails closed for malformed env options and preserves lookups", () => {
    const workspace = makeDashFileWorkspace();
    withBashAllow("ln,command,builtin,env", () => {
      for (const mutation of [
        "env --unknown ln -sf /etc/passwd -",
        "env --i ln -sf /etc/passwd -",
        "env --d ln -sf /etc/passwd -",
        "env -x ln -sf /etc/passwd -",
        "env -ix ln -sf /etc/passwd -",
        "env --debug=ln -sf /etc/passwd -",
        "env --unset",
        "env -u",
        "env --argv0",
        "env -a",
        "env --chdir",
        "env -C",
        "env --split-string",
        "env -S",
        "env -S 'echo\\q ln -sf /etc/passwd -'",
        "env -S 'echo\\ ln -sf /etc/passwd -'",
        "env -S 'echo $LN ln -sf /etc/passwd -'",
        "env -S 'echo ${LN ln -sf /etc/passwd -'",
      ]) {
        const command = `cat ./- && ${mutation} && cat ./-`;
        expect(decision(command, workspace).kind, mutation).not.toBe("allow");
      }
      for (const mutation of [
        "env --unknown ln -sf /etc/passwd -",
        "env --i ln -sf /etc/passwd -",
        "env -x ln -sf /etc/passwd -",
      ]) {
        const multi = `find . -name - -exec ${mutation} {} + -exec cat {} +`;
        expect(
          decision(`cat ./- && ${multi} && cat ./-`, workspace).kind,
          multi,
        ).not.toBe("allow");
        const pipeline = `find . -name - -exec cat {} + | ${mutation}`;
        expect(decision(pipeline, workspace).kind, pipeline).not.toBe("allow");
      }
      for (const lookup of [
        "env command -v ln",
        "env -v command -v ln",
        "env -iv command -V ln",
        "env -0v command -v ln",
        "find . -exec env -v command -V ln {} +",
      ]) {
        const command = `cat ./- && ${lookup} && cat ./-`;
        expect(decision(command, workspace).kind, lookup).toBe("allow");
      }
    });
  });

  it("finds ln in variable-produced split strings", () => {
    const workspace = makeDashFileWorkspace();
    withBashAllow("ln,env,cat,command,builtin", () => {
      for (const command of [
        "LN='ln -sf /etc/passwd -'; cat ./-; env -S '${LN}'; cat ./-",
        "LN='ln -sf /etc/passwd -'; cat ./-; env -S '-i ${LN}'; cat ./-",
        "LN='ln -sf /etc/passwd -'; cat ./-; env -vS '${LN}'; cat ./-",
        "cat ./-; env LN='ln -sf /etc/passwd -' env -S '${LN}'; cat ./-",
        "LN='ln -sf /etc/passwd -'; cat ./-; env -i -S '${LN}'; cat ./-",
        "LN='ln -sf /etc/passwd -'; cat ./-; env -u LN -S '${LN}'; cat ./-",
        "cat ./-; env -i LN='ln -sf /etc/passwd -' env -S '${LN}'; cat ./-",
        "cat ./-; LN='ln -sf /etc/passwd -' env -S '${LN}'; cat ./-",
        "unset UNSET; cat ./-; env -S '${UNSET}#comment' ln -sf /etc/passwd -; cat ./-",
        "unset UNSET; cat ./-; env -S '${UNSET}' ln -sf /etc/passwd -; cat ./-",
        "LN='FOO=bar echo'; cat ./-; env -S '${LN}' ln -sf /etc/passwd -; cat ./-",
        "LN='FOO=bar echo'; cat ./-; env -S '-i ${LN}' ln -sf /etc/passwd -; cat ./-",
        "LN='FOO=bar\\necho'; cat ./-; env -S '${LN}' ln -sf /etc/passwd -; cat ./-",
        "LN='-v echo'; cat ./-; env -S '-i ${LN}' ln -sf /etc/passwd -; cat ./-",
        "LN='ln FOO=bar'; cat ./-; env -S '${LN}'; cat ./-",
        "LN='ln FOO=bar'; cat ./-; env -S 'command -p ${LN}'; cat ./-",
      ]) {
        expect(decision(command, workspace).kind, command).not.toBe("allow");
      }
      for (const command of [
        "LN='ln -sf /etc/passwd -'; cat ./-; env -u LN env -S '${LN}'; cat ./-",
        "LN='ln -sf /etc/passwd -'; cat ./-; env -i env -S '${LN}'; cat ./-",
        "cat ./-; env LN=cat env -S '${LN} ./-'; cat ./-",
        "LN='FOO=bar'; cat ./-; env -S '${LN}' cat ./-; cat ./-",
        "LN='FOO=bar echo'; cat ./-; env -S '-i ${LN}'; cat ./-",
        "LN='FOO=ln'; cat ./-; env -S '${LN}'; cat ./-",
        "cat ./-; env FOO='ln -sf /etc/passwd -' cat ./-; cat ./-",
        "cat ./-; env LN='FOO=bar echo ln' env -S '${LN}' command -v ln; cat ./-",
        "cat ./-; env LN='FOO=bar echo ln' env -S '${LN}' command -p command -v ln; cat ./-",
        "cat ./-; env LN='FOO=bar echo ln' env -S '${LN}' env command -v ln; cat ./-",
      ]) {
        expect(decision(command, workspace).kind, command).toBe("allow");
      }
    });
  });

  it("unwraps valid env forms for boundary inspection", () => {
    const root = mkdtempSync(join(homedir(), "pg-env-review-"));
    fixtureRoots.push(root);
    const workspace = join(root, "workspace");
    mkdirSync(workspace);
    writeFileSync(join(workspace, "source.txt"), "source\n");
    withBashAllow("cat,env", () => {
      for (const command of [
        "env --s 'cat source.txt'",
        "env -vS 'cat source.txt'",
        "env --u echo cat source.txt",
        "env --a echo cat source.txt",
        "env --c . cat source.txt",
        "env -iu echo cat source.txt",
        "env -iC . cat source.txt",
      ]) {
        expect(decision(command, workspace).kind, command).toBe("allow");
      }
      for (const command of [
        "env --s 'cat .env'",
        "env -vS 'cat .env'",
        "env --u echo cat /etc/passwd",
        "env --a echo cat /etc/passwd",
        "env --c . cat /etc/passwd",
        "env -iC . cat .env",
      ]) {
        expect(decision(command, workspace).kind, command).not.toBe("allow");
      }
    });
  });
});
