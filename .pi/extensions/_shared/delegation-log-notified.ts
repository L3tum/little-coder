// Notification-dedupe marker for orphaned running runs.
// The locked read-modify-write keeps notification best-effort: lock or write
// failures may cause a repeat notice, never a crash.

import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import lockfile from "proper-lockfile";
import { atomicWriteJson } from "./settings-write.mjs";
import { delegationsRoot } from "./delegation-log-layout.ts";

// ---------------------------------------------------------------------------
// Notified-run marker (notification dedupe across launches)
// ---------------------------------------------------------------------------

/**
 * Marker file name: `<root>/notified.json` — a JSON array of runIds that
 * the session_start interruption notification has already fired for. A
 * crash notification must fire exactly ONCE per run: without this marker,
 * a single crashed run re-notifies on every session start (per project)
 * until the user deletes the sidecar dir, or a later successful run
 * terminates its ledger (in-branch scan). The file lives at the sidecar
 * root, where `scanDelegations` skips non-directory entries, so the scan
 * never touches it.
 */
export const NOTIFIED_FILE = "notified.json";
/** Keep the marker bounded: only the most recent N runIds are retained. */
export const NOTIFIED_MAX_RUN_IDS = 200;

/**
 * Read the set of already-notified runIds. Never throws — a missing or
 * malformed file yields an empty set (nothing notified yet).
 */
export function readNotifiedRunIds(root?: string): Set<string> {
  const set = new Set<string>();
  try {
    const parsed = JSON.parse(
      readFileSync(join(root ?? delegationsRoot(), NOTIFIED_FILE), "utf-8"),
    );
    if (Array.isArray(parsed)) {
      for (const id of parsed) {
        if (typeof id === "string" && id) set.add(id);
      }
    }
  } catch {
    /* missing or malformed → nothing notified */
  }
  return set;
}

/**
 * Record `runIds` as notified (persisted at `<root>/notified.json`, atomic
 * 0600 write, deduped, most-recent-N capped). The read-modify-write is
 * wrapped in a proper-lockfile sync lock on the notified.json path itself
 * (the file is re-read UNDER the lock — the outer read in the handler is a
 * fast-path filter, the locked read is authoritative). "Exactly once" is
 * best-effort: lock contention may produce a duplicate notice, but a crash
 * is never the outcome. No-op (no write) when every id was already
 * recorded. Never throws — a lock acquisition failure or a write failure
 * just means the notification may fire again on the next launch.
 */
export function markRunIdsNotified(
  root: string | undefined,
  runIds: Iterable<string>,
): void {
  const rootDir = root ?? delegationsRoot();
  const notifiedPath = join(rootDir, NOTIFIED_FILE);
  // Ensure the directory exists so the lockfile can be created.
  try {
    mkdirSync(rootDir, { recursive: true });
  } catch {
    return; // uncreatable root — skip silently
  }
  let release: (() => void) | undefined;
  try {
    // Lock the file itself (lockfile works on nonexistent files).
    release = lockfile.lockSync(notifiedPath, { realpath: false });
  } catch {
    // Best-effort: if acquiring the lock fails, silently skip (a re-notify
    // is acceptable, a crash is not).
    return;
  }
  try {
    const ids = readNotifiedRunIds(rootDir);
    let added = false;
    for (const id of runIds) {
      if (id && !ids.has(id)) {
        ids.add(id);
        added = true;
      }
    }
    if (!added) return;
    try {
      atomicWriteJson(
        notifiedPath,
        Array.from(ids).slice(-NOTIFIED_MAX_RUN_IDS),
      );
    } catch {
      /* best-effort — a failed marker write is a re-notify, not a crash */
    }
  } finally {
    try {
      release();
    } catch {
      /* best-effort */
    }
  }
}
