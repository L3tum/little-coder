import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import extraTools from "./index.ts";
import { globFiles } from "./glob.ts";

// The race is deliberately triggered after realpath returns, immediately
// before the helper's open. This is the window that a pathname-only check
// cannot close.
const race = vi.hoisted(() => ({
  candidate: "",
  armOnCall: 0,
  calls: 0,
  swap: () => {},
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    realpath: async (...args: any[]) => {
      const result = await (actual.realpath as any)(...args);
      if (String(args[0]) === race.candidate) {
        race.calls += 1;
        if (race.calls === race.armOnCall) race.swap();
      }
      return result;
    },
  };
});

const temporaryRoots: string[] = [];

function tempDir(prefix: string): string {
  const path = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  temporaryRoots.push(path);
  return path;
}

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

function swapFixture(): {
  base: string;
  candidate: string;
  swap: () => void;
} {
  const root = tempDir("extra-tools-fd-race-");
  const base = join(root, "base");
  const inside = join(base, "inside");
  const outside = join(root, "outside");
  mkdirSync(inside, { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(inside, "secret.txt"), "INSIDE");
  writeFileSync(join(outside, "secret.txt"), "OUTSIDE SECRET");
  const candidate = join(inside, "secret.txt");
  return {
    base,
    candidate,
    swap: () => {
      renameSync(inside, join(base, "inside-original"));
      symlinkSync(outside, inside, "dir");
    },
  };
}

function baseSwapFixture(): {
  base: string;
  candidate: string;
  swap: () => void;
} {
  const root = tempDir("extra-tools-base-race-");
  const inside = join(root, "inside");
  const outside = join(root, "outside");
  mkdirSync(inside, { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(inside, "secret.txt"), "INSIDE");
  writeFileSync(join(outside, "secret.txt"), "OUTSIDE SECRET");
  const base = join(root, "base");
  symlinkSync(inside, base, "dir");
  return {
    base,
    candidate: join(base, "secret.txt"),
    swap: () => {
      // Replace the base symlink itself, rather than a parent of the match.
      renameSync(base, join(root, "base-original"));
      symlinkSync(outside, base, "dir");
    },
  };
}

function directorySwapFixture(): {
  base: string;
  candidate: string;
  swap: () => void;
} {
  const root = tempDir("extra-tools-directory-race-");
  const base = join(root, "base");
  mkdirSync(base, { recursive: true });
  writeFileSync(join(base, "secret.txt"), "INSIDE");
  return {
    base,
    candidate: join(base, "secret.txt"),
    swap: () => {
      // Keep the canonical pathname unchanged while replacing its directory
      // inode. Path-only revalidation would authorize the new file.
      renameSync(base, join(root, "base-original"));
      mkdirSync(base, { recursive: true });
      writeFileSync(join(base, "secret.txt"), "OUTSIDE SECRET");
    },
  };
}

afterEach(() => {
  race.candidate = "";
  race.armOnCall = 0;
  race.calls = 0;
  race.swap = () => {};
  while (temporaryRoots.length > 0) {
    rmSync(temporaryRoots.pop()!, { recursive: true, force: true });
  }
});

describe("descriptor-bound read containment", () => {
  it("rejects a parent symlink swap during glob discovery", async () => {
    const fixture = swapFixture();
    race.candidate = fixture.candidate;
    race.armOnCall = 1;
    race.swap = fixture.swap;

    await expect(
      globFiles("inside/secret.txt", { base: fixture.base }),
    ).rejects.toThrow(/outside base/);
  });

  it("does not findRead OUTSIDE SECRET after a delayed parent swap", async () => {
    const fixture = swapFixture();
    race.candidate = fixture.candidate;
    // glob discovery performs the first candidate realpath. The second is
    // findRead's pre-open revalidation, exactly where the old code leaked.
    race.armOnCall = 2;
    race.swap = fixture.swap;

    const result = await registeredTool("findRead").execute("id", {
      pattern: "inside/secret.txt",
      path: fixture.base,
      maxFiles: 1,
      maxCharacters: 100,
    });
    const text = result.content[0].text as string;
    expect(result.isError).not.toBe(true);
    expect(text).not.toContain("OUTSIDE SECRET");
    expect(text).toContain("[Error reading:");
    expect(text).toContain("outside base");
  });

  it("rejects a base symlink replacement between discovery and findRead", async () => {
    const fixture = baseSwapFixture();
    race.candidate = fixture.candidate;
    // Discovery resolves and validates the old base. Swapping the base link
    // now makes findRead's read-time base resolution observe the new target.
    race.armOnCall = 2;
    race.swap = fixture.swap;

    const result = await registeredTool("findRead").execute("id", {
      pattern: "secret.txt",
      path: fixture.base,
      maxFiles: 1,
      maxCharacters: 100,
    });
    const text = result.content[0].text as string;
    expect(result.isError).not.toBe(true);
    expect(text).not.toContain("OUTSIDE SECRET");
    expect(text).toContain("[Error reading:");
    expect(text).toMatch(/base directory changed|outside base/);
  });

  it("rejects replacement of the base directory at the same path", async () => {
    const fixture = directorySwapFixture();
    race.candidate = fixture.candidate;
    // Trigger the replacement at findRead's second candidate realpath so this
    // continues to exercise the discovery-to-read handoff.
    race.armOnCall = 2;
    race.swap = fixture.swap;

    const result = await registeredTool("findRead").execute("id", {
      pattern: "secret.txt",
      path: fixture.base,
      maxFiles: 1,
      maxCharacters: 100,
    });
    const text = result.content[0].text as string;
    expect(result.isError).not.toBe(true);
    expect(text).not.toContain("OUTSIDE SECRET");
    expect(text).toContain("[Error reading:");
    expect(text).toMatch(/base directory changed|outside base/);
  });

  it("rejects a base directory inode replacement during glob discovery", async () => {
    const fixture = directorySwapFixture();
    race.candidate = fixture.candidate;
    race.armOnCall = 1;
    race.swap = fixture.swap;

    await expect(
      globFiles("secret.txt", { base: fixture.base }),
    ).rejects.toThrow(/base directory changed/);
  });

  it("rejects hard-linked aliases in glob and findRead", async () => {
    const root = tempDir("extra-tools-fd-hard-link-");
    const base = join(root, "base");
    const outside = join(root, "outside");
    mkdirSync(base, { recursive: true });
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "secret.txt"), "OUTSIDE SECRET");
    linkSync(join(outside, "secret.txt"), join(base, "alias.txt"));

    await expect(globFiles("alias.txt", { base })).rejects.toThrow(
      /hard-linked|nlink/,
    );

    for (const toolName of ["glob", "findRead"]) {
      const result = await registeredTool(toolName).execute("id", {
        pattern: "alias.txt",
        path: base,
        maxFiles: 1,
      });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toMatch(/hard-linked|nlink/);
      expect(result.content[0].text).not.toContain("OUTSIDE SECRET");
    }
  });
});
