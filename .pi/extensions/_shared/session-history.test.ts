import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  discoverSessions,
  discoverSessionsAsync,
  lexicalSessionScore,
  parseSessionFile,
  searchSessions,
  searchSessionsWithMode,
  clearSessionOutlineCache,
  __getOutlineCacheStore,
  __touchOutlineCacheEntry,
  __outlineCachePutForTests,
  type SessionOutline,
} from "./session-history.ts";
import { fileFreshnessKey } from "./freshness.mjs";

// The cache is transparent — verify it via the real parse seam: count
// readFileSync calls the way the (destructured) import in session-history.ts
// sees them. A module mock with a runtime counter is the only seam (node:fs
// exports are not spy-able in-place).
const fsMockState = { readFileSyncCalls: 0 };
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    readFileSync: (...args: Parameters<typeof actual.readFileSync>) => {
      fsMockState.readFileSyncCalls += 1;
      return actual.readFileSync(...args);
    },
  };
});

describe("session-history", () => {
  it("parses mixed session jsonl safely", () => {
    const dir = mkdtempSync(join(tmpdir(), "lc-session-"));
    const file = join(dir, "one.jsonl");
    writeFileSync(
      file,
      [
        JSON.stringify({
          timestamp: "2026-01-01T00:00:00Z",
          cwd: "/repo/demo",
          role: "user",
          content: "find auth bug",
        }),
        "not json",
        JSON.stringify({
          role: "assistant",
          message: { content: [{ text: "checked files" }] },
        }),
        JSON.stringify({ toolName: "read", content: "large tool output" }),
      ].join("\n"),
    );

    const parsed = parseSessionFile(file)!;
    expect(parsed.cwd).toBe("/repo/demo");
    expect(parsed.project).toBe("demo");
    expect(parsed.turns.map((t) => t.role)).toContain("user");
    expect(parsed.turns.some((t) => t.toolName === "read")).toBe(true);
  });

  it("discovers sessions and ranks lexical matches", () => {
    const root = mkdtempSync(join(tmpdir(), "lc-agent-"));
    const sessions = join(root, "sessions", "p");
    mkdirSync(sessions, { recursive: true });
    const a = join(sessions, "a.jsonl");
    const b = join(sessions, "b.jsonl");
    writeFileSync(
      a,
      JSON.stringify({
        timestamp: "2026-01-02",
        cwd: "/repo/a",
        role: "user",
        content: "fix payment route",
      }) + "\n",
    );
    writeFileSync(
      b,
      JSON.stringify({
        timestamp: "2026-01-01",
        cwd: "/repo/b",
        role: "user",
        content: "write docs",
      }) + "\n",
    );

    const found = discoverSessions(root);
    expect(found).toHaveLength(2);
    const ranked = searchSessions("payment route", found, "/repo/a", 5);
    expect(ranked[0].path).toBe(a);
    expect(ranked[0].snippet.length).toBeLessThanOrEqual(300);
    expect(ranked[0].mode).toBe("lexical");
  });

  it("semantic mode returns an explicit fallback result", async () => {
    const result = await searchSessionsWithMode(
      "anything",
      "semantic",
      [],
      process.cwd(),
      5,
    );
    expect(result.mode).toMatch(/fallback/);
    expect(result.note).toContain("fallback");
  });

  it("boosts user prompts, file paths, tool names, and current project matches", () => {
    const strong: SessionOutline = {
      id: "strong",
      path: "/tmp/strong.jsonl",
      cwd: "/repo/current",
      project: "current",
      turns: [
        {
          role: "user",
          text: "Fix src/auth/login.ts using grep for auth failure",
        },
        {
          role: "tool",
          toolName: "grep",
          text: "src/auth/login.ts: failed auth",
        },
      ],
    };
    const weak: SessionOutline = {
      id: "weak",
      path: "/tmp/weak.jsonl",
      cwd: "/repo/other",
      project: "other",
      turns: [{ role: "assistant", text: "auth mentioned once" }],
    };
    expect(
      lexicalSessionScore(
        "auth grep src/auth/login.ts",
        strong,
        "/repo/current",
      ),
    ).toBeGreaterThan(
      lexicalSessionScore("auth grep src/auth/login.ts", weak, "/repo/current"),
    );
  });
});

