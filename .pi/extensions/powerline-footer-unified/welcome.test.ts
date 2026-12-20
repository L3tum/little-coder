// TTL-cache tests for the welcome startup sweeps (welcome.ts).
//
// The branding header calls discoverLoadedCounts()/getRecentSessions() on
// every session_start (startup + two deferred title re-assertions) AND every
// turn_start/turn_end; the powerline startup header/overlay call them too.
// These tests pin the cache contract that keeps that from becoming a full
// filesystem sweep per turn:
//   - within the TTL window every surface shares ONE sweep result (same
//     cached reference — a re-sweep would produce a fresh object);
//   - after the TTL (or an explicit clear) the sweep re-runs and picks up
//     new files;
//   - staleness inside the window is cosmetic-only (header lines; nothing
//     security-relevant is cached).
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  WELCOME_SWEEP_MAX_AGE_MS,
  _clearWelcomeSweepCacheForTests,
  discoverLoadedCounts,
  discoverLoadedCountsCached,
  getRecentSessionsCached,
} from "./welcome.ts";

const prevHome = process.env.HOME;
const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
let home: string;
let cwdDir: string;

beforeEach(() => {
  vi.useFakeTimers(); // freeze Date.now so the TTL window is deterministic
  home = mkdtempSync(join(tmpdir(), "lc-welcome-home-"));
  cwdDir = mkdtempSync(join(tmpdir(), "lc-welcome-cwd-"));
  process.env.HOME = home;
  // Keep the sweep (and _shared/session-files' default agent dir) inside
  // the temp home — the real ~/.pi is never touched.
  process.env.PI_CODING_AGENT_DIR = join(home, ".pi", "agent");
  _clearWelcomeSweepCacheForTests();
});

afterEach(() => {
  vi.useRealTimers();
  if (prevHome === undefined) delete process.env.HOME;
  else process.env.HOME = prevHome;
  if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
  rmSync(home, { recursive: true, force: true });
  rmSync(cwdDir, { recursive: true, force: true });
});

function writeHomeAgentsMd(): void {
  mkdirSync(join(home, ".pi", "agent"), { recursive: true });
  writeFileSync(join(home, ".pi", "agent", "AGENTS.md"), "# ctx\n");
}

describe("welcome sweep TTL cache", () => {
  // NOTE: discoverLoadedCounts also scans process.cwd() (the repo under
  // vitest — with its own AGENTS.md / .pi/extensions), so every assertion
  // is a DELTA against the first sweep's baseline, never an absolute count.
  it("serves the cached sweep result inside the TTL window (no re-sweep)", () => {
    const first = discoverLoadedCountsCached();
    // A new context file lands AFTER the sweep…
    writeHomeAgentsMd();
    // …but within the window every caller shares the SAME cached object
    // (same reference ⇒ no filesystem sweep happened).
    expect(discoverLoadedCountsCached()).toBe(first);
    expect(discoverLoadedCountsCached().contextFiles).toBe(first.contextFiles);
  });

  it("re-sweeps after the TTL window and sees the new files", () => {
    const baseline = discoverLoadedCountsCached().contextFiles;
    writeHomeAgentsMd();
    vi.advanceTimersByTime(WELCOME_SWEEP_MAX_AGE_MS);
    expect(discoverLoadedCountsCached().contextFiles).toBe(baseline + 1);
  });

  it("_clearWelcomeSweepCacheForTests forces an immediate re-sweep", () => {
    const baseline = discoverLoadedCountsCached().contextFiles;
    writeHomeAgentsMd();
    _clearWelcomeSweepCacheForTests();
    expect(discoverLoadedCountsCached().contextFiles).toBe(baseline + 1);
  });

  it("the cached value equals a fresh uncached sweep at any instant", () => {
    writeHomeAgentsMd();
    const fresh = discoverLoadedCounts();
    const cached = discoverLoadedCountsCached();
    expect(cached).toEqual(fresh);
  });

  it("recent sessions: cached reference is shared in-window, refreshed after", () => {
    const first = getRecentSessionsCached(3);
    expect(first).toEqual([]);
    mkdirSync(join(home, ".pi", "agent", "sessions", "--x--"), {
      recursive: true,
    });
    writeFileSync(
      join(home, ".pi", "agent", "sessions", "--x--", "s1.jsonl"),
      '{"type":"session"}\n',
    );
    expect(getRecentSessionsCached(3)).toBe(first); // in-window: no re-sweep
    vi.advanceTimersByTime(WELCOME_SWEEP_MAX_AGE_MS);
    expect(getRecentSessionsCached(3)).not.toBe(first); // re-swept
  });

  it("a different maxCount re-sweeps instead of serving a wrong-sized list", () => {
    getRecentSessionsCached(3);
    const five = getRecentSessionsCached(5);
    expect(five).toEqual([]);
    // Same size again within the window: back to the cached reference.
    expect(getRecentSessionsCached(5)).toBe(five);
  });
});
