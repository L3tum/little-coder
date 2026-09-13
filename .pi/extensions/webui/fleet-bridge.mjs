// Fleet bridge — session tailers (P2, live conversation view).
//
// Per fleet member, the owner tails that member's sessionFile and re-emits
// new complete entries. Design (plans/webui-implementation-plan-v2.md §3.5):
//   - Keyed by the fleet entry's sessionFile path; a changed path re-keys the
//     tailer (covers TUI /new, /resume).
//   - fs.watch on the file PLUS a fallback mtime/size poll (watch is
//     unreliable on some filesystems); on change, read from the last byte
//     offset.
//   - Unflushed partial-line buffer; each complete \n-terminated line is
//     parsed and emitted exactly once. (Steady-state session writes are
//     single-line appendFileSync.)
//   - On tail(): if the file exists, the reply carries the LAST `historyLimit`
//     (200) entries as bounded history and live entries continue from EOF.
//     The initial read is bounded to the last `tailBytes` (default 512 KB)
//     of the file — a multi-GB session file is never read whole.
//     If the file does not exist yet (fresh TUI sessions are buffered in
//     memory until the first assistant flush), the tailer waits; when the
//     file appears, its entries are emitted LIVE (that first flush must show
//     in the open pane — the accepted "blank until first flush" caveat).
//   - A re-keyed tailer (path changed) pointing at a file that already has
//     entries goes quiet (history semantics, no flood); a re-keyed tailer
//     pointing at a still-missing file behaves like a fresh pending one.
//   - Truncation/rewrite of the same path (size < offset) re-reads and
//     re-emits ONLY the bounded tail window — the same bounded-read
//     discipline as the initial read (a multi-GB file is never read whole on
//     any code path). In-window entries are deduped client-side by entry id.
//
// Plain ESM: importable from server.mjs (jiti-loaded extension) and from
// tests. Never throws out of the watch/poll callbacks — a bad read must not
// kill the tail loop.

import { closeSync, openSync, readSync, statSync, watch } from "node:fs";

const HISTORY_LIMIT_DEFAULT = 200;
// Bounded-read window for session files (which can be multi-GB on
// long-lived sessions) — mirrors readSessionName in _shared/webui-state.mjs.
const TAIL_BYTES_DEFAULT = 512 * 1024;
// Floor for tailBytes: a window smaller than this can leave history empty
// for normal session lines.
const TAIL_BYTES_MIN = 16 * 1024;

/**
 * Cap on the per-poll append read (steady-state tailing path). MB-scale
 * single appends — big tool outputs — drain across successive 2 s polls;
 * `consume()` reassembles split lines, so correctness is preserved.
 */
const MAX_APPEND_READ = 1024 * 1024;

/**
 * @param {{
 *   onEntry?: (pid: number, entry: Record<string, unknown>) => void,
 *   historyLimit?: number,
 *   pollMs?: number,
 *   tailBytes?: number,
 * }} [opts]
 * @returns {{
 *   tail: (pid: number, sessionFile: string | null) => {history: Array<Record<string, unknown>>, ready: boolean},
 *   untail: (pid: number) => void,
 *   sync: (members: Array<{pid: number, sessionFile?: string | null}>) => void,
 *   close: () => void,
 *   tailedPids: () => number[],
 * }}
 */
