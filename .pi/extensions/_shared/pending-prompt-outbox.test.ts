import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  recordPendingPrompt,
  clearPendingPrompt,
  listPendingPrompts,
  lostPendingPrompts,
  reapPendingPrompts,
  isPendingPromptOwnerGone,
  listPendingPromptsAsync,
  lostPendingPromptsAsync,
  reapPendingPromptsAsync,
  isPendingPromptOwnerGoneAsync,
  pendingPromptStatePath,
  PENDING_PROMPT_STATE_FILE,
  PENDING_PROMPT_TTL_MS,
  PENDING_PROMPT_PREVIEW_CHARS,
} from "./pending-prompt-outbox.mjs";

const tmpRoots: string[] = [];
const prevAgentDir = process.env.PI_CODING_AGENT_DIR;

function mkTmp(name: string): string {
  const p = mkdtempSync(join(tmpdir(), `lc-outbox-${name}-`));
  tmpRoots.push(p);
  return p;
}

function readRaw(): { entries: unknown[] } {
  return JSON.parse(readFileSync(pendingPromptStatePath(), "utf-8"));
}

/** Find a pid that is (almost certainly) dead: spawn a node child and wait. */
function getDeadPid(): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 50)"], {
      stdio: "ignore",
    });
    child.on("exit", () => resolve(child.pid as number));
  });
}

/** A valid entry whose live pid is RECYCLED: holder (this test process)
 *  demonstrably started 24 h after the recorded `submittedAt`. */
function recycledEntry(overrides: Record<string, unknown> = {}) {
  return {
    id: "recycled-1",
    pid: process.pid, // live — but the holder predates nothing 24 h old
    prompt: "recycled-pid prompt",
    sessionFile: "/tmp/s.jsonl",
    submittedAt: new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString(),
    ...overrides,
  };
}

beforeEach(() => {
  process.env.PI_CODING_AGENT_DIR = mkTmp("agent");
});

afterEach(() => {
  if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
  for (const p of tmpRoots.splice(0))
    rmSync(p, { recursive: true, force: true });
});

describe("recordPendingPrompt", () => {
  it("writes an entry with this process's pid and the given fields", async () => {
    const res = await recordPendingPrompt({
      prompt: "fix the build",
      sessionFile: "/tmp/sess.jsonl",
    });
    expect(res.ok).toBe(true);
    const entries = readRaw().entries;
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      pid: process.pid,
      prompt: "fix the build",
      sessionFile: "/tmp/sess.jsonl",
    });
    expect((entries[0] as any).id).toBe((res as { id: string }).id);
    expect(typeof (entries[0] as any).submittedAt).toBe("string");
  });

  it("stores null sessionFile for in-memory sessions", async () => {
    const res = await recordPendingPrompt({ prompt: "hi", sessionFile: null });
    expect(res.ok).toBe(true);
    expect((readRaw().entries[0] as any).sessionFile).toBeNull();
  });

  it("a re-record for the same pid REPLACES the stale entry", async () => {
    const a = await recordPendingPrompt({ prompt: "first" });
    expect(a.ok).toBe(true);
    const b = await recordPendingPrompt({ prompt: "second" });
    expect(b.ok).toBe(true);
    const entries = readRaw().entries;
    expect(entries).toHaveLength(1);
    expect((entries[0] as any).prompt).toBe("second");
    expect((entries[0] as any).id).toBe((b as { id: string }).id);
  });

  it("repairs a malformed state file and records the prompt", async () => {
    writeFileSync(pendingPromptStatePath(), "{not json");
    const res = await recordPendingPrompt({ prompt: "after corruption" });
    expect(res.ok).toBe(true);
    const entries = readRaw().entries;
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ prompt: "after corruption" });
  });
});

describe("clearPendingPrompt", () => {
  it("repairs a truncated outbox without losing a live prompt", async () => {
    const now = new Date().toISOString();
    const entries = [
      {
        id: "remove-me",
        pid: process.pid,
        prompt: "remove",
        sessionFile: null,
        submittedAt: now,
      },
      {
        id: "keep-me",
        pid: process.pid,
        prompt: "keep this live prompt",
        sessionFile: null,
        submittedAt: now,
      },
    ];
    const raw = JSON.stringify({ entries }, null, 2);
    writeFileSync(pendingPromptStatePath(), raw.slice(0, -1));

    await clearPendingPrompt("remove-me");
    const saved = readRaw().entries;
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({
      id: "keep-me",
      prompt: "keep this live prompt",
    });
  });

  it("removes only the matching id (no-op write when unknown)", async () => {
    const a = await recordPendingPrompt({ prompt: "a" });
    const b = await recordPendingPrompt({ prompt: "b" });
    await clearPendingPrompt((a as { id: string }).id);
    const remaining = readRaw().entries;
    expect(remaining).toHaveLength(1);
    expect((remaining[0] as any).prompt).toBe("b");
    // unknown id: no throw, file untouched
    await clearPendingPrompt((b as { id: string }).id);
    await clearPendingPrompt("no-such-id");
    await clearPendingPrompt(null);
    expect(readRaw().entries).toHaveLength(0);
  });
});

