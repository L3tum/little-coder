// esc.js — attribute-safe HTML escaping for the fleet dashboard.
//
// Loaded as a module <script> BEFORE app.js in index.html: it exposes `esc`
// as `window.esc` (the classic app.js resolves the bare name through the
// global scope) AND as an ES export so the node unit test can import it.
//
// Pure string replacement (no DOM): deterministic under node, and escaping
// `"`/`'` makes esc() safe in attribute context (value="${esc(x)}") — a dir
// name containing `"` is legal on Linux and would otherwise break out.
/**
 * Escape text for HTML text and quoted-attribute contexts.
 * @param {*} s value to stringify; nullish values become an empty string
 * @returns {string}
 */
function esc(s) {
  const t = s === null || s === undefined ? "" : String(s);
  return t
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export { esc };
if (typeof window !== "undefined") window.esc = esc;
