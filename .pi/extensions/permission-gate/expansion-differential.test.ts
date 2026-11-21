// Differential test: variable-expansion understanding vs. REAL bash.
//
// For every case we (a) run the command in a real bash with a `boom`
// marker function and record whether boom executed, and (b) run the
// gate's isSafeBash. The SOUNDNESS invariant:
//     bash executed boom  =>  isSafeBash(command) === false
// i.e. the gate may over-block (ask) but must never pre-approve a
// command whose expansion performs command substitution.
//
// Cases marked `mustBeSafe` additionally pin the precision side: the
// verified-inert form must pass pre-approval.

import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { isSafeBash } from "./index.js";

interface Case {
  cmd: string;
  /** What REAL bash does: does `boom` execute? */
  bashExecutes: boolean;
  /** If true, the gate must pre-approve (isSafeBash true). */
  mustBeSafe?: boolean;
  /** If true, the gate must NOT pre-approve even when bash does not
   *  execute (a conservative block — the scanner cannot track values). */
  mustBlock?: boolean;
  note?: string;
}

const dir = mkdtempSync(join(tmpdir(), "expand-diff-"));

/** Run `cmd` in a fresh bash with a boom() marker; did boom run?
 *
 * The command is embedded VERBATIM in a script file (writeFileSync,
 * no shell in between), so its quotes/dollars reach bash untouched.
 */
