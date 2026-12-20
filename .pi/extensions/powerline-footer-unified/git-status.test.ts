// Tests for git-status.ts caching behavior:
// - first getGitStatus spawns `git -C <cwd> status --porcelain`
// - a second call within CACHE_TTL_MS (3s) does NOT spawn again
// - invalidateGitStatus() forces a fresh spawn on the next call
// - the TTL boundary (re-spawn after 3s) is asserted with fake timers
// - caches are keyed PER CWD: a second repo gets its own entries and never
//   sees the first repo's cached values; the branch TTL is 1500 ms and
//   coalesces lookups within it.
// `node:child_process` is mocked; the fake proc dispatches output by args.
import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";

const spawnCalls: string[][] = vi.hoisted(() => []);

vi.mock("node:child_process", () => {
  // Minimal EventEmitter-style fake (self-contained: a vi.mock factory must
  // not reference top-level imports).
  function makeEmitter(): any {
    const listeners: Record<string, Array<(...args: any[]) => void>> = {};
    return {
      on(ev: string, fn: (...args: any[]) => void) {
        (listeners[ev] ??= []).push(fn);
      },
      emit(ev: string, ...args: any[]) {
        (listeners[ev] || []).slice().forEach((fn) => fn(...args));
      },
    };
  }

  // Spawns are ["-C", <cwd>, <subcommand>, ...] — strip the -C pair to get
  // the logical git args, and use the cwd to give each repo distinct output.
  function gitArgs(args: string[]): string[] {
    return args[0] === "-C" ? args.slice(2) : args;
  }
  function repoCwd(args: string[]): string {
    return args[0] === "-C" ? args[1] : "";
  }

  function outputFor(args: string[]): string {
    const cmd = gitArgs(args)[0];
    // Repo B reports a distinct branch + status so cross-repo cache leakage
    // would be visible in the results.
    const isB = repoCwd(args).includes("-repoB-");
    if (cmd === "status")
      return isB
        ? "M b1.ts\n M b2.ts\n M b3.ts\n?? new.txt\n"
        : "M a.ts\n M b.ts\n?? new.txt\n";
    if (cmd === "branch") return isB ? "topic-b\n" : "main\n";
    if (cmd === "rev-parse") return "abc1234\n";
    return "";
  }

  return {
    spawn: (_cmd: string, args: string[]) => {
      spawnCalls.push([...args]);
      const proc: any = makeEmitter();
      proc.stdout = makeEmitter();
      proc.kill = vi.fn();
      // Emit after the synchronous attach of listeners in runGit().
      queueMicrotask(() => {
        proc.stdout.emit("data", Buffer.from(outputFor(args)));
        proc.emit("close", 0);
      });
      return proc;
    },
  };
});

import {
  getGitStatus,
  getCurrentBranch,
  invalidateGitStatus,
  invalidateGitBranch,
} from "./git-status.ts";

const gitArgs = (args: string[]): string[] =>
  args[0] === "-C" ? args.slice(2) : args;
const spawnCount = (cmd: string) =>
  spawnCalls.filter((a) => gitArgs(a)[0] === cmd).length;
const statusSpawns = () => spawnCount("status");
const branchSpawns = () => spawnCount("branch");

