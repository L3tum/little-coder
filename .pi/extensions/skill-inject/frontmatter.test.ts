import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parseSkillFile } from "./frontmatter.ts";

const skillsRoot = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "..",
  "skills",
);

describe("parseSkillFile", () => {
  it("parses basic tool-guidance frontmatter", () => {
    const text = `---
name: read-guidance
type: tool-guidance
target_tool: Read
priority: 10
token_cost: 100
user-invocable: false
---
## Read Tool
Body content here.`;
    const p = parseSkillFile(text);
    expect(p).not.toBeNull();
    expect(p!.frontmatter.name).toBe("read-guidance");
    expect(p!.frontmatter.target_tool).toBe("Read");
    expect(p!.frontmatter.token_cost).toBe(100);
    expect(p!.frontmatter.priority).toBe(10);
    expect(p!.body.startsWith("## Read Tool")).toBe(true);
  });

  it("parses knowledge frontmatter with keyword arrays", () => {
    const text = `---
name: bfs-state-space
type: domain-knowledge
topic: State-Space Search
token_cost: 120
keywords: [bucket, pouring, state space, minimum moves, shortest sequence]
---
When a problem asks for minimum moves.`;
    const p = parseSkillFile(text);
    expect(p).not.toBeNull();
    expect(p!.frontmatter.topic).toBe("State-Space Search");
    expect(p!.frontmatter.keywords).toEqual([
      "bucket",
      "pouring",
      "state space",
      "minimum moves",
      "shortest sequence",
    ]);
  });

  it("parses multi-line flow arrays (Prettier reformatted)", () => {
    const text = `---
name: bfs-state-space
type: domain-knowledge
topic: State-Space Search
token_cost: 120
keywords:
  [
    bucket,
    pouring,
    state space,
  ]
requires_tools: [Read]
user-invocable: false
description: Test.
---
Body content.`;
    const p = parseSkillFile(text);
    expect(p).not.toBeNull();
    expect(Array.isArray(p!.frontmatter.keywords)).toBe(true);
    expect(p!.frontmatter.keywords).toEqual([
      "bucket",
      "pouring",
      "state space",
    ]);
    expect(p!.frontmatter.requires_tools).toEqual(["Read"]);
    expect(p!.frontmatter["user-invocable"]).toBe(false);
    expect(p!.frontmatter.description).toBe("Test.");
  });

  it("parses requires_tools arrays", () => {
    const text = `---
name: workspace-docs
topic: Workspace Documentation
keywords: [spec, readme]
requires_tools: [Read, Glob]
---
body`;
    const p = parseSkillFile(text);
    expect(p!.frontmatter.requires_tools).toEqual(["Read", "Glob"]);
  });

  it("returns null on missing frontmatter", () => {
    expect(parseSkillFile("no frontmatter here")).toBeNull();
  });

  it("handles body with multiple --- separators", () => {
    const text = `---
name: x
topic: X
---
body line 1
---
body line 2`;
    const p = parseSkillFile(text);
    expect(p).not.toBeNull();
    // Body should preserve everything after the closing ---
    expect(p!.body).toContain("body line 1");
    expect(p!.body).toContain("body line 2");
  });
});

