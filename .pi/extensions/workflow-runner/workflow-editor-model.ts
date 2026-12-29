/**
 * Pure document model + history for the TUI workflow editor
 * (docs/workflows.md — "workflow editor (TUI)").
 *
 * Mirrors the mutation semantics of the web editor
 * (../webui/www/workflow.js) one-for-one — node defaults, switch-label
 * edge assignment, rename rewrites, arg re-keys, case op moves — so a def
 * edited in either surface stays identical. Every mutation function:
 *   - clones the input doc (the caller's doc is never mutated),
 *   - applies ONE logical mutation,
 *   - returns { doc, changed, error? } and NEVER throws (bad input →
 *     changed: false + error; the original doc back, unmodified).
 *
 * No TUI / fs / settings dependencies in this file — it is fully
 * unit-testable, and the component layer (./workflow-editor.ts) decides
 * selection, history, and validation on top of it. (The one import,
 * `validateWorkflow`, is the shared pure validator — no I/O.)
 */

import {
  ACTION_KINDS,
  NODE_TYPES,
  validateWorkflow,
} from "../_shared/workflow-def.mjs";

// The def is the shared validator's input (workflow-def.mjs) — structurally
// loose (per-type node fields, loose cases); strictness is the validator's
// job, not the model's. Mirrors runner.ts's typed view.

// Re-exported so the editor surfaces (TUI rows, web ui) pick their node
// types and action variants from the SAME list the validator uses.
export { ACTION_KINDS, NODE_TYPES };

/** A switch case: `label` + exactly one op key (or `default`). */
export interface WfCase {
  label?: string;
  default?: boolean;
  [op: string]: unknown;
}

/** A workflow arg declaration. */
export interface WfArgDecl {
  type?: string;
  required?: boolean;
  default?: string;
  description?: string;
  [k: string]: unknown;
}

/** A node def — per-type fields are optional; the validator decides. */
export interface WfNodeDef {
  type?: string;
  agent?: string;
  task?: string;
  model?: string;
  thinking?: string;
  code?: string;
  input?: string;
  delimiter?: string | null;
  trim?: boolean;
  dropEmpty?: boolean;
  prompt?: string;
  /** switch node: the ordered case list. */
  cases?: WfCase[];
  /** if node: the optional single predicate (none = test non-empty). */
  equals?: string;
  notEquals?: string;
  contains?: string;
  matches?: string;
  /** action node: notify | write_file | plan_phase + its fields. */
  action?: string;
  message?: string;
  path?: string;
  content?: string;
  /** action "plan_phase": enter | exit. */
  op?: string;
  [k: string]: unknown;
}

/** An edge (map edges carry a fan-out `limit`; switch edges a case label). */
export interface WfEdge {
  from?: string;
  to?: string;
  kind?: "normal" | "map";
  limit?: number;
  label?: string;
  [k: string]: unknown;
}

/** The editable document (all sections optional while authoring). */
export interface WorkflowDoc {
  name?: string;
  version?: number;
  description?: string;
  command?: string;
  tool?: string;
  toolDescription?: string;
  args?: Record<string, WfArgDecl>;
  nodes?: Record<string, WfNodeDef>;
  edges?: WfEdge[];
  [k: string]: unknown;
}

export interface EditResult {
  doc: WorkflowDoc;
  changed: boolean;
  error?: string;
}

export const SWITCH_OPS = [
  "equals",
  "notEquals",
  "contains",
  "matches",
] as const;
export type SwitchOp = (typeof SWITCH_OPS)[number] | "default";

/** The predicate an `if` node may carry — the same four operators a switch
 *  case takes, plus "" meaning NO predicate (test non-empty-ness). */
export const IF_OPS = SWITCH_OPS;
/** "" = truthiness (no predicate). */
export type IfOp = (typeof IF_OPS)[number] | "";

/** The predicate an `if` node currently carries ("" = test non-empty). */
export function ifPredicateOp(def: WfNodeDef | undefined): IfOp {
  for (const op of IF_OPS) if (def && typeof def[op] === "string") return op;
  return "";
}

