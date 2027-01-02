// Numeric limits are tool-input boundaries, not just display values. Keep
// them finite and bounded even when a caller bypasses the TypeBox schema.

export const FINDREAD_DEFAULT_MAX_FILES = 5;
export const FINDREAD_MAX_FILES = 50;
export const FINDREAD_DEFAULT_MAX_CHARACTERS = 4000;
// A positive character limit is converted to a UTF-8 byte buffer of at most
// four bytes per code unit plus one lookahead byte. This ceiling keeps hostile
// huge values from requesting a multi-gigabyte allocation; 0 remains the
// documented unlimited mode.
export const FINDREAD_MAX_CHARACTERS = 1_000_000;

/**
 * Normalize a non-negative integer bound. Zero is a real bound (no results);
 * negative values also collapse to zero rather than becoming JavaScript's
 * surprising slice/loop behavior. NaN, non-numbers, and other invalid input
 * use the caller's default; positive infinity and huge values use the hard
 * ceiling instead of disabling the bound.
 */
export function normalizeBound(
  value: unknown,
  fallback: number,
  maximum: number,
): number {
  const safeFallback = Number.isFinite(fallback)
    ? Math.max(0, Math.floor(fallback))
    : 0;
  const safeMaximum = Number.isFinite(maximum)
    ? Math.max(0, Math.floor(maximum))
    : safeFallback;
  if (typeof value !== "number" || Number.isNaN(value)) return safeFallback;
  if (value <= 0) return 0;
  if (!Number.isFinite(value)) return safeMaximum;
  return Math.min(safeMaximum, Math.floor(value));
}

export function normalizeMaxFiles(value: unknown): number {
  return normalizeBound(value, FINDREAD_DEFAULT_MAX_FILES, FINDREAD_MAX_FILES);
}

/** Normalize maxCharacters without turning a negative/NaN value into an
 * accidental unlimited read. Explicit zero is still unlimited. */
export function normalizeMaxCharacters(value: unknown): number {
  if (typeof value !== "number" || Number.isNaN(value)) {
    return FINDREAD_DEFAULT_MAX_CHARACTERS;
  }
  if (value === 0) return 0;
  if (value === Number.POSITIVE_INFINITY) return FINDREAD_MAX_CHARACTERS;
  if (!Number.isFinite(value) || value < 0) {
    return FINDREAD_DEFAULT_MAX_CHARACTERS;
  }
  return Math.min(FINDREAD_MAX_CHARACTERS, Math.max(1, Math.floor(value)));
}
