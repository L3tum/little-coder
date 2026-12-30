// Type declarations for workflow-def.mjs (the workflow definition core —
// format, validator, template renderer, storage, starter templates).
// Sibling `.d.mts` next to the `.mjs`: under the repo's
// `moduleResolution: "bundler"`, a `../_shared/workflow-def.mjs` import from
// TS resolves to this declaration (TS maps `.mjs` → `.d.mts`).
//
// The module itself is plain dependency-light ESM (node:fs/os/path +
// atomic-write transitively via settings-write.mjs) so the plain-.mjs
// web-UI server can import it natively and the jiti-loaded TS extensions can
// import it with these types.

/** The only supported top-level `version`. */
export const WORKFLOW_VERSION: number;
/** Hard cap on node count per workflow. */
export const MAX_WORKFLOW_NODES: number;
/** Default cap on a map edge's fan-out (`workflows.maxFanOut`). */
export const DEFAULT_MAX_FAN_OUT: number;
/** Default cap on subagent executions per run (`workflows.maxSubagentsPerRun`). */
export const DEFAULT_MAX_SUBAGENTS_PER_RUN: number;
/** Default wall-clock budget for one code-node body (`workflows.codeNodeTimeoutMs`). */
export const DEFAULT_CODE_NODE_TIMEOUT_MS: number;
/** A workflow name is a filename-safe identifier. */
export const WORKFLOW_NAME_RE: RegExp;
/**
 * Command/tool binding names (the optional `command` / `tool` fields):
 * filename-safe lowercase identifiers, no length cap.
 */
export const WORKFLOW_BINDING_NAME_RE: RegExp;
/** The node types the format understands. */
export const NODE_TYPES: string[];
/** The `action` node's three variants. */
export const ACTION_KINDS: ["notify", "write_file", "plan_phase"];

/** True when `name` is a valid workflow name. */
export function isValidWorkflowName(name: unknown): boolean;
/** Best-effort sanitize into a valid workflow name ("" when nothing usable). */
export function sanitizeWorkflowName(raw: unknown): string;

// ---------------------------------------------------------------------------
// Template rendering
// ---------------------------------------------------------------------------

/** The template reference context (see workflow-def.mjs renderTemplate). */
export interface TemplateCtx {
  /** Own-key dictionaries; null-prototype objects and malformed values are safe. */
  args?: Record<string, unknown> | null;
  inputs?: Record<string, unknown> | null;
  /**
   * Node ids pruned this run (unchosen switch branches — they never ran,
   * so they have no entry in `inputs`). A ref naming a pruned node renders
   * as an empty string; a ref naming nothing in the doc is still an error.
   */
  pruned?: readonly string[] | Set<string> | null;
  mapMode?: boolean;
  item?: string;
  index?: number;
  count?: number;
}

export type TemplateRenderResult =
  { ok: true; text: string } | { ok: false; error: string };

/**
 * Pure template renderer: `{{args.<name>}}`, `{{<nodeId>}}`, and — in map
 * mode — `{{item}}`/`{{index}}`/`{{count}}`. String substitution only (no
 * eval); a ref whose value is a string[] renders newline-joined. A ref
 * naming a node id in `pruned` (an unchosen switch branch) renders as an
 * empty string instead of an unknown-ref error; other unknown refs are
 * still errors.
 */
export function renderTemplate(
  template: unknown,
  ctx?: TemplateCtx | null,
): TemplateRenderResult;
/** List the unknown refs in a template (empty when all resolve). */
export function unknownTemplateRefs(
  template: unknown,
  args: Set<string> | null | undefined,
  inputs: Set<string> | null | undefined,
  mapMode: boolean,
): string[];

// ---------------------------------------------------------------------------
// Run-arg parsing
// ---------------------------------------------------------------------------

/**
 * Parses the raw trailing arguments of `/workflow <name> <rest>` (or a
 * workflow's registered command binding). Never throws.
 *
 * - empty / whitespace → `{ args: {} }`
 * - starts with `{` → JSON-parsed as an object (malformed JSON or a
 *   non-object → `error`)
 * - otherwise, exactly one declared arg → the raw string (NOT
 *   JSON-parsed) is hoisted into that arg
 * - otherwise → `error` listing the declared arg names + JSON form
 */
export function parseWorkflowArgs(
  rawArgs: unknown,
  argNames?: readonly unknown[] | null,
): { args: Record<string, string>; error?: string };

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

export type WorkflowValidationResult =
  | { ok: true; workflow: Record<string, unknown> }
  | { ok: false; errors: string[] };

