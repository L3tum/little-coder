// Entry stream — shared byte-level core for streaming JSONL session-entry
// files (session transcripts) incrementally.
//
// Extracted from the fleet web-UI session tailer (webui/fleet-bridge.mjs)
// so the bounded-read / offset-tracking / shrink-handling discipline lives
// in one place. Design invariants (preserved verbatim from that reader):
//
//   - Session files grow by newline-terminated JSONL lines and can be
//     multi-GB on long-lived sessions, so NO code path reads a whole file:
//     the initial/rewind read is bounded to a tail window (last N bytes,
//     partial first line dropped) and steady-state appends are read from
//     the tracked byte offset with a per-read cap.
//   - A partial line is buffered until its newline arrives; each complete
//     \n-terminated line is parsed exactly once, and malformed / non-object
//     lines are skipped (a bad line must never break the tail).
//   - File shrink / in-place rewrite (size < offset, inode change, or
//     same-size mtime change) is detected from stat identity and handled by
//     re-reading ONLY the bounded tail window — never from byte 0 (the file
//     may be multi-GB even after the shrink).
//   - Nothing here throws: a bad read returns null and the caller retries
//     on its next poll.
//
// Plain ESM, importable from the jiti-loaded extension modules (via
// relative path) and from vitest. No state at module scope.

import { closeSync, openSync, readSync, statSync } from "node:fs";

/**
 * Cap on a single append read (steady-state tailing path). MB-scale single
 * appends — big tool outputs — drain across successive reads; the line
 * splitter reassembles split lines, so correctness is preserved.
 */
export const MAX_APPEND_READ = 1024 * 1024;

/**
 * Parse the complete JSONL lines in a raw buffer/string into objects.
 * Blank lines are skipped, lines that fail JSON.parse are skipped, and
 * non-object values are dropped (only objects survive). Never throws.
 * @param {Buffer | string} raw
 * @returns {Array<Record<string, unknown>>}
 */
function parseJsonlLines(raw) {
  const out = [];
  const text = typeof raw === "string" ? raw : raw.toString("utf-8");
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue; // malformed line — skip, never break the tail
    }
    if (obj && typeof obj === "object") out.push(obj);
  }
  return out;
}

/**
 * Bounded read: the last `maxBytes` of a file. Never throws — returns null
 * on any error (the caller treats that as "retry later").
 * @param {string} path
 * @param {number} maxBytes
 * @returns {Buffer | null}
 */
function readFileTail(path, maxBytes) {
  let st;
  try {
    st = statSync(path);
  } catch {
    return null;
  }
  const len = Math.min(st.size, maxBytes);
  if (len === 0) return Buffer.alloc(0);
  let fd;
  try {
    fd = openSync(path, "r");
  } catch {
    return null;
  }
  try {
    const buf = Buffer.alloc(len);
    const bytesRead = readSync(fd, buf, 0, len, st.size - len);
    return buf.subarray(0, bytesRead);
  } catch {
    return null;
  } finally {
    try {
      closeSync(fd);
    } catch {
      // ignore close errors
    }
  }
}

/**
 * Parse the complete JSONL entries in a file's tail window. When the file
 * is bigger than the window, the partial first line is dropped (drop
 * everything up to and including the first \n; no \n at all: leave the
 * buffer, the partial line just fails to parse). Never throws.
 * @param {string} path
 * @param {number} size — file size from the CALLER's own stat (for the
 *   partial-first-line decision; the read re-stats, so a concurrent append
 *   between the two stats is safe: the decision only ever drops MORE)
 * @param {number} maxBytes — window size in bytes
 * @returns {Array<Record<string, unknown>> | null} null on read error
 */
export function tailWindowEntries(path, size, maxBytes) {
  const buf = readFileTail(path, maxBytes);
  if (!buf) return null;
  if (size > buf.length) {
    const nl = buf.indexOf(0x0a);
    if (nl >= 0) {
      return parseJsonlLines(buf.subarray(nl + 1));
    }
  }
  return parseJsonlLines(buf);
}

