import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  readFileSync,
  existsSync,
  statSync,
  symlinkSync,
  utimesSync,
} from "node:fs";
// Pass-through node:fs counters (repo idiom: _shared/webui-parent-pid.test.ts)
// so the scope-cache tests can PROVE the cache prevents repeated reads:
// N reads of an unchanged file → 1 readFileSync; any rewrite → re-read.
const fsOpCounts = vi.hoisted(() => ({ readFileSync: 0, existsSync: 0 }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    readFileSync: ((...args: Parameters<typeof actual.readFileSync>) => {
      fsOpCounts.readFileSync++;
      return actual.readFileSync(...args);
    }) as typeof actual.readFileSync,
    existsSync: ((...args: Parameters<typeof actual.existsSync>) => {
      fsOpCounts.existsSync++;
      return actual.existsSync(...args);
    }) as typeof actual.existsSync,
  };
});

import { tmpdir } from "node:os";
import { join } from "node:path";
import lockfile from "proper-lockfile";
import {
  getAgentDir,
  mergeNamespaces,
  pkgSettingsRoot,
  readLittleCoderScope,
  clearLittleCoderScopeCache,
  resolveKey,
  resolveLittleCoderSettings,
  updateGlobalSettings,
  readGlobalSettingsDoc,
  clearGlobalSettingsDocCache,
  getMaxConcurrency,
  getQueueMaxWaitMs,
  getMaxQueuedSubagents,
  getUserWaitTools,
  DEFAULT_MAX_CONCURRENCY,
  DEFAULT_QUEUE_MAX_WAIT_MS,
  MAX_QUEUE_WAIT_MS,
  DEFAULT_MAX_QUEUED_SUBAGENTS,
  DEFAULT_USER_WAIT_TOOLS,
} from "./little-coder-settings.mjs";

const tmpRoots: string[] = [];
// capture the real env at describe scope; afterEach restores it
// (delete only if previously undefined) so the developer's own
// PI_CODING_AGENT_DIR / LITTLE_CODER_PKG_ROOT never leak across test files.
const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
const prevPkgRoot = process.env.LITTLE_CODER_PKG_ROOT;

function mkTmp(name: string): string {
  const p = mkdtempSync(join(tmpdir(), `lc-${name}-`));
  tmpRoots.push(p);
  return p;
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2));
}

function writeRaw(path: string, text: string): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
}

beforeEach(() => {
  // Point agent dir + pkg root at scratch dirs so real user state never leaks in.
  process.env.PI_CODING_AGENT_DIR = mkTmp("agent");
  process.env.LITTLE_CODER_PKG_ROOT = mkTmp("pkg");
});

afterEach(() => {
  if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
  if (prevPkgRoot === undefined) delete process.env.LITTLE_CODER_PKG_ROOT;
  else process.env.LITTLE_CODER_PKG_ROOT = prevPkgRoot;
  while (tmpRoots.length > 0) {
    const p = tmpRoots.pop()!;
    rmSync(p, { recursive: true, force: true });
  }
});

describe("getAgentDir / pkgSettingsRoot", () => {
  it("honors PI_CODING_AGENT_DIR with tilde expansion", () => {
    process.env.PI_CODING_AGENT_DIR = "~";
    expect(getAgentDir()).toBe(process.env.HOME);
    process.env.PI_CODING_AGENT_DIR = "~/custom-agent";
    expect(getAgentDir()).toBe(join(process.env.HOME!, "custom-agent"));
  });

  it("falls back to ~/.pi/agent when unset", () => {
    delete process.env.PI_CODING_AGENT_DIR;
    expect(getAgentDir()).toBe(join(process.env.HOME!, ".pi", "agent"));
  });

  it("honors LITTLE_CODER_PKG_ROOT override", () => {
    process.env.LITTLE_CODER_PKG_ROOT = "/some/pkg";
    expect(pkgSettingsRoot()).toBe("/some/pkg");
  });
});