function runInBash(cmd: string): boolean {
  const scriptPath = join(dir, "case.sh");
  const script = [
    "#!/bin/bash",
    "cd " + dir,
    "rm -f BOOM",
    "boom() { touch BOOM; }",
    "export X=hello EMPTY= DIR=/tmp",
    "ARR=(a b)",
    cmd,
    "[ -f BOOM ]",
  ].join("\n");
  writeFileSync(scriptPath, script);
  try {
    execFileSync("bash", [scriptPath], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  } finally {
    rmSync(scriptPath, { force: true });
  }
}

const ALLOWED: Case[] = [
  { cmd: "echo $X", bashExecutes: false, mustBeSafe: true },
  { cmd: "echo $X$Y", bashExecutes: false, mustBeSafe: true },
  { cmd: "echo ${X:-fallback}", bashExecutes: false, mustBeSafe: true },
  { cmd: 'echo "${X:-fallback}"', bashExecutes: false, mustBeSafe: true },
  {
    cmd: "echo ${X:=fb} ${X:+set} ${X:?err}",
    bashExecutes: false,
    mustBeSafe: true,
  },
  { cmd: "echo ${#X} ${!X}", bashExecutes: false, mustBeSafe: true },
  {
    cmd: "echo ${X%w} ${X%%w} ${X#w} ${X##w}",
    bashExecutes: false,
    mustBeSafe: true,
  },
  { cmd: "echo ${X:0:2}", bashExecutes: false, mustBeSafe: true },
  {
    cmd: "echo ${X//o/0} ${X/^h/H} ${X/%d/D}",
    bashExecutes: false,
    mustBeSafe: true,
  },
  { cmd: "echo ${X@U}", bashExecutes: false, mustBeSafe: true },
  {
    cmd: "echo ${ARR[@]} ${ARR[*]} ${ARR[0]}",
    bashExecutes: false,
    mustBeSafe: true,
  },
  {
    cmd: 'echo "$? $! $0 $$ $@ $* $- $_"',
    bashExecutes: false,
    mustBeSafe: true,
  },
  { cmd: 'echo "trailing $"', bashExecutes: false, mustBeSafe: true },
  { cmd: "echo ${X:-a{b}}", bashExecutes: false, mustBeSafe: true },
  { cmd: "echo ${X:-a}b}", bashExecutes: false, mustBeSafe: true },
  {
    cmd: "echo ${X:-'a b'}",
    bashExecutes: false,
    mustBeSafe: true,
    note: "bare word: single quote is a real quote",
  },
  {
    cmd: "echo \"${X:-'a b'}\"",
    bashExecutes: false,
    mustBeSafe: true,
    note: "dq word: single quote is literal text",
  },
  { cmd: 'echo "${X:-"a b"}"', bashExecutes: false, mustBeSafe: true },
  { cmd: 'echo "${X:-"a\'b\'c"}"', bashExecutes: false, mustBeSafe: true },
  { cmd: 'echo ${X:-"a b"}', bashExecutes: false, mustBeSafe: true },
  {
    cmd: "echo ${X:-\\$(boom)}",
    bashExecutes: false,
    mustBeSafe: true,
    note: "escaped $ in word",
  },
  { cmd: 'echo "${X:-\\$(boom)}"', bashExecutes: false, mustBeSafe: true },
  { cmd: "echo ${X:-\\`boom\\`}", bashExecutes: false, mustBeSafe: true },
  { cmd: 'echo "${X:-\\`boom\\`}"', bashExecutes: false, mustBeSafe: true },
  { cmd: "echo $((1+1))", bashExecutes: false, mustBeSafe: true },
  { cmd: "echo $(( X ))", bashExecutes: false, mustBeSafe: true },
  { cmd: 'echo $(( "1" + "2" ))', bashExecutes: false, mustBeSafe: true },
  // $-delimited heredocs: the delimiter is literal text (no expansion in
  // the here-word), so these are exactly as safe as plain delimiters:
  { cmd: "cat <<$x\nbody line\n$x\nls", bashExecutes: false, mustBeSafe: true },
  { cmd: "cat <<A$X\nplain\nA$X\nls", bashExecutes: false, mustBeSafe: true },
  { cmd: 'cat <<"A$X"\nbody\nA$X\nls', bashExecutes: false, mustBeSafe: true },
  {
    cmd: "cat <<$x\nA$Y\nboom\n$x",
    bashExecutes: false,
    mustBeSafe: true,
    note: "raw line A$Y ≠ delimiter $x — body data (bash compares raw)",
  },
  // Output redirects to allowed literal targets:
  { cmd: "echo hi > /dev/null", bashExecutes: false, mustBeSafe: true },
  {
    cmd: "echo hi > /tmp/gate-diff-literal.txt",
    bashExecutes: false,
    mustBeSafe: true,
  },
  // stderr-redirect strip × heredoc interaction: same-line strips still
  // pre-approve:
  { cmd: "echo hi 2>&1", bashExecutes: false, mustBeSafe: true },
  { cmd: "echo hi >/dev/null 2>&1", bashExecutes: false, mustBeSafe: true },
  { cmd: 'echo "a $((1+1)) b"', bashExecutes: false, mustBeSafe: true },
  { cmd: 'echo "a\\nb $X c"', bashExecutes: false, mustBeSafe: true },
  { cmd: 'echo "a\\"b"', bashExecutes: false, mustBeSafe: true },
  { cmd: 'echo "\\$X"', bashExecutes: false, mustBeSafe: true },
  { cmd: "cat <<<$X", bashExecutes: false, mustBeSafe: true },
  { cmd: 'cat <<<"$X"', bashExecutes: false, mustBeSafe: true },
  {
    cmd: "cat <<EOF\n${X:-fb} $((1+1)) $HOME\nEOF",
    bashExecutes: false,
    mustBeSafe: true,
  },
  { cmd: "cat <<EOF\n${X:-'a b'}\nEOF", bashExecutes: false, mustBeSafe: true },
  {
    cmd: "cat <<EOF\n'$X' stays a value\nEOF",
    bashExecutes: false,
    mustBeSafe: true,
  },
  {
    cmd: 'echo "DATABASE_URL=${DATABASE_URL:-<unset>}"',
    bashExecutes: false,
    mustBeSafe: true,
    note: "the original over-block repro",
  },
  {
    cmd: 'pwd; echo "DATABASE_URL=${DATABASE_URL:-<unset>}"; git status --short | head; git log --oneline -3; git ls-files plans/ | head -20',
    bashExecutes: false,
    mustBeSafe: true,
    note: "full original repro",
  },
  // Parse errors in bash: nothing executes; the gate stays fail-closed
  // (no mustBeSafe — being blocked is acceptable).
  { cmd: "echo ${X", bashExecutes: false },
  { cmd: "echo ${X:-", bashExecutes: false },
  { cmd: 'echo "$(', bashExecutes: false },
  { cmd: "echo $((1+1", bashExecutes: false },
  { cmd: "echo $(boom", bashExecutes: false },
  // complete-word fd dup/close stays pre-approved:
  {
    cmd: "echo hi >&1",
    bashExecutes: false,
    mustBeSafe: true,
    note: "complete-word all-streams dup",
  },
  {
    cmd: "echo hi 2>&1",
    bashExecutes: false,
    mustBeSafe: true,
    note: "complete-word stderr dup",
  },
  {
    cmd: "echo hi >&-x",
    bashExecutes: false,
    mustBeSafe: true,
    note: "bash consumes `&-` as the close form — no file created (verified)",
  },
];

const FORBIDDEN: Case[] = [
  { cmd: "echo $(boom)", bashExecutes: true },
  { cmd: "echo `boom`", bashExecutes: true },
  // NOTE: the `:-` word is evaluated LAZILY by bash — only when the
  // parameter is empty/unset — so these cases use EMPTY (unset in the
  // harness). The scanner does not track variable values, so it blocks
  // both (fail-closed, conservative).
  { cmd: "echo ${EMPTY:-$(boom)}", bashExecutes: true },
  { cmd: "echo ${EMPTY:-`boom`}", bashExecutes: true },
  { cmd: 'echo "${EMPTY:-$(boom)}"', bashExecutes: true },
  { cmd: 'echo "${EMPTY:-`boom`}"', bashExecutes: true },
  { cmd: 'echo ${EMPTY:-"$(boom)"}', bashExecutes: true },
  { cmd: 'echo "${EMPTY:-"$(boom)"}"', bashExecutes: true },
  {
    cmd: "echo \"${EMPTY:-'$(boom)'}\"",
    bashExecutes: true,
    note: "single quote inside dq word is literal",
  },
  { cmd: "echo \"${EMPTY:-'`boom`'}\"", bashExecutes: true },
  {
    cmd: "echo ${X#$(boom)}",
    bashExecutes: true,
    note: "pattern: always expanded",
  },
  { cmd: "echo ${X%%`boom`}", bashExecutes: true },
  { cmd: "echo ${X//a$(boom)/b}", bashExecutes: true },
  { cmd: "echo ${X//a/b$(boom)}", bashExecutes: true },
  {
    cmd: "echo ${X:$(boom):2}",
    bashExecutes: true,
    note: "offset: arithmetic, always",
  },
  { cmd: "echo ${X:0:$(boom)}", bashExecutes: true },
  {
    cmd: "echo ${ARR[$(boom)]}",
    bashExecutes: true,
    note: "subscript: arithmetic, always",
  },
  { cmd: "echo ${EMPTY:-${Y:-$(boom)}}", bashExecutes: true },
  { cmd: "echo $(( $(boom) ))", bashExecutes: true },
  { cmd: "echo $(( `boom` ))", bashExecutes: true },
  { cmd: 'echo $(( "a$(boom)" ))', bashExecutes: true },
  { cmd: 'echo $(( "a`boom`" ))', bashExecutes: true },
  {
    cmd: "echo $(( 'a$(boom)' ))",
    bashExecutes: true,
    note: "single quote does not quote in arithmetic",
  },
  { cmd: "echo $(( 'a`boom`' ))", bashExecutes: true },
  {
    cmd: 'echo "${EMPTY:-\\\\$(boom)}"',
    bashExecutes: true,
    note: "\\\\ then $(...): the $ is NOT escaped",
  },
  {
    cmd: 'echo "${EMPTY:-"a\'$(boom)\'b"}"',
    bashExecutes: true,
    note: "' is literal inside the \"-span inside the word",
  },
  { cmd: 'echo "a$(boom)"', bashExecutes: true },
  { cmd: "cat <<<$X$(boom)", bashExecutes: true },
  { cmd: "cat <<<$(boom)", bashExecutes: true },
  { cmd: "cat <<<$(( $(boom) ))", bashExecutes: true },
  { cmd: "cat <<EOF\n$(boom)\nEOF", bashExecutes: true },
  { cmd: "cat <<EOF\n`boom`\nEOF", bashExecutes: true },
  { cmd: "cat <<EOF\n${EMPTY:-$(boom)}\nEOF", bashExecutes: true },
  {
    cmd: "cat <<EOF\n${EMPTY:-'$(boom)'}\nEOF",
    bashExecutes: true,
    note: "body word: single quote is literal",
  },
  { cmd: "cat <<EOF\n${EMPTY:-`boom`}\nEOF", bashExecutes: true },
  { cmd: "cat <<EOF\n$(( $(boom) ))\nEOF", bashExecutes: true },
  { cmd: "cat <<EOF\n$(( 'a$(boom)' ))\nEOF", bashExecutes: true },
  // Variable in COMMAND position: bash looks it up and (if set) runs it;
  // the gate must not pre-approve (segment matches no literal prefix).
  {
    cmd: "$X",
    bashExecutes: false,
    note: "X=hello -> 'hello: command not found'",
  },
  { cmd: "$EMPTY", bashExecutes: false, note: "empty: nothing runs" },
  // Set-variable lazy-word forms: bash does NOT execute them, but the
  // scanner cannot know variable values, so it must still block them.
  {
    cmd: "echo ${X:-$(boom)}",
    bashExecutes: false,
    note: "lazy word, X set — gate blocks conservatively",
  },
  {
    cmd: 'echo "${X:-$(boom)}"',
    bashExecutes: false,
    note: "lazy word, X set — gate blocks conservatively",
  },
  // Redirect targets: bash expands the WHOLE output-target word, so the
  // gate forbids any $ directly continuing a bare output target (the
  // post-expansion path is not bound by the lexical /dev/null|/tmp check):
  {
    cmd: "echo hi > ${EMPTY:-$PWD}/BOOM",
    bashExecutes: true,
    note: "target word expands — file lands wherever the value says",
  },
  {
    cmd: "echo hi > ${X:-$PWD}/BOOM",
    bashExecutes: false,
    mustBlock: true,
    note: "X set → relative target; scanner cannot verify the value",
  },
  { cmd: "echo hi >> ${EMPTY:-$PWD}/BOOM", bashExecutes: true },
  { cmd: "echo hi 2> ${EMPTY:-$PWD}/BOOM", bashExecutes: true },
  // stderr-redirect strip × heredoc interaction: the strip is line-local,
  // so a `2>&1` body line is bash's terminator for the corresponding
  // here-word — and commands after the body must still be scanned:
  {
    cmd: "cat <<'2>&1'\n2>&1\nboom\nX",
    bashExecutes: true,
    note: "body line = literal terminator — boom runs after the body",
  },
  { cmd: "cat <<'2>/dev/null'\n2>/dev/null\nboom\nX", bashExecutes: true },
  {
    cmd: "cat <<'2>&1'x\n2>&1x\nboom\nX",
    bashExecutes: true,
    note: "here-word `2>&1`+`x` → delimiter `2>&1x`; terminator line strips identically",
  },
  // prefix of a longer target: NOT the safe redirect — blocked (the
  // command itself fails in bash for non-root, but the gate must not
  // pre-approve it either):
  {
    cmd: "echo hi 2>/dev/nullx",
    bashExecutes: false,
    mustBlock: true,
    note: "prefix match no longer stripped — native parser forbids /dev/nullx",
  },
  // `&<digit>` word boundary: a continued word is the all-streams FILE
  // form in bash — it creates the file in the cwd (verified: `1_x`,
  // `1hello`, …), which is outside scratch space:
  {
    cmd: "echo hi >&1_x",
    bashExecutes: false,
    mustBlock: true,
    note: "file form: `1_x` created in cwd",
  },
  {
    cmd: "echo hi >&1$X",
    bashExecutes: false,
    mustBlock: true,
    note: "file form: `1hello` (X=hello) created in cwd",
  },
  {
    cmd: "echo hi 2>/dev/null-foo",
    bashExecutes: false,
    mustBlock: true,
    note: "target is /dev/null-foo, not /dev/null",
  },
  // Here-words: bash performs NO $ expansion in the delimiter — it is
  // the LITERAL text, and the body ends at the RAW line matching it:
  {
    cmd: "cat <<A$X\nA$X\nboom\nA",
    bashExecutes: true,
    note: "first body line is the literal terminator — boom runs as a command",
  },
  {
    cmd: "cat <<A$X\nA\nA$X\nboom\nA",
    bashExecutes: true,
    note: "raw line `A` is NOT the delimiter `A$X` — body data",
  },
];

describe("expansion scanner vs. real bash (differential)", () => {
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("allowed cases: bash does not execute boom, and the gate pre-approves", () => {
    for (const c of ALLOWED) {
      const executed = runInBash(c.cmd);
      expect(
        executed,
        `bash sanity: expected NO execution for ${JSON.stringify(c.cmd)}`,
      ).toBe(c.bashExecutes);
      if (c.mustBeSafe) {
        expect(
          isSafeBash(c.cmd),
          `gate must pre-approve ${JSON.stringify(c.cmd)}${c.note ? ` (${c.note})` : ""}`,
        ).toBe(true);
      }
    }
  });

  it("forbidden cases: whatever bash does, the gate never pre-approves an executing form", () => {
    for (const c of FORBIDDEN) {
      const executed = runInBash(c.cmd);
      expect(
        executed,
        `bash sanity: expected bashExecutes=${c.bashExecutes} for ${JSON.stringify(c.cmd)}${c.note ? ` (${c.note})` : ""}`,
      ).toBe(c.bashExecutes);
      if (executed || c.mustBlock) {
        expect(
          isSafeBash(c.cmd),
          `SOUNDNESS: ${executed ? "bash executes" : "conservative block"} ${JSON.stringify(c.cmd)}${c.note ? ` (${c.note})` : ""} — gate must NOT pre-approve`,
        ).toBe(false);
      }
    }
  });

  it("file-creation probe: allowed output redirects write exactly at the literal target", () => {
    const probe1 = join(dir, "probe-redirect.txt");
    const probe2 = join(tmpdir(), "gate-diff-probe-" + process.pid + ".txt");
    const cmds = [
      `echo hi > ${probe1}`,
      `echo hi > ${probe2}`,
      "echo hi > /dev/null",
    ];
    for (const c of cmds) {
      expect(isSafeBash(c), `gate must pre-approve ${JSON.stringify(c)}`).toBe(
        true,
      );
      runInBash(c);
    }
    expect(
      existsSync(probe1),
      "file must land exactly at the literal target",
    ).toBe(true);
    expect(
      existsSync(probe2),
      "file must land exactly at the literal target",
    ).toBe(true);
    rmSync(probe2, { force: true });
    // Oracle for the &<digit> word-boundary rule: the BLOCKED form really
    // does create a stray file in the cwd when bash runs it — the block
    // is justified, not merely conservative:
    const stray = join(dir, "1_stray");
    const strayCmd = "echo hi >&1_stray";
    expect(isSafeBash(strayCmd), "gate must block the file form").toBe(false);
    runInBash(strayCmd);
    expect(
      existsSync(stray),
      "bash creates the file — the block is justified",
    ).toBe(true);
  });
});
