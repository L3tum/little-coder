// Grandparent-pid resolution for subagent fleet members.
//
// EXTRACTED from webui/index.ts (finding 6): the 650-line orchestrator
// should not own /proc parsing. A subagent is spawned as
// `little-coder --mode json` through the launcher wrapper, so its DIRECT
// parent (process.ppid) is the launcher, not the parent pi runtime the UI
// groups under. The launcher's own ppid (field 4 of
// /proc/<launcherPid>/stat) IS the grandparent.
//
// Linux-only; any failure (non-Linux, procfs unavailable, launcher already
// gone, malformed stat) returns undefined and the UI shows the subagent as
// a standalone card with a subagent badge instead.
//
// Plain dependency-light ESM (node:fs + node:path): importable from
// jiti-loaded TS extensions (types in the sibling webui-parent-pid.d.mts).

import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Parse the ppid (field 4) from a /proc/<pid>/stat line. Field 2 is the
 * comm in parens — it may itself contain spaces/parens, so cut at the LAST
 * `)`; the ppid is the SECOND token after it (state, ppid, …).
 * Malformed lines (no closing paren, non-numeric / non-positive ppid) →
 * null. Pure: no fs, no process — directly unit-testable.
 * @param {string} stat one /proc/<pid>/stat line
 * @returns {number | null}
 */
export function parseStatPpid(stat) {
  if (typeof stat !== "string") return null;
  const close = stat.lastIndexOf(")");
  if (close < 0) return null;
  const tokens = stat
    .slice(close + 1)
    .trim()
    .split(/\s+/);
  // tokens: [state, ppid, pgrp, ...]
  const ppid = Number(tokens[1]);
  return Number.isInteger(ppid) && ppid > 0 ? ppid : null;
}

// Memo: the grandparent pid is CONSTANT for this process's life (a process
// never re-parents under a NEW pid here — the launcher's ppid is fixed at
// fork), so index.ts's former per-tick re-read (every 5 s, and TWICE per
// myMemberFields() call) was pure waste. `undefined` = not computed yet;
// `null` = computed, unresolvable.
let memo;

/**
 * The GRANDPARENT pid of this process (for subagent UI grouping), or
 * undefined when unresolvable (non-Linux, missing /proc entry, malformed
 * stat, ppid <= 1 — an init/reused-pid ppid would group the subagent under
 * the wrong screen). Memoized: /proc is read at most ONCE per process.
 * @returns {number | undefined}
 */
export function subagentParentPid() {
  if (memo === undefined) {
    if (process.platform !== "linux") {
      memo = null;
    } else {
      let ppid = null;
      try {
        ppid = parseStatPpid(
          readFileSync(join("/proc", String(process.ppid), "stat"), "utf-8"),
        );
      } catch {
        ppid = null;
      }
      memo = ppid !== null && ppid > 1 ? ppid : null;
    }
  }
  return memo === null ? undefined : memo;
}

/** Test hook: forget the memo so a test can observe a fresh read. */
export function __resetSubagentParentPidCache() {
  memo = undefined;
}
