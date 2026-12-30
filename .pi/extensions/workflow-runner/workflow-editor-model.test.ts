import { describe, expect, it } from "vitest";
import {
  EditorHistory,
  HISTORY_MAX_SNAPSHOT_BYTES,
  SWITCH_OPS,
  addArg,
  addEdge,
  ACTION_KINDS,
  addNode,
  addSwitchCase,
  cloneDoc,
  deleteEdge,
  deleteNode,
  moveSwitchCase,
  renameArg,
  renameNode,
  removeArg,
  removeSwitchCase,
  ifPredicateOp,
  setArgField,
  setBindingField,
  setIfPredicateOp,
  setIfPredicateValue,
  setDescription,
  setEdgeKind,
  setEdgeLabel,
  setEdgeLimit,
  setNodeField,
  setSwitchCaseLabel,
  setSwitchCaseOp,
  setSwitchCaseValue,
  switchCaseOp,
  uniqueNodeId,
  validateDoc,
  type WorkflowDoc,
} from "./workflow-editor-model.js";

function doc(
  nodes: Record<string, any> = {},
  edges: any[] = [],
  args: Record<string, any> = {},
): WorkflowDoc {
  return { name: "wf", version: 1, description: "", args, nodes, edges };
}

describe("workflow-editor-model: validateDoc (shared-validator wrapper)", () => {
  const mapDoc = (limit: number): WorkflowDoc =>
    doc(
      {
        src: { type: "code", code: "(ctx) => [1]" },
        a: { type: "subagent", agent: "RESEARCH", task: "t" },
      },
      [{ from: "src", to: "a", kind: "map", limit }],
    );

  it("normalizes the ok-true branch (errors: []) and passes a clean doc", () => {
    const v = validateDoc(
      doc({ a: { type: "subagent", agent: "RESEARCH", task: "t" } }),
      64,
    );
    expect(v).toEqual({ ok: true, errors: [] });
  });

  it("clamps a map edge limit with a NON-DEFAULT maxFanOut", () => {
    const below = validateDoc(mapDoc(90), 128);
    expect(below.ok).toBe(true);
    const over = validateDoc(mapDoc(90), 64);
    expect(over.ok).toBe(false);
    expect(over.errors.join(" ")).toMatch(/limit 90 exceeds maxFanOut 64/);
  });
});

