// @vitest-environment jsdom
/**
 * Workflow editor tests (plan step 10 — "Unit — editor": layoutGraph
 * column/row determinism, graph-document round-trip, click-to-wire state
 * machine). Same harness pattern as app.test.ts: the classic scripts are
 * re-eval'd through browser-script-harness.ts against a jsdom document built
 * from workflow.html (minus its <script> tags), and /api/ops fetches are
 * routed to canned responses so no network or real ports are involved.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { evaluateBrowserScript } from "./browser-script-harness.js";
import { layoutGraph as tuiLayoutGraph } from "../../workflow-runner/workflow-graph.js";
import { until as sharedUntil } from "../../../../scripts/_lib/test-helpers.ts";

const here = dirname(fileURLToPath(import.meta.url));
// esc.js is a module script in the browser; for the classic eval below the
// `export { esc };` line is stubbed out — the `window.esc` assignment is
// what workflow.js relies on.
const ESC_SRC = readFileSync(join(here, "esc.js"), "utf8").replace(
  /^\s*export\s*\{\s*esc\s*\};?\s*$/m,
  "",
);
// wf-history.js is a classic script (window.WfHistory) — eval'd before
// workflow.js, which consumes it (same load order as workflow.html).
const HISTORY_SRC = readFileSync(join(here, "wf-history.js"), "utf8");
const WORKFLOW_SRC = readFileSync(join(here, "workflow.js"), "utf8");
// workflow.html minus its <script> tags — the scripts are re-eval'd below.
const WORKFLOW_HTML = readFileSync(join(here, "workflow.html"), "utf8")
  .replace(/<script[\s\S]*?<\/script>/g, "")
  .replace(/<\/?html[^>]*>/g, "")
  .replace(/<\/?body[^>]*>/g, "")
  .replace(/<\/?head[^>]*>|<\/?meta[^>]*>|<\/?title[^>]*>/g, "");

// ── fetch stub (same shape as app.test.ts) ─────────────────────────────────
type FetchCall = {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown> | string | undefined;
};
type Canned = { status: number; json: unknown };

let fetchCalls: FetchCall[] = [];
let fetchRoute: (c: FetchCall) => Canned = defaultRoute;

const opOf = (c: FetchCall): string | undefined =>
  (c.body as Record<string, unknown> | undefined)?.op as string | undefined;

const DOC = {
  name: "my-wf",
  version: 1,
  args: {},
  nodes: {
    code1: { type: "code", code: "(ctx) => 'x'" },
    code2: { type: "code", code: "(ctx) => 'y'" },
  },
  edges: [{ from: "code1", to: "code2" }],
};

// The registration bindings exactly as /register-workflow-* persist them
// (workflow-runner/index.ts): plain name strings (validated against
// /^[a-z0-9][a-z0-9_-]*$/ by the shared validator), and the non-empty
// toolDescription the validator requires whenever tool is set.
const BOUND_DOC = {
  name: "my-wf",
  version: 1,
  command: "run-my-wf",
  tool: "run_my_wf",
  toolDescription: "Runs the my-wf workflow over its wired nodes",
  args: {},
  nodes: DOC.nodes,
  edges: DOC.edges,
};

// A doc that declares one arg (the arg-key rename tests load this).
const ARG_DOC = {
  name: "my-wf",
  version: 1,
  args: {
    input: {
      type: "string",
      required: false,
      default: "d",
      description: "the input",
    },
  },
  nodes: DOC.nodes,
  edges: DOC.edges,
};

function defaultRoute(c: FetchCall): Canned {
  switch (opOf(c)) {
    case "workflow.agents":
      return {
        status: 200,
        json: {
          ok: true,
          agents: [{ name: "RESEARCH", description: "r", source: "builtin" }],
        },
      };
    case "workflow.templates":
      return {
        status: 200,
        json: {
          ok: true,
          templates: { "split-review": DOC },
          snippets: [
            {
              id: "join",
              label: "Join inputs",
              description: "join",
              code: "(ctx) => 'joined'",
            },
          ],
        },
      };
    case "workflow.get":
      return {
        status: 200,
        json: { ok: true, workflow: structuredClone(DOC), scope: "project" },
      };
    case "workflow.validate":
      return { status: 200, json: { ok: true, workflow: {} } };
    case "workflow.save":
      return { status: 200, json: { ok: true, path: "/fake/path.json" } };
    default:
      return { status: 200, json: { ok: true } };
  }
}

/** Poll until `fn()` returns truthy or the timeout expires. */
async function waitFor(fn: () => boolean, timeoutMs = 2000): Promise<void> {
  return sharedUntil("workflow editor condition", fn, {
    timeoutMs,
    intervalMs: 10,
    timeoutMessage: () => "waitFor timeout",
  });
}

function click(el: Element | null): void {
  if (!el) throw new Error("click target not found");
  el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
}

const $ = (id: string) => document.getElementById(id)!;
const nodeEl = (id: string) =>
  document.querySelector(`.wf-node[data-node="${id}"]`) as HTMLElement | null;
const edgePath = (i: number) =>
  document.querySelector(`path[data-edge="${i}"]`) as SVGPathElement | null;

function wfState(): {
  state: {
    doc: {
      nodes: Record<string, unknown>;
      edges: Array<Record<string, unknown>>;
      args: Record<string, unknown>;
    };
    selectedNode: string | null;
    selectedEdge: number | null;
    wiringFrom: string | null;
    name: string;
    dir: string;
    positions: Record<string, { x: number; y: number }>;
    graphView: { x: number; y: number; scale: number };
    history?: { canUndo: boolean; canRedo: boolean } | null;
  };
  layoutGraph: (doc: unknown) => Array<{ depth: number; nodes: string[] }>;
  autoLayoutGraph: () => void;
  zoomGraph: (scale: number) => void;
  ops: {
    renameNode: (oldId: string, newId: string) => void;
    onArgKeyChange: (target: {
      dataset: { argkey?: string };
      value: string;
    }) => void;
  };
} {
  const w = window as unknown as {
    __wf: ReturnType<typeof wfState>;
  };
  return w.__wf;
}

beforeEach(() => {
  document.body.innerHTML = WORKFLOW_HTML;
  fetchCalls = [];
  fetchRoute = defaultRoute;
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      const body =
        init?.body && typeof init.body === "string"
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : undefined;
      const call: FetchCall = {
        method: init?.method ?? "GET",
        url,
        headers: (init?.headers as Record<string, string>) ?? {},
        body,
      };
      fetchCalls.push(call);
      const canned = fetchRoute(call);
      return Promise.resolve({
        ok: canned.status < 400,
        status: canned.status,
        json: () => {
          const value = canned.json as PromiseLike<unknown> | unknown;
          if (
            value &&
            typeof (value as PromiseLike<unknown>).then === "function"
          )
            return value as PromiseLike<unknown>;
          return Promise.resolve(structuredClone(value));
        },
        text: () => Promise.resolve(JSON.stringify(canned.json)),
      } as Response);
    }),
  );
  // jsdom lacks Element.scrollIntoView (not used by the editor, but
  // future-proofing matches app.test.ts's stance).
  if (!Element.prototype.scrollIntoView) {
    Element.prototype.scrollIntoView = () => {};
  }
});

afterEach(() => {
  // Kill the debounced validate before unstubbing fetch (a 300ms timer
  // firing after teardown would hit the REAL fetch with a relative URL).
  const st = (
    window as unknown as { __wf?: { state?: { validateTimer?: unknown } } }
  ).__wf?.state;
  if (st?.validateTimer)
    clearTimeout(st.validateTimer as ReturnType<typeof setTimeout>);
  // The pure layout tests re-eval the classic script, replacing window.__wf;
  // clear every timer as well so a timer owned by an earlier editor instance
  // cannot fire after this test's fetch stub has been removed.
  vi.clearAllTimers();
  vi.unstubAllGlobals();
});

/** Load the editor for `?dir=<dir>&name=<name>` and wait for boot() to
 *  finish rendering the graph + inspector (boot is fire-and-forget at
 *  module top level — we can only observe it via the DOM). */
