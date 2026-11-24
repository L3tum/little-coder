import { describe, expect, it, vi } from "vitest";
import {
  reapPendingPrompts,
  reapPendingPromptsAsync,
  PENDING_PROMPT_TTL_MS,
} from "./pending-prompt-outbox.mjs";

// Bug L-1 ghost-case regression: a pid recycled WITHIN the probe's
// PID_START_TOLERANCE_MS of submission keeps `holder age − entry age`
// inside the tolerance forever, so pidStartedAfter returns false
// PERMANENTLY (the verdict is time-invariant — the entry never "ages in"
// to gone-owner). Under the old gone-gated TTL such an entry was never
// reaped: the prompt was lost AND the stale entry pinned the state file
// forever. The TTL now reaps past-TTL entries regardless of the owner
// verdict.
//
// The real probe cannot produce "verdict false + past TTL" in a fresh
// test process (this process demonstrably started seconds ago, so any
// past submittedAt makes the verdict true), so concurrency.mjs is mocked
// to force the ghost verdict deterministically: pid = this process (live)
// + pidStartedAfter* := false ⇒ isPendingPromptOwnerGone = false.
vi.mock("./concurrency.mjs", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    pidStartedAfter: () => false, // ghost verdict: "looks like the owner"
    pidStartedAfterAsync: async () => false,
  };
});

function ghostEntry(overrides: Record<string, unknown> = {}) {
  return {
    id: "ghost-1",
    pid: process.pid, // live
    prompt: "tolerance-window ghost",
    sessionFile: "/tmp/s.jsonl",
    submittedAt: new Date(
      Date.now() - PENDING_PROMPT_TTL_MS - 1000,
    ).toISOString(),
    ...overrides,
  };
}

describe("Bug L-1: tolerance-window ghost entries age out via the unconditional TTL", () => {
  it("reapPendingPrompts reaps a past-TTL entry whose owner verdict is false", () => {
    // Old semantics (gone-gated TTL): kept forever. New semantics: reaped.
    const out = reapPendingPrompts([ghostEntry()]);
    expect(out).toHaveLength(0);
  });

  it("reapPendingPromptsAsync agrees (the locked-reaper path)", async () => {
    const out = await reapPendingPromptsAsync([ghostEntry()]);
    expect(out).toHaveLength(0);
  });

  it("a FRESH ghost-verdict entry is still kept (the TTL, not the verdict, reaps)", () => {
    const out = reapPendingPrompts([
      ghostEntry({ id: "fresh-ghost", submittedAt: new Date().toISOString() }),
    ]);
    expect(out.map((e) => e.id)).toEqual(["fresh-ghost"]);
  });
});