/** The operator a case carries (a case has exactly one; `default` wins
 *  over the op keys, and a missing op reads as `equals` — same precedence
 *  the web's caseOp uses). */
export function switchCaseOp(c: WfCase | undefined): SwitchOp {
  if (c?.default === true) return "default";
  for (const op of SWITCH_OPS) {
    if (c && typeof c[op] === "string") return op;
  }
  return "equals";
}

/** Deep clone via structuredClone (docs are JSON-only by construction). */
export function cloneDoc(doc: WorkflowDoc): WorkflowDoc {
  return structuredClone(doc);
}

function res(doc: WorkflowDoc, changed: boolean, error?: string): EditResult {
  return { doc, changed, ...(error !== undefined ? { error } : {}) };
}

/** Normalized clone: nodes/edges/args always present and of the right
 *  shape (a partially-authored def is still editable). */
interface NormDoc extends WorkflowDoc {
  nodes: Record<string, WfNodeDef>;
  edges: WfEdge[];
  args: Record<string, WfArgDecl>;
}

function hasOwn(dictionary: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(dictionary, key);
}

/** Copy a JSON dictionary without invoking Object.prototype setters.
 *  In particular, `{}` treats an assignment to `__proto__` as a prototype
 *  mutation; a null-prototype dictionary makes every valid key an own key. */
function ownDictionary<T>(value: unknown): Record<string, T> {
  const out = Object.create(null) as Record<string, T>;
  if (!value || typeof value !== "object" || Array.isArray(value)) return out;
  const source = value as Record<string, T>;
  for (const key of Object.keys(source)) out[key] = source[key];
  return out;
}

function norm(doc: WorkflowDoc): NormDoc {
  // norm() re-attaches nodes/edges/args below, so the cast is sound.
  const d = cloneDoc(doc) as NormDoc;
  d.nodes = ownDictionary<WfNodeDef>(d.nodes);
  if (!Array.isArray(d.edges)) d.edges = [];
  d.args = ownDictionary<WfArgDecl>(d.args);
  return d;
}

/** Run a mutation under the never-throws contract: normalize the input,
 *  apply `fn`, and convert any throw to { doc: the ORIGINAL doc,
 *  changed: false, error }. The catch falls back to the original doc,
 *  NOT a fresh clone: re-cloning a non-cloneable doc (e.g. a
 *  function-valued field) would throw inside the catch itself, which
 *  would violate the contract. */
function edit(doc: WorkflowDoc, fn: (d: NormDoc) => EditResult): EditResult {
  try {
    return fn(norm(doc));
  } catch (e) {
    return res(doc, false, String((e as Error).message ?? e));
  }
}

/** Next free node id for a type (web semantics: the first node of a type
 *  is named just `<type>`, then `<type>2`, `<type>3`, …). */
export function uniqueNodeId(doc: WorkflowDoc, type: string): string {
  const ids = Object.keys(doc.nodes ?? {});
  if (!ids.includes(type)) return type;
  let i = 2;
  while (ids.includes(`${type}${i}`)) i++;
  return `${type}${i}`;
}

/** The web editor's per-type defaults (addNode). */
const NODE_DEFAULTS: Record<string, (type: string) => WfNodeDef> = {
  subagent: (type) => ({ type, agent: "", task: "" }),
  code: (type) => ({ type, code: "" }),
  split: (type) => ({
    type,
    input: "",
    delimiter: "-",
    trim: true,
    dropEmpty: true,
  }),
  join: (type) => ({ type, input: "", delimiter: "\n" }),
  gate: (type) => ({ type, prompt: "" }),
  switch: (type) => ({
    type,
    input: "",
    cases: [{ label: "default", default: true }],
  }),
  // `if` is the two-label switch you actually want to write: an optional
  // predicate, and outgoing edges labelled true/false. No cases array — the
  // validator derives it (see desugarIf in _shared/workflow-def).
  if: (type) => ({ type, input: "" }),
  // The graph's side-effect primitive: one node, one effect.
  action: (type) => ({ type, action: "notify", message: "" }),
};

