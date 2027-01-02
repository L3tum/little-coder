import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import extraTools from "./index.ts";

let dir: string;

function registeredTool(name: string): any {
  const tools = new Map<string, any>();
  const pi: any = {
    getAllTools: () => [],
    registerCommand: () => {},
    registerTool: (tool: any) => tools.set(tool.name, tool),
  };
  extraTools(pi);
  return tools.get(name);
}

function fileWindow(result: any, name: string): string {
  const text = result.content[0].text as string;
  const marker = `--- ${join(dir, name)} ---\n`;
  const start = text.indexOf(marker);
  expect(start).toBeGreaterThanOrEqual(0);
  const body = text.slice(start + marker.length);
  const suffix = body.search(
    /\n?\[(?:Truncated to |Showing first |Search stopped after)/,
  );
  return suffix === -1 ? body : body.slice(0, suffix);
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "findread-test-"));
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src", "a.txt"), "hello world");
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("findRead tool", () => {
  it("prefixes effective invocation for matches", async () => {
    const tool = registeredTool("findRead");
    const result = await tool.execute("id", {
      pattern: "**/*.txt",
      path: dir,
      maxFiles: 3,
      maxCharacters: 20,
    });
    const text = result.content[0].text;
    expect(text).toContain("findRead invocation:");
    expect(text).toContain('pattern="**/*.txt"');
    expect(text).toContain(`path=${JSON.stringify(dir)}`);
    expect(text).toContain("maxFiles=3");
    expect(text).toContain("maxCharacters=20");
    expect(text).toContain("hello world");
  });

  it("prefixes effective invocation for no matches", async () => {
    const tool = registeredTool("findRead");
    const result = await tool.execute("id", {
      pattern: "**/*.missing",
      path: dir,
    });
    const text = result.content[0].text;
    expect(text).toContain("findRead invocation:");
    expect(text).toContain("No files matched");
  });

  it("truncates a large file to maxCharacters (bounded read)", async () => {
    // A file far larger than the char limit: findRead must return only the
    // first `maxCharacters` chars (and flag truncation) — the bounded read
    // means we never allocate the whole file.
    const bigPath = join(dir, "big.txt");
    writeFileSync(bigPath, "A".repeat(1_000_000));
    const tool = registeredTool("findRead");
    const result = await tool.execute("id", {
      pattern: "big.txt",
      path: dir,
      maxFiles: 1,
      maxCharacters: 1000,
    });
    const text = result.content[0].text;
    expect(text).toContain("[Truncated to 1000 characters: big.txt]");
    // Exactly the requested window of A's, no more.
    const window = text.split("---")[2] ?? "";
    expect((window.match(/A/g) || []).length).toBe(1000);
  });

  it("enforces maxCharacters even when the whole file fits in the byte buffer", async () => {
    writeFileSync(join(dir, "short.txt"), "abcdefgh");
    const tool = registeredTool("findRead");
    const result = await tool.execute("id", {
      pattern: "short.txt",
      path: dir,
      maxFiles: 1,
      maxCharacters: 4,
    });
    expect(fileWindow(result, "short.txt")).toBe("abcd");
    expect(result.content[0].text).toContain(
      "[Truncated to 4 characters: short.txt]",
    );
  });

  it("enforces the character limit on UTF-8 multibyte text", async () => {
    writeFileSync(join(dir, "utf8.txt"), "é".repeat(6));
    const tool = registeredTool("findRead");
    const result = await tool.execute("id", {
      pattern: "utf8.txt",
      path: dir,
      maxFiles: 1,
      maxCharacters: 4,
    });
    const window = fileWindow(result, "utf8.txt");
    expect(window).toBe("é".repeat(4));
    expect(window.length).toBeLessThanOrEqual(4);
    expect(window).not.toContain("\uFFFD");
    expect(result.content[0].text).toContain(
      "[Truncated to 4 characters: utf8.txt]",
    );
  });

  it("does not split a surrogate pair at the character boundary", async () => {
    writeFileSync(join(dir, "emoji.txt"), "😀😀");
    const tool = registeredTool("findRead");
    const result = await tool.execute("id", {
      pattern: "emoji.txt",
      path: dir,
      maxFiles: 1,
      maxCharacters: 3,
    });
    const window = fileWindow(result, "emoji.txt");
    expect(window).toBe("😀");
    expect(window.length).toBeLessThanOrEqual(3);
    expect(window).not.toContain("\uFFFD");
    expect(result.content[0].text).toContain(
      "[Truncated to 3 characters: emoji.txt]",
    );
  });

  it("does not mark an exact multibyte character window as truncated", async () => {
    writeFileSync(join(dir, "exact-utf8.txt"), "é".repeat(4));
    const tool = registeredTool("findRead");
    const result = await tool.execute("id", {
      pattern: "exact-utf8.txt",
      path: dir,
      maxFiles: 1,
      maxCharacters: 4,
    });
    expect(fileWindow(result, "exact-utf8.txt")).toBe("é".repeat(4));
    expect(result.content[0].text).not.toContain("[Truncated");
  });

  it("returns the whole file when it fits under maxCharacters", async () => {
    const tool = registeredTool("findRead");
    const result = await tool.execute("id", {
      pattern: "a.txt",
      path: join(dir, "src"),
      maxFiles: 1,
      maxCharacters: 10_000,
    });
    const text = result.content[0].text;
    expect(text).toContain("hello world");
    expect(text).not.toContain("[Truncated");
  });

  it("reads unlimited content through the validated handle", async () => {
    writeFileSync(join(dir, "unlimited.txt"), "unlimited contents");
    const result = await registeredTool("findRead").execute("id", {
      pattern: "unlimited.txt",
      path: dir,
      maxFiles: 1,
      maxCharacters: 0,
    });
    expect(fileWindow(result, "unlimited.txt")).toBe("unlimited contents");
    expect(result.content[0].text).not.toContain("[Truncated");
  });
});
