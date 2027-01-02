/** Static dashboard files, content policy, and strong ETag revalidation. */

import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { isAbsolute, join, normalize, relative, sep } from "node:path";

const CONTENT_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
};

// The URL extension is not a security boundary. Publish only the flat
// dashboard assets; an arbitrary `secret.js` beside them is not a static
// endpoint.
const STATIC_FILENAMES = new Set([
  "index.html",
  "app.js",
  "esc.js",
  "style.css",
  "workflow.html",
  "workflow.js",
  "wf-history.js",
]);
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

/** True for a non-root descendant of a canonical static root. */
function isContainedAsset(root, candidate) {
  const contained = relative(root, candidate);
  return (
    contained.length > 0 &&
    contained !== ".." &&
    !contained.startsWith(`..${sep}`) &&
    !isAbsolute(contained)
  );
}

function sameIdentity(a, b) {
  return (
    a !== null &&
    a !== undefined &&
    b !== null &&
    b !== undefined &&
    a.dev === b.dev &&
    a.ino === b.ino
  );
}

/**
 * Portable fallback for platforms without /proc/self/fd. The pathname was
 * canonicalized and contained before open; re-resolve it and require the same
 * inode so a replacement cannot redirect the fallback read.
 */
function portableDescriptorContained(root, file, st) {
  const current = realpathSync(file);
  const currentStat = statSync(current);
  const finalStat = lstatSync(file);
  return (
    isContainedAsset(root, current) &&
    !finalStat.isSymbolicLink() &&
    currentStat.isFile() &&
    currentStat.nlink === 1 &&
    finalStat.nlink === 1 &&
    sameIdentity(st, currentStat) &&
    sameIdentity(st, finalStat)
  );
}

/** Verify the location and identity of the inode held by `fd`. */
function descriptorContained(root, file, fd, st) {
  if (process.platform === "linux") {
    const anchor = `/proc/self/fd/${fd}`;
    let anchorStat;
    try {
      anchorStat = statSync(anchor);
    } catch {
      // Use the portable identity check when procfs is unavailable.
    }
    if (anchorStat !== undefined) {
      if (!sameIdentity(st, anchorStat) || anchorStat.nlink !== 1) {
        return false;
      }
      try {
        // The procfs magic link is anchored to the opened inode, not to a
        // subsequently swapped pathname or parent directory.
        const location = realpathSync(anchor);
        return isContainedAsset(root, location);
      } catch {
        // A deleted/renamed procfs target can make realpath fail. The
        // fallback fails closed unless the requested path still names `st`.
      }
    }
  }
  return portableDescriptorContained(root, file, st);
}

/**
 * Open, validate, and (unless revalidated) read one static asset. All metadata
 * and body bytes come from the same descriptor; the descriptor is closed before
 * the caller writes the response.
 */
function readStaticAsset(staticDir, safe, inm) {
  let fd;
  try {
    // Resolve both sides before opening. The root itself may be a symlink,
    // hence realpathSync(staticDir) rather than a lexical resolve().
    const root = realpathSync(staticDir);
    const file = realpathSync(join(staticDir, safe));
    if (!isContainedAsset(root, file)) return { status: 403 };

    // O_NOFOLLOW closes the realpath/open window: if the canonical pathname
    // becomes a symlink, open fails instead of following an outside target.
    fd = openSync(
      file,
      constants.O_RDONLY |
        (constants.O_NOFOLLOW ?? 0) |
        (constants.O_NONBLOCK ?? 0),
    );
    const st = fstatSync(fd);
    if (!st.isFile()) return { status: 404 };
    // A hard link can expose an inode whose only other name is outside the
    // static root, even though realpath sees this inside alias.
    if (st.nlink !== 1) return { status: 403 };
    if (!descriptorContained(root, file, fd, st)) return { status: 403 };

    // P4: strong opaque ETag from (mtimeMs, size, ctimeMs, ino) — no hashing,
    // no content read on a cache hit. ctime/inode also change for a same-size
    // rewrite with a restored mtime (or a file replacement). `Cache-Control:
    // no-cache` forces revalidation via If-None-Match: never serves a stale
    // dashboard after an update, but an unchanged file is a 304 (no full
    // retransfer).
    const etag = `"${st.mtimeMs}-${st.size}-${st.ctimeMs}-${st.ino}"`;
    if (typeof inm === "string" && inm.length > 0 && etagMatches(inm, etag)) {
      return { status: 304, etag };
    }
    return { status: 200, etag, body: readFileSync(fd) };
  } catch {
    return { status: 404 };
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // best-effort descriptor cleanup
      }
    }
  }
}

/** @param {string} staticDir */
export function createStaticHandler(staticDir) {
  return function serveStatic(res, req, pathname) {
    const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
    // Static allow-list: only known www/ filenames, no traversal.
    const safe = normalize(rel);
    if (
      safe !== rel ||
      safe.includes("..") ||
      !STATIC_FILENAMES.has(safe) ||
      !CONTENT_TYPES[extOf(safe)]
    ) {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("not found");
      return;
    }

    const result = readStaticAsset(
      staticDir,
      safe,
      req.headers["if-none-match"],
    );
    if (result.status === 403) {
      res.writeHead(403, { "Content-Type": "text/plain" });
      res.end("forbidden");
      return;
    }
    if (result.status === 404) {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("not found");
      return;
    }
    const etag = result.etag;
    if (result.status === 304) {
      res.writeHead(304, {
        ETag: etag,
        "Cache-Control": "no-cache",
        "Content-Security-Policy": CSP,
        "X-Frame-Options": "DENY",
      });
      res.end();
      return;
    }
    const body = result.body;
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
