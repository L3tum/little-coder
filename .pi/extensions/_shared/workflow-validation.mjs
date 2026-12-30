/** Pure workflow graph validation and `if` -> `switch` desugaring. */

import {
  ACTION_KINDS,
  DEFAULT_MAX_FAN_OUT,
  IF_LABELS,
  IF_OPS,
  isValidWorkflowName,
  MAP_SOURCE_TYPES,
  MAX_WORKFLOW_NODES,
  NODE_TYPES,
  WORKFLOW_BINDING_NAME_RE,
  WORKFLOW_NAME_RE,
  WORKFLOW_VERSION,
  hasOwn,
  newDictionary,
  readValue,
  safeErrorMessage,
  setDictionaryEntry,
  unknownTemplateRefs,
} from "./workflow-core.mjs";

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

/**
 * Rewrite every `if` node into the two-label `switch` it means.
 *
 * `if` is AUTHORING SUGAR, not a second execution path: the on-disk document
 * and both editors keep `type: "if"` (the word the author wants to write),
 * while `validateWorkflow` returns this desugared copy and the runner
 * executes that copy — so every switch site in the runner (dispatch, prune,
 * seed re-derivation, map suppression, chosen-branch bookkeeping) and the
 * validator's own "only switch outputs may carry a label" rule keep working
 * untouched.
 *
 * Predicate mapping (identical to what `switchEval` already does):
 *   { input, equals: "x" }      → case { label: "true", equals: "x" }
 *   { input }                   → case { label: "true", notEquals: "" }
 * (`notEquals: ""` IS "non-empty", i.e. plain truthiness on a trimmed value.)
 * The false branch is always the switch's `default` case, so it needs no
 * operator of its own.
 *
 * @param {any} doc any workflow document
 * @returns {any} `doc` itself when it holds no `if` node (byte-identical
 *   result on a switch-only doc — this function is idempotent and never
 *   deep-copies unnecessarily), else a shallow copy with `nodes` replaced.
 */
export function desugarIf(doc) {
  try {
    return desugarIfImpl(doc);
  } catch {
    return doc;
  }
}

function desugarIfImpl(doc) {
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return doc;
  const nodes = doc.nodes;
  if (!nodes || typeof nodes !== "object" || Array.isArray(nodes)) return doc;
  let touched = false;
  /** @type {Record<string, any>} */
  const outNodes = newDictionary(
    hasOwn(nodes, "__proto__") ||
      (nodes !== null &&
        typeof nodes === "object" &&
        Object.getPrototypeOf(nodes) === null),
  );
  for (const [id, def] of Object.entries(nodes)) {
    if (
      def &&
      typeof def === "object" &&
      !Array.isArray(def) &&
      def.type === "if"
    ) {
      touched = true;
      setDictionaryEntry(outNodes, id, ifNodeToSwitch(def));
    } else {
      setDictionaryEntry(outNodes, id, def);
    }
  }
  return touched ? { ...doc, nodes: outNodes } : doc;
}

/** One `if` node def → one `switch` node def (see desugarIf). */
function ifNodeToSwitch(def) {
  const trueCase = { label: "true" };
  const op = IF_OPS.find((o) => def[o] !== undefined);
  if (op) trueCase[op] = def[op];
  // No predicate at all: an `if` on its own tests non-empty-ness.
  else trueCase.notEquals = "";
  const sw = {
    type: "switch",
    cases: [trueCase, { label: "false", default: true }],
  };
  if (typeof def.input === "string") sw.input = def.input;
  return sw;
}

/**
 * The `if` node's OWN shape/wiring errors, phrased with the word `if`.
 *
 * Runs on the RAW document (before desugaring), because after the desugar
 * there is no `if` left to name. Everything it does not catch is still
 * caught downstream by the ordinary switch rules, so the two checks are
 * complementary, not redundant.
 */
