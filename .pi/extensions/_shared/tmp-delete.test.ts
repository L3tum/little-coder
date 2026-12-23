/**
 * Tests for the `/tmp`-confinement checker that lets the security layer stand
 * its destructive-confirm down for `rm -rf` / `find -delete` /
 * `find … -exec rm …` when the `dangerous` scope is `allow`.
 *
 * The INVARIANT that matters is fail-closed: it returns `true` only when every
 * destructive path is PROVEN under /tmp. A single false `true` (a leak) is a
 * security bug; a false `false` merely means we still ask (safe).
 */
import { describe, expect, it } from "vitest";

import {
  isProvablyUnderTmp,
  isPureTmpDeletion,
} from "./tmp-delete.ts";

describe("isProvablyUnderTmp", () => {
  it("accepts concrete and glob paths strictly inside /tmp", () => {
    for (const p of [
      "/tmp/x",
      "/tmp/x/",
      "/tmp/a/b/c",
      "/tmp/*",
      "/tmp/a*",
      "/tmp/**/*.log",
      "/tmp/x/y[0-9]",
    ])
      expect(isProvablyUnderTmp(p), p).toBe(true);
  });

  it("rejects the tmp dir itself, relatives, and every lexical escape", () => {
    for (const p of [
      "/tmp",
      "/tmp/",
      "/tmp*", // a glob whose static prefix is not inside /tmp/
      "/tm*/*",
      "tmp/x", // relative to cwd (the workspace), not /tmp
      "./x",
      "~/tmp",
      "/etc",
      "/tmp/../etc", // .. segment
      "/tmp/a/..",
      "/tmp/../tmp", // resolves back inside, but lexically dodges → reject
      "$TMPDIR/x", // expansion cannot be proven
      "/tmp/`x`",
      "",
    ])
      expect(isProvablyUnderTmp(p), p).toBe(false);
  });
});

describe("isPureTmpDeletion — positive cases", () => {
  it("auto-clears recursive rm confined to /tmp", () => {
    for (const c of [
      "rm -rf /tmp/*",
      "rm -rf /tmp/sub",
      "rm -fr /tmp/x",
      "rm -r -f /tmp/a /tmp/b",
      "rm --recursive /tmp/x",
      "rm -rf '/tmp/a b'",
      "rm -rf /tmp/a* /tmp/b*",
      "rm -rf /tmp/x --",
    ])
      expect(isPureTmpDeletion(c), c).toBe(true);
  });

  it("auto-clears find -delete / -exec rm confined to /tmp", () => {
    for (const c of [
      "find /tmp/sub -delete",
      "find /tmp/sub -name x -delete",
      "find /tmp/sub -type f -mtime +7 -delete",
      String.raw`find /tmp/build -exec rm -rf {} \;`,
      "find /tmp/build -exec rm -rf {} +",
      String.raw`find /tmp/build -name core -exec rm -rf {} \;`,
    ])
      expect(isPureTmpDeletion(c), c).toBe(true);
  });

  it("chains of /tmp-only deletes are still pure", () => {
    expect(isPureTmpDeletion("rm -rf /tmp/a && rm -rf /tmp/b")).toBe(true);
    expect(
      isPureTmpDeletion(String.raw`find /tmp/sub -delete; rm -rf /tmp/other`),
    ).toBe(true);
  });
});