describe("listPendingPrompts / lostPendingPrompts", () => {
  it("returns [] for a missing or malformed file", () => {
    expect(listPendingPrompts()).toEqual([]);
    writeFileSync(pendingPromptStatePath(), "{not json");
    expect(listPendingPrompts()).toEqual([]);
  });

  it("lists live-pid entries; lostPendingPrompts filters to dead pids", async () => {
    const a = await recordPendingPrompt({ prompt: "live" });
    expect(a.ok).toBe(true);
    const deadPid = await getDeadPid();
    const path = pendingPromptStatePath();
    const doc = readRaw();
    doc.entries.push({
      id: "dead-1",
      pid: deadPid,
      prompt: "lost prompt",
      sessionFile: "/tmp/s.jsonl",
      submittedAt: new Date().toISOString(),
    });
    writeFileSync(path, JSON.stringify(doc));

    expect(listPendingPrompts()).toHaveLength(2);
    const lost = lostPendingPrompts();
    expect(lost).toHaveLength(1);
    expect(lost[0].prompt).toBe("lost prompt");
    expect(lost[0].pid).toBe(deadPid);
  });

  it("treats a recycled pid (holder started after the entry was recorded) as lost", () => {
    const path = pendingPromptStatePath();
    writeFileSync(path, JSON.stringify({ entries: [recycledEntry()] }));
    expect(listPendingPrompts()).toHaveLength(1);
    const lost = lostPendingPrompts();
    expect(lost).toHaveLength(1);
    expect(lost[0].id).toBe("recycled-1");
  });
});

describe("async twins (non-blocking verdict)", () => {
  it("lostPendingPromptsAsync == lostPendingPrompts: dead + recycled lost, live-owner kept but not lost", async () => {
    const deadPid = await getDeadPid();
    const path = pendingPromptStatePath();
    writeFileSync(
      path,
      JSON.stringify({
        entries: [
          recycledEntry(),
          {
            id: "dead-1",
            pid: deadPid,
            prompt: "lost prompt",
            sessionFile: "/tmp/s.jsonl",
            submittedAt: new Date().toISOString(),
          },
          {
            id: "live-1",
            pid: process.pid,
            prompt: "in flight",
            sessionFile: null,
            submittedAt: new Date().toISOString(),
          },
        ],
      }),
    );

    const lostAsync = await lostPendingPromptsAsync();
    const lostSync = lostPendingPrompts();
    expect(lostAsync.map((e) => e.id).sort()).toEqual(["dead-1", "recycled-1"]);
    // One rule, two verdict paths — the sync and async verdicts agree.
    expect(lostSync.map((e) => e.id).sort()).toEqual(
      lostAsync.map((e) => e.id).sort(),
    );
    // The live in-flight owner's entry is kept (not reaped) but NOT lost.
    const kept = await listPendingPromptsAsync();
    expect(kept.map((e) => e.id).sort()).toEqual([
      "dead-1",
      "live-1",
      "recycled-1",
    ]);
  });

  it("reapPendingPromptsAsync reaps recycled entries past the TTL (same as sync)", async () => {
    const stale = new Date(
      Date.now() - PENDING_PROMPT_TTL_MS - 1000,
    ).toISOString();
    const out = await reapPendingPromptsAsync([
      recycledEntry({ id: "young" }),
      recycledEntry({ id: "old", submittedAt: stale }),
    ]);
    expect(out.map((e) => e.id)).toEqual(["young"]);
  });

  it("isPendingPromptOwnerGoneAsync matches the sync rule (dead / recycled / in-flight)", async () => {
    const deadPid = await getDeadPid();
    const fresh = new Date().toISOString();
    const base = { id: "x", prompt: "p", sessionFile: null };
    expect(
      await isPendingPromptOwnerGoneAsync({
        ...base,
        pid: deadPid,
        submittedAt: fresh,
      }),
    ).toBe(true); // dead — no probe needed
    expect(
      await isPendingPromptOwnerGoneAsync({
        ...base,
        pid: process.pid,
        submittedAt: recycledEntry().submittedAt,
      }),
    ).toBe(true); // recycled — holder demonstrably younger
    expect(
      await isPendingPromptOwnerGoneAsync({
        ...base,
        pid: process.pid,
        submittedAt: fresh,
      }),
    ).toBe(false); // in-flight (within the tolerance window)
  });

  it("the locked reaper (async mutate under the lock) reaps recycled+stale on record", async () => {
    const deadPid = await getDeadPid();
    const stale = new Date(
      Date.now() - PENDING_PROMPT_TTL_MS - 1000,
    ).toISOString();
    const fresh = new Date().toISOString();
    writeFileSync(
      pendingPromptStatePath(),
      JSON.stringify({
        entries: [
          // recycled holder + past TTL → reaped by the async verdict
          recycledEntry({ id: "recycled-junk", submittedAt: stale }),
          // dead + past TTL → reaped (the sync-covered rule, same pass)
          {
            id: "dead-junk",
            pid: deadPid,
            prompt: "junk",
            sessionFile: null,
            submittedAt: stale,
          },
          // dead but fresh → kept
          {
            id: "dead-fresh",
            pid: deadPid,
            prompt: "kept",
            sessionFile: null,
            submittedAt: fresh,
          },
        ],
      }),
    );
    const res = await recordPendingPrompt({ prompt: "new" });
    expect(res.ok).toBe(true);
    const ids = readRaw()
      .entries.map((e) => (e as any).id)
      .sort();
    expect(ids).toEqual(["dead-fresh", (res as { id: string }).id].sort());
  });
});

