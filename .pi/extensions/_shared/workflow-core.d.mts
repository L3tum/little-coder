// Declarations for workflow-core.mjs. The public workflow-def.mjs barrel
// re-exports the format-facing subset; validation/storage import the internal
// defensive helpers declared here as well.

export const WORKFLOW_VERSION: number;
export const MAX_WORKFLOW_NODES: number;
export const DEFAULT_MAX_FAN_OUT: number;
export const DEFAULT_MAX_SUBAGENTS_PER_RUN: number;
export const DEFAULT_CODE_NODE_TIMEOUT_MS: number;
export const WORKFLOW_NAME_RE: RegExp;
export const WORKFLOW_BINDING_NAME_RE: RegExp;
export const NODE_TYPES: string[];
export const ACTION_KINDS: ["notify", "write_file", "plan_phase"];

/** @internal Shared with workflow-validation.mjs. */
export const MAP_SOURCE_TYPES: Set<string>;
/** @internal Shared with workflow-validation.mjs. */
export const IF_OPS: string[];
/** @internal Shared with workflow-validation.mjs. */
export const IF_LABELS: string[];

/** @internal Defensive dictionary construction. */
export function newDictionary(hasProto?: boolean): Record<string, unknown>;
/** @internal Define an own data property, including `__proto__`. */
export function setDictionaryEntry(
  dict: Record<string, unknown>,
  key: string,
  value: unknown,
): void;
/** @internal */ export function hasOwn(obj: unknown, key: string): boolean;
/** @internal */ export function ownValue(obj: unknown, key: string): unknown;
/** @internal */ export function readValue(obj: unknown, key: string): unknown;
/** @internal */ export function safeString(
  value: unknown,
  fallback?: string,
): string;
/** @internal */ export function safeErrorMessage(err: unknown): string;
/** @internal */ export function arrayIncludes(
  array: unknown,
  value: unknown,
): boolean;
/** @internal */ export function setHas(set: unknown, key: unknown): boolean;
/** @internal */ export function prunedHas(
  pruned: unknown,
  ref: string,
): boolean;

export function isValidWorkflowName(name: unknown): boolean;
export function sanitizeWorkflowName(raw: unknown): string;

export interface TemplateCtx {
  args?: Record<string, unknown> | null;
  inputs?: Record<string, unknown> | null;
  pruned?: readonly string[] | Set<string> | null;
  mapMode?: boolean;
  item?: string;
  index?: number;
  count?: number;
}

export type TemplateRenderResult =
  { ok: true; text: string } | { ok: false; error: string };

export function renderTemplate(
  template: unknown,
  ctx?: TemplateCtx | null,
): TemplateRenderResult;
export function unknownTemplateRefs(
  template: unknown,
  args: Set<string> | null | undefined,
  inputs: Set<string> | null | undefined,
  mapMode: boolean,
): string[];

export function parseWorkflowArgs(
  rawArgs: unknown,
  argNames?: readonly unknown[] | null,
): { args: Record<string, string>; error?: string };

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