async function loadEditor(dir = "/work", name = "my-wf"): Promise<void> {
  window.history.replaceState(
    null,
    "",
    `/workflow.html?dir=${encodeURIComponent(dir)}&name=${name}`,
  );
  evaluateBrowserScript(ESC_SRC, join(here, "esc.js"));
  evaluateBrowserScript(HISTORY_SRC, join(here, "wf-history.js"));
  evaluateBrowserScript(WORKFLOW_SRC, join(here, "workflow.js"));
  await waitFor(() => (nodeEl("code1") !== null) === true);
  // boot also renders the inspector; wait for the first paint of the graph
  // AND a settled inspector (the boot's validate op has been sent by then).
  await waitFor(() =>
    fetchCalls.some(
      (c) => (c.body as Record<string, unknown>)?.op === "workflow.validate",
    ),
  );
}

/** Boot the editor with `workflow.get` answering `doc` instead of DOC
 *  (the binding / arg-key tests load richer canned documents). */
async function loadEditorWithDoc(doc: unknown): Promise<void> {
  fetchRoute = (c) =>
    opOf(c) === "workflow.get"
      ? {
          status: 200,
          json: { ok: true, workflow: doc, scope: "project" },
        }
      : defaultRoute(c);
  await loadEditor();
}

describe("layoutGraph (pure, deterministic)", () => {
  function lg() {
    return wfState().layoutGraph;
  }

  beforeEach(() => {
    // The classic script is evaluated once per test (no ?dir= → boot()
    // returns early after the no-dir notice: no fetches, no listeners).
    // layoutGraph is exposed on window for this harness.
    evaluateBrowserScript(WORKFLOW_SRC, join(here, "workflow.js"));
  });

  it("uses only processed topological nodes for cycle columns, matching the TUI", () => {
    const doc = {
      nodes: { root: {}, a: {}, b: {}, downstream: {} },
      edges: [
        { from: "root", to: "a" },
        { from: "a", to: "b" },
        { from: "b", to: "a" },
        { from: "b", to: "downstream" },
      ],
    };
    expect(wfState().layoutGraph(doc)).toEqual([
      { depth: 0, nodes: ["root"] },
      { depth: 2, nodes: ["a", "b", "downstream"] },
    ]);
  });

  it("handles prototype and malformed ids without selector failures", () => {
    const doc = JSON.parse(`{
      "nodes": {
        "__proto__": {},
        "line\\nbreak": {},
        "quote\\\"\\\\": {},
        "code1": {}
      },
      "edges": [{"from":"__proto__","to":"line\\nbreak"}]
    }`);
    expect(() => wfState().layoutGraph(doc)).not.toThrow();
    expect(
      wfState()
        .layoutGraph(doc)
        .flatMap((c) => c.nodes),
    ).toEqual(
      expect.arrayContaining(["__proto__", "line\nbreak", 'quote"\\', "code1"]),
    );
  });

  it("matches the TUI layout for cycles, duplicates, and malformed endpoints", () => {
    const nullPrototypeEndpoint = Object.create(null);
    const docs: any[] = [
      {
        nodes: { a: {}, b: {}, downstream: {}, isolated: {} },
        edges: [
          { from: "a", to: "b" },
          { from: "b", to: "a" },
          { from: "b", to: "downstream" },
          { from: "a", to: "a" },
        ],
      },
      {
        nodes: { a: {}, b: {}, c: {} },
        edges: [
          { from: "a", to: "b" },
          { from: "a", to: "b" },
          { from: "b", to: "c" },
        ],
      },
      {
        nodes: Object.assign(Object.create(null), { a: {}, b: {} }),
        edges: [
          { from: nullPrototypeEndpoint, to: "a" },
          { from: "a", to: nullPrototypeEndpoint },
          { from: 1, to: "b" },
        ],
      },
    ];
    for (const doc of docs) {
      expect(lg()(doc)).toEqual(tuiLayoutGraph(doc).columns);
    }
  });

  it("places a linear chain in one node per column, in order", () => {
    const doc = {
      nodes: { a: {}, b: {}, c: {} },
      edges: [
        { from: "a", to: "b" },
        { from: "b", to: "c" },
      ],
    };
    expect(lg()(doc)).toEqual([
      { depth: 0, nodes: ["a"] },
      { depth: 1, nodes: ["b"] },
      { depth: 2, nodes: ["c"] },
    ]);
  });

  it("groups parallel nodes in one column, topological row order", () => {
    const doc = {
      nodes: { a: {}, b: {}, c: {}, d: {} },
      edges: [
        { from: "a", to: "b" },
        { from: "a", to: "c" },
        { from: "b", to: "d" },
        { from: "c", to: "d" },
      ],
    };
    expect(lg()(doc)).toEqual([
      { depth: 0, nodes: ["a"] },
      { depth: 1, nodes: ["b", "c"] },
      { depth: 2, nodes: ["d"] },
    ]);
  });

  it("uses the LONGEST predecessor path for merge depths", () => {
    // a→c (short) and a→b→c (long): c must sit at depth 2, not 1.
    const doc = {
      nodes: { a: {}, b: {}, c: {} },
      edges: [
        { from: "a", to: "c" },
        { from: "a", to: "b" },
        { from: "b", to: "c" },
      ],
    };
    expect(lg()(doc)).toEqual([
      { depth: 0, nodes: ["a"] },
      { depth: 1, nodes: ["b"] },
      { depth: 2, nodes: ["c"] },
    ]);
  });

  it("strands cycle members in one extra column (deterministic order)", () => {
    const doc = {
      nodes: { a: {}, b: {} },
      edges: [
        { from: "a", to: "b" },
        { from: "b", to: "a" },
      ],
    };
    const out = lg()(doc);
    expect(out).toHaveLength(1);
    expect(out[0].nodes).toEqual(["a", "b"]);
    // Repeated calls are stable (determinism).
    expect(lg()(doc)).toEqual(out);
  });

  it("strands nodes downstream of a cycle with the cycle", () => {
    const doc = {
      nodes: { a: {}, b: {}, downstream: {} },
      edges: [
        { from: "a", to: "b" },
        { from: "b", to: "a" },
        { from: "b", to: "downstream" },
      ],
    };
    const out = lg()(doc);
    expect(out).toHaveLength(1);
    expect(out[0].nodes).toEqual(["a", "b", "downstream"]);
  });

  it("ignores edges referencing unknown nodes and is repeatable", () => {
    const doc = {
      nodes: { x: {} },
      edges: [{ from: "ghost", to: "x" }],
    };
    const first = lg()(doc);
    expect(first).toEqual([{ depth: 0, nodes: ["x"] }]);
    expect(lg()(doc)).toEqual(first);
  });
});

