import { spawn } from "node:child_process";
import type { GitStatus } from "./types.ts";

interface CachedGitStatus {
  staged: number;
  unstaged: number;
  untracked: number;
  timestamp: number;
}

interface CachedBranch {
  branch: string | null;
  timestamp: number;
}

const CACHE_TTL_MS = 3000; // 3 seconds for file status (invalidate* still refreshes immediately on write/edit/branch events)
// Branch fetches are keyed per cwd and only happen while renders actually
// occur. 500 ms meant up to 2 `git branch --show-current` spawns/second
// during sustained render bursts (streaming footer updates) even though
// real branch changes are EVENT-driven: hooks.ts invalidates the cache on
// every bash/user_bash command that can move HEAD (checkout/switch/merge/
// rebase/…), so the TTL is only a backstop for OUT-OF-BAND changes (a git
// command in another terminal). 1500 ms keeps out-of-band detection snappy
// while cutting the idle spawn rate 3×.
const BRANCH_TTL_MS = 1500;
const GIT_OUTPUT_MAX_CHARS = 1024 * 1024;
// Caches are keyed by cwd: a session switch to another repo must not serve
// the previous repo's branch/status (the old single-slot caches leaked
// across repos for up to a TTL) and each repo keeps independent refresh
// timers. Repo counts per process are tiny; the cap bounds growth in
// long-lived multi-cwd (webui) processes.
const CACHE_MAX_CWDS = 8;
const cachedStatusByCwd = new Map<string, CachedGitStatus>();
const cachedBranchByCwd = new Map<string, CachedBranch>();
const pendingFetchByCwd = new Map<string, Promise<void>>();
const pendingBranchFetchByCwd = new Map<string, Promise<void>>();
let invalidationCounter = 0; // Track invalidations to prevent stale updates
let branchInvalidationCounter = 0;

/** Insert as newest, evicting oldest entries past the cap (Map keeps
 *  insertion order). */
function setBounded<K, V>(map: Map<K, V>, key: K, value: V): void {
  map.set(key, value);
  while (map.size > CACHE_MAX_CWDS) {
    const oldest = map.keys().next().value as K;
    map.delete(oldest);
  }
}

/**
 * Parse git status --porcelain output
 *
 * Format: XY filename
 * X = index status, Y = working tree status
 * ?? = untracked
 * Other X values = staged
 * Other Y values = unstaged
 */
function parseGitStatusOutput(output: string): {
  staged: number;
  unstaged: number;
  untracked: number;
} {
  let staged = 0;
  let unstaged = 0;
  let untracked = 0;

  for (const line of output.split("\n")) {
    if (!line) continue;
    const x = line[0];
    const y = line[1];

    if (x === "?" && y === "?") {
      untracked++;
      continue;
    }

    // X position (index/staged)
    if (x && x !== " " && x !== "?") {
      staged++;
    }

    // Y position (working tree/unstaged)
    if (y && y !== " ") {
      unstaged++;
    }
  }

  return { staged, unstaged, untracked };
}

