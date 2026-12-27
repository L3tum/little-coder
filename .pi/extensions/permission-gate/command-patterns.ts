// Pure command-pattern and diagnostic-whitelist helpers for permission-gate.
// Kept separate from the settings-backed allowlist and the sandbox evaluator
// so both can share matching behavior without a module cycle.

export function hasShellControlOperator(command: string): boolean {
  return /[;&|`$<>]/.test(command) || /\$\(|\n|\r/.test(command);
}

/**
 * Diagnostic-whitelist patterns that execute repo code through the TS
 * toolchain — governed by the `typescript` sandbox policy (allow → safe;
 * deny/ask → classified as "typescript").
 */
export const TYPESCRIPT_DIAGNOSTIC_PATTERNS: readonly RegExp[] = [
  /^npm\s+(?:run\s+)?typecheck(?:\s+--\s+(?:--?[\w:-]+(?:[= ][\w:./-]+)?\s*)*)?$/,
  /^npm\s+(?:run\s+)?lint(?:\s+--\s+(?:--?[\w:-]+(?:[= ][\w:./-]+)?\s*)*)?$/,
  /^npm\s+(?:run\s+)?test(?:\s+(?:--|run|--?[\w:-]+(?:[= ][\w:./@-]+)?|[\w@./:-]+))*$/,
  /^npx\s+(?:--yes\s+)?tsc\s+--noEmit(?:\s+--?[\w:-]+(?:[= ][\w:./-]+)?)*$/,
  /^npx\s+(?:--yes\s+)?vitest(?:\s+(?:run|--?[\w:-]+(?:[= ][\w:./@-]+)?|[\w@./:-]+))*$/,
];

/**
 * Diagnostic-whitelist patterns that do NOT execute repo code (dependency
 * tree display, registry queries, skill discovery) — unconditionally safe,
 * outside every sandbox policy's scope.
 */
export const NON_TS_DIAGNOSTIC_PATTERNS: readonly RegExp[] = [
  /^npm\s+(?:list|ls)(?:\s+(?:--?[\w:-]+(?:[= ][\w:./@-]+)?|[\w@./-]+))*$/,
  /^npm\s+(?:view|info)\s+[\w@./-]+(?:\s+[\w.-]+)?(?:\s+--json)?$/,
  /^npx\s+(?:--yes\s+)?skills(?:\s+(?:--help|-h|find|list|show|info|search)(?:\s+[\w@./:,-]+)*)?$/,
];

function isSingleDiagnosticCommand(
  command: string,
  patterns: readonly RegExp[],
): boolean {
  if (typeof command !== "string" || command.length === 0) return false;
  // A raw newline in the ORIGINAL (pre-collapse) command means the input
  // spans lines, so it cannot be a SINGLE diagnostic command: the collapse
  // below would otherwise hide `npm test\nrm -rf /` as the single
  // `npm test rm -rf /`. Newline-separated diagnostics are still allowed —
  // evaluateBashGated's segment scan checks each line independently (each
  // must itself be a diagnostic or a safe-prefix command), the same
  // semantics as `&&`.
  if (/\n/.test(command)) return false;
  const c = command.trim().replace(/\s+/g, " ");
  if (hasShellControlOperator(c)) return false;
  return patterns.some((pattern) => pattern.test(c));
}

export function isTypescriptDiagnosticCommand(command: string): boolean {
  return isSingleDiagnosticCommand(command, TYPESCRIPT_DIAGNOSTIC_PATTERNS);
}

export function isNonTsDiagnosticCommand(command: string): boolean {
  return isSingleDiagnosticCommand(command, NON_TS_DIAGNOSTIC_PATTERNS);
}

export function isSafeSingleDiagnosticCommand(command: string): boolean {
  return (
    isTypescriptDiagnosticCommand(command) || isNonTsDiagnosticCommand(command)
  );
}

export function isSafeDiagnosticCommand(command: string): boolean {
  const c = command.trim().replace(/\s+/g, " ");
  // A raw newline in the ORIGINAL (pre-collapse) command means the input
  // spans lines, so it cannot be a SINGLE diagnostic command: the collapse
  // above would otherwise hide `npm test\nrm -rf /` as the single
  // `npm test rm -rf /`. Newline-separated diagnostics are still allowed —
  // evaluateBashGated's segment scan then checks each line independently (each
  // must itself be a diagnostic or a safe-prefix command), the same
  // semantics as `&&`.
  if (/\n/.test(command)) return false;
  if (isSafeSingleDiagnosticCommand(c)) return true;
  // Allow && chaining only; reject all other shell operators.
  // Strip && before checking for other operators (&& contains &).
  const withoutAndAnd = c.replace(/\s*&&\s*/g, " ");
  if (hasShellControlOperator(withoutAndAnd)) return false;
  const parts = c.split(/\s+&&\s+/);
  return parts.length > 1 && parts.every(isSafeSingleDiagnosticCommand);
}

export function normalizeCargoCommand(c: string): string {
  // Strip `+nightly` or other toolchain overrides from cargo commands before matching.
  // e.g. "cargo +nightly check " -> "cargo check "
  return c.replace(/\bcargo\s+\+\w+\s+/g, "cargo ");
}

/**
 * Word-boundary prefix match. A space-terminated prefix ("git add ") carries
 * its own boundary; it also matches the bare command ("git add" — the
 * idiomatic no-args form) but never a longer word. A NON-space-terminated
 * prefix ("flutter test") must match the exact command or one followed by
 * whitespace — a bare `startsWith` would let "flutter testing" (or
 * "lsof" for "ls") match, silently broadening the allowlist.
 */
export function matchesSafePrefix(segment: string, p: string): boolean {
  if (p.endsWith(" ")) return segment.startsWith(p) || segment === p.trim();
  return (
    segment === p || segment.startsWith(p + " ") || segment.startsWith(p + "\t")
  );
}

export function isSafePrefixCommand(
  segment: string,
  prefixes: readonly string[],
): boolean {
  if (isSafeSingleDiagnosticCommand(segment)) return true;
  const normalized = normalizeCargoCommand(segment);
  return (
    prefixes.some((p) => matchesSafePrefix(segment, p)) ||
    prefixes.some((p) => matchesSafePrefix(normalized, p))
  );
}