describe("workflow-editor-model: node defaults + ids", () => {
  it("adds the first node of a type under the bare type name", () => {
    const r = addNode(doc(), "subagent");
    expect(r.changed).toBe(true);
    // The node id is the KEY of the nodes map (web convention); def has no id field.
    expect(r.doc.nodes).toEqual({
      subagent: { type: "subagent", agent: "", task: "" },
    });
  });

  it("numbers further nodes of a type (type2, type3…)", () => {
    let d = addNode(doc(), "code").doc;
    d = addNode(d, "code").doc;
    expect(Object.keys(d.nodes as any)).toEqual(["code", "code2"]);
  });

  it("uniqueNodeId: bare type when free, then type2/type3…", () => {
    expect(uniqueNodeId(doc(), "a")).toBe("a");
    const taken = doc({
      a: { type: "code", code: "" },
      b: { type: "code", code: "" },
    });
    expect(uniqueNodeId(taken, "a")).toBe("a2");
    const blocked = doc({
      a: { type: "code", code: "" },
      a2: { type: "code", code: "" },
    });
    expect(uniqueNodeId(blocked, "a")).toBe("a3");
  });

  it("uniqueNodeId ignores edge labels and arg keys (node ids only)", () => {
    const d = doc(
      {
        s: {
          type: "switch",
          input: "",
          cases: [
            { label: "default", default: true },
            { label: "a", equals: "" },
          ],
        },
        t: { type: "code", code: "" },
      },
      [{ from: "s", to: "t", label: "a" }],
      { a: { type: "string", required: false } },
    );
    expect(uniqueNodeId(d, "a")).toBe("a");
  });

  it("uses the web defaults (split trim/dropEmpty, join delimiter \\n)", () => {
    let d = addNode(doc(), "split").doc;
    d = addNode(d, "join").doc;
    d = addNode(d, "switch").doc;
    d = addNode(d, "gate").doc;
    expect(d.nodes!.split).toEqual({
      type: "split",
      input: "",
      delimiter: "-",
      trim: true,
      dropEmpty: true,
    });
    expect(d.nodes!.join.delimiter).toBe("\n");
    expect(d.nodes!.switch.cases).toEqual([
      { label: "default", default: true },
    ]);
    expect(d.nodes!.gate).toEqual({ type: "gate", prompt: "" });
  });

  it("uses the web defaults for the new node types (if, action)", () => {
    let d = addNode(doc(), "if").doc;
    d = addNode(d, "action").doc;
    // An `if` starts as a bare predicate-less test — no cases array.
    expect(d.nodes!.if).toEqual({ type: "if", input: "" });
    // An action defaults to the safest, side-effect-lightest variant.
    expect(d.nodes!.action).toEqual({
      type: "action",
      action: "notify",
      message: "",
    });
    // The palette order matches the shared list (both editors read it).
    expect(Object.keys(d.nodes as any)).toEqual(["if", "action"]);
    expect(ACTION_KINDS).toEqual(["notify", "write_file", "plan_phase"]);
  });

  it("if predicate: the op picker moves the value, truthiness drops it", () => {
    let d = addNode(doc(), "if").doc;
    expect(ifPredicateOp(d.nodes!.if)).toBe("");
    d = setIfPredicateOp(d, "if", "contains").doc;
    expect(d.nodes!.if).toEqual({ type: "if", input: "", contains: "" });
    d = setIfPredicateValue(d, "if", "TODO").doc;
    expect(d.nodes!.if.contains).toBe("TODO");
    // Switching operator MOVES the value (never leaves a second op key).
    d = setIfPredicateOp(d, "if", "matches").doc;
    expect(d.nodes!.if).toEqual({ type: "if", input: "", matches: "TODO" });
    // Truthiness removes the predicate entirely.
    d = setIfPredicateOp(d, "if", "").doc;
    expect(d.nodes!.if).toEqual({ type: "if", input: "" });
    // Setting a value with no operator selected is a no-op with a reason.
    const r = setIfPredicateValue(d, "if", "x");
    expect(r.changed).toBe(false);
    expect(r.error).toMatch(/predicate/i);
  });

  it("action fields are plain string fields (path included)", () => {
    let d = addNode(doc(), "action").doc;
    d = setNodeField(d, "action", "action", "write_file").doc;
    d = setNodeField(d, "action", "path", "plans/x.md").doc;
    d = setNodeField(d, "action", "content", "{{writer}}").doc;
    d = setNodeField(d, "action", "op", "exit").doc;
    expect(d.nodes!.action).toEqual({
      type: "action",
      action: "write_file",
      message: "",
      path: "plans/x.md",
      content: "{{writer}}",
      op: "exit",
    });
  });

  it("rejects an unknown node type (doc unchanged)", () => {
    const start = doc();
    const r = addNode(start, "nope");
    expect(r.changed).toBe(false);
    expect(r.error).toMatch(/unknown node type/);
    expect(r.doc).toEqual(start);
  });

  it("never mutates the input doc", () => {
    const start = doc();
    addNode(start, "subagent");
    renameNode(start, "nope", "x");
    expect(start.nodes).toEqual({});
  });
});

