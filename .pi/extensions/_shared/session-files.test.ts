/**
 * Tests for session-files.mjs — the shared session-directory listing
 * primitive (the dedup of the per-extension session-dir scans). Hermetic:
 * every test builds a throwaway agentDir under os.tmpdir().
 */
import { describe, expect, it, afterEach } from "vitest";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, sep } from "node:path";
import {
  listSessionFiles,
  listSessionFilesAsync,
  sessionDirForCwd,
} from "./session-files.mjs";

const tmpRoots: string[] = [];
function mkTmp(name: string): string {
  const p = mkdtempSync(join(tmpdir(), `lc-session-files-${name}-`));
  tmpRoots.push(p);
  return p;
}

afterEach(() => {
  while (tmpRoots.length > 0) {
    rmSync(tmpRoots.pop()!, { recursive: true, force: true });
  }
});

/** agentDir with two encoded cwd dirs + a stray root file. */
function seedAgentDir(agentDir: string): {
  dirA: string;
  dirB: string;
  a1: string;
  a2: string;
  b1: string;
  rootFile: string;
} {
  const dirA = join(agentDir, "sessions", "--proj-a--");
  const dirB = join(agentDir, "sessions", "--proj-b--");
  mkdirSync(dirA, { recursive: true });
  mkdirSync(dirB, { recursive: true });
  const a1 = join(dirA, "aaa.jsonl");
  const a2 = join(dirA, "bbb.jsonl");
  const b1 = join(dirB, "ccc.jsonl");
  const rootFile = join(agentDir, "sessions", "root.jsonl");
  writeFileSync(a1, "x");
  writeFileSync(a2, "xy");
  writeFileSync(b1, "xyz");
  writeFileSync(rootFile, "0");
  // Non-session files that must be filtered out.
  writeFileSync(join(dirA, "notes.txt"), "no");
  writeFileSync(join(agentDir, "sessions", "stray.json"), "{}");
  // Distinct mtimes: a1 oldest, a2 middle, b1 newest.
  utimesSync(a1, new Date(1_700_000_000_000), new Date(1_700_000_000_000));
  utimesSync(a2, new Date(1_750_000_000_000), new Date(1_750_000_000_000));
  utimesSync(b1, new Date(1_800_000_000_000), new Date(1_800_000_000_000));
  return { dirA, dirB, a1, a2, b1, rootFile };
}

