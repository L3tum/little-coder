// Type declarations for webui-password.mjs (fleet web-UI password
// credential-record validation + cached readers of the stored v2
// salted-PBKDF2 record). Sibling `.d.mts` next to the `.mjs`: under the
// repo's `moduleResolution: "bundler"`, a `./webui-password.mjs` import
// from TS resolves to this declaration (TS maps `.mjs` → `.d.mts`).

/**
 * Is `v` a well-formed v2 web-UI credential record — the salted PBKDF2
 * record `/web-ui-password` stores (`{v:2, salt, iter, hash}`)? Pure shape
 * check: non-array object with `v === 2`, a 64-hex (32-byte) `salt`, a
 * positive-integer `iter`, and a 64-hex (32-byte) `hash`. A legacy bare
 * 64-hex sha256 (or any other shape) is malformed, not a credential.
 * Single source of truth shared by webui/server.mjs (readPasswordHash,
 * the fail-closed gate) and webui/commands.ts (/web-ui). Never throws.
 */
export function isCredentialRecord(v: unknown): boolean;

/**
 * Read the web-UI password hash (`little_coder.web_ui_password_hash`) from
 * the GLOBAL settings file only. A stored value is returned AS-IS (valid
 * or not) — format validation and the fail-closed gate live in the
 * server's readPasswordHash (server.mjs), so a present-but-malformed hash
 * locks the dashboard instead of silently opening it. The stored value is
 * the v2 salted-PBKDF2 credential record `{ v: 2, salt, iter, hash }`;
 * the plaintext password is never stored. Never throws.
 */
export function readWebUiPasswordHash(): unknown;

/**
 * Per-request (memoized) web-UI password hash reader: the cached version of
 * readWebUiPasswordHash — reuses the parsed value while the settings file's
 * mtimeMs+size are unchanged and within the TTL backstop, re-reading on a
 * set/clear (mtime change). A throw from the re-read propagates (the server
 * maps it to fail-closed). Never caches a throw.
 */
export function readWebUiPasswordHashCached(): unknown;