/**
 * Validate a workflow definition document against all graph rules (DAG, one
 * entry, map-source, gate-single-outgoing, split/join input match, template
 * refs, caps). Never throws.
 */
export function validateWorkflow(
  doc: unknown,
  limits?: { maxFanOut?: unknown } | null,
): WorkflowValidationResult;

/**
 * Rewrite every `if` node into the two-label `switch` it means (`true` = the
 * node's single predicate, or `notEquals: ""` — non-empty — when it carries
 * none; `false` = the `default` case). `validateWorkflow` applies this to the
 * copy it RETURNS, so the runner executes an ordinary switch while the
 * on-disk document and both editors keep `type: "if"`.
 *
 * Returns `doc` itself (no copy at all) when it contains no `if` node: the
 * function is idempotent on a switch-only document and never mutates its
 * input.
 */
export function desugarIf<T>(doc: T): T;

// ---------------------------------------------------------------------------
// Split / join pure semantics
// ---------------------------------------------------------------------------

export function splitValue(
  text: unknown,
  delimiter: unknown,
  trim?: boolean,
  dropEmpty?: boolean,
): string[];
export function joinValue(
  value: string | string[] | unknown,
  delimiter: unknown,
): string;

// ---------------------------------------------------------------------------
// Storage
// ---------------------------------------------------------------------------

/** A workflow storage scope, in resolution precedence order. */
export type WorkflowScope = "project" | "global" | "bundled";

/** The workflow dirs for a cwd (project / global / bundled / test override). */
export interface WorkflowDirs {
  project: string;
  global: string;
  /** Null when bundled is unavailable or disabled by the single-dir override. */
  bundled: string | null;
  override: string | null;
}
export function workflowsDirs(cwd?: string): WorkflowDirs;
/** List visible workflows (project → global → bundled). Never throws. */
export function listWorkflows(
  cwd?: string,
): { name: string; scope: WorkflowScope }[];
/**
 * listWorkflows WITH the parsed documents: the same {name, scope}
 * projection as listWorkflows (same order, same labels, including the
 * malformed-project/shadow rules), plus `doc` — the parsed document of
 * the name's governing file, or null when that file is not loadable
 * (malformed project entry with no loadable same-named global or bundled
 * file). Single pass: every workflow file is read+parsed at most once. Never
 * throws.
 */
export function listWorkflowsWithDocs(cwd?: string): {
  name: string;
  scope: WorkflowScope;
  doc: Record<string, unknown> | null;
}[];
/** Load one workflow by name (project → global → bundled), or null. */
export function loadWorkflow(
  cwd: string | undefined,
  name: string,
): Record<string, unknown> | null;
/**
 * Load one workflow by name AND report the scope it resolved from — the
 * single-pass equivalent of loadWorkflow + workflowScope (which otherwise
 * read+parse the same file twice). Resolution is byte-for-byte
 * loadWorkflow's; returns null when loadWorkflow would return null.
 */
export function loadWorkflowWithScope(
  cwd: string | undefined,
  name: string,
): {
  name: string;
  scope: WorkflowScope;
  doc: Record<string, unknown>;
} | null;
/**
 * The storage scope loadWorkflow(cwd, name) would resolve `name` from, or
 * null when loadWorkflow would return null. Mirrors loadWorkflow's exact
 * resolution (project → global → bundled, malformed-file fallthrough).
 */
export function workflowScope(
  cwd: string | undefined,
  name: string,
): WorkflowScope | null;
/**
 * Save a workflow to a writable scope ("project" by default or "global")
 * (atomic). An explicit "bundled" save creates a PROJECT override; bundled
 * files are read-only. Returns {ok,path|error}.
 */
export function saveWorkflow(
  cwd: string | undefined,
  doc: Record<string, unknown>,
  scope?: WorkflowScope,
): { ok: true; path: string } | { ok: false; error: string };
/**
 * Delete a workflow from a writable scope (project first, then global).
 * With an explicit `scope`, only that scope's file is a candidate (the TUI
 * editor passes it so an UNTRUSTED project deleting a visible GLOBAL
 * workflow never touches a hidden project-scope file of the same name);
 * explicit "bundled" is not found. Without it the historical first-hit-wins
 * resolution applies. Bundled files are never deleted. Never throws.
 */
export function deleteWorkflow(
  cwd: string | undefined,
  name: string,
  scope?: WorkflowScope,
): { ok: true } | { ok: false; error: string };

// ---------------------------------------------------------------------------
// Starter templates + snippet palette
// ---------------------------------------------------------------------------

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