function ifShapeErrors(doc) {
  const errors = [];
  const nodes = doc.nodes;
  if (!nodes || typeof nodes !== "object" || Array.isArray(nodes))
    return errors;
  const edges = Array.isArray(doc.edges) ? doc.edges : [];
  for (const [id, def] of Object.entries(nodes)) {
    if (!def || typeof def !== "object" || Array.isArray(def)) continue;
    if (def.type !== "if") continue;
    if (typeof def.input !== "string" || def.input.length === 0) {
      errors.push(`if node ${id}: requires a non-empty "input" template`);
    }
    if (def.cases !== undefined) {
      errors.push(
        `if node ${id}: "cases" is implicit — an "if" always has the two labels "true" and "false"`,
      );
    }
    const present = IF_OPS.filter((op) => def[op] !== undefined);
    if (present.length > 1) {
      errors.push(
        `if node ${id}: takes at most one predicate (${IF_OPS.join(" | ")}) — got ${present.join(", ")}`,
      );
    }
    for (const op of present) {
      if (typeof def[op] !== "string") {
        errors.push(`if node ${id}: "${op}" must be a string`);
      } else if (op === "matches") {
        try {
          new RegExp(def[op]);
        } catch {
          errors.push(`if node ${id}: invalid regex "${def[op]}"`);
        }
      }
    }
    const outs = edges.filter(
      (e) => e && typeof e === "object" && !Array.isArray(e) && e.from === id,
    );
    if (outs.length > 2) {
      errors.push(
        `if node ${id}: takes exactly two outgoing edges ("true" and "false" — got ${outs.length})`,
      );
    }
    const labels = new Set();
    for (const e of outs) {
      if (e.kind === "map") {
        errors.push(`if node ${id}: outgoing edges must be "normal" (no map)`);
      }
      if (typeof e.label !== "string" || e.label.length === 0) {
        errors.push(
          `if node ${id}: outgoing edge to ${JSON.stringify(e.to)} must be labeled "true" or "false"`,
        );
      } else if (!IF_LABELS.includes(e.label)) {
        errors.push(
          `if node ${id}: outgoing edge label "${e.label}" must be "true" or "false"`,
        );
      } else if (labels.has(e.label)) {
        errors.push(`if node ${id}: duplicate "${e.label}" outgoing edge`);
      } else {
        labels.add(e.label);
      }
    }
    for (const want of IF_LABELS) {
      if (!labels.has(want)) {
        errors.push(
          `if node ${id}: must have an outgoing edge labeled "${want}"`,
        );
      }
    }
    if (
      edges.some(
        (e) =>
          e &&
          typeof e === "object" &&
          !Array.isArray(e) &&
          e.to === id &&
          e.kind === "map",
      )
    ) {
      errors.push(`if node ${id}: cannot take a "map" input`);
    }
  }
  return errors;
}

/**
 * Validate a workflow definition document against ALL graph rules.
 *
 * Returns `{ ok: true, workflow }` (workflow normalized) or
 * `{ ok: false, errors: string[] }`. Never throws on a malformed document —
 * every failure is a reported error so the editor/server/runner share ONE
 * source of truth.
 *
 * @param {any} doc the parsed JSON workflow document (any JSON value — this
 *   function is the one place it gets exhaustively checked).
 * @param {{maxFanOut?: number}} [limits] optional caps (defaults used when
 *   omitted). `maxFanOut` clamps a map edge's `limit`.
 * @returns {{ok: true, workflow: object} | {ok: false, errors: string[]}}
 */
export function validateWorkflow(doc, limits = {}) {
  try {
    return /** @type {any} */ (validateWorkflowImpl(doc, limits));
  } catch (err) {
    // The runner deliberately uses a throwing document proxy to carry an
    // outer preflight failure through validation. Do not swallow that
    // control-flow error; ordinary malformed values still become errors.
    try {
      Object.keys(doc);
    } catch {
      throw err;
    }
    return {
      ok: false,
      errors: [`invalid workflow: ${safeErrorMessage(err)}`],
    };
  }
}

