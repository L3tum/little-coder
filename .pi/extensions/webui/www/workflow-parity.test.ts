// @vitest-environment jsdom
/**
 * TUI ↔ web model parity (review follow-up: "Add a parity test: apply the
 * same mutation to both models and assert the resulting docs match").
 *
 * The web workflow editor (workflow.js) and the TUI editor's pure model
 * (workflow-runner/workflow-editor-model.ts) are two implementations of
 * the same doc-mutation semantics (the TUI model was ported from the web
 * code). This test drives the SAME mutation sequence through both — the
 * web side via workflow.js's mutation entry points (the script re-eval'd
 * here exactly as workflow.test.ts does it, minus boot: with no `?dir=`
 * the top-level `boot()` early-returns before any fetch), the TUI side
 * via the exported model functions — and asserts the docs remain
 * JSON-identical after EVERY step, so a future edit that diverges the
 * two editors' behavior (node fields, edge kind/limit/label, switch
 * cases, node/arg renames, delete cascades) fails at the exact step that
 * diverged.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { evaluateBrowserScript } from "./browser-script-harness.js";
import { validateWorkflow } from "../../_shared/workflow-def.mjs";
import {
  addArg,
  addEdge,
  addNode,
  addSwitchCase,
  cloneDoc,
  deleteEdge,
  deleteNode,
  removeArg,
  renameArg,
  renameNode,
  setArgField,
  setEdgeKind,
  setEdgeLabel,
  setEdgeLimit,
  setIfPredicateOp,
  setIfPredicateValue,
  setNodeField,
  setSwitchCaseLabel,
  setSwitchCaseOp,
  setSwitchCaseValue,
  type WorkflowDoc,
} from "../../workflow-runner/workflow-editor-model.js";

const here = dirname(fileURLToPath(import.meta.url));
// Same script-stripping as workflow.test.ts: the classic scripts are
// re-eval'd below; only the DOM shell is installed from workflow.html.
const ESC_SRC = readFileSync(join(here, "esc.js"), "utf8").replace(
  /^\s*export\s*\{\s*esc\s*\};?\s*$/m,
  "",
);
const HISTORY_SRC = readFileSync(join(here, "wf-history.js"), "utf8");
const WORKFLOW_SRC = readFileSync(join(here, "workflow.js"), "utf8");
const WORKFLOW_HTML = readFileSync(join(here, "workflow.html"), "utf8")
  .replace(/<script[\s\S]*?<\/script>/g, "")
  .replace(/<\/?html[^>]*>/g, "")
  .replace(/<\/?body[^>]*>/g, "")
  .replace(/<\/?head[^>]*>|<\/?meta[^>]*>|<\/?title[^>]*>/g, "");

const START: WorkflowDoc = {
  name: "parity",
  version: 1,
  description: "",
  args: {},
  nodes: {},
  edges: [],
};

/** The web model's exposed state + mutation entry points. */
type WfHook = {
  state: {
    doc: Record<string, unknown>;
    selectedNode: string | null;
    selectedEdge: number | null;
    validateTimer: unknown;
  };
  ops: {
    addNode: (type: string) => void;
    deleteNode: (id: string) => void;
    renameNode: (oldId: string, newId: string) => void;
    addEdge: (from: string, to: string) => void;
    deleteEdge: (idx: number) => void;
    addCase: () => void;
    deleteCase: (label: string) => void;
    onFieldInput: (t: {
      dataset: Record<string, string>;
      value?: string;
      checked?: boolean;
    }) => void;
    onCaseInput: (t: {
      dataset: Record<string, string>;
      value: string;
    }) => void;
    onArgInput: (t: {
      dataset: Record<string, string>;
      value?: string;
      checked?: boolean;
    }) => void;
    onArgKeyChange: (t: {
      dataset: Record<string, string>;
      value: string;
    }) => void;
  };
};
const wfHook = (): WfHook => (window as unknown as { __wf: WfHook }).__wf;

// The TUI model's doc, advanced step by step.
let tui: WorkflowDoc;

const json = (d: unknown): string => JSON.stringify(d);

/** Both docs must be byte-identical in JSON (key order included — both
 *  sides build node/arg defs with the same literal order). */
const expectParity = (label: string): void => {
  expect(json(wfHook().state.doc), `doc parity after: ${label}`).toBe(
    json(tui),
  );
};

