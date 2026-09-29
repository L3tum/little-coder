/**
 * Tests for gather.ts readRecentProjectPrompts — the cwd-scoped recent
 * prompts listing. Hermetic: process.env.HOME is pointed at a throwaway
 * agent tree (the function resolves `<home>/.pi/agent` itself).
 */
import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readRecentProjectPrompts } from "./gather.ts";
import { sessionDirForCwd } from "../_shared/session-files.mjs";

const CWD = "/repo/x";
const OTHER_CWD = "/repo/y";

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "lc-gather-home-"));
  process.env.HOME = home;
});

afterEach(() => {
  delete process.env.HOME;
  rmSync(home, { recursive: true, force: true });
});

function writeUserMessage(
  dir: string,
  file: string,
  lines: Array<Record<string, unknown>>,
): string {
  const path = join(dir, file);
  writeFileSync(path, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  return path;
}

function userMsg(text: string, ts: number): Record<string, unknown> {
  return {
    type: "message",
    message: { role: "user", content: [{ type: "text", text }], timestamp: ts },
  };
}

describe("readRecentProjectPrompts", () => {
  it("lists cwd-scoped user prompts, newest first, deduped, capped", () => {
    const dir = sessionDirForCwd(CWD, join(home, ".pi", "agent"));
    mkdirSync(dir, { recursive: true });
    writeUserMessage(dir, "s1.jsonl", [
      { type: "message", message: { role: "assistant", content: "hi" } },
      userMsg("first prompt", 1_000),
    ]);
    writeUserMessage(dir, "s2.jsonl", [
      userMsg("second prompt", 2_000),
      userMsg("first prompt", 3_000), // duplicate text
    ]);
    writeFileSync(join(dir, "notes.txt"), "not a session");

    expect(readRecentProjectPrompts(CWD, 10)).toEqual([
      "first prompt", // latest occurrence (ts 3000) wins the sort
      "second prompt",
    ]);
    expect(readRecentProjectPrompts(CWD, 1)).toEqual(["first prompt"]);
  });

  it("does not leak other cwd's sessions", () => {
    const dir = sessionDirForCwd(CWD, join(home, ".pi", "agent"));
    const other = sessionDirForCwd(OTHER_CWD, join(home, ".pi", "agent"));
    mkdirSync(dir, { recursive: true });
    mkdirSync(other, { recursive: true });
    writeUserMessage(dir, "s1.jsonl", [userMsg("mine", 1_000)]);
    writeUserMessage(other, "s2.jsonl", [userMsg("theirs", 2_000)]);

    expect(readRecentProjectPrompts(CWD, 10)).toEqual(["mine"]);
  });

  it("returns [] when the cwd session dir is missing (fail-soft)", () => {
    expect(readRecentProjectPrompts(CWD, 10)).toEqual([]);
  });
});