function validateWorkflowImpl(doc, limits = {}) {
  const requestedMaxFanOut = readValue(limits, "maxFanOut");
  const maxFanOut =
    typeof requestedMaxFanOut === "number" && requestedMaxFanOut > 0
      ? requestedMaxFanOut
      : DEFAULT_MAX_FAN_OUT;

  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    return { ok: false, errors: ["workflow must be a JSON object"] };
  }
  const errors = [];

  // `if` is authoring sugar for a two-label `switch` (see desugarIf): report
  // the `if`-worded errors from the RAW doc first, then validate the
  // desugared copy so every rule below — and the `workflow` this returns,
  // which is what the runner executes — sees an ordinary switch. The caller's
  // document (and therefore the saved file and both editors) keeps `if`.
  errors.push(...ifShapeErrors(doc));
  // The ids that WERE `if` nodes: `ifShapeErrors` above already covers
  // exactly what the shape + switch-graph rules would say about them, in the
  // author's own vocabulary, so those two rules are skipped for them here
  // (one error per mistake, never a confusing `switch` message for an `if`).
  const ifNodeIds = new Set(
    doc.nodes && typeof doc.nodes === "object" && !Array.isArray(doc.nodes)
      ? Object.entries(doc.nodes)
          .filter(([, d]) => d && typeof d === "object" && d.type === "if")
          .map(([id]) => id)
      : [],
  );
  doc = desugarIf(doc);

  // Top-level scalar fields.
  if (typeof doc.name !== "string" || !isValidWorkflowName(doc.name)) {
    errors.push(
      `name must match ${WORKFLOW_NAME_RE.source} (got ${JSON.stringify(doc.name)})`,
    );
  }
  if (doc.version !== undefined && doc.version !== WORKFLOW_VERSION) {
    errors.push(
      `unsupported version ${JSON.stringify(doc.version)} (expected ${WORKFLOW_VERSION})`,
    );
  }
  if (doc.description !== undefined && typeof doc.description !== "string") {
    errors.push("description must be a string when present");
  }

  // Optional registration bindings (workflow-as-command / workflow-as-tool).
  // Both are registered LIVE by the workflow-runner extension (immediately
  // by /register-*, and re-registered at every extension load from these
  // persisted fields), so they are validated here like the rest of the doc.
  if (doc.command !== undefined) {
    if (
      typeof doc.command !== "string" ||
      !WORKFLOW_BINDING_NAME_RE.test(doc.command)
    ) {
      errors.push(
        `command must match ${WORKFLOW_BINDING_NAME_RE.source} (got ${JSON.stringify(doc.command)})`,
      );
    }
  }
  if (doc.tool !== undefined) {
    if (
      typeof doc.tool !== "string" ||
      !WORKFLOW_BINDING_NAME_RE.test(doc.tool)
    ) {
      errors.push(
        `tool must match ${WORKFLOW_BINDING_NAME_RE.source} (got ${JSON.stringify(doc.tool)})`,
      );
    }
  }
  if (
    doc.toolDescription !== undefined &&
    typeof doc.toolDescription !== "string"
  ) {
    errors.push("toolDescription must be a string when present");
  }
  if (
    doc.tool !== undefined &&
    (typeof doc.toolDescription !== "string" ||
      doc.toolDescription.length === 0)
  ) {
    errors.push('toolDescription is required when "tool" is set');
  }

  // args: a map of name → { type: "string", required?, default? }.
  const argNames = new Set();
  if (doc.args !== undefined) {
    if (
      typeof doc.args !== "object" ||
      doc.args === null ||
      Array.isArray(doc.args)
    ) {
      errors.push("args must be an object when present");
    } else {
      for (const [k, v] of Object.entries(doc.args)) {
        if (!argNames.add(k)) errors.push(`duplicate arg: ${k}`);
        if (!v || typeof v !== "object" || Array.isArray(v)) {
          errors.push(`arg ${k} must be an object`);
          continue;
        }
        if (v.type !== undefined && v.type !== "string") {
          errors.push(
            `arg ${k}: type must be "string" (got ${JSON.stringify(v.type)})`,
          );
        }
        if (v.required !== undefined && typeof v.required !== "boolean") {
          errors.push(`arg ${k}: required must be a boolean`);
        }
        if (v.default !== undefined && typeof v.default !== "string") {
          errors.push(`arg ${k}: default must be a string`);
        }
        if (v.description !== undefined && typeof v.description !== "string") {
          errors.push(`arg ${k}: description must be a string`);
        }
      }
    }
  }

  // nodes: a non-empty map of id → node definition.
  const nodes = doc.nodes;
  if (!nodes || typeof nodes !== "object" || Array.isArray(nodes)) {
    return {
      ok: false,
      errors: [...errors, "nodes must be a non-empty object"],
    };
  }
  const nodeIds = Object.keys(nodes);
  if (nodeIds.length === 0) {
    errors.push("nodes must define at least one node");
  }
  if (nodeIds.length > MAX_WORKFLOW_NODES) {
    errors.push(`too many nodes (${nodeIds.length} > ${MAX_WORKFLOW_NODES})`);
  }

  // Validate each node's shape + record its type.
  /** @type {Map<string, string>} node id → type */
  const nodeType = new Map();
  for (const [id, def] of Object.entries(nodes)) {
    if (!/^[A-Za-z0-9._-]+$/.test(id)) {
      errors.push(`invalid node id: ${JSON.stringify(id)}`);
    }
    if (!def || typeof def !== "object" || Array.isArray(def)) {
      errors.push(`node ${id}: definition must be an object`);
      continue;
    }
    if (!def.type || !NODE_TYPES.includes(def.type)) {
      errors.push(`node ${id}: unknown type ${JSON.stringify(def.type)}`);
      continue;
    }
    nodeType.set(id, def.type);
    if (ifNodeIds.has(id)) continue; // checked as an `if` above
    validateNodeShape(id, def, errors);
  }

  // edges: an array of wiring objects.
  const edges = doc.edges;
  const edgeList = Array.isArray(edges) ? edges : [];
  if (edges !== undefined && !Array.isArray(edges)) {
    errors.push("edges must be an array when present");
  }

  // Per-node edge adjacency.
  /** node id → incoming edges */
  const incoming = new Map(nodeIds.map((id) => [id, []]));
  /** node id → outgoing edges */
  const outgoing = new Map(nodeIds.map((id) => [id, []]));
  const validEdgeIdx = new Set();

  edgeList.forEach((e, idx) => {
    if (!e || typeof e !== "object" || Array.isArray(e)) {
      errors.push(`edge ${idx}: must be an object`);
      return;
    }
    if (typeof e.from !== "string" || !nodeType.has(e.from)) {
      errors.push(
        `edge ${idx}: "from" references unknown node ${JSON.stringify(e.from)}`,
      );
      return;
    }
    if (typeof e.to !== "string" || !nodeType.has(e.to)) {
      errors.push(
        `edge ${idx}: "to" references unknown node ${JSON.stringify(e.to)}`,
      );
      return;
    }
    if (e.kind !== undefined && e.kind !== "normal" && e.kind !== "map") {
      errors.push(`edge ${idx}: kind must be "normal" or "map"`);
      return;
    }
    const kind = e.kind ?? "normal";
    // Edge labels: only switch outputs may carry one (checked per-switch
    // below against the case labels); a non-switch labeled edge is always
    // an authoring error.
    if (e.label !== undefined) {
      if (typeof e.label !== "string" || e.label.length === 0) {
        errors.push(`edge ${idx}: label must be a non-empty string`);
      } else if (nodeType.get(e.from) !== "switch") {
        errors.push(
          `edge ${idx}: only "switch" node outputs may have a label (got one on ${e.from})`,
        );
      }
    }
    // A map edge must originate from a string[] producer.
    if (kind === "map") {
      const srcType = nodeType.get(e.from);
      if (!MAP_SOURCE_TYPES.has(srcType)) {
        errors.push(
          `edge ${idx}: a "map" edge must originate from a "split" or "code" node (got ${srcType})`,
        );
      }
      if (e.limit !== undefined) {
        if (
          typeof e.limit !== "number" ||
          !Number.isInteger(e.limit) ||
          e.limit < 1
        ) {
          errors.push(`edge ${idx}: limit must be a positive integer`);
        } else if (e.limit > maxFanOut) {
          errors.push(
            `edge ${idx}: limit ${e.limit} exceeds maxFanOut ${maxFanOut}`,
          );
        }
      }
    } else if (e.limit !== undefined) {
      errors.push(`edge ${idx}: limit is only valid on "map" edges`);
    }
    // At most one map INPUT per node.
    if (kind === "map") {
      const alreadyMap = incoming.get(e.to).some((x) => x.kind === "map");
      if (alreadyMap) {
        errors.push(`node ${e.to}: at most one "map" input allowed`);
      }
    }
    validEdgeIdx.add(idx);
    incoming.get(e.to).push({ ...e, kind, idx });
    outgoing.get(e.from).push({ ...e, kind, idx });
  });

  // Entry node: exactly one node with in-degree 0.
  const entryNodes = nodeIds.filter((id) => incoming.get(id).length === 0);
  if (entryNodes.length === 0) {
    errors.push("no entry node (every node has an incoming edge — cycle?)");
  } else if (entryNodes.length > 1) {
    errors.push(
      `exactly one entry node (in-degree 0) required, found ${entryNodes.length}: ${entryNodes.join(", ")}`,
    );
  }

  // gate: exactly ONE outgoing edge (the approve path).
  for (const [id, def] of Object.entries(nodes)) {
    if (def?.type !== "gate") continue;
    const outCount = outgoing.get(id)?.length ?? 0;
    if (outCount !== 1) {
      errors.push(
        `gate node ${id}: must have exactly one outgoing edge (got ${outCount})`,
      );
    }
    // A gate's value is the source of its single incoming normal edge; a
    // merge into a gate (or a map edge into it) previously validated green
    // but the runner read the first edge from ACTIVE inputs only, silently
    // gating on "".
    const inc = (incoming.get(id) ?? []).filter((e) => e.kind === "normal");
    if (inc.length !== 1) {
      errors.push(
        `gate node ${id}: must have exactly one incoming "normal" edge (got ${inc.length})`,
      );
    } else if ((incoming.get(id) ?? []).some((e) => e.kind === "map")) {
      errors.push(`gate node ${id}: cannot take a "map" input`);
    }
  }

  // switch: ≥2 outgoing edges, each labeled with a UNIQUE case label; every
  // non-default case label must have a matching outgoing edge; outgoing
  // edges are normal only (no map fan-out out of a branch); a switch never
  // takes a map input (per-item routing is not part of the shape).
  for (const [id, def] of Object.entries(nodes)) {
    if (def?.type !== "switch" || ifNodeIds.has(id)) continue;
    const outs = outgoing.get(id) ?? [];
    if (outs.length < 2) {
      errors.push(
        `switch node ${id}: must have at least two outgoing edges (got ${outs.length})`,
      );
    }
    const outLabels = new Set();
    for (const e of outs) {
      if (e.kind === "map") {
        errors.push(
          `edge ${e.idx}: switch node ${id}: outgoing edges must be "normal" (no map)`,
        );
      }
      if (typeof e.label !== "string" || e.label.length === 0) {
        errors.push(
          `edge ${e.idx}: switch node ${id}: outgoing edge to ${e.to} requires a non-empty "label"`,
        );
      } else {
        if (outLabels.has(e.label)) {
          errors.push(
            `edge ${e.idx}: switch node ${id}: duplicate label "${e.label}"`,
          );
        }
        outLabels.add(e.label);
      }
    }
    const caseLabels = new Set();
    if (Array.isArray(def.cases)) {
      for (const c of def.cases) {
        if (!c || typeof c !== "object" || typeof c.label !== "string")
          continue;
        caseLabels.add(c.label);
        if (c.default !== true && !outLabels.has(c.label)) {
          errors.push(
            `switch node ${id}: case "${c.label}" has no outgoing edge with that label`,
          );
        }
      }
    }
    for (const e of outs) {
      if (
        typeof e.label === "string" &&
        e.label.length > 0 &&
        !caseLabels.has(e.label)
      ) {
        errors.push(
          `edge ${e.idx}: label "${e.label}" does not match any case of switch node ${id}`,
        );
      }
    }
    if ((incoming.get(id) ?? []).some((e) => e.kind === "map")) {
      errors.push(`switch node ${id}: cannot take a "map" input`);
    }
  }

  // split/join: the `input` field must name the source of the single
  // incoming normal edge.
  for (const [id, def] of Object.entries(nodes)) {
    if (def?.type !== "split" && def?.type !== "join") continue;
    const inc = (incoming.get(id) ?? []).filter((e) => e.kind === "normal");
    if (inc.length !== 1) {
      errors.push(
        `${def.type} node ${id}: must have exactly one incoming "normal" edge (got ${inc.length})`,
      );
      continue;
    }
    if (def.input !== inc[0].from) {
      errors.push(
        `${def.type} node ${id}: input "${def.input}" must match its incoming edge source "${inc[0].from}"`,
      );
    }
  }

  // Template refs must resolve to wired inputs / args / map refs.
  // (subagent: the task; switch: the input; gate: the prompt — never
  // map-mode; a gate's value is its single incoming normal edge, so that
  // input id is a valid ref in the prompt.)
  for (const [id, def] of Object.entries(nodes)) {
    let template = null;
    if (def?.type === "subagent") {
      template = typeof def.task === "string" ? def.task : null;
    } else if (def?.type === "switch") {
      template = typeof def.input === "string" ? def.input : null;
    } else if (def?.type === "gate") {
      template = typeof def.prompt === "string" ? def.prompt : null;
    }
    if (!template) continue;
    const inc = incoming.get(id) ?? [];
    const inputIds = new Set(inc.map((e) => e.from));
    const mapMode = inc.some((e) => e.kind === "map");
    const unknown = unknownTemplateRefs(
      template,
      argNames,
      inputIds,
      def.type === "subagent" ? mapMode : false,
    );
    if (unknown.length > 0) {
      errors.push(
        `node ${id}: unknown template reference(s): ${unknown.map((r) => `{{${r}}}`).join(", ")}`,
      );
    }
  }

  // action: the two templated variants (`notify.message`,
  // `write_file.content`) go through the SAME unknown-ref check — docs
  // promise an unknown `{{ref}}` is a validation error for every template
  // field. A map-target action node may reference {{item}}/{{index}}/
  // {{count}} (it runs once per item), hence mapMode like a subagent.
  // `plan_phase` carries no template; `write_file.path` is a plain path
  // (runtime-resolved under cwd), deliberately NOT a template field.
  for (const [id, def] of Object.entries(nodes)) {
    if (def?.type !== "action") continue;
    const template =
      def.action === "notify"
        ? typeof def.message === "string"
          ? def.message
          : null
        : def.action === "write_file"
          ? typeof def.content === "string"
            ? def.content
            : null
          : null;
    if (!template) continue;
    const inc = incoming.get(id) ?? [];
    const inputIds = new Set(inc.map((e) => e.from));
    const unknown = unknownTemplateRefs(
      template,
      argNames,
      inputIds,
      inc.some((e) => e.kind === "map"),
    );
    if (unknown.length > 0) {
      errors.push(
        `node ${id}: unknown template reference(s): ${unknown.map((r) => `{{${r}}}`).join(", ")}`,
      );
    }
  }

  // Cycle detection (DFS over all edges). A cycle also means no entry node,
  // but we report it explicitly so the message is actionable.
  const cycle = findCycle(nodeIds, (id) =>
    (outgoing.get(id) ?? []).map((e) => e.to),
  );
  if (cycle) {
    errors.push(`cycle detected: ${cycle.join(" → ")} → ${cycle[0]}`);
  }

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, workflow: { ...doc, version: WORKFLOW_VERSION } };
}

