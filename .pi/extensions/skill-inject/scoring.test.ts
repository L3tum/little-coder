import { describe, it, expect } from "vitest";
import { readFileSync, existsSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parseSkillFile } from "./frontmatter.ts";
import { scoreEntry, type SkillEntry } from "./index.ts";

// Build a minimal knowledge entry whose only scoring-relevant field is
// `keywords` — scoreEntry reads nothing else off the entry.
function entry(keywords: string[]): SkillEntry {
  return {
    name: "test-entry",
    type: "knowledge",
    sourceDir: "knowledge",
    origin: "repo",
    path: `/skills/knowledge/test.md`,
    body: "",
    tokenCost: 100,
    keywords,
    requiresTools: [],
  };
}

describe("knowledge entry scoring (real scoreEntry)", () => {
  it("scores single word matches at 1.0 each", () => {
    expect(scoreEntry("find the bucket", entry(["bucket"]))).toBe(1.0);
    expect(
      scoreEntry("find the bucket and pour", entry(["bucket", "pour"])),
    ).toBe(2.0);
  });

  it("scores bigram/phrase matches at 2.0 each", () => {
    expect(scoreEntry("minimum moves to solve", entry(["minimum moves"]))).toBe(
      2.0,
    );
    expect(scoreEntry("state space search", entry(["state space"]))).toBe(2.0);
  });

  it("combines word + bigram scores", () => {
    const kw = ["bucket", "minimum moves", "pour"];
    // "bucket" word (1.0) + "minimum moves" phrase (2.0) + "pour" word (1.0) = 4.0
    expect(
      scoreEntry(
        "bucket pouring problem with minimum moves and pour",
        entry(kw),
      ),
    ).toBe(4.0);
  });

  it("does not match partial words", () => {
    // 'bucket' shouldn't match 'buckets' because the scorer tokenizes on whitespace
    expect(scoreEntry("many buckets here", entry(["bucket"]))).toBe(0);
  });

  it("threshold at 2.0 requires at least two signals", () => {
    // The extension's MIN_SCORE_THRESHOLD = 2.0 means one word isn't enough
    expect(scoreEntry("find bucket", entry(["bucket", "pour"]))).toBeLessThan(
      2.0,
    );
    expect(
      scoreEntry("bucket pour together", entry(["bucket", "pour"])),
    ).toBeGreaterThanOrEqual(2.0);
  });
});

describe("knowledge directory loads from repo", () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const kDir = join(here, "..", "..", "..", "skills", "knowledge");
  const pDir = join(here, "..", "..", "..", "skills", "protocols");

  it("knowledge dir has at least 13 files", () => {
    expect(existsSync(kDir)).toBe(true);
    expect(
      readdirSync(kDir).filter((f) => f.endsWith(".md")).length,
    ).toBeGreaterThanOrEqual(13);
  });

  it("protocols dir has 3 files", () => {
    expect(existsSync(pDir)).toBe(true);
    expect(readdirSync(pDir).filter((f) => f.endsWith(".md")).length).toBe(3);
  });

  it("every knowledge entry has topic + keywords in frontmatter", () => {
    const files = readdirSync(kDir).filter((f) => f.endsWith(".md"));
    for (const file of files) {
      const parsed = parseSkillFile(readFileSync(join(kDir, file), "utf-8"));
      expect(parsed, `${file} should parse`).not.toBeNull();
      expect(typeof parsed!.frontmatter.topic).toBe("string");
      expect(
        Array.isArray(parsed!.frontmatter.keywords),
        `${file} keywords`,
      ).toBe(true);
    }
  });

  it("workspace_docs declares requires_tools", () => {
    const parsed = parseSkillFile(
      readFileSync(join(kDir, "workspace_docs.md"), "utf-8"),
    );
    expect(parsed!.frontmatter.requires_tools).toEqual(["Read", "Glob"]);
  });
});
