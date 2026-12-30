// Declarations for workflow-starters.mjs.

export function splitReviewTemplate(): Record<string, unknown>;
export function planDualReviewFinalTemplate(): Record<string, unknown>;
export function triageTemplate(): Record<string, unknown>;
export function deepPlanLiteTemplate(): Record<string, unknown>;
export function starterTemplates(): Record<string, Record<string, unknown>>;

export interface CodeSnippet {
  id: string;
  label: string;
  description: string;
  code: string;
}
export function codeSnippetPalette(): CodeSnippet[];