/** Validate one node's required fields by type. Appends to `errors`. */
function validateNodeShape(id, def, errors) {
  switch (def.type) {
    case "subagent":
      if (typeof def.agent !== "string" || def.agent.length === 0) {
        errors.push(`node ${id}: subagent requires a non-empty "agent"`);
      }
      if (typeof def.task !== "string" || def.task.length === 0) {
        errors.push(`node ${id}: subagent requires a non-empty "task"`);
      }
      if (def.model !== undefined && typeof def.model !== "string") {
        errors.push(`node ${id}: model must be a string when present`);
      }
      if (def.thinking !== undefined && typeof def.thinking !== "string") {
        errors.push(`node ${id}: thinking must be a string when present`);
      }
      break;
    case "code":
      if (typeof def.code !== "string" || def.code.length === 0) {
        errors.push(`node ${id}: code requires a non-empty "code"`);
      }
      break;
    case "split":
      if (typeof def.input !== "string" || def.input.length === 0) {
        errors.push(`node ${id}: split requires an "input" node id`);
      }
      if (typeof def.delimiter !== "string" && def.delimiter !== null) {
        errors.push(`node ${id}: split requires a "delimiter"`);
      }
      if (def.trim !== undefined && typeof def.trim !== "boolean") {
        errors.push(`node ${id}: trim must be a boolean`);
      }
      if (def.dropEmpty !== undefined && typeof def.dropEmpty !== "boolean") {
        errors.push(`node ${id}: dropEmpty must be a boolean`);
      }
      break;
    case "join":
      if (typeof def.input !== "string" || def.input.length === 0) {
        errors.push(`node ${id}: join requires an "input" node id`);
      }
      if (typeof def.delimiter !== "string") {
        errors.push(`node ${id}: join requires a string "delimiter"`);
      }
      break;
    case "gate":
      if (typeof def.prompt !== "string" || def.prompt.length === 0) {
        errors.push(`node ${id}: gate requires a non-empty "prompt"`);
      }
      break;
    case "action": {
      // One node type, three variants. NO path rules here: `write_file`'s
      // inside-cwd check is a RUNTIME check (the author is trusted — the same
      // posture as a `code` node's `vm` boundary), so an empty or escaping
      // path is a failed node, not an invalid document.
      if (
        typeof def.action !== "string" ||
        !ACTION_KINDS.includes(def.action)
      ) {
        errors.push(
          `node ${id}: action must be one of ${ACTION_KINDS.join(" | ")} (got ${JSON.stringify(def.action)})`,
        );
        break;
      }
      if (def.action === "notify") {
        if (typeof def.message !== "string" || def.message.length === 0) {
          errors.push(
            `node ${id}: action "notify" requires a non-empty "message"`,
          );
        }
      } else if (def.action === "write_file") {
        if (def.path !== undefined && typeof def.path !== "string") {
          errors.push(
            `node ${id}: action "write_file" requires a string "path"`,
          );
        }
        if (typeof def.content !== "string") {
          errors.push(
            `node ${id}: action "write_file" requires a string "content"`,
          );
        }
      } else if (def.op !== "enter" && def.op !== "exit") {
        errors.push(
          `node ${id}: action "plan_phase" requires "op" to be "enter" or "exit" (got ${JSON.stringify(def.op)})`,
        );
      }
      break;
    }
    case "switch":
      if (typeof def.input !== "string" || def.input.length === 0) {
        errors.push(`node ${id}: switch requires a non-empty "input" template`);
      }
      if (!Array.isArray(def.cases) || def.cases.length === 0) {
        errors.push(`node ${id}: switch requires a non-empty "cases" array`);
      } else {
        const seenCaseLabels = new Set();
        let defaultCount = 0;
        const OPS = ["equals", "notEquals", "contains", "matches"];
        def.cases.forEach((c, i) => {
          if (!c || typeof c !== "object" || Array.isArray(c)) {
            errors.push(`node ${id}: case ${i} must be an object`);
            return;
          }
          if (typeof c.label !== "string" || c.label.length === 0) {
            errors.push(`node ${id}: case ${i} requires a non-empty "label"`);
          } else if (seenCaseLabels.has(c.label)) {
            errors.push(`node ${id}: duplicate case label "${c.label}"`);
          } else {
            seenCaseLabels.add(c.label);
          }
          const present = OPS.filter((op) => c[op] !== undefined);
          if (c.default !== undefined && c.default !== true) {
            errors.push(
              `node ${id}: case ${i}: "default" must be true when present`,
            );
          }
          if (c.default === true) {
            defaultCount += 1;
            if (present.length > 0) {
              errors.push(
                `node ${id}: case ${i}: a default case takes no operator`,
              );
            }
          } else if (present.length !== 1) {
            errors.push(
              `node ${id}: case ${i} needs exactly one operator (${OPS.join(" | ")})`,
            );
          }
          for (const op of present) {
            if (typeof c[op] !== "string") {
              errors.push(`node ${id}: case ${i}: "${op}" must be a string`);
            } else if (op === "matches") {
              try {
                new RegExp(c[op]);
              } catch {
                errors.push(`node ${id}: case ${i}: invalid regex "${c[op]}"`);
              }
            }
          }
        });
        if (defaultCount > 1) {
          errors.push(`node ${id}: at most one default case`);
        }
      }
      break;
  }
}

