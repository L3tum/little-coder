// Shared security policy resolution tests — security-policy.mjs
// (the ONE resolution implementation both gate extensions consume:
// per-path policies + per-prefix policies with the documented first-wins
// scope walk).
//
// Hermeticity: PI_CODING_AGENT_DIR → scratch agent dir (settings.json,
// trust.json, the security-session store), LITTLE_CODER_PKG_ROOT → empty
// scratch dir (no pkg-shipped settings), a scratch projectCwd whose
// .pi/settings.json is the project scope.

import { describe, it, expect } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import {
  allAllowPrefixes,
  effectivePathPolicies,
  effectivePrefixPolicy,
  effectivePrefixPolicyForSources,
  loadSecurityViews,
  matchPolicyPrefix,
  normalizePathPolicyKey,
  parsePrefixDoc,
  parsePrefixScope,
  parseSecurityPolicy,
  parseSessionScope,
  serializePrefixDoc,
} from "./security-policy.mjs";
import { writeSecuritySessionOverrides } from "./security-session.mjs";

function mkTmp(name: any) {
  return mkdtempSync(join(tmpdir(), `sp-${name}-`));
}

/** Hermetic (agentDir, projectCwd) pair with env restored in cleanup. */
function withEnv(agentDir: any, projectCwd: any, fn: any) {
  const prevAgent = process.env.PI_CODING_AGENT_DIR;
  const prevPkg = process.env.LITTLE_CODER_PKG_ROOT;
  const prevAllow = process.env.LITTLE_CODER_BASH_ALLOW;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.LITTLE_CODER_PKG_ROOT = mkTmp("pkg");
  if (prevAllow === undefined) delete process.env.LITTLE_CODER_BASH_ALLOW;
  try {
    fn(agentDir, projectCwd);
  } finally {
    if (prevAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgent;
    if (prevPkg === undefined) delete process.env.LITTLE_CODER_PKG_ROOT;
    else process.env.LITTLE_CODER_PKG_ROOT = prevPkg;
    if (prevAllow === undefined) delete process.env.LITTLE_CODER_BASH_ALLOW;
    else process.env.LITTLE_CODER_BASH_ALLOW = prevAllow;
  }
}

function sandbox() {
  const agentDir = mkTmp("agent");
  const projectCwd = mkTmp("cwd");
  return {
    agentDir,
    projectCwd,
    cleanup: () => {
      rmSync(agentDir, { recursive: true, force: true });
      rmSync(projectCwd, { recursive: true, force: true });
    },
  };
}

const writeGlobal = (agentDir: any, doc: any) =>
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify(doc), "utf-8");
const writeProject = (projectCwd: any, doc: any) => {
  mkdirSync(join(projectCwd, ".pi"), { recursive: true });
  writeFileSync(
    join(projectCwd, ".pi", "settings.json"),
    JSON.stringify(doc),
    "utf-8",
  );
};
// trust.json keys are canonicalized (realpath) cwd paths.
const writeTrust = (agentDir: any, projectCwd: any, decision: any) =>
  writeFileSync(
    join(agentDir, "trust.json"),
    JSON.stringify({ [realpathSync(projectCwd)]: decision }),
  );
const repoKey = (projectCwd: any) => realpathSync(projectCwd);

describe("parseSecurityPolicy", () => {
  it("accepts exactly the three policy words", () => {
    expect(parseSecurityPolicy("allow")).toBe("allow");
    expect(parseSecurityPolicy("deny")).toBe("deny");
    expect(parseSecurityPolicy("ask")).toBe("ask");
  });

  it("rejects wrong case, non-strings, and unknown words", () => {
    expect(parseSecurityPolicy("Allow")).toBeNull();
    expect(parseSecurityPolicy("ALLOW")).toBeNull();
    expect(parseSecurityPolicy(5)).toBeNull();
    expect(parseSecurityPolicy(null)).toBeNull();
    expect(parseSecurityPolicy("nope")).toBeNull();
  });
});

describe("matchPolicyPrefix (word-boundary parity with the gate)", () => {
  it("a trailing-space prefix matches the bare command and prefixed commands, not superstrings", () => {
    expect(matchPolicyPrefix("make", "make ")).toBe(true);
    expect(matchPolicyPrefix("make test", "make ")).toBe(true);
    expect(matchPolicyPrefix("makefoo", "make ")).toBe(false);
  });

  it("a prefix without a trailing space still enforces the word boundary", () => {
    expect(matchPolicyPrefix("make", "make")).toBe(true);
    expect(matchPolicyPrefix("make test", "make")).toBe(true);
    expect(matchPolicyPrefix("makefoo", "make")).toBe(false);
  });

  it("a trailing tab in the SEGMENT is still a word boundary", () => {
    // (The boundary check accepts a tab after the prefix in the command.)
    expect(matchPolicyPrefix("make\ttest", "make")).toBe(true);
  });

  it("empty prefixes and non-strings never match", () => {
    expect(matchPolicyPrefix("make", "")).toBe(false);
    expect(matchPolicyPrefix("make", null as any)).toBe(false);
    expect(matchPolicyPrefix(null as any, "make ")).toBe(false);
    expect(matchPolicyPrefix(5 as any, "make ")).toBe(false);
  });
});

