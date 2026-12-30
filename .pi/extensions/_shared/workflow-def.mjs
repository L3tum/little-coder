/**
 * Workflow definition core (MVP) — the single source of truth for the
 * user-defined agent-pipeline format shared by the editor, the web-UI server,
 * and the workflow runner.
 *
 * A workflow is ONE JSON document:
 *   { name, description, version, args, nodes, edges }
 * stored at `<project>/.little-coder/workflows/<name>.json` (global scope:
 * `~/.little-coder/workflows/`, bundled scope: the package's `.pi/workflows/`;
 * first-hit-wins project→global→bundled). `LITTLE_CODER_WORKFLOWS_DIR`
 * overrides the whole tree for tests; `LITTLE_CODER_BUNDLED_WORKFLOWS_DIR`
 * selects the bundled tree.
 *
 * Node types (MVP set: 6):
 *   - subagent  { agent, task, model?, thinking? }
 *   - code      { code }
 *   - split     { input, delimiter, trim?, dropEmpty? }
 *   - join      { input, delimiter }
 *   - gate      { prompt }
 *   - switch    { input, cases: [{ label, equals|notEquals|contains|matches } | { label, default: true }] }
 *
 * Edges are wiring objects { from, to, kind?: "normal"|"map", limit? }.
 * A `map` edge fans the source's string[] out to the target once per item
 * (the target sees {{item}}/{{index}}/{{count}}); `limit` clamps the fan-out
 * to workflows.maxFanOut (default 64).
 *
 * Edges OUT of a `switch` node carry a `label` matching one of its case
 * labels (every non-default case label needs one; labels are unique per
 * switch). The runner renders the switch's `input` template, takes the
 * first matching case (in order; `default` matches anything), and follows
 * the outgoing edge with that label — unchosen branches are pruned
 * (their nodes never run). Only switch outputs may be labeled; switch
 * outputs are always `normal` edges, and a switch never takes a `map`
 * input.
 *
 * `validateWorkflow` is the shared validator (all graph rules); `renderTemplate`
 * is the pure template renderer (string substitution, no eval). Storage
 * helpers are first-hit-wins project→global→bundled with atomic saves. No function
 * here may throw for caller-controlled input (malformed files are skipped,
 * not fatal) — the format is user-authored data.
 *
 * This module is plain dependency-light ESM (node:fs/os/path + atomic-write
 * transitively via settings-write.mjs) so the plain-.mjs web-UI server can
 * import it natively and the jiti-loaded TS extensions can import it with the
 * sibling `workflow-def.d.mts` declarations.
 */

import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import {
  atomicWriteJson,
  canonicalizePath,
  isPathWithin,
  withDirectoryAnchor,
} from "./atomic-write.mjs";
import { getAgentDir, pkgSettingsRoot } from "./little-coder-settings.mjs";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** The only supported top-level `version`. */
export const WORKFLOW_VERSION = 1;

/** Hard cap on node count per workflow (the validator rejects beyond this). */
export const MAX_WORKFLOW_NODES = 100;

/** Default cap on a map edge's fan-out (the `workflows.maxFanOut` setting). */
export const DEFAULT_MAX_FAN_OUT = 64;

/** Default cap on subagent EXECUTIONS per run (the `workflows.maxSubagentsPerRun` setting). */
export const DEFAULT_MAX_SUBAGENTS_PER_RUN = 100;

/** Default wall-clock budget for one code-node body (the `workflows.codeNodeTimeoutMs` setting). */
export const DEFAULT_CODE_NODE_TIMEOUT_MS = 5000;

/**
 * A workflow name is a filename-safe identifier: starts with [a-z0-9], then
 * up to 63 more of [a-z0-9-_]. The same charset the storage layer writes as
 * `<name>.json`, so a valid name can never be a path traversal or clobber a
 * sibling file.
 */
export const WORKFLOW_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/**
 * Command/tool binding names (the optional `command` / `tool` fields):
 * filename-safe lowercase identifiers with no length cap (a binding name
 * may be longer than a workflow name; pi registers it verbatim).
 */
export const WORKFLOW_BINDING_NAME_RE = /^[a-z0-9][a-z0-9_-]*$/;

/** The set of node types the format understands. */
export const NODE_TYPES = [
  "subagent",
  "code",
  "split",
  "join",
  "gate",
  "switch",
  "if",
  "action",
];

/** The node types that can PRODUCE a string[] (the only legal map sources). */
const MAP_SOURCE_TYPES = new Set(["split", "code"]);

/** The comparison operators an `if` node may carry (same four a switch case
 *  takes; an `if` with none tests non-empty-ness). */
const IF_OPS = ["equals", "notEquals", "contains", "matches"];

/** The ONLY two labels an `if` node's outgoing edges may carry. */
const IF_LABELS = ["true", "false"];

/** The `action` node's variants. */
export const ACTION_KINDS = ["notify", "write_file", "plan_phase"];

/** Create a dictionary, using a null prototype for __proto__-safe lookups. */
function newDictionary(hasProto = false) {
  return hasProto ? Object.create(null) : {};
}

/**
 * Define a dictionary entry as data, rather than invoking Object.prototype's
 * legacy __proto__ setter. JSON object keys are arbitrary strings, so __proto__
 * is a valid arg/node name and must survive normalization.
 */