describe("resolveLittleCoderSettings", () => {
  it("merges per key: project bash_allow + global model_profiles both present", () => {
    const cwd = mkTmp("cwd");
    writeJson(join(cwd, ".pi", "settings.json"), {
      little_coder: { bash_allow: ["make "] },
    });
    writeJson(join(process.env.PI_CODING_AGENT_DIR!, "settings.json"), {
      little_coder: { model_profiles: { "llamacpp/x": { max_tokens: 1 } } },
    });

    const r = resolveLittleCoderSettings(cwd);
    expect(r.merged.bash_allow).toEqual(["make "]);
    expect(r.merged.model_profiles).toEqual({
      "llamacpp/x": { max_tokens: 1 },
    });
    expect(r.project?.bash_allow).toEqual(["make "]);
    expect(r.global?.model_profiles).toEqual({
      "llamacpp/x": { max_tokens: 1 },
    });
  });

  it("project key wins over global for the same key", () => {
    const cwd = mkTmp("cwd");
    writeJson(join(cwd, ".pi", "settings.json"), {
      little_coder: { token_limit_auto_continue: false },
    });
    writeJson(join(process.env.PI_CODING_AGENT_DIR!, "settings.json"), {
      little_coder: { token_limit_auto_continue: true },
    });

    const r = resolveLittleCoderSettings(cwd);
    expect(r.merged.token_limit_auto_continue).toBe(false);
  });

  it("pkg-shipped file fills keys absent elsewhere", () => {
    const cwd = mkTmp("cwd");
    writeJson(join(cwd, ".pi", "settings.json"), {
      little_coder: { bash_allow: ["go "] },
    });
    writeJson(
      join(process.env.LITTLE_CODER_PKG_ROOT!, ".pi", "settings.json"),
      { little_coder: { model_profiles: { "ollama/y": {} } } },
    );

    const r = resolveLittleCoderSettings(cwd);
    expect(r.merged.bash_allow).toEqual(["go "]);
    expect(r.merged.model_profiles).toEqual({ "ollama/y": {} });
    expect(r.pkg?.model_profiles).toEqual({ "ollama/y": {} });
  });

  it("malformed JSON in one scope is ignored, others still resolve", () => {
    const cwd = mkTmp("cwd");
    writeRaw(join(cwd, ".pi", "settings.json"), "{ not valid json");
    writeJson(join(process.env.PI_CODING_AGENT_DIR!, "settings.json"), {
      little_coder: { bash_allow: ["cargo "] },
    });
    writeRaw(
      join(process.env.LITTLE_CODER_PKG_ROOT!, ".pi", "settings.json"),
      "[]",
    );

    const r = resolveLittleCoderSettings(cwd);
    expect(r.project).toBeNull();
    expect(r.pkg).toBeNull();
    expect(r.merged.bash_allow).toEqual(["cargo "]);
  });

  it("a scope whose little_coder is not an object contributes nothing", () => {
    const cwd = mkTmp("cwd");
    writeJson(join(cwd, ".pi", "settings.json"), { little_coder: "oops" });
    const r = resolveLittleCoderSettings(cwd);
    expect(r.project).toBeNull();
    expect(r.merged).toEqual({});
  });

  it("reads defaultProjectTrust from the global file only", () => {
    const cwd = mkTmp("cwd");
    writeJson(join(cwd, ".pi", "settings.json"), {
      defaultProjectTrust: "always",
    });
    writeJson(join(process.env.PI_CODING_AGENT_DIR!, "settings.json"), {
      defaultProjectTrust: "never",
    });
    const r = resolveLittleCoderSettings(cwd);
    expect(r.defaultProjectTrust).toBe("never");

    writeJson(join(process.env.PI_CODING_AGENT_DIR!, "settings.json"), {
      defaultProjectTrust: "bogus-value-but-a-string",
    });
    expect(resolveLittleCoderSettings(cwd).defaultProjectTrust).toBe(
      "bogus-value-but-a-string",
    );
  });

  it("re-reads on every call: mid-session edits apply on the next call", () => {
    const cwd = mkTmp("cwd");
    expect(resolveLittleCoderSettings(cwd).merged.bash_allow).toBeUndefined();
    writeJson(join(cwd, ".pi", "settings.json"), {
      little_coder: { bash_allow: ["late "] },
    });
    // Same cwd again, no cache clear in between (resolver is unmemoized).
    expect(resolveLittleCoderSettings(cwd).merged.bash_allow).toEqual([
      "late ",
    ]);
    // Re-resolution on a different cwd still works.
    const cwdB = mkTmp("cwd-b");
    writeJson(join(cwdB, ".pi", "settings.json"), {
      little_coder: { bash_allow: ["other "] },
    });
    expect(resolveLittleCoderSettings(cwdB).merged.bash_allow).toEqual([
      "other ",
    ]);
  });
});

