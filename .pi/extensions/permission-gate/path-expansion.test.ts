import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { evaluateBashGated } from "./index.js";
import {
  cloneShellVariables,
  expandPathVariables,
  setShellVariable,
} from "./path-expansion.ts";
import { resolveCdTarget } from "./workspace.ts";

const WS = "/home/testuser/proj";
const KEYS = [
  "HOME",
  "PG_TEST_ROOT",
  "PG_TEST_UNSET",
  "PG_TEST_OTHER",
  "OLDPWD",
  "PWD",
  "IFS",
  "DASH",
  "EMPTY",
  "OPTS",
  "PRE",
  "EXEC",
  "__proto__",
] as const;
const saved = new Map<string, string | undefined>();

beforeEach(() => {
  for (const key of KEYS) {
    saved.set(key, process.env[key]);
    delete process.env[key];
  }
  process.env.HOME = "/home/testuser";
  process.env.PG_TEST_ROOT = WS;
});

afterEach(() => {
  for (const key of KEYS) {
    const value = saved.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  saved.clear();
});

function gated(command: string) {
  return evaluateBashGated(command, undefined, undefined, WS);
}

describe("safe shell path expansion", () => {
  it("dereferences environment variables and PWD/HOME without executing shell code", () => {
    expect(
      expandPathVariables("$PG_TEST_ROOT/src", {
        cwd: WS,
        env: process.env,
      }),
    ).toBe(`${WS}/src`);
    expect(expandPathVariables("$PWD/README.md", { cwd: WS })).toBe(
      `${WS}/README.md`,
    );
    expect(expandPathVariables("$HOME/.pi/skills/x", { cwd: WS })).toBe(
      "/home/testuser/.pi/skills/x",
    );
  });

  it("supports safe default and nested parameter forms", () => {
    expect(
      expandPathVariables("${PG_TEST_UNSET:-README.md}", {
        cwd: WS,
        env: process.env,
      }),
    ).toBe("README.md");
    expect(
      expandPathVariables("${PG_TEST_UNSET:-$PWD}/README.md", {
        cwd: WS,
        env: process.env,
      }),
    ).toBe(`${WS}/README.md`);
    expect(
      expandPathVariables("${PG_TEST_ROOT:+/tmp}", {
        cwd: WS,
        env: process.env,
      }),
    ).toBe("/tmp");
  });

  it("fails closed for ambiguous values and unsupported forms", () => {
    process.env.PG_TEST_OTHER = "two words";
    expect(
      expandPathVariables("$PG_TEST_OTHER/file", {
        cwd: WS,
        env: process.env,
      }),
    ).toBeNull();
    process.env.PG_TEST_OTHER = "*";
    expect(
      expandPathVariables("$PG_TEST_OTHER/file", {
        cwd: WS,
        env: process.env,
      }),
    ).toBeNull();
    expect(
      expandPathVariables("$((1 + 1))", { cwd: WS, env: process.env }),
    ).toBeNull();
    expect(
      expandPathVariables("${PG_TEST_ROOT[0]}", {
        cwd: WS,
        env: process.env,
      }),
    ).toBeNull();
    expect(
      expandPathVariables("${PG_TEST_UNSET:=README.md}", {
        cwd: WS,
        env: process.env,
      }),
    ).toBeNull();
  });
});

describe("permission-gate variable paths", () => {
  it("pre-approves known in-workspace variables and safe defaults", () => {
    for (const command of [
      "cat $PG_TEST_ROOT/README.md",
      "cat ${PG_TEST_ROOT}/README.md",
      "cat ${PG_TEST_UNSET:-README.md}",
      "cat ${PG_TEST_UNSET:-$PWD}/README.md",
      "cat $PG_TEST_UNSET",
    ]) {
      expect(gated(command), command).toMatchObject({ kind: "allow" });
    }
  });

  it("still prompts for outside paths and unresolved path boundaries", () => {
    process.env.PG_TEST_ROOT = "/etc";
    expect(gated("cat $PG_TEST_ROOT/passwd")).toMatchObject({ kind: "ask" });
    expect(gated("cat $PG_TEST_UNSET/file")).toMatchObject({ kind: "ask" });
    expect(gated("cat $PG_TEST_ROOT/../proj/README.md")).toMatchObject({
      kind: "ask",
    });
  });

  it("tracks assignments through pure chains and prompts for conditional flow", () => {
    expect(gated("PG_DIR=src; cat $PG_DIR/README.md")).toMatchObject({
      kind: "allow",
    });
    expect(gated("export PG_DIR=src; cat ${PG_DIR}/README.md")).toMatchObject({
      kind: "allow",
    });
    expect(gated("PG_DIR=/etc; cat $PG_DIR/passwd")).toMatchObject({
      kind: "ask",
    });
    // In a pure && chain the later cat runs only if the assignment ran.
    expect(gated("PG_DIR=src && cat $PG_DIR/README.md")).toMatchObject({
      kind: "allow",
    });
    expect(gated("PG_DIR=/etc && cat $PG_DIR/passwd")).toMatchObject({
      kind: "ask",
    });
    // A mixed/conditional chain cannot prove that the assignment ran.
    expect(gated("false && PG_DIR=src; cat $PG_DIR/README.md")).toMatchObject({
      kind: "ask",
    });
    expect(gated("PG_DIR=src || cat $PG_DIR/README.md")).toMatchObject({
      kind: "ask",
    });
    expect(
      gated("PG_DIR=src; unset PG_DIR; cat ${PG_DIR:-README.md}"),
    ).toMatchObject({ kind: "allow" });
  });

  it("resolves quoted and unquoted cd targets", () => {
    expect(gated("cd $PG_TEST_ROOT && cat README.md")).toMatchObject({
      kind: "allow",
    });
    expect(gated('cd "$PG_TEST_ROOT" && cat README.md')).toMatchObject({
      kind: "allow",
    });
    expect(gated("cd ${PG_TEST_UNSET:-$PWD} && cat README.md")).toMatchObject({
      kind: "allow",
    });
    process.env.PG_TEST_ROOT = "/etc";
    expect(gated("cd $PG_TEST_ROOT && cat passwd")).toMatchObject({
      kind: "ask",
    });
  });

  it("keeps a bare dash as stdin rather than cd OLDPWD", () => {
    process.env.OLDPWD = "/etc";
    expect(gated("cat -")).toMatchObject({ kind: "allow" });
  });

  it("fails closed for variable-formed and quoted tilde prefixes", () => {
    process.env.PG_TEST_ROOT = "root";
    expect(gated("cat ~$PG_TEST_ROOT/file")).toMatchObject({ kind: "ask" });
    expect(gated("cat ~root/file")).toMatchObject({ kind: "ask" });

    // With HOME two directories below the workspace, naïvely expanding a
    // quoted tilde would make ~/../../etc look internal. The quoted tilde is
    // literal in bash and the actual path escapes the workspace.
    process.env.HOME = `${WS}/home/nested`;
    expect(gated('cat "~"/../../etc')).toMatchObject({ kind: "ask" });
  });

  it("distinguishes an empty unquoted cd operand from a quoted empty argument", () => {
    // Unquoted $UNSET disappears: cd becomes bare cd and moves to HOME,
    // which is outside this workspace. The quoted form is cd "" (a no-op).
    expect(gated("cd $PG_TEST_UNSET && cat README.md")).toMatchObject({
      kind: "ask",
    });
    expect(gated('cd "$PG_TEST_UNSET" && cat README.md')).toMatchObject({
      kind: "allow",
    });
  });

  it("does not confuse a single-quoted literal with an expanded path", () => {
    process.env.PG_TEST_ROOT = "src/nested";
    // In single quotes this is a literal $PG_TEST_ROOT component. The
    // literal path escapes the workspace through the two .. components;
    // expanding it as src/nested would incorrectly make it look internal.
    expect(gated("cat '$PG_TEST_ROOT/../../etc'")).toMatchObject({
      kind: "ask",
    });
  });
});

describe("permission-gate expansion/state review regressions", () => {
  const deny = {
    python: "deny",
    typescript: "deny",
    dangerous: "deny",
  } as const;

  function withPolicies(command: string, policies = deny) {
    return evaluateBashGated(command, undefined, policies, WS);
  }

  it("expands variable-formed find and ripgrep options before parsing", () => {
    expect(withPolicies("OPTS=-delete; find . $OPTS").kind).toBe("block");
    expect(withPolicies("PRE=--pre=rm; rg $PRE needle .").kind).toBe("block");
    expect(withPolicies("OPT=-type; find . $OPT f").kind).toBe("allow");
    expect(withPolicies("PRE=--hidden; rg $PRE needle .").kind).toBe("allow");
    expect(withPolicies("EXEC=-exec; find . $EXEC grep x {} +").kind).toBe(
      "allow",
    );
    expect(withPolicies("EXEC=-exec; find . $EXEC rm {} +").kind).toBe("block");
  });

  it("removes empty unquoted words before interpreter and option inspection", () => {
    expect(withPolicies("EMPTY=; node $EMPTY /etc/passwd").kind).toBe("block");
    expect(withPolicies("EMPTY=; python $EMPTY /etc/passwd").kind).toBe(
      "block",
    );
    expect(withPolicies("EMPTY=; cat $EMPTY").kind).toBe("allow");
    expect(gated("grep -f $EMPTY /etc/passwd").kind).toBe("ask");
    expect(gated('grep "" /etc/passwd').kind).toBe("ask");
  });

  it("preserves quoted whitespace and escaped dollars without dual expansion", () => {
    expect(gated('cat "docs/my file.txt"').kind).toBe("allow");
    expect(gated('cat "a  b"').kind).toBe("allow");
    process.env.PG_TEST_ROOT = "../../..";
    expect(gated('cat "\\$PG_TEST_ROOT/../README.md"').kind).toBe("allow");
    expect(gated("cat '$PG_TEST_ROOT/../../etc'").kind).toBe("ask");
    expect(gated("HOME=/etc; ROOT=~/src; cat $ROOT/passwd").kind).toBe("ask");
    expect(gated('HOME=/etc; ROOT="~/src"; cat $ROOT/passwd').kind).toBe(
      "allow",
    );
  });

  it("handles quoted and tilde parameter-default and :+ words", () => {
    expect(gated('X=; cat ${X:-"README.md"}').kind).toBe("allow");
    expect(gated('X=; cat ${X:-"../etc"}').kind).toBe("ask");
    expect(gated("X=; cat ${X:-a\\ b}").kind).toBe("ask");
    expect(gated('X=set; cat ${X:+"../etc"}').kind).toBe("ask");
    expect(gated('X=; cat ${X:+"../etc"}').kind).toBe("allow");
    expect(gated('X=; cat "${X:-a b}"').kind).toBe("allow");
    expect(gated('X=; cat "${X:-../etc file}"').kind).toBe("ask");
  });

  it("uses tracked HOME, PWD, OLDPWD and unsets for tilde/parameter expansion", () => {
    expect(gated("HOME=/etc; cat $HOME/passwd").kind).toBe("ask");
    expect(gated("PWD=/etc; cat $PWD/passwd").kind).toBe("ask");
    expect(gated("HOME=/etc; cat ~/passwd").kind).toBe("ask");
    expect(gated("PWD=/etc; cat ~+/passwd").kind).toBe("ask");
    expect(gated("OLDPWD=/etc; cat ~-/passwd").kind).toBe("ask");
    expect(gated("unset HOME; cat $HOME/passwd").kind).toBe("ask");
    expect(gated("unset PWD; cat ~+/passwd").kind).toBe("ask");
    expect(gated("HOME=$PWD; cat ~/README.md").kind).toBe("allow");

    const variables = cloneShellVariables();
    setShellVariable(variables, "OLDPWD", "/etc");
    expect(resolveCdTarget("cd $OLDPWD", WS, "/old", variables)).toBe("/etc");
    setShellVariable(variables, "OLDPWD", undefined);
    expect(resolveCdTarget('cd "$OLDPWD"', WS, "/old", variables)).toBe(WS);
    expect(resolveCdTarget("cd ~-", WS, "/old", variables)).toBeNull();
  });

  it("treats pipelines as assignment-state barriers", () => {
    expect(gated("PG_DIR=src | cat $PG_DIR/README.md").kind).toBe("ask");
    expect(gated("PG_DIR=src; cat $PG_DIR/README.md | head").kind).toBe(
      "allow",
    );
  });

  it("does not commit state after file/unsupported redirections", () => {
    expect(
      gated("export PG_DIR=src > /tmp/pg-state; cat $PG_DIR/README.md").kind,
    ).toBe("ask");
    expect(
      gated("unset PG_DIR < /dev/null; cat ${PG_DIR:-README.md}").kind,
    ).toBe("ask");
    expect(gated("export PG_DIR=src 2>&1; cat $PG_DIR/README.md").kind).toBe(
      "allow",
    );
  });

  it("makes bare dash literal for cp/mv/touch and stdin for readers", () => {
    expect(gated("cat -").kind).toBe("allow");
    expect(gated("grep x -").kind).toBe("allow");
    expect(gated("cp - a").kind).toBe("allow");
    expect(gated("mv - b").kind).toBe("allow");
    expect(gated("touch -").kind).toBe("allow");
    expect(withPolicies("grep -f - /etc/passwd").kind).toBe("block");
  });

  it("updates cd state only for proven directories", () => {
    const root = mkdtempSync(join(tmpdir(), "pg-cd-state-"));
    try {
      mkdirSync(join(root, "sub"));
      process.env.HOME = root;
      const policies = {
        python: "allow",
        typescript: "allow",
        dangerous: "deny",
      } as const;
      expect(
        evaluateBashGated(
          "cd sub && cat $PWD/README.md",
          undefined,
          policies,
          root,
        ).kind,
      ).toBe("allow");
      expect(
        evaluateBashGated(
          "cat README.md; cd sub && cat $PWD/README.md",
          undefined,
          policies,
          root,
        ).kind,
      ).toBe("allow");
      expect(
        evaluateBashGated(
          "cd sub && cd ~- && cat $PWD/README.md",
          undefined,
          policies,
          root,
        ).kind,
      ).toBe("allow");
      expect(
        evaluateBashGated(
          "cd missing; cd ~- && cat $PWD/README.md",
          undefined,
          policies,
          root,
        ).kind,
      ).not.toBe("allow");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("bounds large expansions instead of throwing RangeError", () => {
    const huge = "a".repeat(1_000_000);
    expect(
      expandPathVariables("$BIG", {
        cwd: WS,
        home: "/home/testuser",
        env: { ...process.env, BIG: huge },
      }),
    ).toBeNull();
    expect(() =>
      expandPathVariables("$BIG", {
        cwd: WS,
        home: "/home/testuser",
        env: { ...process.env, BIG: huge },
      }),
    ).not.toThrow();
  });
});
