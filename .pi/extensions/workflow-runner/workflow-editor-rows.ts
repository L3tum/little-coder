/**
 * Per-type row factories for the TUI workflow editor's inspector pane
 * (the right pane of workflow-editor.ts).
 *
 * A Row is one line of the inspector (hint / editor / input / picker /
 * toggle). The named factories build rows for the workflow section
 * (description, command/tool bindings, args) and for the selected node /
 * edge entry per field type; their composition (which rows, in which
 * order, for the current selection) lives in
 * workflow-editor-render.ts (buildEditorRows).
 *
 * Rows read and write the LIVE doc through the RowDocAccess seam instead
 * of capturing a snapshot: the editor's doc is replaced (clone-based
 * model mutations) on every change, and a row may outlive several doc
 * replacements — display()/applyText()/options() closures run against
 * the current doc at call time.
 */

import type { AgentConfig } from "../_shared/delegation/api.js";
import {
  ACTION_KINDS,
  IF_OPS,
  SWITCH_OPS,
  ifPredicateOp,
  renameArg,
  renameNode,
  setArgField,
  setBindingField,
  setDescription,
  setEdgeKind,
  setEdgeLabel,
  setEdgeLimit,
  setIfPredicateOp,
  setIfPredicateValue,
  setNodeField,
  setSwitchCaseLabel,
  setSwitchCaseOp,
  setSwitchCaseValue,
  switchCaseOp,
  type EditResult,
  type IfOp,
  type SwitchOp,
  type WfCase,
  type WfEdge,
  type WorkflowDoc,
} from "./workflow-editor-model.js";

export type RowKind = "hint" | "editor" | "input" | "picker" | "toggle";

/** One line of the inspector. Values are read from the live doc at render
 *  time (display); applyText runs a model mutation (clone-based, never
 *  throws). */
export interface Row {
  id: string;
  kind: RowKind;
  label: string;
  focusable: boolean;
  hint?: string;
  /** Current display value (doc-derived, evaluated at render/commit). Not
   *  used by hint rows. */
  display?: () => string;
  /** Apply a text value (input rows: commit; editor rows: live sync). */
  applyText?: (v: string) => { changed: boolean; error?: string };
  toggle?: () => void;
  options?: () => string[];
  /** The arg key this row belongs to (set on every field row of the arg). */
  argKey?: string;
  /** The switch case this row belongs to (set on every case field row). */
  caseRef?: { nodeId: string; idx: number };
  /** x on an UNEDITED focused field deletes this row's target (set on
   *  arg key rows and case label/value rows); other text fields let an
   *  "x" type in. */
  xDeletable?: boolean;
}

/** The live-doc seam row factories run against (the editor implements it:
 *  doc() = current doc, setDoc replaces it, applyModel adds the editor's
 *  bookkeeping for toggle rows). */
export interface RowDocAccess {
  doc(): WorkflowDoc;
  setDoc(d: WorkflowDoc): void;
  applyModel(fn: (d: WorkflowDoc) => EditResult): {
    ok: boolean;
    error?: string;
  };
}

// ---------------------------------------------------------------------------
// Doc-derived helpers (pure)
// ---------------------------------------------------------------------------

/** The template refs available to `nodeId`'s template fields.
 *  {{item}}/{{index}}/{{count}} only on map edges. */
export function refsFor(doc: WorkflowDoc, nodeId: string): string[] {
  const srcs = new Set<string>();
  let isMap = false;
  for (const e of doc.edges ?? []) {
    if (e?.to !== nodeId) continue;
    if (typeof e.from === "string") srcs.add(e.from);
    if (e.kind === "map") isMap = true;
  }
  const refs = [...srcs];
  for (const k of Object.keys(doc.args ?? {})) refs.push(`args.${k}`);
  if (isMap) refs.push("item", "index", "count");
  return refs;
}

/** The node ids with an edge into `nodeId` (the split/join input
 *  picker's options). */
export function nodeInputOptions(doc: WorkflowDoc, nodeId: string): string[] {
  const srcs: string[] = [];
  const seen = new Set<string>();
  for (const e of doc.edges ?? []) {
    if (e?.to !== nodeId) continue;
    if (typeof e.from === "string" && !seen.has(e.from)) {
      seen.add(e.from);
      srcs.push(e.from);
    }
  }
  return srcs;
}