// ---------------------------------------------------------------------------
// Session-outline freshness cache (mtime-keyed, bounded, test-clearable)
// ---------------------------------------------------------------------------
// OUTLINE_CACHE_MAX lives in session-history.ts (unexported); the bound is
// ~2000 per the plan — the overflow test below sizes its fixture to exactly
// that value + 1.
const OUTLINE_CACHE_MAX = 2000;

describe("session-outline freshness cache", () => {
  let root: string;
  const sessionsDir = () => join(root, "sessions");

  function writeSession(name: string, text: string): string {
    const p = join(sessionsDir(), name);
    writeFileSync(p, JSON.stringify({ role: "user", content: text }) + "\n");
    return p;
  }

  beforeEach(() => {
    clearSessionOutlineCache();
    root = mkdtempSync(join(tmpdir(), "lc-outline-cache-"));
    mkdirSync(sessionsDir(), { recursive: true });
    fsMockState.readFileSyncCalls = 0;
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    clearSessionOutlineCache();
  });

  it("skips re-parse on the second discoverSessions() call", () => {
    writeSession("a.jsonl", "alpha");
    const first = discoverSessions(root);
    expect(first).toHaveLength(1);
    const afterFirst = fsMockState.readFileSyncCalls;
    expect(afterFirst).toBeGreaterThanOrEqual(1);

    const second = discoverSessions(root);
    // No additional file reads on hit, and the SAME outline object is
    // reused (all in-repo consumers treat outlines as read-only).
    expect(fsMockState.readFileSyncCalls).toBe(afterFirst);
    expect(second[0]).toBe(first[0]);
  });

  it("invalidates when the file changes (freshness key: mtime/size)", () => {
    const a = writeSession("a.jsonl", "alpha");
    const first = discoverSessions(root);
    expect(first[0].turns[0].text).toBe("alpha");
    const afterFirst = fsMockState.readFileSyncCalls;

    // New content changes both size and mtime -> fresh key -> re-parse.
    writeFileSync(a, JSON.stringify({ role: "user", content: "beta" }) + "\n");
    const second = discoverSessions(root);
    expect(fsMockState.readFileSyncCalls).toBeGreaterThan(afterFirst);
    expect(second[0].turns[0].text).toBe("beta");
  });

  it("shares the cache across the sync and async discovery paths", async () => {
    writeSession("a.jsonl", "alpha");
    const sync = discoverSessions(root);
    const afterSync = fsMockState.readFileSyncCalls;

    const asy = await discoverSessionsAsync(root);
    expect(fsMockState.readFileSyncCalls).toBe(afterSync);
    expect(asy[0]).toBe(sync[0]);
  });

  it("bounds the cache at OUTLINE_CACHE_MAX (single LRU eviction, not a full clear)", () => {
    for (let i = 0; i < OUTLINE_CACHE_MAX + 1; i++) {
      writeSession(`s${String(i).padStart(4, "0")}.jsonl`, `c${i}`);
    }
    const first = discoverSessions(root);
    expect(first).toHaveLength(OUTLINE_CACHE_MAX + 1);
    const afterFirst = fsMockState.readFileSyncCalls;

    // The (MAX+1)-th insertion evicted only the single least-recently-used
    // entry — the store is still FULL (no full clear), not empty.
    expect(__getOutlineCacheStore().size).toBe(OUTLINE_CACHE_MAX);

    // The next call re-reads at least the evicted file (this fixture's walk
    // order matches the eviction order, which exercises an exactly-full LRU
    // to its limit); the eviction-count bound is asserted via the store
    // size above and the dedicated unit test below.
    const second = discoverSessions(root);
    expect(second).toHaveLength(OUTLINE_CACHE_MAX + 1);
    expect(fsMockState.readFileSyncCalls).toBeGreaterThan(afterFirst);
  });

  it("overflow evicts the single least-recently-used entry, not the whole cache", () => {
    const store = __getOutlineCacheStore();
    const make = (n: number): SessionOutline => ({
      id: `s-${n}`,
      path: `s-${String(n).padStart(4, "0")}`,
      turns: [],
    });
    // Seed the shared store to exactly OUTLINE_CACHE_MAX entries. Map
    // insertion order == recency order: s-0000 is the least-recently-used.
    for (let i = 0; i < OUTLINE_CACHE_MAX; i++) {
      store.set(`s-${String(i).padStart(4, "0")}`, {
        key: "k",
        outline: make(i),
      });
    }
    expect(store.size).toBe(OUTLINE_CACHE_MAX);

    // A hit on the OLDEST entry refreshes its recency (the touch hook
    // performs the same delete+re-insert as the sync/async hit paths) →
    // s-0001 is now the least-recently-used.
    expect(__touchOutlineCacheEntry("s-0000")).toBe(true);

    // Overflow: one more NEW path at full capacity.
    __outlineCachePutForTests("s-2000", "k", make(2000));

    expect(store.size).toBe(OUTLINE_CACHE_MAX); // evicted one, not a full clear
    expect(store.has("s-2000")).toBe(true); // the new entry
    expect(store.has("s-0000")).toBe(true); // the touched survivor
    expect(store.has("s-0001")).toBe(false); // the untouched LRU victim
    expect(store.has("s-0002")).toBe(true); // everything else survived
    expect(store.has("s-1999")).toBe(true);
  });

  it("re-put (file changed → new freshness key) moves the entry to most-recent, not an in-place update", () => {
    const store = __getOutlineCacheStore();
    const make = (n: number): SessionOutline => ({
      id: `s-${n}`,
      path: `s-${String(n).padStart(4, "0")}`,
      turns: [],
    });
    // Seed to exactly OUTLINE_CACHE_MAX: s-0000 is the
    // least-recently-used.
    for (let i = 0; i < OUTLINE_CACHE_MAX; i++) {
      store.set(`s-${String(i).padStart(4, "0")}`, {
        key: "k",
        outline: make(i),
      });
    }
    // s-0000's file is modified and re-parsed → cachePut with a NEW
    // freshness key. A plain Map.set would keep the entry at its old
    // (least-recent) position; the re-put must move it to most-recent.
    __outlineCachePutForTests("s-0000", "k-changed", make(0));
    expect(store.size).toBe(OUTLINE_CACHE_MAX);
    expect([...store.keys()][store.size - 1]).toBe("s-0000"); // most-recent

    // Overflow: one more NEW path evicts the least-recently-used —
    // s-0001, NOT the just-re-parsed s-0000.
    __outlineCachePutForTests("s-2000", "k", make(2000));
    expect(store.size).toBe(OUTLINE_CACHE_MAX);
    expect(store.has("s-0000")).toBe(true); // re-put survivor
    expect(store.has("s-0001")).toBe(false); // the LRU victim
    expect(store.has("s-2000")).toBe(true); // the new entry
  });

  it("a cache hit refreshes recency: touched entry moves to most-recent position", () => {
    const store = __getOutlineCacheStore();
    const make = (p: string): SessionOutline => ({ id: p, path: p, turns: [] });
    store.set("a", { key: "k", outline: make("a") });
    store.set("b", { key: "k", outline: make("b") });
    store.set("c", { key: "k", outline: make("c") });

    // Refresh "a" (oldest) the way a valid hit does: Map iteration order is
    // insertion order, so the delete+re-insert moves it to the end
    // (most-recent) — the mechanic the LRU eviction above relies on.
    expect(__touchOutlineCacheEntry("a")).toBe(true);
    expect([...store.keys()]).toEqual(["b", "c", "a"]);

    // A missing path is a no-op.
    expect(__touchOutlineCacheEntry("missing")).toBe(false);
    expect([...store.keys()]).toEqual(["b", "c", "a"]);
  });

  it("clearSessionOutlineCache() forces a re-parse", () => {
    writeSession("a.jsonl", "alpha");
    discoverSessions(root);
    const afterFirst = fsMockState.readFileSyncCalls;

    clearSessionOutlineCache();
    discoverSessions(root);
    expect(fsMockState.readFileSyncCalls).toBeGreaterThan(afterFirst);
  });
});

