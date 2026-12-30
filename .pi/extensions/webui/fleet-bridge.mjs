// Fleet bridge — session tailers (P2, live conversation view).
//
// Per fleet member, the owner tails that member's sessionFile and
// re-emits new complete entries (design: plans/webui-implementation-plan-v2.md
// §3.5). Key invariants:
//   - Keyed by the member's sessionFile path; a changed path re-keys the
//     tailer (TUI /new, /resume). A re-keyed tailer pointing at a file
//     that ALREADY has entries goes quiet (history semantics, no flood);
//     one pointing at a missing file behaves like a fresh pending one.
//   - fs.watch PLUS a fallback mtime/size poll; on change, read from the
//     last byte offset; unflushed partial lines buffer until \n.
//   - Bounded reads only: the initial history read is capped to the last
//     `tailBytes` (default 512 KB) of the file, and a truncation/rewrite
//     (size < offset) re-reads ONLY that bounded tail window — a
//     multi-GB session file is never read whole on any code path.
//     In-window re-emitted entries are deduped client-side by entry id.
//   - History = the LAST `historyLimit` (200) entries; live entries
//     continue from EOF. A file that appears late (fresh TUI sessions
//     buffer in memory until the first assistant flush) is emitted LIVE
//     when it appears (the accepted "blank until first flush" caveat).
//   - INSTANCE TOKEN: the tailer captures the member's token at start (and
//     on every re-POST). Within one process's life the entry's token never
//     changes, so a sync pass or re-POST seeing a DIFFERENT token at the
//     same pid means the pid was recycled — the tailer STOPS (never
//     re-keyed/retargeted at the new process's session file; the pane's
//     browser must re-POST tail to re-arm). Legacy token-less members
//     match token-less tailers (both null).
//
// The byte-level machinery (bounded tail-window read, per-file offset +
// partial-line buffer, shrink/rewrite classification, capped append read)
// lives in _shared/entry-stream.mjs; this module owns the fleet-specific
// tailer state (history, pending, instance token) and the watch/poll loop.
//
// Plain ESM: importable from server.mjs (jiti-loaded extension) and from
// tests. Never throws out of the watch/poll callbacks — a bad read must
// not kill the tail loop.

import { statSync, watch } from "node:fs";
import { createByteTail, tailWindowEntries } from "../_shared/entry-stream.mjs";

const HISTORY_LIMIT_DEFAULT = 200;
// Bounded-read window for session files (which can be multi-GB on
// long-lived sessions) — mirrors readSessionName in _shared/webui-state.mjs.
const TAIL_BYTES_DEFAULT = 512 * 1024;
// Floor for tailBytes: a window smaller than this can leave history empty
// for normal session lines.
const TAIL_BYTES_MIN = 16 * 1024;
// A JSONL record may span several 1 MiB append reads. Bound the accumulated
// partial record without rejecting legitimate multi-MB tool outputs (the
// existing stream tests exercise 5 MB records).
const ENTRY_BYTES_DEFAULT = 8 * 1024 * 1024;

