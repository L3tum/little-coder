// Regression battery for the 2026-08 external-boundary audit fixes:
//   1. the `glob` TOOL now has a boundary branch (it had none at all —
//      `glob path=~/.ssh pattern=*` listed private keys prompt-free), and
//      findRead/glob patterns may not be ABSOLUTE (fs.glob ignores the
//      base for absolute patterns).
//   2. safe-prefix ARGUMENT INSPECTION: a prefix matched by COMMAND NAME
//      no longer pre-approves reading outside the workspace, touching
//      guarded secrets, or write/exec flags (sed -i, find -delete,
//      rg --pre=…, sort -o, …). Every tightening is pinned on BOTH sides:
//      blocked for the outside/guarded shape, allowed for the ordinary
//      in-workspace use.
// Hermetic: no fs reads/writes at all — the fake HOME is a lexical path
// (os.homedir() prefers $HOME), every decision is pure path math + the
// realpath-lexical fallback. The skills-dir case points
// LITTLE_CODER_USER_SKILLS_DIR at a temp dir and removes the dir (the
// matcher is lexical).
import { mkdtempSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import {
  evaluateBashGated,
  getExternalWorkspaceAccess,
  isSafeBash,
  safePrefixBoundaryNote,
} from "./index.js";

const WS = "/home/testuser/proj";
const prevHome = process.env.HOME;
const prevSkills = process.env.LITTLE_CODER_USER_SKILLS_DIR;

beforeEach(() => {
  // Fake HOME, re-set for EVERY test (afterEach below restores it, so a
  // module-level set would only cover the first test).
  process.env.HOME = "/home/testuser"; // fake, never touched on disk
  if (prevSkills === undefined) delete process.env.LITTLE_CODER_USER_SKILLS_DIR;
  else process.env.LITTLE_CODER_USER_SKILLS_DIR = prevSkills;
});
afterAll(() => {
  if (prevHome === undefined) delete process.env.HOME;
  else process.env.HOME = prevHome;
  if (prevSkills === undefined) delete process.env.LITTLE_CODER_USER_SKILLS_DIR;
  else process.env.LITTLE_CODER_USER_SKILLS_DIR = prevSkills;
});

// Production shape: the gate hot path always passes ctx.cwd + default
// sandbox policies (dangerous scope = ask → the prompt).
function gated(cmd: string, cwd = WS) {
  return evaluateBashGated(cmd, undefined, undefined, cwd);
}

describe("safe-prefix boundary: the audit PoCs now require a prompt", () => {
  // The review's three headline PoCs.
  it("blocks cat of private keys, system files, and .env", () => {
    expect(gated("cat ~/.ssh/id_rsa")).toMatchObject({ kind: "ask" });
    expect(gated("cat $HOME/.ssh/id_rsa")).toMatchObject({ kind: "ask" });
    expect(gated("cat /etc/passwd")).toMatchObject({ kind: "ask" });
    expect(gated("cat .env")).toMatchObject({ kind: "ask" });
    expect(gated("cat .env")).toMatchObject({
      reason: expect.stringContaining("write-guarded path"),
    });
    expect(isSafeBash("cat ~/.ssh/id_rsa", undefined, WS)).toBe(false);
    expect(isSafeBash("cat /etc/passwd", undefined, WS)).toBe(false);
  });
  it("blocks in-place sed — even on plain repo files (write flag bails)", () => {
    for (const cmd of [
      "sed -i s/x/y/ .env",
      "sed -i s/x/y/ .git/config",
      "sed -i s/x/y/ ~/.bashrc",
      "sed --in-place s/x/y/ README.md",
      "sed -i.bak s/x/y/ src/app.ts",
    ]) {
      expect(gated(cmd)).toMatchObject({ kind: "ask" });
      expect(gated(cmd)).toMatchObject({
        reason: expect.stringContaining("flag"),
      });
      // …and in the classic (no-cwd) membership view too: the FLAG is the
      // problem, no workspace anchor needed.
      expect(isSafeBash(cmd)).toBe(false);
    }
  });
  it("blocks sed e/r/w programs (arbitrary file I/O / program execution)", () => {
    expect(gated("sed '2,5w /tmp/stolen.txt' notes.txt")).toMatchObject({
      kind: "ask",
    });
    expect(gated("sed '1r /etc/passwd' notes.txt")).toMatchObject({
      kind: "ask",
    });
    expect(gated("sed -e '1r /etc/shadow' f")).toMatchObject({ kind: "ask" });
  });
  it("blocks find -delete / -exec / unknown verbs", () => {
    expect(gated("find / -delete")).toMatchObject({ kind: "ask" });
    expect(gated("find . -name x -delete")).toMatchObject({ kind: "ask" });
    expect(gated("find . -exec rm {} ;")).toMatchObject({ kind: "ask" });
    expect(gated("find . -delete -name '*.ts'")).toMatchObject({
      kind: "ask",
    });
    // unknown verb fails closed
    expect(gated("find . -weirdnewverb x")).toMatchObject({ kind: "ask" });
    // flag-only bail runs without any anchor too
    expect(isSafeBash("find / -delete")).toBe(false);
  });
  it("auto-approves find -exec when the inner command is safe", () => {
    // The escaped `\;` and `+` terminators must not force a prompt when the
    // command find runs is itself an allow-listed read. These are the common
    // agent forms that used to ask every time, even with dangerous allowed.
    for (const cmd of [
      String.raw`find . -exec grep x {} \;`,
      String.raw`find . -name '*.ts' -exec grep -l foo {} \;`,
      `find . -name x -exec wc -l {} +`,
      String.raw`find . -maxdepth 1 -name '*.log' -exec ls -la {} \;`,
    ])
      expect(gated(cmd), cmd).toMatchObject({ kind: "allow" });
  });
  it("asks when find -exec runs a dangerous / unknown inner command", () => {
    // The segment is scoped by the inner command: `rm` and an unrecognized
    // program fall under the dangerous scope (ask by default).
    for (const cmd of [
      String.raw`find . -exec rm {} \;`,
      String.raw`find . -exec rm -rf {} \;`,
      String.raw`find . -exec ./deploy.sh {} \;`,
      String.raw`find . -exec sh -c 'x' {} \;`,
    ])
      expect(gated(cmd), cmd).toMatchObject({ kind: "ask" });
    // …and a `+`-terminated dangerous inner behaves the same.
    expect(gated("find . -exec rm -rf {} +")).toMatchObject({ kind: "ask" });
  });
  it("enforces the inner command's own boundary", () => {
    // The command find runs must itself respect the workspace / secret rules,
    // exactly as if it ran standalone.
    expect(gated(String.raw`find . -exec cat /etc/passwd {} \;`)).toMatchObject(
      { kind: "ask" },
    );
    expect(gated(String.raw`find . -exec cat .env {} \;`)).toMatchObject({
      kind: "ask",
      reason: expect.stringContaining("write-guarded path"),
    });
  });
  it("keeps an early + inside the find -exec inner command", () => {
    const cmd = "find match -exec cat -- + -name /etc/passwd {} +";
    expect(gated(cmd)).toMatchObject({
      kind: "ask",
      reason: expect.stringContaining("/etc/passwd"),
    });
  });
  it("scans outer predicates after a plus terminator", () => {
    expect(gated("find . -exec cat {} + -delete")).toMatchObject({
      kind: "ask",
      reason: expect.stringContaining("-delete"),
    });
  });
  it("never loosens the guard for a find chained with a real operator", () => {
    // The escaped-`;` carve-out is ONLY for a lone find; a real separator or
    // chain still hits the shell-operator guard.
    expect(
      gated(String.raw`find . -exec grep x {} \; ; rm -rf /`),
    ).toMatchObject({ kind: "ask" });
    expect(
      gated(String.raw`find . -exec grep x {} \; && echo done`),
    ).toMatchObject({ kind: "ask" });
  });
  it("a find -exec ask names the real command, not the internal sentinel", () => {
    const d = gated(String.raw`find . -exec rm -rf {} \;`);
    expect(d.reason).not.toContain("find-exec-end");
    expect(d.reason).toContain("\\;");
  });
  it("scopes find -exec rm by its inner, at parity with a bare rm (gate only)", () => {
    // This is the GATE in isolation. The gate is a SCOPE policy: it classifies
    // a find segment by its inner command's scope, so with the dangerous scope
    // ALLOWED the gate lets `find … -exec rm -rf …` through — exactly as it
    // lets a bare `rm -rf` through. It does NOT auto-run: the security layer's
    // destructive-confirm net is scope-independent and still confirms every
    // recursive delete regardless of this policy. That always-confirm property
    // (find-exec rm -rf ≡ bare rm -rf, always prompted) is pinned end-to-end
    // in guard-precedence.test.ts, "recursive delete always confirms".
    const dangerousAllow = {
      python: "allow",
      typescript: "allow",
      dangerous: "allow",
    } as never;
    const findKind = evaluateBashGated(
      String.raw`find . -exec rm -rf {} \;`,
      undefined,
      dangerousAllow,
      WS,
    ).kind;
    const bareKind = evaluateBashGated(
      "rm -rf ./sweep",
      undefined,
      dangerousAllow,
      WS,
    ).kind;
    expect(findKind).toBe(bareKind); // parity: the gate cannot diverge them
    // …and under the DEFAULT (dangerous = ask) the gate itself prompts.
    expect(
      evaluateBashGated(
        String.raw`find . -exec rm -rf {} \;`,
        undefined,
        undefined,
        WS,
      ).kind,
    ).toBe("ask");
    // A non-recursive inner (`rm file`) is NOT recursive delete, so it is not
    // always-confirmed and tracks the scope like any other dangerous command.
    expect(
      evaluateBashGated(
        String.raw`find . -exec rm file.txt {} \;`,
        undefined,
        dangerousAllow,
        WS,
      ).kind,
    ).toBe("allow");
  });
  it("blocks rg/grep --pre (arbitrary program execution via a reader)", () => {
    expect(gated("rg --pre=/bin/sh needle")).toMatchObject({ kind: "ask" });
    expect(gated("rg --pre x needle")).toMatchObject({ kind: "ask" });
    expect(gated("grep --pre=/bin/sh needle f")).toMatchObject({
      kind: "ask",
    });
    expect(isSafeBash("rg --pre=/bin/sh needle")).toBe(false);
  });
  it("blocks reads of guarded secrets through every reader role", () => {
    for (const cmd of [
      "head -n 20 .env",
      "tail -f .env",
      "grep secret .env",
      "grep -r secret ~/.config",
      "grep secret /home/testuser/.aws/credentials",
      "rg token ~/.aws/credentials",
      "wc -l ~/.ssh/id_ed25519",
      "sort .env",
      "sha256sum .env",
      "diff .env /tmp/x",
      "awk '{print}' .env",
      "sed -n 1,10p .env",
      "cat config/tls.pem",
      "cat ~/.ssh/id_rsa.pub",
      "ls .env",
    ])
      expect(gated(cmd)).toMatchObject({ kind: "ask" });
  });
  it("blocks outside-workspace reads and writes of ordinary files", () => {
    for (const cmd of [
      "cat /home/other/notes.txt",
      "head -n 5 ../secrets.md",
      "ls ~/.aws",
      "du -sh ~",
      "touch ~/.bashrc",
      "mkdir ~/bin",
      "mv notes.txt /home/other/x",
      "cp notes.txt /home/other/x",
      "cp .env /tmp/leak", // SOURCE is a guarded secret (read role)
      "sort -o /etc/x notes.txt", // write flag on a reader
      "realpath ~/.npmrc",
      "stat ~/.gitconfig",
      "find ~/.ssh -name id_rsa", // outside START POINT
      "cat $SOMEVAR/file", // unresolved expansion — fail closed
    ])
      expect(gated(cmd)).toMatchObject({ kind: "ask" });
  });
  it("names the boundary in the reason so the prompt is actionable", () => {
    const d = gated("cat /etc/passwd");
    expect(d.kind === "ask" && d.reason).toContain("outside the workspace");
    expect(d.kind === "ask" && d.reason).toContain("/etc/passwd");
  });
  it("the boundary holds even under family-wide allow policies", () => {
    // python=allow / dangerous=allow govern EXECUTION, not the file
    // boundary: `python ~/.hidden.py` still prompts; its in-workspace
    // sibling stays allowed.
    const allAllow = {
      python: "allow",
      typescript: "allow",
      dangerous: "ask",
    } as never;
    expect(
      evaluateBashGated("python ~/.hidden.py", undefined, allAllow, WS).kind,
    ).toBe("ask");
    expect(
      evaluateBashGated("python src/train.py", undefined, allAllow, WS).kind,
    ).toBe("allow");
    expect(
      evaluateBashGated("find . -delete", undefined, allAllow, WS).kind,
    ).toBe("ask");
    expect(
      evaluateBashGated("cat /etc/passwd", undefined, allAllow, WS).kind,
    ).toBe("ask");
    expect(evaluateBashGated("cat .env", undefined, allAllow, WS).kind).toBe(
      "ask",
    );
  });

  it("explicit prefix-policy allow skips the inspection (one intent, one allow)", () => {
    const allow = () => ({
      policy: "allow" as const,
      prefix: "cat ",
      source: "global" as const,
    });
    expect(
      evaluateBashGated("cat /etc/passwd", undefined, undefined, WS, allow)
        .kind,
    ).toBe("allow");
    expect(
      evaluateBashGated("find . -delete", undefined, undefined, WS, () => ({
        policy: "allow" as const,
        prefix: "find ",
        source: "repo",
      })).kind,
    ).toBe("allow");
    // ask/deny policies never loosen:
    expect(
      evaluateBashGated("cat /etc/passwd", undefined, undefined, WS, () => ({
        policy: "ask" as const,
        prefix: "cat ",
        source: "global",
      })).kind,
    ).toBe("ask");
  });
});

describe("safe-prefix boundary: daily in-workspace use stays prompt-free", () => {
  const allowed = [
    "cat README.md",
    "cat docs/CHANGELOG.md",
    "cat docs/my file.txt", // quoted-with-space (scanner inlined)
    "cat -",
    "cat $PWD/README.md", // $PWD resolves to the workspace → allowed
    "cat $HOME/.pi/skills/my-skill/SKILL.md", // skills root exception
    "ls -la",
    "ls -la src/",
    "ls",
    "ls /tmp/scratch", // tmp exception
    "head -n 20 src/app.ts",
    "head -50 data.csv",
    "tail -n 5 logs/app.log",
    "tail -f logs/app.log",
    "wc -l README.md",
    "grep -rn TODO: src/",
    "grep /etc/passwd src/", // pattern-leading: a PATTERN is not a path
    "grep -E 'a|b' . | head",
    "grep -rn log4j . | head -20",
    "rg export class src",
    "rg --hidden -g !dist pattern .",
    "fd \\.test\\.ts$",
    "find . -name *.ts -type f",
    "find src -maxdepth 2 -newer build.log",
    "sed -n '1,50p' src/app.ts",
    "sed s/foo/bar/ README.md",
    "awk {print} file.txt",
    "diff a.txt b.txt",
    "sort data.txt | uniq | wc -l",
    "cut -d: -f1 users.lst",
    "sha256sum dist/bundle.js",
    "stat src/index.ts",
    "du -sh node_modules",
    "realpath src/deep/../file.ts",
    "cp README.md README.md.bak",
    "mv old-name.ts new-name.ts",
    "cp x .env", // DEST .env → the SECURITY layer's block, not a gate prompt
    "cp notes.txt /tmp/scratch.txt", // tmp dest
    "touch notes.md",
    "mkdir -p src/new-dir",
    "grep -e log4j -r lib",
    "grep -f patterns.txt src/",
    "git status",
    "echo hello",
  ];
  for (const cmd of allowed)
    it(`allows: ${cmd}`, () => {
      expect(gated(cmd)).toMatchObject({ kind: "allow" });
      expect(isSafeBash(cmd, undefined, WS)).toBe(true);
    });

  it("keeps the classic no-anchor membership view for path-free questions", () => {
    // No cwd anchor: path checks skip (nothing to resolve against), flag
    // checks still run. The gate hot path always passes ctx.cwd.
    expect(isSafeBash("cat /etc/hosts")).toBe(true);
    expect(safePrefixBoundaryNote("cat /etc/passwd")).toBeNull();
    expect(safePrefixBoundaryNote("find . -delete")).toContain("-delete");
    expect(safePrefixBoundaryNote("cat /etc/passwd", WS)).toContain(
      "outside the workspace",
    );
    expect(safePrefixBoundaryNote("cat README.md", WS)).toBeNull();
    // commands outside the inspected table keep their documented trust
    expect(
      safePrefixBoundaryNote("curl -I https://example.com", WS),
    ).toBeNull();
  });

  it("skills-root exception follows LITTLE_CODER_USER_SKILLS_DIR", () => {
    const skills = mkdtempSync(join(tmpdir(), "pg-bound-skills-"));
    process.env.LITTLE_CODER_USER_SKILLS_DIR = skills;
    try {
      expect(gated(`cat ${skills}/my-skill/SKILL.md`)).toMatchObject({
        kind: "allow",
      });
      expect(gated(`grep x ${skills}/refs/other.md`)).toMatchObject({
        kind: "allow",
      });
    } finally {
      rmdirSync(skills);
    }
  });
});

describe("getExternalWorkspaceAccess: glob tool (was: no branch at all)", () => {
  it("flags outside-workspace bases", () => {
    expect(getExternalWorkspaceAccess("glob", { path: "~/.ssh" }, WS)).toEqual({
      summary: "/home/testuser/.ssh",
    });
    expect(getExternalWorkspaceAccess("glob", { path: "/etc" }, WS)).toEqual({
      summary: "/etc",
    });
    expect(
      getExternalWorkspaceAccess("glob", { path: "../outside" }, WS),
    ).toEqual({ summary: "/home/testuser/outside" });
  });
  it("flags pattern escapes: traversal AND absolute patterns", () => {
    expect(
      getExternalWorkspaceAccess("glob", { pattern: "../*.ts" }, WS),
    ).toEqual({
      summary: "/home/testuser/proj (pattern escapes base: ../*.ts)",
    });
    expect(
      getExternalWorkspaceAccess("glob", { pattern: "/etc/**/*.pub" }, WS),
    ).toEqual({
      summary:
        "/home/testuser/proj (absolute pattern ignores base: /etc/**/*.pub)",
    });
    // findRead shares the absolute-pattern tightening:
    expect(
      getExternalWorkspaceAccess("findRead", { pattern: "/etc/**" }, WS),
    ).toEqual({
      summary: "/home/testuser/proj (absolute pattern ignores base: /etc/**)",
    });
  });
  it("allows in-workspace bases and the trusted roots", () => {
    expect(
      getExternalWorkspaceAccess("glob", { pattern: "src/**/*.ts" }, WS),
    ).toBeNull();
    expect(
      getExternalWorkspaceAccess("glob", { path: "src", pattern: "*.ts" }, WS),
    ).toBeNull();
    expect(
      getExternalWorkspaceAccess(
        "glob",
        { path: tmpdir(), pattern: "pi-bash-*.log" },
        WS,
      ),
    ).toBeNull();
    const skills = mkdtempSync(join(tmpdir(), "pg-glob-skills-"));
    process.env.LITTLE_CODER_USER_SKILLS_DIR = skills;
    try {
      expect(
        getExternalWorkspaceAccess(
          "glob",
          { path: join(skills, "my-skill"), pattern: "*.md" },
          WS,
        ),
      ).toBeNull();
    } finally {
      rmdirSync(skills);
    }
  });
  it("keeps findRead's existing exceptions green", () => {
    expect(
      getExternalWorkspaceAccess(
        "findRead",
        { path: "../", pattern: "*.ts" },
        WS,
      ),
    ).toEqual({ summary: "/home/testuser" });
    expect(
      getExternalWorkspaceAccess(
        "findRead",
        { path: tmpdir(), pattern: "pi-bash-abc.log" },
        WS,
      ),
    ).toBeNull();
  });
});