// ---------------------------------------------------------------------------
// Workflow-section rows (list selection 0)
// ---------------------------------------------------------------------------

export function workflowDescriptionRow(ctx: RowDocAccess): Row {
  return {
    id: "wf.description",
    kind: "editor",
    label: "description",
    focusable: true,
    display: () => String(ctx.doc().description ?? ""),
    applyText: (v) => {
      const r = setDescription(ctx.doc(), v);
      ctx.setDoc(r.doc);
      return { changed: r.changed, error: r.error };
    },
  };
}

export function workflowCommandRow(ctx: RowDocAccess): Row {
  return {
    id: "wf.command",
    kind: "input",
    label: "command binding",
    focusable: true,
    hint: "slash command that runs this workflow (persisted; re-registered at load)",
    display: () => String(ctx.doc().command ?? ""),
    applyText: (v) => {
      const r = setBindingField(ctx.doc(), "command", v);
      ctx.setDoc(r.doc);
      return { changed: r.changed, error: r.error };
    },
  };
}

export function workflowToolRow(ctx: RowDocAccess): Row {
  return {
    id: "wf.tool",
    kind: "input",
    label: "tool binding",
    focusable: true,
    hint: "LLM-callable tool name (persisted; re-registered at load)",
    display: () => String(ctx.doc().tool ?? ""),
    applyText: (v) => {
      const r = setBindingField(ctx.doc(), "tool", v);
      ctx.setDoc(r.doc);
      return { changed: r.changed, error: r.error };
    },
  };
}

export function workflowToolDescriptionRow(ctx: RowDocAccess): Row {
  return {
    id: "wf.toolDescription",
    kind: "input",
    label: "tool description",
    focusable: true,
    display: () => String(ctx.doc().toolDescription ?? ""),
    applyText: (v) => {
      const r = setBindingField(ctx.doc(), "toolDescription", v);
      ctx.setDoc(r.doc);
      return { changed: r.changed, error: r.error };
    },
  };
}

export function workflowArgsHintRow(ctx: RowDocAccess): Row {
  const argKeys = Object.keys(ctx.doc().args ?? {});
  return {
    id: "wf.args-hint",
    kind: "hint",
    label: `args (${argKeys.length}) — a add · x on an arg row removes`,
    focusable: false,
  };
}

export function argKeyRow(ctx: RowDocAccess, k: string): Row {
  return {
    id: `arg.${k}.key`,
    kind: "input",
    label: `arg: ${k}`,
    focusable: true,
    hint: "rename the key; enter/blur to commit",
    display: () => k,
    argKey: k,
    xDeletable: true,
    applyText: (v) => {
      const r = renameArg(ctx.doc(), k, v);
      if (r.error) return { changed: false, error: r.error };
      ctx.setDoc(r.doc);
      return { changed: r.changed };
    },
  };
}

export function argDefaultRow(ctx: RowDocAccess, k: string): Row {
  return {
    id: `arg.${k}.default`,
    kind: "input",
    label: "default",
    focusable: true,
    hint: "blank clears the default",
    display: () => String(ctx.doc().args?.[k]?.default ?? ""),
    argKey: k,
    applyText: (v) => {
      const r = setArgField(ctx.doc(), k, "default", v);
      ctx.setDoc(r.doc);
      return { changed: r.changed, error: r.error };
    },
  };
}

export function argRequiredRow(ctx: RowDocAccess, k: string): Row {
  return {
    id: `arg.${k}.required`,
    kind: "toggle",
    label: "required",
    focusable: true,
    display: () => (ctx.doc().args?.[k]?.required ? "[x]" : "[ ]"),
    argKey: k,
    toggle: () => {
      const cur = !!ctx.doc().args?.[k]?.required;
      ctx.applyModel((dd) => setArgField(dd, k, "required", !cur));
    },
  };
}

export function argDescriptionRow(ctx: RowDocAccess, k: string): Row {
  return {
    id: `arg.${k}.description`,
    kind: "input",
    label: "description",
    focusable: true,
    display: () => String(ctx.doc().args?.[k]?.description ?? ""),
    argKey: k,
    applyText: (v) => {
      const r = setArgField(ctx.doc(), k, "description", v);
      ctx.setDoc(r.doc);
      return { changed: r.changed, error: r.error };
    },
  };
}

// ---------------------------------------------------------------------------
// Node rows (per node type)
// ---------------------------------------------------------------------------