describe("parsePrefixScope", () => {
  it("string[] → every entry 'allow', trimStart-sanitized, empties dropped", () => {
    const scope = parsePrefixScope([
      "  docker compose ps",
      "make ",
      "   ",
      42,
      null,
      undefined,
      true,
    ]);
    expect(scope).toBeInstanceOf(Map);
    expect([...scope!.entries()].sort()).toEqual([
      ["docker compose ps", "allow"],
      ["make ", "allow"],
    ]);
  });

  it("{prefix: policy} → only valid policies, keys trimStart-sanitized", () => {
    const scope = parsePrefixScope({
      "make ": "deny",
      "npm run test": "ask",
      bad: "ALWAYS",
      num: 5,
      "  padded": "allow",
    });
    expect([...scope!.entries()].sort()).toEqual([
      ["make ", "deny"],
      ["npm run test", "ask"],
      ["padded", "allow"],
    ]);
  });

  it("non-array / non-object values → null", () => {
    expect(parsePrefixScope("make ")).toBeNull();
    expect(parsePrefixScope(5)).toBeNull();
    expect(parsePrefixScope(undefined)).toBeNull();
    expect(parsePrefixScope(null)).toBeNull();
  });
});

describe("parsePrefixDoc (the global-file polymorphic shape)", () => {
  it("a plain array is the 'global' scope only", () => {
    const doc = parsePrefixDoc(["make "]);
    expect(doc).not.toBeNull();
    expect([...doc!.global!.entries()]).toEqual([["make ", "allow"]]);
    expect(doc!.repos).toBeNull();
  });

  it("an object splits 'global' from canonical-repo-path scopes", () => {
    const doc = parsePrefixDoc({
      global: ["pip show "],
      "/some/repo": { "make ": "deny" },
      other: "nonsense", // malformed scope → dropped
    });
    expect([...doc!.global!.entries()]).toEqual([["pip show ", "allow"]]);
    expect([...doc!.repos!.get("/some/repo")!.entries()]).toEqual([
      ["make ", "deny"],
    ]);
    expect(doc!.repos!.has("other")).toBe(false);
  });

  it("string / number / undefined → null", () => {
    expect(parsePrefixDoc("make ")).toBeNull();
    expect(parsePrefixDoc(5)).toBeNull();
    expect(parsePrefixDoc(undefined)).toBeNull();
  });
});

describe("serializePrefixDoc", () => {
  const scope = (entries: any) => new Map(entries);

  it("all-allow scopes serialize as plain string[]; no repo scopes → plain array", () => {
    expect(
      serializePrefixDoc({
        global: scope([["make ", "allow"]]),
        repos: null,
      } as any),
    ).toEqual(["make "]);
  });

  it("a scope with any non-allow policy serializes as {prefix: policy}", () => {
    const out = serializePrefixDoc({
      global: scope([
        ["make ", "allow"],
        ["rm ", "deny"],
      ]),
      repos: null,
    } as any);
    expect(out).toEqual({ "make ": "allow", "rm ": "deny" });
  });

  it("repo scopes produce the object form (global key only when non-empty)", () => {
    const out = serializePrefixDoc({
      global: null,
      repos: scope([["/repo/a", scope([["make ", "allow"]])]]),
    } as any);
    expect(out).toEqual({ "/repo/a": ["make "] });
  });

  it("an empty doc collapses to []", () => {
    expect(serializePrefixDoc({ global: null, repos: null })).toEqual([]);
  });

  it("a MIXED-policy repo scope survives serialization (object form has no .length — regression: scope silently dropped)", () => {
    const out = serializePrefixDoc({
      global: null,
      repos: scope([
        [
          "/repo/a",
          scope([
            ["rm ", "deny"],
            ["make ", "allow"],
          ]),
        ],
      ]),
    } as any);
    expect(out).toEqual({ "/repo/a": { "rm ": "deny", "make ": "allow" } });
  });

  it("a MIXED-policy global scope survives when repo scopes are present (regression: the g.length drop)", () => {
    const out = serializePrefixDoc({
      global: scope([["git ", "ask"]]),
      repos: scope([["/repo/a", scope([["make ", "allow"]])]]),
    } as any);
    expect(out).toEqual({ global: { "git ": "ask" }, "/repo/a": ["make "] });
  });

  it("preserves __proto__ as own prefix and repo keys", () => {
    const doc = parsePrefixDoc(
      JSON.parse('{"__proto__":{"__proto__":"deny","safe":"allow"}}'),
    );
    const out = serializePrefixDoc(doc!) as Record<
      string,
      Record<string, string>
    >;
    expect(Object.prototype.hasOwnProperty.call(out, "__proto__")).toBe(true);
    const repo = out.__proto__;
    expect(Object.prototype.hasOwnProperty.call(repo, "__proto__")).toBe(true);
    expect(repo.__proto__).toBe("deny");
    expect(repo.safe).toBe("allow");
  });
});