describe("editor: graph-document round-trip", () => {
  it("preserves CR, CRLF, NUL, and prototype ids in the graph DOM", async () => {
    const ids = ["code1", "a\rb", "a\r\nb", "a\0b", "__proto__", "constructor"];
    const nodes = Object.create(null);
    for (const id of ids) nodes[id] = { type: "code", code: "(ctx) => id" };
    await loadEditorWithDoc({
      name: "my-wf",
      version: 1,
      args: {},
      nodes,
      edges: [],
    });
    const app = (window as any).__wf;
    const elements = [
      ...document.querySelectorAll<HTMLElement>(".wf-node[data-node]"),
    ];
    expect(elements).toHaveLength(ids.length);
    expect(elements.map((el) => el.dataset.node)).toEqual(
      expect.arrayContaining(ids),
    );
    for (const id of ids) {
      const el = elements.find((candidate) => candidate.dataset.node === id)!;
      expect(app.state.graphElements.get(id)).toBe(el);
      click(el);
      expect(app.state.selectedNode).toBe(id);
    }
  });

  it("selection changes do not rebuild nodes or schedule validation/history", async () => {
    await loadEditor();
    await waitFor(() => !(($("wfRunBtn") as any).disabled as any));
    const app = (window as any).__wf;
    const original = nodeEl("code1")!;
    const beforeDoc = JSON.stringify(app.state.doc);
    const beforeEdit = app.state.editRevision;
    const beforeGraph = app.state.graphRevision;
    const beforeValidate = fetchCalls.filter(
      (c) => opOf(c) === "workflow.validate",
    ).length;
    click(original);
    expect(nodeEl("code1")).toBe(original);
    expect(app.state.selectedNode).toBe("code1");
    expect(JSON.stringify(app.state.doc)).toBe(beforeDoc);
    expect(app.state.editRevision).toBe(beforeEdit);
    expect(app.state.graphRevision).toBe(beforeGraph);
    expect(
      fetchCalls.filter((c) => opOf(c) === "workflow.validate"),
    ).toHaveLength(beforeValidate);
  });

  it("keeps wire path identity while dragging a node", async () => {
    await loadEditor();
    const app = (window as any).__wf;
    const path = edgePath(0)!;
    const node = nodeEl("code2")!;
    const beforeX = app.state.positions.code2.x;
    node.dispatchEvent(
      new MouseEvent("pointerdown", {
        bubbles: true,
        button: 0,
        clientX: 0,
        clientY: 0,
      }),
    );
    document.dispatchEvent(
      new MouseEvent("pointermove", {
        bubbles: true,
        clientX: 25,
        clientY: 0,
      }),
    );
    await waitFor(() => app.state.positions.code2.x > beforeX);
    expect(edgePath(0)).toBe(path);
  });

  it("Save posts the exact document (args/nodes/edges) it loaded", async () => {
    await loadEditor();
    click($("wfSaveBtn"));
    await waitFor(() =>
      fetchCalls.some(
        (c) => (c.body as Record<string, unknown>)?.op === "workflow.save",
      ),
    );
    const save = fetchCalls.find(
      (c) => (c.body as Record<string, unknown>)?.op === "workflow.save",
    )!;
    const body = save.body as Record<string, unknown>;
    expect(body.cwd).toBe("/work");
    expect(body.name).toBe("my-wf");
    expect(body.doc).toEqual(DOC);
  });
});

describe("editor: binding round-trip (command/tool/toolDescription survive save)", () => {
  it("Save carries the loaded bindings in the workflow.save body", async () => {
    await loadEditorWithDoc(BOUND_DOC);
    // No doc change — just save what loaded (same trigger as the
    // round-trip test above).
    click($("wfSaveBtn"));
    await waitFor(() => fetchCalls.some((c) => opOf(c) === "workflow.save"));
    const save = fetchCalls.find((c) => opOf(c) === "workflow.save")!;
    const doc = (save.body as Record<string, unknown>).doc as Record<
      string,
      unknown
    >;
    // The binding fields survive the save with their loaded values.
    expect(doc.command).toBe(BOUND_DOC.command);
    expect(doc.tool).toBe(BOUND_DOC.tool);
    expect(doc.toolDescription).toBe(BOUND_DOC.toolDescription);
    // The rest of the doc rides along intact.
    expect(doc.name).toBe("my-wf");
    expect(doc.nodes).toEqual(BOUND_DOC.nodes);
    expect(doc.edges).toEqual(BOUND_DOC.edges);
    // The in-memory doc kept the bindings through the save round-trip.
    const stDoc = wfState().state.doc as Record<string, unknown>;
    expect(stDoc.command).toBe(BOUND_DOC.command);
    expect(stDoc.tool).toBe(BOUND_DOC.tool);
    expect(stDoc.toolDescription).toBe(BOUND_DOC.toolDescription);
  });

  it("preserves unknown top-level fields through a save round-trip", async () => {
    const custom = {
      ...structuredClone(DOC),
      future_extension: { enabled: true, nested: ["keep", 1] },
    };
    await loadEditorWithDoc(custom);
    click($("wfSaveBtn"));
    await waitFor(() => fetchCalls.some((c) => opOf(c) === "workflow.save"));
    const save = fetchCalls.find((c) => opOf(c) === "workflow.save")!;
    const doc = (save.body as Record<string, unknown>).doc as Record<
      string,
      unknown
    >;
    expect(doc.future_extension).toEqual(custom.future_extension);
  });

  it("a doc without bindings saves without the binding keys (no phantoms)", async () => {
    await loadEditor(); // default canned DOC has no binding fields
    click($("wfSaveBtn"));
    await waitFor(() => fetchCalls.some((c) => opOf(c) === "workflow.save"));
    const save = fetchCalls.find((c) => opOf(c) === "workflow.save")!;
    const doc = (save.body as Record<string, unknown>).doc as Record<
      string,
      unknown
    >;
    // currentDoc() emits `undefined` for absent bindings; JSON.stringify
    // drops them, so the server never sees phantom keys.
    expect("command" in doc).toBe(false);
    expect("tool" in doc).toBe(false);
    expect("toolDescription" in doc).toBe(false);
    expect(doc).toEqual(DOC);
  });
});

describe("editor: arg-key rename (commits on change, not per keystroke)", () => {
  it("keeps the element + old key on input; re-keys and re-renders on change", async () => {
    await loadEditorWithDoc(ARG_DOC);
    // Boot lands on the workflow-level inspector (nothing selected),
    // which is where the args section renders.
    const keyInput = document.querySelector(
      'input[data-argkey="input"]',
    ) as HTMLInputElement;
    expect(keyInput).not.toBeNull();
    keyInput.focus();
    // Keystrokes of a longer rename: the field being typed into must
    // survive (no row re-render), and the doc must still hold the old key.
    keyInput.value = "sou";
    keyInput.dispatchEvent(new Event("input", { bubbles: true }));
    expect(keyInput.isConnected).toBe(true);
    expect(Object.keys(wfState().state.doc.args)).toEqual(["input"]);
    keyInput.value = "source";
    keyInput.dispatchEvent(new Event("input", { bubbles: true }));
    expect(keyInput.isConnected).toBe(true);
    expect(Object.keys(wfState().state.doc.args)).toEqual(["input"]);

    // Commit (blur / Enter): the re-key lands in the doc AND in history…
    keyInput.dispatchEvent(new Event("change", { bubbles: true }));
    const st = wfState();
    expect(Object.keys(st.state.doc.args)).toEqual(["source"]);
    expect(st.state.doc.args["source"]).toEqual(ARG_DOC.args["input"]);
    expect(st.state.history?.canUndo).toBe(true);
    // …and the inspector re-renders the row under the new key.
    const rekeyed = document.querySelector(
      'input[data-argkey="source"]',
    ) as HTMLInputElement;
    expect(rekeyed).not.toBeNull();
    expect(rekeyed.value).toBe("source");
    expect(document.querySelector('input[data-argkey="input"]')).toBeNull();
  });

  it("blank key snaps back on change (doc untouched, no history entry)", async () => {
    await loadEditorWithDoc(ARG_DOC);
    const keyInput = document.querySelector(
      'input[data-argkey="input"]',
    ) as HTMLInputElement;
    keyInput.focus();
    keyInput.value = "";
    keyInput.dispatchEvent(new Event("change", { bubbles: true }));
    expect(Object.keys(wfState().state.doc.args)).toEqual(["input"]);
    expect(wfState().state.history?.canUndo).toBe(false);
    // The re-rendered row shows the key input restored to the old key.
    const snapped = document.querySelector(
      'input[data-argkey="input"]',
    ) as HTMLInputElement;
    expect(snapped).not.toBeNull();
    expect(snapped.value).toBe("input");
  });
});