/** Add a node of `type` with a fresh unique id (web addNode defaults). */
export function addNode(doc: WorkflowDoc, type: string): EditResult {
  return edit(doc, (d) => {
    const make = hasOwn(NODE_DEFAULTS, type) ? NODE_DEFAULTS[type] : undefined;
    if (!make) return res(d, false, `unknown node type: ${String(type)}`);
    const id = uniqueNodeId(d, type);
    d.nodes[id] = make(type);
    return res(d, true);
  });
}

/** Delete a node and every edge touching it (web deleteNode). */
export function deleteNode(doc: WorkflowDoc, id: string): EditResult {
  return edit(doc, (d) => {
    if (!hasOwn(d.nodes, id)) return res(d, false, `no such node: ${id}`);
    delete d.nodes[id];
    d.edges = d.edges.filter((e) => e.from !== id && e.to !== id);
    return res(d, true);
  });
}

/** Escape a literal template reference for use in a RegExp. */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Rewrite one complete template reference, retaining the author's whitespace
 * around the reference (`{{ oldId }}` → `{{ newId }}`). The braces and the
 * exact ref make the match word-boundary safe; a callback replacement also
 * keeps `$` sequences in node/arg ids literal.
 */
function rewriteTemplateReference(
  template: string,
  oldRef: string,
  newRef: string,
): string {
  const re = new RegExp(`(\\{\\{\\s*)${escapeRegExp(oldRef)}(\\s*\\}\\})`, "g");
  return template.replace(
    re,
    (_match, prefix: string, suffix: string) => `${prefix}${newRef}${suffix}`,
  );
}

/** Rewrite node/arg references in precisely the fields the runner treats as
 * templates. Code bodies and write_file.path are deliberately excluded. */
function rewriteTemplateFields(
  nodes: Record<string, WfNodeDef>,
  oldRef: string,
  newRef: string,
): void {
  for (const def of Object.values(nodes)) {
    if (!def || typeof def !== "object") continue;
    if (def.type === "subagent" && typeof def.task === "string") {
      def.task = rewriteTemplateReference(def.task, oldRef, newRef);
    }
    if (
      (def.type === "switch" || def.type === "if") &&
      typeof def.input === "string"
    ) {
      def.input = rewriteTemplateReference(def.input, oldRef, newRef);
    }
    if (def.type === "gate" && typeof def.prompt === "string") {
      def.prompt = rewriteTemplateReference(def.prompt, oldRef, newRef);
    }
    if (def.type === "action") {
      if (def.action === "notify" && typeof def.message === "string") {
        def.message = rewriteTemplateReference(def.message, oldRef, newRef);
      } else if (
        def.action === "write_file" &&
        typeof def.content === "string"
      ) {
        def.content = rewriteTemplateReference(def.content, oldRef, newRef);
      }
    }
  }
}

/**
 * Rename a node (web renameNode): node key + every edge endpoint + exact
 * split/join `def.input` + node refs in every template-bearing field.
 * Both `{{oldId}}` and whitespace forms such as `{{ oldId }}` are rewritten.
 * Blank or unchanged → no-op; target id already taken → error (doc unchanged).
 */
export function renameNode(
  doc: WorkflowDoc,
  oldId: string,
  newId: string,
): EditResult {
  return edit(doc, (d) => {
    if (!hasOwn(d.nodes, oldId)) return res(d, false, `no such node: ${oldId}`);
    const next = String(newId ?? "").trim();
    if (!next || next === oldId) return res(d, false);
    if (hasOwn(d.nodes, next)) {
      return res(d, false, `node id already exists: ${next}`);
    }
    d.nodes[next] = d.nodes[oldId];
    delete d.nodes[oldId];
    for (const e of d.edges) {
      if (e.from === oldId) e.from = next;
      if (e.to === oldId) e.to = next;
    }
    for (const def of Object.values(d.nodes)) {
      if (
        def &&
        (def.type === "split" || def.type === "join") &&
        typeof def.input === "string" &&
        def.input === oldId
      ) {
        def.input = next;
      }
    }
    rewriteTemplateFields(d.nodes, oldId, next);
    return res(d, true);
  });
}

