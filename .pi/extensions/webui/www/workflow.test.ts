// @vitest-environment jsdom
/**
 * Workflow editor tests (plan step 10 — "Unit — editor": layoutGraph
 * column/row determinism, graph-document round-trip, click-to-wire state
 * machine). Same harness pattern as app.test.ts: the classic scripts are
 * re-eval'd with `new Function(src)()` against a jsdom document built from
 * workflow.html (minus its <script> tags), and /api/ops fetches are routed
 * to canned responses so no network or real ports are involved.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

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
  const start = Date.now();
  while (!fn()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timeout");
    await new Promise((r) => setTimeout(r, 10));
  }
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
    history?: { canUndo: boolean; canRedo: boolean } | null;
  };
  layoutGraph: (doc: unknown) => Array<{ depth: number; nodes: string[] }>;
} {
  const w = window as unknown as {
    __wf: {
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
      };
      layoutGraph: (doc: unknown) => Array<{ depth: number; nodes: string[] }>;
    };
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
        json: () => Promise.resolve(structuredClone(canned.json)),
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
  new Function(ESC_SRC)();
  new Function(HISTORY_SRC)();
  new Function(WORKFLOW_SRC)();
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
    // The classic script is eval'd once per test (no ?dir= → boot() returns
    // early after the no-dir notice: no fetches, no listeners). layoutGraph
    // is exposed on window for this harness.
    new Function(WORKFLOW_SRC)();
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
    expect(chip.dataset.ref).toBe("{{code1}}");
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
    ].find((c) => c.dataset.ref === '{{args.a&"b}}')!;
    expect(argChip.outerHTML).toContain("{{args.a&amp;&quot;b}}");
    // …and the DOM decodes the attribute back to the original ref (the
    // pre-fix markup terminated the attribute at the first raw `").
    expect(argChip.dataset.ref).toBe('{{args.a&"b}}');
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

  it("caps the past stack and resets on template/open", () => {
    const h = makeHistory({ cap: 3 });
    h.reset({ n: 0 });
    for (let i = 1; i <= 5; i++) h.commit({ n: i });
    expect(h.past.length).toBe(3);
    // oldest surviving snapshot is n=2 (n=0, n=1 evicted by the cap)
    let d: unknown = h.current;
    while (h.canUndo) d = h.undo();
    expect(d).toEqual({ n: 2 });
    h.reset({ fresh: true });
    expect(h.canUndo).toBe(false);
    expect(h.canRedo).toBe(false);
    expect(h.commit({ fresh: true })).toBe(false);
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
    expect($("wfUndoBtn").disabled).toBe(false);
    expect($("wfRedoBtn").disabled).toBe(true);

    key({ key: "z", ctrlKey: true });
    expect(nodeCount()).toBe(2);
    expect($("wfUndoBtn").disabled).toBe(true);
    expect($("wfRedoBtn").disabled).toBe(false);

    // The toolbar Redo button performs the same redo.
    click($("wfRedoBtn"));
    expect(nodeCount()).toBe(3);
    expect($("wfRedoBtn").disabled).toBe(true);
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
    sel.value = "split-review";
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