export function subagentAgentRow(
  ctx: RowDocAccess,
  agents: AgentConfig[],
  nodeId: string,
): Row {
  return {
    id: `n.${nodeId}.agent`,
    kind: "picker",
    label: "agent",
    focusable: true,
    hint: "(blank = default agent)",
    display: () => String(ctx.doc().nodes?.[nodeId]?.agent ?? "") || "(none)",
    applyText: (v) => {
      const r = setNodeField(ctx.doc(), nodeId, "agent", v);
      ctx.setDoc(r.doc);
      return { changed: r.changed, error: r.error };
    },
    options: () => ["(none)", ...agents.map((a) => a.name)],
  };
}

export function subagentTaskRow(ctx: RowDocAccess, nodeId: string): Row {
  return {
    id: `n.${nodeId}.task`,
    kind: "editor",
    label: "task",
    focusable: true,
    hint: `refs: ${
      refsFor(ctx.doc(), nodeId)
        .map((r) => `{{${r}}}`)
        .join(" ") || "(none wired yet)"
    }`,
    display: () => String(ctx.doc().nodes?.[nodeId]?.task ?? ""),
    applyText: (v) => {
      const r = setNodeField(ctx.doc(), nodeId, "task", v);
      ctx.setDoc(r.doc);
      return { changed: r.changed, error: r.error };
    },
  };
}

export function subagentModelRow(ctx: RowDocAccess, nodeId: string): Row {
  return {
    id: `n.${nodeId}.model`,
    kind: "input",
    label: "model",
    focusable: true,
    display: () => String(ctx.doc().nodes?.[nodeId]?.model ?? ""),
    applyText: (v) => {
      const r = setNodeField(ctx.doc(), nodeId, "model", v);
      ctx.setDoc(r.doc);
      return { changed: r.changed, error: r.error };
    },
  };
}

export function subagentThinkingRow(ctx: RowDocAccess, nodeId: string): Row {
  return {
    id: `n.${nodeId}.thinking`,
    kind: "input",
    label: "thinking",
    focusable: true,
    display: () => String(ctx.doc().nodes?.[nodeId]?.thinking ?? ""),
    applyText: (v) => {
      const r = setNodeField(ctx.doc(), nodeId, "thinking", v);
      ctx.setDoc(r.doc);
      return { changed: r.changed, error: r.error };
    },
  };
}

export function codeCodeRow(ctx: RowDocAccess, nodeId: string): Row {
  return {
    id: `n.${nodeId}.code`,
    kind: "editor",
    label: "code",
    focusable: true,
    hint: "runs in a vm sandbox (no require); returns output",
    display: () => String(ctx.doc().nodes?.[nodeId]?.code ?? ""),
    applyText: (v) => {
      const r = setNodeField(ctx.doc(), nodeId, "code", v);
      ctx.setDoc(r.doc);
      return { changed: r.changed, error: r.error };
    },
  };
}

/** The split/join "input" picker (which node feeds this one). */
export function splitJoinInputRow(ctx: RowDocAccess, nodeId: string): Row {
  return {
    id: `n.${nodeId}.input`,
    kind: "picker",
    label: "input",
    focusable: true,
    display: () => {
      const v = ctx.doc().nodes?.[nodeId]?.input;
      return v === "" || v === undefined || v === null ? "(none)" : String(v);
    },
    options: () => ["(none)", ...nodeInputOptions(ctx.doc(), nodeId)],
    applyText: (v) => {
      const r = setNodeField(ctx.doc(), nodeId, "input", v);
      ctx.setDoc(r.doc);
      return { changed: r.changed, error: r.error };
    },
  };
}

export function delimiterRow(ctx: RowDocAccess, nodeId: string): Row {
  return {
    id: `n.${nodeId}.delimiter`,
    kind: "input",
    label: "delimiter",
    focusable: true,
    display: () => String(ctx.doc().nodes?.[nodeId]?.delimiter ?? ""),
    applyText: (v) => {
      const r = setNodeField(ctx.doc(), nodeId, "delimiter", v);
      ctx.setDoc(r.doc);
      return { changed: r.changed, error: r.error };
    },
  };
}

