// Fleet web-UI HTTP server (owner process only, 127.0.0.1 — loopback
// bind hardcoded; no auth beyond a same-origin guard: POST /api/ops and
// /events reject requests whose Origin (or, failing that, Referer) is not
// http://127.0.0.1:<actualPort> / http://localhost:<actualPort>. Requests
// with NEITHER header (curl, tests, other non-browser clients) are
// allowed — browsers always send Origin on POST/SSE. Plain ESM with
// node:http only: importable from
// the jiti-loaded webui/index.ts (sibling resolution) and from plain
// scripts/tests.
//
// P1+P2 surface (see plans/webui-implementation-plan-v2.md §3.5/§3.6):
//   GET  /            → www/index.html   (+ /app.js, /style.css)
//   GET  /health      → { ok: true, ownerPid }   (owner self-check)
//   GET  /events      → SSE: fleet.update {owner, members(+slotHeld)} —
//                        immediate on connect, then ≤1 Hz coalesced
//                        fan-out while the snapshot changes;
//                        entry {pid, entry} — live session entries for
//                        tailed members (all SSE clients; single-user
//                        loopback, the browser filters by the open pane)
//   POST /api/ops     → { op: "tail"|"untail", pid } (owner-level tail set;
//                        tail replies with the bounded last-200 history);
//                        { op: "send", pid, text, deliverAs? }
//                        (queued for the member's 500 ms ops poll — refused
//                        when text starts with `/`, defense-in-depth for
//                        rule 6; refused for web-rpc members, which are
//                        driven via the child_* ops)
//
// Owner-level tail state is deliberately minimal: the `tailed` pid set is
// global to the server (single-user loopback). On owner failover the new
// server starts with an empty set and the browser re-POSTs its tails after
// its EventSource auto-reconnects, so failover stays transparent.
//
// Test seams: `createServer` and `pollMs` are injectable (EADDRINUSE /
// snapshot tests without touching port 15151).

import { createServer } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import {
  expandHome,
  isAllowedDir,
  queueOp,
  readWebUiState,
  WEBUI_PORT,
} from "../_shared/webui-state.mjs";
import { concurrencyStatePath, pidAlive } from "../_shared/concurrency.mjs";
import { createSessionTailers } from "./fleet-bridge.mjs";

const WWW_DIR = join(dirname(fileURLToPath(import.meta.url)), "www");

const CONTENT_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
};

/** Fleet snapshot polling interval (ms) — the ≤1 Hz fan-out cadence. */
export const DEFAULT_FLEET_POLL_MS = 1000;
/** SSE keepalive comment cadence (ms). */
const HEARTBEAT_MS = 15_000;
/** Hard cap on POST /api/ops bodies (bytes). */
const MAX_OP_BODY_BYTES = 256 * 1024;
/**
 * SSE stream-ticket lifetime (ms) — deliberately short-lived: the browser
 * re-mints a ticket on every (re)connect, so a leaked/replayed ticket dies
 * within a minute. Overridable per server via `streamTicketTtlMs` (tests).
 */
const STREAM_TICKET_TTL_MS = 60_000;
/**
 * Bound on PENDING (unredeemed) SSE stream tickets per server instance.
 * Each live SSE connection holds at most ONE pending ticket, so 1000
 * bounds a mint-loop DoS far beyond real usage. Overridable per server
 * via `streamTicketsMax` (tests).
 */
const STREAM_TICKETS_MAX = 1000;

/**
 * Client-facing error sanitizer: absolute path-like tokens (unix `/a/b`
 * and windows `\a\b` runs) are replaced, whitespace collapsed, length
 * capped — local filesystem layout never leaks to the browser. Path
 * segments may contain `=`, `+`, `@` and non-ASCII characters (npm scoped
 * `@scope/pkg+dep` deps, unicode dir names). Deliberate limit: paths with
 * SPACES cannot appear unquoted in these one-token JSON error messages —
 * that case is not handled.
 */
