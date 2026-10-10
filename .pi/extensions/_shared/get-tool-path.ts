// Shared tool-path extraction: the dual `path`/`file_path` key convention
// that small models send interchangeably. Consumers (permission-gate,
// security, session-delete, plan-delete-guard) read the FIRST string key in
// this order — `path` wins over `file_path` — else undefined. Keep the
// precedence here so it cannot drift across the gate sites.
//
// Callers with OTHER semantics (a "." fallback for directory tools, a
// key-name return for in-place mutation, a "" fallback for schema
// pre-validation) must NOT use this helper — see their inline comments.
//
// NOTE: this dir intentionally has no `index.ts`, so the launcher's
// extension auto-discovery skips it — it is a library, not an extension.

export function getToolPath(
  input: Record<string, unknown> | undefined | null,
): string | undefined {
  if (!input || typeof input !== "object") return undefined;
  if (typeof input.path === "string") return input.path;
  if (typeof input.file_path === "string") return input.file_path;
  return undefined;
}