describe("editor: click-to-wire state machine", () => {
  it("selects a node on click; Start wiring + target click adds the edge", async () => {
    await loadEditor();
    click(nodeEl("code2"));
    const st = wfState();
    expect(st.state.selectedNode).toBe("code2");
    expect(nodeEl("code2")?.className).toContain("selected");

    // The node inspector is up — start wiring from code2… but code2 has no
    // outgoing edge; wiring code2→code1 would create a cycle (the validator
    // would flag it, the machine still allows the click). Wire code1→code2
    // instead: select code1, start wiring, click code2 (edge already
    // exists → no duplicate).
    click(nodeEl("code1"));
    click(document.querySelector('button[data-act="wire"]')!);
    expect(wfState().state.wiringFrom).toBe("code1");
    expect(nodeEl("code1")?.className).toContain("wire-mode");

    // Target already wired → clicking it must NOT duplicate the edge.
    click(nodeEl("code2"));
    const st2 = wfState();
    expect(st2.state.wiringFrom).toBeNull();
    expect(st2.state.doc.edges).toEqual([{ from: "code1", to: "code2" }]);

    // Esc cancels an in-progress wire.
    click(nodeEl("code1"));
    click(document.querySelector('button[data-act="wire"]')!);
    expect(wfState().state.wiringFrom).toBe("code1");
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    expect(wfState().state.wiringFrom).toBeNull();
  });

  it("adds a NEW edge and deletes it via the edge inspector", async () => {
    await loadEditor();
    // Select code2, start wiring, click code1 → new edge code2→code1
    // (a cycle — the machine allows it; the validator would report it).
    click(nodeEl("code2"));
    click(document.querySelector('button[data-act="wire"]')!);
    click(nodeEl("code1"));
    let st = wfState();
    expect(st.state.doc.edges).toEqual([
      { from: "code1", to: "code2" },
      { from: "code2", to: "code1" },
    ]);
    expect(st.state.selectedEdge).toBe(1);
    // The edge inspector is up — delete the new edge.
    click(document.querySelector('button[data-act="deledge"]')!);
    st = wfState();
    expect(st.state.doc.edges).toEqual([{ from: "code1", to: "code2" }]);
    expect(st.state.selectedEdge).toBeNull();
  });

  it("enforces the gate single-outgoing rule at click time", async () => {
    await loadEditor();
    // Add a gate node (workflow-level inspector: "＋ gate").
    click(
      document.querySelector('button[data-act="addnode"][data-type="gate"]')!,
    );
    const st = wfState();
    const gateId = Object.keys(st.state.doc.nodes).find(
      (id) => (st.state.doc.nodes[id] as { type?: string }).type === "gate",
    );
    expect(gateId).toBeDefined();
    // Gate has no outgoing edge yet: wire gate → code2 (allowed).
    click(nodeEl(gateId!));
    click(document.querySelector('button[data-act="wire"]')!);
    click(nodeEl("code2"));
    // Second outgoing attempt from the same gate is refused with a flash.
    click(nodeEl(gateId!));
    click(document.querySelector('button[data-act="wire"]')!);
    click(nodeEl("code1"));
    const st2 = wfState();
    const gateOut = st2.state.doc.edges.filter((e) => e.from === gateId);
    expect(gateOut).toHaveLength(1);
    expect($("wfValidateStatus").textContent).toMatch(/exactly one outgoing/);
  });

  it("clicking a wire selects it (edge inspector); empty click clears", async () => {
    await loadEditor();
    const path = edgePath(0);
    expect(path).not.toBeNull();
    click(path);
    expect(wfState().state.selectedEdge).toBe(0);
    expect(wfState().state.selectedNode).toBeNull();
    // Click the graph background → clear selection.
    click($("wfGraphArea"));
    expect(wfState().state.selectedEdge).toBeNull();
  });

  it("a switch node edits cases and auto-labels its outgoing wires", async () => {
    await loadEditor();
    click(
      document.querySelector('button[data-act="addnode"][data-type="switch"]')!,
    );
    const swId = Object.keys(wfState().state.doc.nodes).find(
      (id) =>
        (wfState().state.doc.nodes[id] as { type?: string }).type === "switch",
    );
    expect(swId).toBeDefined();
    const sw0 = wfState().state.doc.nodes[swId!] as { cases?: unknown[] };
    expect(sw0.cases).toEqual([{ label: "default", default: true }]);

    // Add a second case → label "case2" with an equals operator.
    click(document.querySelector('button[data-act="addcase"]')!);
    const sw1 = wfState().state.doc.nodes[swId!] as {
      cases?: { label?: string }[];
    };
    expect(sw1.cases?.map((c) => c?.label)).toEqual(["default", "case2"]);

    // Wiring from the switch auto-assigns the next unwired case label.
    click(nodeEl(swId!));
    click(document.querySelector('button[data-act="wire"]')!);
    click(nodeEl("code1"));
    click(nodeEl(swId!));
    click(document.querySelector('button[data-act="wire"]')!);
    click(nodeEl("code2"));
    const st = wfState();
    expect(
      st.state.doc.edges.filter((e) => e.from === swId).map((e) => e.label),
    ).toEqual(["default", "case2"]);
  });
});

describe("editor: {{ref}} chips (attribute escaping + insert)", () => {
  it("escapes HTML-special chars in data-ref and inserts the decoded ref", async () => {
    await loadEditor();
    // Add a subagent node and wire code1 → it: the node inspector then
    // lists the wired input as a {{ref}} chip.
    click(
      document.querySelector(
        'button[data-act="addnode"][data-type="subagent"]',
      )!,
    );
    const subId = Object.keys(wfState().state.doc.nodes).find(
      (id) =>
        (wfState().state.doc.nodes[id] as { type?: string }).type ===
        "subagent",
    )!;
    click(nodeEl("code1"));
    click(document.querySelector('button[data-act="wire"]')!);
    click(nodeEl(subId));
    // Select the subagent → its inspector shows the {{code1}} chip.
    click(nodeEl(subId));
    const chip = document.querySelector("button.wf-chip[data-ref]")!;
    expect(((chip as any).dataset as any).ref).toBe("{{code1}}");
    // Normal refs render byte-identical (no entities in the markup).
    expect(chip.outerHTML).toContain('data-ref="{{code1}}"');

    // Add a workflow arg whose NAME carries HTML-special characters
    // (arg keys come from user-authored JSON — they reach chipHtml raw).
    click($("wfGraphArea")); // empty click → workflow-level inspector
    click(document.querySelector('button[data-act="addarg"]')!);
    const argKey = document.querySelector(
      "input[data-argkey]",
    ) as HTMLInputElement;
    argKey.value = 'a&"b';
    // Arg-key renames commit on `change` (blur / Enter), not on every
    // keystroke — the dispatch below is the commit, not a live re-key.
    argKey.dispatchEvent(new Event("change", { bubbles: true }));

    // Re-select the subagent: the arg chip is escaped in the markup…
    click(nodeEl(subId));
    const argChip = [
      ...document.querySelectorAll("button.wf-chip[data-ref]"),
    ].find((c) => ((c as any).dataset as any).ref === '{{args.a&"b}}')!;
    expect(argChip.outerHTML).toContain("{{args.a&amp;&quot;b}}");
    // …and the DOM decodes the attribute back to the original ref (the
    // pre-fix markup terminated the attribute at the first raw `").
    expect(((argChip as any).dataset as any).ref).toBe('{{args.a&"b}}');
    // Clicking the chip inserts the decoded {{ref}} into the task field.
    const ta = document.querySelector(
      'textarea[data-field="task"]',
    ) as HTMLTextAreaElement;
    click(argChip);
    expect(ta.value).toBe('{{args.a&"b}}');
    expect((wfState().state.doc.nodes[subId] as { task?: string }).task).toBe(
      '{{args.a&"b}}',
    );
  });
});

