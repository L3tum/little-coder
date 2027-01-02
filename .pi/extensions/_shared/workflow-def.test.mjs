/**
 * Unit suite for _shared/workflow-def.mjs — the workflow definition core:
 * validator (all graph rules), template renderer, split/join semantics,
 * storage (project→global→bundled precedence, atomic save, malformed skip,
 * env overrides), and the starter templates.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
// @ts-expect-error -- proper-lockfile does not ship TypeScript declarations.
import lockfile from "proper-lockfile";
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  writeFileSync,
  existsSync,
  linkSync,
  lstatSync,
  readFileSync,
  readdirSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_CODE_NODE_TIMEOUT_MS,
  DEFAULT_MAX_FAN_OUT,
  DEFAULT_MAX_SUBAGENTS_PER_RUN,
  MAX_WORKFLOW_NODES,
  WORKFLOW_BINDING_NAME_RE,
  WORKFLOW_VERSION,
  codeSnippetPalette,
  deleteWorkflow,
  isValidWorkflowName,
  joinValue,
  listWorkflows,
  listWorkflowsWithDocs,
  loadWorkflow,
  loadWorkflowWithScope,
  parseWorkflowArgs,
  planDualReviewFinalTemplate,
  renderTemplate,
  sanitizeWorkflowName,
  saveWorkflow,
  splitReviewTemplate,
  splitValue,
  starterTemplates,
  triageTemplate,
  desugarIf,
  deepPlanLiteTemplate,
  unknownTemplateRefs,
  validateWorkflow,
  workflowScope,
  workflowsDirs,
} from "./workflow-def.mjs";

/**
 * @typedef {Record<string, any>} WorkflowDoc
 * @typedef {Record<string, any>} WorkflowNode
 * @typedef {Record<string, any>} WorkflowEdge
 * @typedef {{gDir: string, pDir: string, proj: string}} ScopeContext
 * @typedef {ScopeContext & {agentDir: string, home: string}} ControlContext
 * @typedef {ControlContext & {control: string, lockDir: string}} ControlLockContext
 * @typedef {Record<string, any> & {ok: boolean, errors: string[], path: string}} UnwrappedResult
 */

/** @type {string} */
let tmp = "";
/** @type {string | undefined} */
let previousBundledEnv;

// checkjs: with strictNullChecks off, boolean-discriminant narrowing does not
// hold for the .d.mts-declared result unions (validateWorkflow & co.); this
// unwraps the member that the preceding expect(r.ok) already pinned down.
/**
 * @param {unknown} r
 * @returns {UnwrappedResult}
 */
const unwrap = (r) => /** @type {UnwrappedResult} */ (r);

beforeEach(() => {
  previousBundledEnv = process.env.LITTLE_CODER_BUNDLED_WORKFLOWS_DIR;
  tmp = mkdtempSync(join(tmpdir(), "lc-workflow-def-"));
  // Keep the package fallback out of the legacy two-scope fixtures. Tests
  // for bundled resolution opt into a real temporary bundled directory.
  process.env.LITTLE_CODER_BUNDLED_WORKFLOWS_DIR = join(tmp, "bundled-empty");
});
afterEach(() => {
  delete process.env.LITTLE_CODER_WORKFLOWS_DIR;
  if (previousBundledEnv === undefined) {
    delete process.env.LITTLE_CODER_BUNDLED_WORKFLOWS_DIR;
  } else {
    process.env.LITTLE_CODER_BUNDLED_WORKFLOWS_DIR = previousBundledEnv;
  }
  rmSync(tmp, { recursive: true, force: true });
});

/**
 * A minimal valid workflow (one code node) for mutation helpers.
 * @param {Record<string, any>} [overrides]
 * @returns {WorkflowDoc}
 */
