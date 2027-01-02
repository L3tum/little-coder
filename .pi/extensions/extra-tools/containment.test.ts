import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import extraTools from "./index.ts";
import {
  DEFAULT_MAX_MATCHES,
  globFiles,
  normalizeGlobBase,
  normalizeMaxMatches,
  normalizeMaxScan,
  realpathMatchWithinBase,
} from "./glob.ts";
import {
  FINDREAD_DEFAULT_MAX_FILES,
  FINDREAD_MAX_CHARACTERS,
  normalizeMaxCharacters,
  normalizeMaxFiles,
} from "./limits.ts";

const temporaryRoots: string[] = [];

function tempDir(prefix: string): string {
  const path = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  temporaryRoots.push(path);
  return path;
}

afterEach(() => {
  while (temporaryRoots.length > 0) {
    rmSync(temporaryRoots.pop()!, { recursive: true, force: true });
  }
});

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

describe("glob realpath containment", () => {
  it("rejects file and directory symlink matches outside base", async () => {
    const base = tempDir("glob-containment-base-");
    const outside = tempDir("glob-containment-outside-");
    writeFileSync(join(base, "inside.txt"), "inside");
    writeFileSync(join(outside, "secret.txt"), "secret");
    symlinkSync(join(outside, "secret.txt"), join(base, "linked.txt"));
    symlinkSync(outside, join(base, "escape"), "dir");

    await expect(globFiles("linked.txt", { base })).rejects.toThrow(
      /outside base/,
    );
    await expect(globFiles("escape/*.txt", { base })).rejects.toThrow(
      /outside base/,
    );

    for (const toolName of ["findRead", "glob"]) {
      const result = await registeredTool(toolName).execute("id", {
        pattern: "escape/*.txt",
        path: base,
      });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("outside base");
    }
  });

  it("allows a symlink whose realpath remains inside base", async () => {
    const base = tempDir("glob-containment-internal-");
    writeFileSync(join(base, "inside.txt"), "inside");
    symlinkSync(join(base, "inside.txt"), join(base, "alias.txt"));
    const outcome = await globFiles("alias.txt", { base });
    expect(outcome.matches).toEqual([join(base, "alias.txt")]);
  });

  it("expands ~ for glob bases while retaining ordinary base spelling", async () => {
    const home = tempDir("glob-containment-home-");
    writeFileSync(join(home, "home.txt"), "home");
    const previousHome = process.env.HOME;
    process.env.HOME = home;
    try {
      expect(normalizeGlobBase(".")).toBe(".");
      const outcome = await globFiles("*.txt", { base: "~" });
      expect(outcome.matches).toEqual([join(home, "home.txt")]);
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
    }
  });

  it("rejects brace traversal and absolute alternatives before walking", async () => {
    const base = tempDir("glob-containment-braces-");
    await expect(globFiles("{a,..}/secret.txt", { base })).rejects.toThrow(
      /pattern escapes base/,
    );
    await expect(globFiles("foo/\\../secret.txt", { base })).rejects.toThrow(
      /pattern escapes base/,
    );
    await expect(globFiles("{src,/etc}/secret.txt", { base })).rejects.toThrow(
      /absolute pattern ignores base/,
    );
  });
});

describe("event working directory boundaries", () => {
  it("defaults glob and findRead to ctx.cwd, including relative bases", async () => {
    const base = tempDir("extra-tools-event-cwd-");
    mkdirSync(join(base, "nested"));
    writeFileSync(join(base, "event.txt"), "event cwd");
    writeFileSync(join(base, "nested", "relative.txt"), "relative cwd");

    for (const toolName of ["glob", "findRead"]) {
      const tool = registeredTool(toolName);
      const omitted = await tool.execute(
        "id",
        { pattern: "event.txt", maxFiles: 1 },
        undefined,
        undefined,
        { cwd: base },
      );
      expect(omitted.isError).not.toBe(true);
      expect(omitted.content[0].text).toContain("event.txt");
      if (toolName === "findRead") {
        expect(omitted.content[0].text).toContain("event cwd");
        expect(omitted.content[0].text).toContain(
          `path=${JSON.stringify(base)}`,
        );
      }

      const relative = await tool.execute(
        "id",
        { pattern: "relative.txt", path: "nested", maxFiles: 1 },
        undefined,
        undefined,
        { cwd: base },
      );
      expect(relative.isError).not.toBe(true);
      expect(relative.content[0].text).toContain("relative.txt");
      if (toolName === "findRead") {
        expect(relative.content[0].text).toContain("relative cwd");
      }
    }
  });

  it("resolves a relative event cwd once for omitted and relative bases", async () => {
    // Keep the fixture below process.cwd() so ctx.cwd is a simple relative
    // directory (rather than a path full of .. components). This exercises
    // the rel/rel and rel/rel/rel double-anchoring failure directly.
    const base = mkdtempSync(
      join(process.cwd(), "extra-tools-relative-event-cwd-"),
    );
    temporaryRoots.push(base);
    mkdirSync(join(base, "nested"));
    writeFileSync(join(base, "event.txt"), "event cwd");
    writeFileSync(join(base, "nested", "relative.txt"), "relative cwd");
    const cwd = relative(process.cwd(), base);

    const cases = [
      {
        pattern: "event.txt",
        path: undefined,
        match: join(base, "event.txt"),
        contents: "event cwd",
      },
      {
        pattern: "relative.txt",
        path: "nested",
        match: join(base, "nested", "relative.txt"),
        contents: "relative cwd",
      },
    ];
    for (const toolName of ["glob", "findRead"]) {
      const tool = registeredTool(toolName);
      for (const testCase of cases) {
        const result = await tool.execute(
          "id",
          {
            pattern: testCase.pattern,
            ...(testCase.path === undefined ? {} : { path: testCase.path }),
            maxFiles: 1,
          },
          undefined,
          undefined,
          { cwd },
        );
        expect(result.isError).not.toBe(true);
        expect(result.content[0].text).toContain(testCase.match);
        if (toolName === "findRead") {
          expect(result.content[0].text).toContain(testCase.contents);
        }
      }
    }
  });

  it("passes the event cwd through glob path helpers", async () => {
    const base = tempDir("extra-tools-helper-cwd-");
    writeFileSync(join(base, "event.txt"), "event cwd");

    expect(normalizeGlobBase("nested", base)).toBe(join(base, "nested"));
    const outcome = await globFiles("event.txt", { cwd: base });
    expect(outcome.matches).toEqual([join(base, "event.txt")]);
    await expect(
      realpathMatchWithinBase(join(base, "event.txt"), ".", base),
    ).resolves.toBe(realpathSync(join(base, "event.txt")));
    await expect(realpathMatchWithinBase("event.txt", ".", base)).resolves.toBe(
      realpathSync(join(base, "event.txt")),
    );
  });
});