/**
 * @param {{
 *   onEntry?: (pid: number, entry: Record<string, unknown>) => void,
 *   historyLimit?: number,
 *   pollMs?: number,
 *   tailBytes?: number,
 *   maxEntryBytes?: number,
 * }} [opts]
 * @returns {{
 *   tail: (pid: number, sessionFile: string | null, token?: string) => {history: Array<Record<string, unknown>>, ready: boolean},
 *   untail: (pid: number) => void,
 *   sync: (members: Array<{pid: number, sessionFile?: string | null, token?: string}>) => void,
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
  const maxEntryBytes =
    typeof opts.maxEntryBytes === "number" &&
    Number.isFinite(opts.maxEntryBytes) &&
    opts.maxEntryBytes > 0
      ? Math.max(1, Math.floor(opts.maxEntryBytes))
      : ENTRY_BYTES_DEFAULT;

  /** pid -> tailer */
  const tailers = new Map();

  /** Normalize a captured instance token to a stable comparison value. */
  function tok(token) {
    return typeof token === "string" && token.length > 0 ? token : null;
  }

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
    const entries = tailWindowEntries(t.path, st.size, tailBytes);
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
    t.stream.moveTo(st); // live tailing continues from EOF (unchanged)
    startWatch(t);
    return true;
  }

  function emit(t, entry) {
    if (!onEntry) return;
    try {
      onEntry(t.pid, entry);
    } catch {
      // the emitter must never kill the tail loop
    }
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
    // Identity tracking for same-size rewrite detection (S8): classify
    // using the OLD tracked values (see createByteTail in
    // _shared/entry-stream.mjs) — computed before any update below.
    const change = t.stream.classify(st);
    if (t.pending) {
      // The file exists now — resolve the wait: emit what accumulated (the
      // open pane was promised the first flush) and go live from EOF.
      // Accepted trade-off: a file that appears ALREADY large (beyond the
      // tail window) emits only the in-window entries — a fresh session is
      // normally tiny at its first flush, and we must not read multi-GB.
      const entries = tailWindowEntries(t.path, st.size, tailBytes);
      if (!entries) return; // read raced — stay pending, retry next poll
      t.pending = false;
      t.history = entries.slice(-historyLimit);
      t.stream.moveTo(st);
      startWatch(t);
      for (const e of entries) emit(t, e);
      return;
    }
    if (change === "shrink") {
      // truncated/rewritten in place — re-read ONLY the bounded tail window
      // (same helper + semantics as the initial-tail/pending paths; entries
      // older than the window are not re-emitted, and re-emitted in-window
      // entries are deduped client-side by entry id). Never read from 0:
      // the file may be multi-GB even after the shrink.
      const entries = tailWindowEntries(t.path, st.size, tailBytes);
      if (!entries) return; // read raced a rewrite — retry next poll
      t.stream.moveTo(st);
      t.history = entries.slice(-historyLimit);
      for (const e of entries) emit(t, e);
      return;
    }
    if (change === "unchanged") {
      t.stream.noteIdentity(st);
      return;
    }
    // appended: read the new bytes from the tracked offset (capped).
    const chunk = t.stream.readAppend(t.path, st);
    if (!chunk) return; // raced a rewrite (shrink) — next poll retries
    for (const e of t.stream.feed(chunk)) emit(t, e);
  }

  function makeTailer(pid, path, token) {
    return {
      pid,
      path: path && typeof path === "string" ? path : null,
      /** Captured member instance token (null = legacy token-less). A
       *  sync/re-POST seeing a different token at this pid = recycled pid
       *  → the tailer is stopped, never retargeted (see the header). */
      token: tok(token),
      /** Byte-stream state (offset, partial-line buffer, stat identity) —
       *  see createByteTail in _shared/entry-stream.mjs. */
      stream: createByteTail({ maxBytes: maxEntryBytes }),
      watch: null,
      timer: null,
      /** [] until first successful read; null = never read (pending) */
      history: null,
      /** file did not exist at tail time — emit entries when it appears */
      pending: false,
    };
  }

  function startTailer(pid, path, token) {
    const t = makeTailer(pid, path, token);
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

  function tail(pid, sessionFile, token) {
    const existing = tailers.get(pid);
    if (existing) {
      // Re-POST (e.g. browser reconnect after failover): same tailer. If
      // the fleet now reports a different path, sync() re-keys on its next
      // pass — but apply it immediately for the reconnect case.
      if (existing.token !== tok(token)) {
        // The pid was recycled (the original member's token is gone): STOP
        // the old tailer and start fresh for the new instance at the new
        // token — never keep streaming the old process's file, and never
        // silently retarget the old tailer (see the header).
        stopTailer(pid);
      } else {
        if (existing.path !== (sessionFile ?? null) && sessionFile) {
          rekey(existing, sessionFile);
        }
        return {
          history: existing.history ?? [],
          ready: existing.history !== null,
        };
      }
    }
    const t = startTailer(pid, sessionFile, token);
    return { history: t.history ?? [], ready: t.history !== null };
  }

  /** Re-key an existing tailer onto a new sessionFile (TUI /new, /resume). */
  function rekey(t, newPath) {
    stopWatch(t);
    t.path = newPath;
    t.stream.resetOffset();
    // Existing file → quiet history semantics (no flood of an old session);
    // missing file → pending, emit live when the first flush lands.
    t.history = null;
    t.pending = false;
    if (!initFromExisting(t)) t.pending = true;
    startWatch(t);
  }

  /**
   * Align tailers with the live fleet: drop tailers for gone members,
   * STOP tailers whose member re-registered under a DIFFERENT instance
   * token (recycled pid — never retarget, see the header), re-key tailers
   * whose sessionFile changed, resolve pending tailers whose member now
   * reports a path.
   */
  function sync(members) {
    const byPid = new Map();
    for (const m of members ?? []) {
      if (m && typeof m.pid === "number") byPid.set(m.pid, m);
    }
    for (const [pid, t] of tailers) {
      const member = byPid.get(pid);
      if (!member) {
        stopTailer(pid);
        continue;
      }
      // Token identity: a different token at the same pid means the
      // original member is gone and the pid was recycled — stop the
      // tailer rather than re-keying it onto the new process's session
      // file (a re-POST tail re-arms it at the new token; the pane's
      // browser does that). Legacy token-less (null === null) is unchanged.
      if (t.token !== tok(member.token)) {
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
    for (const pid of tailers.keys()) stopTailer(pid);
  }

  return {
    tail,
    untail: (pid) => stopTailer(pid),
    sync,
    close,
    tailedPids: () => [...tailers.keys()],
  };
}
