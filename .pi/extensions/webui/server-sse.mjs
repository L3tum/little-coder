/** SSE response backpressure tracking for the Web-UI event stream. */

/**
 * SSE connection tracked by the backpressure registry.
 *
 * @typedef {{
 *   res: import("node:http").ServerResponse,
 *   pending: number,
 *   dropped: boolean
 * }} SseConn
 */

/**
 * SSE backpressure registry: tracks per-connection pending bytes and drops
 * consumers that buffer beyond `maxBufferedBytes`.
 *
 * Rationale: loopback-only dashboard; the browser's EventSource
 * auto-reconnects and the client re-fetches full state on reconnect, so
 * dropping a stalled consumer is safe and self-healing.
 *
 * @param {{ maxBufferedBytes?: number }} [opts]
 * @returns {{
 *   add: (res: import("node:http").ServerResponse) => SseConn,
 *   send: (conn: SseConn, text: string) => void,
 *   remove: (conn: SseConn) => void,
 *   closeAll: () => void,
 *   size: () => number,
 *   conns: Set<SseConn>
 * }}
 */
export function createSseRegistry({ maxBufferedBytes = 1_048_576 } = {}) {
  /** @type {Set<SseConn>} */
  const conns = new Set();

  /**
   * @param {import("node:http").ServerResponse} res
   * @returns {SseConn}
   */
  function add(res) {
    /** @type {SseConn} */
    const conn = { res, pending: 0, dropped: false };
    res.on("drain", () => {
      conn.pending = 0;
    });
    conns.add(conn);
    return conn;
  }

  /**
   * @param {SseConn} conn
   * @param {string} text
   */
  function send(conn, text) {
    if (conn.dropped) return;
    try {
      const ok = conn.res.write(text);
      if (ok === false) {
        conn.pending += Buffer.byteLength(text);
        if (conn.pending > maxBufferedBytes) drop(conn);
      }
    } catch {
      // write error (socket destroyed) — the req "close" handler cleans up
    }
  }

  /** @param {SseConn} conn */
  function drop(conn) {
    conn.dropped = true;
    remove(conn);
    try {
      conn.res.end();
    } catch {
      // already closed
    }
  }

  /** @param {SseConn} conn */
  function remove(conn) {
    conns.delete(conn);
  }

  /** Drop all tracked connections. */
  function closeAll() {
    for (const conn of [...conns]) drop(conn);
  }

  /** @returns {number} */
  function size() {
    return conns.size;
  }

  return { add, send, remove, closeAll, size, conns };
}