describe("workflow editor: TUI ↔ web model parity", () => {
  beforeEach(() => {
    document.body.innerHTML = WORKFLOW_HTML;
    // Absorb the debounced doValidate() each web mutation schedules —
    // the real route would hit a live server; the harness never needs the
    // result (parity is asserted on the doc, not the validation reply).
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve({ ok: true, workflow: {} }),
        } as Response),
      ),
    );
    if (!Element.prototype.scrollIntoView) {
      Element.prototype.scrollIntoView = () => {};
    }
    // Load order matches workflow.html: esc → wf-history → workflow.
    // Use the same sourceURL instrumentation as the other browser-script
    // suites so the parity mutations are included in V8 coverage.
    evaluateBrowserScript(ESC_SRC, join(here, "esc.js"));
    evaluateBrowserScript(HISTORY_SRC, join(here, "wf-history.js"));
    evaluateBrowserScript(WORKFLOW_SRC, join(here, "workflow.js"));
    const wf = wfHook();
    wf.state.doc = cloneDoc(START);
    wf.state.selectedNode = null;
    wf.state.selectedEdge = null;
    tui = cloneDoc(START);
  });

  afterEach(() => {
    // Kill the debounced validate before unstubbing fetch (same stance as
    // workflow.test.ts: a 300ms timer firing after teardown would hit the
    // REAL fetch with a relative URL).
    const st = (
      window as unknown as { __wf?: { state?: { validateTimer?: unknown } } }
    ).__wf?.state;
    if (st?.validateTimer)
      clearTimeout(st.validateTimer as ReturnType<typeof setTimeout>);
    vi.unstubAllGlobals();
  });

  it("the same mutation sequence produces the same doc, step by step", () => {
    const wf = wfHook();
    const ops = wf.ops;

    // ── web driver helpers (emulate the inspector UI that calls each
    //    mutation: selection + the fake input event the handler reads) ──
    const selNode = (id: string | null): void => {
      wf.state.selectedNode = id;
      wf.state.selectedEdge = null;
    };
    const selEdge = (i: number | null): void => {
      wf.state.selectedEdge = i;
      wf.state.selectedNode = null;
    };
    const webNodeField = (id: string, f: string, v: string | boolean): void => {
      selNode(id);
      ops.onFieldInput(
        f === "trim" || f === "dropEmpty"
          ? { dataset: { field: f }, checked: !!v, value: String(v) }
          : { dataset: { field: f }, value: String(v) },
      );
    };
    const webEdgeField = (i: number, f: string, v: string): void => {
      selEdge(i);
      ops.onFieldInput({ dataset: { field: f }, value: v });
    };
    const webCase = (
      which: "casekey" | "caseop" | "caseval",
      key: string,
      v: string,
    ): void => {
      selNode("switch");
      ops.onCaseInput({ dataset: { [which]: key }, value: v });
    };
    const webArgField = (
      dataset: Record<string, string>,
      v: string | boolean,
    ): void => {
      ops.onArgInput(
        typeof v === "boolean"
          ? { dataset, checked: v, value: "on" }
          : { dataset, value: v },
      );
    };
    // The web's "add argument" / "remove argument" button handlers
    // (wireEvents): first unused argN key with a bare string def.
    const webAddArg = (): void => {
      wf.state.doc.args = wf.state.doc.args || {};
      let k = "arg";
      let i = 2;
      while ((wf.state.doc.args as any)[k]) k = `arg${i++}`;
      (wf.state.doc.args as any)[k] = { type: "string", required: false };
    };
    const webDelArg = (k: string): void => {
      delete (wf.state.doc.args as any)[k];
    };

    /** Apply one step to BOTH models, then assert the docs are identical. */
    const step = (
      label: string,
      w: () => void,
      t: (d: WorkflowDoc) => WorkflowDoc,
    ): void => {
      w();
      tui = t(tui);
      expectParity(label);
    };

    // ── nodes ──────────────────────────────────────────────────────────
    step(
      "addNode code",
      () => ops.addNode("code"),
      (d) => addNode(d, "code").doc,
    );
    step(
      "addNode code 2",
      () => ops.addNode("code"),
      (d) => addNode(d, "code").doc,
    );
    step(
      "addNode switch",
      () => ops.addNode("switch"),
      (d) => addNode(d, "switch").doc,
    );
    step(
      "addNode gate",
      () => ops.addNode("gate"),
      (d) => addNode(d, "gate").doc,
    );
    step(
      "addNode if",
      () => ops.addNode("if"),
      (d) => addNode(d, "if").doc,
    );
    step(
      "addNode action",
      () => ops.addNode("action"),
      (d) => addNode(d, "action").doc,
    );
    step(
      "code.code text",
      () => webNodeField("code", "code", "(ctx) => 'a'"),
      (d) => setNodeField(d, "code", "code", "(ctx) => 'a'").doc,
    );
    step(
      "switch.input template",
      () => webNodeField("switch", "input", "{{code}} {{code2}}"),
      (d) => setNodeField(d, "switch", "input", "{{code}} {{code2}}").doc,
    );
    step(
      "addCase → case2",
      () => {
        selNode("switch");
        ops.addCase();
      },
      (d) => addSwitchCase(d, "switch").doc,
    );
    step(
      "addCase → case3",
      () => {
        selNode("switch");
        ops.addCase();
      },
      (d) => addSwitchCase(d, "switch").doc,
    );
    step(
      "case3 value 'b' (first appended case is case2 = index 1)",
      () => webCase("caseval", "case3", "b"),
      (d) => setSwitchCaseValue(d, "switch", 2, "b").doc,
    );

    // ── if predicate + action fields (the two new node kinds) ──────────
    step(
      "if.input template",
      () => webNodeField("if", "input", "{{code}}"),
      (d) => setNodeField(d, "if", "input", "{{code}}").doc,
    );
    step(
      "if predicate → contains (picker)",
      () => webNodeField("if", "ifOp", "contains"),
      (d) => setIfPredicateOp(d, "if", "contains").doc,
    );
    step(
      "if predicate value 'a'",
      () => webNodeField("if", "contains", "a"),
      (d) => setIfPredicateValue(d, "if", "a").doc,
    );
    step(
      "if predicate → matches MOVES the value",
      () => webNodeField("if", "ifOp", "matches"),
      (d) => setIfPredicateOp(d, "if", "matches").doc,
    );
    step(
      "if predicate → truthiness drops it",
      () => webNodeField("if", "ifOp", ""),
      (d) => setIfPredicateOp(d, "if", "").doc,
    );
    step(
      "action.action → write_file",
      () => webNodeField("action", "action", "write_file"),
      (d) => setNodeField(d, "action", "action", "write_file").doc,
    );
    step(
      "action.path",
      () => webNodeField("action", "path", "plans/x.md"),
      (d) => setNodeField(d, "action", "path", "plans/x.md").doc,
    );
    step(
      "action.content template",
      () => webNodeField("action", "content", "# X\n{{code}}"),
      (d) => setNodeField(d, "action", "content", "# X\n{{code}}").doc,
    );
    step(
      "action.op → exit",
      () => webNodeField("action", "op", "exit"),
      (d) => setNodeField(d, "action", "op", "exit").doc,
    );

    // ── edges ──────────────────────────────────────────────────────────
    step(
      "edge code→code2",
      () => ops.addEdge("code", "code2"),
      (d) => addEdge(d, "code", "code2").doc,
    );
    step(
      "edge if→code auto-labels true",
      () => ops.addEdge("if", "code"),
      (d) => addEdge(d, "if", "code").doc,
    );
    step(
      "edge if→code2 auto-labels false",
      () => ops.addEdge("if", "code2"),
      (d) => addEdge(d, "if", "code2").doc,
    );
    step(
      "third if edge reuses 'true' (both labels used)",
      () => ops.addEdge("if", "gate"),
      (d) => addEdge(d, "if", "gate").doc,
    );
    step(
      "edge action→code (no label)",
      () => ops.addEdge("action", "code"),
      (d) => addEdge(d, "action", "code").doc,
    );
    step(
      "self-edge refused",
      () => ops.addEdge("code", "code"),
      (d) => addEdge(d, "code", "code").doc,
    );
    step(
      "duplicate edge refused",
      () => ops.addEdge("code", "code2"),
      (d) => addEdge(d, "code", "code2").doc,
    );
    step(
      "edge code2→switch",
      () => ops.addEdge("code2", "switch"),
      (d) => addEdge(d, "code2", "switch").doc,
    );
    // switch wiring: each edge attaches the next UNWIRED case label
    // (initially "default", then case2, case3 — the same rule both
    // implementations must agree on).
    step(
      "switch→code (label default)",
      () => ops.addEdge("switch", "code"),
      (d) => addEdge(d, "switch", "code").doc,
    );
    step(
      "switch→code2 (label case2)",
      () => ops.addEdge("switch", "code2"),
      (d) => addEdge(d, "switch", "code2").doc,
    );
    step(
      "switch→gate (label case3)",
      () => ops.addEdge("switch", "gate"),
      (d) => addEdge(d, "switch", "gate").doc,
    );
    step(
      "edge 1 kind → map",
      () => webEdgeField(1, "kind", "map"),
      (d) => setEdgeKind(d, 1, "map").doc,
    );
    step(
      "edge 1 limit → 3",
      () => webEdgeField(1, "limit", "3"),
      (d) => setEdgeLimit(d, 1, "3").doc,
    );
    step(
      "edge 1 limit → 0 (clears)",
      () => webEdgeField(1, "limit", "0"),
      (d) => setEdgeLimit(d, 1, "0").doc,
    );
    step(
      "edge 1 kind → normal (drops limit)",
      () => webEdgeField(1, "kind", "normal"),
      (d) => setEdgeKind(d, 1, "normal").doc,
    );
    step(
      "edge 2 label (trimmed)",
      () => webEdgeField(2, "label", "  the-default "),
      (d) => setEdgeLabel(d, 2, "  the-default ").doc,
    );

    // ── switch case edits ──────────────────────────────────────────────
    step(
      "case 0 label default→the-default (no edge carries it anymore)",
      () => webCase("casekey", "default", "the-default"),
      (d) => setSwitchCaseLabel(d, "switch", 0, "the-default").doc,
    );
    step(
      "case 2 op equals→contains (value survives)",
      () => webCase("caseop", "case3", "contains"),
      (d) => setSwitchCaseOp(d, "switch", 2, "contains").doc,
    );

    // ── renames ────────────────────────────────────────────────────────
    step(
      "rename code2→mid (edges + {{refs}} rewritten)",
      () => ops.renameNode("code2", "mid"),
      (d) => renameNode(d, "code2", "mid").doc,
    );
    step(
      "rename onto existing id refused",
      () => ops.renameNode("mid", "code"),
      (d) => renameNode(d, "mid", "code").doc,
    );
    step(
      "gate.prompt",
      () => webNodeField("gate", "prompt", "ok?"),
      (d) => setNodeField(d, "gate", "prompt", "ok?").doc,
    );
    step(
      "edge code→gate (then deleted)",
      () => ops.addEdge("code", "gate"),
      (d) => addEdge(d, "code", "gate").doc,
    );
    step(
      "delete edge code→gate",
      () => {
        const i = (
          wf.state.doc.edges as { from?: string; to?: string }[]
        ).findIndex((e) => e.from === "code" && e.to === "gate");
        ops.deleteEdge(i);
      },
      (d) => {
        const i = (d.edges ?? []).findIndex(
          (e) => e.from === "code" && e.to === "gate",
        );
        return deleteEdge(d, i).doc;
      },
    );

    // ── args ───────────────────────────────────────────────────────────
    step("addArg → arg", webAddArg, (d) => addArg(d).doc);
    step(
      "arg default",
      () => webArgField({ argdefault: "arg" }, "d1"),
      (d) => setArgField(d, "arg", "default", "d1").doc,
    );
    step(
      "arg required (checkbox)",
      () => webArgField({ argreq: "arg" }, true),
      (d) => setArgField(d, "arg", "required", true).doc,
    );
    step(
      "arg description blank (clears)",
      () => webArgField({ argdesc: "arg" }, "  "),
      (d) => setArgField(d, "arg", "description", "  ").doc,
    );
    step(
      "arg description (trimmed)",
      () => webArgField({ argdesc: "arg" }, "  the input "),
      (d) => setArgField(d, "arg", "description", "  the input ").doc,
    );
    step("addArg → arg2", webAddArg, (d) => addArg(d).doc);
    step(
      "renameArg arg→input (commit, trimmed)",
      () =>
        ops.onArgKeyChange({ dataset: { argkey: "arg" }, value: " input " }),
      (d) => renameArg(d, "arg", " input ").doc,
    );
    step(
      "removeArg arg2",
      () => webDelArg("arg2"),
      (d) => removeArg(d, "arg2").doc,
    );

    // ── delete cascade ─────────────────────────────────────────────────
    step(
      "deleteNode gate (its edge goes too)",
      () => ops.deleteNode("gate"),
      (d) => deleteNode(d, "gate").doc,
    );

    // ── terminal check: the shared validator agrees on both docs ───────
    const va = validateWorkflow(wf.state.doc as WorkflowDoc, {});
    const vb = validateWorkflow(tui, {});
    expect(json(va), "validator verdict parity").toBe(json(vb));
  });
});