export function sanitizeErrorMessage(msg) {
  return msg
    .replace(/(?:\/[A-Za-z0-9._=@+\u00C0-\uFFFF-]+){2,}/g, "<path>")
    .replace(/(?:\\[A-Za-z0-9._=@+\u00C0-\uFFFF-]+)+/g, "<path>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 300);
}

/**
 * Dispatch table for the `child_*` ops (web-UI child manager). Each
 * handler returns the result object `safeOp` wraps, preserving the exact
 * legacy shapes: child_get_commands → { commands }, child_ext_response →
 * { ok } (throws when the request id is unknown), child_close → { closed },
 * everything else → { data }.
 *
 * @type {Record<string, (body: any, mgr: any, snap: any) => Promise<Record<string, unknown>>>}
 */
const CHILD_OPS = {
  child_spawn: async (b, m) =>
    m.spawnChild({
      cwd: b.cwd,
      initialPrompt: b.initialPrompt,
      model: b.model,
      thinking: b.thinking,
    }),
  child_resume: async (b, m) =>
    m.resumeChild({ cwd: b.cwd, sessionFile: b.sessionFile }),
  child_prompt: async (b, m) => ({
    data: await m.prompt(b.id, b.message, b.behavior),
  }),
  child_steer: async (b, m) => ({ data: await m.steer(b.id, b.message) }),
  child_follow_up: async (b, m) => ({
    data: await m.followUp(b.id, b.message),
  }),
  child_abort: async (b, m) => ({ data: await m.abort(b.id) }),
  child_abort_bash: async (b, m) => ({ data: await m.abortBash(b.id) }),
  child_compact: async (b, m) => ({
    data: await m.compact(b.id, b.customInstructions),
  }),
  child_set_model: async (b, m) => ({
    data: await m.setModel(b.id, b.provider, b.modelId),
  }),
  child_cycle_model: async (b, m) => ({ data: await m.cycleModel(b.id) }),
  child_set_thinking: async (b, m) => ({
    data: await m.setThinkingLevel(b.id, b.level),
  }),
  child_new_session: async (b, m) => ({
    data: await m.newSession(b.id, b.parentSession),
  }),
  child_switch_session: async (b, m) => ({
    data: await m.switchSession(b.id, b.sessionPath),
  }),
  child_fork: async (b, m) => ({ data: await m.fork(b.id, b.entryId) }),
  child_clone: async (b, m) => ({ data: await m.clone(b.id) }),
  child_export_html: async (b, m) => ({
    data: await m.exportHtml(b.id, b.outputPath),
  }),
  child_get_entries: async (b, m) => ({
    data: await m.getEntries(b.id, b.since),
  }),
  child_get_tree: async (b, m) => ({ data: await m.getTree(b.id) }),
  child_get_session_stats: async (b, m) => ({
    data: await m.getSessionStats(b.id),
  }),
  child_set_session_name: async (b, m) => ({
    data: await m.setSessionName(b.id, b.name),
  }),
  child_get_session_id: async (b, m) => ({ data: await m.getSessionId(b.id) }),
  child_get_commands: async (b, m) => ({ commands: await m.getCommands(b.id) }),
  child_ext_pending: async (b, m) => ({ requests: m.pendingExtRequests(b.id) }),
  child_ext_response: async (b, m) => {
    // Type guard BEFORE touching the manager: a string/array `response`
    // would spread garbage (string → index keys) into the child's stdin
    // line even though `type`/`id` are pinned. Sibling handlers throw →
    // safeOp wraps into a 400.
    const resp = b.response ?? {};
    if (
      typeof b.reqId !== "string" ||
      b.reqId.length === 0 ||
      typeof resp !== "object" ||
      resp === null ||
      Array.isArray(resp)
    )
      throw new Error(
        "child_ext_response requires a string reqId and an object response",
      );
    const ok = m.respondExtension(b.id, b.reqId, resp);
    if (!ok) throw new Error("no such web-UI child or request");
    return { ok: true };
  },
  child_close: async (b, m) => ({ closed: m.closeChild(b.id) }),
};

/**
 * Build the current fleet snapshot for `fleet.update`: the live owner +
 * live members (dead pids filtered) with `slotHeld` merged in from the
 * concurrency file (running/idle display — read-only, no separate state
 * channel). Never throws.
 */
export function buildFleetSnapshot() {
  const state = readWebUiState();
  const owner = state && state.owner ? { ...state.owner } : null;
  const members = (state ? state.members : [])
    .filter((m) => pidAlive(m.pid))
    .map((m) => ({
      pid: m.pid,
      startedAt: m.startedAt,
      cwd: m.cwd,
      sessionFile: m.sessionFile ?? null,
      sessionName: m.sessionName ?? null,
      mode: m.mode,
      parentPid: m.parentPid,
      slotHeld: slotsHolding().has(m.pid),
    }));
  return { owner, members };
}

/** Pids currently holding a concurrency slot (never throws). */
function slotsHolding() {
  const out = new Set();
  try {
    const doc = JSON.parse(readFileSync(concurrencyStatePath(), "utf-8"));
    if (doc && Array.isArray(doc.slots)) {
      for (const s of doc.slots) {
        if (s && typeof s === "object" && pidAlive(s.pid)) out.add(s.pid);
      }
    }
  } catch {
    // no concurrency file / malformed → nobody marked running
  }
  return out;
}

/** Bounded entry history the tail reply carries (plan §3.5). */
export const TAIL_HISTORY_LIMIT = 200;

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

/**
 * Start the web-UI server. Resolves to the handle once the port is bound;
 * REJECTS with the listen error (EADDRINUSE included) — the caller (index.ts)
 * must treat a failed bind as "not claiming ownership".
 *
 * @param {{port?: number, staticDir?: string, pollMs?: number, createServer?: typeof createServer, ownerPid?: number, tailPollMs?: number, enqueueOp?: (pid: number, op: Record<string, unknown>) => Promise<{ok: boolean, error?: string}>, sseMaxBufferedBytes?: number, getPasswordHash?: () => string | null, streamTicketTtlMs?: number, streamTicketsMax?: number}} [opts]
 * @returns {Promise<{port: number, close: () => void}>}
 */
export function startWebUiServer(opts = {}) {
  const port = opts.port ?? WEBUI_PORT;
  // The actually-bound port (port 0 → ephemeral): captured in the listen
  // callback, read by originAllowed().
  let actualPort = port;
  const staticDir = opts.staticDir ?? WWW_DIR;
  const pollMs =
    typeof opts.pollMs === "number" && opts.pollMs > 0
      ? opts.pollMs
      : DEFAULT_FLEET_POLL_MS;
  const createHttpServer = opts.createServer ?? createServer;
  const ownerPid =
    typeof opts.ownerPid === "number" ? opts.ownerPid : process.pid;
  const enqueueOp =
    typeof opts.enqueueOp === "function" ? opts.enqueueOp : queueOp;
  const tailPollMs =
    typeof opts.tailPollMs === "number" && opts.tailPollMs > 0
      ? opts.tailPollMs
      : 2000;
  // P3 owner control surface + RPC child manager (owner process only).
  const ownerControls = opts.ownerControls ?? null;
  const rpcMgr = opts.rpcMgr ?? null;
  const addAllowedDir =
    typeof opts.addAllowedDir === "function" ? opts.addAllowedDir : null;
  const removeAllowedDir =
    typeof opts.removeAllowedDir === "function" ? opts.removeAllowedDir : null;
  const sseMaxBufferedBytes =
    typeof opts.sseMaxBufferedBytes === "number" && opts.sseMaxBufferedBytes > 0
      ? opts.sseMaxBufferedBytes
      : 1_048_576;
  // Lazy password-hash callback (see WebUiServerOpts.getPasswordHash):
  // consulted PER REQUEST so a /web-ui-password set/clear applies WITHOUT
  // a server restart. index.ts always provides one, so even the no-
  // password path performs a cheap settings read per request (accepted);
  // the malformed-hash fail-closed check (see readPasswordHash) rides
  // that same read.
  const getPasswordHash =
    typeof opts.getPasswordHash === "function" ? opts.getPasswordHash : null;
  // SSE stream tickets (B3): ticket → expiresAt. Server-INSTANCE scope (NOT
  // module scope) so two servers in tests never share tickets. Short-lived
  // ONE-SHOT credentials exchanged for a single /events connection — the
  // durable password digest never sits in a URL (history/logs/referrers).
  const streamTickets = new Map();
  const streamTicketTtlMs =
    typeof opts.streamTicketTtlMs === "number" && opts.streamTicketTtlMs > 0
      ? opts.streamTicketTtlMs
      : STREAM_TICKET_TTL_MS;
  const streamTicketsMax =
    typeof opts.streamTicketsMax === "number" && opts.streamTicketsMax > 0
      ? opts.streamTicketsMax
      : STREAM_TICKETS_MAX;
  // One-time console.warn guard for a malformed stored hash (see
  // readPasswordHash).
  let warnedInvalidHash = false;

  /**
   * Drop expired stream tickets. Shared by BOTH auth gates and the
   * `stream_ticket` mint op: with no password set the /events gate never
   * reaches the ticket lookup, so minting must sweep too or unredeemed
   * tickets accumulate forever (S1).
   */
  function sweepStreamTickets() {
    const now = Date.now();
    for (const [t, exp] of streamTickets) {
      if (exp <= now) streamTickets.delete(t);
    }
  }

  /**
   * Is `ownerPid` the recorded live owner within `snap`? The per-request
   * snapshot is built ONCE at the top of the ops request path (B4) and
   * shared — ownership is decided from that same read.
   * @param {ReturnType<typeof buildFleetSnapshot>} snap
   */
  function isOwnerNow(snap) {
    return snap.owner !== null && snap.owner.pid === ownerPid;
  }
  function requireOwner(snap) {
    if (!isOwnerNow(snap)) throw new Error("owner only");
  }
  function requireControls() {
    if (!ownerControls) throw new Error("owner controls unavailable");
  }
  function requireMgr() {
    if (!rpcMgr) throw new Error("web-UI child manager unavailable");
  }
  /**
   * Run an owner-scoped op; `fn` returns a plain result object or throws.
   * "owner only" → 403; other errors → 400. Never lets a rejection escape
   * the async request handler.
   */
  async function safeOp(res, fn) {
    try {
      const out = await fn();
      sendJson(res, 200, {
        ok: true,
        ...(out && typeof out === "object" ? out : { value: out }),
      });
    } catch (err) {
      const msg = String(err && err.message ? err.message : err);
      sendJson(res, msg === "owner only" ? 403 : 400, {
        ok: false,
        error: sanitizeErrorMessage(msg),
      });
    }
  }

  /**
   * Same-origin CSRF guard (see file header): absent Origin+Referer →
   * allow (non-browser clients); present → must be loopback on this
   * server's port.
   */
  function originAllowed(req) {
    let origin = req.headers.origin;
    if (typeof origin !== "string") {
      const referer = req.headers.referer;
      if (typeof referer === "string") {
        try {
          origin = new URL(referer).origin;
        } catch {
          // unparseable referer — treat as absent
        }
      }
    }
    if (typeof origin !== "string") return true;
    return (
      origin === `http://127.0.0.1:${actualPort}` ||
      origin === `http://localhost:${actualPort}`
    );
  }

  const registry = createSseRegistry({ maxBufferedBytes: sseMaxBufferedBytes });
  let pollTimer = null;
  let lastSnapshotJson = "";
  // Session tailers (P2): live entry stream for the tailed set. Entries
  // are broadcast to ALL SSE clients (single-user loopback; the browser
  // filters by the open pane).
  /** @type {import("./fleet-bridge.mjs").SessionTailerHandle} */
  const tailers = createSessionTailers({
    pollMs: tailPollMs,
    onEntry: (pid, entry) => broadcast("entry", { pid, entry }),
  });

  function sendJson(res, status, obj) {
    const body = JSON.stringify(obj);
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": Buffer.byteLength(body),
    });
    res.end(body);
  }

  /**
   * The current password hash, read LAZILY (the callback runs per request —
   * /web-ui-password set/clear applies without a restart, and the
   * malformed-hash check below rides that same read). Returns one of:
   *   - `null` when legitimately UNSET (callback absent, or it returned
   *     null/undefined for an absent key) — the gates stay OPEN;
   *   - `undefined` when the read THREW (settings unreadable) or the
   *     stored value is not exactly 64 lowercase hex (hand-edited
   *     settings) — the gates FAIL CLOSED (a one-time console.warn fires
   *     for the malformed case);
   *   - the hash string otherwise.
   * @returns {string | null | undefined}
   */
  function readPasswordHash() {
    if (!getPasswordHash) return null;
    let v;
    try {
      v = getPasswordHash();
    } catch {
      // B2 + S3: a throw means "hash unknown" — distinct from the
      // legitimate no-password null. Throw and malformed both converge on
      // undefined = fail closed; deny is the safe direction for a control
      // plane.
      return undefined;
    }
    if (v === null || v === undefined) return null; // absent key → open
    if (typeof v !== "string" || !/^[0-9a-f]{64}$/.test(v)) {
      if (!warnedInvalidHash) {
        warnedInvalidHash = true;
        console.warn(
          "web-UI: stored web_ui_password_hash is malformed (expected 64 lowercase hex); authentication is disabled (fail-closed) until it is fixed",
        );
      }
      return undefined; // malformed → fail closed, like an unreadable read
    }
    return v;
  }

  /**
   * Local-process auth gate for the /api/* surface: when a web-UI password
   * is set, requests must carry its sha256 hex digest as the
   * `X-Web-UI-Token` header (browser fetch). No query-param form — the
   * durable digest must never sit in a URL (B3; /events uses one-shot
   * stream tickets instead). A settings-read throw FAILS CLOSED (B2); a
   * legitimate null (no password) keeps the API open, exactly as before.
   * @returns {boolean} true when the request may proceed
   */
  function passwordAuthOk(req) {
    const hash = readPasswordHash();
    if (hash === null) return true; // no password set → open
    if (hash === undefined) return false; // unknown → fail closed
    const token = req.headers["x-web-ui-token"];
    if (typeof token !== "string" || !/^[0-9a-f]{64}$/.test(token))
      return false;
    try {
      return timingSafeEqual(
        Buffer.from(token, "hex"),
        Buffer.from(hash, "hex"),
      );
    } catch {
      return false;
    }
  }

  /**
   * /events credential gate (B3): with a password set, the ONLY credential
   * is a `?ticket=` one-shot stream ticket minted via the `stream_ticket`
   * op (EventSource cannot set headers, and the durable digest must not sit
   * in a URL — history, logs, referrers). A valid ticket is deleted on
   * validation (one-shot: the browser re-mints on every (re)connect).
   * With NO password set, /events stays open exactly as before (there is
   * no credential to protect). Expired entries are swept lazily on use.
   * @returns {boolean} true when the request may proceed
   */
  function eventsAuthOk(url) {
    const hash = readPasswordHash();
    if (hash === null) return true; // no password → open, as before
    if (hash === undefined) return false; // unknown → fail closed
    sweepStreamTickets(); // lazy expiry sweep (shared with the mint op)
    const now = Date.now();
    const ticket = url.searchParams.get("ticket");
    if (typeof ticket !== "string") return false;
    const exp = streamTickets.get(ticket);
    if (typeof exp !== "number" || exp <= now) return false;
    streamTickets.delete(ticket); // one-shot: consumed on validation
    return true;
  }

  function broadcast(event, data) {
    // Skip the format + fan-out loop entirely when nobody is listening
    // (avoids work on every ≤1 Hz fleet poll and every entry emit).
    if (registry.size() === 0) return;
    const text = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const conn of registry.conns) registry.send(conn, text);
  }

  function serveStatic(res, pathname) {
    const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
    // Static allow-list: only known www/ filenames, no traversal.
    const safe = normalize(rel);
    if (safe !== rel || safe.includes("..") || !CONTENT_TYPES[extOf(safe)]) {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("not found");
      return;
    }
    let body;
    try {
      body = readFileSync(join(staticDir, safe));
    } catch {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("not found");
      return;
    }
    res.writeHead(200, {
      "Content-Type": CONTENT_TYPES[extOf(safe)],
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      // B1 anti-framing: a hostile local page must not be able to iframe
      // the loopback dashboard (fake password input over #authOverlay,
      // click-through onto real controls — the same-origin CSRF check
      // passes for the framed page).
      "Content-Security-Policy": "frame-ancestors 'none'",
      "X-Frame-Options": "DENY",
    });
    res.end(body);
  }

  function handleSse(req, res) {
    // Same-origin is enforced ONCE at the router gate (S10) before this
    // handler is reached — no duplicate check here.
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
      // B1 anti-framing (see serveStatic): the SSE stream is part of the
      // same dashboard surface a framing page could ride on.
      "Content-Security-Policy": "frame-ancestors 'none'",
      "X-Frame-Options": "DENY",
    });
    const conn = registry.add(res);
    registry.send(conn, ": ok\n\n");
    registry.send(
      conn,
      `event: fleet.update\ndata: ${JSON.stringify(buildFleetSnapshot())}\n\n`,
    );
    const heartbeat = setInterval(() => {
      registry.send(conn, ": ping\n\n");
    }, HEARTBEAT_MS);
    req.on("close", () => {
      clearInterval(heartbeat);
      registry.remove(conn);
    });
  }

  function handleOps(req, res) {
    // Same-origin is enforced ONCE at the router gate (S10) BEFORE this
    // handler is reached — a rejected cross-origin request never drains
    // the body or executes any op (the router answers before dispatch).
    let size = 0;
    const chunks = [];
    let rejected = false;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_OP_BODY_BYTES) {
        // Oversize: answer a proper 413 BEFORE tearing the connection down
        // (a bare destroy left the client staring at a dropped stream), then
        // stop reading. Guarded so a late data burst can't double-respond.
        if (!rejected) {
          rejected = true;
          try {
            sendJson(res, 413, { ok: false, error: "payload too large" });
          } catch {
            // response already started
          }
          req.destroy();
        }
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", async () => {
      try {
        await handleOpsBody(chunks, res);
      } catch {
        // A malformed/oversized body or any handler error must never become
        // an unhandled rejection that would CRASH the owner process.
        try {
          sendJson(res, 400, { ok: false, error: "bad request body" });
        } catch {
          // response already started
        }
      }
    });
    req.on("error", () => {
      // client error — nothing to answer
    });
  }

  /**
   * Parse + dispatch a fully-read /api/ops body. Extracted so the "end"
   * handler can wrap it in one try/catch (an unhandled rejection here would
   * crash the owner process). `res` is a ServerResponse.
   * @param {Buffer[]} chunks
   * @param {import("node:http").ServerResponse} res
   */
  async function handleOpsBody(chunks, res) {
    let body;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString("utf-8") || "{}");
    } catch {
      sendJson(res, 400, { ok: false, error: "invalid JSON body" });
      return;
    }
    if (!body || typeof body !== "object" || typeof body.op !== "string") {
      sendJson(res, 400, { ok: false, error: "op must be a string" });
      return;
    }
    // B4: ONE snapshot per ops request, shared by every handler below
    // (each used to call buildFleetSnapshot() — 2 sync state reads + 2
    // parses + N kill(0) + a concurrency-file read per call). The ≤1 Hz
    // fleet-poll broadcast and the initial SSE fleet.update frame stay
    // FRESH (they are not per-request).
    const snap = buildFleetSnapshot();
    const childOp = CHILD_OPS[body.op];
    if (childOp) {
      return safeOp(res, async () => {
        requireOwner(snap);
        requireMgr();
        return await childOp(body, rpcMgr, snap);
      });
    }
    switch (body.op) {
      case "tail":
      case "untail": {
        const pid = body.pid;
        if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) {
          sendJson(res, 400, {
            ok: false,
            error: "pid must be a positive integer",
          });
          return;
        }
        if (body.op === "untail") {
          tailers.untail(pid);
          sendJson(res, 200, { ok: true, tailed: tailers.tailedPids() });
          return;
        }
        // tail: the member must be live; reply with bounded history
        // (last 200 entries) when its session file already exists.
        const member = snap.members.find((m) => m.pid === pid);
        if (!member) {
          sendJson(res, 400, {
            ok: false,
            error: "pid is not a live fleet member",
          });
          return;
        }
        const { history, ready } = tailers.tail(pid, member.sessionFile);
        sendJson(res, 200, {
          ok: true,
          history,
          ready,
          historyLimit: TAIL_HISTORY_LIMIT,
          tailed: tailers.tailedPids(),
        });
        return;
      }
      case "send": {
        const pid = body.pid;
        const text = body.text;
        if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) {
          sendJson(res, 400, {
            ok: false,
            error: "pid must be a positive integer",
          });
          return;
        }
        if (typeof text !== "string" || text.length === 0) {
          sendJson(res, 400, {
            ok: false,
            error: "text must be a non-empty string",
          });
          return;
        }
        // Rule 6, defense-in-depth: a slash command is never silently
        // delivered to an attached TUI member (the client pre-refuses too).
        if (text.trimStart().startsWith("/")) {
          sendJson(res, 400, {
            ok: false,
            error:
              "slash commands can't be sent to a TUI member — run it in that terminal",
          });
          return;
        }
        // The owner's own session is prompted in its terminal (the UI hides
        // the composer for the owner; owner controls are the owner_* ops) —
        // never queue a send against the owner's own pid. Checked BEFORE
        // the live-member lookup: the owner is not necessarily in the
        // members list, and the owner refusal must not masquerade as a
        // "not a live fleet member" error.
        if (pid === process.pid) {
          sendJson(res, 400, {
            ok: false,
            error:
              "the owner's own session is prompted in its terminal — use the owner controls",
          });
          return;
        }
        const member = snap.members.find((m) => m.pid === pid);
        if (!member) {
          sendJson(res, 400, {
            ok: false,
            error: "pid is not a live fleet member",
          });
          return;
        }
        // web-rpc members never consume the ops queue (unbounded
        // state-file growth) — drive them via the child_* ops.
        if (member.mode !== "tui") {
          sendJson(res, 400, {
            ok: false,
            error: "web-rpc members are driven via the child_* ops",
          });
          return;
        }
        const deliverAs =
          body.deliverAs === "steer" || body.deliverAs === "followUp"
            ? body.deliverAs
            : undefined;
        const queued = await enqueueOp(pid, {
          op: "send",
          text,
          ...(deliverAs ? { deliverAs } : {}),
        });
        if (!queued.ok) {
          sendJson(res, 400, {
            ok: false,
            error: sanitizeErrorMessage(queued.error ?? "enqueue failed"),
          });
          return;
        }
        sendJson(res, 200, { ok: true });
        return;
      }
      // ── P3: abort / compact an ATTACHED TUI member (via its ops queue —
      //    index.ts pops these and applies them on that member's own retained
      //    ctx). The owner has first-class owner_control stop/compact instead. ──
      case "abort":
      case "compact": {
        const pid = body.pid;
        if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) {
          sendJson(res, 400, {
            ok: false,
            error: "pid must be a positive integer",
          });
          return;
        }
        const member = snap.members.find((m) => m.pid === pid);
        if (!member) {
          sendJson(res, 400, {
            ok: false,
            error: "pid is not a live fleet member",
          });
          return;
        }
        // web-rpc members never consume the ops queue — child_* ops only.
        if (member.mode !== "tui") {
          sendJson(res, 400, {
            ok: false,
            error: "web-rpc members are driven via the child_* ops",
          });
          return;
        }
        const queued = await enqueueOp(pid, { op: body.op });
        if (!queued.ok) {
          sendJson(res, 400, {
            ok: false,
            error: sanitizeErrorMessage(queued.error ?? "enqueue failed"),
          });
          return;
        }
        sendJson(res, 200, { ok: true });
        return;
      }
      // ── B3: SSE stream ticket — mint a short-lived ONE-SHOT ticket the
      //    browser exchanges for a single /events connection (EventSource
      //    cannot set headers; the durable digest must not sit in a URL).
      //    No owner/mgr gate: any authenticated API client may mint — the
      //    server only runs in the owner process anyway. The browser
      //    re-mints on every (re)connect, so the ticket is consumed.
      //    S1: sweep expired tickets here (not only in the gates — with
      //    no password set the gate never reaches the sweep) and cap the
      //    pending count; each live SSE connection holds at most one
      //    pending ticket, so a 429 only fires on a mint-loop DoS. ──
      case "stream_ticket": {
        sweepStreamTickets();
        if (streamTickets.size >= streamTicketsMax) {
          sendJson(res, 429, {
            ok: false,
            error: "too many pending stream tickets",
          });
          return;
        }
        const ticket = randomBytes(32).toString("hex");
        streamTickets.set(ticket, Date.now() + streamTicketTtlMs);
        sendJson(res, 200, { ok: true, ticket, ttlMs: streamTicketTtlMs });
        return;
      }

      // ── P3: owner controls (model / thinking / tools / rename / compact / stop) ──
      case "owner_control":
        return safeOp(res, async () => {
          requireOwner(snap);
          requireControls();
          const name = body.name;
          switch (name) {
            case "stop":
              return ownerControls.stop();
            case "compact":
              return ownerControls.compact();
            case "set_model":
              return await ownerControls.setModel(body.provider, body.modelId);
            case "set_thinking":
              return ownerControls.setThinking(body.level);
            case "set_tools":
              return ownerControls.setTools(body.tools);
            case "rename":
              return ownerControls.rename(body.name);
            case "quit":
              return ownerControls.quit();
            default:
              throw new Error(`unknown control: ${name}`);
          }
        });
      case "owner_models":
        return safeOp(res, async () => {
          requireOwner(snap);
          requireControls();
          return await ownerControls.listModels();
        });
      case "owner_thinking":
        return safeOp(res, async () => {
          requireOwner(snap);
          requireControls();
          return ownerControls.getThinking();
        });
      case "owner_tools":
        return safeOp(res, async () => {
          requireOwner(snap);
          requireControls();
          return ownerControls.getTools();
        });
      case "owner_usage":
        return safeOp(res, async () => {
          requireOwner(snap);
          requireControls();
          return {
            usage: ownerControls.usage(),
            isIdle: ownerControls.isIdle(),
          };
        });
      case "owner_commands":
        return safeOp(res, async () => {
          requireOwner(snap);
          requireControls();
          return { commands: ownerControls.commands() };
        });

      // ── P3: spawn whitelist + session resume picker ──
      case "dirs":
        return safeOp(res, async () => {
          requireOwner(snap);
          requireMgr();
          return { dirs: rpcMgr.listAllowedDirs() };
        });
      case "add_dir":
        return safeOp(res, async () => {
          requireOwner(snap);
          requireMgr();
          if (!addAllowedDir) throw new Error("dir management unavailable");
          const r = await addAllowedDir(body.dir);
          if (!r.ok) throw new Error(r.error);
          return { ok: true };
        });
      case "remove_dir":
        return safeOp(res, async () => {
          requireOwner(snap);
          requireMgr();
          if (!removeAllowedDir) throw new Error("dir management unavailable");
          const r = await removeAllowedDir(body.dir);
          if (!r.ok) throw new Error(r.error);
          return { ok: true };
        });
      case "sessions":
        return safeOp(res, async () => {
          requireOwner(snap);
          requireMgr();
          // B5 (L1): refuse a session-file listing for a cwd outside the
          // spawn allowlist — the browser must not be a session indexer
          // for arbitrary local directories. listSessions receives the
          // already-expanded cwd (its internal expandHome is a no-op on
          // an absolute path).
          const cwd = expandHome(body.cwd);
          if (!isAllowedDir(cwd, rpcMgr.listAllowedDirs())) {
            throw new Error("directory is not on the web-UI spawn allowlist");
          }
          return { sessions: rpcMgr.listSessions(cwd) };
        });

      // ── P3: web-UI child lifecycle ──
      case "children":
        return safeOp(res, async () => {
          requireOwner(snap);
          requireMgr();
          return {
            children: rpcMgr.listChildren(),
            allowedDirs: rpcMgr.listAllowedDirs(),
          };
        });
      default:
        sendJson(res, 400, {
          ok: false,
          error: `unsupported op: ${body.op}`,
        });
    }
  }

  const server = createHttpServer((req, res) => {
    let url;
    try {
      url = new URL(req.url ?? "/", "http://127.0.0.1");
    } catch {
      sendJson(res, 400, { ok: false, error: "bad request url" });
      return;
    }
    try {
      // Same-origin guard for the ENTIRE API surface — not just /api/ops and
      // /events: a hostile page must not enumerate local sessions/children
      // via the read endpoints either. Static files + /health stay open
      // (no secrets; /health is polled by non-browser tooling). Absent
      // Origin/Referer is allowed (curl, scripts). S10: this router gate
      // is the ONLY same-origin layer — it runs for every method on
      // /events + all /api/* BEFORE any handler is reached, so
      // handleSse/handleOps carry no duplicate check.
      if (
        (url.pathname === "/events" || url.pathname.startsWith("/api/")) &&
        !originAllowed(req)
      ) {
        sendJson(res, 403, {
          ok: false,
          error: "cross-origin requests are rejected",
        });
        return;
      }
      // Password gate for the SAME API path set. The same-origin guard
      // stops cross-origin browser pages (CSRF) but is NOT a local-process
      // boundary — this is that boundary. Two explicit per-path helpers
      // (B3): /api/* uses the `X-Web-UI-Token` header only, /events uses
      // one-shot stream tickets (`?ticket=`, minted via the `stream_ticket`
      // op) so the durable digest never sits in a URL. A 401 on /events
      // also stops the browser's EventSource retry loop by design (the
      // app re-mints a fresh ticket after a successful password entry).
      if (
        (url.pathname === "/events" || url.pathname.startsWith("/api/")) &&
        !(url.pathname === "/events" ? eventsAuthOk(url) : passwordAuthOk(req))
      ) {
        sendJson(res, 401, { ok: false, error: "password required" });
        return;
      }
      if (req.method === "GET") {
        if (url.pathname === "/health") {
          // Prove ownership, not just liveness: `owner` is whether the
          // state file's live owner pid is THIS process. Cheap single read.
          const healthState = readWebUiState();
          sendJson(res, 200, {
            ok: true,
            ownerPid,
            owner:
              healthState !== null &&
              healthState.owner !== null &&
              healthState.owner.pid === process.pid,
          });
          return;
        }
        if (url.pathname === "/events") {
          handleSse(req, res);
          return;
        }
        serveStatic(res, url.pathname);
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/ops") {
        handleOps(req, res);
        return;
      }
      sendJson(res, 404, { ok: false, error: "not found" });
    } catch {
      try {
        // Never leak the raw error string to the client.
        sendJson(res, 500, { ok: false, error: "internal error" });
      } catch {
        // response already started
      }
    }
  });
  server.on("clientError", (err, socket) => {
    try {
      socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
    } catch {
      try {
        socket.destroy(err);
      } catch {
        // socket already dead
      }
    }
  });

  return new Promise((resolveP, rejectP) => {
    let settled = false;
    // The first error (typically EADDRINUSE during listen) rejects the start
    // promise; a later error means the server is broken — nothing safe to
    // do but record it (per-client errors go through clientError above).
    server.on("error", (err) => {
      if (!settled) {
        settled = true;
        rejectP(err);
      }
    });
    server.listen(port, "127.0.0.1", () => {
      const addr = server.address();
      actualPort = typeof addr === "object" && addr !== null ? addr.port : port;
      lastSnapshotJson = "";
      pollTimer = setInterval(() => {
        let snap;
        try {
          snap = buildFleetSnapshot();
        } catch {
          return; // snapshot read must never kill the fan-out loop
        }
        // Keep the tailers aligned with the live fleet (dead members
        // reaped, sessionFile changes re-keyed) on every snapshot pass.
        try {
          tailers.sync(
            snap.members.map((m) => ({
              pid: m.pid,
              sessionFile: m.sessionFile,
            })),
          );
        } catch {
          // tailer sync must never kill the fan-out loop
        }
        const json = JSON.stringify(snap);
        if (json !== lastSnapshotJson) {
          lastSnapshotJson = json;
          broadcast("fleet.update", snap);
        }
      }, pollMs);
      pollTimer.unref?.();
      settled = true;
      resolveP({
        port: actualPort,
        close: () => {
          if (pollTimer) clearInterval(pollTimer);
          registry.closeAll();
          tailers.close();
          try {
            server.close();
          } catch {
            // already closed
          }
        },
      });
    });
  });
}

function extOf(p) {
  const i = p.lastIndexOf(".");
  return i >= 0 ? p.slice(i) : "";
}
