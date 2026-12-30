// Declarations for workflow-storage.mjs.

export type WorkflowScope = "project" | "global" | "bundled";

export interface WorkflowDirs {
  project: string;
  global: string;
  bundled: string | null;
  override: string | null;
}

export function workflowsDirs(cwd?: string): WorkflowDirs;
export function listWorkflows(
  cwd?: string,
): Array<{ name: string; scope: WorkflowScope }>;
export function listWorkflowsWithDocs(cwd?: string): Array<{
  name: string;
  scope: WorkflowScope;
  doc: Record<string, unknown> | null;
}>;
export function loadWorkflow(
  cwd: string | undefined,
  name: string,
): Record<string, unknown> | null;
export function loadWorkflowWithScope(
  cwd: string | undefined,
  name: string,
): {
  name: string;
  scope: WorkflowScope;
  doc: Record<string, unknown>;
} | null;
export function workflowScope(
  cwd: string | undefined,
  name: string,
): WorkflowScope | null;
export function saveWorkflow(
  cwd: string | undefined,
  doc: Record<string, unknown>,
  scope?: WorkflowScope,
): { ok: true; path: string } | { ok: false; error: string };
export function deleteWorkflow(
  cwd: string | undefined,
  name: string,
  scope?: WorkflowScope,
): { ok: true } | { ok: false; error: string };
