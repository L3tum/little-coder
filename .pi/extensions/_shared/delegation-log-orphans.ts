// Scan durable sidecar markers for runs whose owner is gone or whose running
// marker is too old to be live. Owner-liveness and notification dedupe are
// intentionally preserved from the original orphan scan.

import { lstatSync, readdirSync, statSync, type Stats } from "node:fs";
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
import {
  identityMatches,
  indexEntry,
  readOrphanCursor,
  readOrphanIndex,
  rememberIndex,
  writeOrphanCursor,
  writeOrphanIndex,
  type OrphanIndex,
  type OrphanIndexEntry,
} from "./delegation-log-orphan-index.ts";

export {
  ORPHAN_CURSOR_FILE,
  ORPHAN_INDEX_FILE,
  ORPHAN_INDEX_MAX_ENTRIES,
} from "./delegation-log-orphan-index.ts";

/** Maximum state.json content reads in one recovery pass. Directory stat and
 * index-only skips do not consume this budget; a persisted cursor resumes the
 * remaining markers on the next pass. */
export const ORPHAN_SCAN_MAX_STATE_READS = 256;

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
 * mtime slack for the scan's cheap pre-filter (see scanDelegations). Old
 * markers are skipped without a full read only when their verified index
 * disposition is terminal/invalid, or when their raw runId is already in
 * the notified.json dedupe set. An un-notified marker past the window is
 * still read and surfaced once: without that, a crash whose user never
 * started a session between the crash and this window would notify never.
 * Seven days keeps recent crashes (user away a few days) fully covered.
 */
export const ORPHAN_SCAN_MTIME_SLACK_MS = 7 * ORPHAN_RUNNING_MAX_AGE_MS;

function cachedMarkerCanSkip(
  entry: OrphanIndexEntry,
  notified: ReadonlySet<string>,
  outsideWindow: boolean,
): boolean {
  if (entry.status === "terminal" || entry.status === "invalid") return true;
  // A notified running marker is safe to skip only in the old-marker window,
  // matching the original mtime dedupe semantics. Fresh dead-owner markers
  // must still go through the liveness fast-path.
  return outsideWindow && notified.has(entry.runId);
}

/**
 * One walk over the sidecar root producing the orphan list: per-run
 * `state.json` markers still `running` older than ORPHAN_RUNNING_MAX_AGE_MS
 * (the crash signature — covers the fresh-session window where the ledger
 * entries were never flushed).
 * `excludeRunIds` suppresses orphans already surfaced by the in-branch
 * ledger scan (the same run would otherwise notify twice).
 * The walk is cheap even on an unpruned tree: marker writes maintain a
 * bounded, identity-checked disposition index, and old notified markers
 * use the same mtime dedupe window as before. Legacy or hand-crafted
 * markers without a verified index entry are read when reached and then
 * indexed; a persisted cursor bounds each pass and wraps for eventual full
 * coverage. Un-notified markers past the window are still surfaced, and
 * everything inside the window is read exactly as before.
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
  const notified = readNotifiedRunIds(root);
  const previousIndex = readOrphanIndex(root);
  const nextIndex: OrphanIndex = new Map(previousIndex);
  const cursor = readOrphanCursor(root);
  let lastProcessedKey: string | null = cursor;
  let stateReads = 0;
  let stopped = false;
  let nextCursor: string | null = cursor;
  let indexDirty = false;
  let sessionNames: string[];
  try {
    const rootSt = lstatSync(root);
    if (!rootSt.isDirectory()) return orphans;
    sessionNames = readdirSync(root).sort();
  } catch {
    return orphans;
  }

  for (const sessionId of sessionNames) {
    if (stopped) break;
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
      runNames = readdirSync(sessionDir).sort();
    } catch {
      continue;
    }
    for (const dirName of runNames) {
      if (stopped) break;
      if (dirName.startsWith(".lc-claim-")) continue;
      const indexKey = `${sessionId}/${dirName}`;
      // Keys are session/run pairs in sorted traversal order. Skip the
      // already-completed prefix without even statting its state.json.
      if (cursor !== null && indexKey <= cursor) continue;

      const runDirectory = runDir(sessionDir, dirName, { exact: true });
      if (!runDirectory) continue;
      const statePath = join(runDirectory, "state.json");
      let stateSt: Stats;
      try {
        const runSt = lstatSync(runDirectory);
        if (!runSt.isDirectory()) continue;
        stateSt = statSync(statePath);
        if (!stateSt.isFile()) continue;
      } catch {
        continue; // no marker or not a run dir (e.g. a .jsonl sidecar)
      }

      const outsideWindow =
        now - stateSt.mtimeMs >
        ORPHAN_RUNNING_MAX_AGE_MS + ORPHAN_SCAN_MTIME_SLACK_MS;
      // Use a stable scan-start snapshot for lookups. Write-back LRU updates
      // below must not make an entry we have already passed look uncached
      // again later in this same scan.
      const cached = previousIndex.get(indexKey);
      if (cached && identityMatches(cached, stateSt)) {
        if (cachedMarkerCanSkip(cached, notified, outsideWindow)) {
          rememberIndex(nextIndex, indexKey, cached);
          indexDirty = true;
          lastProcessedKey = indexKey;
          continue;
        }
      }

      if (stateReads >= ORPHAN_SCAN_MAX_STATE_READS) {
        stopped = true;
        // Leave the current marker for the next pass. If this is the first
        // marker of a cold pass, an empty cursor means “start at the beginning”.
        nextCursor = lastProcessedKey ?? "";
        break;
      }

      // Always read unindexed/crafted markers: notified.json contains raw
      // run ids, which need not equal the on-disk directory name.
      stateReads++;
      const state = readRunStateAt(sessionDir, dirName);
      lastProcessedKey = indexKey;
      let currentSt = stateSt;
      try {
        currentSt = statSync(statePath);
      } catch {
        /* retain the pre-read identity if the file vanished */
      }
      if (!state) {
        rememberIndex(
          nextIndex,
          indexKey,
          indexEntry(undefined, currentSt, false),
        );
        indexDirty = true;
        continue;
      }

      const isNotified = notified.has(state.runId);
      rememberIndex(
        nextIndex,
        indexKey,
        indexEntry(state, currentSt, isNotified),
      );
      indexDirty = true;
      if (outsideWindow && isNotified) continue;
      if (
        state.status !== "running" ||
        markerIsRetired(state) ||
        excludeRunIds.has(state.runId)
      ) {
        continue;
      }

      // A resume preserves startedAt but re-stamps pid and resumedAt. Use
      // the current owner timestamp for both age and pid-recycling checks.
      const since = runOwnerTimeMs(state, currentSt.mtimeMs);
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
  if (indexDirty) writeOrphanIndex(root, nextIndex);
  if (stopped) writeOrphanCursor(root, nextCursor);
  else if (cursor !== null) writeOrphanCursor(root, null);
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
