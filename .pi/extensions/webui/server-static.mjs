/** Static dashboard files, content policy, and strong ETag revalidation. */

import { readFileSync, statSync } from "node:fs";
import { join, normalize } from "node:path";

const CONTENT_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
};
/**
 * L7: strict Content-Security-Policy for the whole static surface (index.html
 * + app.js + esc.js + style.css — all external, NO inline scripts or inline
 * event handlers; verified against www/index.html and app.js). `frame-ancestors
 * 'none'` keeps the existing B1 anti-framing posture (stronger than the
 * 'self' alternative in the review note, paired with X-Frame-Options: DENY).
 * All fetches (fetch/EventSource) are same-origin → `connect-src 'self'`.
 */
const CSP =
  "default-src 'self'; script-src 'self'; style-src 'self'; " +
  "connect-src 'self'; img-src 'self' data:; object-src 'none'; " +
  "base-uri 'self'; frame-ancestors 'none'";

/**
 * Strong-compare the request's `If-None-Match` against `etag` (P4).
 * Handles the `*` wildcard and comma-separated lists (a client may send
 * several candidate tags); a `W/` weak prefix is tolerated (we emit strong
 * tags, so this only ever loosens toward a safe 304). Returns true when
 * the entity is unchanged and a 304 (empty body) may be sent.
 * @param {string} inm If-None-Match header value
 * @param {string} etag the strong ETag of the current entity
 */
function etagMatches(inm, etag) {
  if (inm === "*") return true;
  for (const raw of inm.split(",")) {
    let t = raw.trim();
    if (t.startsWith("W/")) t = t.slice(2);
    if (t === etag) return true;
  }
  return false;
}

/** @param {string} staticDir */
export function createStaticHandler(staticDir) {
  return function serveStatic(res, req, pathname) {
    const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
    // Static allow-list: only known www/ filenames, no traversal.
    const safe = normalize(rel);
    if (safe !== rel || safe.includes("..") || !CONTENT_TYPES[extOf(safe)]) {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("not found");
      return;
    }
    const file = join(staticDir, safe);
    let st;
    try {
      st = statSync(file);
    } catch {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("not found");
      return;
    }
    // P4: strong opaque ETag from (mtimeMs, size, ctimeMs, ino) — no hashing,
    // no content read on a cache hit. ctime/inode also change for a same-size
    // rewrite with a restored mtime (or a file replacement). `Cache-Control:
    // no-cache` forces revalidation via If-None-Match: never serves a stale
    // dashboard after an update, but an unchanged file is a 304 (no full
    // retransfer).
    const etag = `"${st.mtimeMs}-${st.size}-${st.ctimeMs}-${st.ino}"`;
    const inm = req.headers["if-none-match"];
    if (typeof inm === "string" && inm.length > 0 && etagMatches(inm, etag)) {
      res.writeHead(304, {
        ETag: etag,
        "Cache-Control": "no-cache",
        "Content-Security-Policy": CSP,
        "X-Frame-Options": "DENY",
      });
      res.end();
      return;
    }
    let body;
    try {
      body = readFileSync(file);
    } catch {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("not found");
      return;
    }
    res.writeHead(200, {
      "Content-Type": CONTENT_TYPES[extOf(safe)],
      "Content-Length": body.length,
      ETag: etag,
      // P4: revalidate via ETag (see above).
      "Cache-Control": "no-cache",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      // L7 (strict, see CSP) + B1 anti-framing: a hostile local page must not
      // be able to iframe the loopback dashboard (fake password input over
      // #authOverlay, click-through onto real controls — the same-origin CSRF
      // check passes for the framed page).
      "Content-Security-Policy": CSP,
      "X-Frame-Options": "DENY",
    });
    res.end(body);
  };
}

function extOf(p) {
  const i = p.lastIndexOf(".");
  return i >= 0 ? p.slice(i) : "";
}