describe("workflow-editor-model: renameNode (web rename semantics)", () => {
  it("rewrites edges, def.input, and {{ref}} in task/prompt", () => {
    const start = doc(
      {
        a: {
          type: "subagent",
          agent: "X",
          task: "review {{b}} and {{ab}}-x",
        },
        b: { type: "code", code: "" },
        c: { type: "split", input: "a", delimiter: "-" },
        g: { type: "gate", prompt: "ok {{b}}" },
      },
      [
        { from: "a", to: "b" },
        { from: "a", to: "c" },
        { from: "b", to: "g" },
      ],
    );
    const r = renameNode(start, "b", "bee");
    expect(r.changed).toBe(true);
    const d = r.doc;
    expect(d.nodes!.bee).toBeTruthy();
    expect(d.nodes!.b).toBeUndefined();
    expect(d.edges).toEqual([
      { from: "a", to: "bee" },
      { from: "a", to: "c" },
      { from: "bee", to: "g" },
    ]);
    expect(d.nodes!.c.input).toBe("a");
    // {{b}} → {{bee}} but {{ab}} untouched (braces are the word boundary)
    expect(d.nodes!.a.task).toBe("review {{bee}} and {{ab}}-x");
    expect(d.nodes!.g.prompt).toBe("ok {{bee}}");
  });

  it("parity: rewrites every template field, exact split/join inputs, and whitespace refs", () => {
    const start = doc({
      old: { type: "code", code: "{{old}} {{ args.old }}" },
      sub: {
        type: "subagent",
        agent: "X",
        task: "{{old}} / {{ old }} / {{old2}} / {{args.old}}",
      },
      split: { type: "split", input: "old", delimiter: "-" },
      join: { type: "join", input: "old", delimiter: "\\n" },
      sw: {
        type: "switch",
        input: "{{ old }} + {{old}} + {{args.old}}",
        cases: [{ label: "default", default: true }],
      },
      iff: { type: "if", input: "{{ old }}" },
      gate: { type: "gate", prompt: "approve {{ old }}" },
      notify: {
        type: "action",
        action: "notify",
        message: "{{old}} / {{ args.old }}",
      },
      write: {
        type: "action",
        action: "write_file",
        path: "{{old}}",
        content: "{{ old }} / {{args.old}}",
      },
      plan: {
        type: "action",
        action: "plan_phase",
        op: "enter",
        message: "{{old}}",
        content: "{{old}}",
      },
    });
    const r = renameNode(start, "old", "new");
    expect(r.changed).toBe(true);
    const nodes = r.doc.nodes;
    expect(nodes!.split.input).toBe("new");
    expect(nodes!.join.input).toBe("new");
    expect(nodes!.sub.task).toBe(
      "{{new}} / {{ new }} / {{old2}} / {{args.old}}",
    );
    expect(nodes!.sw.input).toBe("{{ new }} + {{new}} + {{args.old}}");
    expect(nodes!.iff.input).toBe("{{ new }}");
    expect(nodes!.gate.prompt).toBe("approve {{ new }}");
    expect(nodes!.notify.message).toBe("{{new}} / {{ args.old }}");
    expect(nodes!.write.content).toBe("{{ new }} / {{args.old}}");
    // Literal paths, inactive action variants, and code bodies are not templates.
    expect(nodes!.write.path).toBe("{{old}}");
    expect(nodes!.plan.message).toBe("{{old}}");
    expect(nodes!.plan.content).toBe("{{old}}");
    expect(nodes!.new.code).toBe("{{old}} {{ args.old }}");
  });

  it("never rewrites code bodies ({{oldId}} stays verbatim)", () => {
    const code = "(ctx) => `{{a}} and {{ab}}`";
    const start = doc({
      a: { type: "code", code },
      s: {
        type: "subagent",
        agent: "X",
        task: "run {{a}} and {{ab}}-x",
      },
    });
    const r = renameNode(start, "a", "b");
    expect(r.changed).toBe(true);
    const d = r.doc;
    expect(d.nodes!.a).toBeUndefined();
    expect(d.nodes!.b).toBeTruthy();
    expect(d.nodes!.b.code).toBe(code); // code body byte-identical
    expect(d.nodes!.s.task).toBe("run {{b}} and {{ab}}-x");
  });

  it("rejects a taken target id (doc unchanged)", () => {
    const start = doc({
      a: { type: "code", code: "" },
      b: { type: "code", code: "" },
    });
    const r = renameNode(start, "a", "b");
    expect(r.changed).toBe(false);
    expect(r.error).toMatch(/already exists/);
    expect(r.doc.nodes!.a).toBeTruthy();
  });

  it("blank or unchanged ids are no-ops", () => {
    const start = doc({ a: { type: "code", code: "" } });
    expect(renameNode(start, "a", "   ").changed).toBe(false);
    expect(renameNode(start, "a", "a").changed).toBe(false);
  });

  it("preserves __proto__ node ids through renames and reference rewrites", () => {
    const start = JSON.parse(`{
      "nodes": {
        "old": { "type": "subagent", "task": "run {{old}}" },
        "other": { "type": "code", "code": "" }
      },
      "edges": [{ "from": "old", "to": "other" }]
    }`) as WorkflowDoc;

    const toSpecial = renameNode(start, "old", "__proto__");
    expect(toSpecial.changed).toBe(true);
    expect(Object.keys(toSpecial.doc.nodes ?? {})).toHaveLength(2);
    expect(
      Object.prototype.hasOwnProperty.call(toSpecial.doc.nodes, "__proto__"),
    ).toBe(true);
    expect(toSpecial.doc.nodes?.__proto__.task).toBe("run {{__proto__}}");
    expect(toSpecial.doc.edges?.[0].from).toBe("__proto__");

    const fromSpecial = renameNode(toSpecial.doc, "__proto__", "fresh");
    expect(fromSpecial.changed).toBe(true);
    expect(fromSpecial.doc.nodes?.fresh.task).toBe("run {{fresh}}");
    expect(fromSpecial.doc.edges?.[0].from).toBe("fresh");
    expect(
      Object.prototype.hasOwnProperty.call(fromSpecial.doc.nodes, "__proto__"),
    ).toBe(false);

    expect(renameNode(doc(), "__proto__", "fresh").changed).toBe(false);
  });
});

