/**
 * Type declarations for entry-stream.mjs (bounded JSONL tail reads +
 * per-file byte-stream state for incremental tailing).
 */
import type { Stats } from "node:fs";

/** 1 MiB — default cap on a single incremental append read. */
export const MAX_APPEND_READ: number;

/**
 * Parse the complete JSONL entries in a file's tail window. When the file
 * is bigger than the window, the partial first line is dropped.
 * Never throws; null on read error.
 * @param size file size from the CALLER's own stat (partial-first-line
 *   decision; the read re-stats, so a concurrent append is safe)
 */
export function tailWindowEntries(
  path: string,
  size: number,
  maxBytes: number,
): Array<Record<string, unknown>> | null;

/**
 * Per-file byte-stream state for incremental tailing: the tracked offset,
 * the unflushed partial-line buffer, and the stat identity (ino, mtimeMs)
 * used for same-size rewrite detection. `maxBytes` optionally caps both a
 * partial record and a complete record; `maxAppendRead` remains the per-read
 * filesystem cap.
 */
export function createByteTail(opts?: {
  /** Maximum bytes read from the file in one append read (default 1 MiB). */
  maxAppendRead?: number;
  /** Optional byte cap for each partial or complete JSONL record. */
  maxBytes?: number;
}): {
  state: {
    offset: number;
    buffer: Buffer;
    ino: number | undefined;
    mtimeMs: number | undefined;
  };
  classify: (
    st: Stats | null,
  ) => "missing" | "shrink" | "unchanged" | "appended";
  readAppend: (path: string, st: Stats) => Buffer | null;
  feed: (chunk: Buffer) => Array<Record<string, unknown>>;
  moveTo: (st: Stats) => void;
  noteIdentity: (st: Stats) => void;
  resetOffset: () => void;
};