// Regression: on a checkout with core.autocrlf=true (Windows default), a
// trailing \r made the key regex fail on every frontmatter line except the
// last one of the block, so name/description/target_tool silently vanished
// from every skill. The parser now normalizes line endings up front.
describe("parseSkillFile line-ending agnosticism", () => {
  // Exercises both flow-array shapes (empty-value continuation and
  // inline-start continuation) plus plain/scalar keys and body separators.
  const LF_DOC = [
    "---",
    "name: demo",
    "description: desc",
    "keywords:",
    "  [alpha,",
    "   beta]",
    "requires_tools: [Read,",
    "  Glob]",
    "token_cost: 120",
    "user-invocable: false",
    "target_tool: read",
    "---",
    "Line one.",
    "Line two.",
  ].join("\n");
  const CRLF_DOC = LF_DOC.replace(/\n/g, "\r\n");
  const CR_DOC = LF_DOC.replace(/\n/g, "\r");

  it("parses CRLF input identically to LF", () => {
    const lf = parseSkillFile(LF_DOC);
    const crlf = parseSkillFile(CRLF_DOC);
    expect(crlf).not.toBeNull();
    expect(crlf).toEqual(lf);
    // Explicitly pin the keys that the bug silently dropped.
    expect(crlf!.frontmatter.name).toBe("demo");
    expect(crlf!.frontmatter.description).toBe("desc");
    expect(crlf!.frontmatter.keywords).toEqual(["alpha", "beta"]);
    expect(crlf!.frontmatter.requires_tools).toEqual(["Read", "Glob"]);
    expect(crlf!.frontmatter.target_tool).toBe("read");
    expect(crlf!.body).toBe("Line one.\nLine two.");
    expect(crlf!.warnings).toEqual([]);
  });

  it("parses lone-CR input identically to LF", () => {
    expect(parseSkillFile(CR_DOC)).toEqual(parseSkillFile(LF_DOC));
  });

  it("surfaces unparseable key-like lines as warnings instead of dropping them", () => {
    const bad = [
      "---",
      "name: ok",
      "bad key: dropped",
      "# note: fine",
      "---",
      "b",
    ].join("\n");
    const p = parseSkillFile(bad);
    expect(p!.frontmatter.name).toBe("ok");
    expect(p!.warnings.length).toBe(1);
    expect(p!.warnings[0]).toContain("bad key");
  });

  it("keeps warning-free behavior for well-formed and frontmatter-less input", () => {
    expect(parseSkillFile(LF_DOC)!.warnings).toEqual([]);
    expect(parseSkillFile("plain text, no frontmatter")).toBeNull();
  });

  it("repo skill metadata survives CRLF conversion (mirrors repo-wide metadata tests)", () => {
    const parseCrlf = (path: string) =>
      parseSkillFile(readFileSync(path, "utf-8").replace(/\n/g, "\r\n"));
    // selector.test.ts: every tool skill has target_tool; core tools present.
    const toolFiles = readdirSync(join(skillsRoot, "tools")).filter((f) =>
      f.endsWith(".md"),
    );
    const targets = toolFiles.map(
      (f) => parseCrlf(join(skillsRoot, "tools", f))!.frontmatter.target_tool,
    );
    for (const t of targets) expect(typeof t).toBe("string");
    for (const core of ["read", "edit", "bash", "glob", "grep"])
      expect(targets).toContain(core);
    // scoring.test.ts: every knowledge entry has topic + keywords; workspace_docs.
    for (const f of readdirSync(join(skillsRoot, "knowledge")).filter((f) =>
      f.endsWith(".md"),
    )) {
      const fm = parseCrlf(join(skillsRoot, "knowledge", f))!.frontmatter;
      expect(typeof fm.topic, `${f} topic`).toBe("string");
      expect(Array.isArray(fm.keywords), `${f} keywords`).toBe(true);
    }
    expect(
      parseCrlf(join(skillsRoot, "knowledge", "workspace_docs.md"))!.frontmatter
        .requires_tools,
    ).toEqual(["Read", "Glob"]);
    // selector.test.ts: some knowledge/protocol entry declares requires_tools.
    const metadata = ["knowledge", "protocols"].flatMap((dir) =>
      readdirSync(join(skillsRoot, dir))
        .filter((f) => f.endsWith(".md"))
        .map(
          (f) =>
            parseCrlf(join(skillsRoot, dir, f))!.frontmatter.requires_tools,
        ),
    );
    expect(metadata.some(Array.isArray)).toBe(true);
    // skill-catalog.test.ts: bash-guidance resolves with a description.
    const bash = parseCrlf(join(skillsRoot, "tools", "bash.md"))!.frontmatter;
    expect(bash.name).toBe("bash-guidance");
    expect(typeof bash.description).toBe("string");
    expect((bash.description as string).length).toBeGreaterThan(0);
  });
});