describe("workflow-editor-model: edges", () => {
  it("adds a normal edge and rejects duplicates/self-loops", () => {
    const start = doc(
      {
        a: { type: "subagent", agent: "X", task: "t" },
        b: { type: "code", code: "" },
      },
      [],
    );
    const r1 = addEdge(start, "a", "b");
    expect(r1.changed).toBe(true);
    expect(r1.doc.edges).toEqual([{ from: "a", to: "b" }]);
    expect(addEdge(r1.doc, "a", "b").changed).toBe(false);
    expect(addEdge(r1.doc, "a", "a").error).toMatch(/itself/);
    expect(addEdge(r1.doc, "a", "zzz").error).toMatch(/no such node/);
  });

  it("switch edges attach the next unwired case label", () => {
    const start = doc({
      s: {
        type: "switch",
        input: "",
        cases: [
          { label: "default", default: true },
          { label: "alpha", equals: "x" },
        ],
      },
      a: { type: "code", code: "" },
      b: { type: "code", code: "" },
      c: { type: "code", code: "" },
    });
    const r1 = addEdge(start, "s", "a");
    expect(r1.doc.edges![0]).toEqual({ from: "s", to: "a", label: "default" });
    const r2 = addEdge(r1.doc, "s", "b");
    expect(r2.doc.edges![1]).toEqual({ from: "s", to: "b", label: "alpha" });
    // all cases wired → falls back to the first case label
    const r3 = addEdge(r2.doc, "s", "c");
    expect(r3.doc.edges![2]).toEqual({ from: "s", to: "c", label: "default" });
    // same label+target is a duplicate
    expect(addEdge(r3.doc, "s", "c").changed).toBe(false);
  });

  it("a gate allows exactly one outgoing edge", () => {
    const start = doc({
      g: { type: "gate", prompt: "p" },
      a: { type: "code", code: "" },
      b: { type: "code", code: "" },
    });
    const r1 = addEdge(start, "g", "a");
    expect(r1.changed).toBe(true);
    expect(r1.doc.edges).toEqual([{ from: "g", to: "a" }]);
    const r2 = addEdge(r1.doc, "g", "b");
    expect(r2.changed).toBe(false);
    expect(r2.error).toBe("gate nodes have exactly one outgoing edge");
    expect(r2.doc).toEqual(r1.doc); // doc unchanged
  });

  it("setEdgeKind normal drops the limit; map keeps it", () => {
    const start = doc(
      {
        a: { type: "subagent", agent: "X", task: "t" },
        b: { type: "code", code: "" },
      },
      [{ from: "a", to: "b", kind: "map", limit: 4 }],
    );
    const r = setEdgeKind(start, 0, "normal");
    expect(r.doc.edges![0]).toEqual({ from: "a", to: "b", kind: "normal" });
    const back = setEdgeKind(r.doc, 0, "map");
    expect(back.doc.edges![0].limit).toBeUndefined();
  });

  it('setEdgeLimit: int ≥ 1 sets ("12.5" → 12 truncation), 0/negative/NaN clears', () => {
    const start = doc(
      {
        a: { type: "subagent", agent: "X", task: "t" },
        b: { type: "code", code: "" },
      },
      [{ from: "a", to: "b", kind: "map", limit: 4 }],
    );
    expect(setEdgeLimit(start, 0, "12").doc.edges![0].limit).toBe(12);
    expect(setEdgeLimit(start, 0, "12.5").doc.edges![0].limit).toBe(12); // parseInt truncates
    expect(setEdgeLimit(start, 0, "0").doc.edges![0].limit).toBeUndefined();
    expect(setEdgeLimit(start, 0, "-5").doc.edges![0].limit).toBeUndefined();
    expect(setEdgeLimit(start, 0, "abc").doc.edges![0].limit).toBeUndefined();
    expect(setEdgeLimit(start, 0, "").doc.edges![0].limit).toBeUndefined();
    expect(setEdgeLimit(start, 0, "abc").error).toBeUndefined();
  });

  it("setEdgeLabel trims; blank clears", () => {
    const start = doc(
      {
        s: {
          type: "switch",
          input: "",
          cases: [
            { label: "default", default: true },
            { label: "a", equals: "" },
          ],
        },
        t: { type: "code", code: "" },
      },
      [{ from: "s", to: "t", label: "a" }],
    );
    expect(setEdgeLabel(start, 0, "  b  ").doc.edges![0].label).toBe("b");
    expect(setEdgeLabel(start, 0, "   ").doc.edges![0].label).toBeUndefined();
  });

  it("deleteEdge removes by index; deleteNode removes touching edges", () => {
    const start = doc(
      {
        a: { type: "code", code: "" },
        b: { type: "code", code: "" },
      },
      [{ from: "a", to: "b" }],
    );
    expect(deleteEdge(start, 0).doc.edges).toEqual([]);
    expect(deleteEdge(start, 5).error).toMatch(/no such edge/);
    const r = deleteNode(start, "a");
    expect(r.doc.nodes!.a).toBeUndefined();
    expect(r.doc.edges).toEqual([]);
  });
});