describe("readLittleCoderScope", () => {
  it("returns null for missing files", () => {
    expect(readLittleCoderScope(join(mkTmp("x"), "nope.json"))).toBeNull();
  });

  it("cache: N reads of an UNCHANGED file pay ONE read + ONE parse", () => {
    // N evaluations of an unchanged settings file must not re-read/re-parse
    // (the per-bash-tool_call hot path). Freshness check is an lstat the
    // counters here do not even track — only read/exists are asserted.
    const p = join(mkTmp("agent"), "settings.json");
    writeJson(p, { little_coder: { bash_allow: ["make "] } });
    clearLittleCoderScopeCache();
    fsOpCounts.readFileSync = 0;
    fsOpCounts.existsSync = 0;
    const first = readLittleCoderScope(p);
    for (let i = 0; i < 4; i++) expect(readLittleCoderScope(p)).toBe(first);
    expect(first).toEqual({
      namespace: { bash_allow: ["make "] },
      defaultProjectTrust: null,
    });
    expect(fsOpCounts.readFileSync).toBe(1); // first call only; hits skip it
    expect(fsOpCounts.existsSync).toBe(1); // first call only; hits skip it
  });

  it("cache: a rewrite (same size, pinned LATER mtime) forces a re-read", () => {
    // The freshness key is mtime-ns + size; same-size documents invalidate
    // ONLY via mtime, so both mtimes are pinned to deterministic distinct
    // integer seconds (same convention as the readGlobalSettingsDoc tests).
    const p = join(mkTmp("agent"), "settings.json");
    writeJson(p, { little_coder: { max_concurrency: 2 } });
    utimesSync(p, 1700000000, 1700000000);
    clearLittleCoderScopeCache();
    expect(readLittleCoderScope(p)?.namespace?.max_concurrency).toBe(2);
    fsOpCounts.readFileSync = 0;
    writeJson(p, { little_coder: { max_concurrency: 2 } }); // same bytes
    utimesSync(p, 1700000000, 1700000000); // same key → guaranteed hit
    expect(readLittleCoderScope(p)).not.toBeNull();
    expect(fsOpCounts.readFileSync).toBe(0); // unchanged file: no re-read
    writeJson(p, { little_coder: { max_concurrency: 3 } }); // same SIZE…
    utimesSync(p, 1700000010, 1700000010); // …but a later mtime
    expect(readLittleCoderScope(p)?.namespace?.max_concurrency).toBe(3);
    expect(fsOpCounts.readFileSync).toBe(1); // key changed → exactly one re-read
  });

  it("security: an external rewrite of security.prefixes applies NEXT read", () => {
    // Stale reads are impossible for the values permission-gate's allow/deny
    // decisions consume: another process flipping prefixes mid-session
    // changes mtime+size → the very next read returns the NEW bytes.
    const p = join(mkTmp("cwd"), ".pi", "settings.json");
    writeJson(p, {
      little_coder: { security: { prefixes: { "make ": "allow" } } },
    });
    clearLittleCoderScopeCache();
    expect(
      (readLittleCoderScope(p)!.namespace!.security as Record<string, unknown>)
        .prefixes,
    ).toEqual({ "make ": "allow" });
    writeJson(p, {
      little_coder: { security: { prefixes: { "curl ": "deny" } } },
    });
    expect(
      (readLittleCoderScope(p)!.namespace!.security as Record<string, unknown>)
        .prefixes,
    ).toEqual({ "curl ": "deny" });
  });

  it("cache: a missing file is never cached (a created file is picked up)", () => {
    const p = join(mkTmp("agent"), "settings.json");
    clearLittleCoderScopeCache();
    fsOpCounts.readFileSync = 0;
    expect(readLittleCoderScope(p)).toBeNull();
    expect(readLittleCoderScope(p)).toBeNull();
    // Missing files short-circuit on the lstat alone — no open attempts.
    expect(fsOpCounts.readFileSync).toBe(0);
    writeJson(p, { little_coder: { max_concurrency: 4 } });
    expect(readLittleCoderScope(p)?.namespace?.max_concurrency).toBe(4);
  });

  it("cache: a malformed file is never cached (a healed file is picked up)", () => {
    const p = join(mkTmp("agent"), "settings.json");
    clearLittleCoderScopeCache();
    writeRaw(p, "{not-json");
    expect(readLittleCoderScope(p)).toBeNull();
    writeJson(p, { a: 7 });
    expect(readLittleCoderScope(p)).toEqual({
      namespace: null,
      defaultProjectTrust: null,
    });
  });

  it("cache: malformed → healed re-reads even at IDENTICAL size (mtime key)", () => {
    // "{not-json" is 9 bytes; a 9-byte valid doc keeps the size key stable
    // so ONLY the mtime-ns term can invalidate — pin distinct seconds.
    const p = join(mkTmp("agent"), "settings.json");
    clearLittleCoderScopeCache();
    writeRaw(p, "{not-json");
    utimesSync(p, 1700000000, 1700000000);
    expect(readLittleCoderScope(p)).toBeNull();
    writeRaw(p, '{"a":[1]}'); // also 9 bytes, later mtime below
    utimesSync(p, 1700000010, 1700000010);
    expect(readLittleCoderScope(p)).toEqual({
      namespace: null,
      defaultProjectTrust: null,
    });
  });
});

