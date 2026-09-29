// Type declarations for webui-tokens.mjs (fleet web-UI instance-token
// rules — the pid-recycling defense). Sibling `.d.mts` next to the `.mjs`:
// under the repo's `moduleResolution: "bundler"`, a `./webui-tokens.mjs`
// import from TS resolves to this declaration (TS maps `.mjs` → `.d.mts`).

/**
 * Coerce the per-process instance token: only a non-empty string ≤ 256
 * chars passes (undefined otherwise).
 */
export function sanitizeToken(v: unknown): string | undefined;

/**
 * Instance-token match rule, shared by queueOp (enqueue) and popMyOps
 * (consume): the entry's stored token and the passed token must AGREE —
 * including BOTH absent (a token-less legacy entry matches only a missing
 * token; a token-bearing entry accepts only its exact token).
 */
export function memberTokenMatches(
  member: Record<string, unknown>,
  passed: string | undefined,
): boolean;