export function trimToggleRow(ctx: RowDocAccess, nodeId: string): Row {
  return {
    id: `n.${nodeId}.trim`,
    kind: "toggle",
    label: "trim",
    focusable: true,
    display: () => (ctx.doc().nodes?.[nodeId]?.trim ? "[x]" : "[ ]"),
    toggle: () =>
      ctx.applyModel((dd) =>
        setNodeField(dd, nodeId, "trim", !ctx.doc().nodes?.[nodeId]?.trim),
      ),
  };
}

export function dropEmptyToggleRow(ctx: RowDocAccess, nodeId: string): Row {
  return {
    id: `n.${nodeId}.dropEmpty`,
    kind: "toggle",
    label: "dropEmpty",
    focusable: true,
    display: () => (ctx.doc().nodes?.[nodeId]?.dropEmpty ? "[x]" : "[ ]"),
    toggle: () =>
      ctx.applyModel((dd) =>
        setNodeField(
          dd,
          nodeId,
          "dropEmpty",
          !ctx.doc().nodes?.[nodeId]?.dropEmpty,
        ),
      ),
  };
}

export function gatePromptRow(ctx: RowDocAccess, nodeId: string): Row {
  return {
    id: `n.${nodeId}.prompt`,
    kind: "editor",
    label: "prompt",
    focusable: true,
    hint: `refs: ${
      refsFor(ctx.doc(), nodeId)
        .map((r) => `{{${r}}}`)
        .join(" ") || "(none wired yet)"
    }`,
    display: () => String(ctx.doc().nodes?.[nodeId]?.prompt ?? ""),
    applyText: (v) => {
      const r = setNodeField(ctx.doc(), nodeId, "prompt", v);
      ctx.setDoc(r.doc);
      return { changed: r.changed, error: r.error };
    },
  };
}

export function switchInputRow(ctx: RowDocAccess, nodeId: string): Row {
  return {
    id: `n.${nodeId}.input`,
    kind: "editor",
    label: "input (value to switch on)",
    focusable: true,
    hint: `refs: ${
      refsFor(ctx.doc(), nodeId)
        .map((r) => `{{${r}}}`)
        .join(" ") || "(none wired yet)"
    }`,
    display: () => String(ctx.doc().nodes?.[nodeId]?.input ?? ""),
    applyText: (v) => {
      const r = setNodeField(ctx.doc(), nodeId, "input", v);
      ctx.setDoc(r.doc);
      return { changed: r.changed, error: r.error };
    },
  };
}

export function switchCasesHintRow(ctx: RowDocAccess, nodeId: string): Row {
  const cases: WfCase[] = ctx.doc().nodes?.[nodeId]?.cases ?? [];
  return {
    id: `n.${nodeId}.cases-hint`,
    kind: "hint",
    label: `cases (${cases.length}) — first match wins; a add · u/i move · x remove (on a case row)`,
    focusable: false,
  };
}

export function switchCaseLabelRow(
  ctx: RowDocAccess,
  nodeId: string,
  i: number,
): Row {
  return {
    id: `n.${nodeId}.case.${i}.label`,
    kind: "input",
    label: `case ${i + 1} label`,
    focusable: true,
    display: () => {
      const cur = ctx.doc().nodes?.[nodeId]?.cases?.[i];
      return String(cur?.label ?? "");
    },
    caseRef: { nodeId, idx: i },
    xDeletable: true,
    applyText: (v) => {
      const r = setSwitchCaseLabel(ctx.doc(), nodeId, i, v);
      if (r.error) return { changed: false, error: r.error };
      ctx.setDoc(r.doc);
      return { changed: r.changed };
    },
  };
}

export function switchCaseOpRow(
  ctx: RowDocAccess,
  nodeId: string,
  i: number,
): Row {
  return {
    id: `n.${nodeId}.case.${i}.op`,
    kind: "picker",
    label: "op",
    focusable: true,
    display: () => {
      const cur = ctx.doc().nodes?.[nodeId]?.cases?.[i];
      return switchCaseOp(cur);
    },
    options: () => [...SWITCH_OPS, "default"],
    caseRef: { nodeId, idx: i },
    applyText: (v) => {
      const r = setSwitchCaseOp(ctx.doc(), nodeId, i, v as SwitchOp);
      ctx.setDoc(r.doc);
      return { changed: r.changed, error: r.error };
    },
  };
}