describe("updateGlobalSettings", () => {
  const settingsPath = () => join(getAgentDir(), "settings.json");

  it("creates the file (and dir) when missing", async () => {
    const res = await updateGlobalSettings((doc) => {
      doc.little_coder = { bash_allow: { [mkTmp("repo")]: ["make "] } };
    });
    expect(res.ok).toBe(true);
    expect(res.path).toBe(settingsPath());
    const doc = JSON.parse(readFileSync(settingsPath(), "utf-8")) as Record<
      string,
      unknown
    >;
    expect(doc.little_coder).toEqual({
      bash_allow: expect.any(Object),
    });
    // Atomic write leaves no temp file behind.
    expect(existsSync(`${settingsPath()}.tmp-${process.pid}`)).toBe(false);
  });

  it("writes the settings file with 0600 mode", async () => {
    const res = await updateGlobalSettings((doc) => {
      doc.little_coder = { bash_allow: ["make "] };
    });
    expect(res.ok).toBe(true);
    expect(statSync(settingsPath()).mode & 0o777).toBe(0o600);
  });

  it("(delegate lock-pin): a held lock makes updateGlobalSettings fail, naming the lock path (async, no busy-wait)", async () => {
    const lockPath = settingsPath() + ".lock";
    const release = lockfile.lockSync(getAgentDir(), {
      realpath: false,
      lockfilePath: lockPath,
    });
    try {
      const before = existsSync(settingsPath())
        ? readFileSync(settingsPath(), "utf-8")
        : null;
      const start = Date.now();
      const res = await updateGlobalSettings((doc) => {
        doc.little_coder = { bash_allow: ["x "] };
      });
      // Async: the ELOCKED retry loop must not spin the event loop —
      // 10 × ~20 ms ≈ 200 ms total, well under 5 s.
      expect(Date.now() - start).toBeLessThan(5_000);
      expect(res.ok).toBe(false);
      // Descriptive, names the lock file (the shared module's contract —
      // the cross-process version of this pin lives in
      // settings-write.test.mjs).
      expect(res.error).toContain(lockPath);
      expect(res.error).toMatch(/lock/i);
      expect(
        existsSync(settingsPath())
          ? readFileSync(settingsPath(), "utf-8")
          : null,
      ).toBe(before);
    } finally {
      release();
    }
    const ok = await updateGlobalSettings((doc) => {
      doc.little_coder = { bash_allow: ["x "] };
    });
    expect(ok.ok).toBe(true); // succeeds once the lock is free
  });

  it("preserves unrelated top-level keys and sibling little_coder keys", async () => {
    writeJson(settingsPath(), {
      defaultProjectTrust: "ask",
      otherTopLevel: 42,
      little_coder: {
        token_limit_auto_continue: false,
        model_profiles: { "x/y": { temperature: 0.5 } },
      },
    });
    await updateGlobalSettings((doc) => {
      const ns = doc.little_coder as Record<string, unknown>;
      ns.bash_allow = ["make "];
    });
    const doc = JSON.parse(readFileSync(settingsPath(), "utf-8")) as any;
    expect(doc.defaultProjectTrust).toBe("ask");
    expect(doc.otherTopLevel).toBe(42);
    expect(doc.little_coder.token_limit_auto_continue).toBe(false);
    expect(doc.little_coder.model_profiles).toEqual({
      "x/y": { temperature: 0.5 },
    });
    expect(doc.little_coder.bash_allow).toEqual(["make "]);
  });

  it("mutates the parsed doc in place", async () => {
    writeJson(settingsPath(), { a: 1 });
    await updateGlobalSettings((doc) => {
      doc.b = 2;
    });
    expect(JSON.parse(readFileSync(settingsPath(), "utf-8"))).toEqual({
      a: 1,
      b: 2,
    });
  });

  it("writes __proto__ as an own key through every settings Proxy mode", async () => {
    const res = await updateGlobalSettings((doc) => {
      (doc as any).__proto__ = { safe: "root" };
      doc.little_coder = {};
      const ns = doc.little_coder as any;
      ns.__proto__ = { safe: "namespace" };
      ns.nested = {};
      ns.nested.__proto__ = { safe: "nested" };
      ns.model_profiles = { profile: {} };
      ns.model_profiles.__proto__ = { safe: "map-mode" };
      ns.bash_allow = {};
      ns.bash_allow.__proto__ = { safe: "all-mode" };
    });
    expect(res.ok).toBe(true);

    const raw = JSON.parse(readFileSync(settingsPath(), "utf-8"));
    expect(Object.prototype.hasOwnProperty.call(raw, "__proto__")).toBe(true);
    expect(raw.__proto__).toEqual({ safe: "root" });
    expect(
      Object.prototype.hasOwnProperty.call(raw.little_coder, "__proto__"),
    ).toBe(true);
    expect(raw.little_coder.__proto__).toEqual({ safe: "namespace" });
    expect(raw.little_coder.nested.__proto__).toEqual({ safe: "nested" });
    expect(raw.little_coder.model_profiles.__proto__).toEqual({
      safe: "map-mode",
    });
    expect(raw.little_coder.bash_allow.__proto__).toEqual({
      safe: "all-mode",
    });
    expect(Object.getPrototypeOf(raw.little_coder)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>).safe).toBeUndefined();
  });

  it("refuses to overwrite a malformed existing file (fail-safe)", async () => {
    writeRaw(settingsPath(), "{not-json");
    const res = await updateGlobalSettings((doc) => {
      doc.little_coder = {};
    });
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/malformed/);
    expect(readFileSync(settingsPath(), "utf-8")).toBe("{not-json");
  });

  it("refuses to overwrite a non-object root", async () => {
    writeRaw(settingsPath(), "[1, 2]");
    const res = await updateGlobalSettings(() => undefined);
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/not a JSON object/);
  });
});

