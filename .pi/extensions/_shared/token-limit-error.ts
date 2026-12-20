/**
 * Token-limit error message matching — the ONE pattern table every
 * extension consults to classify "the model hit a token limit" errors.
 *
 * Moved out of the token-limit-guard extension (which still owns the
 * recovery behaviour — auto-continue nudges, length-stop escalation)
 * because compatibility, quality-monitor and ralph-loop only need the
 * message matcher, and importing it meant three extension→extension
 * `index.ts` edges. The guard re-exports this symbol for its existing
 * importers/tests. Pure matcher: the pattern table is an immutable const
 * of non-global regexes (`.test` never mutates lastIndex), so a
 * per-importer jiti copy is behaviorally identical (see the jiti rule in
 * _shared/subprocess.ts).
 */

const TOKEN_LIMIT_PATTERNS = [
  /maximum\s+(output\s+)?token\s+limit/i,
  /max_tokens/i,
  /exceeded\s+.*token/i,
  /token\s+.*exceeded/i,
];

/**
 * Check whether the given error message indicates a token limit breach.
 */
export function isTokenLimitError(
  message: string | undefined | null,
): boolean {
  if (!message) return false;
  return TOKEN_LIMIT_PATTERNS.some((p) => p.test(message));
}
