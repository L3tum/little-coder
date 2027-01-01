import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  CLASSIC_GATE_POLICIES,
  DEFAULT_SANDBOX_POLICIES,
  evaluateBashGated,
  safePrefixBoundaryNote,
} from "./index.js";

const WS = "/home/testuser/proj";
const roots: string[] = [];
const savedHome = process.env.HOME;
const savedAllow = process.env.LITTLE_CODER_BASH_ALLOW;
const awkContinuations = [
  ["immediate/LF", "\\\n"],
  ["immediate/CRLF", "\\\r\n"],
  ["space/LF", "\\ \n"],
  ["tab/LF", "\\\t\n"],
  ["repeated-space/LF", "\\  \n"],
  ["form-feed/LF", "\\\f\n"],
  ["vertical-tab/LF", "\\\v\n"],
  ["space/CRLF", "\\ \r\n"],
  ["tab/CRLF", "\\\t\r\n"],
  ["repeated-space/CRLF", "\\  \r\n"],
  ["CR/space/LF", "\\\r \n"],
  ["CR/tab/LF", "\\\r\t\n"],
  ["space/CR/space/LF", "\\ \r \n"],
] as const;

beforeEach(() => {
  process.env.HOME = "/home/testuser";
  delete process.env.LITTLE_CODER_BASH_ALLOW;
});

afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
  if (savedAllow === undefined) delete process.env.LITTLE_CODER_BASH_ALLOW;
  else process.env.LITTLE_CODER_BASH_ALLOW = savedAllow;
});

afterEach(() => {
  if (savedHome === undefined) delete process.env.HOME;
  else process.env.HOME = savedHome;
});

function gated(command: string, cwd = WS) {
  return evaluateBashGated(command, undefined, DEFAULT_SANDBOX_POLICIES, cwd);
}

function classic(command: string, cwd = WS) {
  return evaluateBashGated(command, undefined, CLASSIC_GATE_POLICIES, cwd);
}

function workspaceWithDash(): string {
  const root = mkdtempSync(join(tmpdir(), "pg-parser-gaps-"));
  roots.push(root);
  const workspace = join(root, "workspace");
  mkdirSync(workspace);
  writeFileSync(join(workspace, "-"), "inside\n");
  writeFileSync(join(workspace, "f.txt"), "input\n");
  return workspace;
}

function parserGapDirs() {
  const root = mkdtempSync(
    join(savedHome ?? homedir(), "pg-parser-gaps-dirs-"),
  );
  roots.push(root);
  const workspace = join(root, "workspace");
  const inside = join(workspace, "inside");
  const outside = join(root, "outside");
  mkdirSync(inside, { recursive: true });
  mkdirSync(outside);
  writeFileSync(join(workspace, "f.txt"), "workspace\n");
  writeFileSync(join(workspace, "-"), "inside\n");
  writeFileSync(join(inside, "f.txt"), "inside\n");
  writeFileSync(join(outside, "f.txt"), "outside\n");
  return { workspace, inside, outside };
}

function allowCommands(commands: string, run: () => void): void {
  process.env.LITTLE_CODER_BASH_ALLOW = commands;
  run();
}