describe("isPendingPromptOwnerGone", () => {
  it("dead pid → gone; live in-flight owner → not gone", async () => {
    const deadPid = await getDeadPid();
    expect(
      isPendingPromptOwnerGone({
        id: "a",
        pid: deadPid,
        prompt: "p",
        sessionFile: null,
        submittedAt: new Date().toISOString(),
      }),
    ).toBe(true);
    expect(
      isPendingPromptOwnerGone({
        id: "b",
        pid: process.pid,
        prompt: "p",
        sessionFile: null,
        submittedAt: new Date().toISOString(), // just recorded — in flight
      }),
    ).toBe(false);
  });

  it("recycled pid (holder demonstrably younger than the entry) → gone", () => {
    expect(isPendingPromptOwnerGone(recycledEntry())).toBe(true);
  });
});

describe("reapPendingPrompts (TTL + liveness)", () => {
  it("reaps a live-owner entry past the TTL (unconditional TTL — Bug L-1)", () => {
    // Former semantics kept live-owner entries forever ("the owner
    // necessarily predates its own entry") — which let the
    // tolerance-window ghost case (pid recycled within ~5 s of submission
    // keeps the owner-gone verdict false forever) pin a stale entry in
    // the state file permanently. The queue wait is bounded
    // (MAX_QUEUE_WAIT_MS = 1 h, no wait-forever mode), so a 7-day-old
    // "in-flight" entry is abandoned by definition and the TTL applies
    // regardless of the owner verdict.
    const stale = new Date(
      Date.now() - PENDING_PROMPT_TTL_MS - 1000,
    ).toISOString();
    const out = reapPendingPrompts([
      {
        id: "stale-live",
        pid: process.pid,
        prompt: "live owner",
        sessionFile: null,
        submittedAt: stale,
      },
      // Not yet stale (submittedAt in the future) → the TTL does not
      // apply → kept.
      {
        id: "not-stale-yet",
        pid: process.pid,
        prompt: "fresh",
        sessionFile: null,
        submittedAt: new Date(
          Date.now() + PENDING_PROMPT_TTL_MS * 2,
        ).toISOString(),
      },
    ]);
    expect(out.map((e) => e.id)).toEqual(["not-stale-yet"]);
  });

  it("a recycled pid past the TTL is reaped (a reused pid must not pin the entry forever)", () => {
    // 24 h old: inside the 7 d recovery window → kept even though the pid
    // is demonstrably recycled.
    const young = reapPendingPrompts([recycledEntry({ id: "young" })]);
    expect(young).toHaveLength(1);
    // OLDER than the TTL: gone-owner + stale → reaped.
    const stale = new Date(
      Date.now() - PENDING_PROMPT_TTL_MS - 1000,
    ).toISOString();
    const old = reapPendingPrompts([
      recycledEntry({ id: "old", submittedAt: stale }),
    ]);
    expect(old).toHaveLength(0);
  });

  it("drops dead-pid entries older than the TTL", async () => {
    const deadPid = await getDeadPid();
    const fresh = new Date().toISOString();
    const stale = new Date(
      Date.now() - PENDING_PROMPT_TTL_MS - 1000,
    ).toISOString();
    const out = reapPendingPrompts([
      {
        id: "a",
        pid: deadPid,
        prompt: "stale",
        sessionFile: null,
        submittedAt: stale,
      },
      {
        id: "b",
        pid: deadPid,
        prompt: "fresh",
        sessionFile: null,
        submittedAt: fresh,
      },
    ]);
    expect(out).toHaveLength(1);
    expect(out[0].id).toBe("b");
  });

  it("drops malformed entries (missing id / bad pid / non-string prompt)", () => {
    const out = reapPendingPrompts([
      null,
      "garbage",
      {
        id: "a",
        pid: process.pid,
        prompt: 42,
        sessionFile: null,
        submittedAt: "x",
      },
      {
        id: "",
        pid: process.pid,
        prompt: "s",
        sessionFile: null,
        submittedAt: "x",
      },
      { id: "b", pid: "123", prompt: "s", sessionFile: null, submittedAt: "x" },
      { id: "c", pid: process.pid, prompt: "s" }, // missing submittedAt
      {
        id: "d",
        pid: process.pid,
        prompt: "ok",
        sessionFile: null,
        submittedAt: new Date().toISOString(),
      },
    ]);
    expect(out).toHaveLength(1);
    expect(out[0].id).toBe("d");
  });

  it("the locked RMW reaper applies the same rule (record after dead+stale junk)", async () => {
    const deadPid = await getDeadPid();
    const stale = new Date(
      Date.now() - PENDING_PROMPT_TTL_MS - 1000,
    ).toISOString();
    writeFileSync(
      pendingPromptStatePath(),
      JSON.stringify({
        entries: [
          {
            id: "junk",
            pid: deadPid,
            prompt: "stale",
            sessionFile: null,
            submittedAt: stale,
          },
        ],
      }),
    );
    const res = await recordPendingPrompt({ prompt: "new" });
    expect(res.ok).toBe(true);
    const entries = readRaw().entries;
    expect(entries).toHaveLength(1);
    expect((entries[0] as any).prompt).toBe("new");
  });

  it("exposes the state file name", () => {
    expect(PENDING_PROMPT_STATE_FILE).toBe("little-coder-pending-prompts.json");
  });
});

