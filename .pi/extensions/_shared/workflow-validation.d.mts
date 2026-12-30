// Declarations for workflow-validation.mjs.

export type WorkflowValidationResult =
  | { ok: true; workflow: Record<string, unknown> }
  | { ok: false; errors: string[] };

/** Validate graph shape, references, binding fields, and configured caps. */
export function validateWorkflow(
  doc: unknown,
  limits?: { maxFanOut?: unknown } | null,
): WorkflowValidationResult;

/** Rewrite authoring-only `if` nodes into ordinary two-label switches. */
export function desugarIf<T>(doc: T): T;