// Flush microtask chains (spawn emit -> runGit resolve -> cache setter).
async function flush(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

beforeEach(() => {
  spawnCalls.length = 0;
  invalidateGitStatus();
  invalidateGitBranch();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("git status caching", () => {
  it("spawns `git status --porcelain` on the first call", async () => {
    const s = getGitStatus(null);
    await flush();
    const s2 = getGitStatus(null);
    expect(s2).toMatchObject({
      branch: "main",
      staged: 1,
      unstaged: 1,
      untracked: 1,
    });
    expect(statusSpawns()).toBe(1);
    expect(spawnCalls).toContainEqual([
      "-C",
      process.cwd(),
      "status",
      "--porcelain",
    ]);
    expect(s).toHaveProperty("branch"); // first call returns pre-fetch shape
  });

  it("does not spawn again within the TTL", async () => {
    getGitStatus(null);
    await flush();
    getGitStatus(null);
    await flush();
    expect(statusSpawns()).toBe(1);
  });

  it("invalidateGitStatus() forces a fresh spawn on the next call", async () => {
    getGitStatus(null);
    await flush();
    expect(statusSpawns()).toBe(1);

    invalidateGitStatus();
    getGitStatus(null);
    await flush();
    expect(statusSpawns()).toBe(2);
  });

  it("re-spawns after the 3s TTL elapses (fake timers)", async () => {
    vi.useFakeTimers();

    getGitStatus(null);
    await vi.advanceTimersByTimeAsync(0);
    expect(statusSpawns()).toBe(1);

    // 2999ms < 3000ms: still cached, no new spawn.
    await vi.advanceTimersByTimeAsync(2999);
    getGitStatus(null);
    await vi.advanceTimersByTimeAsync(0);
    expect(statusSpawns()).toBe(1);

    // 3001ms total: TTL elapsed, fresh spawn.
    await vi.advanceTimersByTimeAsync(2);
    getGitStatus(null);
    await vi.advanceTimersByTimeAsync(0);
    expect(statusSpawns()).toBe(2);
  });
});

describe("per-cwd caching", () => {
  // Plain labels instead of mkdtempSync: the fake spawn only inspects the
  // cwd STRING, so they are enough to key distinct cache entries.
  const CWD_A = "/repo/-repoA-";
  const CWD_B = "/repo/-repoB-";

  it("two repos get independent fetches and independent cached values", async () => {
    getGitStatus(null, CWD_A);
    await flush();
    expect(getGitStatus(null, CWD_A).branch).toBe("main");
    expect(statusSpawns()).toBe(1);
    expect(branchSpawns()).toBe(1);

    getGitStatus(null, CWD_B);
    await flush();
    const b = getGitStatus(null, CWD_B);
    expect(b.branch).toBe("topic-b"); // NOT the A-repo cache
    expect(b.unstaged).toBe(2); // B fixture has two unstaged entries
    expect(statusSpawns()).toBe(2); // one per cwd
    expect(branchSpawns()).toBe(2);

    // Re-hits for BOTH repos: no extra spawns within the TTLs.
    getGitStatus(null, CWD_A);
    getGitStatus(null, CWD_B);
    await flush();
    expect(statusSpawns()).toBe(2);
    expect(branchSpawns()).toBe(2);
  });

  it("invalidate clears every cwd (a write can land in any repo)", async () => {
    getGitStatus(null, CWD_A);
    getGitStatus(null, CWD_B);
    await flush();
    expect(statusSpawns()).toBe(2);
    invalidateGitStatus();
    getGitStatus(null, CWD_A);
    getGitStatus(null, CWD_B);
    await flush();
    expect(statusSpawns()).toBe(4);
  });

  it("branch lookups coalesce within the 1500ms TTL and re-spawn after (fake timers)", async () => {
    vi.useFakeTimers();

    getGitStatus(null, CWD_A);
    await vi.advanceTimersByTimeAsync(0);
    expect(branchSpawns()).toBe(1);

    // Sustained render burst: repeated renders inside the branch TTL must
    // not spawn `git branch` again (status is cached too, at 3s).
    await vi.advanceTimersByTimeAsync(1499);
    getCurrentBranch(null, CWD_A);
    getGitStatus(null, CWD_A);
    await vi.advanceTimersByTimeAsync(0);
    expect(branchSpawns()).toBe(1);

    // Past 1500 ms the branch re-fetches even while the status entry is
    // still inside its 3s TTL (the two caches age independently).
    await vi.advanceTimersByTimeAsync(2);
    getCurrentBranch(null, CWD_A);
    await vi.advanceTimersByTimeAsync(0);
    expect(branchSpawns()).toBe(2);
    expect(statusSpawns()).toBe(1); // status still cached (< 3000 ms)
  });

  it("invalidateGitBranch() forces a fresh branch spawn on the next call", async () => {
    getGitStatus(null, CWD_A);
    await flush();
    expect(branchSpawns()).toBe(1);
    invalidateGitBranch();
    getCurrentBranch(null, CWD_A);
    await flush();
    expect(branchSpawns()).toBe(2);
  });
});