/**
 * Add an edge (web addEdge): self/duplicate are rejected. A switch source
 * attaches the next UNWIRED case label (falling back to the first case
 * label, then "default"). A gate source with an outgoing edge is rejected
 * (the gate has exactly one outgoing edge — the validator enforces, the
 * editor enforces early so the user gets the reason).
 */
export function addEdge(
  doc: WorkflowDoc,
  from: string,
  to: string,
): EditResult {
  return edit(doc, (d) => {
    if (!from || !to || from === to) {
      return res(d, false, "cannot wire a node to itself");
    }
    const src = hasOwn(d.nodes, from) ? d.nodes[from] : undefined;
    if (!src) return res(d, false, `no such node: ${from}`);
    if (!hasOwn(d.nodes, to)) return res(d, false, `no such node: ${to}`);
    const isSwitch = src.type === "switch";
    let label: string | undefined;
    if (isSwitch) {
      const branches: string[] = (src.cases ?? [])
        .filter(
          (c): c is WfCase & { label: string } => typeof c.label === "string",
        )
        .map((c) => c.label);
      const used = new Map<string, number>();
      for (const e of d.edges) {
        if (e.from !== from) continue;
        const l = typeof e.label === "string" && e.label ? e.label : "default";
        used.set(l, (used.get(l) ?? 0) + 1);
      }
      label =
        branches.find((b) => !(used.get(b) ?? 0)) ?? branches[0] ?? "default";
    }
    // Wiring out of an `if` attaches the next UNWIRED branch label: first
    // wire "true", second "false" (the only two labels the validator lets an
    // `if` carry) — the switch precedent one level down. Mirrors the web.
    let ifLabel: string | undefined;
    if (src.type === "if") {
      const used = new Set(
        d.edges
          .filter(
            (e) => e.from === from && typeof e.label === "string" && e.label,
          )
          .map((e) => e.label as string),
      );
      ifLabel = ["true", "false"].find((l) => !used.has(l));
    }
    const isBranch = isSwitch || ifLabel !== undefined;
    const edgeLabel = isSwitch ? label : ifLabel;
    const dup = d.edges.some(
      (e) =>
        e.from === from &&
        e.to === to &&
        (!isBranch || (e.label ?? "") === (edgeLabel ?? "")),
    );
    if (dup) return res(d, false, "edge already exists");
    if (src.type === "gate" && d.edges.some((e) => e.from === from)) {
      return res(d, false, "gate nodes have exactly one outgoing edge");
    }
    d.edges.push(isBranch ? { from, to, label: edgeLabel } : { from, to });
    return res(d, true);
  });
}

/** Delete the edge at `idx` (web deleteEdge). */
export function deleteEdge(doc: WorkflowDoc, idx: number): EditResult {
  return edit(doc, (d) => {
    if (!Number.isInteger(idx) || idx < 0 || idx >= d.edges.length) {
      return res(d, false, `no such edge index: ${String(idx)}`);
    }
    d.edges.splice(idx, 1);
    return res(d, true);
  });
}

/** Set an edge's kind (web: normal drops the limit). */
export function setEdgeKind(
  doc: WorkflowDoc,
  idx: number,
  kind: "normal" | "map",
): EditResult {
  return edit(doc, (d) => {
    const e = d.edges[idx];
    if (!e) return res(d, false, `no such edge index: ${String(idx)}`);
    e.kind = kind;
    if (kind !== "map") delete e.limit;
    return res(d, true);
  });
}

/** Set an edge's fan-out limit from raw text (web: int ≥ 1, else clear). */
export function setEdgeLimit(
  doc: WorkflowDoc,
  idx: number,
  raw: string,
): EditResult {
  return edit(doc, (d) => {
    const e = d.edges[idx];
    if (!e) return res(d, false, `no such edge index: ${String(idx)}`);
    const n = parseInt(String(raw ?? ""), 10);
    if (!Number.isNaN(n) && n >= 1) e.limit = n;
    else delete e.limit;
    return res(d, true);
  });
}

