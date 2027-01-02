import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import extension from "../concurrency/index.ts";
import { createMockPi } from "./test-mock.ts";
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
  PENDING_PROMPT_MAX_ENTRIES,
  PENDING_PROMPT_MAX_BYTES,
  PENDING_PROMPT_MAX_PROMPT_BYTES,
} from "./pending-prompt-outbox.mjs";

const tmpRoots: string[] = [];
const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
const prevSubagent = process.env.LITTLE_CODER_SUBAGENT;
const prevDepth = process.env.PI_SUBAGENT_DEPTH;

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
  delete process.env.LITTLE_CODER_SUBAGENT;
  delete process.env.PI_SUBAGENT_DEPTH;
  process.env.PI_CODING_AGENT_DIR = mkTmp("agent");
});

afterEach(() => {
  if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
  if (prevSubagent === undefined) delete process.env.LITTLE_CODER_SUBAGENT;
  else process.env.LITTLE_CODER_SUBAGENT = prevSubagent;
  if (prevDepth === undefined) delete process.env.PI_SUBAGENT_DEPTH;
  else process.env.PI_SUBAGENT_DEPTH = prevDepth;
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

  it("preserves multiple queued prompts that share one pid", async () => {
    const a = await recordPendingPrompt({
      prompt: "first",
      requestId: "request-a",
    });
    const b = await recordPendingPrompt({
      prompt: "second",
      requestId: "request-b",
    });
    expect(a.ok).toBe(true);
    expect(b.ok).toBe(true);
    const entries = readRaw().entries;
    expect(entries).toHaveLength(2);
    expect(entries.map((entry) => (entry as any).prompt)).toEqual([
      "first",
      "second",
    ]);
    expect(new Set(entries.map((entry) => (entry as any).pid)).size).toBe(1);
  });

  it("replaces by request identity and keeps identical text for distinct requests", async () => {
    const first = await recordPendingPrompt({
      prompt: "same text",
      sessionFile: "/tmp/same.jsonl",
      requestId: "request-1",
    });
    const retry = await recordPendingPrompt({
      prompt: "same text",
      sessionFile: "/tmp/same.jsonl",
      requestId: "request-1",
    });
    expect(first.ok).toBe(true);
    expect(retry.ok).toBe(true);
    expect((retry as { id: string }).id).toBe((first as { id: string }).id);
    expect(readRaw().entries).toHaveLength(1);

    await recordPendingPrompt({
      prompt: "same text",
      sessionFile: "/tmp/same.jsonl",
      requestId: "request-2",
      id: "entry-2",
    });
    const entries = readRaw().entries;
    expect(entries).toHaveLength(2);
    expect(entries.map((entry) => (entry as any).requestId).sort()).toEqual([
      "request-1",
      "request-2",
    ]);
  });

  it("keeps a legacy persisted tombstone when a new request has the same text", async () => {
    const now = new Date().toISOString();
    writeFileSync(
      pendingPromptStatePath(),
      JSON.stringify({
        entries: [
          {
            id: "legacy-tombstone",
            pid: process.pid,
            prompt: "same text",
            sessionFile: "/tmp/same.jsonl",
            submittedAt: now,
            persisted: true,
            persistedAt: now,
          },
        ],
      }),
    );
    const result = await recordPendingPrompt({
      prompt: "same text",
      sessionFile: "/tmp/same.jsonl",
      requestId: "request-new",
    });
    expect(result.ok).toBe(true);
    expect(readRaw().entries.map((entry) => (entry as any).id)).toEqual([
      "legacy-tombstone",
      "request-new",
    ]);
    expect(listPendingPrompts().map((entry) => entry.id)).toEqual([
      "request-new",
    ]);
  });

  it("retains the legacy prompt/session replacement behavior", async () => {
    await recordPendingPrompt({ prompt: "first", sessionFile: "/tmp/s.jsonl" });
    await recordPendingPrompt({ prompt: "first", sessionFile: "/tmp/s.jsonl" });
    expect(readRaw().entries).toHaveLength(1);
    await recordPendingPrompt({
      prompt: "different",
      sessionFile: "/tmp/s.jsonl",
    });
    expect(readRaw().entries).toHaveLength(2);
  });

  it("keeps a matching legacy entry owned by another live pid", async () => {
    const other = spawn(
      process.execPath,
      ["-e", "setTimeout(() => {}, 60_000)"],
      { stdio: "ignore" },
    );
    try {
      await new Promise<void>((resolve, reject) => {
        other.once("spawn", resolve);
        other.once("error", reject);
      });
      const otherPid = other.pid;
      if (!otherPid) throw new Error("live child has no pid");
      const submittedAt = new Date().toISOString();
      const legacy = (id: string, pid: number) => ({
        id,
        pid,
        prompt: "same text",
        sessionFile: "/tmp/same.jsonl",
        submittedAt,
      });
      writeFileSync(
        pendingPromptStatePath(),
        JSON.stringify({
          entries: [
            legacy("legacy-current", process.pid),
            legacy("legacy-other", otherPid),
          ],
        }),
      );

      const res = await recordPendingPrompt({
        prompt: "same text",
        sessionFile: "/tmp/same.jsonl",
        requestId: "request-new",
      });
      expect(res.ok).toBe(true);
      expect(readRaw().entries.map((entry) => (entry as any).id)).toEqual([
        "legacy-other",
        "request-new",
      ]);

      // Legacy callers use the same fallback identity; it must also remain
      // owner-scoped rather than collapsing the other pid's record.
      const legacyRes = await recordPendingPrompt({
        prompt: "same text",
        sessionFile: "/tmp/same.jsonl",
      });
      expect(legacyRes.ok).toBe(true);
      expect(
        readRaw().entries.some((entry) => (entry as any).id === "legacy-other"),
      ).toBe(true);
    } finally {
      other.kill("SIGKILL");
      await new Promise<void>((resolve) => {
        if (other.exitCode !== null || other.signalCode !== null) resolve();
        else other.once("exit", () => resolve());
      });
    }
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

describe("durable outbox budgets", () => {
  const freshEntry = (id: string, prompt: string) => ({
    id,
    pid: process.pid,
    prompt,
    sessionFile: "/tmp/budget.jsonl",
    submittedAt: new Date().toISOString(),
  });

  it("fails explicitly when a zero entry budget drops the new waiter", async () => {
    writeFileSync(
      pendingPromptStatePath(),
      JSON.stringify({ entries: [], maxEntries: 0 }),
    );
    const result = await recordPendingPrompt({
      prompt: "no room",
      requestId: "zero-entry-budget",
    });
    expect(result).toEqual({ ok: false });
    expect(readRaw().entries).toEqual([]);
  });

  it("honors a zero prompt-byte budget with explicit truncation", async () => {
    writeFileSync(
      pendingPromptStatePath(),
      JSON.stringify({ entries: [], maxPromptBytes: 0 }),
    );
    const result = await recordPendingPrompt({
      prompt: "é",
      requestId: "zero-prompt-budget",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("zero prompt budget was not recorded");
    expect(result.overflowDetails?.truncatedPrompts).toBe(1);
    expect(readRaw().entries[0]).toMatchObject({
      prompt: "",
      promptTruncated: true,
    });
    expect((readRaw().entries[0] as any).promptHash).toBe(
      createHash("sha256").update("é", "utf8").digest("hex"),
    );
  });

  it("enforces a global entry cap and reports the oldest dropped waiter", async () => {
    writeFileSync(
      pendingPromptStatePath(),
      JSON.stringify({
        entries: [
          freshEntry("old", "old prompt"),
          freshEntry("middle", "middle prompt"),
        ],
        maxEntries: 2,
      }),
    );
    const res = await recordPendingPrompt({
      prompt: "new prompt",
      requestId: "new-request",
    });
    expect(res.ok).toBe(true);
    const doc = readRaw() as any;
    expect(doc.entries).toHaveLength(2);
    expect(doc.entries.at(-1).prompt).toBe("new prompt");
    expect(doc.maxEntries).toBe(2);
    expect(doc.overflow).toBe(true);
    expect(doc.overflowDetails.droppedEntries).toBeGreaterThanOrEqual(1);
    expect(doc.maxEntries).toBeLessThanOrEqual(PENDING_PROMPT_MAX_ENTRIES);
    expect(doc.maxBytes).toBeLessThanOrEqual(PENDING_PROMPT_MAX_BYTES);
    expect(doc.maxPromptBytes).toBeLessThanOrEqual(
      PENDING_PROMPT_MAX_PROMPT_BYTES,
    );
  });

  it("includes persisted tombstones in the durable entry budget", async () => {
    const now = new Date().toISOString();
    writeFileSync(
      pendingPromptStatePath(),
      JSON.stringify({
        entries: [
          { ...freshEntry("old-active", "old"), requestId: "old" },
          {
            ...freshEntry("old-tombstone", "delivered"),
            requestId: "done",
            persisted: true,
            persistedAt: now,
          },
        ],
        maxEntries: 2,
      }),
    );
    const result = await recordPendingPrompt({
      prompt: "new prompt",
      requestId: "new-request",
    });
    expect(result.ok).toBe(true);
    const doc = readRaw() as any;
    expect(doc.entries.map((entry: any) => entry.id)).toEqual([
      "old-active",
      "new-request",
    ]);
    expect(doc.overflowDetails.droppedEntries).toBeGreaterThan(0);
  });

  it("computes a legacy promptHash from the full prompt before truncation", async () => {
    const prompt = "é".repeat(100);
    writeFileSync(
      pendingPromptStatePath(),
      JSON.stringify({
        entries: [
          { ...freshEntry("legacy-truncated", prompt), requestId: "legacy" },
        ],
        maxPromptBytes: 10,
      }),
    );
    const result = await recordPendingPrompt({
      prompt: "new request",
      requestId: "new-request",
    });
    expect(result.ok).toBe(true);
    const saved = (readRaw() as any).entries.find(
      (entry: any) => entry.id === "legacy-truncated",
    );
    expect(saved.promptTruncated).toBe(true);
    expect(saved.promptHash).toBe(
      createHash("sha256").update(prompt, "utf8").digest("hex"),
    );
  });

  it("removes only incomplete trailing UTF-8 sequences at boundaries", async () => {
    let sequence = 0;
    const durablePrefix = async (prompt: string, maxBytes: number) => {
      writeFileSync(
        pendingPromptStatePath(),
        JSON.stringify({ entries: [], maxPromptBytes: maxBytes }),
      );
      const requestId = `utf8-boundary-${sequence++}`;
      const result = await recordPendingPrompt({
        prompt,
        requestId,
        sessionFile: null,
      });
      expect(result.ok).toBe(true);
      const saved = (readRaw() as any).entries.find(
        (entry: any) => entry.requestId === requestId,
      );
      expect(saved.promptTruncated).toBe(true);
      return saved.prompt as string;
    };
    const cases: Array<[string, number, string]> = [
      ["A中B", 1, "A"],
      ["A中B", 2, "A"],
      ["A中B", 3, "A"],
      ["A中B", 4, "A中"],
      ["A😀B", 4, "A"],
      ["A😀B", 5, "A😀"],
      ["\uFFFD中X", 3, "\uFFFD"],
      ["\uFFFD中X", 4, "\uFFFD"],
      ["\uFFFD中X", 5, "\uFFFD"],
      ["\uFFFD中X", 6, "\uFFFD中"],
      ["\uFFFD\uFFFDX", 5, "\uFFFD"],
      ["\uFFFD\uFFFDX", 6, "\uFFFD\uFFFD"],
    ];
    for (const [prompt, maxBytes, expected] of cases) {
      expect(await durablePrefix(prompt, maxBytes)).toBe(expected);
    }
  });

  it("overflow-plus-recovery preserves an evicted tombstone reservation", async () => {
    const deadPid = await getDeadPid();
    const dir = mkTmp("overflow-recovery");
    const sessionFile = join(dir, "current.jsonl");
    const text = "same text";
    const submittedAt = new Date(Date.now() - 2000).toISOString();
    const tombstone = {
      id: "request-1",
      requestId: "request-1",
      pid: deadPid,
      prompt: text,
      sessionFile,
      submittedAt,
      persisted: true,
      persistedAt: submittedAt,
    };
    const active = {
      id: "request-a",
      requestId: "request-a",
      pid: deadPid,
      prompt: text,
      sessionFile,
      submittedAt: new Date(Date.now() - 1000).toISOString(),
    };
    writeFileSync(
      pendingPromptStatePath(),
      JSON.stringify({ entries: [tombstone, active], maxEntries: 2 }),
    );

    // The third record evicts the tombstone under maxEntries=2, while the
    // active same-text request remains durable.
    const recorded = await recordPendingPrompt({
      prompt: "live sibling",
      sessionFile,
      requestId: "request-new",
      id: "request-new",
    });
    expect(recorded.ok).toBe(true);
    const overflowed = readRaw() as any;
    expect(overflowed.entries.map((entry: any) => entry.id)).toEqual([
      "request-a",
      "request-new",
    ]);
    expect(overflowed.reservations).toHaveLength(1);
    expect(overflowed.reservations[0]).toMatchObject({
      id: "request-1",
      prompt: "",
      persisted: true,
      promptHash: createHash("sha256").update(text, "utf8").digest("hex"),
    });
    const fleet = await lostPendingPromptsAsync();
    expect(fleet.some((entry) => entry.id === "request-1")).toBe(false);
    expect(fleet.some((entry) => entry.id === "request-a")).toBe(true);

    // Drive the REAL session-start recovery handler, not a mocked lost set.
    // The reservation consumes the one transcript occurrence; active request
    // A must therefore be restored instead of being marked persisted.
    const { pi, handlers } = createMockPi();
    extension(pi as never);
    const sessionStart = handlers.session_start[0] as (
      event: unknown,
      ctx: Record<string, unknown>,
    ) => Promise<unknown>;
    const shutdown = handlers.session_shutdown[0] as () => Promise<unknown>;
    const ctx = {
      hasUI: true,
      mode: "tui",
      ui: {
        notify: vi.fn(),
        setWorkingMessage: vi.fn(),
        getEditorText: vi.fn(() => ""),
        setEditorText: vi.fn(),
      },
      signal: undefined,
      isIdle: vi.fn(() => true),
      cwd: dir,
      sessionManager: {
        getSessionFile: vi.fn(() => sessionFile),
        getEntries: vi.fn(() => [
          {
            type: "message",
            message: {
              role: "user",
              content: [{ type: "text", text }],
            },
          },
        ]),
      },
    };
    try {
      await sessionStart({}, ctx);
      expect(ctx.ui.setEditorText).toHaveBeenCalledWith(text);
      const afterRecovery = readRaw() as any;
      expect(
        afterRecovery.entries.some((entry: any) => entry.id === "request-a"),
      ).toBe(false);
      expect(
        afterRecovery.reservations.some(
          (entry: any) => entry.id === "request-1",
        ),
      ).toBe(true);
    } finally {
      await shutdown();
    }
  });

  it("applies the tombstone TTL to metadata-only reservations", async () => {
    const fresh = new Date().toISOString();
    const stale = new Date(
      Date.now() - PENDING_PROMPT_TTL_MS - 1000,
    ).toISOString();
    const reservation = (id: string, at: string) => ({
      id,
      pid: process.pid,
      prompt: "",
      promptHash: "hash",
      sessionFile: null,
      submittedAt: at,
      persisted: true,
      persistedAt: at,
    });
    writeFileSync(
      pendingPromptStatePath(),
      JSON.stringify({
        entries: [],
        reservations: [
          reservation("stale", stale),
          reservation("fresh", fresh),
        ],
      }),
    );
    expect(
      (await lostPendingPromptsAsync({ full: true })).map((entry) => entry.id),
    ).toEqual(["fresh"]);
    expect(await lostPendingPromptsAsync()).toEqual([]);
  });

  it("bounds UTF-8 prompt payloads and the complete JSON document", async () => {
    writeFileSync(
      pendingPromptStatePath(),
      JSON.stringify({
        entries: [
          freshEntry("old-1", "x".repeat(1200)),
          freshEntry("old-2", "y".repeat(1200)),
        ],
        maxEntries: 10,
        maxBytes: 1000,
        maxPromptBytes: 180,
      }),
    );
    const res = await recordPendingPrompt({
      prompt: "中".repeat(300),
      requestId: "unicode-request",
    });
    expect(res.ok).toBe(true);
    const raw = readFileSync(pendingPromptStatePath(), "utf8");
    const doc = JSON.parse(raw) as any;
    expect(Buffer.byteLength(raw, "utf8")).toBeLessThanOrEqual(1000);
    expect(doc.overflow).toBe(true);
    expect(doc.overflowDetails.truncatedPrompts).toBeGreaterThan(0);
    const saved = doc.entries.find(
      (entry: any) => entry.requestId === "unicode-request",
    );
    expect(saved).toBeDefined();
    expect(saved.promptTruncated).toBe(true);
    expect(Buffer.byteLength(saved.prompt, "utf8")).toBeLessThanOrEqual(180);
    expect(saved.prompt).toContain("prompt truncated");
    expect(saved.prompt.endsWith("�")).toBe(false);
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

  it("persisted clear retains an identity tombstone but not a fleet waiter", async () => {
    const older = await recordPendingPrompt({
      prompt: "same text",
      sessionFile: "/tmp/same.jsonl",
      requestId: "request-1",
    });
    const newer = await recordPendingPrompt({
      prompt: "same text",
      sessionFile: "/tmp/same.jsonl",
      requestId: "request-2",
    });
    if (!older.ok || !newer.ok) throw new Error("record failed");

    await clearPendingPrompt(older.id, { persisted: true });
    const raw = readRaw() as any;
    const tombstone = raw.entries.find((entry: any) => entry.id === older.id);
    expect(tombstone).toMatchObject({
      requestId: "request-1",
      prompt: "same text",
      persisted: true,
    });
    expect(typeof tombstone.persistedAt).toBe("string");
    // Make the tombstone dead-owner too: the default fleet lost set must not
    // expose it merely because its original process has exited.
    const deadPid = await getDeadPid();
    raw.entries.find((entry: any) => entry.id === older.id).pid = deadPid;
    writeFileSync(pendingPromptStatePath(), JSON.stringify(raw));
    // Active waiter APIs and the fleet lost set never expose tombstones.
    expect(listPendingPrompts().map((entry) => entry.id)).toEqual([newer.id]);
    expect(lostPendingPrompts()).toEqual([]);
    expect(await lostPendingPromptsAsync()).toEqual([]);
    // The full recovery view carries the tombstone for occurrence reservation.
    expect(
      (await lostPendingPromptsAsync({ full: true })).map((entry) => entry.id),
    ).toEqual([older.id]);

    // A later ordinary clear removes the newer waiter but cannot erase the
    // older request's durable occurrence accounting.
    await clearPendingPrompt(newer.id);
    expect(readRaw().entries).toHaveLength(1);
    expect((readRaw().entries[0] as any).persisted).toBe(true);
  });

  it("a persisted retry is idempotent and cannot resurrect its waiter", async () => {
    const recorded = await recordPendingPrompt({
      prompt: "same text",
      requestId: "request-1",
    });
    if (!recorded.ok) throw new Error("record failed");
    await clearPendingPrompt(recorded.id, { persisted: true });
    const retry = await recordPendingPrompt({
      prompt: "same text",
      requestId: "request-1",
    });
    expect(retry).toMatchObject({ ok: true, id: recorded.id });
    expect(readRaw().entries).toHaveLength(1);
    expect((readRaw().entries[0] as any).persisted).toBe(true);
    expect(listPendingPrompts()).toEqual([]);
  });

  it("tombstones use the persisted timestamp for their bounded TTL", () => {
    const stale = new Date(
      Date.now() - PENDING_PROMPT_TTL_MS - 1000,
    ).toISOString();
    const fresh = new Date().toISOString();
    const tombstone = {
      id: "tombstone",
      pid: process.pid,
      prompt: "delivered",
      sessionFile: null,
      submittedAt: stale,
      persisted: true,
      persistedAt: fresh,
    };
    expect(reapPendingPrompts([tombstone])).toHaveLength(1);
    expect(reapPendingPrompts([{ ...tombstone, persistedAt: stale }])).toEqual(
      [],
    );
  });
});

describe("listPendingPrompts / lostPendingPrompts", () => {
  it("returns [] for a missing or malformed file", () => {
    expect(listPendingPrompts()).toEqual([]);
    writeFileSync(pendingPromptStatePath(), "{not json");
    expect(listPendingPrompts()).toEqual([]);
  });

  it("caches a malformed snapshot until an external rewrite", () => {
    writeFileSync(pendingPromptStatePath(), "{not json");
    const parseSpy = vi.spyOn(JSON, "parse");
    try {
      expect(listPendingPrompts()).toEqual([]);
      const calls = parseSpy.mock.calls.length;
      expect(listPendingPrompts()).toEqual([]);
      expect(parseSpy.mock.calls.length).toBe(calls);
    } finally {
      parseSpy.mockRestore();
    }
    writeFileSync(
      pendingPromptStatePath(),
      JSON.stringify({ entries: [recycledEntry({ id: "fresh" })] }),
    );
    expect(listPendingPrompts().map((entry) => entry.id)).toEqual(["fresh"]);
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

    // TUI recovery opts into the complete durable payload. The preview parse
    // retained the bounded complete graph too, so this full-request cache
    // miss must not parse the 8 MiB JSON a second time.
    const parseSpy = vi.spyOn(JSON, "parse");
    try {
      const full = await lostPendingPromptsAsync({ full: true });
      expect(full[0].prompt).toBe(huge);
      const fullAgain = await lostPendingPromptsAsync({ full: true });
      expect(fullAgain[0]).toBe(full[0]);
      expect(parseSpy).not.toHaveBeenCalled();
    } finally {
      parseSpy.mockRestore();
    }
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
