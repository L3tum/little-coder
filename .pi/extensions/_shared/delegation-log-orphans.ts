// Scan durable sidecar markers for runs whose owner is gone or whose running
// marker is too old to be live. Owner-liveness and notification dedupe are
// intentionally preserved from the original orphan scan.

import { lstatSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { delegationsRoot, runDir } from "./delegation-log-layout.ts";
import {
  markerHasLiveOwner,
  markerIsRetired,
  markerOwnerGone,
  RUN_MARKER_MAX_AGE_MS,
  runOwnerTimeMs,
} from "./delegation-log-liveness.ts";
import { readNotifiedRunIds } from "./delegation-log-notified.ts";
import { readRunStateAt, type RunState } from "./delegation-log-state.ts";

// ---------------------------------------------------------------------------
// Orphan scan
// ---------------------------------------------------------------------------

/** A `state.json` still marked `running` past the orphan age limit. */
interface OrphanedRun {
  runId: string;
  /** Sanitized session id (the sidecar dir name). */
  sessionId: string;
  state: RunState;
  statePath: string;
  ageMs: number;
}

/**
 * A pipeline run is only live while its owning process is alive, and a run
 * wedged for 24 h without user intervention is treated as dead for scan
 * purposes — the per-phase watchdog is disabled by default (no time budget
 * bounds a phase), so a wedged-but-attached run is the only way a marker
 * this old could still be live. The worst case is one spurious "interrupted
 * run" notification about an abandoned wedged run; the notified.json dedupe
 * keeps it a one-time notice.
 */
export const ORPHAN_RUNNING_MAX_AGE_MS = RUN_MARKER_MAX_AGE_MS;

/**
 * mtime slack for the scan's cheap pre-filter (see scanDelegations): a
 * `state.json` not touched within ORPHAN_RUNNING_MAX_AGE_MS + this window
 * is skipped WITHOUT a full read ONLY when its runId is already in the
 * notified.json dedupe set — the skip is safe precisely because the
 * notification already fired for that run, so the read could only
 * re-surface a run the dedupe already marked. An un-notified marker past
 * the window is still read and surfaced once (one-time cost): without
 * that, a crash whose user never started a session between the crash and
 * this window would notify never. 7 days keeps recent crashes (user away
 * a few days) fully covered.
 */
export const ORPHAN_SCAN_MTIME_SLACK_MS = 7 * ORPHAN_RUNNING_MAX_AGE_MS;

/**
 * One walk over the sidecar root producing the orphan list: per-run
 * `state.json` markers still `running` older than ORPHAN_RUNNING_MAX_AGE_MS
 * (the crash signature — covers the fresh-session window where the ledger
 * entries were never flushed).
 * `excludeRunIds` suppresses orphans already surfaced by the in-branch
 * ledger scan (the same run would otherwise notify twice).
 * The walk is cheap even on an unpruned tree: a `state.json` whose mtime
 * is older than ORPHAN_RUNNING_MAX_AGE_MS + ORPHAN_SCAN_MTIME_SLACK_MS is
 * stat-only and never fully read — but ONLY when its runId is already in
 * the notified.json dedupe set (loaded once per scan; the skip is safe
 * because the notification already fired for that run). A marker past the
 * window that was never notified is still read and surfaced (one-time
 * cost, then deduped by the notified.json marker). Everything inside the
 * window is read exactly as before.
 * Never deletes anything — sidecars are retained (the dir is safe for the
 * user to delete). Never throws — a missing root or a permission error
 * yields an empty list.
 */
export function scanDelegations(
  root: string = delegationsRoot(),
  now: number = Date.now(),
  excludeRunIds: ReadonlySet<string> = new Set(),
): OrphanedRun[] {
  const orphans: OrphanedRun[] = [];
  // Load the notified-run dedupe set ONCE per scan: the mtime pre-filter
  // may skip a full read only for markers the notification already fired
  // for (an un-notified marker must be read even past the window, or its
  // crash notification could be skipped forever).
  const notified = readNotifiedRunIds(root);
  let sessionNames: string[];
  try {
    const rootSt = lstatSync(root);
    if (!rootSt.isDirectory()) return orphans;
    sessionNames = readdirSync(root);
  } catch {
    return orphans;
  }
  for (const sessionId of sessionNames) {
    const sessionDir = runDir(root, sessionId, { exact: true });
    if (!sessionDir) continue;
    let st;
    try {
      st = lstatSync(sessionDir);
    } catch {
      continue; // vanished between readdir and stat
    }
    if (!st.isDirectory()) continue;
    let runNames: string[];
    try {
      runNames = readdirSync(sessionDir);
    } catch {
      continue;
    }
    for (const dirName of runNames) {
      if (dirName.startsWith(".lc-claim-")) continue;
      const runDirectory = runDir(sessionDir, dirName, { exact: true });
      if (!runDirectory) continue;
      const statePath = join(runDirectory, "state.json");
      let state: RunState | undefined;
      try {
        const runSt = lstatSync(runDirectory);
        if (!runSt.isDirectory()) continue;
        const stateSt = statSync(statePath);
        // Read the marker before applying notification dedupe: notified
        // sets contain raw run ids, while this loop's dirName may be a
        // crafted name different from state.runId.
        state = readRunStateAt(sessionDir, dirName);
        if (!state) continue;
        if (
          now - stateSt.mtimeMs >
            ORPHAN_RUNNING_MAX_AGE_MS + ORPHAN_SCAN_MTIME_SLACK_MS &&
          notified.has(state.runId)
        ) {
          continue;
        }
      } catch {
        continue; // no marker or not a run dir (e.g. a .jsonl sidecar)
      }
      if (
        !state ||
        state.status !== "running" ||
        markerIsRetired(state) ||
        excludeRunIds.has(state.runId)
      ) {
        continue;
      }
      let mtimeMs = now;
      try {
        mtimeMs = statSync(statePath).mtimeMs;
      } catch {
        /* keep fallback */
      }
      // A resume preserves startedAt but re-stamps pid and resumedAt. Use
      // the current owner timestamp for both age and pid-recycling checks.
      const since = runOwnerTimeMs(state, mtimeMs);
      const ageMs = now - since;
      const liveOwner = markerHasLiveOwner(state, since);
      const ownerGone = markerOwnerGone(state, since);
      // Never let the age backstop override a provably live owner. Without
      // a live owner, a dead/recycled pid is immediately fresh; pre-pid
      // legacy markers use the 24 h age backstop.
      if (!liveOwner && (ownerGone || ageMs > ORPHAN_RUNNING_MAX_AGE_MS)) {
        orphans.push({
          runId: state.runId,
          sessionId,
          state,
          statePath,
          ageMs,
        });
      }
    }
  }
  return orphans;
}

/** `state.json` markers still `running` past the orphan age limit. */
export function orphanedRunningRuns(
  root: string = delegationsRoot(),
  now: number = Date.now(),
  excludeRunIds: ReadonlySet<string> = new Set(),
): OrphanedRun[] {
  return scanDelegations(root, now, excludeRunIds);
}