/** Set an edge's label from raw text (web: trimmed; blank clears). */
export function setEdgeLabel(
  doc: WorkflowDoc,
  idx: number,
  raw: string,
): EditResult {
  return edit(doc, (d) => {
    const e = d.edges[idx];
    if (!e) return res(d, false, `no such edge index: ${String(idx)}`);
    const v = String(raw ?? "").trim();
    if (v) e.label = v;
    else delete e.label;
    return res(d, true);
  });
}

/** Allowed string/boolean fields of a node def (web onFieldInput). */
const NODE_FIELDS: Record<string, "string" | "boolean"> = {
  agent: "string",
  task: "string",
  model: "string",
  thinking: "string",
  input: "string",
  delimiter: "string",
  code: "string",
  prompt: "string",
  trim: "boolean",
  dropEmpty: "boolean",
  // action node (variant + its per-variant fields; path is a LITERAL, not a
  // template — the runner owns the cwd-boundary check).
  action: "string",
  message: "string",
  path: "string",
  content: "string",
  op: "string",
};

/** Set one field of a node def (web onFieldInput: raw string, or the
 *  checkbox boolean for trim/dropEmpty). */
export function setNodeField(
  doc: WorkflowDoc,
  nodeId: string,
  field: string,
  value: string | boolean,
): EditResult {
  return edit(doc, (d) => {
    const def = hasOwn(d.nodes, nodeId) ? d.nodes[nodeId] : undefined;
    const kind = hasOwn(NODE_FIELDS, field) ? NODE_FIELDS[field] : undefined;
    if (!def || !kind) {
      return res(d, false, `no such node field: ${String(field)}`);
    }
    def[field] = kind === "boolean" ? value === true : String(value ?? "");
    return res(d, true);
  });
}

/** Rename a switch case label (web casekey edit): clash → no change;
 *  otherwise the label moves AND the switch's outgoing edges carrying the
 *  old label are relabeled to keep the graph coherent. */
export function setSwitchCaseLabel(
  doc: WorkflowDoc,
  nodeId: string,
  caseIdx: number,
  raw: string,
): EditResult {
  return edit(doc, (d) => {
    const def = d.nodes[nodeId];
    if (!def || !Array.isArray(def.cases)) {
      return res(d, false, `no such switch node: ${nodeId}`);
    }
    const c = def.cases[caseIdx];
    if (!c) return res(d, false, `no such case: ${String(caseIdx)}`);
    const newKey = String(raw ?? "").trim();
    const oldKey =
      typeof c.label === "string" && c.label ? c.label : `case${caseIdx + 1}`;
    if (!newKey || newKey === oldKey) return res(d, false);
    const clash = def.cases.some(
      (cc, j) => j !== caseIdx && cc.label === newKey,
    );
    if (clash) return res(d, false, `case label already in use: ${newKey}`);
    c.label = newKey;
    for (const e of d.edges) {
      if (e.from === nodeId && e.label === oldKey) e.label = newKey;
    }
    return res(d, true);
  });
}

/** Move a case's value to another operator (web caseop edit): the
 *  previous value survives the op change; choosing `default` drops it. */
export function setSwitchCaseOp(
  doc: WorkflowDoc,
  nodeId: string,
  caseIdx: number,
  op: SwitchOp,
): EditResult {
  return edit(doc, (d) => {
    const def = d.nodes[nodeId];
    if (!def || !Array.isArray(def.cases)) {
      return res(d, false, `no such switch node: ${nodeId}`);
    }
    const c = def.cases[caseIdx];
    if (!c) return res(d, false, `no such case: ${String(caseIdx)}`);
    const prevOp = switchCaseOp(c);
    const prevVal = prevOp === "default" ? "" : String(c[prevOp] ?? "");
    const nc: WfCase = { label: c.label };
    if (op === "default") nc.default = true;
    else nc[op] = prevVal;
    def.cases[caseIdx] = nc;
    return res(d, true);
  });
}

