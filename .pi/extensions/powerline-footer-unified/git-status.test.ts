// Tests for git-status.ts caching behavior:
// - first getGitStatus spawns `git status --porcelain`
// - a second call within CACHE_TTL_MS (3s) does NOT spawn again
// - invalidateGitStatus() forces a fresh spawn on the next call
// - the TTL boundary (re-spawn after 3s) is asserted with fake timers.
// `node:child_process` is mocked; the fake proc dispatches output by args.
import {
  describe,
  expect,
  it,
  beforeEach,
  afterEach,
  vi,
} from "vitest";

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

  function outputFor(args: string[]): string {
    if (args[0] === "status") return "M a.ts\n M b.ts\n?? new.txt\n";
    if (args[0] === "branch") return "main\n";
    if (args[0] === "rev-parse") return "abc1234\n";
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
  invalidateGitStatus,
  invalidateGitBranch,
} from "./git-status.ts";

const statusSpawns = () =>
  spawnCalls.filter((a) => a[0] === "status").length;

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
    expect(spawnCalls).toContainEqual(["status", "--porcelain"]);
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