describe("extra-tools numeric limit normalization", () => {
  it("normalizes zero, negative, NaN, infinite, and hostile bounds", () => {
    expect(normalizeMaxMatches(0)).toBe(0);
    expect(normalizeMaxMatches(-1)).toBe(0);
    expect(normalizeMaxMatches(Number.NaN)).toBe(DEFAULT_MAX_MATCHES);
    expect(normalizeMaxMatches(Number.POSITIVE_INFINITY)).toBe(
      DEFAULT_MAX_MATCHES,
    );
    expect(normalizeMaxMatches(Number.MAX_VALUE)).toBe(DEFAULT_MAX_MATCHES);
    expect(normalizeMaxMatches("hostile")).toBe(DEFAULT_MAX_MATCHES);
    expect(normalizeMaxMatches(2.9)).toBe(2);
    expect(normalizeMaxScan(Number.NaN)).toBe(200_000);

    expect(normalizeMaxFiles(0)).toBe(0);
    expect(normalizeMaxFiles(-1)).toBe(0);
    expect(normalizeMaxFiles(Number.NaN)).toBe(FINDREAD_DEFAULT_MAX_FILES);
    expect(normalizeMaxFiles(Number.POSITIVE_INFINITY)).toBe(50);
    expect(normalizeMaxFiles(Number.MAX_VALUE)).toBe(50);
    expect(normalizeMaxCharacters(Number.NaN)).toBe(4000);
    expect(normalizeMaxCharacters(-1)).toBe(4000);
    expect(normalizeMaxCharacters(0)).toBe(0);
    expect(normalizeMaxCharacters(Number.POSITIVE_INFINITY)).toBe(
      FINDREAD_MAX_CHARACTERS,
    );
  });

  it("returns zero matches for zero and negative maxMatches", async () => {
    const base = tempDir("glob-containment-zero-");
    writeFileSync(join(base, "one.txt"), "one");
    for (const maxMatches of [0, -1]) {
      const outcome = await globFiles("*.txt", { base, maxMatches });
      expect(outcome.matches).toEqual([]);
      expect(outcome.matchTruncated).toBe(true);
    }
  });

  it("keeps findRead bounded for hostile maxFiles and maxCharacters", async () => {
    const base = tempDir("findread-containment-limits-");
    writeFileSync(join(base, "inside.txt"), "inside");
    const tool = registeredTool("findRead");

    for (const maxFiles of [0, -1]) {
      const result = await tool.execute("id", {
        pattern: "inside.txt",
        path: base,
        maxFiles,
        maxCharacters: 20,
      });
      expect(result.isError).not.toBe(true);
      expect(result.details.filesRead).toBe(0);
      expect(result.content[0].text).toContain("maxFiles=0");
      expect(result.content[0].text).toContain("stopped at 0 matches");
    }

    for (const maxFiles of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.MAX_VALUE,
      "hostile",
    ]) {
      const result = await tool.execute("id", {
        pattern: "inside.txt",
        path: base,
        maxFiles,
        maxCharacters: Number.NaN,
      });
      expect(result.isError).not.toBe(true);
      expect(result.details.filesRead).toBe(1);
      expect(result.content[0].text).toContain("inside");
    }

    const prepared = tool.prepareArguments({
      pattern: "inside.txt",
      path: base,
      max_files: Number.NaN,
      max_characters: Number.POSITIVE_INFINITY,
    });
    expect(prepared.maxFiles).toBe(FINDREAD_DEFAULT_MAX_FILES);
    expect(prepared.maxCharacters).toBe(FINDREAD_MAX_CHARACTERS);
  });

  it("passes a normalized maxMatches bound through the glob tool", async () => {
    const base = tempDir("glob-containment-tool-limit-");
    writeFileSync(join(base, "one.txt"), "one");
    const tool = registeredTool("glob");
    const zero = await tool.execute("id", {
      pattern: "*.txt",
      path: base,
      maxMatches: 0,
    });
    expect(zero.isError).not.toBe(true);
    expect(zero.content[0].text).toContain("No files matched");
    expect(zero.content[0].text).toContain("stopped at 0 matches");

    const nan = await tool.execute("id", {
      pattern: "*.txt",
      path: base,
      maxMatches: Number.NaN,
    });
    expect(nan.isError).not.toBe(true);
    expect(nan.content[0].text).toContain("one.txt");

    writeFileSync(join(base, "two.txt"), "two");
    const capped = await tool.execute("id", {
      pattern: "*.txt",
      path: base,
      maxMatches: 1,
    });
    expect(capped.isError).not.toBe(true);
    expect(capped.content[0].text).toContain("stopped at 1 matches");
  });
});