/** Set a case's value (web caseval edit — ignored for `default` cases). */
export function setSwitchCaseValue(
  doc: WorkflowDoc,
  nodeId: string,
  caseIdx: number,
  raw: string,
): EditResult {
  return edit(doc, (d) => {
    const def = d.nodes[nodeId];
    if (!def || !Array.isArray(def.cases)) {
      return res(d, false, `no such switch node: ${nodeId}`);
    }
    const c = def.cases[caseIdx];
    if (!c) return res(d, false, `no such case: ${String(caseIdx)}`);
    const op = switchCaseOp(c);
    if (op !== "default") c[op] = String(raw ?? "");
    return res(d, true);
  });
}

/**
 * Set an `if` node's predicate operator (the TUI/web picker). The current
 * value MOVES to the new operator; `""` (the "(truthiness)" entry) drops the
 * predicate entirely, and switching TO a real operator from truthiness seeds
 * an empty value. Mirrors setSwitchCaseOp's shape.
 */
export function setIfPredicateOp(
  doc: WorkflowDoc,
  nodeId: string,
  op: IfOp,
): EditResult {
  return edit(doc, (d) => {
    const def = d.nodes[nodeId];
    if (!def || def.type !== "if")
      return res(d, false, `no such if node: ${nodeId}`);
    const prevOp = ifPredicateOp(def);
    const prevVal = prevOp === "" ? "" : String(def[prevOp] ?? "");
    for (const o of IF_OPS) delete def[o];
    if (op !== "") def[op] = prevVal;
    return res(d, true);
  });
}

/** Set an `if` node's predicate value. With no operator selected there is
 *  nothing to set — picking an operator is the precondition (the row shows
 *  the current op in its label). */
export function setIfPredicateValue(
  doc: WorkflowDoc,
  nodeId: string,
  raw: string,
): EditResult {
  return edit(doc, (d) => {
    const def = d.nodes[nodeId];
    if (!def || def.type !== "if")
      return res(d, false, `no such if node: ${nodeId}`);
    const op = ifPredicateOp(def);
    if (op === "") return res(d, false, "pick a predicate first");
    def[op] = String(raw ?? "");
    return res(d, true);
  });
}

/** Add a case to the selected switch node (web addCase: first unused
 *  `caseN` label, `equals` operator with an empty value). */
export function addSwitchCase(doc: WorkflowDoc, nodeId: string): EditResult {
  return edit(doc, (d) => {
    const def = d.nodes[nodeId];
    if (!def || def.type !== "switch" || !Array.isArray(def.cases)) {
      return res(d, false, `no such switch node: ${nodeId}`);
    }
    let i = def.cases.length + 1;
    while (def.cases.some((c) => c.label === `case${i}`)) i++;
    def.cases.push({ label: `case${i}`, equals: "" });
    return res(d, true);
  });
}

/** Remove a case (web deleteCase — outgoing edges keeping the removed
 *  label are flagged by the validator; re-point them). */
export function removeSwitchCase(
  doc: WorkflowDoc,
  nodeId: string,
  caseIdx: number,
): EditResult {
  return edit(doc, (d) => {
    const def = d.nodes[nodeId];
    if (!def || def.type !== "switch" || !Array.isArray(def.cases)) {
      return res(d, false, `no such switch node: ${nodeId}`);
    }
    if (caseIdx < 0 || caseIdx >= def.cases.length) {
      return res(d, false, `no such case: ${String(caseIdx)}`);
    }
    const removed = def.cases[caseIdx];
    if (!removed) return res(d, false, `no such case: ${String(caseIdx)}`);
    def.cases = def.cases.filter((c) => c.label !== removed.label);
    return res(d, true);
  });
}

/** Reorder a case (±1, clamped at the ends). */
export function moveSwitchCase(
  doc: WorkflowDoc,
  nodeId: string,
  caseIdx: number,
  dir: -1 | 1,
): EditResult {
  return edit(doc, (d) => {
    const def = d.nodes[nodeId];
    if (!def || def.type !== "switch" || !Array.isArray(def.cases)) {
      return res(d, false, `no such switch node: ${nodeId}`);
    }
    const to = caseIdx + dir;
    if (caseIdx < 0 || to < 0 || to >= def.cases.length) {
      return res(d, false, "case already at the list end");
    }
    const tmp = def.cases[caseIdx];
    def.cases[caseIdx] = def.cases[to];
    def.cases[to] = tmp;
    return res(d, true);
  });
}

