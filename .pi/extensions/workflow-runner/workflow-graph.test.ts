import { describe, expect, it } from "vitest";
import { visibleWidth } from "@earendil-works/pi-tui";
import {
  layoutGraph,
  layoutWorkflowGraph,
  renderWorkflowGraph,
  type GraphLayout,
} from "./workflow-graph.js";
import type { WorkflowDoc } from "./workflow-editor-model.js";

function graphDoc(): WorkflowDoc {
  return {
    name: "graph-test",
    version: 1,
    nodes: {
      a: { type: "code", code: "(ctx) => 'a'" },
      b: { type: "subagent", agent: "RESEARCH", task: "b" },
      isolated: { type: "gate", prompt: "isolated" },
    },
    edges: [{ from: "a", to: "b", label: "true" }],
  };
}

describe("workflow-graph pure layout", () => {
  it("exposes the browser-compatible column shape and rich details", () => {
    const doc: WorkflowDoc = {
      nodes: { a: {}, b: {}, c: {} },
      edges: [
        { from: "a", to: "b" },
        { from: "b", to: "c" },
      ],
    };
    const columns = layoutGraph(doc);
    expect(columns).toEqual([
      { depth: 0, nodes: ["a"] },
      { depth: 1, nodes: ["b"] },
      { depth: 2, nodes: ["c"] },
    ]);
    expect(columns.columns).toBe(columns);
    expect(columns.nodes.map((node) => node.id)).toEqual(["a", "b", "c"]);
    expect(renderWorkflowGraph(columns, 80, 20).join("\n")).toContain("a");
  });

  it("uses longest-path depths and stable topological rows for merges", () => {
    const doc: WorkflowDoc = {
      nodes: { a: {}, b: {}, c: {}, d: {} },
      edges: [
        { from: "a", to: "b" },
        { from: "a", to: "c" },
        { from: "a", to: "d" },
        { from: "b", to: "d" },
        { from: "c", to: "d" },
      ],
    };
    expect(layoutGraph(doc)).toEqual([
      { depth: 0, nodes: ["a"] },
      { depth: 1, nodes: ["b", "c"] },
      { depth: 2, nodes: ["d"] },
    ]);
  });

  it("is deterministic and includes disconnected nodes without mutating JSON", () => {
    const doc = graphDoc();
    const before = JSON.stringify(doc);
    const first = layoutWorkflowGraph(doc);
    const second = layoutWorkflowGraph(doc);

    expect(first).toEqual(second);
    expect(first.nodes.map((node) => node.id)).toEqual(["a", "b", "isolated"]);
    const laidOut = first.columns.flatMap((column) => column.nodes);
    expect(new Set(laidOut)).toEqual(new Set(Object.keys(doc.nodes ?? {})));
    expect(laidOut).toHaveLength(3);
    expect(first.positions.isolated).toBeDefined();
    expect(JSON.stringify(doc)).toBe(before);
    expect(doc.nodes?.a).not.toHaveProperty("position");
    expect(doc.nodes?.a).not.toHaveProperty("x");
    expect(doc.nodes?.a).not.toHaveProperty("y");
  });

  it("keeps every node and edge for cycles, self-loops, and unknown endpoints", () => {
    const doc: WorkflowDoc = {
      nodes: {
        a: { type: "code" },
        b: { type: "if" },
        c: { type: "switch" },
        lonely: { type: "gate" },
      },
      edges: [
        { from: "a", to: "b", label: "yes" },
        { from: "b", to: "a", label: "no" },
        { from: "b", to: "c", label: "other" },
        { from: "c", to: "c", label: "again" },
        { from: "missing", to: "a", label: "unknown" },
      ],
    };

    let layout: GraphLayout;
    expect(() => {
      layout = layoutWorkflowGraph(doc);
    }).not.toThrow();
    const result = layout!;
    expect(result.nodes).toHaveLength(4);
    expect(result.edges).toHaveLength(5);
    expect(result.columns.flatMap((column) => column.nodes).sort()).toEqual([
      "a",
      "b",
      "c",
      "lonely",
    ]);
    const rendered = renderWorkflowGraph(result, 100, 30);
    expect(() => rendered.join("\n")).not.toThrow();
    expect(rendered.join("\n")).toContain("↻");
  });

  it("matches the web stranded-column fixture for a root and cycle downstream", () => {
    // Parity fixture from the browser layout: root is processed, while the
    // cycle and its downstream node are all unprocessed Kahn nodes.
    const doc: WorkflowDoc = {
      nodes: { root: {}, a: {}, b: {}, downstream: {} },
      edges: [
        { from: "root", to: "a" },
        { from: "a", to: "b" },
        { from: "b", to: "a" },
        { from: "b", to: "downstream" },
      ],
    };
    expect(layoutGraph(doc)).toEqual([
      { depth: 0, nodes: ["root"] },
      { depth: 2, nodes: ["a", "b", "downstream"] },
    ]);
  });

  it("uses the web locale comparator for stranded ids", () => {
    // Code-unit ordering would put Z before a; the browser uses
    // localeCompare, which is part of the layout parity contract.
    const doc: WorkflowDoc = {
      nodes: { Z: {}, a: {} },
      edges: [
        { from: "Z", to: "Z" },
        { from: "a", to: "a" },
      ],
    };
    expect(layoutGraph(doc)).toEqual([{ depth: 0, nodes: ["a", "Z"] }]);
  });

  it("retains __proto__ and constructor as own position keys", () => {
    const doc = JSON.parse(`{
      "nodes": {
        "__proto__": { "type": "code" },
        "constructor": { "type": "gate" }
      },
      "edges": [{ "from": "__proto__", "to": "constructor" }]
    }`) as WorkflowDoc;
    const layout = layoutWorkflowGraph(doc);

    expect(Object.keys(layout.positions)).toEqual(["__proto__", "constructor"]);
    expect(Object.getPrototypeOf(layout.positions)).toBeNull();
    expect(layout.positions.__proto__).toEqual({ x: 0, y: 0 });
    expect(layout.positions.constructor).toEqual({ x: 1, y: 0 });

    const rendered = renderWorkflowGraph(layout, 80, 20, {
      selectedNode: "__proto__",
    }).join("\n");
    expect(rendered).toContain("__proto__");
    expect(rendered).toContain("> node __proto__ [code]");
  });
});