describe("sessionDirForCwd", () => {
  it("replicates pi's cwd encoding (strip one leading sep, map / \\ : to -)", () => {
    const agentDir = mkTmp("enc");
    if (sep === "/") {
      expect(sessionDirForCwd("/home/tom/projects/x", agentDir)).toBe(
        join(agentDir, "sessions", "--home-tom-projects-x--"),
      );
      expect(sessionDirForCwd("/x", agentDir)).toBe(
        join(agentDir, "sessions", "--x--"),
      );
      // Colon in the path maps to `-` too.
      expect(sessionDirForCwd("/tmp/a:b", agentDir)).toBe(
        join(agentDir, "sessions", "--tmp-a-b--"),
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
});

describe("listSessionFiles (sync)", () => {
  it("lists *.jsonl files with file-level facts; ignores subdirs non-recursively", () => {
    const agentDir = mkTmp("sync");
    const { a1, a2, b1, rootFile } = seedAgentDir(agentDir);

    const files = listSessionFiles(agentDir);
    // Non-recursive: only the sessions root (subdirs ignored, non-jsonl filtered).
    expect(files.map((f) => f.path)).toEqual([rootFile]);
    expect(files[0]).toMatchObject({
      name: "root.jsonl",
      size: 1,
      cwdKey: undefined,
    });
    expect(typeof files[0].mtimeMs).toBe("number");

    // Recursive: all three, sorted-name DFS, cwdKey derived from `--…--` parents.
    const all = listSessionFiles(agentDir, { recursive: true });
    expect(all.map((f) => f.path)).toEqual([a1, a2, b1, rootFile]);
    const byPath = new Map(all.map((f) => [f.path, f]));
    expect(byPath.get(a1)?.cwdKey).toBe("--proj-a--");
    expect(byPath.get(b1)?.cwdKey).toBe("--proj-b--");
    expect(byPath.get(rootFile)?.cwdKey).toBeUndefined();
    expect(byPath.get(a2)?.size).toBe(2);
  });

  it("filters by cwd-key when opts.cwd is given", () => {
    const agentDir = mkTmp("cwd");
    seedAgentDir(agentDir);
    // Plant files in the dir the encoder derives for THIS cwd (a key
    // distinct from the seeded --proj-a--/--proj-b-- dirs).
    const cwd = sep === "/" ? "/proj/c" : "C:\\proj\\c";
    const dir = sessionDirForCwd(cwd, agentDir);
    mkdirSync(dir, { recursive: true });
    const f = join(dir, "d.jsonl");
    writeFileSync(f, "d");

    const files = listSessionFiles(agentDir, { cwd });
    expect(files.map((x) => x.path)).toEqual([f]);
    expect(files[0].cwdKey).toBe(basename(dir));

    // The seeded --proj-a--/--proj-b-- files must NOT leak into the
    // cwd-scoped list (and an unknown cwd yields []).
    expect(listSessionFiles(agentDir, { cwd: "/no/such/cwd" })).toEqual([]);
  });

  it("returns [] for a missing dir (never throws)", () => {
    const agentDir = mkTmp("missing");
    expect(listSessionFiles(agentDir)).toEqual([]);
    expect(listSessionFiles(agentDir, { recursive: true })).toEqual([]);
    expect(listSessionFiles(agentDir, { cwd: "/no/such/cwd" })).toEqual([]);
  });

  it("stops early for an already-aborted signal", () => {
    const agentDir = mkTmp("abort");
    seedAgentDir(agentDir);
    const controller = new AbortController();
    controller.abort();
    expect(
      listSessionFiles(agentDir, {
        recursive: true,
        signal: controller.signal,
      }),
    ).toEqual([]);
  });

  it("uses the env agent dir as the default", () => {
    const agentDir = mkTmp("default");
    seedAgentDir(agentDir);
    const prev = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    try {
      expect(listSessionFiles().map((f) => f.name)).toEqual(["root.jsonl"]);
      expect(
        listSessionFiles(undefined, { recursive: true }).map((f) => f.name),
      ).toEqual(["aaa.jsonl", "bbb.jsonl", "ccc.jsonl", "root.jsonl"]);
    } finally {
      if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prev;
    }
  });
});

describe("listSessionFilesAsync", () => {
  it("matches the sync listing (paths, fields, cwd filter, recursion)", async () => {
    const agentDir = mkTmp("async");
    seedAgentDir(agentDir);

    expect(await listSessionFilesAsync(agentDir, { recursive: true })).toEqual(
      listSessionFiles(agentDir, { recursive: true }),
    );
    expect(await listSessionFilesAsync(agentDir)).toEqual(
      listSessionFiles(agentDir),
    );

    const cwd = sep === "/" ? "/proj/e" : "C:\\proj\\e";
    const dir = sessionDirForCwd(cwd, agentDir);
    mkdirSync(dir, { recursive: true });
    const f = join(dir, "d.jsonl");
    writeFileSync(f, "d");
    const filtered = await listSessionFilesAsync(agentDir, { cwd });
    expect(filtered.map((x) => x.path)).toEqual([f]);
  });

  it("returns [] for a missing dir (never rejects)", async () => {
    const agentDir = mkTmp("async-missing");
    await expect(listSessionFilesAsync(agentDir)).resolves.toEqual([]);
    await expect(
      listSessionFilesAsync(agentDir, { recursive: true, cwd: "/no/such" }),
    ).resolves.toEqual([]);
  });

  it("stops early for an already-aborted signal", async () => {
    const agentDir = mkTmp("async-abort");
    seedAgentDir(agentDir);
    const controller = new AbortController();
    controller.abort();
    await expect(
      listSessionFilesAsync(agentDir, {
        recursive: true,
        signal: controller.signal,
      }),
    ).resolves.toEqual([]);
  });
});