/**
 * Find a directed cycle among `ids` using `successors(id)`. Returns the cycle
 * as a list of node ids (the repeated start node is NOT appended a second
 * time) or null when the graph is acyclic.
 */
function findCycle(ids, successors) {
  const WHITE = 0,
    GRAY = 1,
    BLACK = 2;
  const color = new Map(ids.map((id) => [id, WHITE]));
  // `stack` is the current DFS path; `frames` holds each node's iterator so
  // traversal can resume without using the JavaScript call stack.
  const stack = [];
  const frames = [];

  /** @param {string} id */
  function enter(id) {
    color.set(id, GRAY);
    stack.push(id);
    const nextNodes = successors(id) ?? [];
    frames.push({ id, iterator: nextNodes[Symbol.iterator]() });
  }

  for (const id of ids) {
    if (color.get(id) !== WHITE) continue;
    enter(id);
    while (frames.length > 0) {
      const frame = frames[frames.length - 1];
      const next = frame.iterator.next();
      if (next.done) {
        frames.pop();
        stack.pop();
        color.set(frame.id, BLACK);
        continue;
      }
      const nextId = next.value;
      const c = color.get(nextId);
      if (c === undefined) continue; // unknown node (already reported)
      if (c === GRAY) {
        const start = stack.indexOf(nextId);
        return stack.slice(start);
      }
      if (c === WHITE) enter(nextId);
    }
  }
  return null;
}
