// Canonical chars→tokens estimate — the ONE implementation every extension
// uses when it needs a cheap token count from a character count:
//   - read-guard: trim threshold for oversized `read` results
//     (re-exported from read-guard/index.ts for its importers/tests);
//   - skill-inject: base-prompt context-budget checks (40% skip / 75% warn).
//
// One heuristic, one place: ~3.5 characters per token (the same ratio as
// local/context_manager.estimate_tokens), rounded UP — a conservative
// over-estimate, so "fits in the budget" decisions are never optimistic.
// (The former skill-inject copy took a string and did
// Math.ceil(text.length / 3.5); this takes the char count directly —
// semantically identical, and general to callers that already have a
// length.)
//
// Plain TS (no pi runtime imports): unit-testable, cheap under jiti.

/**
 * Estimate the token count of `chars` characters (~3.5 chars/token, rounded
 * up). Callers pass character counts (`text.length`), which are always
 * finite and ≥ 0.
 * @param chars character count (e.g. `text.length`)
 */
export function estimateTokens(chars: number): number {
  return Math.ceil(chars / 3.5);
}
