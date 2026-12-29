/**
 * TUI workflow editor (docs/workflows.md — "workflow editor (TUI)").
 *
 * Port of the web editor (../webui/www/workflow.js) to a non-overlay
 * ctx.ui.custom surface: the host main editor is fully replaced (the
 * usage-dashboard pattern) and restored by the host when the surface
 * closes. One custom surface carries the whole experience — the open
 * phases (pick / new-name / new-template) and the edit mode are internal
 * phases of the WorkflowEditorComponent below.
 *
 * Layout (height = terminal rows):
 *   header (1 line):  workflow: <name>  [<scope>]  [●]  [run: <runId>]
 *   panes:            left = list (workflow | nodes | edges),
 *                     right = inspector (fields for the selection)
 *   validation line:  ✓ valid / ✗ invalid: <first error> (+ status msg)
 *   help line:        keys in use
 *
 * Focus model: exactly one focus target at a time — the list pane, one
 * inspector field (an embedded pi-tui Editor for multi-line text, Input
 * for single-line), or an open menu (SelectList) / name prompt. Text
 * fields swallow all keys while focused (native pi-tui editing).
 *
 * Field semantics mirror the web one-for-one (see workflow-editor-model
 * for the ported mutations):
 *   - multi-line fields sync to the live doc on EVERY change; the history
 *     snapshot is committed at the commit point (Enter, or focus leaving)
 *     — typing alone never creates an undo entry;
 *   - single-line fields commit on Enter or focus-leave (a rename that
 *     collides is rejected: doc unchanged, field reset to the old value);
 *   - pickers commit their chosen option; toggles commit on Enter.
 *
 * No ctx.ui.select/confirm/input calls happen while the surface is open —
 * the host swaps editorContainer for those, which would destroy the
 * surface. Everything interactive (menus, prompts, the delete confirm)
 * lives inside this component.
 *
 * Structure: this file owns the WorkflowEditorComponent (state machine,
 * focus, key handling, actions). The seams the review (Architecture-M1,
 * -M2) asked for live in sibling modules:
 *   - workflow-editor-field.ts: the open-field lifecycle (M2) — the
 *     Editor/Input component, the submit guard, the live-edit sync and
 *     the commit semantics;
 *   - workflow-editor-rows.ts: the Row type + per-type row factories;
 *   - workflow-editor-render.ts: the render layer (palette, Security-M1
 *     sanitization, buildEditorRows composition, pane/surface rendering);
 *   - workflow-editor-dialogs.ts: the in-surface dialog stack
 *     (menu / prompt / confirm);
 *   - workflow-editor-keys.ts: shared key-report predicates.
 */