function runGit(args: string[], timeoutMs = 200): Promise<string | null> {
  return new Promise((resolve) => {
    const proc = spawn("git", args, {
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let outputTruncated = false;
    let resolved = false;
    let timeoutId: NodeJS.Timeout | null = null;

    const finish = (result: string | null) => {
      if (resolved) return;
      resolved = true;
      if (timeoutId) clearTimeout(timeoutId);
      resolve(result);
    };

    proc.stdout.on("data", (data) => {
      if (outputTruncated) return;
      const chunk = data.toString();
      const remaining = GIT_OUTPUT_MAX_CHARS - stdout.length;
      if (chunk.length > remaining) {
        outputTruncated = true;
        stdout += chunk.slice(0, Math.max(0, remaining));
      } else {
        stdout += chunk;
      }
    });

    proc.on("close", (code) => {
      finish(code === 0 && !outputTruncated ? stdout.trim() : null);
    });

    proc.on("error", () => {
      finish(null);
    });

    timeoutId = setTimeout(() => {
      proc.kill();
      finish(null);
    }, timeoutMs);
  });
}

/**
 * Get the current git branch with caching (per cwd — see the cache notes
 * above). Falls back to provider branch if our cache is empty.
 */
export function getCurrentBranch(
  providerBranch: string | null,
  cwd: string = process.cwd(),
): string | null {
  const now = Date.now();
  const cachedBranch = cachedBranchByCwd.get(cwd);

  if (cachedBranch && now - cachedBranch.timestamp < BRANCH_TTL_MS) {
    return cachedBranch.branch;
  }

  if (!pendingBranchFetchByCwd.has(cwd)) {
    const fetchId = branchInvalidationCounter;
    const pending = fetchGitBranch(cwd).then((result) => {
      // Cache result if no invalidation happened (including null for non-git dirs)
      if (fetchId === branchInvalidationCounter) {
        setBounded(cachedBranchByCwd, cwd, {
          branch: result,
          timestamp: Date.now(),
        });
      }
      pendingBranchFetchByCwd.delete(cwd);
    });
    pendingBranchFetchByCwd.set(cwd, pending);
  }

  // Return stale cache while refreshing; only use provider before first fetch
  return cachedBranch ? cachedBranch.branch : providerBranch;
}

/**
 * Fetch current git branch asynchronously.
 * For detached HEAD, returns the short commit SHA (matches provider's "detached" behavior).
 */
async function fetchGitBranch(cwd: string): Promise<string | null> {
  const branch = await runGit(["-C", cwd, "branch", "--show-current"]);
  if (branch === null) return null;
  if (branch) return branch;

  const sha = await runGit(["-C", cwd, "rev-parse", "--short", "HEAD"]);
  return sha ? `${sha} (detached)` : "detached";
}

/**
 * Fetch git status asynchronously
 */
async function fetchGitStatus(cwd: string): Promise<{
  staged: number;
  unstaged: number;
  untracked: number;
} | null> {
  const output = await runGit(["-C", cwd, "status", "--porcelain"], 500);
  if (output === null) return null;
  return parseGitStatusOutput(output);
}

/**
 * Get git status with caching (per cwd).
 * Returns cached value if within TTL, otherwise triggers async fetch.
 * This is designed for synchronous render() calls - returns last known value
 * while refreshing in background.
 * `cwd` is the repo the footer is showing (ctx.cwd); it defaults to the
 * process cwd, matching the pre-per-cwd behavior.
 */
export function getGitStatus(
  providerBranch: string | null,
  cwd: string = process.cwd(),
): GitStatus {
  const now = Date.now();
  const branch = getCurrentBranch(providerBranch, cwd);
  const cachedStatus = cachedStatusByCwd.get(cwd);

  if (cachedStatus && now - cachedStatus.timestamp < CACHE_TTL_MS) {
    return {
      branch,
      staged: cachedStatus.staged,
      unstaged: cachedStatus.unstaged,
      untracked: cachedStatus.untracked,
    };
  }

  if (!pendingFetchByCwd.has(cwd)) {
    const fetchId = invalidationCounter; // Capture current counter
    const pending = fetchGitStatus(cwd).then((result) => {
      // Cache result if no invalidation happened (including null for non-git dirs)
      if (fetchId === invalidationCounter) {
        setBounded(
          cachedStatusByCwd,
          cwd,
          result
            ? {
                staged: result.staged,
                unstaged: result.unstaged,
                untracked: result.untracked,
                timestamp: Date.now(),
              }
            : { staged: 0, unstaged: 0, untracked: 0, timestamp: Date.now() },
        );
      }
      pendingFetchByCwd.delete(cwd);
    });
    pendingFetchByCwd.set(cwd, pending);
  }

  // Return last cached or empty
  if (cachedStatus) {
    return {
      branch,
      staged: cachedStatus.staged,
      unstaged: cachedStatus.unstaged,
      untracked: cachedStatus.untracked,
    };
  }

  return { branch, staged: 0, unstaged: 0, untracked: 0 };
}

/**
 * Force refresh git status (call when you know files changed). All cwds:
 * entries are cheap to refetch and a pending fetch must not repopulate a
 * cleared cache (the counter drop-guard), same as before per-cwd keying.
 */
export function invalidateGitStatus(): void {
  cachedStatusByCwd.clear();
  invalidationCounter++; // Increment to invalidate any pending fetches
}

/**
 * Force refresh git branch (call when you know the branch might have
 * changed). All cwds — see invalidateGitStatus.
 */
export function invalidateGitBranch(): void {
  cachedBranchByCwd.clear();
  branchInvalidationCounter++;
}