function setDictionaryEntry(dict, key, value) {
  Object.defineProperty(dict, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

/** Own-property-safe dictionary access, including null-prototype objects. */
function hasOwn(obj, key) {
  if (obj === null || obj === undefined) return false;
  try {
    return Object.prototype.hasOwnProperty.call(obj, key);
  } catch {
    return false;
  }
}

/** Read an own value without allowing a hostile getter to escape. */
function ownValue(obj, key) {
  if (!hasOwn(obj, key)) return undefined;
  try {
    return obj[key];
  } catch {
    return undefined;
  }
}

/** Read a possibly inherited property without allowing getter failures to escape. */
function readValue(obj, key) {
  if (obj === null || obj === undefined) return undefined;
  try {
    return obj[key];
  } catch {
    return undefined;
  }
}

/** String conversion for caller-controlled values; malformed objects become fallback. */
function safeString(value, fallback = "") {
  if (typeof value === "string") return value;
  if (value === null || value === undefined) return fallback;
  try {
    return String(value);
  } catch {
    return fallback;
  }
}

/** Human-readable error text even when the thrown value is null-prototype. */
function safeErrorMessage(err) {
  try {
    if (err instanceof Error) return err.message;
  } catch {
    // Fall through to guarded property/string conversion.
  }
  const message = readValue(err, "message");
  if (typeof message === "string") return message;
  return safeString(err, "unknown error");
}

/** Array#includes without relying on an array's (possibly null) prototype. */
function arrayIncludes(array, value) {
  try {
    return Array.prototype.includes.call(array, value);
  } catch {
    return false;
  }
}

/** Set#has without relying on a Set's (possibly null) prototype. */
function setHas(set, key) {
  try {
    return Set.prototype.has.call(set, key);
  } catch {
    try {
      return typeof set.has === "function" && set.has(key);
    } catch {
      return false;
    }
  }
}

/** Membership in either supported pruned-node collection. */
function prunedHas(pruned, ref) {
  if (Array.isArray(pruned)) return arrayIncludes(pruned, ref);
  return setHas(pruned, ref);
}

// ---------------------------------------------------------------------------
// Name sanitization
// ---------------------------------------------------------------------------

/** True when `name` is a valid workflow name (see WORKFLOW_NAME_RE). */
export function isValidWorkflowName(name) {
  return typeof name === "string" && WORKFLOW_NAME_RE.test(name);
}

/**
 * Best-effort sanitize of an arbitrary string into a valid workflow name
 * (lowercase; each RUN of characters outside [a-z0-9_-] collapses to a
 * single `-`; leading `-`/`_` stripped; capped at 64). Returns an EMPTY
 * string when nothing usable remains — callers must treat that as "no valid
 * name", not a real one.
 */
export function sanitizeWorkflowName(raw) {
  if (typeof raw !== "string") return "";
  const collapsed = raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/-+$/, "");
  return collapsed.slice(0, 64);
}

// ---------------------------------------------------------------------------
// Template rendering (pure string substitution — NO eval)
// ---------------------------------------------------------------------------

/**
 * The template reference grammar: `{{args.<name>}}`, `{{<nodeId>}}`, and —
 * in map mode — `{{item}}`, `{{index}}`, `{{count}}`. Anything else inside
 * the braces is an unknown ref.
 *
 * @param {string} template
 * @param {object} ctx
 * @param {Record<string, string>} [ctx.args] resolved arg values (name→value).
 * @param {Record<string, string | string[]>} [ctx.inputs] upstream outputs
 *   keyed by SOURCE node id (a wired input may be a string or string[]).
 * @param {string[] | Set<string>} [ctx.pruned] node ids PRUNED this run
 *   (unchosen switch branches — they never ran, so they have no entry in
 *   `inputs`). A ref naming a pruned node renders as an EMPTY string
 *   (renders as nothing) instead of an unknown-ref error; a ref naming
 *   nothing in the doc is still an error.
 * @param {boolean} [ctx.mapMode] when the node is the target of a map edge.
 * @param {string} [ctx.item] the current map item (map mode only).
 * @param {number} [ctx.index] the current map index (map mode only).
 * @param {number} [ctx.count] the total map item count (map mode only).
 * @returns {{ok: true, text: string} | {ok: false, error: string}}
 */
export function renderTemplate(template, ctx = {}) {
  try {
    if (typeof template !== "string") {
      return { ok: false, error: "template must be a string" };
    }
    const resolved = resolveTemplateCtx(ctx);

    let out = "";
    let i = 0;
    while (i < template.length) {
      const open = template.indexOf("{{", i);
      if (open === -1) {
        out += template.slice(i);
        break;
      }
      out += template.slice(i, open);
      const close = template.indexOf("}}", open + 2);
      if (close === -1) {
        // Unterminated `{{` — keep it literally (no surprise eval, no throw).
        out += template.slice(open);
        break;
      }
      const ref = template.slice(open + 2, close).trim();
      const value = resolveRef(ref, resolved);
      if (value === REF_UNKNOWN) {
        return { ok: false, error: `unknown template reference: {{${ref}}}` };
      }
      out += value;
      i = close + 2;
    }
    return { ok: true, text: out };
  } catch (err) {
    return {
      ok: false,
      error: `template rendering failed: ${safeErrorMessage(err)}`,
    };
  }
}

// Sentinel (never a real value) for "unknown ref".
const REF_UNKNOWN = Symbol("ref-unknown");

/** Normalize a raw template ctx into the shape the resolver expects. */
function resolveTemplateCtx(ctx) {
  const source =
    ctx !== null && (typeof ctx === "object" || typeof ctx === "function")
      ? ctx
      : {};
  const rawArgs = readValue(source, "args");
  const rawInputs = readValue(source, "inputs");
  const args = rawArgs !== null && typeof rawArgs === "object" ? rawArgs : {};
  const inputs =
    rawInputs !== null && typeof rawInputs === "object" ? rawInputs : {};
  const mapMode = readValue(source, "mapMode") === true;
  const rawItem = readValue(source, "item");
  const rawIndex = readValue(source, "index");
  const rawCount = readValue(source, "count");
  const item = typeof rawItem === "string" ? rawItem : mapMode ? "" : undefined;
  const index = typeof rawIndex === "number" ? rawIndex : 0;
  const count = typeof rawCount === "number" ? rawCount : 0;
  // Keep the original collection: intrinsic Array/Set operations below also
  // work when an array or Set has had its prototype set to null.
  const pruned = readValue(source, "pruned") ?? [];
  return { args, inputs, mapMode, item, index, count, pruned };
}

/**
 * Resolve a single template ref to its value, or REF_UNKNOWN. A ref whose
 * value is a string[] renders newline-joined (use a `join` node for explicit
 * delimiters). Returns a plain string; the sentinel signals a validation
 * error to the caller.
 */
function resolveRef(
  ref,
  { args, inputs, mapMode, item, index, count, pruned },
) {
  if (ref.length === 0) return REF_UNKNOWN;
  // Map-mode refs (item/index/count). Only available in map mode.
  if (ref === "item") {
    return mapMode ? (item ?? "") : REF_UNKNOWN;
  }
  if (ref === "index") return mapMode ? safeString(index) : REF_UNKNOWN;
  if (ref === "count") return mapMode ? safeString(count) : REF_UNKNOWN;
  if (ref.startsWith("args.")) {
    const name = ref.slice("args.".length);
    if (name.length === 0 || !hasOwn(args, name)) return REF_UNKNOWN;
    return coerceValue(ownValue(args, name));
  }
  // A bare node id → that node's output (must be a wired input, checked by
  // the validator; the renderer is permissive and the validator is strict).
  if (hasOwn(inputs, ref)) return coerceValue(ownValue(inputs, ref));
  // A ref naming a node PRUNED this run (an unchosen switch branch) renders
  // as an empty string — the node is real, it just has no output this run.
  // A ref naming nothing in the doc (a typo) still falls through to the
  // unknown-ref error below.
  if (prunedHas(pruned, ref)) return "";
  return REF_UNKNOWN;
}

/** Coerce a stored value (string | string[]) to its rendered string form. */
function coerceValue(v) {
  if (typeof v === "string") return v;
  if (Array.isArray(v)) {
    try {
      const mapped = Array.prototype.map.call(v, (x) =>
        x === null || x === undefined ? String(x) : safeString(x),
      );
      return Array.prototype.join.call(mapped, "\n");
    } catch {
      return "";
    }
  }
  return safeString(v);
}

/**
 * Validate the template refs of `template` against the same grammar the
 * renderer uses — the static "no runtime surprises" check. Returns the list
 * of unknown refs (empty when every ref resolves). `args` is the set of
 * defined arg names; `inputs` the set of wired-input node ids; `mapMode`
 * enables item/index/count.
 *
 * @param {string} template
 * @param {Set<string>} args
 * @param {Set<string>} inputs
 * @param {boolean} mapMode
 * @returns {string[]} the unknown refs (each as written, without braces)
 */
export function unknownTemplateRefs(template, args, inputs, mapMode) {
  try {
    if (typeof template !== "string") return [];
    const unknown = [];
    // Per-call local: the /g flag makes a regex stateful (lastIndex), so it
    // is rebuilt on each call rather than shared with a lastIndex reset.
    const re = /\{\{\s*([^{}]+?)\s*\}\}/g;
    let m;
    while ((m = re.exec(template)) !== null) {
      const ref = m[1];
      let known;
      if (ref === "item" || ref === "index" || ref === "count") {
        known = mapMode;
      } else if (ref.startsWith("args.")) {
        known = setHas(args, ref.slice("args.".length));
      } else {
        known = setHas(inputs, ref);
      }
      if (!known) unknown.push(ref);
    }
    return unknown;
  } catch {
    return [];
  }
}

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

// ---------------------------------------------------------------------------
// Split / join pure semantics (shared by the runner and the unit tests)
// ---------------------------------------------------------------------------

/**
 * Split a string on a delimiter (a plain string, or a REGEX SOURCE string).
 * A delimiter of "" or whitespace-only means "split on whitespace runs".
 * Returns a string[] (never throws).
 *
 * @param {string} text
 * @param {string} delimiter
 * @param {boolean} [trim] trim each part
 * @param {boolean} [dropEmpty] drop empty parts
 * @returns {string[]}
 */
export function splitValue(text, delimiter, trim = false, dropEmpty = false) {
  try {
    const s = typeof text === "string" ? text : "";
    const d =
      delimiter === null || delimiter === undefined
        ? ""
        : safeString(delimiter);
    let parts;
    if (/^[ \t\r\n]*$/.test(d)) {
      parts = s.split(/\s+/);
    } else {
      // Try a regex source first (e.g. "-|,"); fall back to a literal split
      // when it is not a valid pattern.
      let re = null;
      try {
        re = new RegExp(d);
      } catch {
        re = null;
      }
      parts = re ? s.split(re) : s.split(d);
    }
    if (trim) parts = parts.map((p) => p.trim());
    if (dropEmpty) parts = parts.filter((p) => p.length > 0);
    return parts;
  } catch {
    return [];
  }
}

/**
 * Join an array (or a single string) into one string with a delimiter.
 * Non-array input is passed through (stringified). Never throws.
 *
 * @param {string | string[] | unknown} value
 * @param {string} delimiter
 * @returns {string}
 */
export function joinValue(value, delimiter) {
  try {
    const d = typeof delimiter === "string" ? delimiter : "";
    if (Array.isArray(value)) {
      const mapped = Array.prototype.map.call(value, (x) =>
        x === null || x === undefined ? String(x) : safeString(x),
      );
      return Array.prototype.join.call(mapped, d);
    }
    return safeString(value);
  } catch {
    return "";
  }
}

// ---------------------------------------------------------------------------
// Storage (project→global→bundled first-hit-wins, atomic save, env override)
// ---------------------------------------------------------------------------

/**
 * Expand the `~` prefix used by workflow directory environment variables.
 * Relative paths are deliberately left relative, matching the existing
 * LITTLE_CODER_WORKFLOWS_DIR override behavior.
 */
function expandWorkflowsDir(value) {
  const v = value.trim();
  return v === "~"
    ? homedir()
    : v.startsWith("~/") || v.startsWith("~\\")
      ? join(homedir(), v.slice(2))
      : v;
}

/**
 * The package-shipped workflows directory, when this module is installed in
 * a package layout (<pkgRoot>/.pi/extensions/_shared/workflow-def.mjs).
 * Never infer a bundled directory from the caller's cwd: the fallback is
 * anchored to this module so an arbitrary project cannot become a package
 * workflow provider accidentally.
 *
 * @returns {string | null}
 */
function packageBundledWorkflowsDir() {
  try {
    const fallback = join(pkgSettingsRoot(), ".pi", "workflows");
    return statSync(fallback).isDirectory() ? fallback : null;
  } catch {
    return null;
  }
}

/** Resolve the configured bundled dir even when a single-dir override is active. */
function configuredBundledWorkflowsDir() {
  const env = process.env.LITTLE_CODER_BUNDLED_WORKFLOWS_DIR;
  return env && env.trim()
    ? expandWorkflowsDir(env)
    : packageBundledWorkflowsDir();
}

/**
 * The workflows tree. `LITTLE_CODER_WORKFLOWS_DIR` (test override) wins
 * outright; otherwise the per-scope dirs are:
 *   project: `<cwd>/.little-coder/workflows`
 *   global : `~/.little-coder/workflows`
 *   bundled: `$LITTLE_CODER_BUNDLED_WORKFLOWS_DIR`, or the package's
 *            `.pi/workflows` directory when that directory is available.
 * A `~` prefix on either environment override is expanded to the home dir.
 * The single-dir override disables bundled (`bundled: null`), so every
 * resolution/listing API ignores bundled while `override` is set.
 *
 * @param {string} [cwd]
 * @returns {{project: string, global: string, bundled: string | null, override: string | null}}
 */
export function workflowsDirs(cwd) {
  const effCwd = cwd ?? process.cwd();
  const overrideEnv = process.env.LITTLE_CODER_WORKFLOWS_DIR;
  if (overrideEnv && overrideEnv.trim()) {
    const expanded = expandWorkflowsDir(overrideEnv);
    return {
      project: expanded,
      global: expanded,
      bundled: null,
      override: expanded,
    };
  }
  const bundled = configuredBundledWorkflowsDir();
  return {
    project: join(effCwd, ".little-coder", "workflows"),
    global: join(homedir(), ".little-coder", "workflows"),
    bundled,
    override: null,
  };
}

/**
 * List the `.json` file names in ONE dir by PRESENCE: valid name + regular
 * file. Does NOT parse — a malformed file still counts as present (its name
 * owns the listing slot and shadows lower-precedence entries); the loadability check
 * is the caller's concern. Never throws.
 *
 * @param {string} dir
 * @returns {string[]}
 */
function listDirFileNames(dir) {
  const names = [];
  try {
    const st = statSync(dir);
    if (!st.isDirectory()) return [];
    for (const entry of readdirSync(dir)) {
      if (!entry.endsWith(".json")) continue;
      const name = entry.slice(0, -5);
      if (!isValidWorkflowName(name)) continue;
      try {
        if (!statSync(join(dir, entry)).isFile()) continue;
      } catch {
        continue;
      }
      names.push(name);
    }
  } catch {
    return [];
  }
  return names.sort();
}

/**
 * Read + parse ONE workflow file (`<dir>/<name>.json`) and return its
 * document, or null when the file is absent, unparseable, or parses to a
 * non-object (bare scalar / array) — the exact loadability predicate the
 * storage walk uses. Each call touches at most one file. Never throws.
 *
 * @param {string} dir
 * @param {string} name
 * @returns {object | null}
 */
function readWorkflowDoc(dir, name) {
  try {
    const p = join(dir, `${name}.json`);
    if (!existsSync(p)) return null;
    const parsed = JSON.parse(readFileSync(p, "utf-8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Parse the raw trailing arguments of `/workflow <name> <rest>` (or a
 * workflow's registered command binding). Pure, never throws.
 *
 * Rules:
 * - empty / whitespace-only `rawArgs` → `{ args: {} }`
 * - `rawArgs` starting with `{` → JSON-parsed as an OBJECT (the current
 *   behavior; malformed JSON or a non-object is a clear error)
 * - otherwise, when the workflow declares EXACTLY ONE arg → the raw string
 *   (NOT JSON-parsed) is hoisted into that arg: with a single declared arg
 *   "msg", `/workflow wf hello - world` sets `msg` to `hello - world`
 * - otherwise → an error listing the declared arg names and the expected
 *   JSON form
 *
 * @param {string | undefined} rawArgs
 * @param {string[]} [argNames] declared arg names of the workflow
 * @returns {{args: Record<string, string>, error?: string}}
 */
export function parseWorkflowArgs(rawArgs, argNames = []) {
  try {
    return parseWorkflowArgsImpl(rawArgs, argNames);
  } catch (err) {
    return {
      args: newDictionary(false),
      error: `invalid arguments: ${safeErrorMessage(err)}`,
    };
  }
}

function parseWorkflowArgsImpl(rawArgs, argNames = []) {
  // Do not rely on Array.prototype methods being present on the input array:
  // callers can supply an array whose prototype is null.
  const source = Array.isArray(argNames) ? argNames : [];
  const names = [];
  for (let i = 0; i < source.length; i += 1) {
    const name = source[i];
    if (typeof name === "string") names.push(name);
  }
  const raw = typeof rawArgs === "string" ? rawArgs.trim() : "";
  if (raw === "") {
    return { args: newDictionary(names.includes("__proto__")) };
  }
  if (raw.startsWith("{")) {
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      return {
        args: newDictionary(names.includes("__proto__")),
        error: `invalid JSON: ${safeErrorMessage(err)}`,
      };
    }
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      return {
        args: newDictionary(names.includes("__proto__")),
        error: 'arguments must be a JSON object, e.g. {"q":"..."}',
      };
    }
    /** @type {Record<string, string>} */
    const args = newDictionary(
      names.includes("__proto__") || hasOwn(parsed, "__proto__"),
    );
    for (const [k, v] of Object.entries(parsed)) {
      const value =
        typeof v === "string"
          ? v
          : v === null
            ? "null"
            : v === undefined
              ? "undefined"
              : safeString(v);
      setDictionaryEntry(args, k, value);
    }
    return { args };
  }
  if (names.length === 1) {
    /** @type {Record<string, string>} */
    const args = newDictionary(names[0] === "__proto__");
    setDictionaryEntry(args, names[0], raw);
    return { args };
  }
  if (names.length > 1) {
    const skeleton = `{${names.map((n) => `"${n}":"..."`).join(",")}}`;
    return {
      args: newDictionary(names.includes("__proto__")),
      error: `this workflow declares ${names.length} arguments (${names.join(
        ", ",
      )}) — pass a JSON object, e.g. ${skeleton}`,
    };
  }
  return {
    args: newDictionary(names.includes("__proto__")),
    error:
      "this workflow declares no arguments — drop the extra text " +
      "(or pass an explicit JSON object if you only meant to document it)",
  };
}

/**
 * The ONE listing pass behind listWorkflows and listWorkflowsWithDocs —
 * the two must never drift, so both project this single source. Walks
 * project → global → bundled and yields, in listing order (project files by
 * file PRESENCE first, then global files not owned by a project file, then
 * bundled-only files), one entry per visible name:
 *  - `scope`: the EFFECTIVE resolution loadWorkflow performs — "project"
 *    when the project file loads, "global" when a malformed project copy
 *    falls through to a loadable same-named global or bundled file; "bundled"
 *    when only the bundled copy loads; and "project" (degenerate — loading
 *    it fails with a clear error) when no copy loads; under the
 *    LITTLE_CODER_WORKFLOWS_DIR override the tree is a single dir and every
 *    entry is "project"
 *  - `doc`: the parsed document of the name's GOVERNING file (the one
 *    loadWorkflow would return), or null when that governing file is not
 *    loadable (a malformed project entry with no loadable same-named
 *    global or bundled file).
 * Every workflow file is read+parsed AT MOST ONCE. Never throws.
 *
 * @param {string} [cwd]
 * @returns {{name: string, scope: "project"|"global"|"bundled", doc: object | null}[]}
 */
function listWorkflowEntries(cwd) {
  const dirs = workflowsDirs(cwd);
  /** @type {{name: string, scope: "project"|"global"|"bundled", doc: object | null}[]} */
  const out = [];
  // Override: project===global — the loadable names of that single dir
  // are the whole answer and every entry is "project". In particular, do
  // not fall through to bundled while the override is active.
  if (dirs.override) {
    for (const name of listDirFileNames(dirs.project)) {
      const doc = readWorkflowDoc(dirs.project, name);
      if (doc === null) continue;
      out.push({ name, scope: "project", doc });
    }
    return out;
  }

  const projectFiles = listDirFileNames(dirs.project);
  const globalFiles = listDirFileNames(dirs.global);
  const bundledFiles = dirs.bundled ? listDirFileNames(dirs.bundled) : [];
  const projectNames = new Set(projectFiles);
  const globalNames = new Set(globalFiles);
  // Cache by directory + name so the listing pass reads each file at most
  // once even when two configured scopes happen to alias the same path.
  const docCache = new Map();
  const readDoc = (dir, name) => {
    const key = `${dir}\0${name}`;
    if (!docCache.has(key)) docCache.set(key, readWorkflowDoc(dir, name));
    return docCache.get(key);
  };
  const readBundled = (name) =>
    dirs.bundled ? readDoc(dirs.bundled, name) : null;

  // Project names are by file PRESENCE, so a malformed project file still
  // owns its name in the listing. Resolution falls through malformed files
  // to global and then bundled, exactly like resolveWorkflow.
  for (const name of projectFiles) {
    const doc = readDoc(dirs.project, name);
    if (doc !== null) {
      out.push({ name, scope: "project", doc });
      continue;
    }
    const globalDoc = readDoc(dirs.global, name);
    if (globalDoc !== null) {
      out.push({ name, scope: "global", doc: globalDoc });
      continue;
    }
    const bundledDoc = readBundled(name);
    out.push(
      bundledDoc === null
        ? { name, scope: "project", doc: null }
        : { name, scope: "bundled", doc: bundledDoc },
    );
  }

  // A global-only malformed file retains the historical behavior of not
  // being listed when it has no loadable bundled fallback. If bundled does
  // have one, the effective bundled document is listed instead.
  for (const name of globalFiles) {
    if (projectNames.has(name)) continue; // project file owns the name
    const doc = readDoc(dirs.global, name);
    if (doc !== null) {
      out.push({ name, scope: "global", doc });
      continue;
    }
    const bundledDoc = readBundled(name);
    if (bundledDoc !== null) {
      out.push({ name, scope: "bundled", doc: bundledDoc });
    }
  }

  // Bundled-only names are visible when loadable. Project/global presence
  // owns the name even when their copies are malformed (handled above).
  for (const name of bundledFiles) {
    if (projectNames.has(name) || globalNames.has(name)) continue;
    const doc = readDoc(dirs.bundled, name);
    if (doc !== null) out.push({ name, scope: "bundled", doc });
  }
  return out;
}

/**
 * List all visible workflows: the union of project + global + bundled,
 * project → global → bundled first-hit-wins BY NAME (a `.json` file present
 * in an earlier scope owns the name — even when that copy is malformed).
 * The scope label follows the EFFECTIVE resolution loadWorkflow performs:
 * "project", "global", or "bundled" when that copy loads, and "project"
 * (degenerate — loading it fails with a clear error) when a project entry
 * has no loadable fallback. Under the LITTLE_CODER_WORKFLOWS_DIR override
 * the tree is a single dir and every entry is "project". Never throws.
 *
 * @param {string} [cwd]
 * @returns {{name: string, scope: "project"|"global"|"bundled"}[]}
 */
export function listWorkflows(cwd) {
  // The {name, scope} projection of the shared listing pass (the same
  // pass listWorkflowsWithDocs returns with the docs attached).
  return listWorkflowEntries(cwd).map(({ name, scope }) => ({ name, scope }));
}

/**
 * listWorkflows WITH the parsed documents: the SAME {name, scope}
 * projection as listWorkflows (same order, same labels, including the
 * malformed-project/shadow rules) plus `doc` — the parsed document of the
 * name's governing file, or null when that name's governing file is not
 * loadable (a malformed project entry with no loadable same-named global
 * or bundled file). Single pass: every workflow file is read+parsed at most
 * once.
 * listWorkflows itself stays the cheap completion-path projection — it
 * never parses more than the shared pass already must for the labels.
 * Never throws.
 *
 * @param {string} [cwd]
 * @returns {{name: string, scope: "project"|"global"|"bundled", doc: object | null}[]}
 */
export function listWorkflowsWithDocs(cwd) {
  return listWorkflowEntries(cwd);
}

/**
 * The single resolution pass shared by loadWorkflow, workflowScope, and
 * loadWorkflowWithScope: walk project → global → bundled (a single dir when
 * the LITTLE_CODER_WORKFLOWS_DIR override is set) and return the first file
 * that exists AND parses to a non-array object, tagged with its scope. A
 * file that is absent, unparseable, or parses to a non-object (bare scalar /
 * array) does NOT shadow: resolution continues to the next scope. Each file
 * is read+parsed at most once. Never throws.
 *
 * @param {string | undefined} cwd
 * @param {string} name
 * @returns {{scope: "project"|"global"|"bundled", doc: object} | null}
 */
function resolveWorkflow(cwd, name) {
  if (!isValidWorkflowName(name)) return null;
  const dirs = workflowsDirs(cwd);
  // With the env override, project===global — check that dir once and do
  // not fall through to bundled. Otherwise preserve first-hit-wins order.
  /** @type {["project" | "global" | "bundled", string][]} */
  const scopes = dirs.override
    ? [["project", dirs.project]]
    : [
        ["project", dirs.project],
        ["global", dirs.global],
      ];
  if (!dirs.override && dirs.bundled) {
    scopes.push(["bundled", dirs.bundled]);
  }
  for (const [scope, dir] of scopes) {
    const doc = readWorkflowDoc(dir, name);
    if (doc !== null) return { scope, doc };
    // Unparseable or a non-object JSON value: treat as absent so a
    // broken project file cannot shadow a loadable global.
  }
  return null;
}

/**
 * Load one workflow by name. Walks project → global → bundled (a single dir
 * when the LITTLE_CODER_WORKFLOWS_DIR override is set) and returns the first
 * file that exists AND parses to a non-array object. A file that is absent,
 * unparseable, or parses to a non-object (bare scalar / array) does NOT
 * shadow: resolution continues to the next scope. Returns the
 * parsed document, or null when nothing loadable exists. Delegates to
 * resolveWorkflow (shared with workflowScope / loadWorkflowWithScope).
 * Never throws.
 *
 * @param {string | undefined} cwd
 * @param {string} name
 * @returns {object | null}
 */
export function loadWorkflow(cwd, name) {
  const resolved = resolveWorkflow(cwd, name);
  return resolved ? resolved.doc : null;
}

/**
 * The storage scope loadWorkflow(cwd, name) would resolve `name` from,
 * or null when loadWorkflow would return null: "project", "global", or
 * "bundled" according to project → global → bundled first-hit-wins. Mirrors
 * loadWorkflow's exact resolution — an absent, unparseable, or non-object
 * file falls through to the next scope — so the two never disagree (they
 * share resolveWorkflow). Never throws.
 *
 * @param {string | undefined} cwd
 * @param {string} name
 * @returns {"project" | "global" | "bundled" | null}
 */
export function workflowScope(cwd, name) {
  const resolved = resolveWorkflow(cwd, name);
  return resolved ? resolved.scope : null;
}

/**
 * Load one workflow by name AND report the scope it came from — the
 * single-pass equivalent of calling loadWorkflow(cwd, name) +
 * workflowScope(cwd, name) (which otherwise walk the same dirs and
 * read+parse the same file twice). Resolution is byte-for-byte
 * loadWorkflow's: same name validation, same override handling, same
 * project-first / broken-file-fallthrough. Returns the name as passed
 * (validated) plus scope + doc, or null when loadWorkflow would return
 * null. Never throws.
 *
 * @param {string | undefined} cwd
 * @param {string} name
 * @returns {{name: string, scope: "project"|"global"|"bundled", doc: object} | null}
 */
export function loadWorkflowWithScope(cwd, name) {
  const resolved = resolveWorkflow(cwd, name);
  return resolved ? { name, scope: resolved.scope, doc: resolved.doc } : null;
}

function workflowLstat(path) {
  try {
    return lstatSync(path);
  } catch (err) {
    if (err && (err.code === "ENOENT" || err.code === "ENOTDIR")) return null;
    throw err;
  }
}

function sameWorkflowIdentity(a, b) {
  return (
    a !== null &&
    a !== undefined &&
    b !== null &&
    b !== undefined &&
    a.dev === b.dev &&
    a.ino === b.ino
  );
}

/** @returns {{ok: false, error: string}} */
function storageRootError(error) {
  return { ok: false, error };
}

/**
 * Resolve a writable storage root and prove that its canonical location stays
 * inside the project (cwd) or global (home) boundary. Missing ordinary tails
 * are allowed so save can create them; dangling links and escaping symlinked
 * ancestors are not. The stat identity lets callers detect root replacement.
 */
/** @returns {any} */
function storageRootSnapshot(dir, boundary, rejectRootSymlink = false) {
  try {
    const absDir = resolve(dir);
    const absBoundary = resolve(boundary);
    if (!isPathWithin(absBoundary, absDir)) {
      return storageRootError(`storage root is outside its boundary: ${dir}`);
    }
    const canonicalBoundary = canonicalizePath(absBoundary);
    const canonicalDir = canonicalizePath(absDir);
    if (
      canonicalBoundary.invalid ||
      canonicalBoundary.dangling ||
      canonicalDir.invalid ||
      canonicalDir.dangling
    ) {
      return storageRootError(
        `storage root contains a dangling symlink: ${dir}`,
      );
    }
    if (!isPathWithin(canonicalBoundary.path, canonicalDir.path)) {
      return storageRootError(
        `storage root symlink resolves outside its boundary: ${dir}`,
      );
    }
    if (rejectRootSymlink) {
      const link = workflowLstat(absDir);
      if (link?.isSymbolicLink()) {
        return storageRootError(`storage root must not be a symlink: ${dir}`);
      }
    }
    const st = canonicalDir.exists ? statSync(canonicalDir.path) : null;
    if (st !== null && !st.isDirectory()) {
      return storageRootError(`storage root is not a directory: ${dir}`);
    }
    return {
      ok: true,
      value: {
        path: canonicalDir.path,
        boundary: canonicalBoundary.path,
        stat: st,
      },
    };
  } catch (err) {
    return storageRootError(err instanceof Error ? err.message : String(err));
  }
}

function storageBoundary(dirs, cwd, scope) {
  if (dirs.override) return resolve(dirs.project);
  return scope === "global" ? homedir() : resolve(cwd ?? process.cwd());
}

function storageRootMatches(before, after, allowCreation = false) {
  if (!after.ok || before.path !== after.value.path) return false;
  if (before.stat !== null) {
    return (
      after.value.stat !== null &&
      sameWorkflowIdentity(before.stat, after.value.stat)
    );
  }
  // A missing root may be created by the atomic writer for save, but it must
  // still exist afterward. For delete, an unexpected newly-created root is a
  // replacement race and is refused.
  return allowCreation ? after.value.stat !== null : after.value.stat === null;
}

const AGENT_CONTROL_WORKFLOW_FILES = ["settings.json", "trust.json"];

/**
 * True when `path` is, or aliases, one of pi's global agent-control files or
 * a lock-sidecar directory (including every descendant).
 *
 * Lock sidecars are directories, so a workflow root may be the sidecar itself
 * or a symlink to it. Check both literal and canonical paths: the literal
 * check protects direct roots and missing descendants, while the canonical
 * check catches symlinked roots, ancestors, and workflow-file aliases. Keep
 * the literal and canonical form of the agent dir too, since that dir may
 * itself be reached through a symlink.
 *
 * The existing exact-file comparisons below also protect settings.json and
 * trust.json reached through symlinks or hard links. The parent comparison
 * covers a control file that has not been created yet.
 */
function isAgentControlWorkflowPath(agentDir, path) {
  if (typeof agentDir !== "string" || typeof path !== "string") return false;
  try {
    const absolutePath = resolve(path);
    const candidateCanonical = canonicalizePath(path);
    const lockDirs = AGENT_CONTROL_WORKFLOW_FILES.map(
      (file) => `${join(agentDir, file)}.lock`,
    );
    for (const lockDir of lockDirs) {
      const lockAbsolute = resolve(lockDir);
      const lockCanonical = canonicalizePath(lockAbsolute).path;
      // Compare all four representations. In particular, a missing lock
      // sidecar still has a useful lexical path, and a symlinked file alias
      // can canonicalize to a descendant even when its final file is absent.
      for (const root of [lockAbsolute, lockCanonical]) {
        if (
          isPathWithin(root, absolutePath) ||
          isPathWithin(root, candidateCanonical.path)
        ) {
          return true;
        }
      }
    }

    const expectedFiles = AGENT_CONTROL_WORKFLOW_FILES.map((file) =>
      join(agentDir, file),
    );
    if (expectedFiles.some((expected) => absolutePath === resolve(expected))) {
      return true;
    }

    const candidateStat = workflowLstat(path);
    for (const expected of expectedFiles) {
      const expectedAbsolute = resolve(expected);
      const expectedCanonical = canonicalizePath(expectedAbsolute);
      if (
        candidateCanonical.path === expectedAbsolute ||
        (!candidateCanonical.invalid &&
          !expectedCanonical.invalid &&
          candidateCanonical.path === expectedCanonical.path)
      ) {
        return true;
      }
      // A hard link is another alias for the same read-only inode.
      if (sameWorkflowIdentity(candidateStat, workflowLstat(expected))) {
        return true;
      }
    }

    // A missing destination has no final-file inode or canonical target to
    // compare. A same-named file directly below a canonical alias of the
    // agent directory still resolves to the agent-control destination.
    if (!AGENT_CONTROL_WORKFLOW_FILES.includes(basename(path))) return false;
    const candidateParent = canonicalizePath(dirname(path));
    const agentParent = canonicalizePath(agentDir);
    return (
      !candidateParent.invalid &&
      !candidateParent.dangling &&
      !agentParent.invalid &&
      !agentParent.dangling &&
      candidateParent.path === agentParent.path
    );
  } catch {
    return false;
  }
}

/** True when a candidate file is the read-only bundled file for `name`. */
function isBundledWorkflowPath(bundledDir, path, name) {
  if (typeof bundledDir !== "string") return false;
  try {
    const expected = join(bundledDir, `${name}.json`);
    if (resolve(path) === resolve(expected)) return true;

    // Compare canonical targets even for a missing file or a dangling link.
    // This covers a writable symlink to the package JSON and a symlinked
    // writable directory, including links whose target has not been created.
    const candidateCanonical = canonicalizePath(path);
    const expectedCanonical = canonicalizePath(expected);
    if (
      !candidateCanonical.invalid &&
      !expectedCanonical.invalid &&
      candidateCanonical.path === expectedCanonical.path
    ) {
      return true;
    }

    // A not-yet-created candidate below a symlinked directory still aliases
    // the bundled directory. Compare the canonical parents, not just strings.
    const candidateParent = canonicalizePath(dirname(path));
    const bundledParent = canonicalizePath(bundledDir);
    if (
      !candidateParent.invalid &&
      !candidateParent.dangling &&
      !bundledParent.invalid &&
      !bundledParent.dangling &&
      candidateParent.path === bundledParent.path
    ) {
      return true;
    }

    // A hard link is a second write/delete path to the same read-only inode.
    const candidateStat = workflowLstat(path);
    const expectedStat = workflowLstat(expected);
    return sameWorkflowIdentity(candidateStat, expectedStat);
  } catch {
    return false;
  }
}

/**
 * Save a workflow to a scope — PROJECT by default, or GLOBAL when
 * `scope === "global"` (mkdir -p, atomic tmp+rename 0600). BUNDLED is
 * read-only: an explicit `scope === "bundled"` save creates a PROJECT
 * override instead, so it can never modify the package-shipped file. The
 * name must already be valid (validateWorkflow enforces it). The
 * register/unregister commands pass the scope in which the workflow was
 * FOUND so writable workflows persist in place. Returns
 * `{ ok: true, path }` or `{ ok: false, error }`. Never throws.
 *
 * @param {string | undefined} cwd
 * @param {object} doc
 * @param {"project"|"global"|"bundled"} [scope]
 * @returns {{ok: true, path: string} | {ok: false, error: string}}
 */
export function saveWorkflow(cwd, doc, scope = "project") {
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    return { ok: false, error: "workflow must be a JSON object" };
  }
  if (typeof doc.name !== "string" || !isValidWorkflowName(doc.name)) {
    return { ok: false, error: "workflow name is invalid" };
  }
  const dirs = workflowsDirs(cwd);
  // Deliberately map bundled to project: bundled files are package data and
  // must never be rewritten by an editor or a registration command.
  const writableScope = scope === "global" ? "global" : "project";
  const dir = dirs[writableScope];
  const p = join(dir, `${doc.name}.json`);
  const bundledDir = dirs.bundled ?? configuredBundledWorkflowsDir();
  const agentDir = getAgentDir();
  /** @returns {{ok: false, error: string}} */
  const readOnly = () => ({
    ok: false,
    error: "bundled workflows are read-only; save a project override",
  });
  /** @returns {{ok: false, error: string}} */
  const agentControlReadOnly = () => ({
    ok: false,
    error: "global agent-control files are read-only",
  });
  // Check the read-only alias before root containment so an override pointing
  // directly at the bundled tree retains the established read-only refusal.
  if (isBundledWorkflowPath(bundledDir, p, doc.name)) return readOnly();
  if (isAgentControlWorkflowPath(agentDir, p)) {
    return agentControlReadOnly();
  }

  const boundary = storageBoundary(dirs, cwd, writableScope);
  const initial = storageRootSnapshot(dir, boundary, Boolean(dirs.override));
  if (!initial.ok) return initial;
  const root = initial.value;
  const canonicalPath = join(root.path, `${doc.name}.json`);
  if (isBundledWorkflowPath(bundledDir, canonicalPath, doc.name)) {
    return readOnly();
  }
  if (isAgentControlWorkflowPath(agentDir, canonicalPath)) {
    return agentControlReadOnly();
  }

  const expectedIdentity = root.stat;
  const guard = (paths) => {
    const current = storageRootSnapshot(dir, boundary, Boolean(dirs.override));
    if (!current.ok) throw new Error(current.error);
    if (!storageRootMatches(root, current, true)) {
      throw new Error("storage root was replaced during workflow save");
    }
    if (
      isBundledWorkflowPath(bundledDir, p, doc.name) ||
      isBundledWorkflowPath(bundledDir, canonicalPath, doc.name) ||
      (paths?.destination &&
        isBundledWorkflowPath(bundledDir, paths.destination, doc.name))
    ) {
      throw new Error(
        "bundled workflows are read-only; save a project override",
      );
    }
    if (
      isAgentControlWorkflowPath(agentDir, p) ||
      isAgentControlWorkflowPath(agentDir, canonicalPath) ||
      (paths?.destination &&
        isAgentControlWorkflowPath(agentDir, paths.destination))
    ) {
      throw new Error("global agent-control files are read-only");
    }
    return true;
  };

  try {
    // Write through the canonical root. The guard runs immediately before and
    // after rename, closing the root-symlink replacement window; atomic-write
    // independently checks the destination inode and temp inode.
    atomicWriteJson(canonicalPath, doc, {
      directoryMode: 0o700,
      expectedParent: root.path,
      expectedParentPath: root.path,
      expectedParentExisted: expectedIdentity !== null,
      expectedParentIdentity: expectedIdentity ?? undefined,
      guard,
    });
    const finalRoot = storageRootSnapshot(
      dir,
      boundary,
      Boolean(dirs.override),
    );
    if (!finalRoot.ok) return finalRoot;
    if (!storageRootMatches(root, finalRoot, true)) {
      return storageRootError("storage root changed during workflow save");
    }
    if (
      isBundledWorkflowPath(bundledDir, p, doc.name) ||
      isBundledWorkflowPath(bundledDir, canonicalPath, doc.name)
    ) {
      return readOnly();
    }
    if (
      isAgentControlWorkflowPath(agentDir, p) ||
      isAgentControlWorkflowPath(agentDir, canonicalPath)
    ) {
      return agentControlReadOnly();
    }
    return { ok: true, path: p };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Delete a workflow from the writable scopes (project first, then global).
 * Bundled files are never candidates. With an explicit `scope` of "project"
 * or "global" only that scope's file is a candidate (the TUI editor passes
 * it so an UNTRUSTED project deleting a visible GLOBAL workflow never
 * touches a hidden project-scope file of the same name); explicit "bundled"
 * is a no-op/not-found. Without a scope the historical project → global
 * resolution applies, so existing two-argument callers (webui server, tests)
 * are unchanged. Returns `{ ok: true }` when a file was removed,
 * `{ ok: false, error: "not found" }` when no writable candidate has it.
 * Never throws.
 *
 * @param {string | undefined} cwd
 * @param {string} name
 * @param {"project"|"global"|"bundled"} [scope] restrict deletion to one scope
 * @returns {{ok: true} | {ok: false, error: string}}
 */
export function deleteWorkflow(cwd, name, scope) {
  if (!isValidWorkflowName(name)) {
    return { ok: false, error: "workflow name is invalid" };
  }
  const dirs = workflowsDirs(cwd);
  const bundledDir = dirs.bundled ?? configuredBundledWorkflowsDir();
  const agentDir = getAgentDir();
  const candidateScopes =
    scope === "bundled"
      ? []
      : scope === "project" || scope === "global"
        ? [scope]
        : dirs.override
          ? ["project"]
          : ["project", "global"];
  for (const candidateScope of candidateScopes) {
    const dir = dirs[candidateScope];
    const p = join(dir, `${name}.json`);
    // Also protect against a caller configuring the bundled path as the
    // project/global override path. Keep this check first for the established
    // read-only/not-found behavior when an alias points at the bundled tree.
    if (isBundledWorkflowPath(bundledDir, p, name)) continue;
    if (isAgentControlWorkflowPath(agentDir, p)) continue;

    const boundary = storageBoundary(dirs, cwd, candidateScope);
    const initial = storageRootSnapshot(dir, boundary, Boolean(dirs.override));
    if (!initial.ok) return initial;
    const root = initial.value;
    const canonicalPath = join(root.path, `${name}.json`);
    if (isBundledWorkflowPath(bundledDir, canonicalPath, name)) continue;
    if (isAgentControlWorkflowPath(agentDir, canonicalPath)) continue;

    try {
      const aliasStat = workflowLstat(p);
      if (aliasStat?.isSymbolicLink()) {
        return {
          ok: false,
          error: "delete failed: refusing to delete a symlinked workflow",
        };
      }
      let st = workflowLstat(canonicalPath);
      if (st === null) {
        if (aliasStat !== null) {
          return { ok: false, error: "delete failed: storage root changed" };
        }
        const current = storageRootSnapshot(
          dir,
          boundary,
          Boolean(dirs.override),
        );
        if (!current.ok) return current;
        if (!storageRootMatches(root, current)) {
          return { ok: false, error: "delete failed: storage root changed" };
        }
        continue;
      }
      if (st.isSymbolicLink()) {
        return {
          ok: false,
          error: "delete failed: refusing to delete a symlinked workflow",
        };
      }
      if (st.nlink > 1) {
        const bundledStat = bundledDir
          ? workflowLstat(join(bundledDir, `${name}.json`))
          : null;
        if (sameWorkflowIdentity(st, bundledStat)) continue;
        return {
          ok: false,
          error: "delete failed: refusing to delete a hard-linked inode",
        };
      }

      // Pin the root directory before the final inode check and unlink. The
      // fd-backed path remains in the original root if the alias is replaced
      // between the check and unlink; the post-check still reports the race.
      if (root.stat === null) {
        const current = storageRootSnapshot(
          dir,
          boundary,
          Boolean(dirs.override),
        );
        if (!current.ok) return current;
        if (!storageRootMatches(root, current)) {
          return { ok: false, error: "delete failed: storage root changed" };
        }
        continue;
      }
      let removed = false;
      withDirectoryAnchor(root.path, root.stat, (anchorPath) => {
        const anchoredPath = join(anchorPath, `${name}.json`);
        const current = storageRootSnapshot(
          dir,
          boundary,
          Boolean(dirs.override),
        );
        if (!current.ok) throw new Error(current.error);
        if (!storageRootMatches(root, current)) {
          throw new Error("delete failed: storage root changed");
        }
        if (
          isBundledWorkflowPath(bundledDir, p, name) ||
          isBundledWorkflowPath(bundledDir, canonicalPath, name) ||
          isBundledWorkflowPath(bundledDir, anchoredPath, name)
        ) {
          return;
        }
        if (
          isAgentControlWorkflowPath(agentDir, p) ||
          isAgentControlWorkflowPath(agentDir, canonicalPath) ||
          isAgentControlWorkflowPath(agentDir, anchoredPath)
        ) {
          return;
        }
        st = workflowLstat(anchoredPath);
        if (st === null) return;
        if (st.isSymbolicLink() || st.nlink > 1 || !st.isFile()) {
          throw new Error("delete failed: unsafe workflow inode");
        }
        const bundledStat = bundledDir
          ? workflowLstat(join(bundledDir, `${name}.json`))
          : null;
        if (sameWorkflowIdentity(st, bundledStat)) return;
        unlinkSync(anchoredPath);
        removed = true;
      });
      if (!removed) continue;
      const after = storageRootSnapshot(dir, boundary, Boolean(dirs.override));
      if (!after.ok) return after;
      if (!storageRootMatches(root, after)) {
        return { ok: false, error: "delete failed: storage root changed" };
      }
      return { ok: true };
    } catch {
      return { ok: false, error: "delete failed" };
    }
  }
  return { ok: false, error: "not found" };
}

// ---------------------------------------------------------------------------
// Starter templates + code-snippet palette
// ---------------------------------------------------------------------------

/**
 * Reference starter: research (RESEARCH subagent) → split on "-" (limit 2
 * map) → review each part (REVIEW subagent) → join. Exactly the user's
 * "split this string on -, process each part" request.
 */
export function splitReviewTemplate() {
  return {
    name: "split-review",
    description:
      "Research a target, split the findings on '-', review each part, and join the verdicts.",
    version: WORKFLOW_VERSION,
    args: {
      target: { type: "string", required: true },
    },
    nodes: {
      research: {
        type: "subagent",
        agent: "RESEARCH",
        task: "Research {{args.target}}. Return your findings as a single line of key items separated by dashes (-).",
      },
      split: {
        type: "split",
        input: "research",
        delimiter: "-",
        trim: true,
        dropEmpty: true,
      },
      review: {
        type: "subagent",
        agent: "REVIEW",
        task: "Review the following item (item {{index}} of {{count}}): {{item}}. Return a short verdict.",
      },
      join: {
        type: "join",
        input: "review",
        delimiter: "\n",
      },
    },
    edges: [
      { from: "research", to: "split", kind: "normal" },
      { from: "split", to: "review", kind: "map", limit: 2 },
      { from: "review", to: "join", kind: "normal" },
    ],
  };
}

/**
 * Starter: plan → dual parallel review → final. Demonstrates a MERGE node
 * (the `final` subagent takes BOTH reviewers as wired inputs).
 */
export function planDualReviewFinalTemplate() {
  return {
    name: "plan-dual-review-final",
    description:
      "Plan a change, run two independent reviews in parallel, and synthesize a final answer.",
    version: WORKFLOW_VERSION,
    args: {
      change: { type: "string", required: true },
    },
    nodes: {
      plan: {
        type: "subagent",
        agent: "PLAN",
        task: "Produce a concrete plan for: {{args.change}}. End with a summary line.",
      },
      reviewA: {
        type: "subagent",
        agent: "REVIEW",
        task: "Adversarially review this plan for correctness and gaps:\n\n{{plan}}",
      },
      reviewB: {
        type: "subagent",
        agent: "REVIEW-PLAN",
        task: "Review this plan for feasibility and over-engineering:\n\n{{plan}}",
      },
      final: {
        type: "subagent",
        agent: "COMPOSE",
        task: "Synthesize the final answer from the plan and both reviews.\n\nPlan:\n{{plan}}\n\nReview A:\n{{reviewA}}\n\nReview B:\n{{reviewB}}",
      },
    },
    edges: [
      { from: "plan", to: "reviewA", kind: "normal" },
      { from: "plan", to: "reviewB", kind: "normal" },
      { from: "plan", to: "final", kind: "normal" },
      { from: "reviewA", to: "final", kind: "normal" },
      { from: "reviewB", to: "final", kind: "normal" },
    ],
  };
}

/**
 * Starter: route a request by kind via a `switch` node (one code node reads
 * args.kind, the switch branches bug / feature / default onto three code
 * sinks). Demonstrates case operators + labeled outgoing edges; the
 * unchosen branches are pruned at run time (their nodes never run).
 */
export function triageTemplate() {
  return {
    name: "triage",
    description:
      "Route a request by kind: a switch branches on args.kind (bug / feature / default).",
    version: WORKFLOW_VERSION,
    args: {
      kind: { type: "string", default: "other" },
      detail: { type: "string", default: "" },
    },
    nodes: {
      read: {
        type: "code",
        code: "(ctx) => ctx.args.kind",
      },
      route: {
        type: "switch",
        input: "{{read}}",
        cases: [
          { label: "bug", equals: "bug" },
          { label: "feature", equals: "feature" },
          { label: "other", default: true },
        ],
      },
      bug: {
        type: "code",
        code: "(ctx) => 'bug: ' + ctx.args.detail",
      },
      feature: {
        type: "code",
        code: "(ctx) => 'feature: ' + ctx.args.detail",
      },
      other: {
        type: "code",
        code: "(ctx) => 'untriaged (' + ctx.inputs.read + '): ' + ctx.args.detail",
      },
    },
    edges: [
      { from: "read", to: "route", kind: "normal" },
      { from: "route", to: "bug", kind: "normal", label: "bug" },
      { from: "route", to: "feature", kind: "normal", label: "feature" },
      { from: "route", to: "other", kind: "normal", label: "other" },
    ],
  };
}

/**
 * Starter: the built-in `/deep-plan` flow expressed as a JSON graph —
 * research → draft → two sibling reviews (fan-in merge, exactly like
 * `plan-dual-review-final`) → final compose → write the spec to `plans/` →
 * notify the user. It exists to prove the JSON format covers the built-in
 * pipeline's BUILDING BLOCKS; the TS `/deep-plan`'s delivery confirmation,
 * handoff arming and respawn policy are deliberately not reproduced (see
 * docs/workflows.md — "What a JSON flow does NOT get").
 *
 * The two reviewers are SIBLING nodes, not a `map` fan-out: a map edge
 * re-runs ONE node def with a static `agent`, and only `split`/`code` may
 * source one. Sibling nodes run sequentially, in topological order.
 *
 * No `command` binding: `/deep-plan` is taken by the built-in pipeline and a
 * binding may never shadow an existing command.
 */
export function deepPlanLiteTemplate() {
  return {
    name: "deep-plan-lite",
    description:
      "Deep-plan in JSON: research, draft, two reviews, a final spec written to plans/ and announced to you.",
    version: WORKFLOW_VERSION,
    args: {
      change: { type: "string", required: true },
    },
    nodes: {
      research: {
        type: "subagent",
        agent: "RESEARCH",
        task: "Research the codebase for this change and report the files, symbols and conventions that matter. Be concrete; name files.\n\nChange: {{args.change}}",
      },
      draft: {
        type: "subagent",
        agent: "PLAN",
        task: "Draft a step-by-step implementation plan for the change, using the research below. End with the open questions.\n\nResearch:\n{{research}}",
      },
      reviewA: {
        type: "subagent",
        agent: "REVIEW",
        task: "Adversarially review this draft plan for correctness, missing steps and wrong assumptions:\n\n{{draft}}",
      },
      reviewB: {
        type: "subagent",
        agent: "REVIEW-PLAN",
        task: "Review this draft plan for feasibility, scope creep and ordering:\n\n{{draft}}",
      },
      final: {
        type: "subagent",
        agent: "COMPOSE",
        task: "Write the FINAL spec: the chosen approach and the concrete implementation steps, with both reviews' valid objections folded in. Output Markdown, starting with a `# ` title.\n\nDraft:\n{{draft}}\n\nReview A:\n{{reviewA}}\n\nReview B:\n{{reviewB}}",
      },
      spec: {
        type: "action",
        action: "write_file",
        path: "plans/deep-plan-lite.md",
        content: "{{final}}",
      },
      announce: {
        type: "action",
        action: "notify",
        message:
          "deep-plan-lite: spec written to {{spec}} — run /workflows to review it, or ask me to implement it.",
      },
    },
    edges: [
      { from: "research", to: "draft", kind: "normal" },
      { from: "draft", to: "reviewA", kind: "normal" },
      { from: "draft", to: "reviewB", kind: "normal" },
      { from: "draft", to: "final", kind: "normal" },
      { from: "reviewA", to: "final", kind: "normal" },
      { from: "reviewB", to: "final", kind: "normal" },
      { from: "final", to: "spec", kind: "normal" },
      { from: "spec", to: "announce", kind: "normal" },
    ],
  };
}

/** The bundled starter templates (id → doc). */
export function starterTemplates() {
  return {
    "split-review": splitReviewTemplate(),
    "plan-dual-review-final": planDualReviewFinalTemplate(),
    triage: triageTemplate(),
    "deep-plan-lite": deepPlanLiteTemplate(),
  };
}

/**
 * Pre-defined code-snippet palette for `code` nodes. Each body is a function
 * expression receiving `ctx` (args, inputs, and — in map mode — item/
 * index/count) and returning a string / string[] / JSON-serializable value.
 * The editor offers these as one-click snippets.
 */
export function codeSnippetPalette() {
  return [
    {
      id: "split-delimiter",
      label: "Split on delimiter",
      description: "Split ctx.inputs[<node>] on a delimiter into a string[].",
      code: "(ctx) => ctx.inputs[Object.keys(ctx.inputs)[0]].split('-').map(s => s.trim()).filter(Boolean)",
    },
    {
      id: "join",
      label: "Join inputs",
      description: "Join all wired inputs with a newline.",
      code: "(ctx) => Object.values(ctx.inputs).map(v => (Array.isArray(v) ? v.join('\\n') : v)).join('\\n')",
    },
    {
      id: "filter-lines",
      label: "Filter lines",
      description: "Keep only non-empty lines of the first input.",
      code: "(ctx) => String(Object.values(ctx.inputs)[0] ?? '').split('\\n').filter(l => l.trim().length > 0)",
    },
    {
      id: "uppercase",
      label: "Uppercase",
      description: "Uppercase the first wired input.",
      code: "(ctx) => String(Object.values(ctx.inputs)[0] ?? '').toUpperCase()",
    },
    {
      id: "map-identity",
      label: "Pass through item (map)",
      description: "In a map fan-out, return the current item unchanged.",
      code: "(ctx) => ctx.item",
    },
    {
      id: "prepend-index",
      label: "Prefix with index (map)",
      description: "In a map fan-out, prefix each item with its 1-based index.",
      code: "(ctx) => `${ctx.index + 1}. ${ctx.item}`",
    },
  ];
}
