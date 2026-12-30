import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  Theme,
} from "@earendil-works/pi-coding-agent";
import {
  visibleWidth,
  type TUI,
  type KeybindingsManager,
} from "@earendil-works/pi-tui";
import {
  canonicalRepoKey,
  _clearTrustCacheForTests,
} from "../_shared/project-trust.mjs";
import { loadWorkflow } from "../_shared/workflow-def.mjs";
import {
  WorkflowEditorComponent,
  showWorkflowEditor,
} from "./workflow-editor.js";
import {
  addArg,
  setBindingField,
  type WfNodeDef,
  type WorkflowDoc,
} from "./workflow-editor-model.js";

// The run pre-flight delegates execution to the shared run path in
// ./workflow-gates.js — mock it so the editor's gate branches are testable
// without a real runner (the real one spawns subagents). discoverAgentCatalog
// is pass-through-mocked (default = the real implementation): the subagent
// discovery chain swallows every fs error it can (a regular file at
// .pi/agents is skipped by the dir walk, and a readdir failure returns []),
// so the only reliable way to force the catalog-null (fail-closed) branch
// is to make the catalog itself throw.
const { runWorkflowByNameMock, discoverAgentCatalogMock, realCatalog } =
  vi.hoisted(() => {
    const realCatalog: {
      discoverAgentCatalog: ((cwd: string) => unknown[]) | null;
    } = { discoverAgentCatalog: null };
    return {
      runWorkflowByNameMock: vi.fn(),
      discoverAgentCatalogMock: vi.fn(),
      realCatalog,
    };
  });
vi.mock("./workflow-gates.js", async (importOriginal) => {
  const orig = await importOriginal<typeof import("./workflow-gates.js")>();
  return { ...orig, runWorkflowByName: runWorkflowByNameMock };
});
vi.mock("../_shared/delegation/api.js", async (importOriginal) => {
  const orig =
    await importOriginal<typeof import("../_shared/delegation/api.js")>();
  realCatalog.discoverAgentCatalog = orig.discoverAgentCatalog;
  return { ...orig, discoverAgentCatalog: discoverAgentCatalogMock };
});

function validDoc(name = "wf"): WorkflowDoc {
  return {
    name,
    version: 1,
    description: "test workflow",
    args: {},
    nodes: {
      a: { type: "subagent", agent: "RESEARCH", task: "do the thing" },
    },
    edges: [],
  };
}

function makeFakes(
  cwd: string,
  notes: string[] = [],
  opts: { rows?: number } = {},
) {
  let doneCalled = 0;
  const tui = {
    requestRender: () => {},
    // `rows` drives the editor's pane height (render: height = terminal
    // rows, list/inspector panes = rows - 3) — small terminals are how
    // the selection-follow scroll tests force off-screen selections.
    terminal: { rows: opts.rows ?? 24, columns: 80 },
  } as unknown as TUI;
  const theme = {
    fg: (_c: string, s: string) => s,
    bold: (s: string) => s,
    dim: (s: string) => s,
    muted: (s: string) => s,
    accent: (s: string) => s,
    border: (s: string) => s,
    success: (s: string) => s,
    error: (s: string) => s,
    warning: (s: string) => s,
    info: (s: string) => s,
    raw: (s: string) => s,
    borderColor: (s: string) => s,
  } as unknown as Theme;
  const ctx = {
    cwd,
    hasUI: true,
    mode: "tui",
    ui: { notify: (m: string) => notes.push(String(m)) },
    sessionManager: null,
    signal: undefined,
  } as unknown as ExtensionCommandContext;
  const pi = {} as unknown as ExtensionAPI;
  return {
    tui,
    theme,
    ctx,
    pi,
    notes,
    done: () => {
      doneCalled += 1;
    },
    doneCalled: () => doneCalled,
  };
}

function makeEditor(
  fakes: ReturnType<typeof makeFakes>,
  opts: {
    phase?: "pick" | "edit";
    doc?: WorkflowDoc;
    name?: string;
    scope?: "project" | "global" | "bundled";
  },
): WorkflowEditorComponent {
  const c = new WorkflowEditorComponent({
    pi: fakes.pi,
    ctx: fakes.ctx,
    tui: fakes.tui,
    theme: fakes.theme,
    done: fakes.done,
    phase: opts.phase ?? "pick",
    name: opts.name,
    doc: opts.doc,
    scope: opts.scope ?? "project",
  });
  return c;
}

let tmp: string;
let tmpAgent: string;
const savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "wf-editor-test-"));
  tmpAgent = mkdtempSync(join(tmpdir(), "wf-editor-agent-"));
  for (const k of [
    "PI_CODING_AGENT_DIR",
    "LITTLE_CODER_PKG_ROOT",
    "LITTLE_CODER_BUNDLED_WORKFLOWS_DIR",
  ]) {
    savedEnv[k] = process.env[k];
  }
  process.env.PI_CODING_AGENT_DIR = tmpAgent;
  // The package now ships bundled workflows. Keep the historical editor
  // fixtures hermetic unless a test explicitly creates a bundled fixture.
  const emptyBundled = join(tmpAgent, "empty-bundled-workflows");
  mkdirSync(emptyBundled, { recursive: true });
  process.env.LITTLE_CODER_BUNDLED_WORKFLOWS_DIR = emptyBundled;
  _clearTrustCacheForTests();
  runWorkflowByNameMock.mockReset();
  runWorkflowByNameMock.mockResolvedValue(undefined);
  discoverAgentCatalogMock.mockReset();
  discoverAgentCatalogMock.mockImplementation(
    realCatalog.discoverAgentCatalog!,
  );
});

afterEach(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  _clearTrustCacheForTests();
  rmSync(tmp, { recursive: true, force: true });
  rmSync(tmpAgent, { recursive: true, force: true });
});

/** Trust the tmp project by writing a trust.json in the temp agent dir. */
function trustTmpProject(): void {
  writeFileSync(
    join(tmpAgent, "trust.json"),
    JSON.stringify({ [canonicalRepoKey(tmp)]: true }),
  );
}

/** Install a package-bundled workflow fixture for one test. The file-wide
 *  afterEach restores the environment and removes tmp. */
function writeBundledWorkflow(name: string, doc: WorkflowDoc): string {
  const dir = join(tmp, "bundled-workflows");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${name}.json`), JSON.stringify(doc));
  process.env.LITTLE_CODER_BUNDLED_WORKFLOWS_DIR = dir;
  return dir;
}

/** Save `doc` into the (trusted) tmp project and open it in the editor —
 *  the editor then holds a clean (saved) copy, exactly as a named open
 *  would produce. */
function openSaved(
  fakes: ReturnType<typeof makeFakes>,
  name: string,
  doc: WorkflowDoc,
): WorkflowEditorComponent {
  trustTmpProject();
  const dir = join(tmp, ".little-coder", "workflows");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${name}.json`), JSON.stringify(doc));
  const loaded = loadWorkflow(tmp, name);
  if (!loaded) throw new Error(`test setup: could not load "${name}"`);
  return makeEditor(fakes, {
    phase: "edit",
    name,
    doc: loaded as WorkflowDoc,
  });
}

/** Move the list selection down `downs` rows (list starts on the
 *  workflow row at index 0; nodes follow in Object.keys order). */
function selectDown(c: WorkflowEditorComponent, downs: number): void {
  for (let i = 0; i < downs; i++) c.handleInput("\x1b[B");
}

/** Extract the inspector (right) pane from a combined render line. The
 *  panes are joined as `left + "│" + " " + right`; no def-derived label
 *  used in these tests contains "│", so the first occurrence is the
 *  pane separator. */
function rightPane(line: string): string {
  const i = line.indexOf("│");
  return i === -1 ? "" : line.slice(i + 1).replace(/^ /, "");
}