describe("WfHistory (pure module)", () => {
  type WfHistoryCtor = new (opts?: { cap?: number }) => {
    reset(doc: unknown): void;
    commit(doc: unknown): boolean;
    undo(): unknown;
    redo(): unknown;
    canUndo: boolean;
    canRedo: boolean;
    cap: number;
    current: unknown;
    past: unknown[];
    future: unknown[];
  };
  const makeHistory = (opts?: { cap?: number }) =>
    new (window as unknown as { WfHistory: WfHistoryCtor }).WfHistory(opts);

  it("pushes snapshots on real changes, skips no-ops", () => {
    const h = makeHistory();
    h.reset({ n: 0 });
    expect(h.canUndo).toBe(false);
    expect(h.commit({ n: 0 })).toBe(false); // identical → no-op
    expect(h.commit({ n: 1 })).toBe(true);
    expect(h.commit({ n: 1 })).toBe(false); // identical → no-op
    expect(h.canUndo).toBe(true);
  });

  it("undo/redo restore previous documents as clones", () => {
    const h = makeHistory();
    h.reset({ n: 0 });
    h.commit({ n: 1 });
    const a = h.undo() as { n: number };
    expect(a).toEqual({ n: 0 });
    expect(h.canRedo).toBe(true);
    h.commit({ n: 2 }); // a fresh change clears the redo stack
    expect(h.canRedo).toBe(false);
    h.undo();
    const b = h.redo() as { n: number };
    expect(b).toEqual({ n: 2 });
    // Returned documents are clones (mutating them must not touch history).
    b.n = 99;
    expect(h.undo()).toEqual({ n: 0 }); // C0 restored intact
  });

  it("handles an empty document and normalizes constructor options", () => {
    const empty = makeHistory();
    expect(empty.commit({ n: 1 })).toBe(false);
    expect(empty.undo()).toBeNull();
    expect(empty.redo()).toBeNull();
    empty.reset(null);
    expect(empty.current).toBeNull();

    expect(makeHistory({ cap: 2.9 }).cap).toBe(2);
    expect(makeHistory({ cap: 0 }).cap).toBe(100);
    expect(makeHistory({ cap: "2" as unknown as number }).cap).toBe(100);
    expect(makeHistory(null as unknown as { cap?: number }).cap).toBe(100);
  });

  it("evicts the oldest snapshot during commit and redo when the cap shrinks", () => {
    const h = makeHistory({ cap: 2 });
    h.reset({ n: 0 });
    h.commit({ n: 1 });
    h.commit({ n: 2 });
    h.commit({ n: 3 });
    expect(h.past).toEqual([{ n: 1 }, { n: 2 }]);

    expect(h.undo()).toEqual({ n: 2 });
    expect(h.undo()).toEqual({ n: 1 });
    expect(h.future).toEqual([{ n: 2 }, { n: 3 }]);

    // Redo normally restores the past length. Lowering the cap makes the
    // redo path enforce its bound too, dropping the oldest snapshot.
    h.cap = 1;
    expect(h.redo()).toEqual({ n: 2 });
    expect(h.redo()).toEqual({ n: 3 });
    expect(h.past).toEqual([{ n: 2 }]);
    expect(h.canRedo).toBe(false);
  });

  it("caps the past stack and resets on template/open", () => {
    const h = makeHistory({ cap: 3 });
    h.reset({ n: 0 });
    for (let i = 1; i <= 5; i++) h.commit({ n: i });
    expect(h.past.length).toBe(3);
    // oldest surviving snapshot is n=2 (n=0, n=1 evicted by the cap)
    let d: unknown = (h as any).current as any;
    while (h.canUndo) d = h.undo();
    expect(d).toEqual({ n: 2 });
    h.reset({ fresh: true });
    expect(h.canUndo).toBe(false);
    expect(h.canRedo).toBe(false);
    expect(h.commit({ fresh: true })).toBe(false);
  });
});

describe("editor: mutation helper edge branches", () => {
  it("creates every node kind and allocates unique ids", async () => {
    await loadEditor();
    const app = (window as any).__wf;
    const { state, ops } = app;
    for (const type of [
      "subagent",
      "split",
      "join",
      "switch",
      "if",
      "action",
      "prompt",
      "unknown",
    ])
      ops.addNode(type);
    ops.addNode("code");
    ops.addNode("code");

    expect(state.doc.nodes.subagent).toMatchObject({
      type: "subagent",
      agent: "",
      task: "",
    });
    expect(state.doc.nodes.split).toMatchObject({
      type: "split",
      input: "",
      delimiter: "-",
      trim: true,
      dropEmpty: true,
    });
    expect(state.doc.nodes.join).toMatchObject({
      type: "join",
      input: "",
      delimiter: "\n",
    });
    expect(state.doc.nodes.switch.cases).toEqual([
      { label: "default", default: true },
    ]);
    expect(state.doc.nodes.if).toEqual({ type: "if", input: "" });
    expect(state.doc.nodes.action).toEqual({
      type: "action",
      action: "notify",
      message: "",
    });
    expect(state.doc.nodes.prompt).toEqual({ type: "prompt", prompt: "" });
    expect(state.doc.nodes.unknown).toEqual({ type: "unknown", prompt: "" });
    expect(state.doc.nodes.code).toEqual({ type: "code", code: "" });
    expect(state.doc.nodes.code3).toEqual({ type: "code", code: "" });
  });

  it("renames nodes through malformed edges and every template-bearing field", async () => {
    await loadEditor();
    const app = (window as any).__wf;
    const { state, ops } = app;
    state.doc.nodes = {
      code1: { type: "code" },
      split: { type: "split", input: "code1" },
      join: { type: "join", input: "other" },
      sub: { type: "subagent", task: "{{ code1 }}" },
      sw: { type: "switch", input: "{{code1}}" },
      gate: { type: "gate", prompt: "{{code1}}" },
      notify: { type: "action", action: "notify", message: "{{code1}}" },
      write: {
        type: "action",
        action: "write_file",
        content: "{{code1}}",
      },
      bad: null,
      primitive: 7,
    };
    state.doc.edges = [
      null,
      42,
      { from: "code1", to: "split" },
      { from: "join", to: "code1" },
    ];
    state.positions = { code1: { x: 10, y: 20 } };
    state.selectedNode = "code1";

    ops.renameNode("missing", "unused");
    ops.renameNode("code1", "  ");
    ops.renameNode("code1", "code1");
    ops.renameNode("code1", "split");
    expect(state.doc.nodes.code1).toBeDefined();

    ops.renameNode("code1", "  renamed  ");
    expect(state.doc.nodes.renamed).toEqual({ type: "code" });
    expect(state.doc.nodes.code1).toBeUndefined();
    expect(state.doc.edges[2].from).toBe("renamed");
    expect(state.doc.edges[3].to).toBe("renamed");
    expect(state.doc.nodes.split.input).toBe("renamed");
    expect(state.doc.nodes.join.input).toBe("other");
    expect(state.doc.nodes.sub.task).toBe("{{ renamed }}");
    expect(state.doc.nodes.sw.input).toBe("{{renamed}}");
    expect(state.doc.nodes.gate.prompt).toBe("{{renamed}}");
    expect(state.doc.nodes.notify.message).toBe("{{renamed}}");
    expect(state.doc.nodes.write.content).toBe("{{renamed}}");
    expect(state.positions.renamed).toEqual({ x: 10, y: 20 });
    expect(state.positions.code1).toBeUndefined();
    expect(state.selectedNode).toBe("renamed");
  });

  it("assigns switch and if edge labels and enforces gate fan-out", async () => {
    await loadEditor();
    const app = (window as any).__wf;
    const { state, ops } = app;
    state.doc.nodes = {
      a: { type: "code" },
      b: { type: "code" },
      sw: {
        type: "switch",
        cases: [
          { label: "default", default: true },
          { label: "case2", equals: "x" },
          { label: "case3" },
        ],
      },
      if: { type: "if" },
      gate: { type: "gate" },
    };
    state.doc.edges = null;

    ops.addEdge("a", "a");
    ops.addEdge("", "b");
    ops.addEdge("a", "b");
    ops.addEdge("a", "b");
    expect(state.doc.edges).toEqual([{ from: "a", to: "b" }]);

    ops.addEdge("sw", "a");
    ops.addEdge("sw", "b");
    expect(state.doc.edges.slice(1).map((e: any) => e.label)).toEqual([
      "default",
      "case2",
    ]);

    ops.addEdge("if", "a");
    ops.addEdge("if", "b");
    expect(state.doc.edges.slice(3).map((e: any) => e.label)).toEqual([
      "true",
      "false",
    ]);

    ops.addEdge("gate", "a");
    ops.addEdge("gate", "b");
    expect(state.doc.edges.filter((e: any) => e.from === "gate")).toHaveLength(
      1,
    );
    expect($("wfValidateStatus").textContent).toBe(
      "gate nodes have exactly one outgoing edge",
    );
  });

  it("edits switch cases through label, operator, and value fallbacks", async () => {
    await loadEditor();
    const app = (window as any).__wf;
    const { state, ops } = app;
    state.doc.nodes = {
      sw: { type: "switch" },
      a: { type: "code" },
    };
    state.doc.edges = [];
    state.selectedNode = "sw";

    ops.addCase();
    expect(state.doc.nodes.sw.cases).toEqual([{ label: "case1", equals: "" }]);
    state.doc.nodes.sw.cases = [
      { label: "case2", equals: "x" },
      { label: "case3", matches: "y" },
    ];
    ops.addCase();
    expect(state.doc.nodes.sw.cases[2].label).toBe("case4");
    ops.deleteCase("case2");
    expect(state.doc.nodes.sw.cases.map((c: any) => c.label)).toEqual([
      "case3",
      "case4",
    ]);

    const target = (dataset: Record<string, string>, value: string) => ({
      dataset,
      value,
    });
    state.doc.edges.push({ from: "sw", to: "a", label: "case4" });
    ops.onCaseInput(target({ casekey: "case4" }, "  renamed  "));
    expect(state.doc.nodes.sw.cases[1].label).toBe("renamed");
    expect(state.doc.edges[0].label).toBe("renamed");

    const unchanged = target({ casekey: "renamed" }, "renamed");
    ops.onCaseInput(unchanged);
    expect(unchanged.value).toBe("renamed");
    const clash = target({ casekey: "renamed" }, "case3");
    ops.onCaseInput(clash);
    expect(clash.value).toBe("renamed");

    ops.onCaseInput(target({ caseop: "renamed" }, "default"));
    expect(state.doc.nodes.sw.cases[1].default).toBe(true);
    ops.onCaseInput(target({ caseop: "renamed" }, "matches"));
    expect(state.doc.nodes.sw.cases[1].matches).toBe("");
    ops.onCaseInput(target({ caseval: "renamed" }, "abc"));
    expect(state.doc.nodes.sw.cases[1].matches).toBe("abc");

    state.selectedNode = null;
    ops.addCase();
    ops.deleteCase("renamed");
    expect(state.doc.nodes.sw.cases).toHaveLength(2);
  });
});