describe("mergeNamespaces", () => {
  it("treats __proto__ as an own key and returns a null-prototype dictionary", () => {
    const project = JSON.parse('{"__proto__":{"winner":"project"}}');
    const global = JSON.parse(
      '{"__proto__":{"winner":"global"},"globalOnly":true}',
    );
    const merged = mergeNamespaces(project, global, null);
    expect(Object.getPrototypeOf(merged)).toBeNull();
    expect(Object.prototype.hasOwnProperty.call(merged, "__proto__")).toBe(
      true,
    );
    expect(merged.__proto__).toEqual({ winner: "project" });
    expect(merged.globalOnly).toBe(true);

    // An inherited Object.prototype.__proto__ must not prevent the global
    // scope's own JSON key from winning when the project scope lacks it.
    const fallback = mergeNamespaces(
      {},
      JSON.parse('{"__proto__":{"winner":"global"}}'),
      null,
    );
    expect(Object.prototype.hasOwnProperty.call(fallback, "__proto__")).toBe(
      true,
    );
    expect(fallback.__proto__).toEqual({ winner: "global" });
  });

  it("handles all-null scopes", () => {
    expect(mergeNamespaces(null, null, null)).toEqual({});
  });
});

describe("readGlobalSettingsDoc (shared freshness-cached reader)", () => {
  const settingsPath = () => join(getAgentDir(), "settings.json");

  it("returns null for a missing file", () => {
    expect(readGlobalSettingsDoc()).toBeNull();
  });

  it("returns the parsed document verbatim", () => {
    writeJson(settingsPath(), {
      a: 1,
      little_coder: { max_concurrency: 4 },
    });
    expect(readGlobalSettingsDoc()).toEqual({
      a: 1,
      little_coder: { max_concurrency: 4 },
    });
  });

  it("returns null for a malformed file (and never caches the failure)", () => {
    writeRaw(settingsPath(), "{not-json");
    expect(readGlobalSettingsDoc()).toBeNull();
    // A fixed file is picked up on the next read (the failed read was not
    // cached — the freshness key changed, and failures are never stored).
    writeJson(settingsPath(), { a: 2 });
    expect(readGlobalSettingsDoc()).toEqual({ a: 2 });
  });

  it("serves a cached document until the file's mtime/size changes", () => {
    // Pin mtimes to fixed INTEGER-epoch seconds: a mtimeMs/1000 → utimesSync
    // round-trip loses ~1 µs of floating-point precision, which would change
    // the mtimeMs key and turn a guaranteed hit into a re-read.
    const T = 1700000000;
    writeJson(settingsPath(), { v: 1 });
    utimesSync(settingsPath(), T, T);
    const first = readGlobalSettingsDoc();
    expect(first).toEqual({ v: 1 });
    // Same bytes re-written with the SAME pinned mtime → the mtime+size key
    // is byte-identical → a GUARANTEED cache hit (deterministic even when
    // the two writes land in the same millisecond — or not).
    writeJson(settingsPath(), { v: 1 });
    utimesSync(settingsPath(), T, T);
    expect(readGlobalSettingsDoc()).toBe(first); // same cached reference
    // A live edit changes the key (different size here) → the next read
    // re-parses.
    writeJson(settingsPath(), { v: 2, extra: true });
    expect(readGlobalSettingsDoc()).toEqual({ v: 2, extra: true });
  });

  it("is path-keyed: a PI_CODING_AGENT_DIR change is always a miss", () => {
    writeJson(settingsPath(), { which: "a" });
    expect(readGlobalSettingsDoc()).toEqual({ which: "a" });
    const other = mkTmp("agent-b");
    process.env.PI_CODING_AGENT_DIR = other;
    expect(readGlobalSettingsDoc()).toBeNull(); // fresh path → no stale hit
  });

  it("clearGlobalSettingsDocCache forces a re-read", () => {
    writeJson(settingsPath(), { v: 1 });
    expect(readGlobalSettingsDoc()).toEqual({ v: 1 });
    clearGlobalSettingsDocCache();
    expect(readGlobalSettingsDoc()).toEqual({ v: 1 }); // re-read from disk
  });
});

