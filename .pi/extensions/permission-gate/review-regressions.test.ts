import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { evaluateBashGated } from "./index.js";
import type { SandboxPolicies } from "./policy.ts";
import { CLASSIC_GATE_POLICIES } from "./policy.ts";
import { normalizeAllowPrefix, splitGlobalFlag } from "./allowlist.ts";

const WS = "/home/testuser/proj";
const deny = {
  python: "deny",
  typescript: "deny",
  dangerous: "deny",
} as const;
const interpretersAllowed = {
  python: "allow",
  typescript: "allow",
  dangerous: "deny",
} as const;
const keys = [
  "HOME",
  "PWD",
  "OLDPWD",
  "PG_TEST_UNSET",
  "PG_TEST_ROOT",
  "OPTS",
  "PRE",
  "EXEC",
] as const;
const saved = new Map<string, string | undefined>();

beforeEach(() => {
  for (const key of keys) {
    saved.set(key, process.env[key]);
    delete process.env[key];
  }
  process.env.HOME = "/home/testuser";
  process.env.PG_TEST_ROOT = WS;
});

afterEach(() => {
  for (const key of keys) {
    const value = saved.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  saved.clear();
});

function decision(command: string, policies: SandboxPolicies = deny) {
  return evaluateBashGated(command, undefined, policies, WS);
}

function expectNotAllowed(command: string, policies: SandboxPolicies = deny) {
  expect(decision(command, policies).kind, command).not.toBe("allow");
}

describe("review report adversarial regressions", () => {
  it("parses expanded find and rg options before applying destructive checks", () => {
    expectNotAllowed("OPTS=-delete; find . $OPTS");
    expectNotAllowed("PRE=--pre=rm; rg $PRE needle .");
    expectNotAllowed("EXEC=-exec; find . $EXEC rm {} +");
    expect(decision("OPT=-type; find . $OPT f").kind).toBe("allow");
    expect(decision("PRE=--hidden; rg $PRE needle .").kind).toBe("allow");
  });

  it("removes empty unquoted words before interpreter path inspection", () => {
    expectNotAllowed("node $PG_TEST_UNSET /etc/passwd", interpretersAllowed);
    expectNotAllowed("python $PG_TEST_UNSET /etc/passwd", interpretersAllowed);
  });

  it("preserves quoted whitespace and escaped dollars in assignments", () => {
    expectNotAllowed('VAR="foo "; cat $VAR/etc/passwd');
    expectNotAllowed("VAR=foo\\ ; cat $VAR/etc/passwd");
    expectNotAllowed('A="\\$PG_TEST_ROOT/../../etc"; cat $A/README.md');
  });

  it("fails closed for quoted, tilde, and backslash parameter defaults", () => {
    expectNotAllowed('cat ${PG_TEST_UNSET:-"/etc/passwd"}');
    expectNotAllowed('cat ${PG_TEST_UNSET:-".env"}');
    expectNotAllowed("cat ${PG_TEST_UNSET:-~/file}");
    expectNotAllowed("cat ${PG_TEST_UNSET:-a\\ b}");
    expectNotAllowed('PG_TEST_ROOT=set; cat ${PG_TEST_ROOT:+"../etc"}');
  });

  it("uses tracked special directory variables and explicit unsets", () => {
    for (const command of [
      "PWD=/etc; cat $PWD/proj/README.md",
      "PWD=.env; cat ${PWD}",
      "HOME=/etc; cat ~/file",
      "PWD=/etc; cat ~+/file",
      "OLDPWD=/etc; cat ~-/file",
      "unset PWD; cat $PWD/passwd",
    ]) {
      expectNotAllowed(command);
    }
  });

  it("does not leak pipeline assignments into sibling or later elements", () => {
    expectNotAllowed("unset FOO; FOO=foo | cat ${FOO}.env");
    expectNotAllowed("PG_DIR=src | cat $PG_DIR/README.md");
  });

  it("does not commit export or unset state after failed redirections", () => {
    expectNotAllowed(
      "PG_DIR=/; export PG_DIR=src < /definitely/not/here; cat $PG_DIR/etc/passwd",
    );
    expectNotAllowed(
      "PG_DIR=/; unset PG_DIR < /definitely/not/here; cat $PG_DIR/etc/passwd",
    );
  });

  it("treats literal empty quoted cd operands as no-ops", () => {
    expect(decision('cd ""; cat README.md').kind).toBe("allow");
    expect(decision("cd ''; cat README.md").kind).toBe("allow");
  });

  it("distinguishes ANSI-C quotes and fully quoted compound words", () => {
    const approved = String.raw`touch $'a\'  b/file' && sleep 0`;
    const other = String.raw`touch $'a\' b/file' && sleep 0`;
    const prefix = normalizeAllowPrefix(approved);
    expect(prefix).not.toBe(normalizeAllowPrefix(other));
    expect(
      evaluateBashGated(other, [prefix], CLASSIC_GATE_POLICIES, WS).kind,
    ).not.toBe("allow");

    const quoted = String.raw`"touch '/etc/pwned  x' && sleep 0"`;
    const quotedPrefix = normalizeAllowPrefix(quoted);
    expect(
      evaluateBashGated(
        "touch '/etc/pwned  x' && sleep 0",
        [quotedPrefix],
        CLASSIC_GATE_POLICIES,
        WS,
      ).kind,
    ).not.toBe("allow");
  });

  it("does not collapse literal CR in compound approvals", () => {
    const approved = "touch /home/testuser/outside/approved && cat README.md";
    const candidate = "touch /home/testuser/outside/approved\r&& cat README.md";
    const prefix = normalizeAllowPrefix(approved);
    expect(normalizeAllowPrefix(candidate)).not.toBe(prefix);
    expect(
      evaluateBashGated(candidate, [prefix], CLASSIC_GATE_POLICIES, WS).kind,
    ).not.toBe("allow");
  });

  it("keeps quoted whitespace distinct in compound permanent approvals", () => {
    const approved = "touch 'a  b' && sleep 0";
    const prefix = normalizeAllowPrefix(approved);
    expect(prefix).toBe("touch 'a  b' && sleep 0 ");
    expect(
      evaluateBashGated(approved, [prefix], CLASSIC_GATE_POLICIES, WS).kind,
    ).toBe("allow");
    expect(
      evaluateBashGated(
        "touch 'a b' && sleep 0",
        [prefix],
        CLASSIC_GATE_POLICIES,
        WS,
      ).kind,
    ).not.toBe("allow");
    expect(splitGlobalFlag("touch 'a  b' && sleep 0 --global")).toEqual({
      command: "touch 'a  b' && sleep 0",
      global: true,
    });
  });
});