describe("editor: undo/redo (history integration)", () => {
  const nodeCount = () => Object.keys(wfState().state.doc.nodes).length;
  const key = (k: KeyboardEventInit) =>
    document.dispatchEvent(new KeyboardEvent("keydown", k));

  it("Ctrl+Z undoes a structural change, Ctrl+Shift+Z redoes it", async () => {
    await loadEditor();
    expect(nodeCount()).toBe(2);
    click(
      document.querySelector('button[data-act="addnode"][data-type="code"]')!,
    );
    expect(nodeCount()).toBe(3);
    expect(($("wfUndoBtn") as any).disabled as any).toBe(false);
    expect(($("wfRedoBtn") as any).disabled as any).toBe(true);

    key({ key: "z", ctrlKey: true });
    expect(nodeCount()).toBe(2);
    expect(($("wfUndoBtn") as any).disabled as any).toBe(true);
    expect(($("wfRedoBtn") as any).disabled as any).toBe(false);

    // The toolbar Redo button performs the same redo.
    click($("wfRedoBtn"));
    expect(nodeCount()).toBe(3);
    expect(($("wfRedoBtn") as any).disabled as any).toBe(true);
    // Undo again, then redo with Ctrl+Y and with Ctrl+Shift+Z.
    key({ key: "z", ctrlKey: true });
    expect(nodeCount()).toBe(2);
    key({ key: "y", ctrlKey: true });
    expect(nodeCount()).toBe(3);
    key({ key: "z", ctrlKey: true });
    expect(nodeCount()).toBe(2);
    key({ key: "z", ctrlKey: true, shiftKey: true });
    expect(nodeCount()).toBe(3);
  });

  it("loading a template resets history (no undo across the reset)", async () => {
    await loadEditor();
    click(
      document.querySelector('button[data-act="addnode"][data-type="code"]')!,
    );
    expect(nodeCount()).toBe(3);

    const sel = $("wfTemplateSel");
    (sel as any).value = "split-review";
    sel.dispatchEvent(new Event("change", { bubbles: true }));
    await waitFor(() => wfState().state.history?.canUndo === false);
    // The graph was replaced by the template doc.
    expect(nodeCount()).toBe(2);
    key({ key: "z", ctrlKey: true });
    expect(nodeCount()).toBe(2); // nothing to undo
  });

  it("a field edit commits on change and undoes cleanly", async () => {
    await loadEditor();
    click(nodeEl("code1"));
    // The code node has a data-field=code textarea.
    const ta = document.querySelector(
      'textarea[data-field="code"]',
    ) as HTMLTextAreaElement;
    expect(ta).not.toBeNull();
    ta.value = ta.value + " // edited";
    ta.dispatchEvent(new Event("input", { bubbles: true }));
    // Not yet committed — still no history entry.
    expect(wfState().state.history?.canUndo).toBe(false);
    ta.dispatchEvent(new Event("change", { bubbles: true }));
    expect(wfState().state.history?.canUndo).toBe(true);
    key({ key: "z", ctrlKey: true });
    const ta2 = document.querySelector(
      'textarea[data-field="code"]',
    ) as HTMLTextAreaElement;
    expect(ta2.value.endsWith("// edited")).toBe(false);
  });
});