import {
  Editor,
  Input,
  matchesKey,
  type SelectItem,
  type TUI,
} from "@earendil-works/pi-tui";
import {
  type ExtensionAPI,
  type ExtensionCommandContext,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import {
  NODE_TYPES,
  WORKFLOW_VERSION,
  deleteWorkflow,
  listWorkflows,
  loadWorkflowWithScope,
  sanitizeWorkflowName,
  saveWorkflow,
  starterTemplates,
  workflowScope,
} from "../_shared/workflow-def.mjs";
import {
  areProjectAgentsTrusted,
  discoverAgentCatalog,
  projectAgentsDirFor,
  readSettings,
  redactProjectAgents,
  type AgentConfig,
} from "../_shared/delegation/api.js";
import { getActiveRun } from "./runner.js";
import {
  isWorkflowVisible,
  projectWorkflowsTrusted,
  resolveWorkflowSettings,
  runWorkflowByName,
  workflowGateRefusal,
  workflowRunKey,
  type WorkflowScope,
} from "./workflow-gates.js";
import {
  isDown,
  isEnter,
  isEscape,
  isGraphToggle,
  isLeft,
  isRight,
  isShiftTab,
  isTab,
  isUp,
  keyChar,
} from "./workflow-editor-keys.js";
import {
  DialogStack,
  type ConfirmState,
  type MenuState,
  type PromptState,
} from "./workflow-editor-dialogs.js";
import {
  buildEditorRows,
  paletteOf,
  renderSurface,
  rowText,
  sanitizeRender,
  type ListEntry,
  type Palette,
  type Phase,
  type PickItem,
  type RenderState,
  type StatusLevel,
} from "./workflow-editor-render.js";
import { FieldSession, type FieldComp } from "./workflow-editor-field.js";
import {
  GRAPH_CANVAS_MAX_HEIGHT,
  GRAPH_CANVAS_MAX_WIDTH,
  renderWorkflowGraph,
} from "./workflow-graph.js";
import { type Row, type RowDocAccess } from "./workflow-editor-rows.js";
import {
  addArg,
  addEdge,
  addNode,
  addSwitchCase,
  cloneDoc,
  deleteEdge,
  deleteNode,
  EditorHistory,
  moveSwitchCase,
  removeArg,
  removeSwitchCase,
  setSwitchCaseOp,
  SWITCH_OPS,
  uniqueNodeId,
  validateDoc,
  type SwitchOp,
  type WorkflowDoc,
} from "./workflow-editor-model.js";

// Revalidation (validateDoc) is O(doc) and runs on every keystroke while a
// multi-line field is live-editing. The doc SYNC stays per-keystroke (the
// H1 regression depends on keystroke-level doc updates); only the expensive
// REVALIDATION is debounced ~150ms from the last keystroke, and it is
// flushed synchronously on commit/blur and every structural action (see
// revalidate/revalidateDebounced), so validation is never stale when the
// user acts.
const REVALIDATE_DEBOUNCE_MS = 150;

// ---------------------------------------------------------------------------
// The component
// ---------------------------------------------------------------------------

export interface WorkflowEditorEnv {
  pi: ExtensionAPI;
  ctx: ExtensionCommandContext;
  tui: TUI;
  theme: Theme;
  done: (result?: unknown) => void;
  /** "pick" (no name given) or "edit" (a named workflow, pre-gated). */
  phase: "pick" | "edit";
  /** Edit-mode inputs (required when phase === "edit"). */
  name?: string;
  doc?: WorkflowDoc;
  scope?: WorkflowScope;
  /** "edit" with a fresh in-memory doc (the new-workflow phases). */
  fresh?: boolean;
}

export class WorkflowEditorComponent {
  focused = true;
  private width = 80;
  private height = 24;

  private readonly maxFanOut: number;
  private readonly agents: AgentConfig[];
  /** Active-run registry key — computed ONCE from the session header at
   *  construction (session headers don't change mid-session), so the
   *  header's in-flight guard never re-reads session state per
   *  render/keystroke. */
  private readonly runKey: string;

  private history = new EditorHistory();
  private running = false;
  /** JSON of the last saved state — "unsaved" = working doc differs (or the
   *  workflow was never saved). Live edits count, Enter-commit or not. */
  private savedJson = "";
  /** "Doc changed since the last save/open baseline" — a fast-path
   *  skip for the unsaved dot: while false the JSON compare never runs
   *  (the compare remains the source of truth when the flag is set). */
  private touched = false;
  /** Binding fields at open/last-save — the "bindings changed" notice
   *  compares the saved doc against this baseline. */
  private openedBindings: {
    command?: string;
    tool?: string;
    toolDescription?: string;
  } = {};
  private name = "";
  private scope: WorkflowScope = "project";
  private doc: WorkflowDoc = {};
  private phase: Phase = "pick";

  private listIdx = 0;
  private listScroll = 0;
  /** View state only: never serialized into the workflow document.  List
   *  remains the default; graph mode reuses listIdx and the inspector. */
  private graphMode = false;
  private rows: Row[] = [];
  private rowsDirty = true;
  private focusRow: string | null = null; // row id, null = list pane
  private pickIdx = 0; // pick / new-template phase selection

  /** In-surface dialog stack (menu / prompt / confirm) — the
   *  confirm/picker state machine (workflow-editor-dialogs.ts). The
   *  accessors below keep the historical menu/prompt/confirm
   *  properties on the component. */
  private readonly dialogs: DialogStack;
  get menu(): MenuState | null {
    return this.dialogs.menu;
  }
  set menu(v: MenuState | null) {
    this.dialogs.menu = v;
  }
  get prompt(): PromptState | null {
    return this.dialogs.prompt;
  }
  set prompt(v: PromptState | null) {
    this.dialogs.prompt = v;
  }
  get confirm(): ConfirmState | null {
    return this.dialogs.confirm;
  }
  set confirm(v: ConfirmState | null) {
    this.dialogs.confirm = v;
  }
  /** Open-field lifecycle (Architecture-M2): the Editor/Input
   *  component, the submit guard, the live-edit sync and the commit
   *  semantics live in the field session (workflow-editor-field.ts).
   *  The accessors below keep the historical field/submitGuard
   *  properties on the component. */
  private readonly session: FieldSession;
  get field(): FieldComp | null {
    return this.session.field;
  }
  get submitGuard(): Row | null {
    return this.session.submitGuard;
  }
  /** new-name phase input (the name prompt, distinct from edit-mode
   *  prompts which live in `prompt`). */
  private promptComp: Input | null = null;
  /** pick-phase list cache (recomputed on construction / toPick), keyed
   *  on the project trust state — the only input that changes which
   *  entries are visible. Avoids a listWorkflows disk read per
   *  keystroke and per render. */
  private pickCache: { trusted: boolean; items: PickItem[] } | null = null;
  /** Trust pass cached with a 2 s TTL (same bound as the /workflow-edit
   *  completion memo in index.ts): the settings/trust.json stores are
   *  read at most once per 2 s, not per render frame. The editor is a
   *  full-screen surface so /trust cannot race it from THIS session; a
   *  cross-session trust change becomes visible within the TTL. */
  private trustedPass: { at: number; value: boolean } | null = null;
  private static readonly TRUST_TTL_MS = 2000;
  /** unsaved-check memo, keyed on the doc object reference (docs are only
   *  ever replaced, never mutated in place). */
  private unsavedMemo: { ref: WorkflowDoc | null; json: string } | null = null;
  /** listEntries memo, keyed on (doc ref, name, scope, fresh) — the only
   *  inputs that change the list. Docs are replaced, never mutated in
   *  place, so a stale key means a rebuild; no other invalidation is
   *  needed (avoids re-sanitizing every node/edge id per render frame). */
  private listMemo: {
    doc: WorkflowDoc;
    name: string;
    scope: WorkflowScope;
    fresh: boolean;
    entries: ListEntry[];
  } | null = null;

  private statusText = "";
  private statusLevel: StatusLevel = "info";
  private validation: { ok: boolean; errors: string[] } = {
    ok: true,
    errors: [],
  };

  private closing = false;
  /** Pending debounced revalidation timer (liveEdit); null when none. */
  private revalidateTimer: ReturnType<typeof setTimeout> | null = null;

  private readonly pi: ExtensionAPI;
  private readonly ctx: ExtensionCommandContext;
  private readonly tui: TUI;
  private readonly p: Palette;
  private readonly doneFn: (result?: unknown) => void;
  private fresh = false;
  /** The live-doc seam the row factories run against (rows read the
   *  CURRENT doc at call time and replace it — never a snapshot). */
  private readonly rowAccess: RowDocAccess = {
    doc: () => this.doc,
    setDoc: (d) => {
      this.doc = d;
      this.touched = true;
    },
    applyModel: (fn) => this.applyModel(fn),
  };

  constructor(env: WorkflowEditorEnv) {
    this.pi = env.pi;
    this.ctx = env.ctx;
    this.tui = env.tui;
    this.p = paletteOf(env.theme);
    this.dialogs = new DialogStack(
      this.p,
      () => Math.max(1, this.height - 8),
      () => this.requestRender(),
    );
    this.session = new FieldSession(
      {
        focusRow: () => this.focusRow,
        rowById: (id) => this.rowById(id),
        commitHistory: () => this.commitHistory(),
        revalidate: () => this.revalidate(),
        revalidateDebounced: () => this.revalidateDebounced(),
        requestRender: () => this.requestRender(),
        status: (m, l) => this.status(m, l),
        setRowsDirty: (d) => {
          this.rowsDirty = d;
        },
        rekeyNodeSelection: (nodeId) => {
          // A node rename re-keyed the list — re-point the selection
          // onto the renamed entry (no-op when it is gone).
          const e2 = this.listEntries().findIndex(
            (e) => e.kind === "node" && e.id === nodeId,
          );
          if (e2 >= 0) this.listIdx = e2;
        },
      },
      env.tui,
      this.p,
    );
    this.doneFn = env.done;
    this.runKey = workflowRunKey(env.ctx);

    const cwd = this.cwd();
    this.maxFanOut = resolveWorkflowSettings(cwd).maxFanOut;
    this.agents = this.loadAgents();

    if (env.phase === "edit" && env.name && env.doc) {
      this.phase = "edit";
      this.name = env.name;
      this.scope = env.scope ?? "project";
      this.doc = cloneDoc(env.doc);
      this.fresh = env.fresh === true;
      this.savedJson = JSON.stringify(this.doc);
      this.touched = false;
      this.openedBindings = {
        command: this.doc.command,
        tool: this.doc.tool,
        toolDescription: this.doc.toolDescription,
      };
      this.history.reset(this.doc);
      this.revalidate();
    } else {
      this.phase = "pick";
      this.name = "";
      this.scope = "project";
      this.doc = {};
      this.fresh = false;
      this.pickItems(); // warm the pick list cache (trust-keyed)
    }
  }

  // -- environment ----------------------------------------------------------

  private cwd(): string {
    return this.ctx.cwd ?? process.cwd();
  }

  /** Project-trust decision (see trustedPass — the 2 s TTL bounds how
   *  stale it can get). */
  private isTrusted(): boolean {
    const t = this.trustedPass;
    if (t && Date.now() - t.at < WorkflowEditorComponent.TRUST_TTL_MS)
      return t.value;
    const value = projectWorkflowsTrusted(this.cwd());
    this.trustedPass = { at: Date.now(), value };
    return value;
  }

  /** The subagent catalog, redacted for untrusted projects — the same
   *  pipeline the web editor uses (webui workflow.agents op). */
  private loadAgents(): AgentConfig[] {
    try {
      const catalog = discoverAgentCatalog(this.cwd());
      const dir = projectAgentsDirFor(catalog);
      if (!dir) return catalog;
      const trusted = areProjectAgentsTrusted(readSettings(), dir);
      return redactProjectAgents(catalog, trusted);
    } catch {
      return [];
    }
  }

  private requestRender(): void {
    try {
      this.tui.requestRender();
    } catch {
      /* headless fakes may not implement it */
    }
  }

  // -- doc helpers ----------------------------------------------------------

  private get unsaved(): boolean {
    if (this.fresh) return true;
    if (!this.touched) return false;
    return this.docJson(this.doc) !== this.savedJson;
  }

  /** JSON of `d`, memoized on the doc's object reference (docs are only
   *  ever replaced, never mutated in place). */
  private docJson(d: WorkflowDoc): string {
    if (this.unsavedMemo && this.unsavedMemo.ref === d) {
      return this.unsavedMemo.json;
    }
    const json = JSON.stringify(d);
    this.unsavedMemo = { ref: d, json };
    return json;
  }

  private revalidate(): void {
    this.flushRevalidate();
  }

  /** Synchronous revalidation; cancels any pending debounced one first so
   *  a commit/blur/structural action never leaves a stale validation behind
   *  (the flush paths all route through here). */
  private flushRevalidate(): void {
    if (this.revalidateTimer !== null) {
      clearTimeout(this.revalidateTimer);
      this.revalidateTimer = null;
    }
    this.validation = validateDoc(this.doc, this.maxFanOut);
  }

  /** Debounced revalidation for per-keystroke live edits: reschedules on
   *  each call and recomputes ~150ms after the LAST keystroke, then
   *  re-renders so the validation line catches up. Pure local compute (no
   *  I/O), so a late fire after close is harmless (and close/dispose
   *  clear the timer anyway). */
  private revalidateDebounced(): void {
    if (this.revalidateTimer !== null) {
      clearTimeout(this.revalidateTimer);
    }
    this.revalidateTimer = setTimeout(() => {
      this.revalidateTimer = null;
      if (this.closing) return;
      this.validation = validateDoc(this.doc, this.maxFanOut);
      this.requestRender();
    }, REVALIDATE_DEBOUNCE_MS);
  }

  /** History commit point (web "change event"): snapshot when the doc
   *  actually changed since the last commit. */
  private commitHistory(): boolean {
    return this.history.commit(this.doc);
  }

  private activeRunId(): string | null {
    try {
      // runKey is fixed at construction (session headers don't change
      // mid-session), so the in-flight guard is one registry read —
      // never a getHeader() per render.
      return getActiveRun(this.runKey)?.runId ?? null;
    } catch {
      return null;
    }
  }

  private applyModel(
    fn: (d: WorkflowDoc) => {
      doc: WorkflowDoc;
      changed: boolean;
      error?: string;
    },
  ): { ok: boolean; error?: string } {
    const r = fn(this.doc);
    if (r.error) return { ok: false, error: r.error };
    this.doc = r.doc;
    if (r.changed) this.touched = true;
    this.rowsDirty = true;
    this.revalidate();
    this.requestRender();
    return { ok: true };
  }

  // -- list + inspector model ----------------------------------------------

  private listEntries(): ListEntry[] {
    const m = this.listMemo;
    if (
      m &&
      m.doc === this.doc &&
      m.name === this.name &&
      m.scope === this.scope &&
      m.fresh === this.fresh
    ) {
      return m.entries;
    }
    const out: ListEntry[] = [
      {
        kind: "workflow",
        text: `${sanitizeRender(this.name)}  [${this.scope}]${this.fresh ? "  (unsaved)" : ""}`,
      },
    ];
    const nodes = this.doc.nodes ?? {};
    for (const id of Object.keys(nodes)) {
      const def = nodes[id];
      // ids/types are def-derived (untrusted) — sanitize for display;
      // the raw `id` field below stays exact for model operations.
      out.push({
        kind: "node",
        id,
        text: `${sanitizeRender(id)}  [${sanitizeRender(String(def?.type ?? "?"))}]`,
      });
    }
    const edges = this.doc.edges ?? [];
    edges.forEach((e, i) => {
      const label =
        e && typeof e.label === "string" && e.label
          ? `  (${sanitizeRender(e.label)})`
          : "";
      const kind = e?.kind === "map" ? "  [map]" : "";
      out.push({
        kind: "edge",
        idx: i,
        text: `${sanitizeRender(String(e?.from ?? "?"))} → ${sanitizeRender(String(e?.to ?? "?"))}${label}${kind}`,
      });
    });
    this.listMemo = {
      doc: this.doc,
      name: this.name,
      scope: this.scope,
      fresh: this.fresh,
      entries: out,
    };
    return out;
  }

  private refreshRows(): void {
    this.clampListSelection();
    if (!this.rowsDirty) return;
    this.rows = buildEditorRows({
      phase: this.phase,
      listIdx: this.listIdx,
      agents: this.agents,
      maxFanOut: this.maxFanOut,
      entries: () => this.listEntries(),
      access: this.rowAccess,
    });
    this.rowsDirty = false;
    if (this.focusRow && !this.rows.some((r) => r.id === this.focusRow)) {
      this.session.dropField();
      this.focusRow = null;
    }
  }

  private rowById(id: string): Row | undefined {
    this.refreshRows();
    return this.rows.find((r) => r.id === id);
  }

  /** Keep arrow/action selection valid after undo/redo or a structural
   *  deletion.  The workflow entry always makes this non-empty. */
  private clampListSelection(): void {
    const n = this.listEntries().length;
    if (n === 0) {
      this.listIdx = 0;
      return;
    }
    this.listIdx = Math.max(0, Math.min(this.listIdx, n - 1));
  }

  // -- focus management ------------------------------------------------------

  private focusTargets(): string[] {
    // "list" + focusable row ids, in render order (tab cycle order).
    this.refreshRows();
    return ["list", ...this.rows.filter((r) => r.focusable).map((r) => r.id)];
  }

  private setFocus(target: string): void {
    if (target === this.focusRow) {
      this.requestRender();
      return;
    }
    this.blurField();
    this.focusRow = target === "list" ? null : target;
    if (this.focusRow) {
      const row = this.rowById(this.focusRow);
      if (row) this.session.openField(row);
    }
    this.requestRender();
  }

  private cycleFocus(dir: 1 | -1): void {
    const targets = this.focusTargets();
    if (targets.length === 0) return;
    const cur = this.focusRow ?? "list";
    const i = Math.max(0, targets.indexOf(cur));
    const next = targets[(i + dir + targets.length) % targets.length];
    this.setFocus(next);
  }

  /** Unfocus the current field without committing (the caller already
   *  applied or rejected the edit). */
  private closeField(): void {
    this.session.closeField();
    this.focusRow = null;
  }

  /** Focus is leaving the current field: the session commits the open
   *  field's edit (single-line apply, or the multi-line history commit
   *  — the doc is already live-synced) and closes it. See
   *  workflow-editor-field.ts. */
  private blurField(): void {
    this.session.blurField();
    this.focusRow = null;
  }

  /** Picker row activated (Enter on a focused picker): choose from a
   *  SelectList menu; "(none)" maps to the empty value. */
  private openPicker(row: Row): void {
    const opts = row.options?.() ?? [];
    if (opts.length === 0) {
      this.status("no options for this picker", "warning");
      return;
    }
    this.dialogs.openMenu(
      `select ${row.label}`,
      opts,
      row.id,
      (value) => {
        const rr = this.rowById(row.id);
        if (!rr?.applyText) return;
        const r = rr.applyText(value === "(none)" ? "" : value);
        if (r.error) {
          this.status(`reverted: ${r.error}`, "warning");
        } else {
          this.commitHistory();
          this.revalidate();
        }
        // Op changes are structural (the value row appears/disappears).
        this.rowsDirty = true;
        this.requestRender();
      },
      () => this.setFocus(row.id),
    );
  }

  // In-surface menus / prompts / confirms live in the dialog stack
  // (workflow-editor-dialogs.ts); the accessors at the top of this class
  // expose its menu/prompt/confirm state.

  // -- actions (edit mode) ---------------------------------------------------

  private status(msg: string, level: StatusLevel = "info"): void {
    this.statusText = msg;
    this.statusLevel = level;
    this.requestRender();
  }

  private actAddNode(): void {
    const types = [...NODE_TYPES];
    if (types.length === 0) return;
    this.dialogs.openMenu(
      "add node type",
      types,
      null,
      (type) => {
        const newId = uniqueNodeId(this.doc, type);
        const r = addNode(this.doc, type);
        if (r.error) {
          this.status(`add node: ${r.error}`, "error");
          return;
        }
        this.doc = r.doc;
        this.touched = true;
        this.commitHistory();
        this.revalidate();
        // Select the new node in the list (id was computed before the add).
        const entries = this.listEntries();
        const i = entries.findIndex((e) => e.kind === "node" && e.id === newId);
        if (i >= 0) this.listIdx = i;
        this.rowsDirty = true;
        this.requestRender();
      },
      () => this.setFocus("list"),
    );
  }

  private actWire(): void {
    const entries = this.listEntries();
    const sel = entries[this.listIdx];
    if (!sel || sel.kind !== "node") {
      this.status("select a node first, then wire (w) from it", "warning");
      return;
    }
    const from = sel.id as string;
    const targets = entries
      .filter((e) => e.kind === "node" && e.id !== from)
      .map((e) => e.id as string);
    if (targets.length === 0) {
      this.status("no other node to wire to (add one with n)", "warning");
      return;
    }
    this.dialogs.openMenu(
      `wire ${from} →`,
      targets,
      null,
      (to) => {
        const r = addEdge(this.doc, from, to);
        if (r.error) {
          this.status(`wire: ${r.error}`, "warning");
          return;
        }
        this.doc = r.doc;
        this.touched = true;
        this.rowsDirty = true; // the `refs:` hint lines change after wiring
        this.commitHistory();
        this.revalidate();
        const lastEdge = r.doc.edges?.[r.doc.edges.length - 1];
        this.status(
          `wired ${from} → ${to}${lastEdge?.label ? ` [${lastEdge.label}]` : ""}`,
          "success",
        );
      },
      () => this.setFocus("list"),
    );
  }

  private actDelete(): void {
    const entries = this.listEntries();
    const sel = entries[this.listIdx];
    if (!sel) return;
    if (sel.kind === "workflow") {
      this.dialogs.openConfirm(
        `Delete workflow "${this.name}"? This removes the saved def (irreversible).`,
        () => {
          const cwd = this.cwd();
          // Act-time re-check (mirrors actSave/actRun): trust state may
          // have changed since the surface opened — the policy layer
          // decides (a project-scope workflow is only deletable in a
          // trusted project; a user-global one is not gated by project
          // trust — see docs Security model).
          const refusal = workflowGateRefusal(
            cwd,
            this.name,
            this.scope,
            "delete",
          );
          if (refusal) {
            this.status(refusal, "error");
            return;
          }
          // The displayed scope IS the governing file (workflowScope at
          // open) — delete exactly that file. Pass it unconditionally:
          // with scope undefined the first disk hit wins, so a
          // malformed same-named project file must not shadow the
          // governing global file (and vice versa). Explicit bundled scope
          // is a storage no-op/not-found, so package data is never removed.
          const r = deleteWorkflow(cwd, this.name, this.scope);
          if (!r.ok) {
            this.status(`delete: ${r.error}`, "error");
            return;
          }
          this.ctx.ui?.notify?.(`Workflow "${this.name}" deleted`, "info");
          this.close();
        },
      );
      return;
    }
    if (sel.kind === "node") {
      const id = sel.id as string;
      const r = deleteNode(this.doc, id);
      if (r.error) {
        this.status(r.error, "error");
        return;
      }
      this.doc = r.doc;
      this.touched = true;
      this.listIdx = Math.max(0, this.listIdx - 1);
      this.commitHistory();
      this.revalidate();
      this.status(`deleted node ${id} (+ its edges)`, "success");
      return;
    }
    // edge
    const idx = sel.idx as number;
    const r = deleteEdge(this.doc, idx);
    if (r.error) {
      this.status(r.error, "error");
      return;
    }
    this.doc = r.doc;
    this.touched = true;
    this.listIdx = Math.max(0, this.listIdx - 1);
    this.commitHistory();
    this.revalidate();
    this.status(`deleted edge ${idx + 1}`, "success");
  }

  private actDuplicate(): void {
    if (this.unsaved) {
      this.status(
        "save (s) first, then duplicate — the saved def is duplicated",
        "warning",
      );
      return;
    }
    this.dialogs.openPrompt("Duplicate as (name):", "new-name", (raw) => {
      if (raw === null) {
        this.status("duplicate cancelled", "info");
        return;
      }
      const name = sanitizeWorkflowName(raw);
      if (!name) {
        this.status(
          "invalid name — use [a-z0-9_-], start with [a-z0-9], max 64",
          "error",
        );
        return;
      }
      if (name === this.name) {
        this.status("pick a NEW name for the duplicate", "warning");
        return;
      }
      if (workflowScope(this.cwd(), name) !== null) {
        this.status(
          `workflow "${name}" already exists — pick another name`,
          "error",
        );
        return;
      }
      const refusal = workflowGateRefusal(
        this.cwd(),
        this.name,
        this.scope,
        "duplicate",
      );
      if (refusal) {
        this.status(refusal, "error");
        return;
      }
      const doc = cloneDoc(this.doc);
      doc.name = name;
      const v = validateDoc(doc, this.maxFanOut);
      if (!v.ok) {
        this.status(`cannot duplicate — ${v.errors[0]}`, "error");
        return;
      }
      try {
        const r = saveWorkflow(this.cwd(), doc);
        if (!r.ok) {
          this.status(
            `duplicate failed: ${r.error ?? "unknown error"}`,
            "error",
          );
          return;
        }
        this.ctx.ui?.notify?.(
          `Duplicated "${this.name}" → "${name}" (saved to ${r.path})`,
          "info",
        );
        this.status(`duplicated → ${r.path}`, "success");
      } catch (e) {
        this.status(`duplicate failed: ${errMsg(e)}`, "error");
      }
    });
  }

  private actSave(): void {
    this.blurField();
    if (!this.validation.ok) {
      this.status(
        `cannot save — invalid: ${this.validation.errors[0]}`,
        "error",
      );
      return;
    }
    const refusal = workflowGateRefusal(
      this.cwd(),
      this.name,
      this.scope,
      "save",
    );
    if (refusal) {
      this.status(refusal, "error");
      return;
    }
    const before = {
      command: this.doc.command,
      tool: this.doc.tool,
      toolDescription: this.doc.toolDescription,
    };
    const doc = { ...this.doc, name: this.name };
    try {
      const r = saveWorkflow(this.cwd(), doc);
      if (!r.ok) {
        this.status(`save failed: ${r.error ?? "unknown error"}`, "error");
        return;
      }
      this.doc = doc;
      this.savedJson = JSON.stringify(this.doc);
      this.touched = false;
      // A saved workflow is no longer "new" — the unsaved getter's
      // fresh fast-path (fresh ⇒ never saved ⇒ unsaved) must track that,
      // or run/duplicate/quit would stay blocked on a saved new doc.
      this.fresh = false;
      // The save (re)created the project file — re-resolve so the
      // header's scope label tracks the file that actually governs
      // now (an opened global workflow resolves to its new project
      // override).
      this.scope = workflowScope(this.cwd(), this.name) ?? "project";
      if (
        before.command !== this.openedBindings.command ||
        before.tool !== this.openedBindings.tool ||
        before.toolDescription !== this.openedBindings.toolDescription
      ) {
        this.ctx.ui?.notify?.(
          "Workflow bindings changed — they take effect on the next session load (use /register-workflow-command / /register-workflow-tool to apply now).",
          "info",
        );
        this.status(
          `saved → ${r.path}  (bindings apply on next load)`,
          "success",
        );
      } else {
        this.status(`saved → ${r.path}`, "success");
      }
      this.openedBindings = before;
      this.requestRender();
    } catch (e) {
      this.status(`save failed: ${errMsg(e)}`, "error");
    }
  }

  /** Run pre-flight (F3): the doc's project-sourced subagent agents,
   *  checked against the catalog + the saved trust choice. [] = nothing
   *  to check or all trusted; the names = untrusted project agents;
   *  null = the catalog/trust check could not be verified (fail-closed).
   *  Refusing here keeps the host's trust confirm from swapping the
   *  editor container and destroying this surface. */
  private untrustedProjectAgents(): string[] | null {
    try {
      const names = new Set<string>();
      for (const def of Object.values(this.doc.nodes ?? {})) {
        if (
          def.type === "subagent" &&
          typeof def.agent === "string" &&
          def.agent
        ) {
          names.add(def.agent);
        }
      }
      if (names.size === 0) return [];
      const catalog = discoverAgentCatalog(this.cwd());
      const byName = new Map(
        catalog.map((a): [string, AgentConfig] => [a.name, a]),
      );
      const project = [...names].filter(
        (n) => byName.get(n)?.source === "project",
      );
      if (project.length === 0) return [];
      const dir = projectAgentsDirFor(catalog);
      if (dir === null || !areProjectAgentsTrusted(readSettings(), dir)) {
        return project;
      }
      return [];
    } catch {
      return null;
    }
  }

  private actRun(): void {
    if (this.running) {
      this.status("a run is already in flight for this session", "warning");
      return;
    }
    this.blurField();
    if (!this.validation.ok) {
      this.status(
        `cannot run — invalid: ${this.validation.errors[0]} (fix or undo first)`,
        "error",
      );
      return;
    }
    if (this.unsaved) {
      this.status(
        "save first (s) — the runner executes the SAVED def",
        "warning",
      );
      return;
    }
    // A gate node's approve/reject goes through the host's
    // showExtensionSelector, which swaps editorContainer and destroys this
    // surface mid-run (the same hazard the agent-trust pre-flight below
    // pre-empts). Runs belong in the session (docs/workflows.md).
    const hasGate = Object.values(this.doc.nodes ?? {}).some(
      (n) => n?.type === "gate",
    );
    if (hasGate) {
      this.status(
        `cannot run from the editor — "${this.name}" has a gate node (its approve/reject prompt needs the main session); quit (q) and run it with /workflow ${this.name}`,
        "error",
      );
      return;
    }
    // An `action` node has the same problem in a different guise: its effect
    // (a notify the user should actually see, a plan-phase handoff that swaps
    // the surface) belongs to the SESSION, and `plan_phase` entering the
    // planning phase from a surface about to be swapped out is exactly the
    // stranded-state hazard. Runs belong in the session (docs/workflows.md).
    const hasAction = Object.values(this.doc.nodes ?? {}).some(
      (n) => n?.type === "action",
    );
    if (hasAction) {
      this.status(
        `cannot run from the editor — "${this.name}" has an action node (its side effect needs the main session); quit (q) and run it with /workflow ${this.name}`,
        "error",
      );
      return;
    }
    const untrusted = this.untrustedProjectAgents();
    if (untrusted === null) {
      this.status(
        "cannot run — project-agent trust could not be verified (fail-closed)",
        "error",
      );
      return;
    }
    if (untrusted.length > 0) {
      this.status(
        `cannot run — project agent(s) ${untrusted.join(", ")} not trusted; ` +
          `trust them via the subagent prompt flow (choice is saved), then re-run`,
        "error",
      );
      return;
    }
    this.running = true;
    this.status(
      `running "${this.name}"… (run output appears in the session)`,
      "info",
    );
    this.requestRender();
    // The editor surface must not be destroyed mid-run: a mid-run trust
    // confirm (ui.confirm) would swap the host's editor container out
    // from under this surface. Pre-flight above already refuses KNOWN-
    // untrusted agents; a DRIFT between pre-flight and the runner's
    // re-check now fails closed in the runner's preflight (no confirm =
    // headless), and the runner's refusal routes through ui.notify —
    // which appends a chat line without touching the editor container
    // (verified in pi-coding-agent interactive-mode.js) — so the surface
    // survives the refusal.
    const { confirm: _droppedConfirm, ...restUi } = this.ctx.ui ?? {};
    const runCtx = { ...this.ctx, ui: restUi } as ExtensionCommandContext;
    void runWorkflowByName(this.pi, this.name, "", runCtx)
      .catch((e) => this.status(`run failed: ${errMsg(e)}`, "error"))
      .finally(() => {
        this.running = false;
        this.requestRender();
      });
  }

  private actUndo(): void {
    const prev = this.history.undo();
    if (!prev) {
      this.status("nothing to undo", "info");
      return;
    }
    this.doc = prev;
    this.touched = true;
    this.rowsDirty = true;
    this.session.dropField();
    this.focusRow = null;
    this.revalidate();
    this.requestRender();
  }

  private actRedo(): void {
    const next = this.history.redo();
    if (!next) {
      this.status("nothing to redo", "info");
      return;
    }
    this.doc = next;
    this.touched = true;
    this.rowsDirty = true;
    this.session.dropField();
    this.focusRow = null;
    this.revalidate();
    this.requestRender();
  }

  private actAddArg(): void {
    const r = addArg(this.doc);
    if (r.error) {
      this.status(`add arg: ${r.error}`, "error");
      return;
    }
    this.doc = r.doc;
    this.touched = true;
    this.commitHistory();
    this.revalidate();
    this.rowsDirty = true; // the new arg row must appear
    this.requestRender();
    this.status(
      `added arg "${Object.keys(r.doc.args ?? {}).pop()}"`,
      "success",
    );
  }

  /** Remove workflow arg `key` (model rejects out-of-range).
   *  Returns whether the removal landed. */
  private actRemoveArg(key: string): boolean {
    const r = removeArg(this.doc, key);
    if (r.error) {
      this.status(r.error, "error");
      return false;
    }
    this.doc = r.doc;
    this.touched = true;
    this.rowsDirty = true; // the arg rows go away (stale field closes)
    this.commitHistory();
    this.revalidate();
    this.status(`removed arg "${key}"`, "success");
    return true;
  }

  private actAddCase(nodeId: string): void {
    const r = addSwitchCase(this.doc, nodeId);
    if (r.error) {
      this.status(r.error, "error");
      return;
    }
    this.doc = r.doc;
    this.touched = true;
    this.commitHistory();
    this.revalidate();
    this.rowsDirty = true;
    this.requestRender();
  }

  /** Remove switch case `i` of `nodeId` (model rejects out-of-range).
   *  Returns whether the removal landed. */
  private actRemoveCase(nodeId: string, i: number): boolean {
    const r = removeSwitchCase(this.doc, nodeId, i);
    if (r.error) {
      this.status(r.error, "error");
      return false;
    }
    this.doc = r.doc;
    this.touched = true;
    this.commitHistory();
    this.revalidate();
    this.rowsDirty = true;
    this.requestRender();
    return true;
  }

  private actMoveCase(nodeId: string, i: number, dir: -1 | 1): void {
    const r = moveSwitchCase(this.doc, nodeId, i, dir);
    if (r.error) {
      this.status(r.error, "warning");
      return;
    }
    this.doc = r.doc;
    this.touched = true;
    this.commitHistory();
    this.revalidate();
    this.rowsDirty = true;
    this.requestRender();
  }

  private actSetCaseOp(nodeId: string, i: number): void {
    this.dialogs.openMenu(
      `case ${i + 1} operator`,
      [...SWITCH_OPS, "default"],
      null,
      (op) => {
        const r = setSwitchCaseOp(this.doc, nodeId, i, op as SwitchOp);
        if (r.error) {
          this.status(r.error, "error");
          return;
        }
        this.doc = r.doc;
        this.touched = true;
        this.commitHistory();
        this.revalidate();
        this.rowsDirty = true;
        this.requestRender();
      },
      () => this.setFocus("list"),
    );
  }

  /** Enter on a focused picker row. */
  private actPickerActivate(): void {
    if (!this.focusRow) return;
    const row = this.rowById(this.focusRow);
    if (row?.kind === "picker") this.openPicker(row);
    else if (row?.kind === "toggle" && row.toggle) {
      row.toggle();
      this.commitHistory();
      this.revalidate();
      this.requestRender();
    }
  }

  // -- quit ------------------------------------------------------------------

  private requestQuit(): void {
    if (this.unsaved) {
      this.dialogs.openConfirm("Unsaved changes — quit anyway?", () =>
        this.close(),
      );
      return;
    }
    this.close();
  }

  private close(): void {
    if (this.closing) return;
    this.closing = true;
    this.session.dropField();
    if (this.revalidateTimer !== null) {
      clearTimeout(this.revalidateTimer);
      this.revalidateTimer = null;
    }
    this.dialogs.clear();
    try {
      this.doneFn();
    } catch {
      /* host already restoring */
    }
  }

  dispose(): void {
    this.closing = true;
    if (this.revalidateTimer !== null) {
      clearTimeout(this.revalidateTimer);
      this.revalidateTimer = null;
    }
  }

  // -- input -----------------------------------------------------------------

  handleInput(data: string): void {
    if (data.length === 0) return;
    // In-surface dialogs have absolute priority.
    if (this.dialogs.consumeInput(data)) return;
    if (this.phase !== "edit") {
      this.handlePhaseInput(data);
      return;
    }
    // Focused text field: everything is native editing (tab intercepted
    // for focus cycling, escape for back-to-list).
    if (this.field) {
      if (isTab(data) || isShiftTab(data)) {
        this.cycleFocus(isShiftTab(data) ? -1 : 1);
        return;
      }
      if (isEscape(data)) {
        this.blurField();
        this.requestRender();
        return;
      }
      // x on an UNEDITED focused xDeletable field (an arg key row, or a
      // case label/value row) deletes that row's target (the field would
      // otherwise swallow the key); an "x" typed into an edited value
      // still inserts normally.
      if (
        keyChar(data) === "x" &&
        this.field.row.xDeletable === true &&
        this.field.comp instanceof Input &&
        this.field.comp.getValue() === rowText(this.field.row)
      ) {
        this.deleteFocusedOrSelection();
        return;
      }
      this.field.comp.handleInput(data);
      return;
    }
    // List pane focused: navigation + action keys.
    this.handleListInput(data);
  }

  private handlePhaseInput(data: string): void {
    if (this.phase === "pick") {
      const items = this.pickItems();
      if (isUp(data))
        this.pickIdx =
          (this.pickIdx - 1 + items.length) % Math.max(1, items.length);
      else if (isDown(data))
        this.pickIdx = (this.pickIdx + 1) % Math.max(1, items.length);
      else if (isEnter(data)) this.pickEnter(items[this.pickIdx]);
      else if (isEscape(data) || keyChar(data) === "q") this.close();
      this.requestRender();
      return;
    }
    if (this.phase === "new-name" || this.phase === "new-template") {
      // These phases use the same prompt / menu widgets as edit mode.
      if (this.phase === "new-name" && this.promptComp) {
        this.promptComp.handleInput(data);
        return;
      }
      if (this.phase === "new-template" && this.menu) {
        this.menu.list.handleInput(data);
        return;
      }
      if (isEscape(data) || keyChar(data) === "q") {
        if (this.phase === "new-name") this.toPick();
        else this.close();
      }
      this.requestRender();
    }
  }

  private pickItems(): PickItem[] {
    // The visible list depends on the project trust state — re-key the
    // cache on it so a trust change (e.g. /trust from another surface)
    // is picked up on the next render without re-listing the disk.
    const trusted = this.isTrusted();
    if (this.pickCache && this.pickCache.trusted === trusted) {
      return this.pickCache.items;
    }
    const out: PickItem[] = [];
    try {
      const all = listWorkflows(this.cwd());
      for (const w of all) {
        if (!isWorkflowVisible(trusted, w.scope)) continue; // hidden, like /workflows
        out.push({
          value: w.name,
          // Render-side sanitization (Security-M1): the name is a file
          // name on disk — untrusted input to the TUI. The VALUE stays
          // raw for the openNamed lookup.
          label: `${sanitizeRender(w.name)}  [${w.scope}]`,
        });
      }
    } catch {
      /* listing is best-effort */
    }
    out.push({ value: "__new__", label: "＋ New workflow…", isNew: true });
    this.pickCache = { trusted, items: out };
    return out;
  }

  private pickEnter(item: PickItem | undefined): void {
    if (!item) return;
    if (item.isNew) {
      this.toNewName();
      return;
    }
    this.openNamed(item.value);
  }

  private toPick(): void {
    this.promptComp = null;
    this.prompt = null;
    this.menu = null;
    this.pickIdx = 0;
    this.phase = "pick";
    this.pickCache = null; // the pick list may have changed since
    this.requestRender();
  }

  private toNewName(): void {
    this.phase = "new-name";
    const comp = new Input({ prompt: "new workflow name: " });
    comp.onSubmit = (v: string) => {
      this.promptComp = null;
      this.finishNewName(v);
    };
    comp.onEscape = () => {
      this.promptComp = null;
      this.toPick();
    };
    comp.focused = true;
    this.promptComp = comp;
    this.requestRender();
  }

  private finishNewName(raw: string): void {
    const name = sanitizeWorkflowName(raw);
    if (!name) {
      this.status(
        "invalid name — use [a-z0-9_-], start with [a-z0-9], max 64",
        "error",
      );
      this.requestRender();
      return;
    }
    const existing = loadWorkflowWithScope(this.cwd(), name);
    if (existing) {
      this.status(
        existing.scope === "global"
          ? `a global workflow "${name}" already exists — pick a different name (or open the global by name)`
          : existing.scope === "bundled"
            ? `a bundled workflow "${name}" already exists — pick a different name (bundled files are read-only)`
            : `workflow "${name}" already exists — pick a different name, or trust the project (/trust) to open the existing one`,
        "error",
      );
      this.requestRender();
      return;
    }
    const tpls = starterTemplates();
    const ids = Object.keys(tpls);
    this.phase = "new-template";
    const items: SelectItem[] = [
      { value: "empty", label: "empty workflow" },
      ...ids.map((id) => ({ value: id, label: `starter: ${id}` })),
    ];
    this.dialogs.openSelectList(
      "start from:",
      items,
      null,
      (value) => this.enterEditNew(name, value),
      () => this.toPick(),
    );
  }

  private enterEditNew(name: string, templateId: string): void {
    let doc: WorkflowDoc;
    if (templateId === "empty") {
      doc = {
        name,
        version: WORKFLOW_VERSION,
        description: "",
        args: {},
        nodes: {},
        edges: [],
      };
    } else {
      const tpls = starterTemplates();
      doc = cloneDoc(tpls[templateId] as WorkflowDoc);
      doc.name = name;
    }
    this.name = name;
    this.scope = "project";
    this.doc = doc;
    this.fresh = true;
    this.savedJson = "";
    this.phase = "edit";
    this.listIdx = 0;
    this.rowsDirty = true;
    this.history.reset(doc);
    this.revalidate();
    this.status(`new workflow "${name}" — unsaved; s to save`, "info");
    this.requestRender();
  }

  /** Named-open (a pre-gated name from the command handler). */
  private openNamed(name: string): void {
    const r = loadWorkflowWithScope(this.cwd(), name);
    if (!r) {
      this.status(`Workflow "${name}" not found. See /workflows.`, "error");
      return;
    }
    const scope = r.scope;
    const refusal = workflowGateRefusal(this.cwd(), name, scope, "open");
    if (refusal) {
      this.status(refusal, "warning");
      return;
    }
    this.name = name;
    this.scope = scope;
    this.doc = cloneDoc(r.doc);
    this.fresh = false;
    this.savedJson = JSON.stringify(this.doc);
    this.touched = false;
    this.openedBindings = {
      command: this.doc.command,
      tool: this.doc.tool,
      toolDescription: this.doc.toolDescription,
    };
    this.phase = "edit";
    this.listIdx = 0;
    this.rowsDirty = true;
    this.history.reset(this.doc);
    this.revalidate();
    this.status(
      scope === "global"
        ? `opened global workflow "${name}"`
        : scope === "bundled"
          ? `opened bundled workflow "${name}" (read-only; saving creates a project override)`
          : `opened "${name}"`,
      "info",
    );
    this.requestRender();
  }

  private handleListInput(data: string): void {
    this.clampListSelection();
    const entries = this.listEntries();
    const n = entries.length;
    if (isUp(data) || (this.graphMode && isLeft(data))) {
      this.listIdx = (this.listIdx - 1 + n) % n;
      this.rowsDirty = true;
      this.requestRender();
      return;
    }
    if (isDown(data) || (this.graphMode && isRight(data))) {
      this.listIdx = (this.listIdx + 1) % n;
      this.rowsDirty = true;
      this.requestRender();
      return;
    }
    if (isTab(data) || isShiftTab(data)) {
      this.cycleFocus(isShiftTab(data) ? -1 : 1);
      return;
    }
    // Enter on a focused picker/toggle row activates it (no field is
    // open for those rows — the list pane is the focus owner).
    if (isEnter(data)) {
      this.actPickerActivate();
      return;
    }
    if (matchesKey(data, "ctrl+z")) {
      this.actUndo();
      return;
    }
    if (matchesKey(data, "ctrl+shift+z")) {
      this.actRedo();
      return;
    }
    if (matchesKey(data, "ctrl+y")) {
      this.actRedo();
      return;
    }
    if (isGraphToggle(data)) {
      this.toggleGraphMode();
      return;
    }
    if (isEscape(data)) {
      this.requestQuit();
      return;
    }
    const c = keyChar(data);
    if (!c) return;
    switch (c) {
      case "q":
        this.requestQuit();
        return;
      case "n":
        this.actAddNode();
        return;
      case "w":
        this.actWire();
        return;
      case "x":
        this.deleteFocusedOrSelection();
        return;
      case "d":
        this.actDuplicate();
        return;
      case "s":
        this.actSave();
        return;
      case "r":
        this.actRun();
        return;
      case "a":
        if (this.listIdx === 0) this.actAddArg();
        else {
          const sel = entries[this.listIdx];
          if (sel?.kind === "node" && sel.id) {
            const def = this.doc.nodes?.[sel.id];
            if (def?.type === "switch") this.actAddCase(sel.id as string);
          }
        }
        return;
      case "u":
      case "i":
        this.moveFocusedCase(c === "u" ? -1 : 1);
        return;
      case "c":
        this.changeFocusedCaseOp();
        return;
      default:
        return;
    }
  }

  private toggleGraphMode(): void {
    this.graphMode = !this.graphMode;
    this.status(
      this.graphMode
        ? "graph view — ↑↓ select · g list"
        : "list view — g graph",
      "info",
    );
    this.requestRender();
  }

  /** x on a focused arg/case row deletes that; otherwise the selection. */
  private deleteFocusedOrSelection(): void {
    const row = this.focusRow ? this.rowById(this.focusRow) : undefined;
    if (row?.argKey !== undefined) {
      if (this.actRemoveArg(row.argKey)) {
        // The arg row is gone — drop the focus (and the field, if one
        // was open) so a later Esc/Tab/Enter is a doc no-op.
        this.closeField();
      }
      return;
    }
    if (row?.caseRef) {
      if (this.actRemoveCase(row.caseRef.nodeId, row.caseRef.idx)) {
        // The case list shifted — the focused row id now names a
        // DIFFERENT case; drop the focus (and the field, if one was
        // open) so a later Esc/Tab/Enter is a doc no-op instead of
        // committing the orphaned field value into the shifted case.
        this.closeField();
      }
      return;
    }
    this.actDelete();
  }

  private moveFocusedCase(dir: -1 | 1): void {
    const row = this.focusRow ? this.rowById(this.focusRow) : undefined;
    if (row?.caseRef) {
      const { nodeId, idx } = row.caseRef;
      this.actMoveCase(nodeId, idx, dir);
      return;
    }
    this.status("focus a case row first (tab to it)", "warning");
  }

  private changeFocusedCaseOp(): void {
    const row = this.focusRow ? this.rowById(this.focusRow) : undefined;
    if (row?.caseRef) {
      const { nodeId, idx } = row.caseRef;
      this.actSetCaseOp(nodeId, idx);
      return;
    }
    this.status("focus a case row first (tab to it)", "warning");
  }

  // -- render ----------------------------------------------------------------

  invalidate(): void {
    /* stateless render */
  }

  render(width: number): string[] {
    this.width = Math.min(
      GRAPH_CANVAS_MAX_WIDTH,
      Math.max(1, Math.floor(width) || 1),
    );
    const termRows = (() => {
      try {
        return (this.tui.terminal?.rows as number) || 24;
      } catch {
        return 24;
      }
    })();
    this.height = Math.min(
      GRAPH_CANVAS_MAX_HEIGHT,
      Math.max(1, Math.floor(termRows) || 1),
    );
    // Mirror the original render-time row refresh: rows were rebuilt
    // only when the inspector pane actually rendered (edit phase with
    // no menu/confirm overlay).
    if (this.phase === "edit" && !this.dialogs.menu && !this.dialogs.confirm) {
      this.refreshRows();
    }
    return renderSurface(this.width, this.height, this.renderState());
  }

  /** Snapshot of the per-frame state the render layer composes (see
   *  RenderState in workflow-editor-render.ts). The computation members
   *  are lazy so a frame in one phase never pays for work another
   *  phase performs (trust-store reads, run-registry reads, list
   *  rebuilds). */
  private renderState(): RenderState {
    const field = this.field;
    const menu = this.dialogs.menu;
    const confirm = this.dialogs.confirm;
    const promptComp = this.promptComp;
    const fieldComp = field ? field.comp : null;
    return {
      palette: this.p,
      phase: this.phase,
      name: this.name,
      scope: this.scope,
      fresh: this.fresh,
      unsaved: () => this.unsaved,
      runId: () => this.activeRunId(),
      trusted: () => this.isTrusted(),
      pickItems: () => this.pickItems(),
      list: () => this.listEntries(),
      graphMode: this.graphMode,
      graph: (w, h) => {
        const selected = this.listEntries()[this.listIdx];
        return renderWorkflowGraph(this.doc, w, h, {
          selectedNode:
            selected?.kind === "node" ? (selected.id ?? null) : null,
          selectedEdge:
            selected?.kind === "edge" ? (selected.idx ?? null) : null,
          palette: this.p,
        });
      },
      pickIdx: this.pickIdx,
      newNamePrompt: promptComp
        ? { render: (w: number) => promptComp.render(w) }
        : null,
      menu: menu
        ? { title: menu.title, render: (w: number) => menu.list.render(w) }
        : null,
      confirmTitle: confirm ? confirm.title : null,
      listIdx: this.listIdx,
      listScroll: this.listScroll,
      rows: this.rows,
      focusRow: this.focusRow,
      field: fieldComp
        ? {
            kind: fieldComp instanceof Editor ? "editor" : "input",
            render: (w: number) => fieldComp.render(w),
          }
        : null,
      validation: this.validation,
      statusText: this.statusText,
      statusLevel: this.statusLevel,
    };
  }
}

// ---------------------------------------------------------------------------
// Command entry point
// ---------------------------------------------------------------------------

/**
 * Open the TUI workflow editor: `name === null` → the pick phase (list +
 * "New workflow…"); a name → pre-gated named open (not found / untrusted
 * project scope refused here, before the surface opens — same message
 * family as the /workflow run refusal).
 */
export async function showWorkflowEditor(
  pi: ExtensionAPI,
  name: string | null,
  ctx: ExtensionCommandContext,
): Promise<void> {
  const cwd = ctx.cwd ?? process.cwd();
  if (!ctx.hasUI || !ctx.ui?.custom) {
    ctx.ui?.notify?.(
      "The workflow editor needs an interactive session (TUI).",
      "warning",
    );
    return;
  }
  if (ctx.mode !== "tui") {
    ctx.ui.notify?.(
      "The workflow editor needs the TUI — in this mode, edit via the web dashboard editor (see docs/workflows.md).",
      "warning",
    );
    return;
  }
  if (name !== null) {
    const r = loadWorkflowWithScope(cwd, name);
    if (!r) {
      ctx.ui.notify?.(`Workflow "${name}" not found. See /workflows.`, "error");
      return;
    }
    const scope = r.scope;
    // Fail-closed trust gate (policy layer): an untrusted project's
    // project-scope workflows cannot be opened (same message family as
    // the /workflow run refusal).
    const refusal = workflowGateRefusal(cwd, name, scope, "open");
    if (refusal) {
      ctx.ui.notify?.(refusal, "warning");
      return;
    }
    await ctx.ui.custom((tui, theme, _keybindings, done) => {
      return new WorkflowEditorComponent({
        pi,
        ctx,
        tui,
        theme,
        done,
        phase: "edit",
        name,
        doc: r.doc,
        scope,
      });
    });
    return;
  }
  await ctx.ui.custom((tui, theme, _keybindings, done) => {
    return new WorkflowEditorComponent({
      pi,
      ctx,
      tui,
      theme,
      done,
      phase: "pick",
    });
  });
}

/** Error message of an unknown thrown value (status-bar fallbacks). */
function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
