/**
 * Tests for webui-sessions.mjs (session-file listing/scanning: the
 * cwd-scoped /resume picker + display names) — moved verbatim from the
 * former monolithic webui-state.test.ts (the split; behavior unchanged).
 */
import { describe, expect, it } from "vitest";
import { mkdirSync, writeFileSync, utimesSync } from "node:fs";
import { join, sep } from "node:path";
import {
  SESSIONS_LIST_MAX,
  sessionDirForCwd,
  listSessionsForCwd,
  readSessionName,
} from "./webui-state.mjs";
import {
  installWebUiStateTestHooks,
  mkTmp,
} from "./webui-state-test-helpers.ts";

installWebUiStateTestHooks();

describe("sessionDirForCwd / listSessionsForCwd / readSessionName", () => {
  it("replicates pi's cwd encoding (strip one leading sep, map / \\ : to -)", () => {
    const agentDir = process.env.PI_CODING_AGENT_DIR!;
    if (sep === "/") {
      expect(sessionDirForCwd("/home/tom/projects/x", agentDir)).toBe(
        join(agentDir, "sessions", "--home-tom-projects-x--"),
      );
      expect(sessionDirForCwd("/x", agentDir)).toBe(
        join(agentDir, "sessions", "--x--"),
      );
      // Root edge: "//a" resolves to "/a" → "--a--"
      expect(sessionDirForCwd("//a/b", agentDir)).toBe(
        join(agentDir, "sessions", "--a-b--"),
      );
    } else {
      // Windows: drive colon is mapped too.
      expect(sessionDirForCwd("C:/x/y", agentDir)).toBe(
        join(agentDir, "sessions", "--C-x-y--"),
      );
    }
  });

  it("lists a member's own cwd sessions newest-first, with names", async () => {
    const agentDir = process.env.PI_CODING_AGENT_DIR!;
    const cwd1 = join(mkTmp("cwd1"), "proj");
    const cwd2 = join(mkTmp("cwd2"), "proj");
    mkdirSync(cwd1);
    mkdirSync(cwd2);
    const dir1 = sessionDirForCwd(cwd1, agentDir);
    const dir2 = sessionDirForCwd(cwd2, agentDir);
    mkdirSync(dir1, { recursive: true });
    mkdirSync(dir2, { recursive: true });
    const fA = join(dir1, "2026-01-01T00-00-00_001.jsonl");
    const fB = join(dir1, "2026-02-02T00-00-00_002.jsonl");
    const fC = join(dir2, "2026-03-03T00-00-00_003.jsonl");
    const header = JSON.stringify({
      type: "session",
      version: 3,
      id: "s1",
      timestamp: "t",
      cwd: cwd1,
    });
    const info = JSON.stringify({
      type: "session_info",
      id: "i1",
      parentId: "s1",
      timestamp: "t2",
      name: "my session",
    });
    writeFileSync(fA, `${header}\n${info}\n`);
    writeFileSync(fB, `${header}\n`);
    writeFileSync(fC, `${header}\n`);
    // Distinct mtimes: fB newest, fA oldest.
    utimesSync(fA, new Date(1_700_000_000_000), new Date(1_700_000_000_000));
    utimesSync(fB, new Date(1_800_000_000_000), new Date(1_800_000_000_000));
    utimesSync(fC, new Date(1_750_000_000_000), new Date(1_750_000_000_000));

    const list = await listSessionsForCwd(cwd1, { agentDir });
    expect(list.map((s) => s.path)).toEqual([fB, fA]);
    expect(list[1].name).toBe("my session");
    expect(list[0].name).toBeNull();

    // cwd2's sessions must NOT leak into cwd1's picker.
    const list2 = await listSessionsForCwd(cwd2, { agentDir });
    expect(list2.map((s) => s.path)).toEqual([fC]);
  });

  it("returns [] for a missing dir (async, never throws)", async () => {
    await expect(
      listSessionsForCwd(join(mkTmp("missing"), "x"), {
        agentDir: process.env.PI_CODING_AGENT_DIR!,
      }),
    ).resolves.toEqual([]);
  });

  it("caps the list at the SESSIONS_LIST_MAX NEWEST session files", async () => {
    expect(SESSIONS_LIST_MAX).toBe(100);
    const agentDir = process.env.PI_CODING_AGENT_DIR!;
    const dir = sessionDirForCwd("/proj-capped", agentDir);
    mkdirSync(dir, { recursive: true });
    const total = SESSIONS_LIST_MAX + 5;
    const paths: string[] = [];
    for (let i = 0; i < total; i++) {
      const p = join(dir, `s${String(i).padStart(3, "0")}.jsonl`);
      writeFileSync(
        p,
        `${JSON.stringify({ type: "session_info", id: String(i), name: `n${i}` })}\n`,
      );
      // Staggered mtimes: index 0 oldest, index total-1 newest.
      const t = new Date(1_700_000_000_000 + i * 1_000);
      utimesSync(p, t, t);
      paths.push(p);
    }
    const list = await listSessionsForCwd("/proj-capped", { agentDir });
    expect(list).toHaveLength(SESSIONS_LIST_MAX);
    // The 100 NEWEST: first = newest, last = the oldest that still fits.
    expect(list[0].path).toBe(paths[total - 1]);
    expect(list[SESSIONS_LIST_MAX - 1].path).toBe(
      paths[total - SESSIONS_LIST_MAX],
    );
  });

  it("readSessionName: recovers the latest name; bounded for big files", () => {
    const root = mkTmp("name");
    const p = join(root, "s.jsonl");
    writeFileSync(
      p,
      `${JSON.stringify({ type: "session_info", id: "1", name: "old" })}\n` +
        `${JSON.stringify({ type: "session_info", id: "2", name: "new" })}\n`,
    );
    expect(readSessionName(p)).toBe("new");

    const none = join(root, "none.jsonl");
    writeFileSync(none, `${JSON.stringify({ type: "user", id: "1" })}\n`);
    expect(readSessionName(none)).toBeNull();

    // A name far beyond the bounded tail window → null (documented
    // heuristic), and never throws.
    const big = join(root, "big.jsonl");
    const padding = JSON.stringify({
      type: "assistant",
      id: "p",
      pad: "x".repeat(300_000),
    });
    writeFileSync(
      big,
      `${JSON.stringify({ type: "session_info", id: "1", name: "buried" })}\n` +
        `${padding}\n`,
    );
    expect(readSessionName(big)).toBeNull();
    expect(readSessionName(join(root, "missing.jsonl"))).toBeNull();
  });
});
