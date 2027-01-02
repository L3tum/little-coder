// Persistent bounded disposition index shared by marker writers and orphan scans.

import { readFileSync, type Stats } from "node:fs";
import { join } from "node:path";
import { markerIsRetired } from "./delegation-log-liveness.ts";
import type { RunState } from "./delegation-log-state.ts";
import { atomicWriteJson } from "./settings-write.mjs";

export const ORPHAN_INDEX_FILE = "orphan-index.json";
export const ORPHAN_CURSOR_FILE = "orphan-cursor.json";
export const ORPHAN_INDEX_MAX_ENTRIES = 1_000;

export type OrphanIndexStatus = "running" | "terminal" | "invalid";

export interface OrphanIndexEntry {
  runId: string;
  status: OrphanIndexStatus;
  notified: boolean;
  mtimeMs: number;
  size: number;
  ino: number;
  ctimeMs: number;
}

export type OrphanIndex = Map<string, OrphanIndexEntry>;

export function identityMatches(entry: OrphanIndexEntry, st: Stats): boolean {
  return (
    entry.mtimeMs === st.mtimeMs &&
    entry.size === st.size &&
    entry.ino === st.ino &&
    entry.ctimeMs === st.ctimeMs
  );
}

export function indexEntry(
  state: RunState | undefined,
  st: Stats,
  notified: boolean,
): OrphanIndexEntry {
  return {
    runId: state?.runId ?? "",
    status: !state
      ? "invalid"
      : state.status === "running" && !markerIsRetired(state)
        ? "running"
        : "terminal",
    notified,
    mtimeMs: st.mtimeMs,
    size: st.size,
    ino: st.ino,
    ctimeMs: st.ctimeMs,
  };
}

export function rememberIndex(
  index: OrphanIndex,
  key: string,
  entry: OrphanIndexEntry,
): void {
  index.delete(key);
  index.set(key, entry);
  while (index.size > ORPHAN_INDEX_MAX_ENTRIES) {
    const oldest = index.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    index.delete(oldest);
  }
}

export function readOrphanIndex(root: string): OrphanIndex {
  const index: OrphanIndex = new Map();
  try {
    const parsed = JSON.parse(
      readFileSync(join(root, ORPHAN_INDEX_FILE), "utf8"),
    ) as { entries?: unknown } | unknown[];
    const rows = Array.isArray(parsed) ? parsed : parsed.entries;
    if (!Array.isArray(rows)) return index;
    for (const row of rows) {
      if (!row || typeof row !== "object") continue;
      const value = row as Record<string, unknown>;
      if (
        typeof value.path !== "string" ||
        typeof value.runId !== "string" ||
        (value.status !== "running" &&
          value.status !== "terminal" &&
          value.status !== "invalid") ||
        typeof value.notified !== "boolean" ||
        typeof value.mtimeMs !== "number" ||
        typeof value.size !== "number" ||
        typeof value.ino !== "number" ||
        typeof value.ctimeMs !== "number"
      ) {
        continue;
      }
      rememberIndex(index, value.path, {
        runId: value.runId,
        status: value.status,
        notified: value.notified,
        mtimeMs: value.mtimeMs,
        size: value.size,
        ino: value.ino,
        ctimeMs: value.ctimeMs,
      });
    }
  } catch {
    /* missing/malformed index is simply a cold scan */
  }
  return index;
}

export function readOrphanCursor(root: string): string | null {
  try {
    const parsed = JSON.parse(
      readFileSync(join(root, ORPHAN_CURSOR_FILE), "utf8"),
    ) as { cursor?: unknown };
    return typeof parsed.cursor === "string" && parsed.cursor.length <= 2048
      ? parsed.cursor
      : null;
  } catch {
    return null;
  }
}

export function writeOrphanCursor(root: string, cursor: string | null): void {
  try {
    atomicWriteJson(join(root, ORPHAN_CURSOR_FILE), { version: 1, cursor });
  } catch {
    /* a cursor is only a scan optimization/backstop */
  }
}

export function writeOrphanIndex(root: string, index: OrphanIndex): void {
  try {
    atomicWriteJson(join(root, ORPHAN_INDEX_FILE), {
      version: 1,
      entries: Array.from(index, ([path, entry]) => ({ path, ...entry })),
    });
  } catch {
    /* indexing is an optimization; recovery remains correct without it */
  }
}

/** Record a marker write without making marker persistence depend on the
 * index. The caller supplies the exact on-disk directory name, so crafted
 * names and their raw run ids remain distinct. */
export function recordOrphanIndex(
  root: string,
  sessionId: string,
  dirName: string,
  state: RunState,
  st: Stats,
): void {
  try {
    const index = readOrphanIndex(root);
    rememberIndex(
      index,
      `${sessionId}/${dirName}`,
      indexEntry(state, st, false),
    );
    writeOrphanIndex(root, index);
  } catch {
    /* best-effort optimization */
  }
}