describe("getMaxConcurrency (canonical max_concurrency reader)", () => {
  const settingsPath = () => join(getAgentDir(), "settings.json");

  it("defaults to 8 when the settings file is missing", () => {
    expect(getMaxConcurrency()).toBe(DEFAULT_MAX_CONCURRENCY);
    expect(getMaxConcurrency()).toBe(8);
  });

  it("returns a valid positive integer", () => {
    writeJson(settingsPath(), { little_coder: { max_concurrency: 3 } });
    expect(getMaxConcurrency()).toBe(3);
  });

  it("falls back to the default for invalid values", () => {
    for (const bad of [0, -1, "eight", null, "3"]) {
      writeJson(settingsPath(), { little_coder: { max_concurrency: bad } });
      expect(getMaxConcurrency()).toBe(DEFAULT_MAX_CONCURRENCY);
    }
  });

  it("ignores non-object settings roots and a non-object little_coder", () => {
    writeRaw(settingsPath(), "[1, 2]");
    expect(getMaxConcurrency()).toBe(DEFAULT_MAX_CONCURRENCY);
    writeJson(settingsPath(), { little_coder: "oops" });
    expect(getMaxConcurrency()).toBe(DEFAULT_MAX_CONCURRENCY);
    writeRaw(settingsPath(), "{not json");
    expect(getMaxConcurrency()).toBe(DEFAULT_MAX_CONCURRENCY);
  });

  it("floors a fractional value >= 1", () => {
    writeJson(settingsPath(), { little_coder: { max_concurrency: 7.9 } });
    expect(getMaxConcurrency()).toBe(7);
  });

  it("re-reads on a live settings edit (freshness cache invalidates)", () => {
    // The two documents have the SAME size, so only an mtime change can
    // invalidate the freshness key: pin explicit integer-second mtimes so
    // the "later edit" is deterministic (no same-millisecond flake).
    const p = settingsPath();
    writeJson(p, { little_coder: { max_concurrency: 2 } });
    utimesSync(p, 1700000000, 1700000000);
    expect(getMaxConcurrency()).toBe(2);
    writeJson(p, { little_coder: { max_concurrency: 6 } });
    utimesSync(p, 1700000010, 1700000010);
    expect(getMaxConcurrency()).toBe(6);
  });
});

describe("getQueueMaxWaitMs (canonical queue-wait reader)", () => {
  const settingsPath = () => join(getAgentDir(), "settings.json");

  it("defaults to the 10-minute constant when the setting is missing", () => {
    expect(getQueueMaxWaitMs()).toBe(DEFAULT_QUEUE_MAX_WAIT_MS);
    expect(getQueueMaxWaitMs()).toBe(10 * 60 * 1000);
  });

  it("returns a valid positive value in ms", () => {
    writeJson(settingsPath(), {
      little_coder: { concurrency_queue_max_wait_ms: 2500 },
    });
    expect(getQueueMaxWaitMs()).toBe(2500);
  });

  it("floors a fractional value", () => {
    writeJson(settingsPath(), {
      little_coder: { concurrency_queue_max_wait_ms: 2500.9 },
    });
    expect(getQueueMaxWaitMs()).toBe(2500);
  });

  it("falls back to the default for invalid / non-positive values", () => {
    for (const bad of [0, -1, "ten", null, "2500", Infinity]) {
      writeJson(settingsPath(), {
        little_coder: { concurrency_queue_max_wait_ms: bad },
      });
      expect(getQueueMaxWaitMs()).toBe(DEFAULT_QUEUE_MAX_WAIT_MS);
    }
  });

  it("clamps an oversized value to MAX_QUEUE_WAIT_MS (1 hour)", () => {
    writeJson(settingsPath(), {
      little_coder: { concurrency_queue_max_wait_ms: 1e18 },
    });
    expect(getQueueMaxWaitMs()).toBe(MAX_QUEUE_WAIT_MS);
  });

  it("returns a valid mid value below the cap as-is", () => {
    writeJson(settingsPath(), {
      little_coder: { concurrency_queue_max_wait_ms: 5 * 60 * 1000 },
    });
    expect(getQueueMaxWaitMs()).toBe(5 * 60 * 1000);
  });
});

describe("getMaxQueuedSubagents (canonical fan-out backpressure reader)", () => {
  const settingsPath = () => join(getAgentDir(), "settings.json");

  it("defaults to 64 when the setting is missing", () => {
    expect(getMaxQueuedSubagents()).toBe(DEFAULT_MAX_QUEUED_SUBAGENTS);
    expect(getMaxQueuedSubagents()).toBe(64);
  });

  it("returns a valid positive integer", () => {
    writeJson(settingsPath(), { little_coder: { max_queued_subagents: 12 } });
    expect(getMaxQueuedSubagents()).toBe(12);
  });

  it("0 means unlimited and is honored as such", () => {
    writeJson(settingsPath(), { little_coder: { max_queued_subagents: 0 } });
    expect(getMaxQueuedSubagents()).toBe(0);
  });

  it("floors a fractional value", () => {
    writeJson(settingsPath(), { little_coder: { max_queued_subagents: 9.7 } });
    expect(getMaxQueuedSubagents()).toBe(9);
  });

  it("falls back to the default for invalid values", () => {
    for (const bad of [-1, -100, "sixty-four", null, "64", Infinity, NaN]) {
      writeJson(settingsPath(), {
        little_coder: { max_queued_subagents: bad },
      });
      expect(getMaxQueuedSubagents()).toBe(DEFAULT_MAX_QUEUED_SUBAGENTS);
    }
  });

  it("ignores a non-object settings root and a non-object little_coder", () => {
    writeRaw(settingsPath(), "[1, 2]");
    expect(getMaxQueuedSubagents()).toBe(DEFAULT_MAX_QUEUED_SUBAGENTS);
    writeJson(settingsPath(), { little_coder: "oops" });
    expect(getMaxQueuedSubagents()).toBe(DEFAULT_MAX_QUEUED_SUBAGENTS);
  });
});