describe("workflow-editor-model: node fields + switch cases", () => {
  it("setNodeField applies strings and booleans; unknown field errors", () => {
    const start = doc({
      a: { type: "split", input: "", delimiter: "-" },
    });
    expect(
      setNodeField(start, "a", "delimiter", ",").doc.nodes!.a.delimiter,
    ).toBe(",");
    expect(setNodeField(start, "a", "trim", true).doc.nodes!.a.trim).toBe(true);
    expect(setNodeField(start, "a", "trim", false).doc.nodes!.a.trim).toBe(
      false,
    );
    expect(setNodeField(start, "a", "hack", "1").error).toMatch(
      /no such node field/,
    );
    expect(setNodeField(start, "zz", "task", "1").error).toMatch(
      /no such node field/,
    );
  });

  it("switchCaseOp precedence: default beats op keys; missing op = equals", () => {
    expect(switchCaseOp({ default: true, equals: "x" })).toBe("default");
    expect(switchCaseOp({ equals: "x" })).toBe("equals");
    expect(switchCaseOp({ notEquals: "x" })).toBe("notEquals");
    expect(switchCaseOp({ label: "l" })).toBe("equals");
    expect([...SWITCH_OPS]).toEqual([
      "equals",
      "notEquals",
      "contains",
      "matches",
    ]);
  });

  function switchDoc(caseObj: any): WorkflowDoc {
    return doc({ s: { type: "switch", input: "", cases: [caseObj] } });
  }

  it("setSwitchCaseOp moves the value across ops; default drops it", () => {
    const r = setSwitchCaseOp(
      switchDoc({ label: "a", equals: "x" }),
      "s",
      0,
      "contains",
    );
    expect(r.doc.nodes!.s.cases![0]).toEqual({ label: "a", contains: "x" });
    const r2 = setSwitchCaseOp(r.doc, "s", 0, "default");
    expect(r2.doc.nodes!.s.cases![0]).toEqual({ label: "a", default: true });
    const r3 = setSwitchCaseOp(r2.doc, "s", 0, "matches");
    expect(r3.doc.nodes!.s.cases![0]).toEqual({ label: "a", matches: "" });
  });

  it("setSwitchCaseValue is ignored for default cases", () => {
    const d = switchDoc({ label: "a", default: true });
    expect(setSwitchCaseValue(d, "s", 0, "x").doc.nodes!.s.cases![0]).toEqual({
      label: "a",
      default: true,
    });
    const d2 = switchDoc({ label: "a", equals: "" });
    expect(
      setSwitchCaseValue(d2, "s", 0, "x").doc.nodes!.s.cases![0].equals,
    ).toBe("x");
  });

  it("setSwitchCaseLabel: clash → no change; rename relabels outgoing edges", () => {
    const start = doc(
      {
        s: {
          type: "switch",
          input: "",
          cases: [
            { label: "a", equals: "x" },
            { label: "b", equals: "y" },
          ],
        },
        t1: { type: "code", code: "" },
        t2: { type: "code", code: "" },
      },
      [
        { from: "s", to: "t1", label: "a" },
        { from: "s", to: "t2", label: "b" },
      ],
    );
    expect(setSwitchCaseLabel(start, "s", 0, "b").error).toMatch(
      /already in use/,
    );
    const r = setSwitchCaseLabel(start, "s", 0, "zeta");
    expect(r.doc.nodes!.s.cases![0].label).toBe("zeta");
    expect(r.doc.edges![0].label).toBe("zeta");
    expect(r.doc.edges![1].label).toBe("b");
  });

  it("addSwitchCase picks the next free caseN; remove/move behave", () => {
    let d = switchDoc({ label: "default", default: true });
    d = addSwitchCase(d, "s").doc;
    d = addSwitchCase(d, "s").doc;
    expect(d.nodes!.s.cases!.map((c: any) => c.label)).toEqual([
      "default",
      "case2",
      "case3",
    ]);
    expect(d.nodes!.s.cases![1]).toEqual({ label: "case2", equals: "" });
    const moved = moveSwitchCase(d, "s", 2, -1);
    expect(moved.doc.nodes!.s.cases!.map((c: any) => c.label)).toEqual([
      "default",
      "case3",
      "case2",
    ]);
    expect(moveSwitchCase(d, "s", 0, -1).error).toMatch(/list end/);
    const removed = removeSwitchCase(d, "s", 1);
    expect(removed.doc.nodes!.s.cases!.length).toBe(2);
  });
});