function baseDoc(overrides = {}) {
  return {
    name: "wf",
    version: WORKFLOW_VERSION,
    nodes: { a: { type: "code", code: "(ctx) => 1" } },
    edges: [],
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

describe("constants", () => {
  it("exposes the documented defaults", () => {
    expect(WORKFLOW_VERSION).toBe(1);
    expect(MAX_WORKFLOW_NODES).toBe(100);
    expect(DEFAULT_MAX_FAN_OUT).toBe(64);
    expect(DEFAULT_MAX_SUBAGENTS_PER_RUN).toBe(100);
    expect(DEFAULT_CODE_NODE_TIMEOUT_MS).toBe(5000);
  });
});

// ---------------------------------------------------------------------------
// Name validation / sanitization
// ---------------------------------------------------------------------------

describe("workflow names", () => {
  it("accepts valid names", () => {
    expect(isValidWorkflowName("a")).toBe(true);
    expect(isValidWorkflowName("split-review")).toBe(true);
    expect(isValidWorkflowName("wf_1-x")).toBe(true);
    expect(isValidWorkflowName("0abc")).toBe(true);
  });
  it("rejects invalid names", () => {
    expect(isValidWorkflowName("")).toBe(false);
    expect(isValidWorkflowName("-lead")).toBe(false);
    expect(isValidWorkflowName("_lead")).toBe(false);
    expect(isValidWorkflowName("UPPER")).toBe(false);
    expect(isValidWorkflowName("has space")).toBe(false);
    expect(isValidWorkflowName("dot/ed")).toBe(false);
    expect(isValidWorkflowName("a".repeat(65))).toBe(false);
    expect(isValidWorkflowName(42)).toBe(false);
  });
  it("sanitizes toward a valid name", () => {
    expect(sanitizeWorkflowName("My Workflow!")).toBe("my-workflow");
    expect(sanitizeWorkflowName("-_bad-start")).toBe("bad-start");
    expect(sanitizeWorkflowName("!!!")).toBe("");
    expect(sanitizeWorkflowName("a".repeat(100)).length).toBe(64);
    expect(sanitizeWorkflowName(42)).toBe("");
  });
});

// ---------------------------------------------------------------------------
// Validator
// ---------------------------------------------------------------------------

describe("validateWorkflow", () => {
  it("accepts a minimal single-node workflow", () => {
    const r = validateWorkflow(baseDoc());
    expect(r.ok).toBe(true);
  });

  it("rejects non-object documents", () => {
    expect(validateWorkflow(null).ok).toBe(false);
    expect(validateWorkflow("x").ok).toBe(false);
    expect(validateWorkflow([]).ok).toBe(false);
  });

  it("rejects a bad name", () => {
    const r = validateWorkflow(baseDoc({ name: "Bad Name" }));
    expect(r.ok).toBe(false);
    expect(unwrap(r).errors.some((e) => e.includes("name"))).toBe(true);
  });

  it("rejects an unsupported version", () => {
    const r = validateWorkflow(baseDoc({ version: 99 }));
    expect(r.ok).toBe(false);
    expect(unwrap(r).errors.some((e) => e.includes("version"))).toBe(true);
  });

  it("requires at least one node", () => {
    const r = validateWorkflow(baseDoc({ nodes: {} }));
    expect(r.ok).toBe(false);
    expect(unwrap(r).errors.some((e) => e.includes("at least one node"))).toBe(
      true,
    );
  });

  it("rejects more than the node cap", () => {
    /** @type {Record<string, WorkflowNode>} */
    const nodes = {};
    /** @type {WorkflowEdge[]} */
    const edges = [];
    for (let i = 0; i < MAX_WORKFLOW_NODES + 1; i++) {
      nodes[`n${i}`] = { type: "code", code: "(ctx) => 1" };
      if (i > 0) edges.push({ from: `n${i - 1}`, to: `n${i}` });
    }
    const r = validateWorkflow(baseDoc({ nodes, edges }));
    expect(r.ok).toBe(false);
    expect(unwrap(r).errors.some((e) => e.includes("too many nodes"))).toBe(
      true,
    );
  });

  it("rejects a cycle", () => {
    const r = validateWorkflow(
      baseDoc({
        nodes: {
          a: { type: "code", code: "(ctx) => 1" },
          b: { type: "code", code: "(ctx) => 2" },
        },
        edges: [
          { from: "a", to: "b" },
          { from: "b", to: "a" },
        ],
      }),
    );
    expect(r.ok).toBe(false);
    expect(unwrap(r).errors.some((e) => e.includes("cycle"))).toBe(true);
  });

  it.each([5000, 20000])(
    "handles %i-node chains and cycles without recursion overflow",
    (count) => {
      /** @type {Record<string, WorkflowNode>} */
      const nodes = {};
      /** @type {WorkflowEdge[]} */
      const edges = [];
      /** @type {string[]} */
      const ids = [];
      for (let i = 0; i < count; i++) {
        const id = `n${i}`;
        ids.push(id);
        nodes[id] = { type: "code", code: "(ctx) => 1" };
        if (i > 0) edges.push({ from: `n${i - 1}`, to: id });
      }

      // The node cap still applies; deep graphs must return validation errors
      // rather than overflowing the JavaScript call stack during DFS.
      const acyclic = validateWorkflow(baseDoc({ nodes, edges }));
      expect(acyclic.ok).toBe(false);
      expect(unwrap(acyclic).errors).toEqual([
        `too many nodes (${count} > ${MAX_WORKFLOW_NODES})`,
      ]);

      edges.push({ from: ids[count - 1], to: ids[0] });
      const cyclic = validateWorkflow(baseDoc({ nodes, edges }));
      expect(cyclic.ok).toBe(false);
      expect(unwrap(cyclic).errors).toEqual([
        `too many nodes (${count} > ${MAX_WORKFLOW_NODES})`,
        "no entry node (every node has an incoming edge — cycle?)",
        `cycle detected: ${ids.join(" → ")} → ${ids[0]}`,
      ]);
    },
  );

  it("rejects two entry nodes", () => {
    const r = validateWorkflow(
      baseDoc({
        nodes: {
          a: { type: "code", code: "(ctx) => 1" },
          b: { type: "code", code: "(ctx) => 2" },
        },
        edges: [],
      }),
    );
    expect(r.ok).toBe(false);
    expect(unwrap(r).errors.some((e) => e.includes("entry node"))).toBe(true);
  });

  it("allows a merge (several incoming normal edges) with one entry", () => {
    const r = validateWorkflow(
      baseDoc({
        nodes: {
          entry: { type: "code", code: "(ctx) => 1" },
          a: { type: "code", code: "(ctx) => 2" },
          b: { type: "code", code: "(ctx) => 3" },
          c: { type: "code", code: "(ctx) => 4" },
        },
        edges: [
          { from: "entry", to: "a" },
          { from: "entry", to: "b" },
          { from: "a", to: "c" },
          { from: "b", to: "c" },
        ],
      }),
    );
    expect(r.ok).toBe(true);
  });

  it("rejects a map edge from a non string[] producer (subagent / join)", () => {
    const fromSubagent = validateWorkflow(
      baseDoc({
        nodes: {
          a: { type: "subagent", agent: "REVIEW", task: "hi" },
          b: { type: "code", code: "(ctx) => 1" },
        },
        edges: [{ from: "a", to: "b", kind: "map" }],
      }),
    );
    expect(fromSubagent.ok).toBe(false);
    expect(unwrap(fromSubagent).errors.some((e) => e.includes("map"))).toBe(
      true,
    );

    const fromJoin = validateWorkflow(
      baseDoc({
        nodes: {
          a: { type: "split", input: "x", delimiter: "-" },
          j: { type: "join", input: "a", delimiter: "," },
          b: { type: "code", code: "(ctx) => 1" },
        },
        edges: [
          { from: "a", to: "j" },
          { from: "j", to: "b", kind: "map" },
        ],
      }),
    );
    // "x" is not a node → reported; plus the join map-source rejection.
    expect(fromJoin.ok).toBe(false);
  });

  it("allows a map edge from split and code", () => {
    const fromSplit = validateWorkflow(
      baseDoc({
        nodes: {
          a: { type: "split", input: "src", delimiter: "-" },
          src: { type: "code", code: "(ctx) => 1" },
          b: { type: "code", code: "(ctx) => 1" },
        },
        edges: [
          { from: "src", to: "a" },
          { from: "a", to: "b", kind: "map" },
        ],
      }),
    );
    expect(fromSplit.ok).toBe(true);
  });

  it("rejects a map edge with a limit above maxFanOut", () => {
    const r = validateWorkflow(
      baseDoc({
        nodes: {
          a: { type: "split", input: "src", delimiter: "-" },
          src: { type: "code", code: "(ctx) => 1" },
          b: { type: "code", code: "(ctx) => 1" },
        },
        edges: [
          { from: "src", to: "a" },
          { from: "a", to: "b", kind: "map", limit: 1000 },
        ],
      }),
    );
    expect(r.ok).toBe(false);
    expect(unwrap(r).errors.some((e) => e.includes("maxFanOut"))).toBe(true);
  });

  it("rejects a limit on a normal edge", () => {
    const r = validateWorkflow(
      baseDoc({
        nodes: {
          a: { type: "code", code: "(ctx) => 1" },
          b: { type: "code", code: "(ctx) => 2" },
        },
        edges: [{ from: "a", to: "b", kind: "normal", limit: 2 }],
      }),
    );
    expect(r.ok).toBe(false);
    expect(unwrap(r).errors.some((e) => e.includes("limit"))).toBe(true);
  });

  it("rejects two map inputs on one node", () => {
    const r = validateWorkflow(
      baseDoc({
        nodes: {
          a: { type: "split", input: "src1", delimiter: "-" },
          src1: { type: "code", code: "(ctx) => 1" },
          c: { type: "split", input: "src2", delimiter: "-" },
          src2: { type: "code", code: "(ctx) => 1" },
          b: { type: "code", code: "(ctx) => 1" },
        },
        edges: [
          { from: "src1", to: "a" },
          { from: "src2", to: "c" },
          { from: "a", to: "b", kind: "map" },
          { from: "c", to: "b", kind: "map" },
        ],
      }),
    );
    expect(r.ok).toBe(false);
    expect(unwrap(r).errors.some((e) => e.includes("at most one"))).toBe(true);
  });

  it("requires exactly one outgoing edge from a gate", () => {
    const zero = validateWorkflow(
      baseDoc({ nodes: { g: { type: "gate", prompt: "ok?" } } }),
    );
    expect(zero.ok).toBe(false);
    expect(unwrap(zero).errors.some((e) => e.includes("gate"))).toBe(true);

    const two = validateWorkflow(
      baseDoc({
        nodes: {
          g: { type: "gate", prompt: "ok?" },
          a: { type: "code", code: "(ctx) => 1" },
          b: { type: "code", code: "(ctx) => 2" },
        },
        edges: [
          { from: "g", to: "a" },
          { from: "g", to: "b" },
        ],
      }),
    );
    expect(two.ok).toBe(false);
    expect(unwrap(two).errors.some((e) => e.includes("gate"))).toBe(true);
  });

  it("rejects a gate with two incoming normal edges (a merge into a gate)", () => {
    const r = validateWorkflow(
      baseDoc({
        nodes: {
          a: { type: "code", code: "(ctx) => 1" },
          b: { type: "code", code: "(ctx) => 2" },
          g: { type: "gate", prompt: "ok?" },
          sink: { type: "code", code: "(ctx) => 3" },
        },
        edges: [
          { from: "a", to: "b" },
          { from: "a", to: "g" },
          { from: "b", to: "g" },
          { from: "g", to: "sink" },
        ],
      }),
    );
    expect(r.ok).toBe(false);
    expect(
      unwrap(r).errors.some((e) =>
        /must have exactly one incoming "normal" edge \(got 2\)/.test(e),
      ),
    ).toBe(true);
  });

  it("rejects a gate with one normal + one map input", () => {
    const r = validateWorkflow(
      baseDoc({
        nodes: {
          a: { type: "code", code: "(ctx) => ['x', 'y']" },
          s: { type: "split", input: "a", delimiter: "-" },
          g: { type: "gate", prompt: "ok?" },
          sink: { type: "code", code: "(ctx) => 1" },
        },
        edges: [
          { from: "a", to: "g" },
          { from: "a", to: "s" },
          { from: "s", to: "g", kind: "map" },
          { from: "g", to: "sink" },
        ],
      }),
    );
    expect(r.ok).toBe(false);
    expect(
      unwrap(r).errors.some((e) => /cannot take a "map" input/.test(e)),
    ).toBe(true);
  });

  it("rejects a gate with ZERO incoming edges (it must receive its value)", () => {
    const r = validateWorkflow(
      baseDoc({
        nodes: {
          a: { type: "code", code: "(ctx) => 1" },
          g: { type: "gate", prompt: "ok?" },
          b: { type: "code", code: "(ctx) => 2" },
        },
        edges: [
          { from: "g", to: "b" },
          { from: "a", to: "b" },
        ],
      }),
    );
    expect(r.ok).toBe(false);
    expect(
      unwrap(r).errors.some((e) =>
        /must have exactly one incoming "normal" edge \(got 0\)/.test(e),
      ),
    ).toBe(true);
  });

  it("accepts a minimal valid gate (one normal in-edge, one out-edge)", () => {
    const r = validateWorkflow(
      baseDoc({
        nodes: {
          a: { type: "code", code: "(ctx) => 1" },
          g: { type: "gate", prompt: "ok?" },
          b: { type: "code", code: "(ctx) => 2" },
        },
        edges: [
          { from: "a", to: "g" },
          { from: "g", to: "b" },
        ],
      }),
    );
    expect(r.ok).toBe(true);
  });

  it("enforces split/join input matching the incoming edge source", () => {
    const mismatch = validateWorkflow(
      baseDoc({
        nodes: {
          a: { type: "code", code: "(ctx) => 1" },
          s: { type: "split", input: "zzz", delimiter: "-" },
        },
        edges: [{ from: "a", to: "s" }],
      }),
    );
    expect(mismatch.ok).toBe(false);
    expect(unwrap(mismatch).errors.some((e) => e.includes("input"))).toBe(true);
  });

  it("requires node-shape fields", () => {
    const noAgent = validateWorkflow(
      baseDoc({ nodes: { a: { type: "subagent", task: "x" } } }),
    );
    expect(noAgent.ok).toBe(false);
    const noTask = validateWorkflow(
      baseDoc({ nodes: { a: { type: "subagent", agent: "REVIEW" } } }),
    );
    expect(noTask.ok).toBe(false);
    const noCode = validateWorkflow(
      baseDoc({ nodes: { a: { type: "code" } } }),
    );
    expect(noCode.ok).toBe(false);
    const noPrompt = validateWorkflow(
      baseDoc({ nodes: { a: { type: "gate" } } }),
    );
    expect(noPrompt.ok).toBe(false);
  });

  it("flags unknown template refs in subagent tasks", () => {
    const r = validateWorkflow(
      baseDoc({
        nodes: {
          a: { type: "code", code: "(ctx) => 1" },
          b: { type: "subagent", agent: "REVIEW", task: "see {{nope}}" },
        },
        edges: [{ from: "a", to: "b" }],
      }),
    );
    expect(r.ok).toBe(false);
    expect(unwrap(r).errors.some((e) => e.includes("{{nope}}"))).toBe(true);
  });

  it("flags unknown template refs in gate prompts (same error format)", () => {
    const r = validateWorkflow(
      baseDoc({
        nodes: {
          a: { type: "code", code: "(ctx) => 1" },
          g: { type: "gate", prompt: "Approve {{typo}}?" },
          b: { type: "code", code: "(ctx) => 2" },
        },
        edges: [
          { from: "a", to: "g" },
          { from: "g", to: "b" },
        ],
      }),
    );
    expect(r.ok).toBe(false);
    expect(unwrap(r).errors).toContainEqual(
      expect.stringMatching(
        /node g: unknown template reference\(s\): \{\{typo\}\}/,
      ),
    );
  });

  it("allows gate prompt refs to args and its wired input id", () => {
    const r = validateWorkflow(
      baseDoc({
        args: { x: { type: "string", required: true } },
        nodes: {
          a: { type: "code", code: "(ctx) => 1" },
          g: { type: "gate", prompt: "Run {{args.x}} on {{a}}?" },
          b: { type: "code", code: "(ctx) => 2" },
        },
        edges: [
          { from: "a", to: "g" },
          { from: "g", to: "b" },
        ],
      }),
    );
    expect(r.ok).toBe(true);
  });

  it("allows template refs to wired inputs, args, and map refs", () => {
    const r = validateWorkflow(
      baseDoc({
        args: { target: { type: "string", required: true } },
        nodes: {
          s: { type: "split", input: "src", delimiter: "-" },
          src: { type: "code", code: "(ctx) => 1" },
          b: {
            type: "subagent",
            agent: "REVIEW",
            task: "{{args.target}} {{s}} {{item}} {{index}} {{count}}",
          },
        },
        edges: [
          { from: "src", to: "s" },
          { from: "s", to: "b", kind: "map" },
        ],
      }),
    );
    expect(r.ok).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Template renderer
// ---------------------------------------------------------------------------

describe("renderTemplate", () => {
  it("renders args, inputs, and literal text", () => {
    const r = renderTemplate("Hi {{args.name}}, saw {{node}}", {
      args: { name: "tom" },
      inputs: { node: "out" },
    });
    expect(r.ok).toBe(true);
    expect(unwrap(r).text).toBe("Hi tom, saw out");
  });

  it("renders map refs in map mode only", () => {
    const inMap = renderTemplate("{{item}}/{{index}}/{{count}}", {
      mapMode: true,
      item: "x",
      index: 2,
      count: 5,
    });
    expect(inMap.ok).toBe(true);
    expect(unwrap(inMap).text).toBe("x/2/5");

    const out = renderTemplate("{{item}}", {});
    expect(out.ok).toBe(false);
    expect(unwrap(out).error).toMatch(/unknown template reference/);
  });

  it("newline-joins a string[] ref value", () => {
    const r = renderTemplate("{{up}}", { inputs: { up: ["a", "b", "c"] } });
    expect(r.ok).toBe(true);
    expect(unwrap(r).text).toBe("a\nb\nc");
  });

  it("errors on an unknown ref", () => {
    const r = renderTemplate("{{missing}}", { inputs: {} });
    expect(r.ok).toBe(false);
    expect(unwrap(r).error).toMatch(/{{missing}}/);
  });

  it("renders a ref to a PRUNED node as an empty string (option B)", () => {
    // A ref naming a node pruned this run (unchosen switch branch) renders
    // as nothing instead of an unknown-ref error.
    const r = renderTemplate("a {{p}} b", { inputs: {}, pruned: ["p"] });
    expect(r.ok).toBe(true);
    expect(unwrap(r).text).toBe("a  b");
  });

  it("still errors when the ref is not in pruned (absent or mismatched)", () => {
    // pruned present but the ref not in it (a typo) → unknown ref: option B
    // must not swallow refs that name nothing in the doc.
    const r = renderTemplate("a {{p}} b", { inputs: {}, pruned: ["other"] });
    expect(r.ok).toBe(false);
    expect(unwrap(r).error).toMatch(/unknown template reference/);
    // pruned absent entirely → unknown ref (the pre-option-B behavior).
    const r2 = renderTemplate("a {{p}} b", { inputs: {} });
    expect(r2.ok).toBe(false);
    expect(unwrap(r2).error).toMatch(/unknown template reference/);
  });

  it("accepts a Set for pruned (the runner passes its live Set)", () => {
    const r = renderTemplate("a {{p}} b", {
      inputs: {},
      pruned: new Set(["p"]),
    });
    expect(r.ok).toBe(true);
    expect(unwrap(r).text).toBe("a  b");
  });

  it("a ref present in inputs wins over pruned", () => {
    // Defensive ordering: a node that RAN (its output is in inputs) is
    // never treated as pruned, even if both lists named it.
    const r = renderTemplate("{{p}}", { inputs: { p: "ran" }, pruned: ["p"] });
    expect(r.ok).toBe(true);
    expect(unwrap(r).text).toBe("ran");
  });

  it("does not eval template content (no code execution)", () => {
    // A hostile "ref" that looks like a call is just an unknown ref.
    const r = renderTemplate("{{(1+1)}}", { inputs: {} });
    expect(r.ok).toBe(false);
    // An unterminated {{ stays literal.
    const r2 = renderTemplate("x {{ y", { inputs: {} });
    expect(r2.ok).toBe(true);
    expect(unwrap(r2).text).toBe("x {{ y");
  });

  it("unknownTemplateRefs lists only the unresolved refs", () => {
    const unknown = unknownTemplateRefs(
      "{{args.ok}} {{wired}} {{item}} {{bad}}",
      new Set(["ok"]),
      new Set(["wired"]),
      true,
    );
    expect(unknown).toEqual(["bad"]);
  });
});

// ---------------------------------------------------------------------------
// split / join semantics
// ---------------------------------------------------------------------------

describe("splitValue / joinValue", () => {
  it("splits on a literal delimiter with trim + dropEmpty", () => {
    expect(splitValue("a- b -c", "-", true, true)).toEqual(["a", "b", "c"]);
  });
  it("splits on a regex source", () => {
    expect(splitValue("a,b;c", ",|;", false, true)).toEqual(["a", "b", "c"]);
  });
  it("splits on whitespace when the delimiter is empty", () => {
    expect(splitValue("  a   b\nc ", "", true, true)).toEqual(["a", "b", "c"]);
  });
  it("keeps empty parts when dropEmpty is false", () => {
    expect(splitValue("a--b", "-", false, false)).toEqual(["a", "", "b"]);
  });
  it("joins arrays and passes through strings", () => {
    expect(joinValue(["a", "b"], ", ")).toBe("a, b");
    expect(joinValue("plain", ", ")).toBe("plain");
    expect(joinValue(null, ", ")).toBe("");
    expect(joinValue(42, ", ")).toBe("42");
  });
});

// ---------------------------------------------------------------------------
// Storage
// ---------------------------------------------------------------------------

describe("storage", () => {
  it("uses the LITTLE_CODER_WORKFLOWS_DIR override", () => {
    process.env.LITTLE_CODER_WORKFLOWS_DIR = join(tmp, "override");
    const dirs = workflowsDirs(join(tmp, "proj"));
    expect(dirs.project).toBe(join(tmp, "override"));
    expect(dirs.global).toBe(join(tmp, "override"));
    expect(dirs.override).toBe(join(tmp, "override"));
  });

  it("resolves project and global dirs by default", () => {
    const dirs = workflowsDirs(join(tmp, "proj"));
    expect(dirs.project).toBe(join(tmp, "proj", ".little-coder", "workflows"));
    expect(dirs.global).toMatch(/\.little-coder[\\/]workflows$/);
    expect(dirs.override).toBeNull();
  });

  it("saves and loads a workflow (round-trip)", () => {
    const doc = baseDoc({ name: "roundtrip" });
    const saved = saveWorkflow(tmp, doc);
    expect(saved.ok).toBe(true);
    expect(existsSync(unwrap(saved).path)).toBe(true);
    const loaded = loadWorkflow(tmp, "roundtrip");
    expect(loaded).toEqual(doc);
  });

  it("prefers the project scope over a same-named global", () => {
    // Point HOME at a temp dir so the global dir is isolated, and use a
    // distinct project cwd. Both scopes carry a same-named workflow; the
    // project one must win (load + list).
    const home = join(tmp, "home");
    const proj = join(tmp, "proj");
    const prevHome = process.env.HOME;
    process.env.HOME = home;
    try {
      const gDir = join(home, ".little-coder", "workflows");
      const pDir = join(proj, ".little-coder", "workflows");
      mkdirSync(gDir, { recursive: true });
      mkdirSync(pDir, { recursive: true });
      writeFileSync(
        join(gDir, "dup.json"),
        JSON.stringify(baseDoc({ name: "dup", description: "global" })),
      );
      writeFileSync(
        join(pDir, "dup.json"),
        JSON.stringify(baseDoc({ name: "dup", description: "project" })),
      );
      const loaded = loadWorkflow(proj, "dup");
      expect(loaded?.description).toBe("project");
      const list = listWorkflows(proj);
      const dup = list.find((w) => w.name === "dup");
      expect(dup).toEqual({ name: "dup", scope: "project" });
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
    }
  });

  it("lists a global-only workflow when the project lacks it", () => {
    const home = join(tmp, "home");
    const proj = join(tmp, "proj");
    const prevHome = process.env.HOME;
    process.env.HOME = home;
    try {
      const gDir = join(home, ".little-coder", "workflows");
      mkdirSync(gDir, { recursive: true });
      writeFileSync(
        join(gDir, "onlyglobal.json"),
        JSON.stringify(baseDoc({ name: "onlyglobal", description: "global" })),
      );
      const list = listWorkflows(proj);
      expect(list).toContainEqual({ name: "onlyglobal", scope: "global" });
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
    }
  });

  it("skips malformed workflow files when listing", () => {
    process.env.LITTLE_CODER_WORKFLOWS_DIR = join(tmp, "dir");
    mkdirSync(join(tmp, "dir"), { recursive: true });
    writeFileSync(
      join(tmp, "dir", "good.json"),
      JSON.stringify(baseDoc({ name: "good" })),
    );
    writeFileSync(join(tmp, "dir", "bad.json"), "{ not json");
    writeFileSync(join(tmp, "dir", "notjson.txt"), "x");
    writeFileSync(
      join(tmp, "dir", "UPPER.json"),
      JSON.stringify(baseDoc({ name: "UPPER" })),
    );
    const list = listWorkflows(tmp);
    expect(list.map((w) => w.name)).toEqual(["good"]);
  });

  it("returns null for a malformed loaded workflow", () => {
    process.env.LITTLE_CODER_WORKFLOWS_DIR = join(tmp, "dir");
    mkdirSync(join(tmp, "dir"), { recursive: true });
    writeFileSync(join(tmp, "dir", "broken.json"), "{ no");
    expect(loadWorkflow(tmp, "broken")).toBeNull();
  });

  it("deletes a workflow (project first, then global)", () => {
    process.env.LITTLE_CODER_WORKFLOWS_DIR = join(tmp, "dir");
    mkdirSync(join(tmp, "dir"), { recursive: true });
    writeFileSync(
      join(tmp, "dir", "gone.json"),
      JSON.stringify(baseDoc({ name: "gone" })),
    );
    expect(deleteWorkflow(tmp, "gone").ok).toBe(true);
    expect(existsSync(join(tmp, "dir", "gone.json"))).toBe(false);
    expect(deleteWorkflow(tmp, "gone")).toEqual({
      ok: false,
      error: "not found",
    });
  });

  it("scope candidates coincide under the LITTLE_CODER_WORKFLOWS_DIR override", () => {
    // With the env override, project === global (ONE dir), so every
    // candidate path for "ovr" is the same file: the 2-arg delete,
    // explicit "project", and explicit "global" must each hit it.
    process.env.LITTLE_CODER_WORKFLOWS_DIR = join(tmp, "ovr");
    mkdirSync(join(tmp, "ovr"), { recursive: true });
    const file = join(tmp, "ovr", "ovr.json");
    const writeOvr = () =>
      writeFileSync(file, JSON.stringify(baseDoc({ name: "ovr" })));
    writeOvr();
    // 2-arg (historical first-hit-wins) deletes the file.
    expect(deleteWorkflow(tmp, "ovr")).toEqual({ ok: true });
    expect(existsSync(file)).toBe(false);
    // Explicit "project" scope hits the same single dir.
    writeOvr();
    expect(deleteWorkflow(tmp, "ovr", "project")).toEqual({ ok: true });
    expect(existsSync(file)).toBe(false);
    // Explicit "global" scope too (global path === override dir).
    writeOvr();
    expect(deleteWorkflow(tmp, "ovr", "global")).toEqual({ ok: true });
    expect(existsSync(file)).toBe(false);
    // File absent → not found.
    expect(deleteWorkflow(tmp, "ovr", "global")).toEqual({
      ok: false,
      error: "not found",
    });
  });

  it("scope 'global' deletes only the global file when a project file also exists", () => {
    isolatedScopes(({ gDir, pDir, proj }) => {
      writeFileSync(
        join(pDir, "delscope.json"),
        JSON.stringify(baseDoc({ name: "delscope" })),
      );
      writeFileSync(
        join(gDir, "delscope.json"),
        JSON.stringify(baseDoc({ name: "delscope" })),
      );
      expect(deleteWorkflow(proj, "delscope", "global").ok).toBe(true);
      // Only the global file was removed — the project override survives.
      expect(existsSync(join(gDir, "delscope.json"))).toBe(false);
      expect(existsSync(join(pDir, "delscope.json"))).toBe(true);
      // scope 'project' is the mirror image.
      expect(deleteWorkflow(proj, "delscope", "project").ok).toBe(true);
      expect(existsSync(join(pDir, "delscope.json"))).toBe(false);
      expect(deleteWorkflow(proj, "delscope", "global")).toEqual({
        ok: false,
        error: "not found",
      });
    });
  });

  it("default (2-arg) delete is unchanged: project wins, else global, else not found", () => {
    isolatedScopes(({ gDir, pDir, proj }) => {
      // Project file present in both scopes → the project one is deleted
      // and the global one is untouched.
      writeFileSync(
        join(pDir, "both.json"),
        JSON.stringify(baseDoc({ name: "both" })),
      );
      writeFileSync(
        join(gDir, "both.json"),
        JSON.stringify(baseDoc({ name: "both" })),
      );
      expect(deleteWorkflow(proj, "both").ok).toBe(true);
      expect(existsSync(join(pDir, "both.json"))).toBe(false);
      expect(existsSync(join(gDir, "both.json"))).toBe(true);
      // Global-only name → the global file is deleted.
      writeFileSync(
        join(gDir, "gonly.json"),
        JSON.stringify(baseDoc({ name: "gonly" })),
      );
      expect(deleteWorkflow(proj, "gonly").ok).toBe(true);
      expect(existsSync(join(gDir, "gonly.json"))).toBe(false);
      // Neither scope has it → not found.
      expect(deleteWorkflow(proj, "ghost")).toEqual({
        ok: false,
        error: "not found",
      });
    });
  });

  it("rejects saving an invalid name", () => {
    const r = saveWorkflow(tmp, { ...baseDoc(), name: "Bad" });
    expect(r.ok).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Bundled storage: package fallback, precedence, and read-only writes
// ---------------------------------------------------------------------------

describe("bundled storage", () => {
  function useBundledDir() {
    const dir = join(tmp, "bundled");
    mkdirSync(dir, { recursive: true });
    process.env.LITTLE_CODER_BUNDLED_WORKFLOWS_DIR = dir;
    return dir;
  }

  it("uses the bundled env dir and the package-relative fallback", () => {
    const proj = join(tmp, "proj");
    const configured = join(tmp, "configured-bundled");
    process.env.LITTLE_CODER_BUNDLED_WORKFLOWS_DIR = configured;
    expect(workflowsDirs(proj).bundled).toBe(configured);

    const prevPkgRoot = process.env.LITTLE_CODER_PKG_ROOT;
    const pkgRoot = join(tmp, "pkg-root");
    const fallback = join(pkgRoot, ".pi", "workflows");
    mkdirSync(fallback, { recursive: true });
    process.env.LITTLE_CODER_PKG_ROOT = pkgRoot;
    delete process.env.LITTLE_CODER_BUNDLED_WORKFLOWS_DIR;
    try {
      expect(workflowsDirs(proj).bundled).toBe(fallback);
    } finally {
      if (prevPkgRoot === undefined) delete process.env.LITTLE_CODER_PKG_ROOT;
      else process.env.LITTLE_CODER_PKG_ROOT = prevPkgRoot;
    }
  });

  it("keeps LITTLE_CODER_WORKFLOWS_DIR an outright single-dir override", () => {
    const proj = join(tmp, "proj");
    const override = join(tmp, "override");
    const bundled = useBundledDir();
    mkdirSync(override, { recursive: true });
    writeFileSync(
      join(override, "override-only.json"),
      JSON.stringify(baseDoc({ name: "override-only" })),
    );
    writeFileSync(
      join(bundled, "bundled-only.json"),
      JSON.stringify(baseDoc({ name: "bundled-only" })),
    );
    process.env.LITTLE_CODER_WORKFLOWS_DIR = override;

    const dirs = workflowsDirs(proj);
    expect(dirs.project).toBe(override);
    expect(dirs.global).toBe(override);
    expect(dirs.bundled).toBeNull();
    expect(loadWorkflow(proj, "bundled-only")).toBeNull();
    expect(workflowScope(proj, "bundled-only")).toBeNull();
    expect(loadWorkflowWithScope(proj, "bundled-only")).toBeNull();
    expect(listWorkflows(proj)).toEqual([
      { name: "override-only", scope: "project" },
    ]);
  });

  it("resolves and lists project → global → bundled consistently", () => {
    isolatedScopes(({ gDir, pDir, proj }) => {
      const bDir = useBundledDir();
      const name = "precedence";
      const project = baseDoc({ name, description: "project" });
      const global = baseDoc({ name, description: "global" });
      const bundled = baseDoc({ name, description: "bundled" });
      writeFileSync(join(pDir, `${name}.json`), JSON.stringify(project));
      writeFileSync(join(gDir, `${name}.json`), JSON.stringify(global));
      writeFileSync(join(bDir, `${name}.json`), JSON.stringify(bundled));

      /**
       * @param {import("./workflow-def.mjs").WorkflowScope} scope
       * @param {WorkflowDoc} doc
       */
      const expectResolution = (scope, doc) => {
        expect(loadWorkflow(proj, name)).toEqual(doc);
        expect(workflowScope(proj, name)).toBe(scope);
        expect(loadWorkflowWithScope(proj, name)).toEqual({
          name,
          scope,
          doc,
        });
        expect(listWorkflows(proj)).toEqual([{ name, scope }]);
        expect(listWorkflowsWithDocs(proj)).toEqual([{ name, scope, doc }]);
      };

      expectResolution("project", project);
      unlinkSync(join(pDir, `${name}.json`));
      expectResolution("global", global);
      unlinkSync(join(gDir, `${name}.json`));
      expectResolution("bundled", bundled);
    });
  });

  it("falls through malformed project and global files to bundled", () => {
    isolatedScopes(({ gDir, pDir, proj }) => {
      const bDir = useBundledDir();
      const name = "broken-everywhere";
      const bundled = baseDoc({ name, description: "bundled" });
      writeFileSync(join(pDir, `${name}.json`), "{ not json");
      writeFileSync(join(gDir, `${name}.json`), "[1,2]");
      writeFileSync(join(bDir, `${name}.json`), JSON.stringify(bundled));

      expect(loadWorkflow(proj, name)).toEqual(bundled);
      expect(workflowScope(proj, name)).toBe("bundled");
      expect(loadWorkflowWithScope(proj, name)).toEqual({
        name,
        scope: "bundled",
        doc: bundled,
      });
      expect(listWorkflowsWithDocs(proj)).toEqual([
        { name, scope: "bundled", doc: bundled },
      ]);
    });
  });

  it("never saves or deletes bundled and retains explicit writable scopes", () => {
    isolatedScopes(({ gDir, pDir, proj }) => {
      const bDir = useBundledDir();
      const name = "readonly";
      const bundled = baseDoc({ name, description: "bundled" });
      const project = baseDoc({ name, description: "project" });
      const global = baseDoc({ name, description: "global" });
      const bundledPath = join(bDir, `${name}.json`);
      writeFileSync(bundledPath, JSON.stringify(bundled));

      const saved = saveWorkflow(proj, project, "bundled");
      expect(saved).toEqual({ ok: true, path: join(pDir, `${name}.json`) });
      expect(JSON.parse(readFileSync(bundledPath, "utf8"))).toEqual(bundled);
      expect(loadWorkflow(proj, name)).toEqual(project);

      // Explicit bundled deletion and the default writable-scope walk both
      // leave the package file untouched.
      expect(deleteWorkflow(proj, name, "bundled")).toEqual({
        ok: false,
        error: "not found",
      });
      expect(existsSync(bundledPath)).toBe(true);
      expect(deleteWorkflow(proj, name)).toEqual({ ok: true });
      expect(existsSync(join(pDir, `${name}.json`))).toBe(false);
      expect(existsSync(bundledPath)).toBe(true);
      expect(deleteWorkflow(proj, name)).toEqual({
        ok: false,
        error: "not found",
      });

      // Explicit project/global deletion still targets only that scope.
      writeFileSync(join(pDir, `${name}.json`), JSON.stringify(project));
      writeFileSync(join(gDir, `${name}.json`), JSON.stringify(global));
      expect(deleteWorkflow(proj, name, "global")).toEqual({ ok: true });
      expect(existsSync(join(pDir, `${name}.json`))).toBe(true);
      expect(existsSync(bundledPath)).toBe(true);
      expect(deleteWorkflow(proj, name, "project")).toEqual({ ok: true });
      expect(existsSync(bundledPath)).toBe(true);
    });
  });

  it("refuses writes through a symlinked project workflows directory", () => {
    isolatedScopes(({ pDir, proj }) => {
      const bDir = useBundledDir();
      const name = "symlinked-readonly";
      const bundled = baseDoc({ name, description: "bundled" });
      writeFileSync(join(bDir, `${name}.json`), JSON.stringify(bundled));
      rmSync(pDir, { recursive: true, force: true });
      symlinkSync(bDir, pDir, "dir");

      const saved = saveWorkflow(proj, baseDoc({ name }), "project");
      expect(saved).toMatchObject({
        ok: false,
        error: expect.stringMatching(/read-only/),
      });
      expect(
        JSON.parse(readFileSync(join(bDir, `${name}.json`), "utf8")),
      ).toEqual(bundled);
      expect(deleteWorkflow(proj, name, "project")).toEqual({
        ok: false,
        error: "not found",
      });
      expect(existsSync(join(bDir, `${name}.json`))).toBe(true);
    });
  });

  it("rejects project and global storage roots symlinked outside their boundaries", () => {
    isolatedScopes(({ gDir, pDir, proj }) => {
      const outsideProject = join(tmp, "outside-project-storage");
      const outsideGlobal = join(tmp, "outside-global-storage");
      mkdirSync(outsideProject, { recursive: true });
      mkdirSync(outsideGlobal, { recursive: true });
      rmSync(pDir, { recursive: true, force: true });
      rmSync(gDir, { recursive: true, force: true });
      symlinkSync(outsideProject, pDir, "dir");
      symlinkSync(outsideGlobal, gDir, "dir");

      const projectSave = saveWorkflow(proj, baseDoc({ name: "outside-p" }));
      const globalSave = saveWorkflow(
        proj,
        baseDoc({ name: "outside-g" }),
        "global",
      );
      expect(projectSave.ok).toBe(false);
      expect(globalSave.ok).toBe(false);
      expect(existsSync(join(outsideProject, "outside-p.json"))).toBe(false);
      expect(existsSync(join(outsideGlobal, "outside-g.json"))).toBe(false);
      expect(deleteWorkflow(proj, "outside-p", "project").ok).toBe(false);
      expect(deleteWorkflow(proj, "outside-g", "global").ok).toBe(false);
    });
  });

  it("rejects a missing storage root below an escaping symlinked ancestor", () => {
    isolatedScopes(({ proj }) => {
      const outside = join(tmp, "outside-missing-root");
      mkdirSync(outside, { recursive: true });
      const littleCoder = join(proj, ".little-coder");
      rmSync(littleCoder, { recursive: true, force: true });
      symlinkSync(outside, littleCoder, "dir");
      const result = saveWorkflow(proj, baseDoc({ name: "missing-root" }));
      expect(result.ok).toBe(false);
      expect(existsSync(join(outside, "workflows"))).toBe(false);
      expect(deleteWorkflow(proj, "missing-root", "project").ok).toBe(false);
    });
  });

  it("rejects a missing root replaced before the atomic write", () => {
    isolatedScopes(({ pDir, proj }) => {
      const outside = join(tmp, "outside-replaced-root");
      mkdirSync(outside, { recursive: true });
      rmSync(pDir, { recursive: true, force: true });
      const doc = baseDoc({ name: "root-race" });
      let nameReads = 0;
      Object.defineProperty(doc, "name", {
        enumerable: true,
        get() {
          nameReads += 1;
          // The fifth read is the canonical destination construction, after
          // storageRootSnapshot captured the missing project root.
          if (nameReads === 5) symlinkSync(outside, pDir, "dir");
          return "root-race";
        },
      });
      expect(saveWorkflow(proj, doc, "project").ok).toBe(false);
      expect(existsSync(join(outside, "root-race.json"))).toBe(false);
    });
  });

  it("rejects dangling and hard-linked workflow destinations without deleting aliases", () => {
    isolatedScopes(({ pDir, proj }) => {
      const name = "alias-safety";
      const path = join(pDir, `${name}.json`);
      const other = join(tmp, "alias-other.json");
      writeFileSync(other, "precious");
      linkSync(other, path);
      expect(saveWorkflow(proj, baseDoc({ name })).ok).toBe(false);
      expect(deleteWorkflow(proj, name, "project").ok).toBe(false);
      expect(readFileSync(other, "utf8")).toBe("precious");

      unlinkSync(path);
      symlinkSync(join(tmp, "missing-target"), path);
      expect(saveWorkflow(proj, baseDoc({ name })).ok).toBe(false);
      expect(lstatSync(path).isSymbolicLink()).toBe(true);
      expect(deleteWorkflow(proj, name, "project").ok).toBe(false);
      expect(lstatSync(path).isSymbolicLink()).toBe(true);
    });
  });

  it("protects bundled files reached through file symlinks and hard links", () => {
    isolatedScopes(({ pDir, proj }) => {
      const bDir = useBundledDir();
      const name = "bundled-alias";
      const bundledPath = join(bDir, `${name}.json`);
      const projectPath = join(pDir, `${name}.json`);
      writeFileSync(bundledPath, JSON.stringify(baseDoc({ name })));
      symlinkSync(bundledPath, projectPath);
      expect(saveWorkflow(proj, baseDoc({ name })).ok).toBe(false);
      expect(deleteWorkflow(proj, name, "project")).toEqual({
        ok: false,
        error: "not found",
      });
      unlinkSync(projectPath);
      linkSync(bundledPath, projectPath);
      expect(saveWorkflow(proj, baseDoc({ name })).ok).toBe(false);
      expect(deleteWorkflow(proj, name, "project")).toEqual({
        ok: false,
        error: "not found",
      });
      expect(existsSync(bundledPath)).toBe(true);
    });
  });

  it("loads the bundled deep-plan workflow with its corrected output", () => {
    const prevHome = process.env.HOME;
    const prevPkgRoot = process.env.LITTLE_CODER_PKG_ROOT;
    process.env.HOME = join(tmp, "home");
    delete process.env.LITTLE_CODER_PKG_ROOT;
    delete process.env.LITTLE_CODER_BUNDLED_WORKFLOWS_DIR;
    try {
      const doc = /** @type {any} */ (loadWorkflow(tmp, "deep-plan"));
      expect(doc?.name).toBe("deep-plan");
      expect(validateWorkflow(doc).ok).toBe(true);
      expect(doc.nodes.spec.path).toBe("plans/deep-plan.md");
      expect(doc.nodes.announce.message).toContain("deep-plan: spec written");
      expect(doc.nodes.announce.message).not.toContain("deep-plan-lite");
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevPkgRoot === undefined) delete process.env.LITTLE_CODER_PKG_ROOT;
      else process.env.LITTLE_CODER_PKG_ROOT = prevPkgRoot;
    }
  });
});

// ---------------------------------------------------------------------------
// Global agent-control storage aliases
// ---------------------------------------------------------------------------

describe("agent-control storage aliases", () => {
  const controlNames = ["settings", "trust"];

  /** @param {(context: ControlContext) => void} body */
  function withControls(body) {
    isolatedScopes(({ proj, gDir, pDir }) => {
      const home = join(tmp, "home");
      const agentDir = join(home, ".pi", "agent");
      const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
      process.env.PI_CODING_AGENT_DIR = agentDir;
      mkdirSync(agentDir, { recursive: true });
      for (const name of controlNames) {
        writeFileSync(
          join(agentDir, `${name}.json`),
          JSON.stringify({ preserved: name }),
        );
      }
      try {
        body({ agentDir, proj, gDir, pDir, home });
      } finally {
        if (previousAgentDir === undefined) {
          delete process.env.PI_CODING_AGENT_DIR;
        } else {
          process.env.PI_CODING_AGENT_DIR = previousAgentDir;
        }
      }
    });
  }

  /**
   * @param {Pick<ControlContext, "agentDir" | "proj">} context
   * @param {string} name
   * @param {import("./workflow-def.mjs").WorkflowScope} scope
   */
  function expectRejected({ agentDir, proj }, name, scope) {
    const control = join(agentDir, `${name}.json`);
    const before = readFileSync(control, "utf8");
    const saved = saveWorkflow(proj, baseDoc({ name }), scope);
    const afterSave = readFileSync(control, "utf8");
    // Restore the sentinel so delete is exercised independently even when
    // save incorrectly overwrote the agent-control file.
    writeFileSync(control, before);
    const deleted = deleteWorkflow(proj, name, scope);
    expect(saved.ok).toBe(false);
    expect(afterSave).toBe(before);
    expect(deleted.ok).toBe(false);
    expect(readFileSync(control, "utf8")).toBe(before);
  }

  /**
   * Hold a real control lock and prove it can be released and reacquired.
   * @param {string} name
   * @param {(context: ControlLockContext) => void} body
   */
  function withControlLock(name, body) {
    withControls((context) => {
      const control = join(context.agentDir, `${name}.json`);
      const lockDir = `${control}.lock`;
      const options = { realpath: false, lockfilePath: lockDir };
      const release = lockfile.lockSync(control, options);
      try {
        body({ ...context, control, lockDir });
      } finally {
        try {
          // Remove only workflow artifacts created by the operation. The lock
          // sidecar itself stays in place until proper-lockfile releases it.
          if (existsSync(lockDir)) {
            for (const entry of readdirSync(lockDir)) {
              rmSync(join(lockDir, entry), {
                recursive: true,
                force: true,
              });
            }
          }
        } finally {
          release();
        }
      }
      expect(existsSync(lockDir)).toBe(false);
      const reacquire = lockfile.lockSync(control, options);
      reacquire();
    });
  }

  /**
   * Exercise save and delete independently against one lock descendant.
   * @param {Pick<ControlContext, "proj">} context
   * @param {string} lockDir
   * @param {string} name
   * @param {import("./workflow-def.mjs").WorkflowScope} scope
   */
  function expectLockSidecarRejected({ proj }, lockDir, name, scope) {
    const path = join(lockDir, `${name}.json`);
    const saved = saveWorkflow(proj, baseDoc({ name }), scope);
    const saveCreated = existsSync(path);

    // Delete must be exercised even if save incorrectly created the file.
    const sentinel = JSON.stringify(
      baseDoc({ name, description: "lock-sidecar sentinel" }),
    );
    writeFileSync(path, sentinel);
    const deleted = deleteWorkflow(proj, name, scope);
    const afterDelete = existsSync(path) ? readFileSync(path, "utf8") : null;

    expect(saved).toEqual({
      ok: false,
      error: "global agent-control files are read-only",
    });
    expect(saveCreated).toBe(false);
    expect(deleted).toEqual({ ok: false, error: "not found" });
    expect(afterDelete).toBe(sentinel);
  }

  for (const name of controlNames) {
    it(`rejects ${name}.json save/delete through a direct override root`, () => {
      withControls((context) => {
        process.env.LITTLE_CODER_WORKFLOWS_DIR = context.agentDir;
        expectRejected(context, name, "project");
      });
    });

    it(`rejects ${name}.json save/delete through a symlinked global root`, () => {
      withControls(({ agentDir, proj, gDir }) => {
        rmSync(gDir, { recursive: true, force: true });
        symlinkSync(agentDir, gDir, "dir");
        expectRejected({ agentDir, proj }, name, "global");
      });
    });

    it(`rejects ${name}.json save/delete through a symlinked override ancestor`, () => {
      withControls(({ agentDir, proj, home }) => {
        // The final root is a real directory after following this ancestor
        // link, so the override's final-root symlink refusal cannot hide the
        // canonical agent-directory alias.
        const piAlias = join(home, "pi-alias");
        symlinkSync(join(home, ".pi"), piAlias, "dir");
        process.env.LITTLE_CODER_WORKFLOWS_DIR = join(piAlias, "agent");
        expectRejected({ agentDir, proj }, name, "project");
      });
    });

    it(`rejects ${name}.json save/delete through a symlinked workflow file`, () => {
      withControls(({ agentDir, proj, pDir }) => {
        const alias = join(pDir, `${name}.json`);
        symlinkSync(join(agentDir, `${name}.json`), alias);
        expectRejected({ agentDir, proj }, name, "project");
        expect(lstatSync(alias).isSymbolicLink()).toBe(true);
      });
    });

    it(`preserves ${name}.json.lock across save/delete through a direct override root`, () => {
      withControlLock(name, (context) => {
        process.env.LITTLE_CODER_WORKFLOWS_DIR = context.lockDir;
        expectLockSidecarRejected(
          context,
          context.lockDir,
          "lock-direct",
          "project",
        );
      });
    });

    it(`preserves ${name}.json.lock across save/delete through a symlinked global root`, () => {
      withControlLock(name, ({ proj, gDir, lockDir }) => {
        rmSync(gDir, { recursive: true, force: true });
        symlinkSync(lockDir, gDir, "dir");
        expectLockSidecarRejected({ proj }, lockDir, "lock-global", "global");
      });
    });

    it(`preserves ${name}.json.lock across save/delete through a symlinked override root`, () => {
      withControlLock(name, ({ proj, home, lockDir }) => {
        const alias = join(home, "lock-override");
        symlinkSync(lockDir, alias, "dir");
        process.env.LITTLE_CODER_WORKFLOWS_DIR = alias;
        expectLockSidecarRejected(
          { proj },
          lockDir,
          "lock-override",
          "project",
        );
      });
    });

    it(`preserves ${name}.json.lock across save/delete through a symlinked workflow file`, () => {
      withControlLock(name, ({ proj, pDir, lockDir }) => {
        const alias = join(pDir, "lock-file.json");
        symlinkSync(join(lockDir, "lock-file.json"), alias);
        expectLockSidecarRejected({ proj }, lockDir, "lock-file", "project");
        expect(lstatSync(alias).isSymbolicLink()).toBe(true);
      });
    });

    it(`allows ${name} workflow JSON in an ordinary override root`, () => {
      withControls(({ agentDir, proj }) => {
        const ordinary = join(tmp, `ordinary-${name}`);
        mkdirSync(ordinary, { recursive: true });
        process.env.LITTLE_CODER_WORKFLOWS_DIR = ordinary;
        const control = join(agentDir, `${name}.json`);
        const before = readFileSync(control, "utf8");
        expect(saveWorkflow(proj, baseDoc({ name })).ok).toBe(true);
        expect(existsSync(join(ordinary, `${name}.json`))).toBe(true);
        expect(deleteWorkflow(proj, name).ok).toBe(true);
        expect(existsSync(join(ordinary, `${name}.json`))).toBe(false);
        expect(readFileSync(control, "utf8")).toBe(before);
      });
    });
  }

  it("allows workflow JSON in lock-sidecar-prefixed sibling directories", () => {
    withControls(({ agentDir, proj }) => {
      for (const name of controlNames) {
        const ordinary = join(agentDir, `${name}.json.lock-workflows`);
        mkdirSync(ordinary, { recursive: true });
        process.env.LITTLE_CODER_WORKFLOWS_DIR = ordinary;
        const workflowName = `ordinary-${name}`;
        expect(saveWorkflow(proj, baseDoc({ name: workflowName })).ok).toBe(
          true,
        );
        expect(existsSync(join(ordinary, `${workflowName}.json`))).toBe(true);
        expect(deleteWorkflow(proj, workflowName).ok).toBe(true);
        expect(existsSync(join(ordinary, `${workflowName}.json`))).toBe(false);
      }
    });
  });
});

// ---------------------------------------------------------------------------
// Starter templates + palette
// ---------------------------------------------------------------------------

describe("starter templates", () => {
  it("split-review passes validation", () => {
    expect(validateWorkflow(splitReviewTemplate()).ok).toBe(true);
  });
  it("plan-dual-review-final passes validation (with a merge node)", () => {
    expect(validateWorkflow(planDualReviewFinalTemplate()).ok).toBe(true);
  });
  it("triage passes validation (switch + labeled edges)", () => {
    expect(validateWorkflow(triageTemplate()).ok).toBe(true);
  });
  it("deep-plan-lite passes validation (write_file + notify tail on a real graph)", () => {
    expect(validateWorkflow(deepPlanLiteTemplate()).ok).toBe(true);
  });
  it("starterTemplates() returns all four and they validate", () => {
    const t = starterTemplates();
    expect(Object.keys(t).sort()).toEqual([
      "deep-plan-lite",
      "plan-dual-review-final",
      "split-review",
      "triage",
    ]);
    for (const doc of Object.values(t)) {
      expect(validateWorkflow(doc).ok).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// Switch nodes + labeled edges
// ---------------------------------------------------------------------------

/** A minimal valid switch workflow for mutation helpers. */
function switchDoc(overrides = {}) {
  return {
    name: "sw",
    version: WORKFLOW_VERSION,
    nodes: {
      src: { type: "code", code: "(ctx) => 'v'" },
      sw: {
        type: "switch",
        input: "{{src}}",
        /** @type {Array<Record<string, unknown>>} */
        cases: [
          { label: "a", equals: "a" },
          { label: "rest", default: true },
        ],
      },
      outA: { type: "code", code: "(ctx) => 'A'" },
      outB: { type: "code", code: "(ctx) => 'B'" },
    },
    edges: [
      { from: "src", to: "sw", kind: "normal" },
      { from: "sw", to: "outA", kind: "normal", label: "a" },
      { from: "sw", to: "outB", kind: "normal", label: "rest" },
    ],
    ...overrides,
  };
}

describe("switch nodes + labeled edges", () => {
  it("accepts a valid switch (cases + matching labeled edges)", () => {
    expect(validateWorkflow(switchDoc()).ok).toBe(true);
  });

  it("switch requires a non-empty input template", () => {
    const doc = switchDoc();
    doc.nodes.sw.input = "";
    const r = unwrap(validateWorkflow(doc));
    expect(r.ok).toBe(false);
    expect(r.errors.join()).toContain('switch requires a non-empty "input"');
  });

  it("switch requires a non-empty cases array", () => {
    const doc = switchDoc();
    doc.nodes.sw.cases = [];
    const r = unwrap(validateWorkflow(doc));
    expect(r.ok).toBe(false);
    expect(r.errors.join()).toContain('switch requires a non-empty "cases"');
  });

  it.each([[{ label: "a" }], [{ label: "a", equals: "a", contains: "x" }]])(
    "case with %j fails (exactly one operator or default)",
    (c) => {
      const doc = switchDoc();
      doc.nodes.sw.cases[0] = c;
      const r = unwrap(validateWorkflow(doc));
      expect(r.ok).toBe(false);
      expect(r.errors.join()).toContain("needs exactly one operator");
    },
  );

  it("case with an invalid regex is a validation error", () => {
    const doc = switchDoc();
    doc.nodes.sw.cases[0] = { label: "a", matches: "[unclosed" };
    const r = unwrap(validateWorkflow(doc));
    expect(r.ok).toBe(false);
    expect(r.errors.join()).toContain("invalid regex");
  });

  it("a default case takes no operator", () => {
    const doc = switchDoc();
    doc.nodes.sw.cases[1] = { label: "rest", default: true, equals: "x" };
    const r = unwrap(validateWorkflow(doc));
    expect(r.ok).toBe(false);
    expect(r.errors.join()).toContain("a default case takes no operator");
  });

  it("'default' must be true when present", () => {
    const doc = switchDoc();
    doc.nodes.sw.cases[1] = { label: "rest", default: false };
    const r = unwrap(validateWorkflow(doc));
    expect(r.ok).toBe(false);
    expect(r.errors.join()).toContain('"default" must be true when present');
  });

  it("duplicate case labels are rejected", () => {
    const doc = switchDoc();
    doc.nodes.sw.cases[1] = { label: "a", default: true };
    const r = unwrap(validateWorkflow(doc));
    expect(r.ok).toBe(false);
    expect(r.errors.join()).toContain('duplicate case label "a"');
  });

  it("at most one default case", () => {
    const doc = switchDoc();
    doc.nodes.sw.cases[0] = { label: "a", default: true };
    const r = unwrap(validateWorkflow(doc));
    expect(r.ok).toBe(false);
    expect(r.errors.join()).toContain("at most one default case");
  });

  it("a switch needs at least two outgoing edges", () => {
    const doc = switchDoc();
    doc.edges = doc.edges.filter((e) => e.to !== "outB");
    doc.nodes.sw.cases = [
      { label: "a", equals: "a" },
      { label: "rest", default: true },
    ];
    const r = unwrap(validateWorkflow(doc));
    expect(r.ok).toBe(false);
    expect(r.errors.join()).toContain("at least two outgoing edges");
  });

  it("every non-default case label needs an outgoing edge", () => {
    const doc = switchDoc();
    doc.nodes.sw.cases = [
      { label: "a", equals: "a" },
      { label: "b", equals: "b" },
      { label: "rest", default: true },
    ];
    // Edges carry labels "a" and "rest" — case "b" has no outgoing edge.
    const r = unwrap(validateWorkflow(doc));
    expect(r.ok).toBe(false);
    expect(r.errors.join()).toContain("has no outgoing edge with that label");
  });

  it("switch outputs require a non-empty label", () => {
    const doc = switchDoc();
    doc.edges[1].label = "";
    const r = unwrap(validateWorkflow(doc));
    expect(r.ok).toBe(false);
    expect(r.errors.join()).toContain('requires a non-empty "label"');
  });

  it("duplicate edge labels on one switch are rejected", () => {
    const doc = switchDoc();
    doc.edges[2].label = "a";
    const r = unwrap(validateWorkflow(doc));
    expect(r.ok).toBe(false);
    expect(r.errors.join()).toContain('duplicate label "a"');
  });

  it("an edge label must match a case of its switch", () => {
    const doc = switchDoc();
    doc.edges[2].label = "nope";
    const r = unwrap(validateWorkflow(doc));
    expect(r.ok).toBe(false);
    expect(r.errors.join()).toContain("does not match any case");
  });

  it("only switch outputs may be labeled", () => {
    const doc = switchDoc();
    doc.edges[0].label = "x"; // src → sw (src is a code node)
    const r = unwrap(validateWorkflow(doc));
    expect(r.ok).toBe(false);
    expect(r.errors.join()).toContain(
      'only "switch" node outputs may have a label',
    );
  });

  it("a switch has no map outputs", () => {
    const doc = switchDoc();
    doc.edges[1] = { from: "sw", to: "outA", kind: "map", label: "a" };
    const r = unwrap(validateWorkflow(doc));
    expect(r.ok).toBe(false);
    expect(r.errors.join()).toContain('outgoing edges must be "normal"');
  });

  it("a switch never takes a map input", () => {
    const doc = switchDoc();
    doc.edges[0] = { from: "src", to: "sw", kind: "map" };
    const r = unwrap(validateWorkflow(doc));
    expect(r.ok).toBe(false);
    expect(r.errors.join()).toContain('cannot take a "map" input');
  });

  it("unknown refs in the switch input template are rejected", () => {
    const doc = switchDoc();
    doc.nodes.sw.input = "{{ghost}}";
    const r = unwrap(validateWorkflow(doc));
    expect(r.ok).toBe(false);
    expect(r.errors.join()).toContain("unknown template reference");
  });
});

// ---------------------------------------------------------------------------
// if nodes (authoring sugar for a two-label switch) + action nodes
// ---------------------------------------------------------------------------

/** `src` (code) → `f` (the node under test) → two code sinks, so an `if`'
 *  true/false labels have somewhere to go. */
/**
 * @param {WorkflowNode} nodeDef
 * @returns {WorkflowDoc}
 */
function branchDoc(nodeDef) {
  return {
    name: "if-doc",
    nodes: {
      src: { type: "code", code: "(ctx) => 'x'" },
      f: nodeDef,
      yes: { type: "code", code: "(ctx) => 'yes'" },
      no: { type: "code", code: "(ctx) => 'no'" },
    },
    edges: [
      { from: "src", to: "f" },
      { from: "f", to: "yes", label: "true" },
      { from: "f", to: "no", label: "false" },
    ],
  };
}

/**
 * @param {Record<string, any>} [extra]
 * @returns {WorkflowNode}
 */
const ifDef = (extra = {}) => ({ type: "if", input: "{{src}}", ...extra });

describe("desugarIf", () => {
  it("maps every predicate onto the true case, with false as the default", () => {
    for (const op of ["equals", "notEquals", "contains", "matches"]) {
      const out = unwrap(desugarIf(branchDoc(ifDef({ [op]: "v" }))));
      expect(out.nodes.f).toEqual({
        type: "switch",
        input: "{{src}}",
        cases: [
          { label: "true", [op]: "v" },
          { label: "false", default: true },
        ],
      });
    }
  });

  it('no predicate ⇒ truthiness (notEquals "" == non-empty)', () => {
    const out = unwrap(desugarIf(branchDoc(ifDef())));
    expect(out.nodes.f.cases[0]).toEqual({ label: "true", notEquals: "" });
  });

  it("leaves a switch-only doc byte-identical (same object, no copy)", () => {
    const doc = switchDoc();
    expect(desugarIf(doc)).toBe(doc);
  });

  it("is idempotent and never mutates its input", () => {
    const doc = branchDoc(ifDef({ equals: "x" }));
    const once = unwrap(desugarIf(doc));
    expect(desugarIf(once)).toBe(once);
    expect(doc.nodes.f).toEqual(ifDef({ equals: "x" })); // untouched
  });

  it("a doc whose input is not an object passes through", () => {
    for (const v of [null, 7, "x", []]) expect(desugarIf(v)).toBe(v);
  });
});

describe("if nodes (validator)", () => {
  it("accepts a well-formed if", () => {
    expect(validateWorkflow(branchDoc(ifDef())).ok).toBe(true);
  });

  it("reports the accepted form as an ordinary switch", () => {
    const r = unwrap(validateWorkflow(branchDoc(ifDef({ equals: "x" }))));
    expect(r.ok).toBe(true);
    expect(r.workflow.nodes.f.type).toBe("switch");
  });

  it("keeps the author's `if` in the caller's document (save-path contract)", () => {
    const doc = branchDoc(ifDef({ equals: "x" }));
    validateWorkflow(doc);
    expect(doc.nodes.f.type).toBe("if");
  });

  it("round-trips through disk: the FILE says if, the runner's copy says switch", () => {
    const branches = branchDoc(ifDef({ contains: "x" }));
    const doc = baseDoc({
      name: "if-round-trip",
      nodes: branches.nodes,
      edges: branches.edges,
    });
    expect(saveWorkflow(tmp, doc).ok).toBe(true);
    const loaded = /** @type {any} */ (loadWorkflow(tmp, "if-round-trip"));
    expect(loaded.nodes.f.type).toBe("if");
    const v = unwrap(validateWorkflow(loaded));
    expect(v.ok).toBe(true);
    expect(v.workflow.nodes.f.type).toBe("switch");
  });

  it.each([
    ["missing input", () => ({ type: "if" }), 'requires a non-empty "input"'],
    [
      "two predicates",
      () => ifDef({ equals: "a", contains: "b" }),
      "takes at most one predicate",
    ],
    [
      "non-string predicate",
      () => ifDef({ equals: 7 }),
      '"equals" must be a string',
    ],
    [
      "invalid regex predicate",
      () => ifDef({ matches: "[unclosed" }),
      "invalid regex",
    ],
    ["explicit cases", () => ifDef({ cases: [] }), '"cases" is implicit'],
  ])("rejects an if with %s", (_label, def, needle) => {
    const r = unwrap(validateWorkflow(branchDoc(def())));
    expect(r.ok).toBe(false);
    expect(r.errors.join()).toContain(needle);
  });

  it.each([
    [
      "an extra label",
      /** @param {WorkflowDoc} d */
      (d) => (d.edges[1].label = "yes"),
      'outgoing edge label "yes" must be "true" or "false"',
    ],
    [
      "a duplicate label",
      /** @param {WorkflowDoc} d */
      (d) => (d.edges[2].label = "true"),
      'duplicate "true" outgoing edge',
    ],
    [
      "a missing label",
      /** @param {WorkflowDoc} d */
      (d) => d.edges.splice(2, 1),
      'must have an outgoing edge labeled "false"',
    ],
    [
      "three outgoing edges",
      /** @param {WorkflowDoc} d */
      (d) => {
        d.nodes.extra = { type: "code", code: "(ctx) => 1" };
        d.edges.push({ from: "f", to: "extra", label: "true" });
      },
      "exactly two outgoing edges",
    ],
    [
      "a map input",
      /** @param {WorkflowDoc} d */
      (d) => (d.edges[0].kind = "map"),
      'cannot take a "map" input',
    ],
  ])("rejects an if with %s", (_label, mutate, needle) => {
    const doc = branchDoc(ifDef());
    mutate(doc);
    const r = unwrap(validateWorkflow(doc));
    expect(r.ok).toBe(false);
    expect(r.errors.join()).toContain(needle);
  });

  it("phrases an if's errors with the word if, never switch", () => {
    const doc = branchDoc({ type: "if" });
    doc.edges.splice(2, 1);
    const r = unwrap(validateWorkflow(doc));
    expect(r.ok).toBe(false);
    expect(r.errors.join()).not.toMatch(/switch/);
  });

  it("checks the if's input template for unknown refs", () => {
    const r = unwrap(
      validateWorkflow(branchDoc(ifDef({ input: "{{ghost}}" }))),
    );
    expect(r.ok).toBe(false);
    expect(r.errors.join()).toContain("unknown template reference");
  });
});

describe("action nodes (validator)", () => {
  /**
   * @param {WorkflowNode} def
   * @param {WorkflowEdge[]} [extraEdges]
   * @returns {WorkflowDoc}
   */
  const act = (def, extraEdges = []) => ({
    name: "act",
    nodes: {
      src: { type: "code", code: "(ctx) => 'x'" },
      a: def,
    },
    edges: [{ from: "src", to: "a" }, ...extraEdges],
  });

  it("accepts each variant", () => {
    expect(
      validateWorkflow(
        act({ type: "action", action: "notify", message: "hi {{src}}" }),
      ).ok,
    ).toBe(true);
    expect(
      validateWorkflow(
        act({
          type: "action",
          action: "write_file",
          path: "out.md",
          content: "{{src}}",
        }),
      ).ok,
    ).toBe(true);
    expect(
      validateWorkflow(
        act({ type: "action", action: "plan_phase", op: "enter" }),
      ).ok,
    ).toBe(true);
    expect(
      validateWorkflow(
        act({ type: "action", action: "plan_phase", op: "exit" }),
      ).ok,
    ).toBe(true);
  });

  it("rejects an unknown action", () => {
    const r = unwrap(validateWorkflow(act({ type: "action", action: "nope" })));
    expect(r.ok).toBe(false);
    expect(r.errors.join()).toContain("notify | write_file | plan_phase");
  });

  it.each([
    [
      "notify without a message",
      { type: "action", action: "notify" },
      'requires a non-empty "message"',
    ],
    [
      "notify with an empty message",
      { type: "action", action: "notify", message: "" },
      'requires a non-empty "message"',
    ],
    [
      "write_file without content",
      { type: "action", action: "write_file", path: "a" },
      'requires a string "content"',
    ],
    [
      "write_file with a non-string path",
      { type: "action", action: "write_file", path: 7, content: "" },
      'requires a string "path"',
    ],
    [
      "plan_phase without op",
      { type: "action", action: "plan_phase" },
      'requires "op"',
    ],
    [
      "plan_phase with a bad op",
      { type: "action", action: "plan_phase", op: "maybe" },
      'requires "op"',
    ],
  ])("rejects %s", (_label, def, needle) => {
    const r = unwrap(validateWorkflow(act(def)));
    expect(r.ok).toBe(false);
    expect(r.errors.join()).toContain(needle);
  });

  it("an EMPTY write_file path is a runtime problem, not a validation error", () => {
    expect(
      validateWorkflow(
        act({ type: "action", action: "write_file", path: "", content: "x" }),
      ).ok,
    ).toBe(true);
  });

  it("an escaping write_file path validates (the runtime owns the cwd check)", () => {
    expect(
      validateWorkflow(
        act({
          type: "action",
          action: "write_file",
          path: "../escape.md",
          content: "x",
        }),
      ).ok,
    ).toBe(true);
  });

  it("checks unknown refs in message and content", () => {
    const r1 = unwrap(
      validateWorkflow(
        act({ type: "action", action: "notify", message: "{{ghost}}" }),
      ),
    );
    expect(r1.errors.join()).toContain("unknown template reference");
    const r2 = unwrap(
      validateWorkflow(
        act({
          type: "action",
          action: "write_file",
          path: "a.md",
          content: "{{ghost}}",
        }),
      ),
    );
    expect(r2.errors.join()).toContain("unknown template reference");
  });

  it("allows the map refs in a map-target action's template", () => {
    const doc = {
      name: "act-map",
      nodes: {
        src: { type: "split", input: "code1", delimiter: "," },
        code1: { type: "code", code: "(ctx) => ['a','b']" },
        a: {
          type: "action",
          action: "notify",
          message: "{{item}} {{index}}/{{count}}",
        },
      },
      edges: [
        { from: "code1", to: "src" },
        { from: "src", to: "a", kind: "map" },
      ],
    };
    expect(validateWorkflow(doc).ok).toBe(true);
  });

  it("write_file.path is NOT a template field (no refs checked)", () => {
    expect(
      validateWorkflow(
        act({
          type: "action",
          action: "write_file",
          path: "{{ghost}}.md",
          content: "x",
        }),
      ).ok,
    ).toBe(true);
  });
});

describe("codeSnippetPalette", () => {
  it("returns a non-empty palette with the expected shape", () => {
    const p = codeSnippetPalette();
    expect(p.length).toBeGreaterThan(0);
    for (const s of p) {
      expect(typeof s.id).toBe("string");
      expect(typeof s.label).toBe("string");
      expect(typeof s.code).toBe("string");
      // Each snippet must parse as a JS function expression.
      expect(() => new Function(`return (${s.code})`)).not.toThrow();
    }
  });
});

// ---------------------------------------------------------------------------
// Run-arg parsing (single-arg inline shorthand)
// ---------------------------------------------------------------------------

describe("parseWorkflowArgs", () => {
  it("returns an empty args object for empty / whitespace / undefined input", () => {
    expect(parseWorkflowArgs("")).toEqual({ args: {} });
    expect(parseWorkflowArgs("   ")).toEqual({ args: {} });
    expect(parseWorkflowArgs(undefined)).toEqual({ args: {} });
    expect(parseWorkflowArgs(null)).toEqual({ args: {} });
    // No error field on the success shape.
    expect("error" in parseWorkflowArgs("")).toBe(false);
  });

  it("JSON-parses a trailing object (existing behavior)", () => {
    expect(parseWorkflowArgs('{"q":"x"}', ["q"])).toEqual({
      args: { q: "x" },
    });
    expect(parseWorkflowArgs(' { "a": 1, "b": true } ', [])).toEqual({
      args: { a: "1", b: "true" },
    });
  });

  it("keeps a clear error for malformed JSON / non-object JSON", () => {
    expect(parseWorkflowArgs("{bad").error).toMatch(/invalid JSON/);
    expect(parseWorkflowArgs("[1,2]").error).toMatch(/JSON object/);
    // A bare scalar with no declared args is the no-arguments error.
    expect(parseWorkflowArgs("42").error).toMatch(/no arguments/);
  });

  it("hoists a raw string into the single declared arg (NOT JSON-parsed)", () => {
    expect(parseWorkflowArgs("hello - world", ["msg"])).toEqual({
      args: { msg: "hello - world" },
    });
    // A raw JSON-looking string that is not a valid object stays raw.
    expect(parseWorkflowArgs("{not json", ["msg"]).args).toEqual({});
    expect(parseWorkflowArgs("{not json", ["msg"]).error).toMatch(
      /invalid JSON/,
    );
    // Leading/trailing whitespace is trimmed off the hoisted value.
    expect(parseWorkflowArgs("  padded  ", ["msg"])).toEqual({
      args: { msg: "padded" },
    });
  });

  it("prefers the JSON path when the single arg's raw text starts with {", () => {
    expect(parseWorkflowArgs('{"msg":"json wins"}', ["msg"])).toEqual({
      args: { msg: "json wins" },
    });
  });

  it("errors with the declared arg names + JSON form for multiple args", () => {
    const r = parseWorkflowArgs("bare text", ["q", "n"]);
    expect(r.args).toEqual({});
    expect(r.error).toContain("q");
    expect(r.error).toContain("n");
    expect(r.error).toMatch(/JSON object/);
    // Even when the first declared arg matches the text — it is ambiguous.
    const r2 = parseWorkflowArgs("q", ["q", "n"]);
    expect(r2.error).toContain("q");
  });

  it("errors when no args are declared and raw text is passed", () => {
    const r = parseWorkflowArgs("extra", []);
    expect(r.args).toEqual({});
    expect(r.error).toMatch(/no arguments/);
  });

  it("is robust to null argNames (defensive — the default only applies to undefined)", () => {
    expect(parseWorkflowArgs("v", null).error).toMatch(/no arguments/);
  });

  it("preserves a valid __proto__ JSON argument key", () => {
    const result = parseWorkflowArgs('{"__proto__":"safe","constructor":2}');
    expect(Object.keys(result.args)).toEqual(["__proto__", "constructor"]);
    expect(Object.prototype.hasOwnProperty.call(result.args, "__proto__")).toBe(
      true,
    );
    expect(result.args.__proto__).toBe("safe");
    expect(result.args.constructor).toBe("2");
    expect(Object.getPrototypeOf(result.args)).toBe(null);
  });
});

// ---------------------------------------------------------------------------
// Registration bindings + per-arg description (validator)
// ---------------------------------------------------------------------------

describe("validator: registration bindings", () => {
  it("accepts valid command / tool / toolDescription fields", () => {
    const doc = baseDoc({
      command: "my-cmd",
      tool: "my_tool",
      toolDescription: "Runs the wf workflow.",
    });
    const r = validateWorkflow(doc);
    expect(r.ok).toBe(true);
  });

  it("rejects malformed command / tool names", () => {
    for (const bad of ["", "Upper", "-lead", "has space", "dot.name", 42]) {
      const r = validateWorkflow(baseDoc({ command: bad }));
      expect(r.ok).toBe(false);
      expect(unwrap(r).errors).toContainEqual(
        expect.stringMatching(/command must match/),
      );
    }
    const r = validateWorkflow(baseDoc({ tool: "BadName" }));
    expect(r.ok).toBe(false);
    expect(unwrap(r).errors).toContainEqual(
      expect.stringMatching(/tool must match/),
    );
  });

  it("requires a non-empty toolDescription when tool is set", () => {
    const missing = validateWorkflow(baseDoc({ tool: "my_tool" }));
    expect(missing.ok).toBe(false);
    expect(unwrap(missing).errors).toContainEqual(
      expect.stringMatching(/toolDescription is required/),
    );
    const empty = validateWorkflow(
      baseDoc({ tool: "my_tool", toolDescription: "" }),
    );
    expect(empty.ok).toBe(false);
    expect(unwrap(empty).errors).toContainEqual(
      expect.stringMatching(/toolDescription is required/),
    );
  });

  it("rejects a non-string toolDescription", () => {
    const r = validateWorkflow(
      baseDoc({ tool: "my_tool", toolDescription: 7 }),
    );
    expect(r.ok).toBe(false);
    expect(unwrap(r).errors).toContainEqual(
      expect.stringMatching(/toolDescription must be a string/),
    );
  });

  it("accepts binding names longer than a workflow name (no length cap)", () => {
    const long = `x${"y".repeat(80)}`;
    const r = validateWorkflow(
      baseDoc({ command: long, tool: long, toolDescription: "d" }),
    );
    expect(r.ok).toBe(true);
    expect(WORKFLOW_BINDING_NAME_RE.test(long)).toBe(true);
  });
});

describe("validator: per-arg description", () => {
  it("accepts a string description on args entries", () => {
    const r = validateWorkflow(
      baseDoc({
        args: { q: { type: "string", description: "The query to run" } },
      }),
    );
    expect(r.ok).toBe(true);
  });

  it("rejects a non-string description", () => {
    const r = validateWorkflow(
      baseDoc({ args: { q: { type: "string", description: 42 } } }),
    );
    expect(r.ok).toBe(false);
    expect(unwrap(r).errors).toContainEqual(
      expect.stringMatching(/arg q: description must be a string/),
    );
  });
});

describe("workflow dictionaries preserve __proto__", () => {
  it("retains __proto__ arg and node keys through validation/desugaring", () => {
    const doc = JSON.parse(`{
      "name":"proto-dict",
      "version":1,
      "args":{"__proto__":{"type":"string"}},
      "nodes":{
        "__proto__":{"type":"code","code":"'yes'"},
        "route":{"type":"if","input":"{{__proto__}}"},
        "yes":{"type":"code","code":"1"},
        "no":{"type":"code","code":"0"}
      },
      "edges":[
        {"from":"__proto__","to":"route"},
        {"from":"route","to":"yes","label":"true"},
        {"from":"route","to":"no","label":"false"}
      ]
    }`);
    const result = validateWorkflow(doc);
    expect(result.ok).toBe(true);
    const workflow = unwrap(result).workflow;
    expect(
      Object.prototype.hasOwnProperty.call(workflow.args, "__proto__"),
    ).toBe(true);
    expect(
      Object.prototype.hasOwnProperty.call(workflow.nodes, "__proto__"),
    ).toBe(true);
    expect(workflow.nodes.__proto__.type).toBe("code");
    expect(workflow.nodes.route.type).toBe("switch");
    expect(Object.getPrototypeOf(workflow.nodes)).toBe(null);
  });
});

// ---------------------------------------------------------------------------
// saveWorkflow scope (register/unregister persist in place)
// ---------------------------------------------------------------------------

describe("saveWorkflow scope", () => {
  it("saves to the GLOBAL scope when requested (HOME override)", () => {
    const home = join(tmp, "home2");
    process.env.HOME = home;
    delete process.env.LITTLE_CODER_WORKFLOWS_DIR;
    const cwd = join(tmp, "proj2");
    const dir2 = workflowsDirs(cwd);
    const doc = baseDoc({ name: "glob" });
    const r = unwrap(saveWorkflow(cwd, doc, "global"));
    expect(r.ok).toBe(true);
    expect(r.path).toBe(join(dir2.global, "glob.json"));
    expect(existsSync(join(dir2.global, "glob.json"))).toBe(true);
    // ...and NOT in the project scope.
    expect(existsSync(join(dir2.project, "glob.json"))).toBe(false);
  });

  it("saves to the PROJECT scope by default (existing behavior)", () => {
    const cwd = join(tmp, "proj3");
    const dir2 = workflowsDirs(cwd);
    const r = unwrap(saveWorkflow(cwd, baseDoc()));
    expect(r.ok).toBe(true);
    expect(r.path).toBe(join(dir2.project, "wf.json"));
    expect(existsSync(join(dir2.project, "wf.json"))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// workflowScope (mirrors loadWorkflow's resolution exactly)
// ---------------------------------------------------------------------------

describe("workflowScope", () => {
  it("reports 'project' when the name exists in both scopes (project wins)", () => {
    const home = join(tmp, "home-scope");
    const proj = join(tmp, "proj-scope");
    const prevHome = process.env.HOME;
    process.env.HOME = home;
    try {
      const gDir = join(home, ".little-coder", "workflows");
      const pDir = join(proj, ".little-coder", "workflows");
      mkdirSync(gDir, { recursive: true });
      mkdirSync(pDir, { recursive: true });
      writeFileSync(
        join(gDir, "dup.json"),
        JSON.stringify(baseDoc({ name: "dup" })),
      );
      writeFileSync(
        join(pDir, "dup.json"),
        JSON.stringify(baseDoc({ name: "dup" })),
      );
      expect(workflowScope(proj, "dup")).toBe("project");
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
    }
  });

  it("reports 'global' when only the global scope has the name", () => {
    const home = join(tmp, "home-scope");
    const proj = join(tmp, "proj-scope");
    const prevHome = process.env.HOME;
    process.env.HOME = home;
    try {
      const gDir = join(home, ".little-coder", "workflows");
      mkdirSync(gDir, { recursive: true });
      writeFileSync(
        join(gDir, "onlyglobal.json"),
        JSON.stringify(baseDoc({ name: "onlyglobal" })),
      );
      expect(workflowScope(proj, "onlyglobal")).toBe("global");
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
    }
  });

  it("reports null when neither scope has the name", () => {
    const home = join(tmp, "home-scope");
    const proj = join(tmp, "proj-scope");
    const prevHome = process.env.HOME;
    process.env.HOME = home;
    try {
      expect(workflowScope(proj, "ghost")).toBeNull();
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
    }
  });

  it("falls through a MALFORMED project file to a valid global (like loadWorkflow)", () => {
    const home = join(tmp, "home-scope");
    const proj = join(tmp, "proj-scope");
    const prevHome = process.env.HOME;
    process.env.HOME = home;
    try {
      const gDir = join(home, ".little-coder", "workflows");
      const pDir = join(proj, ".little-coder", "workflows");
      mkdirSync(gDir, { recursive: true });
      mkdirSync(pDir, { recursive: true });
      writeFileSync(join(pDir, "broken.json"), "{ no");
      writeFileSync(
        join(gDir, "broken.json"),
        JSON.stringify(baseDoc({ name: "broken" })),
      );
      expect(workflowScope(proj, "broken")).toBe("global");
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
    }
  });

  it("a non-object project file falls through to the valid global (like loadWorkflow)", () => {
    const home = join(tmp, "home-scope");
    const proj = join(tmp, "proj-scope");
    const prevHome = process.env.HOME;
    process.env.HOME = home;
    try {
      const gDir = join(home, ".little-coder", "workflows");
      const pDir = join(proj, ".little-coder", "workflows");
      mkdirSync(gDir, { recursive: true });
      mkdirSync(pDir, { recursive: true });
      writeFileSync(join(pDir, "arr.json"), "[1,2]");
      writeFileSync(
        join(gDir, "arr.json"),
        JSON.stringify(baseDoc({ name: "arr", description: "global" })),
      );
      expect(workflowScope(proj, "arr")).toBe("global");
      expect(loadWorkflow(proj, "arr")?.description).toBe("global");
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
    }
  });

  it("under the LITTLE_CODER_WORKFLOWS_DIR override the single dir is 'project'", () => {
    process.env.LITTLE_CODER_WORKFLOWS_DIR = join(tmp, "override");
    const d = join(tmp, "override");
    mkdirSync(d, { recursive: true });
    // Absent → null (project===global, so there is no second scope to fall to).
    expect(workflowScope(tmp, "solo")).toBeNull();
    writeFileSync(
      join(d, "solo.json"),
      JSON.stringify(baseDoc({ name: "solo" })),
    );
    expect(workflowScope(tmp, "solo")).toBe("project");
  });
});

// ---------------------------------------------------------------------------
// Malformed / non-object project files do not shadow a loadable global
// ---------------------------------------------------------------------------

/**
 * Isolate the two storage scopes under tmp (HOME → temp dir, project →
 * temp cwd), create both scope dirs, hand them to `body`, and restore
 * HOME afterwards.
 */
/** @param {(context: ScopeContext) => void} body */
function isolatedScopes(body) {
  const home = join(tmp, "home");
  const proj = join(tmp, "proj");
  const prevHome = process.env.HOME;
  process.env.HOME = home;
  try {
    const gDir = join(home, ".little-coder", "workflows");
    const pDir = join(proj, ".little-coder", "workflows");
    mkdirSync(gDir, { recursive: true });
    mkdirSync(pDir, { recursive: true });
    body({ gDir, pDir, proj });
  } finally {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
  }
}

describe("malformed project files do not shadow a loadable global", () => {
  /** @param {string} name */
  const gDoc = (name) => baseDoc({ name, description: "global" });

  it("invalid-JSON project + valid global → the global doc is served", () => {
    isolatedScopes(({ gDir, pDir, proj }) => {
      writeFileSync(join(pDir, "sh.json"), "{ no");
      writeFileSync(join(gDir, "sh.json"), JSON.stringify(gDoc("sh")));
      expect(loadWorkflow(proj, "sh")).toEqual(gDoc("sh"));
      expect(workflowScope(proj, "sh")).toBe("global");
    });
  });

  it.each(["42", "[1,2]", '"str"', "null", "true"])(
    "non-object project file (%s) + valid global → falls through to global",
    (raw) => {
      isolatedScopes(({ gDir, pDir, proj }) => {
        writeFileSync(join(pDir, "sh.json"), raw);
        writeFileSync(join(gDir, "sh.json"), JSON.stringify(gDoc("sh")));
        expect(loadWorkflow(proj, "sh")).toEqual(gDoc("sh"));
        expect(workflowScope(proj, "sh")).toBe("global");
      });
    },
  );

  it.each(["{ no", "42", "[1,2]"])(
    "malformed project file (%s) with NO global → null doc, null scope",
    (raw) => {
      isolatedScopes(({ pDir, proj }) => {
        writeFileSync(join(pDir, "lonely.json"), raw);
        expect(loadWorkflow(proj, "lonely")).toBeNull();
        expect(workflowScope(proj, "lonely")).toBeNull();
      });
    },
  );

  it.each(["{ no", "42", "[1,2]"])(
    "listWorkflows: malformed project (%s) + valid global → ONCE as 'global'",
    (raw) => {
      isolatedScopes(({ gDir, pDir, proj }) => {
        writeFileSync(join(pDir, "dup.json"), raw);
        writeFileSync(join(gDir, "dup.json"), JSON.stringify(gDoc("dup")));
        expect(listWorkflows(proj)).toEqual([{ name: "dup", scope: "global" }]);
      });
    },
  );

  it.each(["{ no", "42", "[1,2]"])(
    "listWorkflows: malformed project (%s) with no global → kept as 'project'",
    (raw) => {
      isolatedScopes(({ pDir, proj }) => {
        writeFileSync(join(pDir, "broken.json"), raw);
        expect(listWorkflows(proj)).toEqual([
          { name: "broken", scope: "project" },
        ]);
      });
    },
  );
});

// ---------------------------------------------------------------------------
// loadWorkflowWithScope (single-pass loadWorkflow + workflowScope)
// ---------------------------------------------------------------------------

describe("loadWorkflowWithScope", () => {
  /**
   * Agreement matrix: loadWorkflowWithScope(cwd, name) must return exactly
   * { name, scope: workflowScope(cwd, name), doc: loadWorkflow(cwd, name) }
   * (or null where loadWorkflow is null and workflowScope is null) — it is
   * the single-pass equivalent of calling both.
   *
   * @param {string} cwd
   * @param {string} name
   */
  const expectAgrees = (cwd, name) => {
    const doc = loadWorkflow(cwd, name);
    const scope = workflowScope(cwd, name);
    const r = loadWorkflowWithScope(cwd, name);
    if (doc === null) {
      expect(scope).toBeNull();
      expect(r).toBeNull();
    } else {
      expect(scope).not.toBeNull();
      expect(r).toEqual({ name, scope, doc });
    }
  };

  it("valid project file (no global) → 'project' scope + the project doc", () => {
    isolatedScopes(({ pDir, proj }) => {
      const doc = baseDoc({ name: "solo-p", description: "project" });
      writeFileSync(join(pDir, "solo-p.json"), JSON.stringify(doc));
      expectAgrees(proj, "solo-p");
      expect(loadWorkflowWithScope(proj, "solo-p")).toEqual({
        name: "solo-p",
        scope: "project",
        doc,
      });
    });
  });

  it("malformed project file + valid same-named global → 'global' scope + the global doc", () => {
    isolatedScopes(({ gDir, pDir, proj }) => {
      const g = baseDoc({ name: "broken", description: "global" });
      writeFileSync(join(pDir, "broken.json"), "{ no");
      writeFileSync(join(gDir, "broken.json"), JSON.stringify(g));
      expectAgrees(proj, "broken");
      expect(loadWorkflowWithScope(proj, "broken")).toEqual({
        name: "broken",
        scope: "global",
        doc: g,
      });
    });
  });

  it("malformed project file with no global → null", () => {
    isolatedScopes(({ pDir, proj }) => {
      writeFileSync(join(pDir, "lonely.json"), "{ no");
      expectAgrees(proj, "lonely");
      expect(loadWorkflowWithScope(proj, "lonely")).toBeNull();
    });
  });

  it("valid project shadowing a valid global → 'project' scope + the project doc", () => {
    isolatedScopes(({ gDir, pDir, proj }) => {
      const p = baseDoc({ name: "shadow", description: "project" });
      const g = baseDoc({ name: "shadow", description: "global" });
      writeFileSync(join(pDir, "shadow.json"), JSON.stringify(p));
      writeFileSync(join(gDir, "shadow.json"), JSON.stringify(g));
      expectAgrees(proj, "shadow");
      expect(loadWorkflowWithScope(proj, "shadow")).toEqual({
        name: "shadow",
        scope: "project",
        doc: p,
      });
    });
  });

  it("array-JSON (non-object) project file falls through to the valid global", () => {
    isolatedScopes(({ gDir, pDir, proj }) => {
      const g = baseDoc({ name: "arr", description: "global" });
      writeFileSync(join(pDir, "arr.json"), "[1,2]");
      writeFileSync(join(gDir, "arr.json"), JSON.stringify(g));
      expectAgrees(proj, "arr");
      expect(loadWorkflowWithScope(proj, "arr")).toEqual({
        name: "arr",
        scope: "global",
        doc: g,
      });
    });
  });

  it("invalid names → null (like loadWorkflow)", () => {
    isolatedScopes(({ proj }) => {
      for (const bad of ["UPPER", "has space", "", "a/b", "-lead"]) {
        expectAgrees(proj, bad);
        expect(loadWorkflowWithScope(proj, bad)).toBeNull();
      }
    });
  });

  it("under the LITTLE_CODER_WORKFLOWS_DIR override the single dir is 'project'", () => {
    process.env.LITTLE_CODER_WORKFLOWS_DIR = join(tmp, "override-lws");
    const d = join(tmp, "override-lws");
    mkdirSync(d, { recursive: true });
    const doc = baseDoc({ name: "ovr", description: "project" });
    writeFileSync(join(d, "ovr.json"), JSON.stringify(doc));
    expectAgrees(tmp, "ovr");
    expect(loadWorkflowWithScope(tmp, "ovr")).toEqual({
      name: "ovr",
      scope: "project",
      doc,
    });
    // Absent → null (single dir: no second scope to fall through to).
    expectAgrees(tmp, "ghost");
  });
});

// ---------------------------------------------------------------------------
// listWorkflowsWithDocs (single-pass listWorkflows + parsed docs)
// ---------------------------------------------------------------------------

describe("listWorkflowsWithDocs", () => {
  it("projection deep-equals listWorkflows; doc non-null iff loadWorkflow non-null", () => {
    isolatedScopes(({ gDir, pDir, proj }) => {
      /** @param {string} name */
      const gDoc = (name) => baseDoc({ name, description: "global" });
      // Mixed fixture: valid project-only, malformed project + valid
      // global, malformed project with NO global, valid project shadowing
      // a valid global, global-only, and a malformed global with no
      // project file (never listed).
      const pAlpha = baseDoc({ name: "alpha", description: "project" });
      const pShadow = baseDoc({ name: "shadow", description: "project" });
      writeFileSync(join(pDir, "alpha.json"), JSON.stringify(pAlpha));
      writeFileSync(join(pDir, "broken.json"), "{ no");
      writeFileSync(join(pDir, "lonely.json"), "[1,2]");
      writeFileSync(join(pDir, "shadow.json"), JSON.stringify(pShadow));
      writeFileSync(join(gDir, "broken.json"), JSON.stringify(gDoc("broken")));
      writeFileSync(join(gDir, "shadow.json"), JSON.stringify(gDoc("shadow")));
      writeFileSync(
        join(gDir, "onlyglobal.json"),
        JSON.stringify(gDoc("onlyglobal")),
      );
      writeFileSync(join(gDir, "ghostglobal.json"), "{ no");

      const withDocs = listWorkflowsWithDocs(proj);
      const plain = listWorkflows(proj);
      // Same {name, scope} projection — same order, same labels, including
      // the malformed-project/shadow rules.
      expect(withDocs.map(({ name, scope }) => ({ name, scope }))).toEqual(
        plain,
      );
      expect(plain).toEqual([
        { name: "alpha", scope: "project" },
        { name: "broken", scope: "global" },
        { name: "lonely", scope: "project" },
        { name: "shadow", scope: "project" },
        { name: "onlyglobal", scope: "global" },
      ]);
      // doc is non-null iff loadWorkflow(cwd, name) is non-null — and when
      // non-null it is exactly that doc.
      for (const entry of withDocs) {
        const loaded = loadWorkflow(proj, entry.name);
        if (loaded === null) expect(entry.doc).toBeNull();
        else expect(entry.doc).toEqual(loaded);
      }
      const byName = Object.fromEntries(withDocs.map((e) => [e.name, e.doc]));
      expect(byName.alpha).toEqual(pAlpha);
      expect(byName.broken).toEqual(gDoc("broken"));
      expect(byName.lonely).toBeNull(); // malformed project, no global
      expect(byName.shadow).toEqual(pShadow);
      expect(byName.onlyglobal).toEqual(gDoc("onlyglobal"));
      expect("ghostglobal" in byName).toBe(false);
    });
  });

  it("override mode: every scope is 'project', docs match loadWorkflow", () => {
    process.env.LITTLE_CODER_WORKFLOWS_DIR = join(tmp, "override-list");
    const d = join(tmp, "override-list");
    mkdirSync(d, { recursive: true });
    const good = baseDoc({ name: "good" });
    writeFileSync(join(d, "good.json"), JSON.stringify(good));
    writeFileSync(join(d, "bad.json"), "{ no"); // not listed (not loadable)

    const withDocs = listWorkflowsWithDocs(tmp);
    expect(withDocs.map(({ name, scope }) => ({ name, scope }))).toEqual(
      listWorkflows(tmp),
    );
    expect(withDocs).toEqual([{ name: "good", scope: "project", doc: good }]);
    for (const entry of withDocs) {
      expect(entry.scope).toBe("project");
      expect(entry.doc).toEqual(loadWorkflow(tmp, entry.name));
    }
  });
});

describe("workflow-def hostile and null-prototype inputs", () => {
  const dictionary = (entries = {}) =>
    Object.assign(Object.create(null), entries);

  it("parses raw args with null-prototype name arrays and special keys", () => {
    const names = Object.setPrototypeOf(["msg"], null);
    const shorthand = parseWorkflowArgs("  raw value  ", names);
    expect(shorthand.args.msg).toBe("raw value");

    const special = parseWorkflowArgs(
      '{"__proto__":"safe","constructor":2}',
      Object.setPrototypeOf([], null),
    );
    expect(Object.keys(special.args)).toEqual(["__proto__", "constructor"]);
    expect(special.args.__proto__).toBe("safe");
    expect(special.args.constructor).toBe("2");
    expect(Object.getPrototypeOf(special.args)).toBeNull();

    const malformedValues = parseWorkflowArgs(
      '{"nil":null,"array":[1,true],"object":{"a":1}}',
    );
    expect(malformedValues.args).toMatchObject({
      nil: "null",
      array: "1,true",
      object: "[object Object]",
    });
    expect(() => parseWorkflowArgs(Symbol("raw"), null)).not.toThrow();
  });

  it("renders null contexts, null-prototype dictionaries, and pruned collections", () => {
    expect(renderTemplate("literal", null)).toEqual({
      ok: true,
      text: "literal",
    });
    const args = dictionary(
      JSON.parse('{"__proto__":"arg-proto","constructor":"arg-ctor"}'),
    );
    const inputs = dictionary(
      JSON.parse('{"__proto__":"input-proto","constructor":"input-ctor"}'),
    );
    expect(
      renderTemplate(
        "{{args.__proto__}}|{{args.constructor}}|{{__proto__}}|{{constructor}}",
        { args, inputs },
      ),
    ).toEqual({
      ok: true,
      text: "arg-proto|arg-ctor|input-proto|input-ctor",
    });

    const malformed = renderTemplate("{{args.bad}}", {
      args: dictionary({ bad: Object.create(null) }),
    });
    expect(malformed).toEqual({ ok: true, text: "" });

    const prunedArray = Object.setPrototypeOf(["gone"], null);
    expect(
      renderTemplate("{{gone}}", {
        inputs: Object.create(null),
        pruned: prunedArray,
      }),
    ).toEqual({ ok: true, text: "" });
    const prunedSet = Object.setPrototypeOf(new Set(["gone"]), null);
    expect(
      renderTemplate("{{gone}}", {
        inputs: Object.create(null),
        pruned: prunedSet,
      }),
    ).toEqual({ ok: true, text: "" });

    expect(
      unknownTemplateRefs(
        "{{args.ok}} {{node}}",
        Object.setPrototypeOf(new Set(["ok"]), null),
        Object.setPrototypeOf(new Set(["node"]), null),
        false,
      ),
    ).toEqual([]);
    expect(() => unknownTemplateRefs("{{x}}", null, null, false)).not.toThrow();
  });

  it("keeps split/join and validation never-throws under malformed values", () => {
    expect(splitValue("a b", Object.create(null), true, true)).toEqual([
      "a",
      "b",
    ]);
    expect(joinValue(Object.create(null), ",")).toBe("");
    expect(joinValue([Object.create(null), "x"], ",")).toBe(",x");
    expect(joinValue([null, undefined], "|")).toBe("null|undefined");
    expect(
      splitValue("a b", {
        toString() {
          throw new Error("bad delimiter");
        },
      }),
    ).toEqual(["a", "b"]);

    const doc = baseDoc();
    const nullPrototypeDoc = dictionary(doc);
    nullPrototypeDoc.nodes = dictionary(doc.nodes);
    expect(validateWorkflow(nullPrototypeDoc, null).ok).toBe(true);
    expect(() => validateWorkflow({ ...baseDoc(), name: 1n })).not.toThrow();
    expect(validateWorkflow({ ...baseDoc(), name: 1n }).ok).toBe(false);
  });
});