export function switchCaseValueRow(
  ctx: RowDocAccess,
  nodeId: string,
  i: number,
): Row {
  return {
    id: `n.${nodeId}.case.${i}.value`,
    kind: "input",
    label: `value (${switchCaseOp(ctx.doc().nodes?.[nodeId]?.cases?.[i])})`,
    focusable: true,
    display: () => {
      const cur = ctx.doc().nodes?.[nodeId]?.cases?.[i];
      const op = switchCaseOp(cur);
      if (op === "default") return ""; // web renders the default value empty
      return String(cur?.[op] ?? "");
    },
    caseRef: { nodeId, idx: i },
    xDeletable: true,
    applyText: (v) => {
      const r = setSwitchCaseValue(ctx.doc(), nodeId, i, v);
      ctx.setDoc(r.doc);
      return { changed: r.changed, error: r.error };
    },
  };
}

/**
 * if node: the value to test. The outgoing edges are labelled `true`/`false`
 * (the validator enforces exactly those two), so the two labelled edge rows
 * ARE the branches — no case list to author here.
 */
export function ifInputRow(ctx: RowDocAccess, nodeId: string): Row {
  return {
    id: `n.${nodeId}.input`,
    kind: "editor",
    label: "input (value to test)",
    focusable: true,
    hint: `refs: ${
      refsFor(ctx.doc(), nodeId)
        .map((r) => `{{${r}}}`)
        .join(" ") || "(none wired yet)"
    }`,
    display: () => String(ctx.doc().nodes?.[nodeId]?.input ?? ""),
    applyText: (v) => {
      const r = setNodeField(ctx.doc(), nodeId, "input", v);
      ctx.setDoc(r.doc);
      return { changed: r.changed, error: r.error };
    },
  };
}

/** if node: the predicate operator ("" = test non-empty). */
export function ifPredicateOpRow(ctx: RowDocAccess, nodeId: string): Row {
  const TRUTHY = "(truthiness: non-empty)";
  return {
    id: `n.${nodeId}.predicate`,
    kind: "picker",
    label: "predicate",
    focusable: true,
    display: () => ifPredicateOp(ctx.doc().nodes?.[nodeId]) || TRUTHY,
    options: () => [TRUTHY, ...IF_OPS],
    applyText: (v) => {
      const r = setIfPredicateOp(
        ctx.doc(),
        nodeId,
        v === TRUTHY ? "" : (v as IfOp),
      );
      ctx.setDoc(r.doc);
      return { changed: r.changed, error: r.error };
    },
  };
}

/** if node: the predicate's value (only meaningful once an op is picked). */
export function ifPredicateValueRow(ctx: RowDocAccess, nodeId: string): Row {
  return {
    id: `n.${nodeId}.predicateValue`,
    kind: "input",
    label: `value (${ifPredicateOp(ctx.doc().nodes?.[nodeId]) || "equals"})`,
    focusable: true,
    display: () => {
      const def = ctx.doc().nodes?.[nodeId];
      const op = ifPredicateOp(def);
      return op === "" ? "" : String(def?.[op] ?? "");
    },
    applyText: (v) => {
      const r = setIfPredicateValue(ctx.doc(), nodeId, v);
      ctx.setDoc(r.doc);
      return { changed: r.changed, error: r.error };
    },
  };
}

/** action node: the variant picker. Switching variants leaves the other
 *  variants' fields in the def (harmless — the validator checks the ACTIVE
 *  variant's fields only, and the runner reads the same field). */
export function actionKindRow(ctx: RowDocAccess, nodeId: string): Row {
  return {
    id: `n.${nodeId}.action`,
    kind: "picker",
    label: "action",
    focusable: true,
    display: () => String(ctx.doc().nodes?.[nodeId]?.action ?? ACTION_KINDS[0]),
    options: () => [...ACTION_KINDS],
    applyText: (v) => {
      const r = setNodeField(ctx.doc(), nodeId, "action", v);
      ctx.setDoc(r.doc);
      return { changed: r.changed, error: r.error };
    },
  };
}

/** action node: one text field (message / path / content). `editor` rows are
 *  multi-line in the inspector, which is what `content` needs. */