export function createSessionTailers(opts = {}) {
  const onEntry = opts.onEntry;
  const historyLimit =
    typeof opts.historyLimit === "number" && opts.historyLimit > 0
      ? opts.historyLimit
      : HISTORY_LIMIT_DEFAULT;
  const pollMs =
    typeof opts.pollMs === "number" && opts.pollMs > 0 ? opts.pollMs : 2000;
  // Bounded-read window for the initial history read. Invalid values
  // (non-number / <= 0) fall back to the default; valid values below
  // TAIL_BYTES_MIN are clamped up so history can't be empty for normal lines.
  const tailBytes =
    typeof opts.tailBytes === "number" &&
    Number.isFinite(opts.tailBytes) &&
    opts.tailBytes > 0
      ? Math.max(opts.tailBytes, TAIL_BYTES_MIN)
      : TAIL_BYTES_DEFAULT;

  /** pid -> tailer */
  const tailers = new Map();

  function stopWatch(t) {
    if (t.watch) {
      try {
        t.watch.close();
      } catch {
        // already closed
      }
      t.watch = null;
    }
  }

  function startWatch(t) {
    stopWatch(t);
    if (!t.path) return;
    try {
      t.watch = watch(t.path, () => {
        // watch events are noisy/lossy — the read-from-offset is the truth
        try {
          pollOnce(t);
        } catch {
          // never throw out of the watcher
        }
      });
      t.watch.on("error", () => {
        // watch failed (file removed, fs limits) — the fallback poll covers it
        stopWatch(t);
      });
    } catch {
      // watch unsupported / file missing — the fallback poll covers it
    }
  }

  /**
   * Bounded read: the last `maxBytes` of a file (session files can be
   * multi-GB on long-lived sessions). When the file is bigger than the
   * window, the first line of the returned buffer is partial — the caller
   * must drop everything up to and including the first \n (same design as
   * readSessionName in _shared/webui-state.mjs). Never throws: returns null
   * on any error (the caller treats that as "retry later").
   * @param {string} path
   * @param {number} maxBytes
   * @returns {Buffer | null}
   */
  function readTail(path, maxBytes) {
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
   * is bigger than the window, the partial first line is dropped. Never
   * throws.
   * @param {string} path
   * @param {number} size — file size from the caller's own stat (for the
   *   partial-first-line decision)
   * @returns {Array<Record<string, unknown>> | null} null on read error
   */
  function tailEntries(path, size) {
    const buf = readTail(path, tailBytes);
    if (!buf) return null;
    if (size > buf.length) {
      // Window did not cover the whole file: first line is partial — drop
      // everything up to and including the first \n (no \n at all: leave
      // the buffer, the partial line just fails to parse).
      const nl = buf.indexOf(0x0a);
      if (nl >= 0) {
        return parseLines(buf.subarray(nl + 1));
      }
    }
    return parseLines(buf);
  }

  /**
   * Initialize a tailer against a file that exists NOW: history semantics.
   * Returns true on success (file read), false when the file is still
   * missing (tailer stays pending).
   */
  function initFromExisting(t) {
    let st;
    try {
      st = statSync(t.path);
    } catch {
      return false; // still missing — the fallback poll retries
    }
    const entries = tailEntries(t.path, st.size);
    if (!entries) return false; // raced the file — retry next poll
    // A pending tailer (file appeared later) must emit what it waited for —
    // the client's pane is open and promised the first flush (bounded: only
    // in-window entries of an already-large file are emitted).
    if (t.pending) {
      t.pending = false;
      for (const e of entries) emit(t, e);
    } else {
      t.history = entries.slice(-historyLimit);
    }
    t.offset = st.size; // live tailing continues from EOF (unchanged)
    t.buffer = Buffer.alloc(0);
    t.ino = st.ino;
    t.mtimeMs = st.mtimeMs;
    startWatch(t);
    return true;
  }

  function parseLines(raw) {
    const out = [];
    const text = raw.toString("utf-8");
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

  function emit(t, entry) {
    if (!onEntry) return;
    try {
      onEntry(t.pid, entry);
    } catch {
      // the emitter must never kill the tail loop
    }
  }

  /** Consume a byte chunk: keep the partial line, emit complete lines. */
  function consume(t, chunk) {
    const data = Buffer.concat([t.buffer, chunk]);
    const lastNl = data.lastIndexOf(0x0a);
    if (lastNl < 0) {
      t.buffer = data;
      return;
    }
    t.buffer = data.slice(lastNl + 1);
    const complete = data.slice(0, lastNl + 1);
    for (const e of parseLines(complete)) emit(t, e);
  }

  /** One fallback-poll pass: stat + read-from-offset. Never throws. */
  function pollOnce(t) {
    if (!t.path) return;
    let st;
    try {
      st = statSync(t.path);
    } catch {
      return; // missing — retry next poll
    }
    // Identity tracking for same-size rewrite detection (S8): computed
    // BEFORE overwriting tracked fields so the comparison uses the old values.
    const inoChanged = t.ino !== undefined && st.ino !== t.ino;
    const sameSizeMtimeChanged =
      st.size === t.offset &&
      t.mtimeMs !== undefined &&
      st.mtimeMs !== undefined &&
      st.mtimeMs !== t.mtimeMs;
    if (t.pending) {
      // The file exists now — resolve the wait: emit what accumulated (the
      // open pane was promised the first flush) and go live from EOF.
      // Accepted trade-off: a file that appears ALREADY large (beyond the
      // tail window) emits only the in-window entries — a fresh session is
      // normally tiny at its first flush, and we must not read multi-GB.
      const entries = tailEntries(t.path, st.size);
      if (!entries) return; // read raced — stay pending, retry next poll
      t.pending = false;
      t.history = entries.slice(-historyLimit);
      t.offset = st.size;
      t.buffer = Buffer.alloc(0);
      t.ino = st.ino;
      t.mtimeMs = st.mtimeMs;
      startWatch(t);
      for (const e of entries) emit(t, e);
      return;
    }
    if (st.size < t.offset || inoChanged || sameSizeMtimeChanged) {
      // truncated/rewritten in place — re-read ONLY the bounded tail window
      // (same helper + semantics as the initial-tail/pending paths; entries
      // older than the window are not re-emitted, and re-emitted in-window
      // entries are deduped client-side by entry id). Never read from 0:
      // the file may be multi-GB even after the shrink.
      const entries = tailEntries(t.path, st.size);
      if (!entries) return; // read raced a rewrite — retry next poll
      t.offset = st.size;
      t.buffer = Buffer.alloc(0);
      t.history = entries.slice(-historyLimit);
      t.ino = st.ino;
      t.mtimeMs = st.mtimeMs;
      for (const e of entries) emit(t, e);
      return;
    }
    if (st.size === t.offset) {
      t.ino = st.ino;
      t.mtimeMs = st.mtimeMs;
      return;
    }
    let buf;
    let bytesRead;
    try {
      const fd = openSync(t.path, "r");
      try {
        const len = Math.min(st.size - t.offset, MAX_APPEND_READ);
        buf = Buffer.alloc(len);
        bytesRead = readSync(fd, buf, 0, len, t.offset);
      } finally {
        closeSync(fd);
      }
    } catch {
      return; // raced a rewrite — next poll retries
    }
    if (bytesRead === 0) return; // raced a rewrite (shrink) — next poll retries
    t.offset += bytesRead;
    t.ino = st.ino;
    t.mtimeMs = st.mtimeMs;
    consume(t, buf.subarray(0, bytesRead));
  }

  function makeTailer(pid, path) {
    return {
      pid,
      path: path && typeof path === "string" ? path : null,
      watch: null,
      timer: null,
      offset: 0,
      buffer: Buffer.alloc(0),
      /** [] until first successful read; null = never read (pending) */
      history: null,
      /** file did not exist at tail time — emit entries when it appears */
      pending: false,
      /** inode for same-size rewrite detection (S8); undefined until first stat */
      ino: undefined,
      /** mtimeMs for same-size rewrite detection (S8); undefined until first stat */
      mtimeMs: undefined,
    };
  }

  function startTailer(pid, path) {
    const t = makeTailer(pid, path);
    if (t.path && !initFromExisting(t)) t.pending = true;
    t.timer = setInterval(() => {
      try {
        pollOnce(t);
      } catch {
        // never throw out of the interval
      }
    }, pollMs);
    t.timer.unref?.();
    tailers.set(pid, t);
    return t;
  }

  function stopTailer(pid) {
    const t = tailers.get(pid);
    if (!t) return;
    stopWatch(t);
    if (t.timer) clearInterval(t.timer);
    tailers.delete(pid);
  }

  function tail(pid, sessionFile) {
    const existing = tailers.get(pid);
    if (existing) {
      // Re-POST (e.g. browser reconnect after failover): same tailer. If the
      // fleet now reports a different path, sync() re-keys on its next pass —
      // but apply it immediately for the reconnect case.
      if (existing.path !== (sessionFile ?? null) && sessionFile) {
        rekey(existing, sessionFile);
      }
      return {
        history: existing.history ?? [],
        ready: existing.history !== null,
      };
    }
    const t = startTailer(pid, sessionFile);
    return { history: t.history ?? [], ready: t.history !== null };
  }

  /** Re-key an existing tailer onto a new sessionFile (TUI /new, /resume). */
  function rekey(t, newPath) {
    stopWatch(t);
    t.path = newPath;
    t.offset = 0;
    t.buffer = Buffer.alloc(0);
    // Existing file → quiet history semantics (no flood of an old session);
    // missing file → pending, emit live when the first flush lands.
    t.history = null;
    t.pending = false;
    if (!initFromExisting(t)) t.pending = true;
    startWatch(t);
  }

  /**
   * Align tailers with the live fleet: drop tailers for gone members,
   * re-key tailers whose sessionFile changed, resolve pending tailers whose
   * member now reports a path.
   */
  function sync(members) {
    const byPid = new Map();
    for (const m of members ?? []) {
      if (m && typeof m.pid === "number") byPid.set(m.pid, m);
    }
    for (const [pid, t] of [...tailers]) {
      const member = byPid.get(pid);
      if (!member) {
        stopTailer(pid);
        continue;
      }
      const path =
        member.sessionFile && typeof member.sessionFile === "string"
          ? member.sessionFile
          : null;
      // INVARIANT: re-key fires ONLY when `path` is non-null and different.
      // A member reporting sessionFile: null keeps tailing the old file —
      // safe only because registerMember preserves the existing sessionFile
      // when the caller omits it (`?? existing.sessionFile`). A future
      // change to that preservation would silently break this.
      if (path && path !== t.path) {
        rekey(t, path);
      } else if (!t.path && path) {
        // tailer was waiting for the member to report a path
        t.path = path;
        t.history = null;
        t.pending = false;
        if (!initFromExisting(t)) t.pending = true;
        startWatch(t);
      }
    }
  }

  function close() {
    for (const pid of [...tailers.keys()]) stopTailer(pid);
  }

  return {
    tail,
    untail: (pid) => stopTailer(pid),
    sync,
    close,
    tailedPids: () => [...tailers.keys()],
  };
}