/** Add a workflow arg (web addarg: first free `arg`/`arg2`/… key). */
export function addArg(doc: WorkflowDoc): EditResult {
  return edit(doc, (d) => {
    let k = "arg";
    let i = 2;
    while (d.args[k]) k = `arg${i++}`;
    d.args[k] = { type: "string", required: false };
    return res(d, true);
  });
}

/** Remove a workflow arg. */
export function removeArg(doc: WorkflowDoc, key: string): EditResult {
  return edit(doc, (d) => {
    if (!hasOwn(d.args, key)) return res(d, false, `no such arg: ${key}`);
    delete d.args[key];
    return res(d, true);
  });
}

/** Rename a workflow arg key (web argkey commit — the re-key happens once
 *  per commit, not per keystroke; a collision overwrites, and the shared
 *  validator remains the source of truth). */
export function renameArg(
  doc: WorkflowDoc,
  oldKey: string,
  raw: string,
): EditResult {
  return edit(doc, (d) => {
    const newKey = String(raw ?? "").trim();
    if (!newKey || newKey === oldKey) return res(d, false);
    const v = hasOwn(d.args, oldKey) ? d.args[oldKey] : undefined;
    // Deliberate defensive divergence from the web editor's legacy create-on-absent behavior (TUI model is otherwise a 1:1 port; the parity test never drives a missing key).
    if (!v) return res(d, false, `no such arg: ${oldKey}`);
    delete d.args[oldKey];
    d.args[newKey] = v;
    // Arg references use the same template fields as node references, but
    // are namespaced with `args.`. Keep split/join inputs exact node ids.
    rewriteTemplateFields(d.nodes, `args.${oldKey}`, `args.${newKey}`);
    return res(d, true);
  });
}

/** Set one workflow-arg field (web argdefault/argdesc/argreq: blank
 *  default/description CLEARS the field; required is a plain boolean). */
export function setArgField(
  doc: WorkflowDoc,
  key: string,
  field: "default" | "description" | "required",
  value: string | boolean,
): EditResult {
  return edit(doc, (d) => {
    const v = hasOwn(d.args, key) ? d.args[key] : undefined;
    if (!v) return res(d, false, `no such arg: ${key}`);
    if (field === "default") {
      if (value) v.default = String(value);
      else delete v.default;
    } else if (field === "description") {
      const s = String(value ?? "").trim();
      if (s) v.description = s;
      else delete v.description;
    } else {
      v.required = value === true;
    }
    return res(d, true);
  });
}

/** Set the workflow-level description (blank keeps "" — harmless for the
 *  validator, and the field is display-only). */
export function setDescription(doc: WorkflowDoc, value: string): EditResult {
  return edit(doc, (d) => {
    d.description = String(value ?? "");
    return res(d, true);
  });
}

/** Set a persisted binding field (`command` / `tool` /
 *  `toolDescription`): trimmed; blank CLEARS the field (unbinding). */
export function setBindingField(
  doc: WorkflowDoc,
  field: "command" | "tool" | "toolDescription",
  value: string,
): EditResult {
  return edit(doc, (d) => {
    const v = String(value ?? "").trim();
    if (v) d[field] = v;
    else delete d[field];
    return res(d, true);
  });
}

// ---------------------------------------------------------------------------
// History (port of the web editor's WfHistory, www/wf-history.js:42-78)
// ---------------------------------------------------------------------------

/**
 * Snapshot-based undo/redo, capped at `cap` undo snapshots. `commit(doc)`
 * pushes the PREVIOUS state onto the undo stack when the doc differs from
 * the last committed state — so a "change event" (field blur/Enter, or a
 * structural edit) that didn't actually change anything pushes nothing.
 * `undo`/`redo` restore the snapshot and return a fresh clone (the caller
 * owns it); both return null when their stack is empty.
 */
