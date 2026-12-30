import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const spawnMock = vi.hoisted(() => vi.fn());
const spawnSyncMock = vi.hoisted(() =>
  vi.fn(() => {
    throw new Error("synchronous Git spawn is forbidden in ghost completion");
  }),
);
const readdirSyncMock = vi.hoisted(() =>
  vi.fn(() => {
    throw new Error("synchronous path read is forbidden in ghost completion");
  }),
);
const readdirMock = vi.hoisted(() => vi.fn());
const opendirMock = vi.hoisted(() => vi.fn());

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawn: spawnMock, spawnSync: spawnSyncMock };
});
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, readdirSync: readdirSyncMock };
});
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  readdirMock.mockImplementation(actual.readdir as any);
  opendirMock.mockImplementation(async (dir: string) => {
    const entries = await readdirMock(dir, { withFileTypes: true });
    let index = 0;
    return {
      next: async () =>
        index < entries.length
          ? { value: entries[index++], done: false }
          : { value: undefined, done: true },
      close: async () => {},
      [Symbol.asyncIterator]() {
        return this;
      },
    };
  });
  return { ...actual, readdir: readdirMock, opendir: opendirMock };
});

import { BashCompletionEngine } from "./completion.ts";

let home: string;
let cwd: string;
let gitProcesses: any[];
let hangGit = false;
let failGit = false;

function fakeGitProcess(args: string[]): any {
  const proc = new EventEmitter() as any;
  proc.stdout = new EventEmitter();
  proc.kill = vi.fn(() => proc.emit("close", null));
  gitProcesses.push(proc);
  if (!hangGit) {
    queueMicrotask(() => {
      if (failGit) {
        proc.emit("close", 1);
        return;
      }
      const output = args[0] === "branch" ? "main\n" : "v1.0.0\n";
      proc.stdout.emit("data", Buffer.from(output));
      proc.emit("close", 0);
    });
  }
  return proc;
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "powerline-completion-test-"));
  cwd = join(home, "cwd");
  mkdirSync(cwd, { recursive: true });
  const histfile = join(home, "empty-history");
  writeFileSync(histfile, "");
  vi.stubEnv("HOME", home);
  vi.stubEnv("HISTFILE", histfile);
  gitProcesses = [];
  hangGit = false;
  failGit = false;
  spawnMock.mockReset();
  spawnMock.mockImplementation((_command: string, args: string[]) =>
    fakeGitProcess(args),
  );
  spawnSyncMock.mockClear();
  readdirSyncMock.mockClear();
  readdirMock.mockClear();
  opendirMock.mockClear();
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