describe("normalizePathPolicyKey (the single path keying rule)", () => {
  it("expands ~ and ~/ and resolves against cwd", () => {
    const cwd = "/home/u/proj";
    expect(normalizePathPolicyKey(cwd, "~")).toBe(homedir());
    expect(normalizePathPolicyKey(cwd, "~/secrets")).toBe(
      join(homedir(), "secrets"),
    );
    expect(normalizePathPolicyKey(cwd, "a/b")).toBe("/home/u/proj/a/b");
    expect(normalizePathPolicyKey(cwd, "a/../b")).toBe("/home/u/proj/b");
    expect(normalizePathPolicyKey(cwd, "/abs/path/")).toBe("/abs/path");
  });

  it("expands ~+, ~-, and ~username using cwd, OLDPWD, and userInfo", () => {
    const cwd = "/home/u/proj";
    const previousOldPwd = process.env.OLDPWD;
    const info = userInfo();
    const namedHome = (() => {
      try {
        for (const line of readFileSync("/etc/passwd", "utf8").split("\n")) {
          const fields = line.split(":");
          if (fields[0] === info.username && fields[5]) return fields[5];
        }
      } catch {
        // Fall back to the platform home below.
      }
      return homedir();
    })();
    process.env.OLDPWD = "/home/u/old";
    try {
      expect(normalizePathPolicyKey(cwd, "~+")).toBe(cwd);
      expect(normalizePathPolicyKey(cwd, "~+/next")).toBe(join(cwd, "next"));
      expect(normalizePathPolicyKey(cwd, "~-")).toBe("/home/u/old");
      expect(normalizePathPolicyKey(cwd, "~-/next")).toBe(
        join("/home/u/old", "next"),
      );

      const named = `~${info.username}`;
      expect(normalizePathPolicyKey(cwd, named)).toBe(namedHome);
      expect(normalizePathPolicyKey(cwd, `${named}/secrets`)).toBe(
        join(namedHome, "secrets"),
      );
    } finally {
      if (previousOldPwd === undefined) delete process.env.OLDPWD;
      else process.env.OLDPWD = previousOldPwd;
    }
  });

  it("fails closed for an unknown user and missing OLDPWD", () => {
    const previousOldPwd = process.env.OLDPWD;
    delete process.env.OLDPWD;
    try {
      expect(
        normalizePathPolicyKey(
          "/home/u/proj",
          "~little-coder-no-such-user-9f3c/file",
        ),
      ).toBeNull();
      expect(normalizePathPolicyKey("/home/u/proj", "~-/file")).toBeNull();
    } finally {
      if (previousOldPwd === undefined) delete process.env.OLDPWD;
      else process.env.OLDPWD = previousOldPwd;
    }
  });

  it("re-reads cwd and OLDPWD for sequential expansions", () => {
    const previousOldPwd = process.env.OLDPWD;
    try {
      process.env.OLDPWD = "/home/u/old-one";
      expect(normalizePathPolicyKey("/home/u/project-one", "~+/leaf")).toBe(
        "/home/u/project-one/leaf",
      );
      expect(normalizePathPolicyKey("/home/u/project-one", "~-/leaf")).toBe(
        "/home/u/old-one/leaf",
      );

      process.env.OLDPWD = "/home/u/old-two";
      expect(normalizePathPolicyKey("/home/u/project-two", "~+/leaf")).toBe(
        "/home/u/project-two/leaf",
      );
      expect(normalizePathPolicyKey("/home/u/project-two", "~-/leaf")).toBe(
        "/home/u/old-two/leaf",
      );
    } finally {
      if (previousOldPwd === undefined) delete process.env.OLDPWD;
      else process.env.OLDPWD = previousOldPwd;
    }
  });

  it("preserves link/.. ordering after ~+ and ~- expansion", () => {
    const base = realpathSync(mkTmp("tilde-dotdot"));
    const root = join(base, "root");
    const outside = join(base, "outside");
    mkdirSync(root);
    mkdirSync(outside);
    symlinkSync(outside, join(root, "link"));
    const previousOldPwd = process.env.OLDPWD;
    process.env.OLDPWD = root;
    try {
      const suffix = "link/../outside/missing.txt";
      const expected = join(outside, "missing.txt");
      expect(normalizePathPolicyKey(root, `~+/${suffix}`)).toBe(expected);
      expect(normalizePathPolicyKey(root, `~-/${suffix}`)).toBe(expected);
    } finally {
      if (previousOldPwd === undefined) delete process.env.OLDPWD;
      else process.env.OLDPWD = previousOldPwd;
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("non-string / empty input → null", () => {
    expect(normalizePathPolicyKey("/cwd", "")).toBeNull();
    expect(normalizePathPolicyKey("/cwd", null as any)).toBeNull();
    expect(normalizePathPolicyKey("/cwd", 5 as any)).toBeNull();
  });

  it("resolves a symlink before applying a raw .. component", () => {
    const base = mkTmp("dotdot");
    const root = join(base, "root");
    const outside = join(base, "outside");
    mkdirSync(root);
    mkdirSync(outside);
    symlinkSync(outside, join(root, "link"));
    try {
      // path.join would collapse this spelling before the helper sees it;
      // keep the raw string so the regression exercises link/../outside.
      const raw = `${root}/link/../outside/missing.txt`;
      expect(normalizePathPolicyKey(root, raw)).toBe(
        join(outside, "missing.txt"),
      );
      expect(normalizePathPolicyKey(root, "new/leaf.txt")).toBe(
        join(root, "new", "leaf.txt"),
      );
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe("loadSecurityViews + effectivePrefixPolicyForSources", () => {
  it("walks first-wins: session > trusted project > repo-key > global > env", () => {
    const { agentDir, projectCwd, cleanup } = sandbox();
    withEnv(agentDir, projectCwd, () => {
      writeTrust(agentDir, projectCwd, true);
      writeGlobal(agentDir, {
        little_coder: {
          security: {
            prefixes: {
              global: {
                "global-only ": "allow",
                "shared ": "deny",
              },
              [repoKey(projectCwd)]: {
                "repo-only ": "allow",
                "shared ": "ask",
              },
            },
          },
        },
      });
      writeProject(projectCwd, {
        little_coder: {
          security: {
            prefixes: { "proj-only ": "allow", "shared ": "deny" },
          },
        },
      });
      process.env.LITTLE_CODER_BASH_ALLOW = "env-only ,shared ";

      const { prefixSources } = loadSecurityViews(projectCwd, null);
      const walk = (segment: any) =>
        effectivePrefixPolicyForSources(segment, prefixSources);

      // Project scope (trusted) wins over the repo-key scope...
      expect(walk("proj-only x")).toEqual({
        policy: "allow",
        prefix: "proj-only ",
        source: "project",
      });
      // ...which wins over the global 'global' scope...
      expect(walk("global-only x")).toEqual({
        policy: "allow",
        prefix: "global-only ",
        source: "global",
      });
      // ...which wins over the env (allow-only)...
      expect(walk("env-only x")).toEqual({
        policy: "allow",
        prefix: "env-only",
        source: "env",
      });
      // ...and the repo-key scope beats global + env for the same prefix.
      expect(walk("repo-only x")).toEqual({
        policy: "allow",
        prefix: "repo-only ",
        source: "repo",
      });
      expect(walk("shared x")).toEqual({
        policy: "deny",
        prefix: "shared ",
        source: "project",
      });

      // The session blanket beats EVERYTHING.
      const sessionId = "policy-test-session";
      writeSecuritySessionOverrides(sessionId, { prefixes: "deny" });
      const { prefixSources: withSession } = loadSecurityViews(
        projectCwd,
        sessionId,
      );
      expect(
        effectivePrefixPolicyForSources("anything at all", withSession),
      ).toEqual({
        policy: "deny",
        prefix: null,
        source: "session",
      });
    });
    cleanup();
  });

  it("within one scope the LONGEST matching prefix wins", () => {
    const { agentDir, projectCwd, cleanup } = sandbox();
    withEnv(agentDir, projectCwd, () => {
      writeGlobal(agentDir, {
        little_coder: {
          security: {
            prefixes: {
              global: { "npm ": "deny", "npm run test ": "allow" },
            },
          },
        },
      });
      const { prefixSources } = loadSecurityViews(projectCwd, null);
      const walk = (segment: any) =>
        effectivePrefixPolicyForSources(segment, prefixSources);
      expect(walk("npm install x").policy).toBe("deny");
      expect(walk("npm run test").policy).toBe("allow");
    });
    cleanup();
  });

  it("env entries are allow-only and verbatim (no trailing space required)", () => {
    const { agentDir, projectCwd, cleanup } = sandbox();
    withEnv(agentDir, projectCwd, () => {
      process.env.LITTLE_CODER_BASH_ALLOW = "dotnet";
      const { prefixSources } = loadSecurityViews(projectCwd, null);
      expect(
        effectivePrefixPolicyForSources("dotnet build", prefixSources),
      ).toEqual({ policy: "allow", prefix: "dotnet", source: "env" });
      // Word boundary holds for env entries too.
      expect(
        effectivePrefixPolicyForSources("dotnetfoo build", prefixSources)
          .policy,
      ).toBeNull();
    });
    cleanup();
  });
});

describe("trust gating (fail-closed)", () => {
  it("untrusted project (no trust decision) contributes nothing — prefixes and paths", () => {
    const { agentDir, projectCwd, cleanup } = sandbox();
    withEnv(agentDir, projectCwd, () => {
      // No trust.json at all, no defaultProjectTrust → fail closed.
      writeGlobal(agentDir, {
        little_coder: {
          security: {
            prefixes: { global: ["globally "] },
            paths: { "/tmp/g": "deny" },
          },
        },
      });
      writeProject(projectCwd, {
        little_coder: {
          security: {
            prefixes: { "proj-only ": "allow" },
            paths: { ".env": "deny" },
          },
        },
      });
      const { prefixSources, pathView } = loadSecurityViews(projectCwd, null);
      expect(prefixSources.project).toBeNull();
      expect(
        effectivePrefixPolicyForSources("proj-only x", prefixSources).policy,
      ).toBeNull();
      // Global path entries are still visible (the user's own file)…
      expect(
        pathView.entries.has(
          normalizePathPolicyKey(projectCwd, "/tmp/g") as any,
        ),
      ).toBe(true);
      // …but the untrusted project's path entry is not.
      expect(
        pathView.entries.has(normalizePathPolicyKey(projectCwd, ".env") as any),
      ).toBe(false);
    });
    cleanup();
  });

  it("stored trust.json false beats defaultProjectTrust 'always' (fail closed)", () => {
    const { agentDir, projectCwd, cleanup } = sandbox();
    withEnv(agentDir, projectCwd, () => {
      writeTrust(agentDir, projectCwd, false);
      writeGlobal(agentDir, { defaultProjectTrust: "always" });
      writeProject(projectCwd, {
        little_coder: { security: { prefixes: { "proj-only ": "allow" } } },
      });
      const { prefixSources } = loadSecurityViews(projectCwd, null);
      expect(prefixSources.project).toBeNull();
    });
    cleanup();
  });

  it("trusted project is honored: project beats global for the same path key (first wins)", () => {
    const { agentDir, projectCwd, cleanup } = sandbox();
    withEnv(agentDir, projectCwd, () => {
      writeTrust(agentDir, projectCwd, true);
      const envKey = normalizePathPolicyKey(projectCwd, ".env");
      writeGlobal(agentDir, {
        little_coder: { security: { paths: { ".env": "allow" } } },
      });
      writeProject(projectCwd, {
        little_coder: {
          security: {
            prefixes: { "proj-only ": "allow" },
            paths: { ".env": "deny" },
          },
        },
      });
      const { prefixSources, pathView } = loadSecurityViews(projectCwd, null);
      // Trusted project prefix scope is live.
      expect(
        effectivePrefixPolicyForSources("proj-only x", prefixSources).source,
      ).toBe("project");
      // Same normalized path key: the project entry shadows the global one.
      const entry = pathView.entries.get(envKey as any);
      expect(entry).toEqual({ policy: "deny", source: "project" });
    });
    cleanup();
  });

  it("effectivePathPolicies surfaces global entries with their source", () => {
    const { agentDir, projectCwd, cleanup } = sandbox();
    withEnv(agentDir, projectCwd, () => {
      writeGlobal(agentDir, {
        little_coder: {
          security: { paths: { "/tmp/g": "ask" } },
        },
      });
      const view = effectivePathPolicies(projectCwd, null);
      const key = normalizePathPolicyKey(projectCwd, "/tmp/g");
      expect(view.entries.get(key as any)).toEqual({
        policy: "ask",
        source: "global",
      });
      expect(view.session).toBeNull();
    });
    cleanup();
  });
});

describe("malformed settings never throw and contribute nothing", () => {
  it("string / junk security.prefixes → null contributors", () => {
    const { agentDir, projectCwd, cleanup } = sandbox();
    withEnv(agentDir, projectCwd, () => {
      writeGlobal(agentDir, {
        little_coder: {
          security: {
            prefixes: "make ",
            paths: "deny",
          },
        },
      });
      writeProject(projectCwd, {
        little_coder: {
          security: { prefixes: [42, null, { deep: true }] },
        },
      });
      const { prefixSources, pathView } = loadSecurityViews(projectCwd, null);
      // Untrusted here (no trust.json) → the project scope is null outright;
      // even when trusted, [42, null, {…}] parses to an empty scope.
      expect(prefixSources.project).toBeNull();
      expect(prefixSources.global).toBeNull();
      expect(pathView.entries.size).toBe(0);
    });
    cleanup();
  });

  it("effectivePrefixPolicy (the per-call convenience) is fail-safe end-to-end", () => {
    const { agentDir, projectCwd, cleanup } = sandbox();
    withEnv(agentDir, projectCwd, () => {
      writeGlobal(agentDir, {
        little_coder: { security: { prefixes: 42 } },
      });
      const r = effectivePrefixPolicy("make test", projectCwd, null);
      expect(r).toEqual({ policy: null, prefix: null, source: null });
      // A missing settings file altogether is just "no policy".
      rmSync(join(agentDir, "settings.json"));
      expect(existsSync(join(agentDir, "settings.json"))).toBe(false);
      expect(
        effectivePrefixPolicy("make test", projectCwd, null).policy,
      ).toBeNull();
      // allAllowPrefixes on null/empty input.
      expect(allAllowPrefixes(null)).toEqual([]);
    });
    cleanup();
  });
});

describe("session per-entry scopes (paths/prefixes) — /insecure-session store", () => {
  const session = "per-entry-session";
  const emptySources = (sessionValue: any) => ({
    session: sessionValue,
    project: null,
    repo: null,
    global: null,
    env: [],
  });

  it("prefixes: store object form loads as a per-entry set; longest match within the set wins", () => {
    const { agentDir, projectCwd, cleanup } = sandbox();
    withEnv(agentDir, projectCwd, () => {
      writeSecuritySessionOverrides(session, {
        prefixes: { "npm ": "allow", "npm run test ": "deny" },
      });
      const { prefixSources } = loadSecurityViews(projectCwd, session);
      expect(prefixSources.session).toEqual({
        blanket: null,
        entries: new Map([
          ["npm ", "allow"],
          ["npm run test ", "deny"],
        ]),
      });
      const walk = (segment: any) =>
        effectivePrefixPolicyForSources(segment, prefixSources);
      expect(walk("npm install x")).toEqual({
        policy: "allow",
        prefix: "npm ",
        source: "session",
      });
      expect(walk("npm run test")).toEqual({
        policy: "deny",
        prefix: "npm run test ",
        source: "session",
      });
    });
    cleanup();
  });

  it("prefixes: dangerous_tool exact markers do not change user prefix behavior", () => {
    const { agentDir, projectCwd, cleanup } = sandbox();
    withEnv(agentDir, projectCwd, () => {
      const approved = "sleep 0";
      writeSecuritySessionOverrides(session, {
        prefixes: { [approved]: "allow", "mkdir ": "allow" },
        exactPrefixes: { [approved]: true },
      });
      const { prefixSources } = loadSecurityViews(projectCwd, session);
      expect(prefixSources.exactPrefixes).toEqual(new Set([approved]));
      const walk = (segment: any) =>
        effectivePrefixPolicyForSources(segment, prefixSources);
      expect(walk(approved)).toEqual({
        policy: "allow",
        prefix: approved,
        source: "session",
        exact: true,
      });
      expect(walk("sleep 0 1")).toEqual({
        policy: null,
        prefix: null,
        source: null,
      });
      // Ordinary user-configured prefixes still match extra arguments.
      expect(walk("mkdir -p one two")).toEqual({
        policy: "allow",
        prefix: "mkdir ",
        source: "session",
      });

      // Updating the prefix without the dangerous_tool marker removes the
      // exactness, restoring the user's intended prefix behavior.
      writeSecuritySessionOverrides(session, {
        prefixes: { [approved]: "allow" },
      });
      const updated = loadSecurityViews(projectCwd, session).prefixSources;
      expect(updated.exactPrefixes).toBeUndefined();
      expect(effectivePrefixPolicyForSources("sleep 0 1", updated)).toEqual({
        policy: "allow",
        prefix: approved,
        source: "session",
      });
    });
    cleanup();
  });

  it("prefixes: exact approval overlays ask/deny entries and blankets without weakening siblings", () => {
    const approved = "sleep 0";
    for (const policy of ["ask", "deny"]) {
      const sources = {
        ...emptySources({
          blanket: null,
          entries: new Map([[approved, policy]]),
        }),
        exactPrefixes: new Set([approved]),
      };
      expect(effectivePrefixPolicyForSources(approved, sources)).toEqual({
        policy: "allow",
        prefix: approved,
        source: "session",
        exact: true,
      });
      expect(
        effectivePrefixPolicyForSources(`${approved} extra`, sources),
      ).toEqual({ policy, prefix: approved, source: "session" });
    }
    for (const blanket of ["ask", "deny"]) {
      const sources = {
        ...emptySources(blanket),
        exactPrefixes: new Set([approved]),
      };
      expect(effectivePrefixPolicyForSources(approved, sources)).toEqual({
        policy: "allow",
        prefix: approved,
        source: "session",
        exact: true,
      });
      expect(effectivePrefixPolicyForSources("sleep 0 extra", sources)).toEqual(
        {
          policy: blanket,
          prefix: null,
          source: "session",
        },
      );
    }
  });

  it("prefixes: exact-only allow entries leave strict sibling prefixes intact", () => {
    const approved = "sleep 0";
    const sources = {
      ...emptySources({
        blanket: null,
        entries: new Map([
          [approved, "allow"],
          ["sleep ", "deny"],
          ["mkdir ", "ask"],
        ]),
      }),
      exactPrefixes: new Set([approved]),
    };
    expect(
      effectivePrefixPolicyForSources(`${approved} extra`, sources),
    ).toEqual({
      policy: "deny",
      prefix: "sleep ",
      source: "session",
    });
    expect(effectivePrefixPolicyForSources("mkdir -p one", sources)).toEqual({
      policy: "ask",
      prefix: "mkdir ",
      source: "session",
    });
  });

  it("prefixes: exact raw chained commands overlay a deny blanket", () => {
    const chain = "sleep 0 && sleep 0";
    const sources = {
      ...emptySources("deny"),
      exactPrefixes: new Set([chain]),
    };
    expect(effectivePrefixPolicyForSources(chain, sources)).toEqual({
      policy: "allow",
      prefix: chain,
      source: "session",
      exact: true,
    });
    expect(effectivePrefixPolicyForSources("sleep 0", sources)).toEqual({
      policy: "deny",
      prefix: null,
      source: "session",
    });
  });

  it("prefixes: exact keys and lookups normalize leading whitespace", () => {
    const { agentDir, projectCwd, cleanup } = sandbox();
    withEnv(agentDir, projectCwd, () => {
      const approved = "sleep 0";
      writeSecuritySessionOverrides(session, {
        prefixes: { [`  ${approved}`]: "deny" },
        exactPrefixes: { [`  ${approved}`]: true },
      });
      const loaded = loadSecurityViews(projectCwd, session).prefixSources;
      expect(loaded.exactPrefixes).toEqual(new Set([approved]));
      expect(effectivePrefixPolicyForSources(`\t ${approved}`, loaded)).toEqual(
        {
          policy: "allow",
          prefix: approved,
          source: "session",
          exact: true,
        },
      );
      expect(
        effectivePrefixPolicyForSources(`  ${approved} extra`, loaded),
      ).toEqual({
        policy: "deny",
        prefix: approved,
        source: "session",
      });

      writeSecuritySessionOverrides(session, {
        prefixes: "ask",
        exactPrefixes: { [`  ${approved}`]: true },
      });
      const blanket = loadSecurityViews(projectCwd, session).prefixSources;
      expect(effectivePrefixPolicyForSources(`  ${approved}`, blanket)).toEqual(
        {
          policy: "allow",
          prefix: approved,
          source: "session",
          exact: true,
        },
      );
      expect(effectivePrefixPolicyForSources("sleep 0 extra", blanket)).toEqual(
        {
          policy: "ask",
          prefix: null,
          source: "session",
        },
      );
    });
    cleanup();
  });

  it("prefixes: session per-entry beats project/repo/global entries for the same prefix", () => {
    const { agentDir, projectCwd, cleanup } = sandbox();
    withEnv(agentDir, projectCwd, () => {
      writeTrust(agentDir, projectCwd, true);
      writeGlobal(agentDir, {
        little_coder: {
          security: {
            prefixes: {
              global: { "make ": "allow" },
              [repoKey(projectCwd)]: { "make ": "allow" },
            },
          },
        },
      });
      writeProject(projectCwd, {
        little_coder: { security: { prefixes: { "make ": "allow" } } },
      });
      writeSecuritySessionOverrides(session, {
        prefixes: { make: "deny" },
      });
      const { prefixSources } = loadSecurityViews(projectCwd, session);
      expect(
        effectivePrefixPolicyForSources("make test", prefixSources),
      ).toEqual({ policy: "deny", prefix: "make", source: "session" });
      // Other segments still fall through to the settings scopes.
      expect(
        effectivePrefixPolicyForSources("other x", prefixSources).policy,
      ).toBeNull();
    });
    cleanup();
  });

  it("prefixes: per-entry beats the session blanket (hand-built {blanket, entries} sources)", () => {
    // The store holds ONE value per key, but the RESOLUTION walk takes the
    // combined shape — verify the precedence rule directly.
    const sources = emptySources({
      blanket: "allow",
      entries: new Map([["rm ", "deny"]]),
    });
    expect(effectivePrefixPolicyForSources("rm -rf x", sources)).toEqual({
      policy: "deny",
      prefix: "rm ",
      source: "session",
    });
    expect(effectivePrefixPolicyForSources("ls -la", sources)).toEqual({
      policy: "allow",
      prefix: null,
      source: "session",
    });
  });

  it("prefixes: a legacy blanket-string session slot still walks as a blanket", () => {
    const sources = emptySources("deny");
    expect(effectivePrefixPolicyForSources("anything at all", sources)).toEqual(
      {
        policy: "deny",
        prefix: null,
        source: "session",
      },
    );
  });

  it("prefixes: string store form still loads as a blanket (backward-compatible)", () => {
    const { agentDir, projectCwd, cleanup } = sandbox();
    withEnv(agentDir, projectCwd, () => {
      writeSecuritySessionOverrides(session, { prefixes: "deny" });
      const { prefixSources } = loadSecurityViews(projectCwd, session);
      expect(prefixSources.session).toEqual({
        blanket: "deny",
        entries: new Map(),
      });
      const walk = (segment: any) =>
        effectivePrefixPolicyForSources(segment, prefixSources);
      expect(walk("rm -rf x")).toEqual({
        policy: "deny",
        prefix: null,
        source: "session",
      });
    });
    cleanup();
  });

  it("paths: store object form loads into pathView.sessionEntries (keys normalized)", () => {
    const { agentDir, projectCwd, cleanup } = sandbox();
    withEnv(agentDir, projectCwd, () => {
      writeSecuritySessionOverrides(session, {
        // Relative key — normalized against the cwd on load, exactly like
        // settings entries.
        paths: { ".env": "allow", "sub/.pem": "ask" },
      });
      const view = effectivePathPolicies(projectCwd, session);
      expect(view.session).toBeNull();
      expect(view.sessionEntries).toEqual(
        new Map([
          [normalizePathPolicyKey(projectCwd, ".env"), "allow"],
          [normalizePathPolicyKey(projectCwd, "sub/.pem"), "ask"],
        ]),
      );
      // Settings entries are untouched alongside them.
      writeGlobal(agentDir, {
        little_coder: { security: { paths: { ".env": "deny" } } },
      });
      const withGlobal = effectivePathPolicies(projectCwd, session);
      expect(
        withGlobal.entries.get(
          normalizePathPolicyKey(projectCwd, ".env") as any,
        ),
      ).toEqual({ policy: "deny", source: "global" });
      expect(
        withGlobal.sessionEntries.get(
          normalizePathPolicyKey(projectCwd, ".env") as any,
        ),
      ).toBe("allow");
    });
    cleanup();
  });

  it("paths: string store form → blanket only, empty sessionEntries (backward-compatible)", () => {
    const { agentDir, projectCwd, cleanup } = sandbox();
    withEnv(agentDir, projectCwd, () => {
      writeSecuritySessionOverrides(session, { paths: "deny" });
      const view = effectivePathPolicies(projectCwd, session);
      expect(view.session).toBe("deny");
      expect(view.sessionEntries.size).toBe(0);
    });
    cleanup();
  });

  it("parseSessionScope: pure parser fails closed without throwing", () => {
    expect(parseSessionScope("allow")).toEqual({
      blanket: "allow",
      entries: new Map(),
    });
    expect(
      parseSessionScope({ "make ": "deny", bad: "nope", 42: "ask" }),
    ).toEqual({
      blanket: null,
      // Object keys are always strings in JS/JSON — "42" is a valid key.
      // The invalid value is an explicit deny, not a dropped entry.
      entries: new Map([
        ["make ", "deny"],
        ["bad", "deny"],
        ["42", "ask"],
      ]),
    });
    expect(parseSessionScope(null)).toEqual({
      blanket: null,
      entries: new Map(),
    });
    expect(parseSessionScope(["allow"])).toEqual({
      blanket: "deny",
      entries: new Map(),
    });
    expect(parseSessionScope("bogus")).toEqual({
      blanket: "deny",
      entries: new Map(),
    });
  });

  describe("malformed session overrides fail closed", () => {
    it("corrupt JSON denies session prefixes and paths instead of base allow", () => {
      const { agentDir, projectCwd, cleanup } = sandbox();
      withEnv(agentDir, projectCwd, () => {
        writeGlobal(agentDir, {
          little_coder: {
            security: {
              prefixes: { global: { "make ": "allow" } },
              paths: { ".env": "allow" },
            },
          },
        });
        mkdirSync(join(agentDir, "security-session"), { recursive: true });
        writeFileSync(
          join(agentDir, "security-session", "broken.json"),
          "not json{{{",
        );
        const views = loadSecurityViews(projectCwd, "broken");
        expect(
          effectivePrefixPolicyForSources("make test", views.prefixSources)
            .policy,
        ).toBe("deny");
        expect(effectivePathPolicies(projectCwd, "broken").session).toBe(
          "deny",
        );
        // A genuinely missing file remains the no-override case.
        const missing = loadSecurityViews(projectCwd, "missing");
        expect(
          effectivePrefixPolicyForSources("make test", missing.prefixSources)
            .policy,
        ).toBe("allow");
        expect(effectivePathPolicies(projectCwd, "missing").session).toBeNull();
      });
      cleanup();
    });

    it("keeps valid restrictive entries and denies invalid exact markers", () => {
      const { agentDir, projectCwd, cleanup } = sandbox();
      withEnv(agentDir, projectCwd, () => {
        mkdirSync(join(agentDir, "security-session"), { recursive: true });
        writeFileSync(
          join(agentDir, "security-session", "mixed.json"),
          JSON.stringify({
            paths: { ".env": "deny", other: "allow" },
            prefixes: { "make ": "allow", bad: "ALWAYS" },
            exactPrefixes: { "make test": false },
          }),
        );
        const views = loadSecurityViews(projectCwd, "mixed");
        expect(
          effectivePrefixPolicyForSources("make test", views.prefixSources)
            .policy,
        ).toBe("deny");
        expect(
          effectivePrefixPolicyForSources("make other", views.prefixSources)
            .policy,
        ).toBe("allow");
        expect(
          effectivePrefixPolicyForSources("bad command", views.prefixSources)
            .policy,
        ).toBe("deny");
        const paths = effectivePathPolicies(projectCwd, "mixed");
        expect(
          paths.sessionEntries.get(
            normalizePathPolicyKey(projectCwd, ".env") as any,
          ),
        ).toBe("deny");
        expect(
          paths.sessionEntries.get(
            normalizePathPolicyKey(projectCwd, "other") as any,
          ),
        ).toBe("allow");
      });
      cleanup();
    });

    it("denies an empty exact marker instead of allowing ordinary siblings", () => {
      const { agentDir, projectCwd, cleanup } = sandbox();
      withEnv(agentDir, projectCwd, () => {
        mkdirSync(join(agentDir, "security-session"), { recursive: true });
        writeFileSync(
          join(agentDir, "security-session", "empty-exact.json"),
          JSON.stringify({
            prefixes: { "make ": "allow" },
            exactPrefixes: { "": true },
          }),
        );
        const views = loadSecurityViews(projectCwd, "empty-exact");
        expect(
          effectivePrefixPolicyForSources("make other", views.prefixSources)
            .policy,
        ).toBe("deny");
      });
      cleanup();
    });

    it("normalizes hand-built object maps and malformed entries", () => {
      expect(
        effectivePrefixPolicyForSources("make test", {
          project: { "make ": "allow" } as any,
        } as any).policy,
      ).toBe("allow");
      expect(
        effectivePrefixPolicyForSources("make test", {
          session: { blanket: null, entries: "bad" } as any,
          project: { "make ": "allow" } as any,
        } as any).policy,
      ).toBe("deny");
      expect(
        effectivePrefixPolicyForSources("make test", {
          exactPrefixes: new Set([""]),
          session: { blanket: "allow", entries: new Map() },
        } as any).policy,
      ).toBe("deny");
    });
  });
});