describe("permission-gate parser gap regressions", () => {
  it("inspects attached and parenthesized GNU sed commands", () => {
    const commands = [
      "sed -e 'etouch /tmp/pg-parser-gaps/a-pwned' f.txt",
      "sed -e 'eln -sf /etc/passwd -' f.txt",
      "sed -e 'w/tmp/pg-parser-gaps/d-out' f.txt",
      "sed -e 'r/etc/passwd' f.txt",
      "sed -e 'e(touch /tmp/pg-parser-gaps/a-pwned)' f.txt",
      "sed -e '1,2etouch /tmp/pg-parser-gaps/a-pwned' f.txt",
      "sed -e '/foo/Ietouch /tmp/pg-parser-gaps/a-pwned' f.txt",
      "sed -e '/foo/Mw/tmp/pg-parser-gaps/d-out' f.txt",
      "sed -eetouch /tmp/pg-parser-gaps/a-pwned f.txt",
      "sed -eeln -sf /etc/passwd - f.txt",
      "sed -ew/tmp/pg-parser-gaps/d-out f.txt",
      "sed -ee(touch /tmp/pg-parser-gaps/a-pwned) f.txt",
    ];
    for (const command of commands) {
      expect(gated(command), command).toMatchObject({ kind: "ask" });
      expect(safePrefixBoundaryNote(command, WS), command).toContain("sed");
    }
  });

  it("fails closed for ambiguous sed program forms", () => {
    for (const command of [
      "sed -e 'e' f.txt",
      "sed -e 'e(' f.txt",
      "sed -e 's/a/b/e' f.txt",
      "sed -e 's/a/b/2e' f.txt",
      "sed -e",
      "cp -t",
      "sort -o",
      "sed --f 1p f.txt",
    ]) {
      expect(gated(command), command).not.toMatchObject({ kind: "allow" });
    }
  });

  it("resolves GNU long-option abbreviations and operands", () => {
    for (const command of [
      "sed --expr='etouch /tmp/pg-parser-gaps/a-pwned' f.txt",
      "sed --expression 'w/tmp/pg-parser-gaps/d-out' f.txt",
      "sed --file=/tmp/pg-parser-gaps/program.sed f.txt",
      "cp --target-d=/etc cp-target source.txt",
      "cp --target-d /etc cp-target source.txt",
      "sort --o=/etc/sorted input.txt",
      "sort --o /etc/sorted input.txt",
      "sort --output /etc/sorted input.txt",
    ]) {
      expect(gated(command), command).not.toMatchObject({ kind: "allow" });
    }
    expect(gated("cat --not-a-real-option=value", WS).kind).not.toBe("allow");
  });

  it("normalizes absolute command paths before boundary inspection", () => {
    for (const command of [
      "/usr/bin/cat /etc/passwd",
      "/usr/bin/cat .env",
      "/usr/bin/find . -delete",
      "/usr/bin/find . -weirdnewverb x",
      "/usr/bin/sed -e 'etouch /tmp/pg-parser-gaps/a-pwned' f.txt",
      "/usr/bin/sort --o /etc/sorted input.txt",
      "/usr/bin/awk '{system(\"id\")}' f.txt",
      "command /usr/bin/cat /etc/passwd",
    ]) {
      expect(gated(command), command).not.toMatchObject({ kind: "allow" });
    }
    expect(gated("/usr/bin/cat README.md", WS).kind).toBe("allow");
  });

  it("propagates ln mutation scopes through sed and shell programs", () => {
    const workspace = workspaceWithDash();
    allowCommands("ln,sed,sh,bash,command,env", () => {
      for (const mutation of [
        "sed -e 'eln -sf /etc/passwd -' f.txt",
        "sed --expression 'eln -sf /etc/passwd -' f.txt",
        "sed --expr='e(ln -sf /etc/passwd -)' f.txt",
        "sed --file=/tmp/pg-parser-gaps/program.sed f.txt",
        "sed -e 'e(ln -sf /etc/passwd -)' f.txt",
        "sed -e 'e(echo hi)eln -sf /etc/passwd -' f.txt",
        "sed -e 's#a#ln -sf /etc/passwd -#e' f.txt",
        "sed -e 's#a#ln -sf /etc/passwd -#2e' f.txt",
        "sh -c 'ln -sf /etc/passwd -'",
        "bash -c 'ln -sf /etc/passwd -'",
        "sh -c 'find . -name - -exec ln -sf /etc/passwd {} +'",
        "sh -c 'find . -name - -exec ln -sf /etc/passwd \\; '",
        "find . -name - -exec sh -c 'ln -sf /etc/passwd -' {} +",
        "sh -c 'LN=ln; $LN -sf /etc/passwd -'",
        "sh -c 'read LN; $LN -sf /etc/passwd -'",
        "sh -c 'eval \"ln -sf /etc/passwd -\"'",
        "command /usr/bin/sh -c 'ln -sf /etc/passwd -'",
      ]) {
        const command = `cat ./- && ${mutation} && cat ./-`;
        const result = classic(command, workspace);
        expect(result.kind, command).not.toBe("allow");
        expect(result.reason, command).toContain("ln can replace a symlink");
      }
    });
  });

  it("recognizes GNU sed substitution e flags with whitespace and delimiters", () => {
    for (const command of [
      "sed -e 's/a/touch PWNED/e' f.txt",
      "sed -e 's/a/touch PWNED/2e' f.txt",
      "sed -e 's#a#ln -sf /etc/passwd -#e' f.txt",
      "sed -e 's#a#ln -sf /etc/passwd -#2e' f.txt",
      "sed -e 's|a|touch PWNED|ge' f.txt",
      "sed -e 's/a/touch PWNED/ e' f.txt",
    ]) {
      expect(gated(command), command).not.toMatchObject({ kind: "allow" });
      expect(safePrefixBoundaryNote(command, WS), command).toContain("sed");
    }
  });

  it("fails closed for ambiguous sed substitutions", () => {
    for (const command of [
      "sed -e 's/a/touch PWNED' f.txt",
      "sed -e 's#a#ln -sf /etc/passwd -' f.txt",
      "sed -e 's/a/touch PWNED/2e' f.txt",
    ]) {
      expect(gated(command), command).not.toMatchObject({ kind: "allow" });
    }
  });

  it("normalizes awk continuations before lexing", () => {
    for (const [name, continuation] of awkContinuations) {
      const system = `system${continuation}("touch PWNED")`;
      const write = `print "x"${continuation}> "PWNED"`;
      for (const command of [
        `awk 'BEGIN{${system}}' f.txt`,
        `awk 'BEGIN{${write}}' f.txt`,
        `find . -exec awk 'BEGIN{${system}}' {} +`,
        `find . -exec awk 'BEGIN{${write}}' {} +`,
        `cat f.txt | awk 'BEGIN{${system}}'`,
        `cat f.txt | awk 'BEGIN{${write}}'`,
      ]) {
        expect(gated(command, WS), `${name}: ${command}`).not.toMatchObject({
          kind: "allow",
        });
      }
    }
  });

  it("propagates ln mutation scope through continued awk find programs", () => {
    const workspace = workspaceWithDash();
    allowCommands("ln,awk,find,cat", () => {
      for (const [name, continuation] of awkContinuations) {
        const mutation = `find . -name - -exec awk 'BEGIN{system${continuation}("ln -sf /etc/passwd -")}' {} +`;
        const command = `cat ./- && ${mutation} && cat ./-`;
        const result = classic(command, workspace);
        expect(result.kind, `${name}: ${command}`).not.toBe("allow");
        expect(result.reason, `${name}: ${command}`).toContain(
          "ln can replace a symlink",
        );
      }
    });
  });

  it("uses env -C as the wrapped command cwd", () => {
    const { workspace } = parserGapDirs();
    allowCommands("cat,env,find,touch,ln,command", () => {
      for (const command of [
        "env -C inside cat f.txt",
        "env -Cinside cat f.txt",
        "env --chdir inside cat f.txt",
        "env --chdir=inside cat f.txt",
        "env --c inside cat f.txt",
        "env --ch=inside cat f.txt",
        "/usr/bin/env -C inside cat f.txt",
        "command env -C inside cat f.txt",
        "env -S '-C inside cat f.txt'",
        "env -S '-Cinside cat f.txt'",
        "env -S '--chdir=inside cat f.txt'",
        "env -C inside env -C ../ cat f.txt",
        "env -C inside cat ../f.txt",
        "env -C inside touch ../inside-write",
        "find . -exec env -C inside cat f.txt {} +",
        "find . -exec env -S '-C inside cat f.txt' {} +",
        "find . -exec env -C inside cat f.txt {} \\;",
        "cat f.txt | env -C inside cat ../f.txt",
        "cat f.txt | env -S '-C inside cat ../f.txt'",
      ]) {
        expect(classic(command, workspace), command).toMatchObject({
          kind: "allow",
        });
      }
      for (const command of [
        "env -C /etc cat passwd",
        "env --chdir=/etc cat passwd",
        "env --c=/etc cat passwd",
        "/usr/bin/env -C /etc cat passwd",
        "command env -C /etc cat passwd",
        "env -S '-C /etc cat passwd'",
        "env -C ../outside cat f.txt",
        "env -C inside cat ../../outside/f.txt",
        "env -C /etc touch parser-gap-relative-write",
        "env -C inside touch ../../outside-write",
        "env -C inside touch /home/testuser/parser-gap-absolute-write",
        "find . -exec env -C /etc cat passwd {} +",
        "find . -exec env -S '-C /etc cat passwd' {} +",
        "find . -exec env -C /etc cat passwd {} \\;",
        "cat f.txt | env -C /etc cat passwd",
        "cat f.txt | env -S '-C /etc cat passwd'",
      ]) {
        expect(classic(command, workspace), command).not.toMatchObject({
          kind: "allow",
        });
      }
    });
  });

  it("resolves nested env -S chdir from the original invocation cwd", () => {
    const { workspace } = parserGapDirs();
    allowCommands("cat,env,find", () => {
      const outerOptions = [
        "-C inside",
        "--chdir inside",
        "--chdir=inside",
        "--c inside",
        "--c=inside",
      ];
      const splitOptions = [
        "-C ../outside",
        "-C../outside",
        "--chdir ../outside",
        "--chdir=../outside",
        "--c ../outside",
        "--c=../outside",
        "--ch=../outside",
      ];
      for (const outer of outerOptions) {
        for (const inner of splitOptions) {
          const command = `env ${outer} -S '${inner} cat f.txt'`;
          expect(classic(command, workspace), command).not.toMatchObject({
            kind: "allow",
          });
        }
      }
      for (const command of [
        "env -C inside -S '-Cinside cat ../../outside/f.txt'",
        "env -C inside -S '-C inside cat ../../outside/f.txt'",
        "env -C inside -S '--chdir inside cat ../../outside/f.txt'",
        "env -C inside -S '--chdir=inside cat ../../outside/f.txt'",
        "env -C inside -S '--c inside cat ../../outside/f.txt'",
        "env -C inside -S '--c=inside cat ../../outside/f.txt'",
        "find . -exec env -C inside -S '-C../outside cat f.txt' {} +",
        "find . -exec env -C inside -S '-Cinside cat ../../outside/f.txt' {} +",
        "cat f.txt | env -C inside -S '-C../outside cat f.txt'",
        "cat f.txt | env -C inside -S '-Cinside cat ../../outside/f.txt'",
      ]) {
        expect(classic(command, workspace), command).not.toMatchObject({
          kind: "allow",
        });
      }
      for (const command of [
        "env -C inside -S '-Cinside cat f.txt'",
        "env -C inside -S '-C inside cat f.txt'",
        "env -C inside -S '--chdir=inside cat f.txt'",
        "env -C inside -S '--c=inside cat f.txt'",
      ]) {
        expect(classic(command, workspace), command).toMatchObject({
          kind: "allow",
        });
      }
    });
  });

  it("bails on sort compress-program execution and its abbreviations", () => {
    for (const command of [
      "sort --compress-program 'touch PWNED' input.txt",
      "sort --compress-program='touch PWNED' input.txt",
      "sort --compress 'touch PWNED' input.txt",
      "sort --comp='touch PWNED' input.txt",
      "sort --compress-p 'touch PWNED' input.txt",
    ]) {
      expect(gated(command, WS), command).not.toMatchObject({ kind: "allow" });
      expect(safePrefixBoundaryNote(command, WS), command).toContain(
        "compress-program",
      );
    }
    expect(gated("sort --unique input.txt", WS).kind).toBe("allow");
    expect(gated("sort --u input.txt", WS).kind).toBe("allow");
  });
});