describe("editor: malformed graph ids and named-open trust failures", () => {
  it("renders newline, quote, backslash and __proto__ node ids", async () => {
    const doc = JSON.parse(`{
      "name":"my-wf",
      "nodes": {
        "code1": {"type":"code","code":"(ctx) => 'x'"},
        "__proto__": {"type":"code"},
        "line\\nbreak": {"type":"code"},
        "quote\\\"\\\\": {"type":"code"}
      },
      "edges": [{"from":"__proto__","to":"line\\nbreak"}]
    }`);
    await loadEditorWithDoc(doc);
    const ids = [...document.querySelectorAll<HTMLElement>(".wf-node")].map(
      (el) => el.dataset.node,
    );
    expect(ids).toEqual(
      expect.arrayContaining(["__proto__", "line\nbreak", 'quote"\\', "code1"]),
    );
    expect(document.querySelector("#wfWires")!.innerHTML).toContain("wf-wire");
  });

  it("surfaces a named workflow.get trust refusal and disables Run", async () => {
    window.history.replaceState(
      null,
      "",
      "/workflow.html?dir=%2Fwork&name=my-wf",
    );
    fetchRoute = (c) =>
      opOf(c) === "workflow.get"
        ? {
            status: 400,
            json: { ok: false, error: "project is not trusted" },
          }
        : defaultRoute(c);
    evaluateBrowserScript(ESC_SRC, join(here, "esc.js"));
    evaluateBrowserScript(HISTORY_SRC, join(here, "wf-history.js"));
    evaluateBrowserScript(WORKFLOW_SRC, join(here, "workflow.js"));
    await waitFor(() =>
      $("wfValidateStatus").textContent.includes("project is not trusted"),
    );
    expect(($("wfRunBtn") as HTMLButtonElement).disabled).toBe(true);
    click($("wfRunBtn"));
    await new Promise((r) => setTimeout(r, 0));
    expect(fetchCalls.some((c) => opOf(c) === "workflow.run")).toBe(false);
  });

  it("guards Run during save and ignores a stale status completion by run token", async () => {
    await loadEditor();
    await waitFor(() => !($("wfRunBtn") as HTMLButtonElement).disabled);
    const app = wfState() as any;
    let resolveSave!: (value: unknown) => void;
    const saveResponse = new Promise((resolve) => {
      resolveSave = resolve;
    });
    fetchRoute = (c) => {
      if (opOf(c) === "workflow.validate")
        return { status: 200, json: { ok: true, workflow: {} } };
      if (opOf(c) === "workflow.save")
        return { status: 200, json: saveResponse };
      if (opOf(c) === "workflow.run")
        return { status: 200, json: { ok: true, childId: 91 } };
      if (opOf(c) === "workflow.status")
        return {
          status: 200,
          json: { ok: true, run: null, probe: "transient" },
        };
      return defaultRoute(c);
    };
    const first = app.runWorkflowFromEditor();
    const second = app.runWorkflowFromEditor();
    await waitFor(
      () => fetchCalls.filter((c) => opOf(c) === "workflow.save").length === 1,
    );
    expect(fetchCalls.filter((c) => opOf(c) === "workflow.save")).toHaveLength(
      1,
    );
    expect(($("wfRunBtn") as HTMLButtonElement).disabled).toBe(true);
    resolveSave({ ok: true, path: "/fake/path.json" });
    await Promise.all([first, second]);
    await waitFor(() => fetchCalls.some((c) => opOf(c) === "workflow.run"));
    expect(fetchCalls.filter((c) => opOf(c) === "workflow.run")).toHaveLength(
      1,
    );

    // Start a status request for the old run, then replace the run token and
    // child before resolving it. Its terminal response must not repaint the
    // new run's status or schedule another old timer.
    let resolveOld!: (value: unknown) => void;
    const oldResponse = new Promise((resolve) => {
      resolveOld = resolve;
    });
    fetchRoute = (c) =>
      opOf(c) === "workflow.status"
        ? { status: 200, json: oldResponse }
        : defaultRoute(c);
    app.state.runChild = 91;
    app.state.runToken = 100;
    app.state.runStopped = false;
    app.state.runPollInFlight = null;
    const oldPoll = app.pollEditorRun(91, 100);
    await waitFor(() => fetchCalls.some((c) => opOf(c) === "workflow.status"));
    app.state.runToken = 101;
    app.state.runChild = 92;
    app.state.runPollInFlight = null;
    resolveOld({
      ok: true,
      run: { runId: "old-run", status: "ok", nodes: {} },
    });
    await oldPoll;
    expect($("wfRunStatus").textContent).not.toContain("old-run");
  });
  it("does not spawn a run when the document changes during save", async () => {
    await loadEditor();
    await waitFor(() => !(($("wfRunBtn") as any).disabled as any));
    const app = wfState() as any;
    let resolveSave!: (value: unknown) => void;
    const saveResponse = new Promise((resolve) => {
      resolveSave = resolve;
    });
    fetchRoute = (c) => {
      if (opOf(c) === "workflow.validate")
        return { status: 200, json: { ok: true } };
      if (opOf(c) === "workflow.save")
        return { status: 200, json: saveResponse };
      return defaultRoute(c);
    };
    const running = app.runWorkflowFromEditor();
    await waitFor(() => fetchCalls.some((c) => opOf(c) === "workflow.save"));
    app.ops.addNode("code3");
    resolveSave({ ok: true, path: "/fake/path.json" });
    await running;
    expect(fetchCalls.some((c) => opOf(c) === "workflow.run")).toBe(false);
    expect($("wfValidateStatus").textContent).toContain(
      "document changed; save again",
    );
  });

  it("starts a new editor poll for a new token without clearing the old in-flight request", async () => {
    await loadEditor();
    const app = wfState() as any;
    let resolveOld!: (value: unknown) => void;
    let resolveNew!: (value: unknown) => void;
    const oldResponse = new Promise((resolve) => {
      resolveOld = resolve;
    });
    const newResponse = new Promise((resolve) => {
      resolveNew = resolve;
    });
    fetchRoute = (c) => {
      if (opOf(c) === "workflow.status") {
        const child = (c.body as Record<string, unknown>).child;
        return {
          status: 200,
          json: child === 91 ? oldResponse : newResponse,
        };
      }
      return defaultRoute(c);
    };
    app.state.runChild = 91;
    app.state.runToken = 100;
    app.state.runStopped = false;
    app.state.runPollInFlight = null;
    const oldPoll = app.pollEditorRun(91, 100);
    await waitFor(() =>
      fetchCalls.some(
        (c) =>
          opOf(c) === "workflow.status" &&
          (c.body as Record<string, unknown>).child === 91,
      ),
    );
    app.state.runToken = 101;
    app.state.runChild = 92;
    app.state.runStopped = false;
    // Deliberately leave runPollInFlight pointing at the old request.
    const newPoll = app.pollEditorRun(92, 101);
    await waitFor(() =>
      fetchCalls.some(
        (c) =>
          opOf(c) === "workflow.status" &&
          (c.body as Record<string, unknown>).child === 92,
      ),
    );
    resolveOld({
      ok: true,
      run: { runId: "old-run", status: "ok", nodes: {} },
    });
    await oldPoll;
    expect($("wfRunStatus").textContent).not.toContain("old-run");
    resolveNew({
      ok: true,
      run: { runId: "new-run", status: "running", nodes: {} },
    });
    await newPoll;
    expect($("wfRunStatus").textContent).toContain("new-run");
    app.state.runStopped = true;
    if (app.state.runTimer !== null) clearTimeout(app.state.runTimer);
  });
});

