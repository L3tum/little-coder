/**
 * Pure workflow-definition primitives: format constants, defensive dictionary
 * helpers, name sanitization, template rendering, argument parsing, and
 * split/join semantics. Storage, validation, and starter templates live in
 * sibling leaves; workflow-def.mjs is their public barrel.
 */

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
export const MAP_SOURCE_TYPES = new Set(["split", "code"]);

/** The comparison operators an `if` node may carry (same four a switch case
 *  takes; an `if` with none tests non-empty-ness). */
export const IF_OPS = ["equals", "notEquals", "contains", "matches"];

/** The ONLY two labels an `if` node's outgoing edges may carry. */
export const IF_LABELS = ["true", "false"];

/** The `action` node's variants. */
export const ACTION_KINDS = ["notify", "write_file", "plan_phase"];

/** Create a dictionary, using a null prototype for __proto__-safe lookups. */
export function newDictionary(hasProto = false) {
  return hasProto ? Object.create(null) : {};
}

/**
 * Define a dictionary entry as data, rather than invoking Object.prototype's
 * legacy __proto__ setter. JSON object keys are arbitrary strings, so __proto__
 * is a valid arg/node name and must survive normalization.
 */
export function setDictionaryEntry(dict, key, value) {
  Object.defineProperty(dict, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

/** Own-property-safe dictionary access, including null-prototype objects. */
export function hasOwn(obj, key) {
  if (obj === null || obj === undefined) return false;
  try {
    return Object.prototype.hasOwnProperty.call(obj, key);
  } catch {
    return false;
  }
}

/** Read an own value without allowing a hostile getter to escape. */
export function ownValue(obj, key) {
  if (!hasOwn(obj, key)) return undefined;
  try {
    return obj[key];
  } catch {
    return undefined;
  }
}

/** Read a possibly inherited property without allowing getter failures to escape. */
export function readValue(obj, key) {
  if (obj === null || obj === undefined) return undefined;
  try {
    return obj[key];
  } catch {
    return undefined;
  }
}

/** String conversion for caller-controlled values; malformed objects become fallback. */
export function safeString(value, fallback = "") {
  if (typeof value === "string") return value;
  if (value === null || value === undefined) return fallback;
  try {
    return String(value);
  } catch {
    return fallback;
  }
}

/** Human-readable error text even when the thrown value is null-prototype. */
export function safeErrorMessage(err) {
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
export function arrayIncludes(array, value) {
  try {
    return Array.prototype.includes.call(array, value);
  } catch {
    return false;
  }
}

/** Set#has without relying on a Set's (possibly null) prototype. */
export function setHas(set, key) {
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
export function prunedHas(pruned, ref) {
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
