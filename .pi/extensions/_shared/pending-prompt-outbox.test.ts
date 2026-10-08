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
  pendingPromptStatePath,
  PENDING_PROMPT_STATE_FILE,
  PENDING_PROMPT_TTL_MS,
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
    expect(entries[0].id).toBe((res as { id: string }).id);
    expect(typeof entries[0].submittedAt).toBe("string");
  });

  it("stores null sessionFile for in-memory sessions", async () => {
    const res = await recordPendingPrompt({ prompt: "hi", sessionFile: null });
    expect(res.ok).toBe(true);
    expect(readRaw().entries[0].sessionFile).toBeNull();
  });

  it("a re-record for the same pid REPLACES the stale entry", async () => {
    const a = await recordPendingPrompt({ prompt: "first" });
    expect(a.ok).toBe(true);
    const b = await recordPendingPrompt({ prompt: "second" });
    expect(b.ok).toBe(true);
    const entries = readRaw().entries;
    expect(entries).toHaveLength(1);
    expect(entries[0].prompt).toBe("second");
    expect(entries[0].id).toBe((b as { id: string }).id);
  });

  it("returns {ok:false} WITHOUT clobbering a malformed state file", async () => {
    writeFileSync(pendingPromptStatePath(), "{not json");
    const res = await recordPendingPrompt({ prompt: "after corruption" });
    expect(res).toEqual({ ok: false });
    // no clobber (same fail-safe as the settings writer) — the file is
    // left for the operator; the run proceeds without the affordance
    expect(readFileSync(pendingPromptStatePath(), "utf-8")).toBe("{not json");
  });
});

describe("clearPendingPrompt", () => {
  it("removes only the matching id (no-op write when unknown)", async () => {
    const a = await recordPendingPrompt({ prompt: "a" });
    const b = await recordPendingPrompt({ prompt: "b" });
    await clearPendingPrompt((a as { id: string }).id);
    const remaining = readRaw().entries;
    expect(remaining).toHaveLength(1);
    expect(remaining[0].prompt).toBe("b");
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
});

describe("reapPendingPrompts (TTL + liveness)", () => {
  it("keeps live-pid entries regardless of age", () => {
    const old = new Date(Date.now() - PENDING_PROMPT_TTL_MS * 2).toISOString();
    const out = reapPendingPrompts([
      {
        id: "x",
        pid: process.pid,
        prompt: "old but live",
        sessionFile: null,
        submittedAt: old,
      },
    ]);
    expect(out).toHaveLength(1);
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
    expect(entries[0].prompt).toBe("new");
  });

  it("exposes the state file name", () => {
    expect(PENDING_PROMPT_STATE_FILE).toBe("little-coder-pending-prompts.json");
  });
});