describe("editor: free-form canvas, complete rename rewrites, and inspector fixes", () => {
  function pointer(
    target: EventTarget,
    type: string,
    x: number,
    y: number,
  ): void {
    target.dispatchEvent(
      new MouseEvent(type, {
        bubbles: true,
        button: 0,
        clientX: x,
        clientY: y,
      }),
    );
  }

  it("drags nodes, pans, zooms, and resets to auto layout without adding view state to the doc", async () => {
    await loadEditor();
    const st = wfState();
    const original = { ...st.state.positions.code1 };
    pointer(nodeEl("code1")!, "pointerdown", 10, 10);
    pointer(document, "pointermove", 60, 45);
    pointer(document, "pointerup", 60, 45);
    expect(st.state.positions.code1.x).toBe(original.x + 50);
    expect(st.state.positions.code1.y).toBe(original.y + 35);

    const viewport = $("wfGraphViewport");
    pointer(viewport, "pointerdown", 100, 100);
    pointer(document, "pointermove", 130, 140);
    pointer(document, "pointerup", 130, 140);
    expect(st.state.graphView.x).toBe(30);
    expect(st.state.graphView.y).toBe(40);

    st.autoLayoutGraph();
    expect(st.state.positions.code1).toEqual(original);
    expect(st.state.graphView).toEqual({ x: 0, y: 0, scale: 1 });
    st.zoomGraph(1.5);
    expect(st.state.graphView.scale).toBe(1.5);
    expect($("wfGraphCanvas").style.transform).toContain("scale(1.5)");
    expect(JSON.stringify(st.state.doc)).not.toContain("positions");
  });

  it("throttles drag rendering with rAF and flushes the final pointer position", async () => {
    await loadEditor();
    const st = wfState();
    const original = { ...st.state.positions.code1 };
    const frames = new Map<number, FrameRequestCallback>();
    let nextFrame = 1;
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      const id = nextFrame++;
      frames.set(id, cb);
      return id;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => {
      frames.delete(id);
    });
    const draggedNode = nodeEl("code1")!;
    let heightReads = 0;
    Object.defineProperty(draggedNode, "offsetHeight", {
      configurable: true,
      get: () => {
        heightReads += 1;
        return 80;
      },
    });
    ((st.state as any).graphMeasurements as any).clear();
    pointer(draggedNode, "pointerdown", 10, 10);
    pointer(document, "pointermove", 20, 20);
    pointer(document, "pointermove", 40, 40);
    expect(frames.size).toBe(1);
    expect(st.state.positions.code1.x).toBe(original.x);
    const [id, callback] = frames.entries().next().value!;
    frames.delete(id);
    callback(0);
    expect(st.state.positions.code1.x).toBe(original.x + 30);

    pointer(document, "pointermove", 60, 60);
    pointer(document, "pointerup", 60, 60);
    expect(st.state.positions.code1.x).toBe(original.x + 50);
    expect(st.state.positions.code1.y).toBe(original.y + 50);
    expect(frames.size).toBe(0);
    expect(heightReads).toBe(1);
  });

  it("renames node and arg refs in every runner template field", async () => {
    const doc = {
      name: "my-wf",
      version: 1,
      args: { x: { type: "string", required: false } },
      nodes: {
        code1: { type: "code", code: "boot fixture" },
        old: { type: "code", code: "{{ old }}" },
        sub: {
          type: "subagent",
          task: "{{old}} {{ old }} {{oldish}} {{args.x}}",
        },
        sw: {
          type: "switch",
          input: "{{ old }} {{args.x}}",
          cases: [{ label: "default", default: true }],
        },
        iff: { type: "if", input: "{{old}}" },
        gate: { type: "gate", prompt: "{{ old }}" },
        notify: {
          type: "action",
          action: "notify",
          message: "{{old}} {{ args.x }}",
        },
        write: {
          type: "action",
          action: "write_file",
          path: "{{old}}",
          content: "{{ old }} {{args.x}}",
        },
        split: { type: "split", input: "old", delimiter: "-" },
        join: { type: "join", input: "old", delimiter: "\\n" },
      },
      edges: [{ from: "old", to: "split" }],
    };
    await loadEditorWithDoc(doc);
    wfState().ops.renameNode("old", "new");
    const nodes = wfState().state.doc.nodes as Record<
      string,
      Record<string, unknown>
    >;
    expect(nodes.sub.task).toBe("{{new}} {{ new }} {{oldish}} {{args.x}}");
    expect(nodes.sw.input).toBe("{{ new }} {{args.x}}");
    expect(nodes.iff.input).toBe("{{new}}");
    expect(nodes.gate.prompt).toBe("{{ new }}");
    expect(nodes.notify.message).toBe("{{new}} {{ args.x }}");
    expect(nodes.write.content).toBe("{{ new }} {{args.x}}");
    expect(nodes.write.path).toBe("{{old}}");
    expect(nodes.split.input).toBe("new");
    expect(nodes.join.input).toBe("new");
    expect(nodes.old).toBeUndefined();
    expect(nodes.new.code).toBe("{{ old }}"); // code bodies are not templates

    wfState().ops.onArgKeyChange({
      dataset: { argkey: "x" },
      value: "y",
    });
    const renamed = wfState().state.doc.nodes as Record<
      string,
      Record<string, unknown>
    >;
    expect(renamed.sub.task).toContain("{{args.y}}");
    expect(renamed.sw.input).toContain("{{args.y}}");
    expect(renamed.notify.message).toContain("{{ args.y }}");
    expect(renamed.write.content).toContain("{{args.y}}");
  });

  it("rerenders action variants, renders map limits, and commits switch labels on change", async () => {
    const doc = {
      name: "my-wf",
      version: 1,
      args: {},
      nodes: {
        code1: { type: "code", code: "boot fixture" },
        action: { type: "action", action: "notify", message: "hello" },
        source: { type: "code", code: "x" },
        target: { type: "code", code: "y" },
        sw: {
          type: "switch",
          input: "x",
          cases: [{ label: "default", default: true }],
        },
      },
      edges: [
        { from: "source", to: "target", kind: "map", limit: 4 },
        { from: "sw", to: "target", label: "default" },
      ],
    };
    await loadEditorWithDoc(doc);
    click(nodeEl("action")!);
    const kind = document.querySelector(
      'select[data-field="action"]',
    ) as HTMLSelectElement;
    kind.value = "write_file";
    kind.dispatchEvent(new Event("input", { bubbles: true }));
    expect(
      document.querySelector('textarea[data-field="content"]'),
    ).not.toBeNull();
    expect(document.querySelector('textarea[data-field="message"]')).toBeNull();

    click(edgePath(0)!);
    const limit = document.querySelector(
      'input[data-field="limit"]',
    ) as HTMLInputElement;
    expect(limit.value).toBe("4");
    limit.value = "7";
    limit.dispatchEvent(new Event("input", { bubbles: true }));
    expect((wfState().state.doc.edges[0] as { limit: number }).limit).toBe(7);

    click(nodeEl("sw")!);
    const label = document.querySelector(
      'input[data-casekey="default"]',
    ) as HTMLInputElement;
    label.focus();
    label.value = "renamed";
    label.dispatchEvent(new Event("input", { bubbles: true }));
    expect(document.querySelector('input[data-casekey="default"]')).toBe(label);
    label.dispatchEvent(new Event("change", { bubbles: true }));
    expect(
      (wfState().state.doc.nodes.sw as { cases: Array<{ label: string }> })
        .cases[0].label,
    ).toBe("renamed");
  });

  it("prompts for the dashboard password on an editor 401", async () => {
    fetchRoute = (c) => {
      const op = opOf(c);
      if (
        op === "workflow.agents" ||
        op === "workflow.templates" ||
        op === "stream_ticket"
      ) {
        return { status: 401, json: { ok: false, error: "password required" } };
      }
      return defaultRoute(c);
    };
    await loadEditor();
    const overlay = document.getElementById("wfAuthOverlay")!;
    expect(overlay).not.toBeNull();
    expect(overlay.querySelector(".auth-error")!.textContent).toBe(
      "password required",
    );
    const input = overlay.querySelector("input") as HTMLInputElement;
    input.value = "wrong";
    (overlay.querySelector("button") as HTMLButtonElement).click();
    await waitFor(
      () =>
        overlay.querySelector(".auth-error")!.textContent === "wrong password",
    );
    const handshake = fetchCalls.find(
      (c) => opOf(c) === "stream_ticket" && c.headers["X-Web-UI-Password"],
    )!;
    expect(handshake.headers["X-Web-UI-Password"]).toBe("wrong");
  });

  it("runs the saved editor document and renders child status", async () => {
    await loadEditor();
    fetchRoute = (c) => {
      if (opOf(c) === "workflow.run")
        return { status: 200, json: { ok: true, childId: 42, pid: 42 } };
      if (opOf(c) === "workflow.status")
        return {
          status: 200,
          json: {
            ok: true,
            run: { runId: "editor-run", status: "running", nodes: {} },
          },
        };
      return defaultRoute(c);
    };
    $("wfRunBtn").click();
    await waitFor(() => fetchCalls.some((c) => opOf(c) === "workflow.run"));
    await waitFor(() => $("wfRunStatus").textContent.includes("editor-run"));
    const run = fetchCalls.find((c) => opOf(c) === "workflow.run")!;
    expect(run.body).toMatchObject({ cwd: "/work", name: "my-wf" });
    expect($("wfRunStatus").textContent).toContain("child 42");
  });

  it("sends cwd for validation and exposes Run/auto-layout controls", async () => {
    await loadEditor();
    const validation = fetchCalls.find((c) => opOf(c) === "workflow.validate")!;
    expect((validation.body as Record<string, unknown>).cwd).toBe("/work");
    expect($("wfRunBtn")).not.toBeNull();
    expect($("wfAutoLayoutBtn")).not.toBeNull();
  });
});

// ---------------------------------------------------------------------------
// esc fallback parity — workflow.js resolves esc LAZILY (window.esc once
// the deferred esc.js module has loaded, its inline fallback in the
// module-load gap). The fallback is what ran in the browser before the
// lazy-bind fix, so its output must stay byte-identical to the canonical
// esc.js — pinned differentially here over the full 5-char set (a drift is
// attribute breakout on the webui surface).
// ---------------------------------------------------------------------------
describe("editor: esc fallback parity (workflow.js vs esc.js)", () => {
  const SAMPLES = [
    "&",
    "<",
    ">",
    '"',
    "'",
    `a&b <c> d"e" f'g'`,
    "/plain/path with spaces",
    "",
  ];

  it("matches the canonical esc.js with and without window.esc (the module-load gap)", async () => {
    await loadEditor();
    const w = window as unknown as {
      esc?: (s: unknown) => string;
      __wf: { esc: (s: unknown) => string };
    };
    // The harness evals esc.js before workflow.js, so window.esc is the
    // canonical module implementation (the browser steady state).
    expect(typeof w.esc).toBe("function");
    const canonical = w.esc!;
    // Steady state: the editor's esc IS the canonical one.
    for (const s of SAMPLES) expect(w.__wf.esc(s)).toBe(canonical(s));
    // Module-load gap (the browser's top-level moment): window.esc absent →
    // the inline fallback must produce byte-identical output.
    delete w.esc;
    try {
      for (const s of SAMPLES) expect(w.__wf.esc(s)).toBe(canonical(s));
    } finally {
      w.esc = canonical;
    }
  });
});