describe("workflow-graph terminal renderer", () => {
  it("renders boxes, types, directed edges, and branch labels", () => {
    const out = renderWorkflowGraph(graphDoc(), 100, 30).join("\n");
    expect(out).toContain("graph");
    expect(out).toContain("a");
    expect(out).toContain("code");
    expect(out).toContain("b");
    expect(out).toContain("subagent");
    expect(out).toContain("isolated");
    expect(out).toContain("gate");
    expect(out).toContain("→");
    expect(out).toContain("true");
    expect(out).toContain("┌");
    expect(out).toContain("└");
  });

  it("keeps ids and types readable in a narrow three-column DAG", () => {
    const doc: WorkflowDoc = {
      nodes: {
        a: { type: "code" },
        b: { type: "subagent" },
        c: { type: "gate" },
      },
      edges: [
        { from: "a", to: "b" },
        { from: "b", to: "c" },
      ],
    };
    const out = renderWorkflowGraph(doc, 44, 24).join("\n");
    expect(out).toContain("┌");
    expect(out).toContain("code");
    expect(out).toContain("subagent");
    expect(out).toContain("gate");
  });

  it("highlights selected nodes and edges using the existing list selection", () => {
    const nodeOut = renderWorkflowGraph(graphDoc(), 100, 30, {
      selectedNode: "a",
    }).join("\n");
    expect(nodeOut).toContain(">a");
    expect(nodeOut).toContain("> node a [code]");

    const edgeOut = renderWorkflowGraph(graphDoc(), 100, 30, {
      selectedEdge: 0,
    }).join("\n");
    expect(edgeOut).toContain("> a → b [true]");
  });

  it("sanitizes def text and clips every line to the requested dimensions", () => {
    const bell = "\u0007";
    const doc: WorkflowDoc = {
      nodes: {
        [`a${bell}\x1b[31m`]: { type: `code${bell}` },
        b: { type: "code" },
      },
      edges: [
        {
          from: `a${bell}\x1b[31m`,
          to: "b",
          label: `ok\x1b[32mred${bell}`,
        },
      ],
    };
    const lines = renderWorkflowGraph(doc, 24, 12);
    expect(lines).toHaveLength(12);
    for (const line of lines) {
      expect(visibleWidth(line)).toBeLessThanOrEqual(24);
      expect(line).not.toContain(bell);
      expect(line).not.toContain("\x1b[31m");
      expect(line).not.toContain("\x1b[32m");
    }
    expect(() => renderWorkflowGraph(doc, 0, 0)).not.toThrow();
    expect(renderWorkflowGraph(doc, 0, 0)).toEqual([]);
  });

  it("clips wide Unicode text without exceeding terminal columns", () => {
    const doc: WorkflowDoc = {
      nodes: {
        "节点😀": { type: "代码" },
        b: { type: "code" },
      },
      edges: [{ from: "节点😀", to: "b", label: "分支🌿" }],
    };
    for (const width of [1, 2, 3, 5, 10, 20, 40]) {
      const lines = renderWorkflowGraph(doc, width, 12);
      expect(lines).toHaveLength(12);
      for (const line of lines) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(width);
      }
    }
  });

  it("does not persist computed positions into the workflow document", () => {
    const doc = graphDoc();
    const before = JSON.stringify(doc);
    const layout = layoutWorkflowGraph(doc);
    renderWorkflowGraph(layout, 80, 20);
    expect(JSON.stringify(doc)).toBe(before);
    expect(JSON.stringify(doc)).not.toContain("positions");
  });

  it("bounds canvas allocation and output for extreme dimensions", () => {
    const extreme = Number.MAX_SAFE_INTEGER;
    const lines = renderWorkflowGraph(graphDoc(), extreme, extreme);
    expect(lines).toHaveLength(256);
    for (const line of lines)
      expect(visibleWidth(line)).toBeLessThanOrEqual(512);

    // The zero-width early return must obey the same height bound.
    expect(renderWorkflowGraph(graphDoc(), 0, extreme)).toHaveLength(256);
    expect(renderWorkflowGraph(graphDoc(), extreme, 0)).toEqual([]);
    expect(() =>
      renderWorkflowGraph(graphDoc(), Number.MAX_VALUE, Number.MAX_VALUE),
    ).not.toThrow();
  });
});