describe("getUserWaitTools (canonical user-wait tools reader)", () => {
  const settingsPath = () => join(getAgentDir(), "settings.json");

  it("defaults to ask_user + plannotator_submit_plan + dangerous_tool when the setting is missing", () => {
    expect(getUserWaitTools()).toEqual([
      "ask_user",
      "plannotator_submit_plan",
      "dangerous_tool",
    ]);
    expect(getUserWaitTools()).toEqual(DEFAULT_USER_WAIT_TOOLS);
  });

  it("returns a valid list as-is (trimmed)", () => {
    writeJson(settingsPath(), {
      little_coder: { concurrency_user_wait_tools: [" ask_user ", "myTool"] },
    });
    expect(getUserWaitTools()).toEqual(["ask_user", "myTool"]);
  });

  it("honors an EXPLICIT empty array (feature disabled)", () => {
    writeJson(settingsPath(), {
      little_coder: { concurrency_user_wait_tools: [] },
    });
    expect(getUserWaitTools()).toEqual([]);
  });

  it("drops invalid entries (non-strings, blank strings)", () => {
    writeJson(settingsPath(), {
      little_coder: {
        concurrency_user_wait_tools: ["ask_user", 42, "  ", null],
      },
    });
    expect(getUserWaitTools()).toEqual(["ask_user"]);
  });

  it("returns [] (feature disabled) when ALL entries are invalid", () => {
    writeJson(settingsPath(), {
      little_coder: {
        concurrency_user_wait_tools: [42, null, "  "],
      },
    });
    expect(getUserWaitTools()).toEqual([]);
  });

  it("falls back to the default for non-array values", () => {
    for (const bad of ["ask_user", 42, null, { ask_user: true }]) {
      writeJson(settingsPath(), {
        little_coder: { concurrency_user_wait_tools: bad },
      });
      expect(getUserWaitTools()).toEqual([
        "ask_user",
        "plannotator_submit_plan",
        "dangerous_tool",
      ]);
    }
  });

  it("falls back to the default on a malformed settings file", () => {
    writeRaw(settingsPath(), "{not-json");
    expect(getUserWaitTools()).toEqual([
      "ask_user",
      "plannotator_submit_plan",
      "dangerous_tool",
    ]);
  });
});