describe("fleet prompt previews and outbox parse cache", () => {
  it("bounds an 8 MiB prompt and reuses the parsed preview", async () => {
    const huge = "x".repeat(8 * 1024 * 1024);
    writeFileSync(
      pendingPromptStatePath(),
      JSON.stringify({ entries: [recycledEntry({ prompt: huge })] }),
    );

    const first = await lostPendingPromptsAsync();
    expect(first).toHaveLength(1);
    expect(first[0].prompt).toHaveLength(PENDING_PROMPT_PREVIEW_CHARS);
    expect(JSON.stringify(first).length).toBeLessThan(16 * 1024);

    const syncHit = lostPendingPrompts();
    expect(syncHit[0]).toBe(first[0]); // sync/async instances share the cache
    const second = await lostPendingPromptsAsync();
    // A cache hit reuses the parsed entry object; JSON.parse would create a
    // fresh object graph on every call.
    expect(second[0]).toBe(first[0]);

    // TUI recovery opts into the complete durable payload.
    const full = await lostPendingPromptsAsync({ full: true });
    expect(full[0].prompt).toBe(huge);
  });

  it("invalidates the parsed cache after an external outbox rewrite", async () => {
    const path = pendingPromptStatePath();
    writeFileSync(
      path,
      JSON.stringify({ entries: [recycledEntry({ id: "before" })] }),
    );
    expect((await lostPendingPromptsAsync({ full: true }))[0].id).toBe(
      "before",
    );
    writeFileSync(
      path,
      JSON.stringify({ entries: [recycledEntry({ id: "after" })] }),
    );
    const after = await lostPendingPromptsAsync({ full: true });
    expect(after.map((e) => e.id)).toEqual(["after"]);
  });
});