/** Validation result as the editor consumes it (the shared validator's
 *  ok-true branch omits `errors` — normalize it away). */
export interface DocValidation {
  ok: boolean;
  errors: string[];
}

/** Per-snapshot size guard for EditorHistory: the undo stack retains up
 *  to `cap` full doc clones, and a 100-node doc with huge `code` fields
 *  would otherwise be cloned ×100. 256 KiB is far above any realistic
 *  small doc while bounding 100 snapshots at ~25 MiB worst case. An
 *  oversized snapshot is SKIPPED (the doc is still adopted as the live
 *  `current` — only the retained history is capped). */
export const HISTORY_MAX_SNAPSHOT_BYTES = 256 * 1024;

/** Wraps the shared `validateWorkflow` (single source of truth, workflow-def.mjs)
 *  with the editor's limit plumbing — called by the component after every
 *  committed change and again on save. */
export function validateDoc(
  doc: WorkflowDoc,
  maxFanOut: number,
): DocValidation {
  const v = validateWorkflow(doc, { maxFanOut });
  // Narrow via the discriminant (the ok-true branch omits `errors`).
  if (!v.ok) return { ok: false, errors: v.errors };
  return { ok: true, errors: [] };
}

export class EditorHistory {
  private undoStack: WorkflowDoc[] = [];
  private redoStack: WorkflowDoc[] = [];
  private current: WorkflowDoc;
  /** JSON of `current`, maintained on EVERY assignment to `this.current`
   *  (constructor, reset, commit, undo, redo) so commit/undo/redo can
   *  compare and size-check without re-stringifying. Non-null from
   *  construction onward. */
  private currentJson: string | null = null;
  private readonly cap: number;

  constructor(initial?: WorkflowDoc, cap = 100) {
    this.cap = cap;
    this.current = initial ? cloneDoc(initial) : {};
    this.currentJson = JSON.stringify(this.current);
  }

  get canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  get canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  /** Adopt `doc` as the baseline (new file / open / reset). */
  reset(doc: WorkflowDoc): void {
    this.undoStack = [];
    this.redoStack = [];
    this.current = cloneDoc(doc);
    this.currentJson = JSON.stringify(this.current);
  }

  /** Push a snapshot when `doc` differs from the last committed state.
   *  Returns true when a snapshot was pushed (the doc changed).
   *  Oversized snapshots are skipped (HISTORY_MAX_SNAPSHOT_BYTES) — see
   *  the constant's why-comment. */
  commit(doc: WorkflowDoc): boolean {
    const docJson = JSON.stringify(doc);
    if (docJson === this.currentJson) return false;
    if ((this.currentJson?.length ?? 0) <= HISTORY_MAX_SNAPSHOT_BYTES) {
      this.undoStack.push(this.current);
      if (this.undoStack.length > this.cap) this.undoStack.shift();
    }
    this.redoStack = [];
    this.current = cloneDoc(doc);
    this.currentJson = docJson;
    return true;
  }

  /** Restore the previous snapshot (null when there is none). The
   *  displaced `current` is retained for redo only while it fits the
   *  size guard (an oversized live doc is not snapshotted again). */
  undo(): WorkflowDoc | null {
    if (!this.canUndo) return null;
    if ((this.currentJson?.length ?? 0) <= HISTORY_MAX_SNAPSHOT_BYTES) {
      this.redoStack.push(this.current);
    }
    const prev = this.undoStack.pop() as WorkflowDoc;
    this.current = prev;
    this.currentJson = JSON.stringify(prev);
    return cloneDoc(prev);
  }

  /** Restore the next snapshot (null when there is none). */
  redo(): WorkflowDoc | null {
    if (!this.canRedo) return null;
    if ((this.currentJson?.length ?? 0) <= HISTORY_MAX_SNAPSHOT_BYTES) {
      this.undoStack.push(this.current);
    }
    const next = this.redoStack.pop() as WorkflowDoc;
    this.current = next;
    this.currentJson = JSON.stringify(next);
    return cloneDoc(next);
  }
}