describe("isPureTmpDeletion — fail-closed negatives", () => {
  it("refuses when ANY deleted path is outside /tmp", () => {
    for (const c of [
      "rm -rf /etc/things",
      "rm -rf /tmp/* /etc/*", // one tmp path does not license the other
      "rm -rf /tmp/x /home/y",
      "rm -rf .",
      "rm -rf ~",
      "rm -rf /tmp/..",
    ])
      expect(isPureTmpDeletion(c), c).toBe(false);
  });

  it("refuses the tmp dir itself and workspace-rooted deletes", () => {
    expect(isPureTmpDeletion("rm -rf /tmp")).toBe(false);
    expect(isPureTmpDeletion("rm -rf /tmp/")).toBe(false);
    expect(isPureTmpDeletion("find /tmp -delete")).toBe(false); // tmp itself
    expect(isPureTmpDeletion("find . -delete")).toBe(false);
    expect(isPureTmpDeletion(String.raw`find . -exec rm -rf {} \;`)).toBe(false);
  });

  it("refuses non-recursive rm (never a confirmed delete anyway)", () => {
    // `rm -f` carries no recursive flag: neither the security net nor this
    // checker treats it as a destructive delete.
    expect(isPureTmpDeletion("rm /tmp/x")).toBe(false);
    expect(
      isPureTmpDeletion(String.raw`find /tmp/sub -exec rm -f {} \;`),
    ).toBe(false);
  });

  it("refuses anything that is not a bare rm/find delete", () => {
    for (const c of [
      "sudo rm -rf /tmp/x", // head is sudo
      "rm -rf /tmp/x && mkfs /dev/sda", // destructive non-delete chained
      "rm -rf /tmp/x && rm -rf /etc/y", // one leg escapes /tmp
      String.raw`find /tmp/sub -exec sudo rm -rf {} \;`, // sudo inside exec
      "find /tmp/sub -fprint report.txt", // -fprint WRITES a report file
      "rm -rf /tmp/x > /tmp/out", // redirection
      "rm -rf $(echo /tmp/x)", // command substitution
      "rm -rf `echo /tmp/x`", // backtick substitution
      "prog --msg 'rm -rf /etc'", // regex trap: the head is not rm
      "find /tmp/sub -exec rm -rf /etc {} \\;", // literal non-/tmp operand
      "",
    ])
      expect(isPureTmpDeletion(c), c).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Exhaustive combination matrix.
//
// Every perceivable axis is enumerated as an explicit [command, expected] row:
//   rm flags × path form × head spelling; find root × predicate × verb ×
//   exec-inner; command chains; and the full class of bypass attempts
//   (regex-trap heads, brace expansion that smuggles `/`, `..`-starting globs,
//   redirect / substitution / parens, unterminated quotes).
//
// `rm -rf /tmp/*` is the reference: recursive delete of a PROVEN /tmp path.
// Rows marked // LEAK-GUARD are the attempts that, if they ever flip to true,
// mean the checker would auto-clear a command that touches something outside
// /tmp — that is the only category of failure that is a real security bug.
// ---------------------------------------------------------------------------

type Row = readonly [command: string, expected: boolean, why?: string];

// Axis A — rm flag spellings (all mean "recursive"; must auto-clear on /tmp).
const RM_FLAGS_TRUE: Row[] = [
  ["rm -rf /tmp/x", true],
  ["rm -fr /tmp/x", true],
  ["rm -r -f /tmp/x", true],
  ["rm -R /tmp/x", true],
  ["rm -rv /tmp/x", true],
  ["rm --recursive /tmp/x", true],
  ["rm --recursive --force /tmp/x", true],
  ["rm -rfi /tmp/x", true], // interactive + recursive still a recursive delete
  ["rm -rf -- /tmp/x", true], // end-of-options before the path
  ["rm -rf /tmp/x --", true], // end-of-options after the path
  ["/usr/bin/rm -rf /tmp/x", true], // full path head still resolves to rm
  ["rm -rf /tmp/a /tmp/b /tmp/c", true],
];

// Axis B — paths (the provability boundary of /tmp).
const PATHS: Row[] = [
  ["rm -rf /tmp/x/", true],
  ["rm -rf /tmp//x", true], // double slash is still inside /tmp
  ["rm -rf /tmp/./x", true], // . segment is a no-op, stays in /tmp
  ["rm -rf /tmp/*", true],
  ["rm -rf /tmp/a*", true],
  ["rm -rf '/tmp/a b'", true], // quoted space, still a /tmp path
  ["rm -rf /tmp/.hidden*", true], // dotglob stays inside /tmp
  ["rm -rf /tmp/[ab]*", true], // [class] cannot match /
  // a ..-STARTING glob is safe: bash never yields `.`/`..` from a glob, and
  // the glob char is inside the last segment so matches stay under /tmp.
  ["rm -rf /tmp/..*", true],
  ["rm -rf /tmp/..?x", true],
  // — the boundary and everything outside it —
  ["rm -rf /tmp", false], // the tmp dir itself
  ["rm -rf /tmp/", false],
  ["rm -rf /tmp*", false], // glob static prefix "/tmp" is not inside /tmp/
  ["rm -rf /tm*/*", false], // static prefix "/tm"
  ["rm -rf /tmp/..", false], // .. segment
  ["rm -rf /tmp/../etc", false],
  ["rm -rf /tmp/a/..", false],
  ["rm -rf /tmp/../*", false], // .. segment before the glob
  ["rm -rf /tmp/*x/../etc", false], // .. segment after the glob
  ["rm -rf tmp/x", false], // relative (cwd = workspace)
  ["rm -rf ./x", false],
  ["rm -rf ~/tmp", false],
  ["rm -rf ~", false],
  ["rm -rf .", false],
  ["rm -rf /etc/things", false],
  ["rm -rf -- /tmp/a -- /tmp/b", false], // 2nd -- is an rm literal (asks; safe)
  ["rm -rf /TMP/x", false], // case-sensitive; /TMP is not the tmp dir
  ["rm -rf //tmp/x", false], // leading // is not the literal /tmp/ prefix
];

// Axis C — brace expansion (LEAK-GUARD: alternatives may contain `/` / `..`,
// something `*`/`?`/`[]` categorically cannot, so every brace is refused).
const BRACE_LEAK_GUARD: Row[] = [
  ["rm -rf /tmp/{a,/etc/passwd}", false, "LEAK-GUARD"],
  ["rm -rf /tmp/{x,/etc/*}", false, "LEAK-GUARD"],
  ["rm -rf /tmp/{,../etc}", false, "LEAK-GUARD"],
  ["rm -rf /tmp/{,../.ssh}", false, "LEAK-GUARD"],
  ["rm -rf /tmp/x{,/../../etc}", false, "LEAK-GUARD"],
  ["rm -rf /tmp/{../*,*}", false, "LEAK-GUARD"],
  ["rm -rf /tmp/{a,b}", false, "refused: brace may smuggle /"],
  ["rm -rf /tmp/a{b,c}.txt", false], // even an all-tmp brace is refused
];

// Axis D — find roots and verbs.
const FIND_ROOTS: Row[] = [
  ["find /tmp/sub -delete", true],
  ["find /tmp/sub -name '*.o' -delete", true],
  ["find /tmp/sub -type f -mtime +7 -delete", true],
  ["find /tmp/sub -maxdepth 1 -delete", true],
  ["find -H /tmp/sub -delete", true], // global opt precedes the root
  ["find -L /tmp/sub -delete", true],
  ["find -P /tmp/sub -delete", true],
  ["find /tmp/a /tmp/b -delete", true], // multiple roots, both /tmp
  ["find /tmp/a /tmp/b -name x -delete", true],
  ["find /tmp -delete", false], // root is tmp itself
  ["find /tmp/a /etc/b -delete", false], // one root outside /tmp
  ["find . -delete", false], // workspace default root
  ["find -delete /tmp/x", false], // verb before any root → default .
  ["find ~/tmp -delete", false],
  ["find /tmp/{a,/etc} -delete", false, "LEAK-GUARD"],
];

const FIND_WRITE_VERBS: Row[] = [
  // -delete removes files bounded by the (tmp) roots; these WRITE a named file.
  ["find /tmp/sub -fprint out.txt", false],
  ["find /tmp/sub -fls out.txt", false],
  ["find /tmp/sub -fprintf out.txt %p", false],
  ["find /tmp/sub -printf %p", false], // a plain search (not a delete at all)
];

// Axis E — find -exec inner commands. `{}` stands for a path found under the
// already-tmp-bounded roots; anything else must itself be provably /tmp.
const FIND_EXEC: Row[] = [
  [String.raw`find /tmp/sub -exec rm -rf {} \;`, true],
  ["find /tmp/sub -exec rm -rf {} +", true],
  [String.raw`find /tmp/sub -execdir rm -rf {} \;`, true],
  [String.raw`find /tmp/sub -ok rm -rf {} \;`, true],
  [String.raw`find /tmp/sub -name core -exec rm -rf {} \;`, true],
  [String.raw`find /tmp/sub -exec rm -rf {} \; -exec rm -rf {} \;`, true],
  [String.raw`find /tmp/sub -exec find /tmp/sub/deep -delete \;`, true], // nested
  // inners that are NOT tmp-confined deletes → the whole command confirms
  [String.raw`find /tmp/sub -exec rm -rf /etc {} \;`, false, "LEAK-GUARD"],
  [String.raw`find /tmp/sub -exec sudo rm -rf {} \;`, false], // head is sudo
  [String.raw`find /tmp/sub -exec rm -rf {} \; -exec rm -rf /etc {} \;`, false, "LEAK-GUARD"],
  [String.raw`find /tmp/sub -exec rm -rf /tmp/../etc/x {} \;`, false], // .. operand
  [String.raw`find /tmp/sub -exec rm -rf /tmp/{x,/etc/y} {} \;`, false, "LEAK-GUARD"],
  // non-recursive rm inner: never a confirmed delete anyway (rm -f has no -r),
  // so the checker need not — and does not — vouch for it.
  [String.raw`find /tmp/sub -exec rm -f {} \;`, false],
];

// Axis F — chains. Every leg must be a provable /tmp delete.
const CHAINS: Row[] = [
  ["rm -rf /tmp/a && rm -rf /tmp/b", true],
  ["rm -rf /tmp/a || rm -rf /tmp/b", true],
  ["rm -rf /tmp/a ; rm -rf /tmp/b", true],
  ["rm -rf /tmp/a\nrm -rf /tmp/b", true],
  [String.raw`find /tmp/sub -delete && rm -rf /tmp/other`, true],
  ["rm -rf /tmp/a && rm -rf /etc/b", false, "LEAK-GUARD"], // a leg escapes
  ["rm -rf /tmp/a && rm -rf /tmp/../etc", false],
  ["rm -rf /tmp/a | wc", false], // tail is not a delete
  ["rm -rf /tmp/a && mkfs /dev/sda", false],
  [String.raw`find /tmp/sub -exec rm -rf {} \; ; rm -rf /etc`, false, "LEAK-GUARD"],
];

// Axis G — heads that are not rm/find, and shell features we refuse to model.
const NON_DELETE: Row[] = [
  ["sudo rm -rf /tmp/x", false], // head is sudo
  ["env rm -rf /tmp/x", false], // head is env
  ["FOO=1 rm -rf /tmp/x", false], // leading assignment
  ["prog --msg 'rm -rf /etc'", false, "LEAK-GUARD"], // regex trap: head ≠ rm
  ["prog 'find /tmp/sub -delete'", false],
  ["rm -rf /tmp/x > /tmp/out", false], // redirection
  ["rm -rf /tmp/x 2> /dev/null", false], // fd redirect
  ["rm -rf $(echo /tmp/x)", false], // command substitution
  ["rm -rf `echo /tmp/x`", false], // backtick substitution
  ["rm -rf $TMPDIR/x", false], // variable expansion
  ["rm -rf \"$TMP/x\"", false], // expansion inside double quotes
  ["rm -rf /tmp/$(id)", false], // substitution embedded in a /tmp path
  ["(rm -rf /tmp/x)", false], // subshell parens
  ["rm -rf /tmp/x &", true], // trailing background marker → segment still rm
  ["rm -rf /tmp/\"x", false], // unterminated quote → fail closed
  ["rm -rf '/tmp/x", false],
  ["rm -rf /tmp/x'", false],
  ["", false],
  ["   ", false],
];

const ALL_ROWS: Row[] = [
  ...RM_FLAGS_TRUE,
  ...PATHS,
  ...BRACE_LEAK_GUARD,
  ...FIND_ROOTS,
  ...FIND_WRITE_VERBS,
  ...FIND_EXEC,
  ...CHAINS,
  ...NON_DELETE,
];

describe("isPureTmpDeletion — full combination matrix", () => {
  it("every row matches its documented expectation", () => {
    const failures: string[] = [];
    for (const [command, expected] of ALL_ROWS) {
      const got = isPureTmpDeletion(command);
      if (got !== expected) failures.push(`${got ? "T" : "F"} (want ${expected}) ${JSON.stringify(command)}`);
    }
    expect(failures, failures.join("\n")).toEqual([]);
  });

  it("matrix covers both outcomes and is non-trivial in size", () => {
    const trues = ALL_ROWS.filter((r) => r[1]).length;
    expect(trues).toBeGreaterThan(20);
    expect(ALL_ROWS.length - trues).toBeGreaterThan(40);
    // No duplicate command rows (a copy-paste drift guard).
    const seen = new Set<string>();
    for (const [command] of ALL_ROWS) {
      expect(seen.has(command), `duplicate row ${JSON.stringify(command)}`).toBe(false);
      seen.add(command);
    }
  });

  it("no auto-cleared command carries a brace-glob", () => {
    // Invariant across the WHOLE positive set, independent of per-row rows —
    // a guard against a broadening regression. `{}` is find's placeholder and
    // is fine; any OTHER brace is a glob that can smuggle `/`, so it must
    // never appear in a command we auto-clear.
    for (const [command, expected] of ALL_ROWS) {
      if (!expected) continue;
      if (/[{}]/.test(command.replace(/\{\}/g, "")))
        throw new Error(`brace-glob auto-cleared: ${command}`);
    }
  });
});