// ---------------------------------------------------------------------------
// Cross-instance dedup (Lever 5): the outline cache lives on globalThis
// (__littleCoderSessionOutlineCache) so EVERY jiti module instance of
// session-history.ts (breadcrumbs, reflect-skills, costs) shares one store.
// A "second instance" is simulated by seeding the shared store directly;
// the cache-hit path must honor the seed — no re-parse, and the seeded
// outline object is what consumers get back.
// ---------------------------------------------------------------------------
const OUTLINE_CACHE_GLOBAL_KEY = "__littleCoderSessionOutlineCache";

describe("session outline cache: globalThis cross-instance dedup", () => {
  let root: string;

  beforeEach(() => {
    clearSessionOutlineCache();
    root = mkdtempSync(join(tmpdir(), "lc-session-history-global-"));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    delete (globalThis as Record<string, unknown>)[OUTLINE_CACHE_GLOBAL_KEY];
  });

  it("__getOutlineCacheStore() is the same object as globalThis.__littleCoderSessionOutlineCache", () => {
    const store = __getOutlineCacheStore();
    expect(store).toBeInstanceOf(Map);
    expect(
      (globalThis as Record<string, unknown>)[OUTLINE_CACHE_GLOBAL_KEY],
    ).toBe(store);
  });

  it("an entry pre-seeded into the globalThis store is honored: no re-parse, seeded object returned", () => {
    const sessionsDir = join(root, "sessions");
    mkdirSync(sessionsDir, { recursive: true });
    const path = join(sessionsDir, "seeded.jsonl");
    // A real, parseable session file so its freshness key is non-null.
    writeFileSync(
      path,
      JSON.stringify({
        timestamp: "2026-01-02T00:00:00Z",
        cwd: "/repo/a",
        role: "user",
        content: "seeded session",
      }) + "\n",
    );
    const real = parseSessionFile(path)!;
    expect(real).toBeDefined();

    // Simulate a DIFFERENT module instance (another extension's jiti copy
    // of session-history.ts) that already parsed this same file: seed the
    // shared store with ITS outline object.
    const key = fileFreshnessKey(path);
    expect(key).not.toBeNull();
    const seed: SessionOutline = { ...real, turns: [...real.turns] };
    const g = globalThis as Record<string, unknown>;
    const store = (g[OUTLINE_CACHE_GLOBAL_KEY] ??= new Map()) as Map<
      string,
      { key: string; outline: SessionOutline }
    >;
    store.set(path, { key: key as string, outline: seed });

    const before = fsMockState.readFileSyncCalls;
    const found = discoverSessions(root);
    // Cache hit: the file's JSONL was NOT re-read by the discover pass.
    expect(fsMockState.readFileSyncCalls).toBe(before);
    const hit = found.find((s) => s.path === path);
    expect(hit).toBeDefined();
    // The hit path returned the OTHER instance's outline object.
    expect(hit!.turns).toBe(seed.turns);
  });

  it("discoverSessions() populates the globalThis store (visible to any instance)", () => {
    const sessionsDir = join(root, "sessions");
    mkdirSync(sessionsDir, { recursive: true });
    const path = join(sessionsDir, "a.jsonl");
    writeFileSync(
      path,
      JSON.stringify({
        timestamp: "2026-01-02T00:00:00Z",
        cwd: "/repo/a",
        role: "user",
        content: "first parse",
      }) + "\n",
    );

    discoverSessions(root);

    const store = __getOutlineCacheStore();
    expect(store.has(path)).toBe(true);
    // And it's the SAME store object on globalThis (one store, all instances).
    expect(
      (globalThis as Record<string, unknown>)[OUTLINE_CACHE_GLOBAL_KEY],
    ).toBe(store);
  });
});