describe("workflow-editor-model: args + bindings", () => {
  it("addArg picks arg, arg2, …; removeArg removes", () => {
    let d = addArg(doc()).doc;
    d = addArg(d).doc;
    expect(Object.keys(d.args as any)).toEqual(["arg", "arg2"]);
    expect(d.args!.arg).toEqual({ type: "string", required: false });
    d = removeArg(d, "arg").doc;
    expect(Object.keys(d.args as any)).toEqual(["arg2"]);
  });

  it("renameArg re-keys (collision overwrites, web semantics)", () => {
    const start = doc({}, [], {
      old: { type: "string", required: true, default: "d" },
    });
    const r = renameArg(start, "old", "fresh");
    expect(r.doc.args!.fresh).toEqual({
      type: "string",
      required: true,
      default: "d",
    });
    expect(r.doc.args!.old).toBeUndefined();
    expect(renameArg(start, "old", "  ").changed).toBe(false);
  });

  it("parity: renameArg rewrites args refs in every template field with whitespace forms", () => {
    const start = doc(
      {
        old: { type: "code", code: "{{args.old}}" },
        sub: {
          type: "subagent",
          agent: "X",
          task: "{{args.old}} / {{ args.old }} / {{args.other}} / {{old}}",
        },
        split: { type: "split", input: "old", delimiter: "-" },
        sw: {
          type: "switch",
          input: "{{ args.old }} / {{args.old}}",
          cases: [{ label: "default", default: true }],
        },
        iff: { type: "if", input: "{{args.old}}" },
        gate: { type: "gate", prompt: "{{ args.old }}" },
        notify: {
          type: "action",
          action: "notify",
          message: "{{args.old}} / {{ args.old }}",
        },
        write: {
          type: "action",
          action: "write_file",
          path: "{{args.old}}",
          content: "{{ args.old }} / {{args.old}}",
        },
      },
      [],
      {
        old: { type: "string", required: true },
        other: { type: "string", required: false },
      },
    );
    const r = renameArg(start, "old", "fresh");
    expect(r.changed).toBe(true);
    expect(r.doc.args!.old).toBeUndefined();
    expect(r.doc.args!.fresh).toBeTruthy();
    const nodes = r.doc.nodes;
    expect(nodes!.sub.task).toBe(
      "{{args.fresh}} / {{ args.fresh }} / {{args.other}} / {{old}}",
    );
    expect(nodes!.split.input).toBe("old");
    expect(nodes!.sw.input).toBe("{{ args.fresh }} / {{args.fresh}}");
    expect(nodes!.iff.input).toBe("{{args.fresh}}");
    expect(nodes!.gate.prompt).toBe("{{ args.fresh }}");
    expect(nodes!.notify.message).toBe("{{args.fresh}} / {{ args.fresh }}");
    expect(nodes!.write.content).toBe("{{ args.fresh }} / {{args.fresh}}");
    expect(nodes!.write.path).toBe("{{args.old}}");
    expect(nodes!.old.code).toBe("{{args.old}}");
  });

  it("renameArg with an absent source key fails (no bare arg created)", () => {
    const start = doc({}, [], {
      old: { type: "string", required: true, default: "d" },
    });
    const r = renameArg(start, "ghost", "fresh");
    expect(r.changed).toBe(false);
    expect(r.error).toMatch(/no such arg/);
    expect(r.doc).toEqual(start); // doc unchanged
    expect(r.doc.args!.fresh).toBeUndefined(); // no new key created
  });

  it("renameArg supports __proto__ keys without prototype loss", () => {
    const start = JSON.parse(`{
      "args": { "old": { "type": "string", "default": "d" } },
      "nodes": { "gate": { "type": "gate", "prompt": "{{args.old}}" } }
    }`) as WorkflowDoc;

    const toSpecial = renameArg(start, "old", "__proto__");
    expect(toSpecial.changed).toBe(true);
    expect(Object.keys(toSpecial.doc.args ?? {})).toEqual(["__proto__"]);
    expect(toSpecial.doc.args?.__proto__.default).toBe("d");
    expect(toSpecial.doc.nodes?.gate.prompt).toBe("{{args.__proto__}}");

    const fromSpecial = renameArg(toSpecial.doc, "__proto__", "fresh");
    expect(fromSpecial.changed).toBe(true);
    expect(Object.keys(fromSpecial.doc.args ?? {})).toEqual(["fresh"]);
    expect(fromSpecial.doc.args?.fresh.default).toBe("d");
    expect(fromSpecial.doc.nodes?.gate.prompt).toBe("{{args.fresh}}");

    expect(renameArg(doc(), "__proto__", "fresh").changed).toBe(false);
  });

  it("setArgField: blank default/description clear; required is a boolean", () => {
    let d = doc({}, [], {
      msg: { type: "string", default: "x", description: "hi", required: false },
    });
    d = setArgField(d, "msg", "default", "").doc;
    expect(d.args!.msg.default).toBeUndefined();
    d = setArgField(d, "msg", "description", "  ").doc;
    expect(d.args!.msg.description).toBeUndefined();
    d = setArgField(d, "msg", "required", true).doc;
    expect(d.args!.msg.required).toBe(true);
  });

  it("setDescription + setBindingField (blank clears the binding)", () => {
    let d = doc();
    d = setDescription(d, "hello").doc;
    expect(d.description).toBe("hello");
    d = setBindingField(d, "command", "/my-cmd").doc;
    expect(d.command).toBe("/my-cmd");
    d = setBindingField(d, "command", "  ").doc;
    expect(d.command).toBeUndefined();
    d = setBindingField(d, "tool", "my_tool").doc;
    d = setBindingField(d, "toolDescription", "does things").doc;
    expect(d.tool).toBe("my_tool");
    expect(d.toolDescription).toBe("does things");
  });
});