describe("WorkflowEditorComponent (headless)", () => {
  it("pick phase: renders the list + 'New workflow…', q quits via done", () => {
    const fakes = makeFakes(tmp);
    const c = makeEditor(fakes, { phase: "pick" });
    const lines = c.render(80);
    expect(lines.some((l) => l.includes("choose a workflow"))).toBe(true);
    expect(lines.some((l) => l.includes("New workflow"))).toBe(true);
    expect(fakes.doneCalled()).toBe(0);
    c.handleInput("q");
    expect(fakes.doneCalled()).toBe(1);
  });

  it("pick phase: an untrusted project hides project workflows", () => {
    // Save a project-scope workflow in the untrusted tmp project.
    mkdirSync(join(tmp, ".little-coder", "workflows"), { recursive: true });
    writeFileSync(
      join(tmp, ".little-coder", "workflows", "secret.json"),
      JSON.stringify(validDoc("secret")),
    );
    const fakes = makeFakes(tmp);
    const c = makeEditor(fakes, { phase: "pick" });
    const t0 = Date.now();
    const out = c.render(80).join("\n");
    expect(out).not.toContain("secret");
    // And trusted → visible. The editor memoizes the trust decision
    // with a 2 s TTL, so advance the clock past the TTL for the flip
    // to become visible.
    trustTmpProject();
    vi.useFakeTimers();
    vi.setSystemTime(t0 + 3000);
    try {
      const out2 = c.render(80).join("\n");
      expect(out2).toContain("secret");
    } finally {
      vi.useRealTimers();
    }
  });

  it("edit phase: n opens the add-node menu; enter adds the first type; ctrl+z undoes", () => {
    const fakes = makeFakes(tmp);
    const c = makeEditor(fakes, { phase: "edit", name: "wf", doc: validDoc() });
    const before = Object.keys((c as any).doc.nodes).length;
    c.handleInput("n");
    expect((c as any).menu).toBeTruthy();
    c.handleInput("\r"); // first menu item: "subagent"
    expect((c as any).menu).toBeNull();
    const nodes = Object.keys((c as any).doc.nodes);
    expect(nodes).toHaveLength(before + 1);
    expect((c as any).doc.nodes.subagent).toEqual({
      type: "subagent",
      agent: "",
      task: "",
    });
    // Undo removes it again.
    c.handleInput("\x1a"); // ctrl+z
    expect(Object.keys((c as any).doc.nodes)).toHaveLength(before);
  });

  it("edit phase: wire (w) adds an edge to the selected node; x removes it", () => {
    const fakes = makeFakes(tmp);
    const doc = validDoc();
    doc.nodes!.b = { type: "code", code: "" };
    const c = makeEditor(fakes, { phase: "edit", name: "wf", doc });
    // list: 0=workflow, 1=a, 2=b → select "a" (index 1)
    c.handleInput("\x1b[B"); // down
    c.handleInput("w");
    expect((c as any).menu).toBeTruthy();
    c.handleInput("\r"); // wire a → b (first target)
    expect((c as any).doc.edges).toEqual([{ from: "a", to: "b" }]);
    // Select the edge row (index 2 = workflow,a,b → edge is index 3)
    c.handleInput("\x1b[B");
    c.handleInput("\x1b[B");
    c.handleInput("x");
    expect((c as any).doc.edges).toEqual([]);
  });

  it("edit phase: x on a selected node deletes the node and its edges; the list clamps to the workflow row", () => {
    const fakes = makeFakes(tmp);
    const doc = validDoc();
    doc.nodes!.b = { type: "code", code: "(ctx) => 'b'" };
    doc.edges = [{ from: "a", to: "b" }];
    const c = makeEditor(fakes, { phase: "edit", name: "wf", doc });
    // list: 0=workflow, 1=a, 2=b, 3=edge → select node a (index 1).
    c.handleInput("\x1b[B");
    c.handleInput("x");
    expect((c as any).statusText).toMatch(/deleted node/);
    // The node and EVERY edge touching it are gone from the doc.
    expect(Object.keys((c as any).doc.nodes)).toEqual(["b"]);
    expect((c as any).doc.edges).toEqual([]);
    // Selection clamped onto the row before the deleted one (workflow).
    expect((c as any).listIdx).toBe(0);
    // Delete the last node too: only the workflow row remains.
    c.handleInput("\x1b[B"); // down → node b (index 1 of 2)
    c.handleInput("x");
    expect((c as any).statusText).toMatch(/deleted node/);
    expect(Object.keys((c as any).doc.nodes)).toEqual([]);
    expect((c as any).doc.edges).toEqual([]);
    // One list entry left (the workflow row), selection on it — no crash.
    expect((c as any).listEntries()).toHaveLength(1);
    expect((c as any).listIdx).toBe(0);
    expect(c.render(80).some((l) => l.includes("> wf"))).toBe(true);
    // x on the clamped selection is the workflow-level delete confirm
    // (not a crash, not a bogus doc mutation).
    c.handleInput("x");
    expect((c as any).confirm).toBeTruthy();
    expect((c as any).confirm.title).toContain('Delete workflow "wf"');
  });

  it("edit phase: deleting a node reindexes the list; x on the surviving edge deletes exactly it (stale-selection pin)", () => {
    const fakes = makeFakes(tmp);
    const doc = validDoc();
    doc.nodes!.b = { type: "code", code: "(ctx) => 'b'" };
    doc.nodes!.c = { type: "code", code: "(ctx) => 'c'" };
    doc.edges = [
      { from: "a", to: "b" },
      { from: "b", to: "c" },
    ];
    const c = makeEditor(fakes, { phase: "edit", name: "wf", doc });
    // list: 0=workflow, 1=a, 2=b, 3=c, 4=edge(a→b), 5=edge(b→c).
    // Start with the LAST edge selected (edge 1 = b→c)...
    selectDown(c, 5);
    expect((c as any).listEntries()[5]).toMatchObject({
      kind: "edge",
      idx: 1,
    });
    // ...and move the selection up onto the node whose deletion makes
    // that edge disappear (c — deleting b would remove BOTH edges).
    c.handleInput("\x1b[A"); // up
    c.handleInput("\x1b[A"); // up
    expect((c as any).listEntries()[3]).toMatchObject({
      kind: "node",
      id: "c",
    });
    c.handleInput("x");
    expect((c as any).statusText).toMatch(/deleted node c/);
    expect(Object.keys((c as any).doc.nodes)).toEqual(["a", "b"]);
    // The surviving edge (a→b) reindexed down to list slot 3; the
    // selection landed on the row BEFORE the deleted node (b) — in
    // range, not a stale index.
    expect((c as any).doc.edges).toEqual([{ from: "a", to: "b" }]);
    expect((c as any).listEntries()).toHaveLength(4);
    expect((c as any).listIdx).toBe(2);
    expect((c as any).listEntries()[2]).toMatchObject({
      kind: "node",
      id: "b",
    });
    // One down selects the reindexed surviving edge; x deletes EXACTLY
    // it (no shifted-row misfire, no crash).
    c.handleInput("\x1b[B");
    expect((c as any).listEntries()[3]).toMatchObject({
      kind: "edge",
      idx: 0,
    });
    c.handleInput("x");
    expect((c as any).statusText).toMatch(/deleted edge/);
    expect((c as any).doc.edges).toEqual([]);
    // Both nodes remain but are now disconnected (two entry nodes) —
    // the validator correctly flags the doc; the render must still work
    // (no crash on the reindexed list) and show the surviving rows.
    expect((c as any).validation.ok).toBe(false);
    const out = c.render(80).join("\n");
    expect(out).toContain("✗");
    expect(out).toContain("a  [subagent]");
    expect(out).toContain("b  [code]");
  });

  it("edit phase: s saves to the project dir only when trusted + valid", () => {
    const fakes = makeFakes(tmp);
    const c = makeEditor(fakes, { phase: "edit", name: "wf", doc: validDoc() });
    c.handleInput("s");
    expect(loadWorkflow(tmp, "wf")).toBeNull(); // untrusted → refused
    expect((c as any).statusText).toMatch(/not trusted/);

    trustTmpProject();
    c.handleInput("s");
    const saved = loadWorkflow(tmp, "wf");
    expect(saved).toBeTruthy();
    expect(saved!.name).toBe("wf");
    expect((c as any).unsaved).toBe(false);
    // The status must carry the REAL path, not a stringified result object.
    const savePath = join(tmp, ".little-coder", "workflows", "wf.json");
    expect((c as any).statusText).toContain(savePath);
    expect((c as any).statusText).not.toContain("[object Object]");
  });

  it("edit phase: s refuses to save an invalid doc (unknown template ref)", () => {
    const fakes = makeFakes(tmp);
    trustTmpProject();
    const doc = validDoc();
    (doc.nodes!.a as any).task = "review {{args.missing}}";
    const c = makeEditor(fakes, { phase: "edit", name: "wf", doc });
    const lines = c.render(80).join("\n");
    expect(lines).toContain("✗");
    c.handleInput("s");
    expect(loadWorkflow(tmp, "wf")).toBeNull();
    expect(fakes.notes.join("\n") + (c as any).statusText).toMatch(
      /unknown template reference/,
    );
  });

  it("edit phase: keystroke revalidation is debounced ~150 ms from the last keystroke", () => {
    const fakes = makeFakes(tmp);
    const c = makeEditor(fakes, { phase: "edit", name: "wf", doc: validDoc() });
    vi.useFakeTimers();
    try {
      expect((c as any).validation.ok).toBe(true);
      // Make the doc invalid via an editor-field keystroke (unknown
      // template reference) — the live-sync lands the text on every
      // keystroke...
      selectDown(c, 1);
      (c as any).setFocus("n.a.task");
      for (const ch of "{{args.missing}}") c.handleInput(ch);
      expect((c as any).doc.nodes.a.task).toBe("do the thing{{args.missing}}");
      // ...but the (expensive) REVALIDATION has not run yet: validation
      // still holds the pre-keystroke result.
      expect((c as any).validation.ok).toBe(true);
      // 150 ms after the LAST keystroke the debounced revalidation fires
      // and the validation line catches up.
      vi.advanceTimersByTime(150);
      expect((c as any).validation.ok).toBe(false);
      expect((c as any).validation.errors.join("\n")).toMatch(
        /unknown template reference/,
      );
      expect(c.render(80).join("\n")).toContain("✗");
    } finally {
      vi.useRealTimers();
    }
  });

  it("edit phase: save notifies when a binding changed since open; silent when unchanged", () => {
    const fakes = makeFakes(tmp);
    trustTmpProject();
    const c = makeEditor(fakes, { phase: "edit", name: "wf", doc: validDoc() });
    // Change the command binding on the live doc (as the field editor would).
    const r = setBindingField((c as any).doc, "command", "wf-ops");
    (c as any).doc = r.doc;
    (c as any).revalidate();
    c.handleInput("s");
    expect(loadWorkflow(tmp, "wf")).toBeTruthy();
    expect(fakes.notes.some((n) => n.includes("next session load"))).toBe(true);
    const seen = fakes.notes.filter((n) =>
      n.includes("next session load"),
    ).length;
    // Re-save with no further binding change → no second notice.
    c.handleInput("s");
    expect(
      fakes.notes.filter((n) => n.includes("next session load")).length,
    ).toBe(seen);
  });

  it("edit phase: r refuses to run an unsaved doc", () => {
    const fakes = makeFakes(tmp);
    trustTmpProject();
    const c = makeEditor(fakes, { phase: "edit", name: "wf", doc: validDoc() });
    // Live-edit the description (stays VALID, just unsaved):
    // tab into the description field, type, escape back to the list.
    c.handleInput("\t");
    c.handleInput("x");
    c.handleInput("\x1b");
    expect((c as any).unsaved).toBe(true);
    c.handleInput("r");
    expect((c as any).statusText).toMatch(/save first/);
    expect((c as any).running).toBe(false);
  });

  it("edit phase: escape with unsaved changes asks to confirm; n keeps, y quits", () => {
    const fakes = makeFakes(tmp);
    const c = makeEditor(fakes, { phase: "edit", name: "wf", doc: validDoc() });
    c.handleInput("n"); // dirty via menu open? no — menu open alone is not dirty.
    (c as any).menu = null;
    // Make it dirty: add a node and confirm.
    c.handleInput("n");
    c.handleInput("\r");
    c.handleInput("\x1b"); // escape → confirm (dirty)
    expect((c as any).confirm).toBeTruthy();
    expect(fakes.doneCalled()).toBe(0);
    c.handleInput("n"); // no → keep editing
    expect(fakes.doneCalled()).toBe(0);
    expect((c as any).confirm).toBeNull();
    c.handleInput("\x1b"); // escape again
    c.handleInput("y"); // yes → done
    expect(fakes.doneCalled()).toBe(1);
  });

  it("edit phase: q quits without confirm when clean", () => {
    const fakes = makeFakes(tmp);
    const c = makeEditor(fakes, { phase: "edit", name: "wf", doc: validDoc() });
    c.handleInput("q");
    expect(fakes.doneCalled()).toBe(1);
  });

  it("edit phase: q with unsaved changes confirms; n keeps, y quits", () => {
    const fakes = makeFakes(tmp);
    trustTmpProject();
    const c = makeEditor(fakes, { phase: "edit", name: "wf", doc: validDoc() });
    // Make it dirty: add a node (menu first item + enter) — the same
    // committed-change pattern as the other unsaved-marker tests.
    c.handleInput("n");
    c.handleInput("\r");
    expect((c as any).unsaved).toBe(true);
    // q → in-surface confirm, visible in the right pane; not done yet.
    c.handleInput("q");
    expect((c as any).confirm).toBeTruthy();
    expect(fakes.doneCalled()).toBe(0);
    const out = c.render(80).join("\n");
    expect(out).toContain("Unsaved changes — quit anyway?");
    expect(out).toContain("y/enter: yes");
    // Esc = no → back to editing, confirm gone, still not done.
    c.handleInput("\x1b");
    expect((c as any).confirm).toBeNull();
    expect(fakes.doneCalled()).toBe(0);
    const after = c.render(80).join("\n");
    expect(after).not.toContain("Unsaved changes — quit anyway?");
    // Still dirty → q confirms again; y → done.
    c.handleInput("q");
    expect((c as any).confirm).toBeTruthy();
    c.handleInput("y");
    expect(fakes.doneCalled()).toBe(1);
  });

  it("render: header shows dirty marker and validation line; help line present", () => {
    const fakes = makeFakes(tmp);
    const c = makeEditor(fakes, { phase: "edit", name: "wf", doc: validDoc() });
    let out = c.render(80).join("\n");
    expect(out).toContain("workflow: wf");
    expect(out).toContain("✓ valid");
    expect(out).toContain("ctrl+z undo");
    // Help-line tiers (renderHelpLine): the FULL line only renders at
    // width >= visibleWidth(fullText) + 4 — it now lists d/a/u/i/c too,
    // so 120 cols is the MIDDLE tier; below 90 is the short tier.
    const full =
      "q quit · ↑↓ list · tab field · enter picker · n node · w wire · x del · " +
      "d dup-as · s save · r run · a arg/case · u/i move · c case op · " +
      "ctrl+z undo · ctrl+shift+z redo";
    const atFull = c.render(visibleWidth(full) + 4).join("\n");
    expect(atFull).toContain("ctrl+shift+z redo");
    expect(atFull).toContain("a arg/case");
    expect(atFull).toContain("c case op");
    const atMid = c.render(120).join("\n");
    expect(atMid).toContain(
      "q quit · ↑↓ list · tab field · n node · w wire · x del · s save · r run · ctrl+z undo",
    );
    expect(atMid).not.toContain("a arg/case");
    const atShort = c.render(60).join("\n");
    // The 79-col short tier is truncated at width 60 — assert the prefix
    // that fits, and that the middle-only "tab field" chunk is absent.
    expect(atShort).toContain(
      "q quit · ↑↓ list · tab · n node · w wire · x del",
    );
    expect(atShort).not.toContain("tab field");
    // Dirty after an edit:
    c.handleInput("n");
    c.handleInput("\r");
    out = c.render(80).join("\n");
    expect(out).toContain("●");
  });

  it("render: narrow width (60) — no line exceeds the width", () => {
    const fakes = makeFakes(tmp);
    // A doc with a long node id, long task, and an edge so the inspector
    // and list panes both have content to clamp.
    const doc = validDoc("a-very-long-workflow-name-for-clamping");
    (doc.nodes!.a as any).task =
      "review this extremely long task text that definitely overflows a narrow pane";
    doc.nodes!.b = { type: "code", code: "(ctx) => ctx" };
    doc.edges = [{ from: "a", to: "b" }];
    const c = makeEditor(fakes, { phase: "edit", name: doc.name, doc });
    // pi-tui's truncateToWidth injects ANSI resets, so measure VISUAL width
    // (the terminal column count), not raw string length.
    for (const w of [60, 50, 40]) {
      const lines = c.render(w);
      for (const l of lines) {
        expect(visibleWidth(l)).toBeLessThanOrEqual(w);
      }
    }
  });

  it("save: a doc loaded from GLOBAL scope still writes to project scope (override)", () => {
    const fakes = makeFakes(tmp);
    trustTmpProject();
    const doc = validDoc("gwf");
    const c = makeEditor(fakes, {
      phase: "edit",
      name: "gwf",
      doc,
      scope: "global",
    });
    c.handleInput("s");
    // The write lands in the PROJECT dir (tmp/.little-coder/workflows),
    // not a global dir — the web-parity "save creates a project override".
    const saved = loadWorkflow(tmp, "gwf");
    expect(saved).toBeTruthy();
    expect(saved!.name).toBe("gwf");
    expect((c as any).unsaved).toBe(false);
  });

  it("edit phase: node rename via Enter + focus change commits once (S1)", () => {
    const fakes = makeFakes(tmp);
    const doc = validDoc();
    doc.nodes!.b = { type: "code", code: "" };
    doc.edges = [{ from: "a", to: "b" }];
    const c = makeEditor(fakes, { phase: "edit", name: "wf", doc });
    // Select node "a" (list: workflow, a, b, edge) so its rename row
    // exists, then focus that row.
    c.handleInput("\x1b[B"); // down
    (c as any).setFocus("n.a.id");
    expect((c as any).field).toBeTruthy();
    expect((c as any).field.comp.getValue()).toBe("a");
    // Rename a → c and commit with Enter (the field closes on Enter).
    (c as any).field.comp.setValue("c");
    c.handleInput("\r");
    // The stale-row bug: any later focus change re-applied the rename
    // against the captured pre-rename id → false "reverted" status.
    c.handleInput("\t");
    expect((c as any).statusText).not.toMatch(/reverted/);
    expect((c as any).statusText).not.toContain("no such node");
    // Applied exactly once: node re-keyed a → c, edge re-pointed.
    expect(Object.keys((c as any).doc.nodes).sort()).toEqual(["b", "c"]);
    expect((c as any).doc.edges).toEqual([{ from: "c", to: "b" }]);
    // The commit created a history entry.
    expect((c as any).history.canUndo).toBe(true);
    // Selection + focus re-pointed onto the renamed node (no desync).
    expect((c as any).listEntries()[(c as any).listIdx]).toMatchObject({
      kind: "node",
      id: "c",
    });
    expect((c as any).focusRow).toBe("n.c.agent");
  });

  it("edit phase: arg rename via Enter + blur keeps default/desc (S2)", () => {
    const fakes = makeFakes(tmp);
    const doc = validDoc();
    doc.args = { k: { type: "string", default: "d", description: "desc" } };
    const c = makeEditor(fakes, { phase: "edit", name: "wf", doc });
    // listIdx 0 (the workflow row) → the arg rows exist.
    (c as any).setFocus("arg.k.key");
    expect((c as any).field).toBeTruthy();
    expect((c as any).field.comp.getValue()).toBe("k");
    (c as any).field.comp.setValue("k2");
    c.handleInput("\r");
    // Blur/focus change after the commit — the old bug re-applied
    // renameArg against the removed key and recreated the arg BARE.
    c.handleInput("\t");
    expect((c as any).statusText).not.toMatch(/reverted/);
    expect((c as any).doc.args.k).toBeUndefined();
    // The arg's default + description survived the rename.
    expect((c as any).doc.args.k2).toEqual({
      type: "string",
      default: "d",
      description: "desc",
    });
    expect((c as any).history.canUndo).toBe(true);
  });

  it("edit phase: successful save reports the real path (S3)", () => {
    const fakes = makeFakes(tmp);
    trustTmpProject();
    const c = makeEditor(fakes, { phase: "edit", name: "wf", doc: validDoc() });
    c.handleInput("s");
    const savePath = join(tmp, ".little-coder", "workflows", "wf.json");
    expect(existsSync(savePath)).toBe(true);
    expect((c as any).statusText).toContain(savePath);
    expect((c as any).statusText).not.toContain("[object Object]");
    expect((c as any).statusText.startsWith("saved →")).toBe(true);
    expect((c as any).unsaved).toBe(false);
  });

  it("edit phase: a failed save keeps the doc dirty (S3)", () => {
    const fakes = makeFakes(tmp);
    trustTmpProject();
    const c = makeEditor(fakes, { phase: "edit", name: "wf", doc: validDoc() });
    // Dirty the doc (live-edit the description, then blur).
    c.handleInput("\t");
    c.handleInput("x");
    c.handleInput("\x1b");
    expect((c as any).unsaved).toBe(true);
    const savedJsonBefore = (c as any).savedJson;
    // Block the write: a DIRECTORY at the exact save path makes the
    // final atomic rename fail (EISDIR) → saveWorkflow { ok:false }.
    const savePath = join(tmp, ".little-coder", "workflows", "wf.json");
    mkdirSync(savePath, { recursive: true });
    c.handleInput("s");
    expect((c as any).statusText).toMatch(/save failed/);
    expect((c as any).statusText).not.toContain("[object Object]");
    // Dirty state preserved — nothing was written, nothing cleared.
    expect((c as any).unsaved).toBe(true);
    expect((c as any).savedJson).toBe(savedJsonBefore);
    expect(loadWorkflow(tmp, "wf")).toBeNull();
  });

  it("edit phase: arg rename onto an existing key overwrites (collision)", () => {
    const fakes = makeFakes(tmp);
    const doc = validDoc();
    doc.args = {
      k: { type: "string", default: "d", description: "desc" },
      k2: { type: "string", default: "other" },
    };
    const c = makeEditor(fakes, { phase: "edit", name: "wf", doc });
    (c as any).setFocus("arg.k.key");
    (c as any).field.comp.setValue("k2");
    c.handleInput("\r");
    expect((c as any).statusText).not.toMatch(/reverted/);
    // COLLISION OVERWRITES: old key gone, new key carries the OLD key's
    // value (the colliding arg's own value is discarded).
    expect((c as any).doc.args).toEqual({
      k2: { type: "string", default: "d", description: "desc" },
    });
    expect((c as any).history.canUndo).toBe(true);
  });

  it("edit phase: d duplicates the saved workflow (new/existing/invalid)", () => {
    const fakes = makeFakes(tmp);
    trustTmpProject();
    const dir = join(tmp, ".little-coder", "workflows");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "wf.json"), JSON.stringify(validDoc("wf")));
    writeFileSync(join(dir, "wf2.json"), JSON.stringify(validDoc("wf2")));
    const c = makeEditor(fakes, {
      phase: "edit",
      name: "wf",
      doc: validDoc("wf"),
    });
    // (1) duplicate to a NEW name → file + notify + status.
    c.handleInput("d");
    expect((c as any).prompt).toBeTruthy();
    expect((c as any).prompt.title).toBe("Duplicate as (name):");
    for (const ch of "wf3") c.handleInput(ch);
    c.handleInput("\r");
    expect((c as any).prompt).toBeNull();
    expect(existsSync(join(dir, "wf3.json"))).toBe(true);
    const dup = loadWorkflow(tmp, "wf3");
    expect(dup).toBeTruthy();
    expect(dup!.name).toBe("wf3");
    const dupNote = fakes.notes.some((n) =>
      n.includes('Duplicated "wf" → "wf3"'),
    );
    expect(dupNote).toBe(true);
    expect((c as any).statusText).toContain("duplicated →");
    // (2) duplicate onto an EXISTING name → error, no new file.
    const namesBefore = readdirSync(dir).sort();
    c.handleInput("d");
    for (const ch of "wf2") c.handleInput(ch);
    c.handleInput("\r");
    expect((c as any).statusText).toMatch(/already exists/);
    expect(readdirSync(dir).sort()).toEqual(namesBefore);
    // (3) duplicate with an INVALID name (sanitizes to nothing) → refused.
    c.handleInput("d");
    for (const ch of "---") c.handleInput(ch);
    c.handleInput("\r");
    expect((c as any).statusText).toMatch(/invalid name/);
    expect(readdirSync(dir).sort()).toEqual(namesBefore);
  });

  it("edit phase: d on an UNSAVED doc refuses to duplicate (save first; no prompt, no file)", () => {
    const fakes = makeFakes(tmp);
    const c = openSaved(fakes, "wf", validDoc());
    // Dirty the doc the standard way: tab into the description field,
    // type, esc back to the list.
    c.handleInput("\t");
    c.handleInput("x");
    c.handleInput("\x1b");
    expect((c as any).unsaved).toBe(true);
    const namesBefore = readdirSync(
      join(tmp, ".little-coder", "workflows"),
    ).sort();
    c.handleInput("d");
    expect((c as any).statusText).toMatch(/save .* first/);
    // No prompt opens and nothing is written to disk.
    expect((c as any).prompt).toBeNull();
    expect(readdirSync(join(tmp, ".little-coder", "workflows")).sort()).toEqual(
      namesBefore,
    );
  });

  it("edit phase: d — Esc on the name prompt cancels the duplicate (no file)", () => {
    const fakes = makeFakes(tmp);
    const c = openSaved(fakes, "wf", validDoc());
    c.handleInput("d");
    expect((c as any).prompt).toBeTruthy();
    expect((c as any).prompt.title).toBe("Duplicate as (name):");
    for (const ch of "dupname") c.handleInput(ch);
    c.handleInput("\x1b");
    expect((c as any).statusText).toMatch(/duplicate cancelled/);
    expect(
      existsSync(join(tmp, ".little-coder", "workflows", "dupname.json")),
    ).toBe(false);
  });

  it("edit phase: d onto the CURRENT name is refused (pick a NEW name)", () => {
    const fakes = makeFakes(tmp);
    const c = openSaved(fakes, "wf", validDoc());
    const namesBefore = readdirSync(
      join(tmp, ".little-coder", "workflows"),
    ).sort();
    c.handleInput("d");
    for (const ch of "wf") c.handleInput(ch);
    c.handleInput("\r");
    expect((c as any).statusText).toMatch(/pick a NEW name/);
    expect(readdirSync(join(tmp, ".little-coder", "workflows")).sort()).toEqual(
      namesBefore,
    );
  });

  it("edit phase: a duplicate whose save fails reports duplicate failed (no success notify)", () => {
    const fakes = makeFakes(tmp);
    const c = openSaved(fakes, "wf", validDoc());
    // Block the write the way the S3 save-failure test does: a DIRECTORY
    // at the exact save path makes the final atomic rename fail (EISDIR)
    // → saveWorkflow { ok: false }. (More reliable than chmod in this
    // environment — no mode restore needed for cleanup.)
    const dupPath = join(tmp, ".little-coder", "workflows", "dupfail.json");
    mkdirSync(dupPath, { recursive: true });
    c.handleInput("d");
    for (const ch of "dupfail") c.handleInput(ch);
    c.handleInput("\r");
    expect((c as any).statusText).toMatch(/duplicate failed/);
    // The success notify (with the real path) must NOT have fired.
    expect(fakes.notes.join("\n")).not.toContain("Duplicated");
  });

  it("delete flow: x confirms in-surface; y deletes, n keeps", () => {
    const dir = join(tmp, ".little-coder", "workflows");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "del.json"), JSON.stringify(validDoc("del")));
    writeFileSync(join(dir, "keep.json"), JSON.stringify(validDoc("keep")));
    trustTmpProject();

    // (a) YES → the file is deleted, a notify fires, the surface closes.
    const fakes = makeFakes(tmp);
    const c = makeEditor(fakes, { phase: "pick" });
    // Pick list: del, keep, "＋ New workflow…" — "del" is at index 0.
    c.handleInput("\r");
    expect((c as any).phase).toBe("edit");
    expect((c as any).name).toBe("del");
    c.handleInput("x");
    // The in-surface ConfirmState, rendered in the right pane: the
    // title + yes/no hint are visible on screen.
    expect((c as any).confirm).toBeTruthy();
    expect((c as any).confirm.title).toContain('Delete workflow "del"');
    const delOut = c.render(80).join("\n");
    expect(delOut).toContain("Delete workflow");
    expect(delOut).toContain("y/enter: yes");
    c.handleInput("y");
    expect((c as any).confirm).toBeNull();
    expect(existsSync(join(dir, "del.json"))).toBe(false);
    const delNote = fakes.notes.some((n) =>
      n.includes('Workflow "del" deleted'),
    );
    expect(delNote).toBe(true);
    expect(fakes.doneCalled()).toBe(1);

    // (b) NO → the file remains and the surface stays open.
    const fakes2 = makeFakes(tmp);
    const c2 = makeEditor(fakes2, { phase: "pick" });
    // "del" is gone → list: keep, new → "keep" at index 0.
    c2.handleInput("\r");
    expect((c2 as any).name).toBe("keep");
    c2.handleInput("x");
    expect((c2 as any).confirm).toBeTruthy();
    c2.handleInput("n");
    expect((c2 as any).confirm).toBeNull();
    expect(fakes2.doneCalled()).toBe(0);
    expect(existsSync(join(dir, "keep.json"))).toBe(true);
  });

  it("delete flow: untrusted project deletes the GLOBAL workflow file", () => {
    // Redirect the global dir via HOME (the same trick workflow-def.test.mjs
    // uses — workflowsDirs' global path is $HOME/.little-coder/workflows).
    const tmpHome = mkdtempSync(join(tmpdir(), "wf-editor-home-"));
    const prevHome = process.env.HOME;
    process.env.HOME = tmpHome;
    try {
      const gdir = join(tmpHome, ".little-coder", "workflows");
      mkdirSync(gdir, { recursive: true });
      writeFileSync(join(gdir, "gwf.json"), JSON.stringify(validDoc("gwf")));
      const fakes = makeFakes(tmp); // tmp project: untrusted, no project defs
      const c = makeEditor(fakes, { phase: "pick" });
      // Only visible entry before "＋ New workflow…": the global workflow.
      c.handleInput("\r");
      expect((c as any).phase).toBe("edit");
      expect((c as any).name).toBe("gwf");
      expect((c as any).scope).toBe("global");
      // A HIDDEN project-scope file of the same name now exists on disk
      // (it appeared after the pick list was computed, where it would
      // shadow the global entry). The scope-restricted delete (scope
      // "global") must leave it untouched.
      mkdirSync(join(tmp, ".little-coder", "workflows"), { recursive: true });
      writeFileSync(
        join(tmp, ".little-coder", "workflows", "gwf.json"),
        JSON.stringify(validDoc("gwf")),
      );
      c.handleInput("x");
      expect((c as any).confirm).toBeTruthy();
      c.handleInput("\r"); // Enter confirms too (y/Enter = yes)
      expect((c as any).confirm).toBeNull();
      expect(existsSync(join(gdir, "gwf.json"))).toBe(false);
      // The hidden project-scope file of the same name survived the
      // scope-restricted delete.
      expect(
        existsSync(join(tmp, ".little-coder", "workflows", "gwf.json")),
      ).toBe(true);
      const delNote = fakes.notes.some((n) =>
        n.includes('Workflow "gwf" deleted'),
      );
      expect(delNote).toBe(true);
      expect(fakes.doneCalled()).toBe(1);
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it("delete flow: trust revoked after open → project-scope delete refused at act time (fail-closed)", () => {
    const fakes = makeFakes(tmp);
    const c = openSaved(fakes, "del", validDoc("del"));
    expect((c as any).scope).toBe("project");
    // Revoke the project trust AFTER the surface opened (trust state may
    // change mid-surface; the act-time check must win).
    writeFileSync(join(tmpAgent, "trust.json"), JSON.stringify({}));
    _clearTrustCacheForTests();
    c.handleInput("x");
    expect((c as any).confirm).toBeTruthy();
    c.handleInput("y");
    expect(
      existsSync(join(tmp, ".little-coder", "workflows", "del.json")),
    ).toBe(true);
    expect(fakes.doneCalled()).toBe(0);
    expect((c as any).statusText).toMatch(/not trusted/);
  });

  it("delete flow: trusted project deleting a visible GLOBAL workflow touches only the global file", () => {
    // Redirect the global dir via HOME (same trick as above). The
    // project IS trusted, and a malformed same-named project file
    // appears on disk AFTER the named open — the delete must still
    // target exactly the governing (global) file, never first-
    // hit-wins on the disk.
    const tmpHome = mkdtempSync(join(tmpdir(), "wf-editor-home-"));
    const prevHome = process.env.HOME;
    process.env.HOME = tmpHome;
    try {
      const gdir = join(tmpHome, ".little-coder", "workflows");
      mkdirSync(gdir, { recursive: true });
      writeFileSync(join(gdir, "gwf.json"), JSON.stringify(validDoc("gwf")));
      trustTmpProject();
      const fakes = makeFakes(tmp);
      const c = makeEditor(fakes, { phase: "pick" });
      c.handleInput("\r"); // only visible entry: the global workflow
      expect((c as any).name).toBe("gwf");
      expect((c as any).scope).toBe("global");
      mkdirSync(join(tmp, ".little-coder", "workflows"), { recursive: true });
      writeFileSync(
        join(tmp, ".little-coder", "workflows", "gwf.json"),
        JSON.stringify(validDoc("gwf")),
      );
      c.handleInput("x");
      expect((c as any).confirm).toBeTruthy();
      c.handleInput("y");
      expect(existsSync(join(gdir, "gwf.json"))).toBe(false);
      expect(
        existsSync(join(tmp, ".little-coder", "workflows", "gwf.json")),
      ).toBe(true);
      expect(fakes.doneCalled()).toBe(1);
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it("save flow: saving a global-resolving workflow re-resolves the scope to the governing project file", () => {
    const tmpHome = mkdtempSync(join(tmpdir(), "wf-editor-home-"));
    const prevHome = process.env.HOME;
    process.env.HOME = tmpHome;
    try {
      const gdir = join(tmpHome, ".little-coder", "workflows");
      mkdirSync(gdir, { recursive: true });
      writeFileSync(join(gdir, "gwf.json"), JSON.stringify(validDoc("gwf")));
      trustTmpProject();
      const fakes = makeFakes(tmp);
      const c = makeEditor(fakes, { phase: "pick" });
      c.handleInput("\r"); // open the only visible workflow (global)
      expect((c as any).scope).toBe("global");
      // Edit + save: saveWorkflow writes the PROJECT file, which then
      // governs (project shadows global) — the label must follow.
      (c as any).setFocus("wf.description");
      c.handleInput("X");
      c.handleInput("\x1b"); // blur (commits the history point)
      c.handleInput("s");
      expect((c as any).statusText).toMatch(/saved →/);
      expect(
        existsSync(join(tmp, ".little-coder", "workflows", "gwf.json")),
      ).toBe(true);
      expect((c as any).scope).toBe("project");
      expect(c.render(80).join("\n")).toContain("[project]");
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it("render: control chars in def-derived strings never reach the TUI (Security-M1)", () => {
    const fakes = makeFakes(tmp);
    // A raw node id (\x07) is validator-invalid and an edge label with an
    // ANSI escape is validator-valid — both are def-derived untrusted
    // input on the render path.
    const bell = "\u0007";
    const doc = {
      name: "sec",
      version: 1,
      description: "clean",
      args: {},
      nodes: {
        [`a${bell}b`]: {
          type: "subagent",
          agent: "RESEARCH",
          task: `do the ${bell}thing`,
        },
        c: { type: "code", code: "(ctx) => 'c'" },
      },
      edges: [{ from: `a${bell}b`, to: "c", label: "ok\u001b[31mred" }],
    } as unknown as WorkflowDoc;
    const c = makeEditor(fakes, { phase: "edit", name: "sec", doc });
    // pi-tui's truncateToWidth appends a \x1b[0m reset whenever it
    // truncates a line (framework behavior, not def-derived) — so the
    // audit is: every escape in the output must be exactly that reset.
    const assertNoDefEscapes = (out: string) => {
      expect(out).not.toContain(bell);
      expect(out).not.toContain("\u001b[31m"); // the label's color code
      let i = out.indexOf("\u001b");
      while (i !== -1) {
        expect(out.slice(i, i + 4)).toBe("\u001b[0m");
        i = out.indexOf("\u001b", i + 4);
      }
    };
    // List pane: the sanitized node id + the sanitized edge label.
    let out = c.render(80).join("\n");
    assertNoDefEscapes(out);
    expect(out).toContain("ab → c"); // "a\x07b → c" sanitized
    // Inspector: the task field value (selected node entry).
    selectDown(c, 1);
    out = c.render(80).join("\n");
    assertNoDefEscapes(out);
  });

  it("new workflow flow: pick → name → template → edit phase", () => {
    // Redirect HOME so no global workflows leak into the pick list.
    const tmpHome = mkdtempSync(join(tmpdir(), "wf-editor-home-"));
    const prevHome = process.env.HOME;
    process.env.HOME = tmpHome;
    try {
      const fakes = makeFakes(tmp);
      const c = makeEditor(fakes, { phase: "pick" });
      // Zero workflows → the only entry is "＋ New workflow…".
      c.handleInput("\r");
      expect((c as any).phase).toBe("new-name");
      // The new-name phase renders the naming prompt (8d).
      expect(c.render(80).join("\n")).toContain("new workflow name:");
      for (const ch of "wf9") c.handleInput(ch);
      c.handleInput("\r");
      expect((c as any).phase).toBe("new-template");
      expect((c as any).menu).toBeTruthy();
      // The template phase renders the starter menu (8d).
      expect(c.render(80).join("\n")).toContain("empty workflow");
      // Template items: "empty workflow" (idx 0) first, then the starters
      // — pick "starter: split-review" (one down + enter).
      c.handleInput("\x1b[B"); // down
      c.handleInput("\r");
      expect((c as any).menu).toBeNull();
      expect((c as any).phase).toBe("edit");
      expect((c as any).name).toBe("wf9");
      expect((c as any).fresh).toBe(true);
      expect((c as any).doc.name).toBe("wf9");
      expect(Object.keys((c as any).doc.nodes)).toEqual([
        "research",
        "split",
        "review",
        "join",
      ]);
      expect((c as any).doc.args).toEqual({
        target: { type: "string", required: true },
      });
      expect((c as any).unsaved).toBe(true);
      expect((c as any).statusText).toContain(
        'new workflow "wf9" — unsaved; s to save',
      );
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it("new workflow flow: name collision in an untrusted project points at /trust", () => {
    // Redirect HOME so the pick list is empty apart from "New
    // workflow…". A project workflow exists on disk but the project is
    // UNTRUSTED — the pick list hides it, yet the name collision must
    // still be detected (loadWorkflow reads the disk) and the message
    // must name the remedy (/trust), not just "pick another name".
    const tmpHome = mkdtempSync(join(tmpdir(), "wf-editor-home-"));
    const prevHome = process.env.HOME;
    process.env.HOME = tmpHome;
    try {
      mkdirSync(join(tmp, ".little-coder", "workflows"), { recursive: true });
      writeFileSync(
        join(tmp, ".little-coder", "workflows", "dup.json"),
        JSON.stringify(validDoc("dup")),
      );
      const fakes = makeFakes(tmp);
      const c = makeEditor(fakes, { phase: "pick" });
      c.handleInput("\r"); // "＋ New workflow…"
      expect((c as any).phase).toBe("new-name");
      for (const ch of "dup") c.handleInput(ch);
      c.handleInput("\r");
      expect((c as any).phase).toBe("new-name"); // still naming
      expect((c as any).statusText).toMatch(/already exists/);
      expect((c as any).statusText).toMatch(/\/trust/);
      expect(fakes.doneCalled()).toBe(0);
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it("new workflow flow: a collision with a GLOBAL workflow names the global (no /trust remedy)", () => {
    // Redirect HOME (the file's global-dir trick) so a valid GLOBAL
    // workflow exists apart from the (untrusted, empty) project.
    const tmpHome = mkdtempSync(join(tmpdir(), "wf-editor-home-"));
    const prevHome = process.env.HOME;
    process.env.HOME = tmpHome;
    try {
      const gdir = join(tmpHome, ".little-coder", "workflows");
      mkdirSync(gdir, { recursive: true });
      writeFileSync(join(gdir, "gwf.json"), JSON.stringify(validDoc("gwf")));
      const fakes = makeFakes(tmp); // tmp project: untrusted, no project defs
      const c = makeEditor(fakes, { phase: "pick" });
      // Pick list: gwf [global], ＋ New workflow… → one down, enter.
      c.handleInput("\x1b[B");
      c.handleInput("\r");
      expect((c as any).phase).toBe("new-name");
      for (const ch of "gwf") c.handleInput(ch);
      c.handleInput("\r");
      expect((c as any).phase).toBe("new-name"); // still naming
      expect((c as any).statusText).toMatch(
        /a global workflow .* already exists/,
      );
      // The /trust remedy belongs to the project-scope branch only
      // (that wording is pinned by the untrusted-project test above).
      expect((c as any).statusText).not.toMatch(/trust/);
      expect(fakes.doneCalled()).toBe(0);
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it("new workflow flow: Esc bails out of the name prompt and the template menu (back to pick)", () => {
    // Redirect HOME so no global workflows leak into the pick list.
    const tmpHome = mkdtempSync(join(tmpdir(), "wf-editor-home-"));
    const prevHome = process.env.HOME;
    process.env.HOME = tmpHome;
    try {
      const fakes = makeFakes(tmp);
      const c = makeEditor(fakes, { phase: "pick" });
      // Zero workflows → the only entry is "＋ New workflow…".
      c.handleInput("\r");
      expect((c as any).phase).toBe("new-name");
      expect(c.render(80).join("\n")).toContain("new workflow name:");
      // Esc in the name prompt → back to pick (the surface stays open).
      c.handleInput("\x1b");
      expect((c as any).phase).toBe("pick");
      expect(fakes.doneCalled()).toBe(0);
      // Reach the template menu, then bail out there the same way.
      c.handleInput("\r"); // "＋ New workflow…" again
      for (const ch of "wfz") c.handleInput(ch);
      c.handleInput("\r");
      expect((c as any).phase).toBe("new-template");
      expect((c as any).menu).toBeTruthy();
      c.handleInput("\x1b"); // Esc in the template menu
      expect((c as any).phase).toBe("pick");
      expect((c as any).menu).toBeNull();
      expect(fakes.doneCalled()).toBe(0);
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it("edit phase: ctrl+z undoes; ctrl+shift+z and ctrl+y redo", () => {
    const fakes = makeFakes(tmp);
    const c = makeEditor(fakes, { phase: "edit", name: "wf", doc: validDoc() });
    const before = Object.keys((c as any).doc.nodes).length;
    // Commit a change: add a "subagent" node (menu first item + enter).
    c.handleInput("n");
    c.handleInput("\r");
    expect(Object.keys((c as any).doc.nodes)).toHaveLength(before + 1);
    expect((c as any).doc.nodes.subagent).toEqual({
      type: "subagent",
      agent: "",
      task: "",
    });
    // Undo.
    c.handleInput("\x1a"); // ctrl+z
    expect(Object.keys((c as any).doc.nodes)).toHaveLength(before);
    expect((c as any).history.canUndo).toBe(false);
    expect((c as any).history.canRedo).toBe(true);
    // Redo via ctrl+shift+z (CSI-u: codepoint 122 = 'z', modifiers 6 =
    // 1 + shift(1) + ctrl(4) — the byte sequence kitty terminals send).
    c.handleInput("\x1b[122;6u");
    expect(Object.keys((c as any).doc.nodes)).toHaveLength(before + 1);
    expect((c as any).doc.nodes.subagent).toEqual({
      type: "subagent",
      agent: "",
      task: "",
    });
    expect((c as any).history.canRedo).toBe(false);
    // The ctrl+y alias: undo again, then redo with ctrl+y.
    c.handleInput("\x1a"); // ctrl+z
    expect(Object.keys((c as any).doc.nodes)).toHaveLength(before);
    c.handleInput("\x19"); // ctrl+y
    expect(Object.keys((c as any).doc.nodes)).toHaveLength(before + 1);
    expect((c as any).history.canRedo).toBe(false);
  });

  it("edit phase: r refuses to run a saved doc with a gate node", () => {
    const fakes = makeFakes(tmp);
    // VALID doc with a gate: a (sole entry) → g (gate, one outgoing edge)
    // → b.
    const doc: WorkflowDoc = {
      name: "gatewf",
      version: 1,
      description: "gate pre-flight",
      args: {},
      nodes: {
        a: { type: "subagent", agent: "RESEARCH", task: "t" },
        g: { type: "gate", prompt: "ok?" },
        b: { type: "code", code: "(ctx) => 'done'" },
      },
      edges: [
        { from: "a", to: "g" },
        { from: "g", to: "b" },
      ],
    };
    const c = openSaved(fakes, "gatewf", doc);
    c.handleInput("r");
    const out = c.render(80).join("\n");
    expect(out).toMatch(/gate/);
    expect((c as any).statusText).toMatch(/gate/);
    expect((c as any).running).toBe(false);
    expect(fakes.doneCalled()).toBe(0);
  });

  it("edit phase: r refuses to run a saved doc with an action node", () => {
    const fakes = makeFakes(tmp);
    // An action's side effect belongs to the session: a notify the user
    // should see, a plan-phase handoff that swaps the surface. Same stance
    // as the gate refusal above.
    const doc: WorkflowDoc = {
      name: "actwf",
      version: 1,
      description: "action pre-flight",
      args: {},
      nodes: {
        a: { type: "subagent", agent: "RESEARCH", task: "t" },
        n: { type: "action", action: "notify", message: "done: {{a}}" },
      },
      edges: [{ from: "a", to: "n" }],
    };
    const c = openSaved(fakes, "actwf", doc);
    c.handleInput("r");
    expect((c as any).statusText).toMatch(/action node/);
    expect((c as any).statusText).toMatch(/\/workflow actwf/);
    expect((c as any).running).toBe(false);
    expect(fakes.doneCalled()).toBe(0);
  });

  it("edit phase: an if node gets input + predicate rows; an if edge gets a true/false picker", () => {
    const fakes = makeFakes(tmp);
    const doc: WorkflowDoc = {
      name: "ifwf",
      version: 1,
      description: "if editing",
      args: {},
      nodes: {
        src: { type: "code", code: "(ctx) => 'go'" },
        check: { type: "if", input: "{{src}}", contains: "go" },
        yes: { type: "code", code: "(ctx) => 'Y'" },
        no: { type: "code", code: "(ctx) => 'N'" },
      },
      edges: [
        { from: "src", to: "check" },
        { from: "check", to: "yes", label: "true" },
        { from: "check", to: "no", label: "false" },
      ],
    };
    const c = makeEditor(fakes, { phase: "edit", name: "ifwf", doc });
    const rows = () =>
      (c as any).rows.map(
        (r: { id: string; label?: string; display?: () => string }) => ({
          id: r.id,
          label: r.label,
          text: r.display ? r.display() : "",
        }),
      );
    // List order: workflow, src, check → 2 down selects the if node.
    c.render(120);
    selectDown(c, 2);
    c.render(120);
    const byId = Object.fromEntries(rows().map((r: any) => [r.id, r]));
    expect(byId["n.check.input"].label).toMatch(/input/);
    expect(byId["n.check.input"].text).toBe("{{src}}");
    expect(byId["n.check.predicate"].text).toBe("contains");
    // The predicate's value row shows the CURRENT operator's value.
    expect(byId["n.check.predicateValue"].text).toBe("go");
    // No case list: the two arms are the labelled edges, said by a hint row.
    expect(byId["n.check.if-hint"].label).toMatch(/true and false/);

    // An if-sourced edge's label is the BRANCH: a picker of exactly the two
    // labels the validator accepts (a switch's label stays free text).
    let hops = 0;
    while (
      hops < 8 &&
      !c.render(120).map(rightPane).join("\n").includes("check → yes")
    ) {
      selectDown(c, 1);
      hops += 1;
    }
    c.render(120);
    const labelRow = (c as any).rows.find((r: { id: string }) =>
      r.id.endsWith(".label"),
    );
    expect(labelRow).toBeDefined();
    expect(labelRow.kind).toBe("picker");
    expect(labelRow.options()).toEqual(["(none\u2026)", "true", "false"]);
    expect(labelRow.display()).toBe("true");
  });

  it("edit phase: an action node composes only the active variant's rows", () => {
    const fakes = makeFakes(tmp);
    const doc: WorkflowDoc = {
      name: "actdocwf",
      version: 1,
      description: "action editing",
      args: {},
      nodes: {
        a: { type: "code", code: "(ctx) => 'x'" },
        w: {
          type: "action",
          action: "write_file",
          path: "plans/x.md",
          content: "{{a}}",
        },
      },
      edges: [{ from: "a", to: "w" }],
    };
    const c = makeEditor(fakes, { phase: "edit", name: "actdocwf", doc });
    c.render(120);
    selectDown(c, 2); // workflow, a, w → the action node
    c.render(120);
    const rows = (c as any).rows as Array<{
      id: string;
      display?: () => string;
      options?: () => string[];
    }>;
    const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
    expect(byId["n.w.action"].options!()).toEqual([
      "notify",
      "write_file",
      "plan_phase",
    ]);
    expect(byId["n.w.path"].display!()).toBe("plans/x.md");
    expect(byId["n.w.content"].display!()).toBe("{{a}}");
    // The plan_phase-only `op` row is NOT composed for a write_file variant.
    expect(byId["n.w.op"]).toBeUndefined();
    // Neither is another variant's message field.
    expect(byId["n.w.message"]).toBeUndefined();
  });

  it("edit phase: re-opening a live-edited multi-line field keeps the previous edit (data loss)", () => {
    const fakes = makeFakes(tmp);
    const c = makeEditor(fakes, { phase: "edit", name: "wf", doc: validDoc() });
    // validDoc's node a has task "do the thing". Inspector rows are
    // only built for the selected entry → select node a first.
    selectDown(c, 1);
    (c as any).setFocus("n.a.task");
    expect((c as any).field.comp.getText()).toBe("do the thing");
    // Live-edit (each keystroke syncs into the doc).
    for (const ch of "NEWTEXT") c.handleInput(ch);
    expect((c as any).doc.nodes.a.task).toBe("do the thingNEWTEXT");
    // Esc blurs (commits history) without touching the doc.
    c.handleInput("\x1b");
    expect((c as any).doc.nodes.a.task).toBe("do the thingNEWTEXT");
    // Re-open: the field must re-seed from the LIVE doc, not the
    // row-build-time snapshot.
    (c as any).setFocus("n.a.task");
    expect((c as any).field.comp.getText()).toBe("do the thingNEWTEXT");
    // One more keystroke must extend the live text — the regression
    // re-seeded the pre-edit snapshot, so this keystroke wrote
    // "do the thingX" and lost "NEWTEXT".
    c.handleInput("X");
    expect((c as any).doc.nodes.a.task).toBe("do the thingNEWTEXTX");
  });

  it("edit phase: the same live-edit keep-alive holds for the description field", () => {
    const fakes = makeFakes(tmp);
    const c = makeEditor(fakes, { phase: "edit", name: "wf", doc: validDoc() });
    // listIdx 0 (the workflow row) → wf.description is a focusable row.
    (c as any).setFocus("wf.description");
    for (const ch of "EDITED") c.handleInput(ch);
    expect((c as any).doc.description).toBe("test workflowEDITED");
    c.handleInput("\x1b");
    (c as any).setFocus("wf.description");
    expect((c as any).field.comp.getText()).toBe("test workflowEDITED");
    c.handleInput("!");
    expect((c as any).doc.description).toBe("test workflowEDITED!");
  });

  it("edit phase: Enter in a multi-line field commits doc + history (no wipe, no stale re-seed)", () => {
    const fakes = makeFakes(tmp);
    const c = makeEditor(fakes, { phase: "edit", name: "wf", doc: validDoc() });
    selectDown(c, 1); // select node a (its inspector rows must exist)
    (c as any).setFocus("n.a.task");
    for (const ch of "NEW") c.handleInput(ch);
    c.handleInput("\r"); // Enter → commit (pi-tui's pre-submit
    // onChange("") must not wipe the committed doc).
    expect((c as any).doc.nodes.a.task).toBe("do the thingNEW");
    // The history commit point holds the committed text: Esc (blur) and
    // then ctrl+z reverts exactly to the pre-edit doc.
    c.handleInput("\x1b");
    c.handleInput("\x1a"); // ctrl+z
    expect((c as any).doc.nodes.a.task).toBe("do the thing");
  });

  it("edit phase: a double-Enter in a multi-line field keeps the committed value (2nd Enter no-op)", () => {
    const fakes = makeFakes(tmp);
    const c = makeEditor(fakes, { phase: "edit", name: "wf", doc: validDoc() });
    selectDown(c, 1); // select node a (its inspector rows must exist)
    (c as any).setFocus("n.a.task");
    expect((c as any).field.comp.getText()).toBe("do the thing");
    for (const ch of "hello") c.handleInput(ch);
    expect((c as any).doc.nodes.a.task).toBe("do the thinghello");
    // Enter #1 commits. pi-tui's Editor fires onSubmit on EVERY Enter —
    // after the first submit its buffer is CLEARED, so Enter #2 lands
    // on an empty editor (submitValue: clear → onChange("") →
    // onSubmit("")).
    c.handleInput("\r");
    expect((c as any).doc.nodes.a.task).toBe("do the thinghello");
    expect((c as any).field.comp.getText()).toBe(""); // editor cleared
    // Enter #2: the empty submit must NO-OP — the committed value
    // survives (the pre-fix bug re-applied "" and wiped it).
    c.handleInput("\r");
    expect((c as any).doc.nodes.a.task).toBe("do the thinghello");
    // The pre-commit value is reachable in exactly ONE undo (the empty
    // submit added no doc change and no history point).
    c.handleInput("\x1b"); // blur (the field stays open after Enter-commit)
    c.handleInput("\x1a"); // ctrl+z
    expect((c as any).doc.nodes.a.task).toBe("do the thing");
  });

  it("edit phase: a deliberate clear (empty field + Enter) commits the empty value (not a revert)", () => {
    const fakes = makeFakes(tmp);
    const c = makeEditor(fakes, { phase: "edit", name: "wf", doc: validDoc() });
    selectDown(c, 1);
    (c as any).setFocus("n.a.task");
    expect((c as any).field.comp.getText()).toBe("do the thing");
    // Type "abc" and delete all 3 typed chars, then clear the remaining
    // 12 chars too: the deliberate end state is an EMPTY field.
    for (const ch of "abc") c.handleInput(ch);
    expect((c as any).doc.nodes.a.task).toBe("do the thingabc");
    for (let i = 0; i < 15; i++) c.handleInput("\x7f"); // backspace ×15
    expect((c as any).field.comp.getText()).toBe("");
    expect((c as any).doc.nodes.a.task).toBe(""); // live-synced to ""
    // Enter on the empty field commits the empty value...
    c.handleInput("\r");
    expect((c as any).doc.nodes.a.task).toBe("");
    // ...as a REAL history point: one undo restores the pre-clear text
    // (the clear was committed, not reverted).
    c.handleInput("\x1b");
    c.handleInput("\x1a");
    expect((c as any).doc.nodes.a.task).toBe("do the thing");
  });

  it("edit phase: a on the workflow row adds the arg row immediately (no rowsDirty gap)", () => {
    const fakes = makeFakes(tmp);
    const c = makeEditor(fakes, { phase: "edit", name: "wf", doc: validDoc() });
    // listIdx 0 (the workflow row).
    c.handleInput("a");
    const key = Object.keys((c as any).doc.args)[0];
    expect(key).toBe("arg");
    // The new row is in the model without an intervening render, and a
    // render right away shows it.
    const row = (c as any).rowById(`arg.${key}.key`);
    expect(row).toBeTruthy();
    const out = c.render(80).join("\n");
    expect(out).toContain(`arg: ${key}`);
  });

  it("edit phase: a on a selected switch node adds a case row immediately", () => {
    const fakes = makeFakes(tmp);
    const doc: WorkflowDoc = {
      name: "swadd",
      version: 1,
      description: "a adds a case",
      args: {},
      nodes: {
        sw: {
          type: "switch",
          input: "{{x}}",
          cases: [{ label: "one", equals: "one" }],
        },
        a: { type: "code", code: "(ctx) => 'x'" },
      },
      edges: [{ from: "a", to: "sw" }],
    };
    const c = makeEditor(fakes, { phase: "edit", name: "swadd", doc });
    // Select the switch node (list: workflow, sw, a, edge → 1 down),
    // then `a` adds a case via the switch case path.
    selectDown(c, 1);
    c.handleInput("a");
    const cases = (c as any).doc.nodes.sw.cases;
    expect(cases).toHaveLength(2);
    expect(cases[1].label).toBe("case2");
    // The new case row appears without any other key pressed.
    const out = c.render(80).join("\n");
    expect(out).toContain("case2");
  });

  it("edit phase: the agent picker wiring — Enter opens it, selecting an agent writes the doc", () => {
    const fakes = makeFakes(tmp);
    const c = makeEditor(fakes, { phase: "edit", name: "wf", doc: validDoc() });
    // Select node a (list: workflow, a, edge → 1 down) and focus the
    // agent picker row (the only UI route into the agent picker, which
    // feeds the run pre-flight).
    selectDown(c, 1);
    (c as any).setFocus("n.a.agent");
    expect((c as any).field).toBeNull(); // a picker is not a text field
    c.handleInput("\r");
    expect((c as any).menu).toBeTruthy();
    const agentRow = (c as any).rowById("n.a.agent");
    const opts = agentRow.options();
    expect(opts[0]).toBe("(none)");
    c.handleInput("\x1b[B"); // down → first real agent option
    c.handleInput("\r"); // confirm
    expect((c as any).menu).toBeNull();
    expect(opts[1]).not.toBe("(none)");
    expect((c as any).doc.nodes.a.agent).toBe(opts[1]);
    expect((c as any).history.canUndo).toBe(true);
  });

  it("edit phase: the edge kind picker selects 'map' (wiring)", () => {
    const fakes = makeFakes(tmp);
    const doc: WorkflowDoc = {
      name: "edgewf",
      version: 1,
      description: "edge kind",
      args: {},
      nodes: {
        a: { type: "code", code: "(ctx) => 'x'" },
        b: { type: "code", code: "(ctx) => 'b'" },
      },
      edges: [{ from: "a", to: "b" }],
    };
    const c = makeEditor(fakes, { phase: "edit", name: "edgewf", doc });
    // Select the edge (list: workflow, a, b, edge → 3 downs) and open
    // the kind picker.
    selectDown(c, 3);
    (c as any).setFocus("e.0.kind");
    c.handleInput("\r");
    expect((c as any).menu).toBeTruthy();
    c.handleInput("\x1b[B"); // down → "map"
    c.handleInput("\r");
    expect((c as any).menu).toBeNull();
    expect((c as any).doc.edges[0].kind).toBe("map");
  });

  it("edit phase: every toggle the editor exposes flips its doc field (wiring)", () => {
    const fakes = makeFakes(tmp);
    const doc: WorkflowDoc = {
      name: "tg",
      version: 1,
      description: "toggles",
      args: { target: { type: "string", required: false, default: "x-y" } },
      nodes: {
        e: { type: "code", code: "(ctx) => 'x-y'" },
        sp: {
          type: "split",
          input: "{{e}}",
          delimiter: "-",
          trim: false,
          dropEmpty: false,
        },
      },
      edges: [{ from: "e", to: "sp" }],
    };
    const c = makeEditor(fakes, { phase: "edit", name: "tg", doc });
    // (1) the arg required toggle (workflow row selected by default).
    (c as any).setFocus("arg.target.required");
    c.handleInput("\r");
    expect((c as any).doc.args.target.required).toBe(true);
    // (2)+(3) the split toggles (select node sp: 2 downs).
    selectDown(c, 2);
    (c as any).setFocus("n.sp.trim");
    c.handleInput("\r");
    expect((c as any).doc.nodes.sp.trim).toBe(true);
    (c as any).setFocus("n.sp.dropEmpty");
    c.handleInput("\r");
    expect((c as any).doc.nodes.sp.dropEmpty).toBe(true);
    expect((c as any).history.canUndo).toBe(true);
  });

  describe("switch/arg key routing (row-object lookup, not row-id regex)", () => {
    /** A VALID switch doc whose dotted-id switch (or only switch) is the
     *  routing target; `withSw` adds a plain `sw` switch ahead of it. */
    function dottedSwitchDoc(name: string, withSw: boolean): WorkflowDoc {
      const nodes: WorkflowDoc["nodes"] = {
        a: { type: "code", code: "(ctx) => 'x'" },
        "sw.case.0": {
          type: "switch",
          input: "{{a}}",
          cases: [
            { label: "one", equals: "1" },
            { label: "other", default: true },
          ],
        },
        d1: { type: "code", code: "(ctx) => 'd1'" },
        d2: { type: "code", code: "(ctx) => 'd2'" },
      };
      const edges: WorkflowDoc["edges"] = [
        { from: "a", to: "sw.case.0" },
        { from: "sw.case.0", to: "d1", label: "one" },
        { from: "sw.case.0", to: "d2", label: "other" },
      ];
      if (withSw) {
        // Object.keys order puts sw/sw1/sw2 BEFORE the dotted node.
        const ordered: WorkflowDoc["nodes"] = {
          a: nodes.a,
          sw: {
            type: "switch",
            input: "{{a}}",
            cases: [
              { label: "one", equals: "1" },
              { label: "other", default: true },
            ],
          },
          sw1: { type: "code", code: "(ctx) => 's1'" },
          sw2: { type: "code", code: "(ctx) => 's2'" },
          "sw.case.0": nodes["sw.case.0"],
          d1: nodes.d1,
          d2: nodes.d2,
        };
        return {
          name,
          version: 1,
          description: "two switches, one dotted id",
          args: {},
          nodes: ordered,
          edges: [
            { from: "a", to: "sw" },
            { from: "sw", to: "sw1", label: "one" },
            { from: "sw", to: "sw2", label: "other" },
            ...edges,
          ],
        };
      }
      return {
        name,
        version: 1,
        description: "only switch has a dotted id",
        args: {},
        nodes,
        edges,
      };
    }

    it("F2: x on a case row of 'sw.case.0' deletes from sw.case.0, not sw", () => {
      const fakes = makeFakes(tmp);
      const c = openSaved(fakes, "sw", dottedSwitchDoc("sw", true));
      // list: 0 workflow, 1 a, 2 sw, 3 sw1, 4 sw2, 5 sw.case.0
      selectDown(c, 5);
      (c as any).setFocus("n.sw.case.0.case.1.op"); // picker row: no field
      c.handleInput("x");
      expect((c as any).doc.nodes["sw.case.0"].cases).toHaveLength(1);
      expect((c as any).doc.nodes.sw.cases).toHaveLength(2);
    });

    it("F2b: a lone switch named 'sw.case.0' resolves to itself", () => {
      const fakes = makeFakes(tmp);
      const c = openSaved(fakes, "dotted", dottedSwitchDoc("dotted", false));
      // list: 0 workflow, 1 a, 2 sw.case.0
      selectDown(c, 2);
      (c as any).setFocus("n.sw.case.0.case.1.op");
      c.handleInput("x");
      expect((c as any).doc.nodes["sw.case.0"].cases).toHaveLength(1);
      const out = c.render(80).join("\n");
      expect(out).not.toContain("no such switch node");
      expect((c as any).statusText).not.toContain("no such switch node");
    });

    it("u moves case 1 of 'sw.case.0' up; sw stays untouched", () => {
      const fakes = makeFakes(tmp);
      const c = openSaved(fakes, "sw", dottedSwitchDoc("sw", true));
      selectDown(c, 5);
      (c as any).setFocus("n.sw.case.0.case.1.op");
      c.handleInput("u");
      expect(
        (c as any).doc.nodes["sw.case.0"].cases.map((x: any) => x.label),
      ).toEqual(["other", "one"]);
      expect((c as any).doc.nodes.sw.cases.map((x: any) => x.label)).toEqual([
        "one",
        "other",
      ]);
    });

    it("c opens the operator menu for case 2 of 'sw.case.0' (not case 1 of sw)", () => {
      const fakes = makeFakes(tmp);
      const c = openSaved(fakes, "sw", dottedSwitchDoc("sw", true));
      selectDown(c, 5);
      (c as any).setFocus("n.sw.case.0.case.1.op");
      c.handleInput("c");
      expect((c as any).menu).toBeTruthy();
      expect((c as any).menu.title).toBe("case 2 operator");
    });

    it("F3: x on the key row of arg 'k.b' removes 'k.b', not 'k'", () => {
      const fakes = makeFakes(tmp);
      const doc = validDoc("argdot");
      doc.args = { k: { type: "string" }, "k.b": { type: "string" } };
      const c = openSaved(fakes, "argdot", doc);
      // listIdx 0 (the workflow row) → the arg rows exist.
      (c as any).setFocus("arg.k.b.key");
      expect((c as any).field).toBeTruthy();
      expect((c as any).field.comp.getValue()).toBe("k.b");
      c.handleInput("x");
      expect((c as any).doc.args.k).toEqual({ type: "string" });
      expect((c as any).doc.args["k.b"]).toBeUndefined();
    });

    it("F4: x on an unedited case label field deletes the case; an edited field keeps typing", () => {
      const fakes = makeFakes(tmp);
      // Switch sw: case 0 has a non-default op (equals → a value row),
      // case 1 is the default (label/op rows only).
      const doc: WorkflowDoc = {
        name: "swx",
        version: 1,
        description: "case label x-delete",
        args: {},
        nodes: {
          a: { type: "code", code: "(ctx) => 'x'" },
          sw: {
            type: "switch",
            input: "{{a}}",
            cases: [
              { label: "one", equals: "1" },
              { label: "other", default: true },
            ],
          },
          b1: { type: "code", code: "(ctx) => 'b1'" },
          b2: { type: "code", code: "(ctx) => 'b2'" },
        },
        edges: [
          { from: "a", to: "sw" },
          { from: "sw", to: "b1", label: "one" },
          { from: "sw", to: "b2", label: "other" },
        ],
      };
      // (a) unedited label field → x deletes case 0.
      const c = openSaved(fakes, "swx", doc);
      // list: 0 workflow, 1 a, 2 sw
      selectDown(c, 2);
      (c as any).setFocus("n.sw.case.0.label");
      expect((c as any).field).toBeTruthy();
      c.handleInput("x");
      expect((c as any).doc.nodes.sw.cases).toHaveLength(1);

      // (b) typed-into label field → 'x' inserts, the case survives.
      const fakes2 = makeFakes(tmp);
      const c2 = openSaved(fakes2, "swx", doc);
      selectDown(c2, 2);
      (c2 as any).setFocus("n.sw.case.0.label");
      // Start from an empty (edited) field so typed chars land at the
      // cursor without depending on pi-tui's setValue cursor placement.
      (c2 as any).field.comp.setValue("");
      c2.handleInput("y");
      c2.handleInput("x");
      expect((c2 as any).field.comp.getValue()).toBe("yx");
      expect((c2 as any).doc.nodes.sw.cases).toHaveLength(2);
    });

    it("F4c: Esc/Tab/Enter after x on a focused case row is a doc no-op (stale field)", () => {
      // Switch sw with 3 default-op cases; the focused field holds
      // case 1 ("two"). x deletes case 1 — the case list shifts and
      // the row id n.sw.case.1.label now names a DIFFERENT case
      // ("three"). The orphaned field (value "two") must not survive
      // the delete: a later Esc/Tab/Enter must not commit "two" into
      // the shifted case.
      const doc: WorkflowDoc = {
        name: "swx",
        version: 1,
        description: "case label x-delete",
        args: {},
        nodes: {
          sw: {
            type: "switch",
            input: "{{a}}",
            cases: [
              { label: "one", equals: "1" },
              { label: "two", default: true },
              { label: "three", equals: "3" },
            ],
          },
          a: { type: "code", code: "(ctx) => 'x'" },
          b1: { type: "code", code: "(ctx) => 'b1'" },
          b2: { type: "code", code: "(ctx) => 'b2'" },
        },
        edges: [
          { from: "a", to: "sw" },
          { from: "sw", to: "b1", label: "one" },
          { from: "sw", to: "b2", label: "three" },
        ],
      };
      const labels = (c: any) => c.doc.nodes.sw.cases.map((x: any) => x.label);

      // (a) Esc: focus leaves the field — the doc must not change.
      // (list order follows node key order: workflow, sw, a, b1, b2 →
      // one down selects sw.)
      const fakes = makeFakes(tmp);
      const c = openSaved(fakes, "swx", doc);
      selectDown(c, 1);
      (c as any).setFocus("n.sw.case.1.label");
      expect((c as any).field.comp.getValue()).toBe("two");
      c.handleInput("x");
      expect(labels(c)).toEqual(["one", "three"]);
      expect((c as any).field).toBeNull(); // focus dropped on removal
      c.handleInput("\x1b"); // → list pane → unsaved-quit confirm (no doc write)
      expect(labels(c)).toEqual(["one", "three"]);
      expect((c as any).confirm).toBeTruthy(); // Esc reached the list pane
      c.handleInput("n"); // stay

      // (b) Tab: focus cycles from the list onto case 0 ("one") — the
      // orphaned "two" must not be applied anywhere.
      const fakes2 = makeFakes(tmp);
      const c2 = openSaved(fakes2, "swx", doc);
      selectDown(c2, 1);
      (c2 as any).setFocus("n.sw.case.1.label");
      c2.handleInput("x");
      expect(labels(c2)).toEqual(["one", "three"]);
      c2.handleInput("\t");
      expect(labels(c2)).toEqual(["one", "three"]);
      // First focusable target from the list: the switch input row
      // (an Editor, so getText rather than getValue).
      expect((c2 as any).focusRow).toBe("n.sw.input");
      expect((c2 as any).field.comp.getText()).toBe("{{a}}");

      // (c) Enter: picker-activate on a null focusRow is a no-op.
      const fakes3 = makeFakes(tmp);
      const c3 = openSaved(fakes3, "swx", doc);
      selectDown(c3, 1);
      (c3 as any).setFocus("n.sw.case.1.label");
      c3.handleInput("x");
      expect(labels(c3)).toEqual(["one", "three"]);
      c3.handleInput("\r");
      expect(labels(c3)).toEqual(["one", "three"]);
      expect((c3 as any).menu).toBeNull();
    });
  });
});

describe("selection-driven scroll (small terminal)", () => {
  /** A doc with `n` code nodes (n01..nNN) — the list pane then has
   *  1 + n entries (workflow row first). */
  function manyNodesDoc(n: number): WorkflowDoc {
    const nodes: Record<string, WfNodeDef> = {};
    for (let i = 1; i <= n; i++) {
      const id = `n${String(i).padStart(2, "0")}`;
      nodes[id] = { type: "code", code: `(ctx) => '${i}'` };
    }
    return {
      name: "big",
      version: 1,
      description: "",
      args: {},
      nodes,
      edges: [],
    };
  }

  it("list pane: moving the selection down keeps the selected node on screen (30 nodes, 13-row pane)", () => {
    // rows=16 → panes are rows-3 = 13 lines tall; 31 list entries.
    const fakes = makeFakes(tmp, [], { rows: 16 });
    const c = makeEditor(fakes, {
      phase: "edit",
      name: "big",
      doc: manyNodesDoc(30),
    });
    // n01 is visible at the top before any movement...
    expect(c.render(80).some((l) => l.includes("n01  [code]"))).toBe(true);
    // ...and selecting n30 (list index 30) scrolls it into the window.
    selectDown(c, 30);
    const lines = c.render(80);
    expect(lines.some((l) => l.includes("> n30"))).toBe(true);
    expect(lines.some((l) => l.includes("n01  [code]"))).toBe(false);
  });

  it("inspector pane: focusing a deep row keeps the focused row on screen (6 args, 13-row pane)", () => {
    const fakes = makeFakes(tmp, [], { rows: 16 });
    let doc = {
      name: "args",
      version: 1,
      description: "",
      args: {},
      nodes: {},
      edges: [],
    } as WorkflowDoc;
    for (let i = 0; i < 6; i++) {
      const r = addArg(doc);
      if (!r.changed) throw new Error("test setup: addArg no-op");
      doc = r.doc;
    }
    const c = makeEditor(fakes, { phase: "edit", name: "args", doc });
    // 6 args → the workflow section renders ~43 inspector lines in a
    // 13-line pane. Focus the LAST row (arg6's description) directly —
    // the focused row's line must land inside the visible window.
    (c as any).setFocus("arg.arg6.description");
    const right = c.render(80).map(rightPane);
    expect(right.some((l) => l.startsWith("> description"))).toBe(true);
    // The window is lines 30..42 of the pane content: arg5/arg6 sections
    // visible; arg4's key row (label "arg: arg4", line 25) scrolled off
    // the top of the pane. (Assert the full key label — "arg: arg5: arg5"
    // contains "arg: arg" as a substring.)
    expect(right.some((l) => l.includes("arg: arg5"))).toBe(true);
    expect(right.some((l) => l.includes("arg: arg4"))).toBe(false);
  });
});

describe("run pre-flight (agent trust)", () => {
  it("runs a clean saved doc: delegates to runWorkflowByName, re-entry guarded, running clears", async () => {
    const fakes = makeFakes(tmp);
    const c = openSaved(fakes, "wf", validDoc());
    c.handleInput("r");
    expect((c as any).running).toBe(true);
    expect((c as any).statusText).toMatch(/running/);
    expect(runWorkflowByNameMock).toHaveBeenCalledTimes(1);
    expect(runWorkflowByNameMock).toHaveBeenCalledWith(
      fakes.pi,
      "wf",
      "",
      fakes.ctx,
    );
    // A second r while in flight is refused (no second run).
    c.handleInput("r");
    expect((c as any).statusText).toMatch(/already in flight/);
    expect(runWorkflowByNameMock).toHaveBeenCalledTimes(1);
    // The (mock-resolved) run settles → the in-flight flag clears.
    await vi.waitFor(() => expect((c as any).running).toBe(false));
    expect(runWorkflowByNameMock).toHaveBeenCalledTimes(1);
  });

  it("actRun: the run ctx is a copy with ui.confirm stripped (ui.notify kept)", async () => {
    const fakes = makeFakes(tmp);
    // A ctx that HAS ui.confirm — the run must not hand it to the
    // runner (a mid-run trust confirm would swap the editor container
    // out from under the surface).
    const confirm = () => {
      throw new Error("ui.confirm must be stripped from the run ctx");
    };
    const ctx = {
      ...fakes.ctx,
      ui: {
        notify: (m: string) => fakes.notes.push(String(m)),
        confirm,
      },
    } as unknown as ExtensionCommandContext;
    const c = openSaved({ ...fakes, ctx }, "wf", validDoc());
    c.handleInput("r");
    expect(runWorkflowByNameMock).toHaveBeenCalledTimes(1);
    const [pi, name, args, runCtx] = runWorkflowByNameMock.mock.calls[0];
    expect(pi).toBe(fakes.pi);
    expect(name).toBe("wf");
    expect(args).toBe("");
    expect(runCtx).not.toBe(ctx); // a copy, not the original ctx
    expect(runCtx.ui).toBeDefined();
    expect(typeof runCtx.ui.notify).toBe("function"); // notify kept
    expect(runCtx.ui.confirm).toBeUndefined(); // the strip
    // The original ctx is left unmutated.
    expect(ctx.ui.confirm).toBe(confirm);
    await vi.waitFor(() => expect((c as any).running).toBe(false));
  });

  it("refuses an untrusted project agent discovered on disk (names it)", () => {
    const fakes = makeFakes(tmp);
    const doc: WorkflowDoc = {
      name: "agentwf",
      version: 1,
      description: "run pre-flight",
      args: {},
      nodes: { a: { type: "subagent", agent: "proj-x", task: "job" } },
      edges: [],
    };
    // A real project agent on disk in the tmp project's own agents dir —
    // the project WORKFLOW is trusted (openSaved) but the agents dir is
    // not, so the gate must refuse it by name.
    mkdirSync(join(tmp, ".pi", "agents"), { recursive: true });
    writeFileSync(
      join(tmp, ".pi", "agents", "proj-x.md"),
      [
        "---",
        "name: proj-x",
        "description: project agent for the run gate",
        "---",
        "You are proj-x.",
      ].join("\n"),
    );
    const c = openSaved(fakes, "agentwf", doc);
    c.handleInput("r");
    expect((c as any).statusText).toMatch(/not trusted/);
    expect((c as any).statusText).toContain("proj-x");
    expect((c as any).running).toBe(false);
    expect(runWorkflowByNameMock).not.toHaveBeenCalled();
  });

  it("fail-closed: an unreadable agent catalog refuses the run", () => {
    const fakes = makeFakes(tmp);
    discoverAgentCatalogMock.mockImplementation(() => {
      throw new Error("ENOTDIR: catalog unreadable (simulated)");
    });
    const doc: WorkflowDoc = {
      name: "agentfc",
      version: 1,
      description: "fail-closed pre-flight",
      args: {},
      nodes: { a: { type: "subagent", agent: "proj-x", task: "job" } },
      edges: [],
    };
    const c = openSaved(fakes, "agentfc", doc);
    c.handleInput("r");
    expect((c as any).statusText).toMatch(/could not be verified|fail-closed/);
    expect((c as any).running).toBe(false);
    expect(runWorkflowByNameMock).not.toHaveBeenCalled();
  });

  it("a doc with a gate node never reaches runWorkflowByName", () => {
    const fakes = makeFakes(tmp);
    const doc: WorkflowDoc = {
      name: "gatewf2",
      version: 1,
      description: "gate pre-flight",
      args: {},
      nodes: {
        a: { type: "subagent", agent: "RESEARCH", task: "t" },
        g: { type: "gate", prompt: "ok?" },
        b: { type: "code", code: "(ctx) => 'done'" },
      },
      edges: [
        { from: "a", to: "g" },
        { from: "g", to: "b" },
      ],
    };
    const c = openSaved(fakes, "gatewf2", doc);
    c.handleInput("r");
    expect((c as any).statusText).toMatch(/gate/);
    expect((c as any).running).toBe(false);
    expect(runWorkflowByNameMock).not.toHaveBeenCalled();
  });

  it("a user-scoped agent from PI_CODING_AGENT_DIR passes the pre-flight and appears in the picker", async () => {
    // User agents live under $PI_CODING_AGENT_DIR/agents (the harness
    // points it at tmpAgent). This drives the real discovery chain
    // (discoverAgentCatalog) the agent picker uses, so the test asserts
    // the picker options and the run pre-flight gate agree on what is
    // runnable: a user-scoped agent is not project-sourced, so the
    // trust gate lets it through.
    mkdirSync(join(tmpAgent, "agents"), { recursive: true });
    writeFileSync(
      join(tmpAgent, "agents", "uagent-x.md"),
      [
        "---",
        "name: uagent-x",
        "description: user agent for the pre-flight",
        "---",
        "You are uagent-x.",
      ].join("\n"),
    );
    const fakes = makeFakes(tmp);
    const doc = validDoc("agentwf2");
    doc.nodes!.a = { type: "subagent", agent: "uagent-x", task: "job" };
    const c = openSaved(fakes, "agentwf2", doc);
    // Select node a — its inspector rows (incl. the agent picker) are
    // only built for the selected entry.
    selectDown(c, 1);
    const agentRow = (c as any).rowById("n.a.agent");
    expect(agentRow).toBeTruthy();
    expect(agentRow.options()).toContain("uagent-x");
    // Pre-flight: user scope ≠ project scope → the gate passes and the
    // run proceeds.
    c.handleInput("r");
    expect((c as any).running).toBe(true);
    expect((c as any).statusText).not.toMatch(/not trusted/);
    expect(runWorkflowByNameMock).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect((c as any).running).toBe(false));
  });

  it("openPicker: an empty option list warns and opens nothing", () => {
    const fakes = makeFakes(tmp);
    const c = makeEditor(fakes, { phase: "edit", name: "wf", doc: validDoc() });
    const row = {
      id: "synthetic.picker",
      kind: "picker" as const,
      label: "synthetic",
      focusable: true,
      display: () => "",
      options: () => [] as string[],
      applyText: (_v: string) => ({ changed: false }),
    };
    (c as any).openPicker(row);
    expect((c as any).menu).toBeNull();
    expect((c as any).statusText).toBe("no options for this picker");
  });

  it("actRun: a rejected run surfaces 'run failed' and clears running (8e)", async () => {
    const fakes = makeFakes(tmp);
    const c = makeEditor(fakes, { phase: "edit", name: "wf", doc: validDoc() });
    runWorkflowByNameMock.mockRejectedValueOnce(new Error("boom"));
    c.handleInput("r");
    expect((c as any).running).toBe(true);
    await vi.waitFor(() => expect((c as any).running).toBe(false));
    expect((c as any).statusText).toMatch(/run failed: boom/);
  });

  it("actDuplicate: the untrusted-project branch refuses the write (fail-closed, 8e)", () => {
    const fakes = makeFakes(tmp);
    // A saved def in an UNTRUSTED project: the surface is constructed
    // directly (the pick list would hide it) — the act-time trust check
    // must still refuse the duplicate write.
    const dir = join(tmp, ".little-coder", "workflows");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "wf.json"), JSON.stringify(validDoc("wf")));
    const c = makeEditor(fakes, {
      phase: "edit",
      name: "wf",
      doc: validDoc("wf"),
    });
    c.handleInput("d");
    expect((c as any).prompt).toBeTruthy();
    for (const ch of "wf-dup") c.handleInput(ch);
    c.handleInput("\r");
    expect((c as any).prompt).toBeNull();
    expect(existsSync(join(dir, "wf-dup.json"))).toBe(false);
    expect((c as any).statusText).toMatch(/not trusted/);
  });
});

describe("bundled workflow scope", () => {
  it("lists, opens, labels, and runs a bundled workflow in an untrusted project", async () => {
    writeBundledWorkflow("bwf", validDoc("bwf"));
    const fakes = makeFakes(tmp);
    const c = makeEditor(fakes, { phase: "pick" });
    expect(c.render(120).join("\n")).toContain("bwf  [bundled]");
    c.handleInput("\r");
    expect((c as any).phase).toBe("edit");
    expect((c as any).scope).toBe("bundled");
    expect((c as any).statusText).toContain("opened bundled workflow");
    const rendered = c.render(120).join("\n");
    expect(rendered).toContain("[bundled]");
    expect(rendered).toContain("read-only");
    c.handleInput("r");
    await vi.waitFor(() =>
      expect(runWorkflowByNameMock).toHaveBeenCalledTimes(1),
    );
    expect(runWorkflowByNameMock.mock.calls[0][1]).toBe("bwf");
  });

  it("saves bundled edits and duplicates as project overrides", () => {
    trustTmpProject();
    const doc = validDoc("bwf");
    const bundledDir = writeBundledWorkflow("bwf", doc);
    const fakes = makeFakes(tmp);
    const c = makeEditor(fakes, {
      phase: "edit",
      name: "bwf",
      doc,
      scope: "bundled",
    });
    c.handleInput("d");
    for (const ch of "bwf-copy") c.handleInput(ch);
    c.handleInput("\r");
    const projectDir = join(tmp, ".little-coder", "workflows");
    expect(existsSync(join(projectDir, "bwf-copy.json"))).toBe(true);
    c.handleInput("s");
    expect(existsSync(join(projectDir, "bwf.json"))).toBe(true);
    expect(existsSync(join(bundledDir, "bwf.json"))).toBe(true);
    expect((c as any).scope).toBe("project");
    expect((c as any).statusText).toMatch(/saved →/);
  });

  it("refuses bundled save and duplicate in an untrusted project", () => {
    const doc = validDoc("bwf");
    writeBundledWorkflow("bwf", doc);
    const fakes = makeFakes(tmp);
    const c = makeEditor(fakes, {
      phase: "edit",
      name: "bwf",
      doc,
      scope: "bundled",
    });
    c.handleInput("s");
    expect((c as any).statusText).toContain("not trusted");
    c.handleInput("d");
    for (const ch of "bwf-copy") c.handleInput(ch);
    c.handleInput("\r");
    expect((c as any).statusText).toContain("not trusted");
    expect(
      existsSync(join(tmp, ".little-coder", "workflows", "bwf.json")),
    ).toBe(false);
    expect(
      existsSync(join(tmp, ".little-coder", "workflows", "bwf-copy.json")),
    ).toBe(false);
  });

  it("refuses bundled delete cleanly without deleting package data", () => {
    const doc = validDoc("bwf");
    const bundledDir = writeBundledWorkflow("bwf", doc);
    const fakes = makeFakes(tmp);
    const c = makeEditor(fakes, {
      phase: "edit",
      name: "bwf",
      doc,
      scope: "bundled",
    });
    c.handleInput("x");
    expect((c as any).confirm).toBeTruthy();
    c.handleInput("y");
    expect((c as any).statusText).toBe("delete: not found");
    expect((c as any).confirm).toBeNull();
    expect(existsSync(join(bundledDir, "bwf.json"))).toBe(true);
  });

  it("names bundled collisions without offering the project trust remedy", () => {
    writeBundledWorkflow("bwf", validDoc("bwf"));
    const fakes = makeFakes(tmp);
    const c = makeEditor(fakes, { phase: "pick" });
    c.handleInput("\x1b[B"); // bundled workflow, then New workflow…
    c.handleInput("\r");
    for (const ch of "bwf") c.handleInput(ch);
    c.handleInput("\r");
    expect((c as any).phase).toBe("new-name");
    expect((c as any).statusText).toContain("bundled workflow");
    expect((c as any).statusText).toContain("read-only");
    expect((c as any).statusText).not.toContain("/trust");
  });
});

describe("showWorkflowEditor", () => {
  it("refuses a missing workflow with a notify (no custom surface)", async () => {
    const fakes = makeFakes(tmp);
    let customCalled = 0;
    const ctx = {
      ...fakes.ctx,
      ui: {
        notify: (m: string) => fakes.notes.push(String(m)),
        custom: () => {
          customCalled += 1;
        },
      },
    } as unknown as ExtensionCommandContext;
    await showWorkflowEditor(fakes.pi, "ghost", ctx);
    expect(customCalled).toBe(0);
    expect(fakes.notes.join("\n")).toMatch(/not found/i);
  });

  it("headless ctx (hasUI false, no ui.custom) → notify, no throw", async () => {
    const fakes = makeFakes(tmp);
    const ctx = {
      ...fakes.ctx,
      hasUI: false,
      ui: {
        notify: (m: string) => fakes.notes.push(String(m)),
        // no ui.custom at all — the surface must never be opened
      },
    } as unknown as ExtensionCommandContext;
    await expect(showWorkflowEditor(fakes.pi, "wf", ctx)).resolves.toBe(
      undefined,
    );
    expect(fakes.notes.join("\n")).toMatch(/interactive session/);
  });

  it("opens a named workflow in edit phase (custom surface)", async () => {
    const fakes = makeFakes(tmp);
    let component: WorkflowEditorComponent | null = null;
    const ctx = {
      ...fakes.ctx,
      ui: {
        notify: (m: string) => fakes.notes.push(String(m)),
        custom: async (
          fn: (
            tui: TUI,
            theme: Theme,
            kb: KeybindingsManager,
            done: () => void,
          ) => unknown,
        ) => {
          component = fn(
            fakes.tui,
            fakes.theme,
            {} as unknown as KeybindingsManager,
            fakes.done,
          ) as WorkflowEditorComponent;
        },
      },
    } as unknown as ExtensionCommandContext;
    // Need a saved workflow to open — but untrusted project scope is refused;
    // trust first.
    trustTmpProject();
    mkdirSync(join(tmp, ".little-coder", "workflows"), { recursive: true });
    writeFileSync(
      join(tmp, ".little-coder", "workflows", "wf.json"),
      JSON.stringify(validDoc("wf")),
    );
    await showWorkflowEditor(fakes.pi, "wf", ctx);
    expect(component).toBeTruthy();
    expect((component as any).phase).toBe("edit");
    expect((component as any).name).toBe("wf");
  });

  it("refuses an untrusted project-scope open with a /trust remedy message", async () => {
    // A project workflow on disk in an UNTRUSTED project: the surface
    // must not open, and the notify must name the remedy (/trust) —
    // the same message family as the /workflow run refusal (it names
    // the action, not a run).
    const fakes = makeFakes(tmp);
    mkdirSync(join(tmp, ".little-coder", "workflows"), { recursive: true });
    writeFileSync(
      join(tmp, ".little-coder", "workflows", "pwf.json"),
      JSON.stringify(validDoc("pwf")),
    );
    let customCalled = 0;
    const ctx = {
      ...fakes.ctx,
      ui: {
        notify: (m: string) => fakes.notes.push(String(m)),
        custom: async () => {
          customCalled += 1;
          return {} as WorkflowEditorComponent;
        },
      },
    } as unknown as ExtensionCommandContext;
    await showWorkflowEditor(fakes.pi, "pwf", ctx);
    expect(customCalled).toBe(0);
    const note = fakes.notes.find((n) => n.includes("not trusted"));
    expect(note).toBeTruthy();
    expect(note).toMatch(/\/trust/);
    expect(note).toMatch(/open project workflows/);
  });
});

describe("WorkflowEditorComponent graph view", () => {
  it("defaults to list mode and g toggles without changing the document JSON", () => {
    const fakes = makeFakes(tmp);
    const doc = validDoc();
    doc.nodes!.b = { type: "code", code: "(ctx) => 'b'" };
    doc.edges = [{ from: "a", to: "b", label: "next" }];
    const c = makeEditor(fakes, { phase: "edit", name: "wf", doc });
    const before = JSON.stringify((c as any).doc);

    expect((c as any).graphMode).toBe(false);
    expect(c.render(100).join("\n")).not.toContain("graph · g list");
    c.handleInput("g");
    expect((c as any).graphMode).toBe(true);
    const graph = c.render(100).join("\n");
    expect(graph).toContain("[graph]");
    expect(graph).toContain("graph · g list");
    expect(graph).toContain("┌");
    expect(graph).toContain("subagent");
    expect(graph).toContain("→");
    expect(graph).toContain("next");
    expect(JSON.stringify((c as any).doc)).toBe(before);

    // Kitty CSI-u printable input uses the same toggle predicate.
    c.handleInput("\x1b[103u");
    expect((c as any).graphMode).toBe(false);
    expect(c.render(100).join("\n")).not.toContain("graph · g list");
    expect(JSON.stringify((c as any).doc)).toBe(before);
  });

  it("keeps graph selection, inspector focus, and editing actions wired to listIdx", () => {
    const fakes = makeFakes(tmp);
    const doc = validDoc();
    doc.nodes!.b = { type: "code", code: "(ctx) => 'b'" };
    const c = makeEditor(fakes, { phase: "edit", name: "wf", doc });
    c.handleInput("g");
    selectDown(c, 1); // workflow, a, b

    let graph = c.render(100).join("\n");
    expect(graph).toContain(">a");
    expect(graph).toContain("> node a [subagent]");
    expect(c.render(100).map(rightPane).join("\n")).toContain("task");

    // Tab still enters the selected node's inspector.  A printable g in a
    // text field is editing, not a view toggle.
    c.handleInput("\t");
    expect((c as any).focusRow).toBe("n.a.agent");
    c.handleInput("\t");
    expect((c as any).field).toBeTruthy();
    c.handleInput("g");
    expect((c as any).graphMode).toBe(true);
    expect((c as any).doc.nodes.a.task).toContain("g");
    c.handleInput("\x1b");

    // Wire and delete still operate on the same selected entries in graph
    // mode.  The new edge is selected by the unchanged list order.
    c.handleInput("w");
    c.handleInput("\r");
    expect((c as any).doc.edges).toEqual([{ from: "a", to: "b" }]);
    selectDown(c, 2);
    expect((c as any).listEntries()[(c as any).listIdx]).toMatchObject({
      kind: "edge",
      idx: 0,
    });
    graph = c.render(100).join("\n");
    expect(graph).toContain("> a → b");
    c.handleInput("x");
    expect((c as any).doc.edges).toEqual([]);
    expect(() => c.render(100)).not.toThrow();
  });

  it("supports graph-mode undo/redo and narrow terminal clipping", () => {
    const fakes = makeFakes(tmp, [], { rows: 16 });
    const c = makeEditor(fakes, { phase: "edit", name: "wf", doc: validDoc() });
    c.handleInput("g");
    c.handleInput("n");
    c.handleInput("\r");
    expect(Object.keys((c as any).doc.nodes)).toContain("subagent");
    c.handleInput("\x1a");
    expect(Object.keys((c as any).doc.nodes)).not.toContain("subagent");
    c.handleInput("\x19");
    expect(Object.keys((c as any).doc.nodes)).toContain("subagent");
    for (const width of [40, 24, 10, 2, 1]) {
      const lines = c.render(width);
      expect(lines.length).toBeLessThanOrEqual(24);
      for (const line of lines) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(width);
      }
    }
    for (const rows of [1, 2, 5, 14]) {
      (fakes.tui.terminal as any).rows = rows;
      const lines = c.render(40);
      expect(lines.length).toBeLessThanOrEqual(rows);
      for (const line of lines) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(40);
      }
    }
  });

  it("keeps arg and switch-case editing available in graph mode", () => {
    const fakes = makeFakes(tmp);
    const doc = validDoc();
    doc.nodes!.sw = {
      type: "switch",
      input: "{{a}}",
      cases: [{ label: "one", equals: "1" }],
    };
    const c = makeEditor(fakes, { phase: "edit", name: "wf", doc });
    c.handleInput("g");

    // Workflow selection remains index 0, so a still appends an arg.
    c.handleInput("a");
    expect(Object.keys((c as any).doc.args)).toContain("arg");

    // workflow, a, sw: select the switch and append a case in graph mode.
    selectDown(c, 2);
    c.handleInput("a");
    expect((c as any).doc.nodes.sw.cases).toHaveLength(2);
    expect(() => c.render(100)).not.toThrow();
  });

  it("selects and renders a __proto__ node without losing its dictionary entry", () => {
    const doc = JSON.parse(`{
      "name": "wf",
      "version": 1,
      "args": {},
      "nodes": {
        "__proto__": { "type": "code", "code": "(ctx) => 'special'" }
      },
      "edges": []
    }`) as WorkflowDoc;
    const fakes = makeFakes(tmp);
    const c = makeEditor(fakes, { phase: "edit", name: "wf", doc });
    c.handleInput("g");
    selectDown(c, 1);

    const graph = c.render(100).join("\n");
    expect(graph).toContain("__proto__");
    expect(graph).toContain("> node __proto__ [code]");
  });

  it("bounds graph and surface allocation at extreme terminal dimensions", () => {
    const extreme = Number.MAX_SAFE_INTEGER;
    const fakes = makeFakes(tmp, [], { rows: extreme });
    const c = makeEditor(fakes, {
      phase: "edit",
      name: "wf",
      doc: validDoc(),
    });
    c.handleInput("g");

    const lines = c.render(extreme);
    expect(lines).toHaveLength(256);
    for (const line of lines)
      expect(visibleWidth(line)).toBeLessThanOrEqual(512);
  });

  it("saves and runs from graph mode without persisting view state", async () => {
    const fakes = makeFakes(tmp);
    const c = openSaved(fakes, "wf", validDoc());
    c.handleInput("g");
    c.handleInput("s");
    const saved = loadWorkflow(tmp, "wf");
    expect(saved).toBeTruthy();
    expect(JSON.stringify(saved)).not.toContain("positions");
    expect(JSON.stringify(saved)).not.toContain("graphMode");
    expect((c as any).graphMode).toBe(true);

    c.handleInput("r");
    expect(runWorkflowByNameMock).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect((c as any).running).toBe(false));
  });
});