export function actionFieldRow(
  ctx: RowDocAccess,
  nodeId: string,
  field: "message" | "path" | "content",
  label: string,
  hint?: string,
): Row {
  const multiline = field !== "path";
  return {
    id: `n.${nodeId}.${field}`,
    kind: multiline ? "editor" : "input",
    label,
    focusable: true,
    hint,
    display: () => String(ctx.doc().nodes?.[nodeId]?.[field] ?? ""),
    applyText: (v) => {
      const r = setNodeField(ctx.doc(), nodeId, field, v);
      ctx.setDoc(r.doc);
      return { changed: r.changed, error: r.error };
    },
  };
}

/** action plan_phase: enter / exit. */
export function actionOpRow(ctx: RowDocAccess, nodeId: string): Row {
  return {
    id: `n.${nodeId}.op`,
    kind: "picker",
    label: "op",
    focusable: true,
    display: () =>
      ctx.doc().nodes?.[nodeId]?.op === "exit" ? "exit" : "enter",
    options: () => ["enter", "exit"],
    applyText: (v) => {
      const r = setNodeField(
        ctx.doc(),
        nodeId,
        "op",
        v === "exit" ? "exit" : "enter",
      );
      ctx.setDoc(r.doc);
      return { changed: r.changed, error: r.error };
    },
  };
}

export function nodeRenameRow(ctx: RowDocAccess, nodeId: string): Row {
  return {
    id: `n.${nodeId}.id`,
    kind: "input",
    label: "id (rename)",
    focusable: true,
    hint: "rename rewrites edges + {{ref}}s; enter/blur to commit",
    display: () => nodeId,
    applyText: (v) => {
      const r = renameNode(ctx.doc(), nodeId, v);
      if (r.error) return { changed: false, error: r.error };
      ctx.setDoc(r.doc);
      return { changed: r.changed };
    },
  };
}

// ---------------------------------------------------------------------------
// Edge rows
// ---------------------------------------------------------------------------

/** Static hint row for an edge (label computed at build time from the
 *  edge as stored; the render layer sanitizes it). */
export function edgeHintRow(idx: number, e: WfEdge): Row {
  return {
    id: `e.${idx}.hint`,
    kind: "hint",
    label: `${e.from} → ${e.to}${e.label ? `  [${e.label}]` : ""}`,
    focusable: false,
  };
}

export function edgeKindRow(ctx: RowDocAccess, idx: number): Row {
  return {
    id: `e.${idx}.kind`,
    kind: "picker",
    label: "kind",
    focusable: true,
    hint: "map: fan out one subagent run per input item",
    display: () =>
      (ctx.doc().edges ?? [])[idx]?.kind === "map" ? "map" : "normal",
    options: () => ["normal", "map"],
    applyText: (v) => {
      const r = setEdgeKind(ctx.doc(), idx, v as "normal" | "map");
      ctx.setDoc(r.doc);
      return { changed: r.changed, error: r.error };
    },
  };
}

export function edgeLimitRow(
  ctx: RowDocAccess,
  idx: number,
  maxFanOut: number,
): Row {
  return {
    id: `e.${idx}.limit`,
    kind: "input",
    label: "fan-out limit",
    focusable: true,
    hint: `int ≥ 1 (cap: ${maxFanOut}); blank = unlimited within cap`,
    display: () => String((ctx.doc().edges ?? [])[idx]?.limit ?? ""),
    applyText: (v) => {
      const r = setEdgeLimit(ctx.doc(), idx, v);
      ctx.setDoc(r.doc);
      return { changed: r.changed, error: r.error };
    },
  };
}

/**
 * A branch edge's label. For a `switch` it is free text (any case label);
 * for an `if` the label IS the branch, so `branchLabels` (true/false) turns
 * it into a picker — the only two values the validator accepts.
 */
export function edgeLabelRow(
  ctx: RowDocAccess,
  idx: number,
  branchLabels?: string[],
): Row {
  const NONE = "(none\u2026)";
  return {
    id: `e.${idx}.label`,
    kind: branchLabels ? "picker" : "input",
    label: branchLabels ? "branch" : "case label",
    focusable: true,
    display: () =>
      String((ctx.doc().edges ?? [])[idx]?.label ?? "") ||
      (branchLabels ? NONE : ""),
    options: branchLabels ? () => [NONE, ...branchLabels] : undefined,
    applyText: (v) => {
      const r = setEdgeLabel(
        ctx.doc(),
        idx,
        v === NONE ? "" : branchLabels?.includes(v) ? v : v,
      );
      ctx.setDoc(r.doc);
      return { changed: r.changed, error: r.error };
    },
  };
}