describe("workflow-editor-model: EditorHistory (web WfHistory port)", () => {
  it("commit pushes a snapshot only when the doc changed", () => {
    const h = new EditorHistory(doc());
    expect(h.canUndo).toBe(false);
    expect(h.commit(doc())).toBe(false); // identical → no snapshot
    const d2 = doc({ a: { type: "code", code: "" } });
    expect(h.commit(d2)).toBe(true);
    expect(h.canUndo).toBe(true);
  });

  it("undo/redo restore snapshots and return fresh clones", () => {
    const h = new EditorHistory(doc());
    const d2 = doc({ a: { type: "code", code: "x" } });
    const d3 = doc({ a: { type: "code", code: "xy" } });
    h.commit(d2);
    h.commit(d3);
    const u1 = h.undo();
    expect(u1).toEqual(d2);
    u1!.nodes!.a.code = "mutated";
    expect(h.undo()).toEqual(doc()); // u2
    const r = h.redo();
    expect(r).toEqual(d2);
    expect(h.redo()).toEqual(d3);
    expect(h.redo()).toBeNull();
    h.undo();
    h.undo();
    expect(h.undo()).toBeNull();
  });

  it("a new commit clears the redo stack", () => {
    const h = new EditorHistory(doc());
    h.commit(doc({ a: { type: "code", code: "x" } }));
    expect(h.undo()).toBeTruthy();
    h.commit(doc({ b: { type: "code", code: "y" } }));
    expect(h.canRedo).toBe(false);
  });

  it("caps the undo stack at 100", () => {
    const h = new EditorHistory(doc());
    let d: WorkflowDoc = doc();
    for (let i = 0; i < 105; i++) {
      d = { ...d, n: i };
      h.commit(d);
    }
    let count = 0;
    while (h.undo()) count++;
    expect(count).toBe(100);
  });

  it("reset clears both stacks", () => {
    const h = new EditorHistory(doc());
    h.commit(doc({ a: { type: "code", code: "x" } }));
    h.reset(doc());
    expect(h.canUndo).toBe(false);
    expect(h.canRedo).toBe(false);
  });

  it("skips oversized snapshots (bounded memory) but still adopts the doc", () => {
    const h = new EditorHistory(doc());
    // A doc whose JSON exceeds the per-snapshot guard.
    let big: WorkflowDoc = doc({
      a: { type: "code", code: "x".repeat(HISTORY_MAX_SNAPSHOT_BYTES + 1) },
    });
    expect(h.commit(big)).toBe(true); // baseline (small) IS retained
    // Many further commits of oversized docs: each is adopted as the live
    // current but retained NO snapshot — the stack must not grow.
    for (let i = 0; i < 5; i++) {
      big = doc({
        a: {
          type: "code",
          code: `y${i}${"x".repeat(HISTORY_MAX_SNAPSHOT_BYTES + 1)}`,
        },
      });
      expect(h.commit(big)).toBe(true);
    }
    // Only the small baseline snapshot exists — undo lands on it, and the
    // oversized live state is NOT retained for redo.
    expect(h.canUndo).toBe(true);
    const u = h.undo();
    expect(u).toEqual(doc());
    expect(h.canUndo).toBe(false);
    expect(h.canRedo).toBe(false);
  });

  it("cloneDoc is a deep clone", () => {
    const start = doc({ a: { type: "code", code: "" } }, [
      { from: "a", to: "a" },
    ]);
    const c = cloneDoc(start);
    c.nodes!.a.code = "zz";
    expect(start.nodes!.a.code).toBe("");
  });
});

