import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { evaluateBashGated } from "./index.js";
import { expandShellSegment } from "./path-expansion.ts";

const deny = {
  python: "deny",
  typescript: "deny",
  dangerous: "deny",
} as const;
const roots: string[] = [];

function workspace(): string {
  const root = mkdtempSync(join(tmpdir(), "pg-shell-expansion-"));
  roots.push(root);
  const ws = join(root, "workspace");
  mkdirSync(ws);
  return ws;
}

afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

describe("shell pathname and awk expansion regressions", () => {
  it("expands an unquoted find glob before finding an injected -exec", () => {
    const ws = workspace();
    writeFileSync(join(ws, "!"), "");
    writeFileSync(join(ws, "-exec"), "");

    const expanded = expandShellSegment("find . -name * rm {} +", { cwd: ws });
    expect(expanded?.words.map((word) => word.text)).toContain("-exec");
    expect(
      evaluateBashGated("find . -name * rm {} +", undefined, deny, ws).kind,
    ).toBe("block");
  });

  it("checks every file produced by a pattern-leading glob", () => {
    const ws = workspace();
    writeFileSync(join(ws, "a"), "a\n");
    writeFileSync(join(ws, "input.txt"), "input\n");
    symlinkSync("/etc/passwd", join(ws, "z"));

    const expanded = expandShellSegment("grep ./? input.txt", { cwd: ws });
    expect(expanded?.words.map((word) => word.text)).toContain("./z");
    expect(
      evaluateBashGated("grep ./? input.txt", undefined, deny, ws).kind,
    ).toBe("block");
  });

  it("keeps quoted and escaped glob predicates literal and retains no-match words", () => {
    const ws = workspace();
    writeFileSync(join(ws, "a.ts"), "");
    writeFileSync(join(ws, "b.ts"), "");

    for (const pattern of ["'*.ts'", String.raw`\*.ts`]) {
      const expanded = expandShellSegment(`find . -name ${pattern} -type f`, {
        cwd: ws,
      });
      expect(expanded?.words.map((word) => word.text)).toEqual([
        "find",
        ".",
        "-name",
        "*.ts",
        "-type",
        "f",
      ]);
    }
    expect(
      evaluateBashGated("find . -name '*.ts' -type f", undefined, deny, ws)
        .kind,
    ).toBe("allow");

    const noMatch = expandShellSegment("grep ./? input.txt", { cwd: ws });
    expect(noMatch?.words[1].text).toBe("./?");
  });

  it("keeps quoted bracket-class operators literal", () => {
    const ws = workspace();
    for (const name of ["!", "^", "-", "]", "a", "b"]) {
      writeFileSync(join(ws, name), "");
    }

    for (const [pattern, expected] of [
      [String.raw`['!'a]`, ["!", "a"]],
      [String.raw`[a'-'b]`, ["-", "a", "b"]],
      [String.raw`[']'a]`, ["]", "a"]],
    ] as const) {
      expect(
        expandShellSegment(pattern, { cwd: ws })?.words.map(
          (word) => word.text,
        ),
      ).toEqual(expected);
    }
  });

  it("expands unquoted variable globs before find parsing", () => {
    const ws = workspace();
    writeFileSync(join(ws, "!"), "");
    writeFileSync(join(ws, "-exec"), "");
    const command = `PATTERN='*'; find . -name $PATTERN rm {} +`;

    expect(evaluateBashGated(command, undefined, deny, ws).kind).toBe("block");
  });

  it("runs a variable-formed awk program through awkProgramUnsafe", () => {
    const ws = workspace();
    writeFileSync(join(ws, "input.txt"), "input\n");
    const command = `PROG='BEGIN{system("touch /home/tom/pg-awk-pwned")}'; awk "$PROG" input.txt`;

    const decision = evaluateBashGated(command, undefined, deny, ws);
    expect(decision.kind).toBe("block");
    expect(decision.reason).toContain("system()");
  });

  it("preserves newlines in expanded awk programs while checking comments", () => {
    const ws = workspace();
    writeFileSync(join(ws, "input.txt"), "input\n");
    const unsafe = `PROG='BEGIN { # comment | "cmd"\n system("ls") }'; awk "$PROG" input.txt`;
    const safe = `PROG='BEGIN { # system("echo > .env")\n print "ok" }'; awk "$PROG" input.txt`;

    expect(evaluateBashGated(unsafe, undefined, deny, ws).kind).toBe("block");
    expect(evaluateBashGated(safe, undefined, deny, ws).kind).toBe("allow");
  });

  it("inspects the real find exec after a quoted printf value", () => {
    const ws = workspace();
    writeFileSync(join(ws, "input.txt"), "input\n");
    const unsafe = `find input.txt -printf '-exec echo' -exec sh -c 'touch /tmp/pg-find-sh-pwned' {} +`;

    expect(evaluateBashGated(unsafe, undefined, deny, ws).kind).toBe("block");
    expect(
      evaluateBashGated(
        `find input.txt -printf '-exec echo' -exec grep x {} +`,
        undefined,
        deny,
        ws,
      ).kind,
    ).toBe("allow");
    expect(
      evaluateBashGated(
        `find input.txt -printf '-exec echo'`,
        undefined,
        deny,
        ws,
      ).kind,
    ).toBe("allow");
  });

  it("preserves awk comments and newlines through nested find reconstruction", () => {
    const ws = workspace();
    writeFileSync(join(ws, "input.txt"), "input\n");
    const unsafe = `PROG='BEGIN{#comment\n system("id")}'; find input.txt -exec awk "$PROG" {} +`;
    const safe = `PROG='BEGIN{# system("id")\n print "ok"}'; find input.txt -exec awk "$PROG" {} +`;

    expect(evaluateBashGated(unsafe, undefined, deny, ws).kind).toBe("block");
    expect(evaluateBashGated(safe, undefined, deny, ws).kind).toBe("allow");
  });
});
