import { describe, expect, it } from "vitest";
import {
  analyzeFindSegment,
  EXEC_TERMINATORS,
  FIND_EXEC_SENTINEL,
} from "./find-exec.ts";

const inners = (cmd: string) =>
  analyzeFindSegment(cmd).execs.map((e) => e.inner);

describe("analyzeFindSegment", () => {
  it("recognises find (bare or a path form) and nothing else", () => {
    expect(analyzeFindSegment("find . -type f").isFind).toBe(true);
    expect(analyzeFindSegment("/usr/bin/find . -type f").isFind).toBe(true);
    expect(analyzeFindSegment("grep -r x .").isFind).toBe(false);
    expect(analyzeFindSegment("").isFind).toBe(false);
  });

  it("reports non-exec destructive verbs", () => {
    expect(analyzeFindSegment("find . -delete").destructive).toEqual([
      "-delete",
    ]);
    expect(
      analyzeFindSegment("find . -name x -fprint out").destructive,
    ).toEqual(["-fprint"]);
    expect(analyzeFindSegment("find . -exec grep x {} ;").destructive).toEqual(
      [],
    );
  });

  it("extracts each exec inner command, terminated by ; / + / \\; / sentinel", () => {
    expect(inners("find . -exec grep x {} ;")).toEqual(["grep x {}"]);
    expect(inners("find . -exec rm -rf {} +")).toEqual(["rm -rf {}"]);
    expect(inners(`find . -exec sha1sum {} ${FIND_EXEC_SENTINEL}`)).toEqual([
      "sha1sum {}",
    ]);
    // escaped terminator recognised in the shared set
    expect(EXEC_TERMINATORS.has("\\;")).toBe(true);
  });

  it("only terminates on + immediately after {}", () => {
    const cmd = "find match -exec cat -- + -name /etc/passwd {} + -delete";
    expect(inners(cmd)).toEqual(["cat -- + -name /etc/passwd {}"]);
    expect(analyzeFindSegment(cmd).destructive).toEqual(["-delete"]);
    expect(inners(String.raw`find . -exec cat {} \+ -print`)).toEqual([
      "cat {}",
    ]);
  });

  it("handles several exec clauses and a bare exec verb (runs nothing)", () => {
    expect(inners("find . -exec a {} ; -exec b {} +")).toEqual([
      "a {}",
      "b {}",
    ]);
    // a bare -okdir with no following command yields an empty inner
    expect(inners("find /tmp -okdir")).toEqual([""]);
    // exec clause followed by a real expression: inner stops at the terminator
    expect(inners("find . -exec grep x {} ; -print")).toEqual(["grep x {}"]);
  });

  it("keeps predicate values (a value that looks like a verb) as inner args, not exec", () => {
    // -name's value is skipped; only the real -exec yields an inner command
    expect(inners("find . -name -weird -exec ls {} ;")).toEqual(["ls {}"]);
  });

  it("does not mistake quoted printf values for find verbs", () => {
    expect(
      inners(
        `find input.txt -printf '-exec echo' -exec sh -c 'touch /tmp/pg-find-sh-pwned' {} +`,
      ),
    ).toEqual(["sh -c touch /tmp/pg-find-sh-pwned {}"]);
    expect(inners("find input.txt -printf '-exec echo'")).toEqual([]);
    expect(inners("find . -name '-exec' -printf '-delete'")).toEqual([]);
    expect(
      analyzeFindSegment("find . -name '-exec' -printf '-delete'").destructive,
    ).toEqual([]);
  });

  it("retains newlines and original token objects for nested commands", () => {
    const command = `find input.txt -exec awk 'BEGIN{#comment\n system("id")}' {} +`;
    const analysis = analyzeFindSegment(command);
    expect(analysis.execs[0].inner).toContain("#comment\n system");

    const words = [
      { text: "find" },
      { text: "input.txt" },
      { text: "-exec" },
      { text: "awk" },
      { text: 'BEGIN{#comment\n system("id")}' },
      { text: "{}" },
      { text: "+" },
    ];
    const expanded = analyzeFindSegment(
      words.map((word) => word.text).join(" "),
      words,
    );
    expect(expanded.execs[0].inner).toContain("#comment\n system");
    expect(expanded.execs[0].innerWords?.[1]).toBe(words[4]);
  });
});