describe("workflow-editor-model: the never-throws contract", () => {
  it("a non-cloneable doc (function-valued field) never throws: edit() falls back to the original doc", () => {
    const bad: WorkflowDoc = {
      name: "wf",
      version: 1,
      description: "",
      nodes: {},
      edges: [],
      args: {},
      // A function value makes structuredClone throw (DataCloneError)
      // — norm()'s cloneDoc is the throw site.
      onKeystroke: () => 42,
    };
    // Every edit entry point must RETURN a valid result, not throw —
    // including the catch path (which used to re-clone and re-throw).
    const results = [
      addNode(bad, "subagent"),
      deleteNode(bad, "a"),
      renameNode(bad, "a", "b"),
      addEdge(bad, "a", "b"),
      setNodeField(bad, "a", "task", "x"),
      addArg(bad),
      setBindingField(bad, "command", "/x"),
      setDescription(bad, "y"),
    ];
    for (const r of results) {
      expect(r.changed).toBe(false);
      expect(r.doc).toBe(bad); // the ORIGINAL doc back (no re-clone)
      expect(r.error).toMatch(/clone/i);
    }
  });

  it("normal bad input still yields an error result, not a throw", () => {
    const start = doc({ a: { type: "code", code: "" } });
    expect(() => addNode(start, "nope")).not.toThrow();
    expect(addNode(start, "nope").error).toMatch(/unknown node type/);
    expect(() => deleteEdge(start, -1)).not.toThrow();
    expect(deleteEdge(start, -1).error).toMatch(/no such edge index/);
    expect(deleteEdge(start, -1).changed).toBe(false);
    expect(deleteEdge(start, -1).doc).toEqual(start);
  });
});