/**
 * Per-file byte-stream state for incremental tailing: the tracked offset,
 * the unflushed partial-line buffer, and the stat identity (ino, mtimeMs)
 * used for same-size rewrite detection.
 *
 * @param {{maxAppendRead?: number, maxBytes?: number}} [opts]
 * @returns {{
 *   state: {offset: number, buffer: Buffer, ino: number | undefined, mtimeMs: number | undefined},
 *   classify: (st: import("node:fs").Stats | null) => "missing"|"shrink"|"unchanged"|"appended",
 *   readAppend: (path: string, st: import("node:fs").Stats) => Buffer | null,
 *   feed: (chunk: Buffer) => Array<Record<string, unknown>>,
 *   moveTo: (st: import("node:fs").Stats) => void,
 *   noteIdentity: (st: import("node:fs").Stats) => void,
 *   resetOffset: () => void,
 * }}
 */
export function createByteTail(opts = {}) {
  const maxAppendRead =
    typeof opts.maxAppendRead === "number" && opts.maxAppendRead > 0
      ? opts.maxAppendRead
      : MAX_APPEND_READ;
  // `maxAppendRead` limits each filesystem read, not the size of a JSONL
  // record.  A record can legitimately span several capped reads, so only an
  // explicit maxBytes option caps the partial record (and complete records).
  // Keeping the default unbounded preserves the existing multi-MB line
  // behaviour while allowing callers with a hostile input stream to bound it.
  const maxBytes =
    typeof opts.maxBytes === "number" &&
    Number.isFinite(opts.maxBytes) &&
    opts.maxBytes > 0
      ? Math.max(1, Math.floor(opts.maxBytes))
      : Number.POSITIVE_INFINITY;

  // Keep a geometrically grown offset buffer for the unterminated record.
  // Incoming chunks are copied once, and capacity grows geometrically instead
  // of Buffer.concat-copying the whole prefix for every feed. The public
  // state.buffer is only a view of this buffer, so inspecting it after each
  // chunk is linear too. A finite maxBytes also bounds the allocation.
  let partialBytes = 0;
  let partialOverflow = false;
  const emptyBuffer = Buffer.alloc(0);
  let partialBuffer = emptyBuffer;

  const clearPartial = () => {
    partialBytes = 0;
    partialOverflow = false;
    partialBuffer = emptyBuffer;
  };
  const ensurePartialCapacity = (required) => {
    if (required <= partialBuffer.length) return;
    let capacity = Math.max(
      required,
      partialBuffer.length === 0 ? 64 : partialBuffer.length * 2,
    );
    if (Number.isFinite(maxBytes)) capacity = Math.min(capacity, maxBytes);
    const next = Buffer.alloc(capacity);
    if (partialBytes > 0) partialBuffer.copy(next, 0, 0, partialBytes);
    partialBuffer = next;
  };
  const appendPartial = (bytes) => {
    if (bytes.length === 0 || partialOverflow) return;
    const remaining = maxBytes - partialBytes;
    const count = Math.min(bytes.length, remaining);
    if (count > 0) {
      ensurePartialCapacity(partialBytes + count);
      bytes.copy(partialBuffer, partialBytes, 0, count);
      partialBytes += count;
    }
    if (bytes.length > remaining) {
      // Keep the bounded prefix for inspection, but discard the complete
      // record when its newline eventually arrives.
      partialOverflow = true;
    }
  };

  const state = {
    offset: 0,
    get buffer() {
      return partialBytes === 0
        ? emptyBuffer
        : partialBuffer.subarray(0, partialBytes);
    },
    set buffer(value) {
      // Retain compatibility with the old mutable state field while routing
      // writes through the same bounded chunk representation.
      clearPartial();
      appendPartial(Buffer.isBuffer(value) ? value : Buffer.from(value));
    },
    /** inode for same-size rewrite detection; undefined until first stat */
    ino: undefined,
    /** mtimeMs for same-size rewrite detection; undefined until first stat */
    mtimeMs: undefined,
  };

  /**
   * Classify a fresh stat against the tracked position. Identity checks are
   * computed from the OLD tracked values (call this before any update).
   *   - "shrink": size < offset, or inode changed, or same-size mtime
   *     changed — the file was truncated/rewritten in place; the caller
   *     re-reads the bounded tail window and moves to EOF.
   *   - "unchanged": size === offset (nothing new; caller refreshes
   *     identity via noteIdentity).
   *   - "appended": size > offset.
   *   - "missing": the stat failed (caller retries next poll).
   */
  function classify(st) {
    if (!st) return "missing";
    const inoChanged = state.ino !== undefined && st.ino !== state.ino;
    const sameSizeMtimeChanged =
      st.size === state.offset &&
      state.mtimeMs !== undefined &&
      st.mtimeMs !== undefined &&
      st.mtimeMs !== state.mtimeMs;
    if (st.size < state.offset || inoChanged || sameSizeMtimeChanged)
      return "shrink";
    if (st.size === state.offset) return "unchanged";
    return "appended";
  }

  /**
   * Read the new bytes [offset, size) capped at maxAppendRead and advance
   * the tracked state (offset, ino, mtimeMs). Returns null when the read
   * raced a rewrite (error, or 0 bytes) — NO state is changed in that case
   * and the caller retries on the next poll.
   * @param {string} path
   * @param {import("node:fs").Stats} st
   * @returns {Buffer | null}
   */
  function readAppend(path, st) {
    let buf;
    let bytesRead;
    try {
      const fd = openSync(path, "r");
      try {
        const len = Math.min(st.size - state.offset, maxAppendRead);
        buf = Buffer.alloc(len);
        bytesRead = readSync(fd, buf, 0, len, state.offset);
      } finally {
        closeSync(fd);
      }
    } catch {
      return null; // raced a rewrite — next poll retries
    }
    if (bytesRead === 0) return null; // raced a rewrite (shrink)
    state.offset += bytesRead;
    state.ino = st.ino;
    state.mtimeMs = st.mtimeMs;
    return buf.subarray(0, bytesRead);
  }

  /**
   * Consume a byte chunk: keep the partial line in the buffer, return the
   * complete \n-terminated lines as parsed entries (each emitted exactly
   * once).
   * @param {Buffer} chunk
   * @returns {Array<Record<string, unknown>>}
   */
  function feed(chunk) {
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    const entries = [];
    let start = 0;
    // Split only the incoming chunk.  Segments belong to the current record
    // until a newline; no accumulated partial data is copied on newline-free
    // feeds.  A record is assembled once, at its terminating newline.
    while (start < data.length) {
      const nl = data.indexOf(0x0a, start);
      const end = nl < 0 ? data.length : nl;
      if (!partialOverflow) appendPartial(data.subarray(start, end));
      if (nl < 0) break;
      if (!partialOverflow && partialBytes > 0) {
        entries.push(
          ...parseJsonlLines(partialBuffer.subarray(0, partialBytes)),
        );
      }
      // Oversized records are skipped through their newline, then the next
      // record starts cleanly.  This also resynchronises after a cap overflow.
      clearPartial();
      start = nl + 1;
    }
    return entries;
  }

  /**
   * Move the stream to EOF of `st` (after a bounded-window re-read or
   * initial read): offset = size, partial-line buffer reset, identity
   * refreshed.
   */
  function moveTo(st) {
    state.offset = st.size;
    clearPartial();
    state.ino = st.ino;
    state.mtimeMs = st.mtimeMs;
  }

  /** Refresh tracked identity without moving (the unchanged-size case). */
  function noteIdentity(st) {
    state.ino = st.ino;
    state.mtimeMs = st.mtimeMs;
  }

  /**
   * Reset the read position for a re-key (new path): offset + partial-line
   * buffer only. The tracked ino/mtimeMs are intentionally KEPT (stale from
   * the old path) — a pending tailer that later resolves uses the
   * bounded-window path, which refreshes identity from a fresh stat, so the
   * stale values are never compared.
   */
  function resetOffset() {
    state.offset = 0;
    clearPartial();
  }

  return {
    state,
    classify,
    readAppend,
    feed,
    moveTo,
    noteIdentity,
    resetOffset,
  };
}