describe("resolveKey", () => {
  const resolved = {
    project: { a: "project", b: "project" } as Record<string, unknown>,
    global: { b: "global", c: "global" } as Record<string, unknown>,
    pkg: { c: "pkg", d: "pkg" } as Record<string, unknown>,
  };

  it("trusted: project scope wins when it has the key", () => {
    expect(resolveKey(resolved, "a", true)).toBe("project");
    expect(resolveKey(resolved, "b", true)).toBe("project");
  });

  it("trusted: falls back to global, then pkg", () => {
    expect(resolveKey(resolved, "c", true)).toBe("global");
    expect(resolveKey(resolved, "d", true)).toBe("pkg");
  });

  it("trusted: matches resolved.merged semantics (project → global → pkg)", () => {
    const merged = mergeNamespaces(
      resolved.project,
      resolved.global,
      resolved.pkg,
    );
    expect(resolveKey(resolved, "a", true)).toBe(merged["a"]);
    expect(resolveKey(resolved, "b", true)).toBe(merged["b"]);
    expect(resolveKey(resolved, "c", true)).toBe(merged["c"]);
    expect(resolveKey(resolved, "d", true)).toBe(merged["d"]);
  });

  it("untrusted: project scope is ignored (global → pkg)", () => {
    expect(resolveKey(resolved, "a", false)).toBeUndefined();
    expect(resolveKey(resolved, "b", false)).toBe("global");
    expect(resolveKey(resolved, "c", false)).toBe("global");
    expect(resolveKey(resolved, "d", false)).toBe("pkg");
  });

  it("untrusted: matches mergeNamespaces(null, global, pkg)", () => {
    const merged = mergeNamespaces(null, resolved.global, resolved.pkg);
    expect(resolveKey(resolved, "b", false)).toBe(merged["b"]);
    expect(resolveKey(resolved, "c", false)).toBe(merged["c"]);
    expect(resolveKey(resolved, "d", false)).toBe(merged["d"]);
  });

  it("returns undefined when no in-scope scope has the key", () => {
    expect(resolveKey(resolved, "missing", true)).toBeUndefined();
    expect(resolveKey(resolved, "missing", false)).toBeUndefined();
  });

  it("handles null scopes without throwing", () => {
    expect(
      resolveKey({ project: null, global: null, pkg: null }, "a", true),
    ).toBeUndefined();
    expect(
      resolveKey({ project: null, global: null, pkg: null }, "a", false),
    ).toBeUndefined();
  });

  it("normalizes nested camelCase/snake_case lookups and writes", async () => {
    const nestedResolved = {
      project: {
        workflows: { max_fan_out: 2, nested: { someKey: 3 } },
      },
      global: {
        workflows: { maxFanOut: 4, nested: { some_key: 5 } },
      },
      pkg: null,
    };
    expect(resolveKey(nestedResolved, "workflows.maxFanOut", true)).toBe(2);
    expect(resolveKey(nestedResolved, "workflows.max_fan_out", true)).toBe(2);
    expect(resolveKey(nestedResolved, "workflows.nested.some_key", true)).toBe(
      3,
    );
    expect(resolveKey(nestedResolved, "workflows.nested.someKey", false)).toBe(
      5,
    );
    const workflows = resolveKey(nestedResolved, "workflows", true) as Record<
      string,
      unknown
    >;
    expect(workflows.maxFanOut).toBe(2);
    workflows.maxFanOut = 6;
    expect(workflows.max_fan_out).toBe(6);

    await updateGlobalSettings((doc) => {
      doc.little_coder = {
        workflows: { maxFanOut: 7, nested: { someKey: 8 } },
        maxConcurrency: 3,
      };
    });
    const raw = JSON.parse(
      readFileSync(join(getAgentDir(), "settings.json"), "utf-8"),
    );
    expect(raw.little_coder.workflows).toEqual({
      max_fan_out: 7,
      nested: { some_key: 8 },
    });
    expect(raw.little_coder.max_concurrency).toBe(3);
    const global = readGlobalSettingsDoc();
    expect((global!.little_coder as any).workflows.maxFanOut).toBe(7);
    expect((global!.little_coder as any).workflows.max_fan_out).toBe(7);
    expect(getMaxConcurrency()).toBe(3);

    // Replacement during the callback must still route a later legacy-alias
    // write to the canonical key instead of leaving a second camelCase key.
    await updateGlobalSettings((doc) => {
      (doc.little_coder as any).workflows = { max_fan_out: 2 };
      (doc.little_coder as any).workflows.maxFanOut = 9;
    });
    const replaced = JSON.parse(
      readFileSync(join(getAgentDir(), "settings.json"), "utf-8"),
    );
    expect(replaced.little_coder.workflows).toEqual({ max_fan_out: 9 });

    await updateGlobalSettings((doc) => {
      (doc.little_coder as any).model_profiles = {
        myProfile: { maxTokens: 10 },
        my_profile: { maxTokens: 20 },
      };
    });
    const withProfiles = JSON.parse(
      readFileSync(join(getAgentDir(), "settings.json"), "utf-8"),
    );
    // Profile IDs are dynamic keys and must survive normalization.
    expect(withProfiles.little_coder.model_profiles).toEqual({
      myProfile: { max_tokens: 10 },
      my_profile: { max_tokens: 20 },
    });
  });

  it("resolves project/global/pkg scopes through raw link/.. aliases", () => {
    const repo = mkTmp("repo");
    const outside = mkTmp("outside");
    const nested = join(outside, "nested");
    mkdirSync(nested, { recursive: true });
    mkdirSync(join(outside, "agent", "nested"), { recursive: true });
    mkdirSync(join(outside, "pkg", "nested"), { recursive: true });
    symlinkSync(nested, join(repo, "link"), "dir");
    symlinkSync(
      join(outside, "agent", "nested"),
      join(repo, "agent-link"),
      "dir",
    );
    symlinkSync(join(outside, "pkg", "nested"), join(repo, "pkg-link"), "dir");
    writeJson(join(repo, ".pi", "settings.json"), {
      little_coder: { fromProject: "repo" },
    });
    writeJson(join(outside, ".pi", "settings.json"), {
      little_coder: { fromProject: "outside" },
    });
    writeJson(join(outside, "agent", "settings.json"), {
      little_coder: { fromGlobal: "outside-agent" },
    });
    writeJson(join(outside, "pkg", ".pi", "settings.json"), {
      little_coder: { fromPkg: "outside-pkg" },
    });
    const rawCwd = `${repo}/link/..`;
    process.env.PI_CODING_AGENT_DIR = `${repo}/agent-link/..`;
    process.env.LITTLE_CODER_PKG_ROOT = `${repo}/pkg-link/..`;
    clearLittleCoderScopeCache();
    clearGlobalSettingsDocCache();
    const resolved = resolveLittleCoderSettings(rawCwd);
    expect(resolved.project?.fromProject).toBe("outside");
    expect(resolved.global?.fromGlobal).toBe("outside-agent");
    expect(resolved.pkg?.fromPkg).toBe("outside-pkg");
    expect((readGlobalSettingsDoc()!.little_coder as any).fromGlobal).toBe(
      "outside-agent",
    );
  });
});