describe("async bash ghost completion", () => {
  it("uses asynchronous path reads and never calls readdirSync", async () => {
    writeFileSync(join(cwd, "alpha.txt"), "");
    const engine = new BashCompletionEngine();

    const ghost = await engine.getGhostSuggestion(
      "echo al",
      cwd,
      "/bin/bash",
      new AbortController().signal,
    );
    expect(ghost).toMatchObject({ value: "echo alpha.txt", source: "path" });
    expect(readdirSyncMock).not.toHaveBeenCalled();
  });

  it("reuses one directory read across changing prefixes", async () => {
    writeFileSync(join(cwd, "alpha.txt"), "");
    writeFileSync(join(cwd, "alpine.txt"), "");
    const engine = new BashCompletionEngine();
    const signal = new AbortController().signal;

    await engine.getGhostSuggestion("echo al", cwd, "/bin/bash", signal);
    await engine.getGhostSuggestion("echo alpha", cwd, "/bin/bash", signal);
    expect(readdirMock).toHaveBeenCalledTimes(1);
  });

  it("aborts a stale directory read instead of leaving the suggestion pending", async () => {
    writeFileSync(join(cwd, "alpha.txt"), "");
    readdirMock.mockImplementationOnce(() => new Promise(() => {}));
    const engine = new BashCompletionEngine();
    const controller = new AbortController();
    const pending = engine.getGhostSuggestion(
      "echo al",
      cwd,
      "/bin/bash",
      controller.signal,
    );

    await vi.waitFor(() => expect(readdirMock).toHaveBeenCalled());
    controller.abort();
    expect(await pending).toBeNull();

    // The abandoned read was evicted; a fresh suggestion performs a new read.
    const retry = await engine.getGhostSuggestion(
      "echo al",
      cwd,
      "/bin/bash",
      new AbortController().signal,
    );
    expect(retry).toMatchObject({ source: "path" });
    expect(readdirMock).toHaveBeenCalledTimes(2);
  });

  it("coalesces Git ref fetches and serves cached refs on the next suggestion", async () => {
    const engine = new BashCompletionEngine();
    const signal = new AbortController().signal;

    const first = await engine.getGhostSuggestion(
      "git checkout ma",
      cwd,
      "/bin/bash",
      signal,
    );
    const second = await engine.getGhostSuggestion(
      "git checkout ma",
      cwd,
      "/bin/bash",
      signal,
    );
    expect(first).toMatchObject({ value: "git checkout main", source: "git" });
    expect(second).toEqual(first);
    expect(spawnMock).toHaveBeenCalledTimes(2); // branch + tag, then cache hit
    expect(spawnSyncMock).not.toHaveBeenCalled();
  });

  it("aborts stale Git work instead of installing a late suggestion", async () => {
    hangGit = true;
    const engine = new BashCompletionEngine();
    const controller = new AbortController();
    const pending = engine.getGhostSuggestion(
      "git checkout ma",
      cwd,
      "/bin/bash",
      controller.signal,
    );

    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(2));
    controller.abort();
    expect(await pending).toBeNull();
    expect(gitProcesses.length).toBe(2);
    for (const proc of gitProcesses) expect(proc.kill).toHaveBeenCalled();

    hangGit = false;
    const retry = await engine.getGhostSuggestion(
      "git checkout ma",
      cwd,
      "/bin/bash",
      new AbortController().signal,
    );
    expect(retry).toMatchObject({ value: "git checkout main", source: "git" });
    expect(spawnMock).toHaveBeenCalledTimes(4);
  });

  it("finds prefix matches beyond the bounded raw directory cache", async () => {
    writeFileSync(join(cwd, "z-last"), "");
    readdirMock.mockImplementationOnce(async () =>
      Array.from({ length: 5000 }, (_, index) => ({
        name: `a-${String(index).padStart(4, "0")}`,
        isDirectory: () => false,
      })).concat({ name: "z-last", isDirectory: () => false as const }),
    );
    const engine = new BashCompletionEngine();
    const ghost = await engine.getGhostSuggestion(
      "echo z",
      cwd,
      "/bin/bash",
      new AbortController().signal,
    );
    expect(ghost).toMatchObject({ value: "echo z-last", source: "path" });
  });

  it("does not cache failed Git fetches as empty refs", async () => {
    failGit = true;
    const engine = new BashCompletionEngine();
    const first = await engine.getGhostSuggestion(
      "git checkout ma",
      cwd,
      "/bin/bash",
      new AbortController().signal,
    );
    expect(first).toBeNull();

    failGit = false;
    const retry = await engine.getGhostSuggestion(
      "git checkout ma",
      cwd,
      "/bin/bash",
      new AbortController().signal,
    );
    expect(retry).toMatchObject({ value: "git checkout main", source: "git" });
    expect(spawnMock).toHaveBeenCalledTimes(4);
  });

  it("evicts bounded caches even when cwd is the empty key", async () => {
    const engine = new BashCompletionEngine();
    const repos = [
      "",
      ...Array.from({ length: 8 }, (_, index) => join(home, `repo-${index}`)),
    ];
    for (const repo of repos) {
      await engine.getGhostSuggestion(
        "git checkout ma",
        repo,
        "/bin/bash",
        new AbortController().signal,
      );
    }
    expect(spawnSyncMock).not.toHaveBeenCalled();
  });
});
