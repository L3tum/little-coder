// PT# series: unit tests for _shared/project-trust.mjs (the pi-faithful,
// lock-free trust reader + matrix). The full consumer-side matrix oracle
// lives in permission-gate/permission.test.ts (real trust.json files through
// ensureBashAllowLoaded) and must stay green alongside these.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  _clearTrustCacheForTests,
  canonicalRepoKey,
  isProjectTrustedFailClosed,
  readTrustDecision,
} from "./project-trust.mjs";

let agentDir: string;
let projectCwd: string;
let savedAgentDirEnv: string | undefined;

beforeEach(() => {
  agentDir = mkdtempSync(join(tmpdir(), "lc-pt-agent-"));
  projectCwd = mkdtempSync(join(tmpdir(), "lc-pt-repo-"));
  savedAgentDirEnv = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  // (P2) The trust-map memo is module-level; clear it so no test observes a
  // stale map from a prior test's agentDir (defense in depth on top of the
  // per-test fresh agentDir path key).
  _clearTrustCacheForTests();
});

afterEach(() => {
  rmSync(agentDir, { recursive: true, force: true });
  rmSync(projectCwd, { recursive: true, force: true });
  if (savedAgentDirEnv === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = savedAgentDirEnv;
});

function writeTrust(map: Record<string, unknown>): void {
  writeFileSync(join(agentDir, "trust.json"), JSON.stringify(map));
}

describe("readTrustDecision (PT#)", () => {
  it("PT1: stored true for the exact cwd → true", () => {
    writeTrust({ [realpathSync(projectCwd)]: true });
    expect(readTrustDecision(agentDir, projectCwd)).toBe(true);
  });

  it("PT2: stored false for the exact cwd → false", () => {
    writeTrust({ [realpathSync(projectCwd)]: false });
    expect(readTrustDecision(agentDir, projectCwd)).toBe(false);
  });

  it("PT5: a trusted PARENT dir entry is honored for a child cwd (ancestor walk)", () => {
    const parent = realpathSync(dirname(realpathSync(projectCwd)));
    writeTrust({ [parent]: true });
    expect(readTrustDecision(agentDir, projectCwd)).toBe(true);
  });

  it("PT5b: nearest entry wins — exact-cwd false beats trusted parent true", () => {
    const parent = realpathSync(dirname(realpathSync(projectCwd)));
    writeTrust({ [realpathSync(projectCwd)]: false, [parent]: true });
    expect(readTrustDecision(agentDir, projectCwd)).toBe(false);
  });

  it("PT7: a null entry is SKIPPED — the walk continues to the next ancestor", () => {
    const parent = realpathSync(dirname(realpathSync(projectCwd)));
    const grandparent = realpathSync(dirname(parent));
    writeTrust({
      [realpathSync(projectCwd)]: null,
      [parent]: true,
      [grandparent]: true,
    });
    expect(readTrustDecision(agentDir, projectCwd)).toBe(true);
    // ...and a null between the cwd and a false parent still yields false.
    writeTrust({ [realpathSync(projectCwd)]: null, [parent]: false });
    expect(readTrustDecision(agentDir, projectCwd)).toBe(false);
  });

  it("PT8: a non-boolean/non-null value anywhere in the map → null (invalid store, fail closed)", () => {
    writeTrust({ [realpathSync(projectCwd)]: "yes" });
    expect(readTrustDecision(agentDir, projectCwd)).toBe(null);
  });

  it("PT6: malformed JSON → null (no throw)", () => {
    writeFileSync(join(agentDir, "trust.json"), "{not json");
    expect(readTrustDecision(agentDir, projectCwd)).toBe(null);
  });

  it("PT6b: non-object root → null", () => {
    writeFileSync(join(agentDir, "trust.json"), JSON.stringify([true]));
    expect(readTrustDecision(agentDir, projectCwd)).toBe(null);
  });

  it("PT4: trust.json is a DIRECTORY → null (no throw)", () => {
    mkdirSync(join(agentDir, "trust.json"));
    expect(readTrustDecision(agentDir, projectCwd)).toBe(null);
  });

  it("no trust.json at all → null", () => {
    expect(existsSync(join(agentDir, "trust.json"))).toBe(false);
    expect(readTrustDecision(agentDir, projectCwd)).toBe(null);
  });

  it("canonicalRepoKey: realpath, fallback to resolve for missing paths", () => {
    expect(canonicalRepoKey(projectCwd)).toBe(realpathSync(projectCwd));
    const missing = join(projectCwd, "does-not-exist");
    expect(canonicalRepoKey(missing)).toBe(missing);
  });
});

describe("readTrustDecision memo (P2)", () => {
  it("re-reads a SAME-size content change detected via mtime (size alone is insufficient)", () => {
    const file = join(agentDir, "trust.json");
    const key = realpathSync(projectCwd);
    const sTrue = JSON.stringify({ [key]: true });
    const sNull = JSON.stringify({ [key]: null });
    // `true` and `null` are the same length → identical file size; only the
    // mtime can carry the change.
    expect(sTrue.length).toBe(sNull.length);
    writeFileSync(file, sTrue);
    expect(readTrustDecision(agentDir, projectCwd)).toBe(true);
    // Same-size content change (true → null). Force a distinct mtime so the
    // freshness key changes even on coarse-granularity filesystems — size is
    // unchanged, so only the mtimeMs component can invalidate the memo.
    writeFileSync(file, sNull);
    const st = statSync(file);
    utimesSync(file, st.atime, new Date(st.mtimeMs + 1000));
    // `null` entry → the ancestor walk finds nothing → null (fail closed).
    expect(readTrustDecision(agentDir, projectCwd)).toBe(null);
  });

  it("re-reads a same-size, same-mtime, same-inode true-to-false rewrite", () => {
    const file = join(agentDir, "trust.json");
    const key = realpathSync(projectCwd);
    const trusted = JSON.stringify({ [key]: true });
    const distrusted = JSON.stringify({ [key]: false });
    // `false` is one byte longer than `true`; trailing JSON whitespace keeps
    // the trusted representation the same size as the distrusted one.
    const sameSizeTrusted =
      trusted + " ".repeat(distrusted.length - trusted.length);
    expect(sameSizeTrusted).toHaveLength(distrusted.length);
    const stamp = new Date("2020-01-01T00:00:00.000Z");
    writeFileSync(file, sameSizeTrusted);
    utimesSync(file, stamp, stamp);
    expect(readTrustDecision(agentDir, projectCwd)).toBe(true);
    const before = statSync(file);

    // Rewrite in place, then restore the original mtime. The inode, size, and
    // mtime all stay unchanged; only ctime can expose this content rewrite.
    writeFileSync(file, distrusted);
    utimesSync(file, stamp, stamp);
    const after = statSync(file);
    expect(after.size).toBe(before.size);
    expect(after.mtimeMs).toBe(before.mtimeMs);
    expect(after.ino).toBe(before.ino);
    expect(after.ctimeMs).not.toBe(before.ctimeMs);
    expect(readTrustDecision(agentDir, projectCwd)).toBe(false);
  });

  it("invalidates when the file is deleted", () => {
    const file = join(agentDir, "trust.json");
    writeTrust({ [realpathSync(projectCwd)]: true });
    expect(readTrustDecision(agentDir, projectCwd)).toBe(true);
    rmSync(file);
    expect(readTrustDecision(agentDir, projectCwd)).toBe(null);
  });

  it("serves repeated reads of an unchanged file from the memo (stable decision)", () => {
    writeTrust({ [realpathSync(projectCwd)]: true });
    expect(readTrustDecision(agentDir, projectCwd)).toBe(true);
    expect(readTrustDecision(agentDir, projectCwd)).toBe(true);
    expect(readTrustDecision(agentDir, projectCwd)).toBe(true);
  });
});

describe("trust symlinked workflow/agent content (PT#)", () => {
  it("canonicalizes in-repo links and fails closed for outside/dangling targets", () => {
    const workflows = join(projectCwd, ".little-coder", "workflows");
    const agents = join(projectCwd, ".pi", "agents");
    const shared = join(projectCwd, "shared");
    mkdirSync(workflows, { recursive: true });
    mkdirSync(agents, { recursive: true });
    mkdirSync(shared, { recursive: true });
    const outside = mkdtempSync(join(tmpdir(), "lc-pt-outside-"));
    try {
      const insideTarget = join(shared, "inside.md");
      const outsideTarget = join(outside, "outside.md");
      writeFileSync(insideTarget, "inside");
      writeFileSync(outsideTarget, "outside");
      const insideLink = join(workflows, "inside.json");
      const outsideLink = join(agents, "outside.md");
      const danglingLink = join(workflows, "dangling.json");
      symlinkSync(insideTarget, insideLink);
      symlinkSync(outsideTarget, outsideLink);
      symlinkSync(join(projectCwd, "missing-target"), danglingLink);
      writeTrust({
        [realpathSync(projectCwd)]: true,
        // Even an explicit trust entry for the outside target must not make
        // repository-controlled content trusted through an escaping link.
        [realpathSync(outside)]: true,
      });
      expect(readTrustDecision(agentDir, insideLink)).toBe(true);
      expect(readTrustDecision(agentDir, outsideLink)).toBe(null);
      expect(readTrustDecision(agentDir, danglingLink)).toBe(null);
      expect(isProjectTrustedFailClosed(outsideLink, "always")).toBe(false);
      expect(isProjectTrustedFailClosed(danglingLink, "always")).toBe(false);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("invalidates the memo when trust.json changes symlink targets", () => {
    const first = join(agentDir, "first.trust");
    const second = join(agentDir, "second.trust");
    const trust = join(agentDir, "trust.json");
    const repoKey = realpathSync(projectCwd);
    writeFileSync(first, JSON.stringify({ [repoKey]: true }));
    writeFileSync(second, JSON.stringify({ [repoKey]: false }));
    const stamp = new Date("2020-01-01T00:00:00.000Z");
    utimesSync(first, stamp, stamp);
    utimesSync(second, stamp, stamp);
    symlinkSync(first, trust);
    expect(readTrustDecision(agentDir, projectCwd)).toBe(true);
    unlinkSync(trust);
    symlinkSync(second, trust);
    expect(readTrustDecision(agentDir, projectCwd)).toBe(false);
  });
});

describe("isProjectTrustedFailClosed (PT# matrix)", () => {
  it("PT1m: stored true → trusted regardless of default", () => {
    writeTrust({ [realpathSync(projectCwd)]: true });
    expect(isProjectTrustedFailClosed(projectCwd, "never")).toBe(true);
    expect(isProjectTrustedFailClosed(projectCwd, undefined)).toBe(true);
  });

  it("PT2m: stored false beats defaultProjectTrust 'always'", () => {
    writeTrust({ [realpathSync(projectCwd)]: false });
    expect(isProjectTrustedFailClosed(projectCwd, "always")).toBe(false);
  });

  it("PT3m: no entry + 'always' → trusted; 'never'/'ask'/unknown/absent → not", () => {
    expect(isProjectTrustedFailClosed(projectCwd, "always")).toBe(true);
    expect(isProjectTrustedFailClosed(projectCwd, "never")).toBe(false);
    expect(isProjectTrustedFailClosed(projectCwd, "ask")).toBe(false);
    expect(isProjectTrustedFailClosed(projectCwd, "bogus")).toBe(false);
    expect(isProjectTrustedFailClosed(projectCwd, null)).toBe(false);
    expect(isProjectTrustedFailClosed(projectCwd, undefined)).toBe(false);
  });

  it("PT4m: unreadable trust store fails closed to the default", () => {
    mkdirSync(join(agentDir, "trust.json"));
    expect(isProjectTrustedFailClosed(projectCwd, "always")).toBe(true);
    expect(isProjectTrustedFailClosed(projectCwd, "never")).toBe(false);
  });

  it("PT5m: ancestor trust + 'ask' default → trusted (stored decision wins)", () => {
    const parent = realpathSync(dirname(realpathSync(projectCwd)));
    writeTrust({ [parent]: true });
    expect(isProjectTrustedFailClosed(projectCwd, "ask")).toBe(true);
  });
});

describe("kernel-order trust reproduction", () => {
  it("an untrusted link/.. alias does not inherit the lexical repo trust", () => {
    const repo = realpathSync(projectCwd);
    const outside = join(
      dirname(repo),
      `outside-trust-${process.pid}-${Date.now()}`,
    );
    const nested = join(outside, "nested");
    mkdirSync(nested, { recursive: true });
    symlinkSync(nested, join(repo, "link"), "dir");
    try {
      const raw = `${repo}/link/..`;
      writeTrust({ [repo]: true, [realpathSync(outside)]: false });
      expect(canonicalRepoKey(raw)).toBe(realpathSync(outside));
      expect(readTrustDecision(agentDir, raw)).toBe(false);
      expect(isProjectTrustedFailClosed(raw, "always")).toBe(false);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});
