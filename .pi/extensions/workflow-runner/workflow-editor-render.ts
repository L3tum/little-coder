/**
 * Render layer of the TUI workflow editor (workflow-editor.ts): the
 * display-only half of the surface.
 *
 * Two seams live here:
 *   - buildEditorRows: composes the inspector's row list for the current
 *     selection out of the per-type row factories (workflow-editor-rows
 *     module). Takes a RowBuildState instead of the editor class so this
 *     module never imports the component (one-way dependency: editor →
 *     render → rows → model).
 *   - renderSurface: composes the on-screen output per phase (pick list,
 *     new-name / new-template shells, the edit layout with list /
 *     inspector / menu / confirm panes, validation line, help line).
 *     Takes a RenderState of plain values and per-frame computations
 *     (lazy so a phase never pays for work another phase does).
 *
 * The palette, theme adapters, and the Security-M1 render sanitization
 * (strip C0 control chars and ANSI escapes from def-derived strings
 * before they reach the terminal) live here too, since everything that
 * produces a display string flows through them.
 */

import {
  truncateToWidth,
  visibleWidth,
  type EditorTheme,
  type SelectListTheme,
} from "@earendil-works/pi-tui";
import { type Theme } from "@earendil-works/pi-coding-agent";
import type { AgentConfig } from "../_shared/delegation/api.js";
import type { WorkflowScope } from "./workflow-gates.js";
import {
  ifPredicateOp,
  switchCaseOp,
  type WfCase,
} from "./workflow-editor-model.js";
import {
  argDefaultRow,
  argDescriptionRow,
  argKeyRow,
  argRequiredRow,
  codeCodeRow,
  delimiterRow,
  dropEmptyToggleRow,
  edgeHintRow,
  edgeKindRow,
  edgeLabelRow,
  edgeLimitRow,
  gatePromptRow,
  nodeRenameRow,
  splitJoinInputRow,
  subagentAgentRow,
  subagentModelRow,
  subagentTaskRow,
  subagentThinkingRow,
  switchCaseLabelRow,
  switchCaseOpRow,
  switchCaseValueRow,
  switchCasesHintRow,
  actionFieldRow,
  actionKindRow,
  actionOpRow,
  ifInputRow,
  ifPredicateOpRow,
  ifPredicateValueRow,
  switchInputRow,
  trimToggleRow,
  workflowArgsHintRow,
  workflowCommandRow,
  workflowDescriptionRow,
  workflowToolDescriptionRow,
  workflowToolRow,
  type Row,
  type RowDocAccess,
} from "./workflow-editor-rows.js";

// ---------------------------------------------------------------------------
// Palette + theme adapters
// ---------------------------------------------------------------------------

export interface Palette {
  accent: (s: string) => string;
  bold: (s: string) => string;
  muted: (s: string) => string;
  dim: (s: string) => string;
  error: (s: string) => string;
  success: (s: string) => string;
  warning: (s: string) => string;
  border: (s: string) => string;
  raw: (s: string) => string;
}

export function paletteOf(theme: Theme): Palette {
  return {
    accent: (s) => theme.fg("accent", s),
    bold: (s) => theme.bold(s),
    muted: (s) => theme.fg("muted", s),
    dim: (s) => theme.fg("dim", s),
    error: (s) => theme.fg("error", s),
    success: (s) => theme.fg("success", s),
    warning: (s) => theme.fg("warning", s),
    border: (s) => theme.fg("border", s),
    raw: (s) => s,
  };
}

export function selectListTheme(p: Palette): SelectListTheme {
  return {
    selectedPrefix: (s) => p.accent(s),
    selectedText: (s) => p.accent(s),
    description: (s) => p.muted(s),
    scrollInfo: (s) => p.dim(s),
    noMatch: (s) => p.muted(s),
  };
}

export function editorTheme(p: Palette): EditorTheme {
  return { borderColor: p.border, selectList: selectListTheme(p) };
}

// ---------------------------------------------------------------------------
// Render sanitization (Security-M1)
// ---------------------------------------------------------------------------

// Security-M1: saved workflow defs are untrusted input to the TUI. The
// render path strips C0+C1 control chars and ANSI escape sequences from
// def-derived strings BEFORE they reach the terminal — an escape in a
// saved field (e.g. a task string) must not inject cursor-movement
// sequences or fake status colors (C1-honoring terminals would
// otherwise interpret them). The escape pattern removes the
// ESC + parameter bytes as a whole, so no visible parameter residue
// remains; the final C0+C1/DEL sweep then clears anything the escape
// shapes did not cover. `keepNewline` keeps \n (and \t) for multi-line
// field re-seeds so a re-opened editor shows the text as saved.
const ANSI_ESCAPE_RE =
  /\x1b(?:\[[0-9;?<>]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])?/g;
const C0_ALL_RE = /[\u0000-\u001f\u007f-\u009f]/g;
const C0_KEEP_NL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g;

export function sanitizeRender(s: string, keepNewline = false): string {
  return s
    .replace(ANSI_ESCAPE_RE, "")
    .replace(keepNewline ? C0_KEEP_NL_RE : C0_ALL_RE, "");
}

/** Display value with a safe default (hint rows have none). Render-
 *  sanitization (Security-M1): display() reads def-derived (untrusted)
 *  strings — strip control chars / ANSI before they reach the
 *  terminal. `multiline` keeps \n/\t for the embedded Editor re-seed
 *  so a re-opened multi-line field shows the text as saved. */
export function rowText(row: Row, multiline = false): string {
  return row.display ? sanitizeRender(row.display(), multiline) : "";
}

// ---------------------------------------------------------------------------
// Shared shapes
// ---------------------------------------------------------------------------

export type Phase = "pick" | "new-name" | "new-template" | "edit";

export type StatusLevel = "info" | "success" | "error" | "warning";

/** One entry of the left list pane (workflow / node / edge). */
export interface ListEntry {
  kind: "workflow" | "node" | "edge";
  id?: string;
  idx?: number;
  text: string;
}

/** One entry of the pick-phase list. */
export interface PickItem {
  value: string;
  label: string;
  isNew?: boolean;
}

// ---------------------------------------------------------------------------
// Row composition (the inspector pane model for the current selection)
// ---------------------------------------------------------------------------

/** Explicit editor state buildEditorRows composes rows from (passed by
 *  the component; the module never imports the class). */
export interface RowBuildState {
  phase: Phase;
  listIdx: number;
  agents: AgentConfig[];
  maxFanOut: number;
  /** The list-pane entries (only called when the selection is a node /
   *  edge, mirroring the original build-time call). */
  entries(): ListEntry[];
  /** The live-doc seam the row factories run against. */
  access: RowDocAccess;
}

/** The inspector rows for the current selection: the workflow section
 *  (listIdx 0), or the selected node's fields per its type, or the
 *  selected edge's fields. */
export function buildEditorRows(s: RowBuildState): Row[] {
  const rows: Row[] = [];
  if (s.phase !== "edit") return rows;
  const d = s.access.doc();
  if (s.listIdx === 0) {
    rows.push(workflowDescriptionRow(s.access));
    rows.push(workflowCommandRow(s.access));
    rows.push(workflowToolRow(s.access));
    rows.push(workflowToolDescriptionRow(s.access));
    rows.push(workflowArgsHintRow(s.access));
    for (const k of Object.keys(d.args ?? {})) {
      rows.push(argKeyRow(s.access, k));
      rows.push(argDefaultRow(s.access, k));
      rows.push(argRequiredRow(s.access, k));
      rows.push(argDescriptionRow(s.access, k));
    }
    return rows;
  }
  const entries = s.entries();
  const entry = entries[s.listIdx];
  if (!entry) return rows;
  if (entry.kind === "node") {
    const nodeId = entry.id as string;
    const def = d.nodes?.[nodeId];
    const type = def?.type;
    if (type === "subagent") {
      rows.push(subagentAgentRow(s.access, s.agents, nodeId));
      rows.push(subagentTaskRow(s.access, nodeId));
      rows.push(subagentModelRow(s.access, nodeId));
      rows.push(subagentThinkingRow(s.access, nodeId));
    } else if (type === "code") {
      rows.push(codeCodeRow(s.access, nodeId));
    } else if (type === "split" || type === "join") {
      rows.push(splitJoinInputRow(s.access, nodeId));
      rows.push(delimiterRow(s.access, nodeId));
      if (type === "split") {
        rows.push(trimToggleRow(s.access, nodeId));
        rows.push(dropEmptyToggleRow(s.access, nodeId));
      }
    } else if (type === "gate") {
      rows.push(gatePromptRow(s.access, nodeId));
    } else if (type === "if") {
      rows.push(ifInputRow(s.access, nodeId));
      rows.push(ifPredicateOpRow(s.access, nodeId));
      if (ifPredicateOp(def) !== "")
        rows.push(ifPredicateValueRow(s.access, nodeId));
      rows.push({
        id: `n.${nodeId}.if-hint`,
        kind: "hint",
        label: "branches: wire two edges out, labelled true and false",
        focusable: false,
      });
    } else if (type === "action") {
      const kind = String(def?.action ?? "notify");
      rows.push(actionKindRow(s.access, nodeId));
      if (kind === "notify") {
        rows.push(
          actionFieldRow(
            s.access,
            nodeId,
            "message",
            "message",
            "refs: {{node}}",
          ),
        );
      } else if (kind === "write_file") {
        rows.push(
          actionFieldRow(
            s.access,
            nodeId,
            "path",
            "path (literal; cwd, ~ or a workflow dir)",
          ),
        );
        rows.push(
          actionFieldRow(
            s.access,
            nodeId,
            "content",
            "content",
            "refs: {{node}}",
          ),
        );
      } else {
        rows.push(actionOpRow(s.access, nodeId));
      }
    } else if (type === "switch") {
      rows.push(switchInputRow(s.access, nodeId));
      const cases: WfCase[] = def?.cases ?? [];
      rows.push(switchCasesHintRow(s.access, nodeId));
      cases.forEach((c, i) => {
        const op = switchCaseOp(c);
        rows.push(switchCaseLabelRow(s.access, nodeId, i));
        rows.push(switchCaseOpRow(s.access, nodeId, i));
        if (op !== "default") {
          rows.push(switchCaseValueRow(s.access, nodeId, i));
        }
      });
    }
    rows.push(nodeRenameRow(s.access, nodeId));
    return rows;
  }
  if (entry.kind === "edge") {
    const idx = entry.idx as number;
    const e = (d.edges ?? [])[idx];
    if (!e) return rows;
    rows.push(edgeHintRow(idx, e));
    rows.push(edgeKindRow(s.access, idx));
    if (e.kind === "map") {
      rows.push(edgeLimitRow(s.access, idx, s.maxFanOut));
    }
    const src = e.from ? d.nodes?.[e.from] : undefined;
    if (src?.type === "switch") {
      rows.push(edgeLabelRow(s.access, idx));
    } else if (src?.type === "if") {
      // The label IS the branch: exactly true or false, so it is a picker.
      rows.push(edgeLabelRow(s.access, idx, ["true", "false"]));
    }
    return rows;
  }
  return rows;
}

// ---------------------------------------------------------------------------
// Surface composition (phase → on-screen lines)
// ---------------------------------------------------------------------------

/** Explicit per-frame render input (the component fills it from its
 *  state; the module never imports the class). The computation members
 *  are lazy on purpose: a frame in one phase must not pay for work
 *  another phase performs (trust-store reads, run-registry reads, list
 *  rebuilds). */
export interface RenderState {
  palette: Palette;
  phase: Phase;
  name: string;
  scope: WorkflowScope;
  fresh: boolean;
  /** Live computations, called only by the phase that needs them. */
  unsaved(): boolean;
  runId(): string | null;
  trusted(): boolean;
  pickItems(): PickItem[];
  list(): ListEntry[];
  /** Optional graph view.  The component supplies a lazy pane renderer so
   *  list mode never pays for graph layout. */
  graphMode?: boolean;
  graph?: (w: number, h: number) => string[];
  pickIdx: number;
  /** new-name phase input (null outside that phase). */
  newNamePrompt: { render: (w: number) => string[] } | null;
  /** Open SelectList menu (agent picker, node/wire pickers, case op,
   *  template phase). */
  menu: { title: string; render: (w: number) => string[] } | null;
  /** Open confirm dialog title (null = none; it overlays the inspector). */
  confirmTitle: string | null;
  listIdx: number;
  listScroll: number;
  rows: Row[];
  focusRow: string | null; // row id, null = list pane
  field: { kind: "editor" | "input"; render: (w: number) => string[] } | null;
  validation: { ok: boolean; errors: string[] };
  statusText: string;
  statusLevel: StatusLevel;
}

/** Compose the whole surface for the current phase and pad it to the
 *  terminal height. */
export function renderSurface(
  width: number,
  height: number,
  s: RenderState,
): string[] {
  const lines: string[] = [];
  if (s.phase === "pick") {
    lines.push(...renderPick(width, height, s));
  } else if (s.phase === "new-name") {
    lines.push(
      ...renderEditShell(width, height, s, (w) => [
        s.palette.bold(" new workflow"),
        "",
        ...(s.newNamePrompt
          ? s.newNamePrompt.render(w)
          : [s.palette.dim(" (naming…)")]),
        "",
        s.palette.dim(" enter: continue · esc: back"),
      ]),
    );
  } else if (s.phase === "new-template") {
    lines.push(
      ...renderEditShell(width, height, s, (w) => [
        s.palette.bold(" start from"),
        "",
        ...(s.menu ? s.menu.render(w) : [s.palette.dim(" (choose…)")]),
      ]),
    );
  } else {
    lines.push(...renderEdit(width, height, s));
  }
  while (lines.length < height) lines.push("");
  return lines.slice(0, height);
}

export function renderPick(
  width: number,
  height: number,
  s: RenderState,
): string[] {
  const p = s.palette;
  const items = s.pickItems();
  const lines: string[] = [];
  lines.push(
    p.bold(" choose a workflow") + p.dim("   ↑↓ · enter open · q quit"),
  );
  const trusted = s.trusted();
  if (!trusted) {
    lines.push(
      p.muted(
        " project not trusted — project workflows hidden (global + bundled); trust via /trust",
      ),
    );
  }
  const listW = width - 2;
  const visible = Math.max(1, height - 6);
  const start = Math.max(
    0,
    Math.min(s.pickIdx - Math.floor(visible / 2), items.length - visible),
  );
  for (let i = start; i < Math.min(items.length, start + visible); i++) {
    const item = items[i];
    const prefix = i === s.pickIdx ? p.accent("▸ ") : p.raw("  ");
    const label = truncateToWidth(item.label, Math.max(10, listW));
    lines.push(prefix + (item.isNew ? p.muted(label) : label));
  }
  if (items.length === 0) lines.push(p.muted(" (none)"));
  return lines;
}

export function renderEditShell(
  width: number,
  height: number,
  s: RenderState,
  body: (w: number, h: number) => string[],
): string[] {
  const p = s.palette;
  const lines: string[] = [];
  lines.push(p.dim("─".repeat(width)));
  for (const l of body(width - 2, height - 8)) {
    lines.push(truncateToWidth(l, width - 1));
  }
  lines.push(p.dim("─".repeat(width)));
  lines.push(renderValidationLine(width, s, p));
  lines.push(renderHelpLine(width, "pick/new", p));
  return padTo(lines, height);
}

export function renderEdit(
  width: number,
  height: number,
  s: RenderState,
): string[] {
  const p = s.palette;
  const lines: string[] = [];
  // header
  const runId = s.runId();
  let header = ` workflow: ${sanitizeRender(s.name)}`;
  header +=
    s.scope === "global"
      ? p.muted("  [global — save creates a project override]")
      : s.scope === "bundled"
        ? p.muted("  [bundled]  (read-only; save creates a project override)")
        : "  [project]";
  if (s.fresh) header += p.muted("  (new)");
  if (s.graphMode) header += p.muted("  [graph]");
  header += p.muted("  · g graph/list");
  if (s.unsaved()) header += p.warning("  ●");
  if (runId)
    header += p.muted("  [run in flight — save applies to the next run]");
  lines.push(p.bold(truncateToWidth(header, width - 1)));

  const paneH = Math.max(4, height - 3);
  const leftW = Math.max(24, Math.floor(width * 0.55));
  const rightW = Math.max(20, width - leftW - 1);
  const left =
    s.graphMode && s.graph
      ? renderGraphPane(leftW, paneH, s)
      : renderListPane(leftW, paneH, s);
  const right =
    s.confirmTitle !== null
      ? renderConfirmPane(rightW, paneH, s)
      : s.menu
        ? renderMenuPane(rightW, paneH, s)
        : renderInspectorPane(rightW, paneH, s);
  for (let i = 0; i < paneH; i++) {
    const leftLine = left[i] ?? "";
    const l =
      leftLine + " ".repeat(Math.max(0, leftW - visibleWidth(leftLine)));
    const r = right[i] ?? "";
    lines.push(truncateToWidth(l + p.border("│") + " " + r, width));
  }
  lines.push(renderValidationLine(width, s, p));
  lines.push(renderHelpLine(width, "edit", p));
  return padTo(lines, height);
}

/** Render the optional graph pane, clipping every returned line to the
 *  pane width.  The callback owns the pure graph layout/render helpers. */
export function renderGraphPane(
  w: number,
  h: number,
  s: RenderState,
): string[] {
  if (!s.graph) return renderListPane(w, h, s);
  const lines = s.graph(w, h) ?? [];
  return Array.from({ length: Math.max(0, h) }, (_, i) =>
    truncateToWidth(lines[i] ?? "", w),
  );
}

export function renderListPane(w: number, h: number, s: RenderState): string[] {
  const p = s.palette;
  const entries = s.list();
  const out: string[] = [];
  const visible = h;
  const maxStart = Math.max(0, entries.length - visible);
  // Selection-driven clamping (this surface has no scroll keys — the same
  // cursor-follow pattern the pick list uses): the selected entry is
  // always inside the visible window. `listScroll` anchors the window
  // while the selection stays within it; deterministically recomputed
  // per frame from (entries, listScroll, listIdx, h).
  let start = Math.max(0, Math.min(s.listScroll, maxStart));
  if (s.listIdx < start) start = s.listIdx;
  else if (s.listIdx >= start + visible) start = s.listIdx - visible + 1;
  start = Math.max(0, Math.min(start, maxStart));
  for (let i = start; i < Math.min(entries.length, start + visible); i++) {
    const e = entries[i];
    const marker = i === s.listIdx ? p.accent("> ") : p.raw("  ");
    const label =
      e.kind === "workflow"
        ? p.bold(truncateToWidth(e.text, w - 3))
        : p.raw(truncateToWidth(e.text, w - 3));
    out.push(marker + label);
  }
  while (out.length < h) out.push("");
  return out;
}

export function renderMenuPane(w: number, h: number, s: RenderState): string[] {
  const p = s.palette;
  const out: string[] = [];
  if (!s.menu) return out;
  // Menu titles are fixed strings today, but sanitize anyway — a
  // future title may carry def-derived text (Security-M1).
  out.push(p.bold(` ▸ ${sanitizeRender(s.menu.title)}`));
  const body = s.menu.render(w - 1);
  for (const l of body) out.push(l);
  out.push(p.dim(" enter choose · esc cancel"));
  while (out.length < h) out.push("");
  return out;
}

/** In-surface confirm dialog (right-pane overlay). */
export function renderConfirmPane(
  w: number,
  h: number,
  s: RenderState,
): string[] {
  const p = s.palette;
  const out: string[] = [];
  if (s.confirmTitle === null) return out;
  out.push(p.bold(truncateToWidth(` ▸ ${sanitizeRender(s.confirmTitle)}`, w)));
  out.push("");
  out.push(p.dim(" y/enter: yes · esc/n: no"));
  while (out.length < h) out.push("");
  return out;
}

export function renderInspectorPane(
  w: number,
  h: number,
  s: RenderState,
): string[] {
  const p = s.palette;
  const out: string[] = [];
  if (s.phase !== "edit" || s.rows.length === 0) {
    out.push(p.muted(" (nothing selected)"));
    while (out.length < h) out.push("");
    return out;
  }
  // Line index (in `out`) of the FOCUSED row's primary line — the
  // selection-follow clamp below keeps it inside the visible window.
  let focusLine = -1;
  for (const row of s.rows) {
    if (row.kind === "hint") {
      out.push(p.dim(truncateToWidth(sanitizeRender(`  ${row.label}`), w)));
      continue;
    }
    const isFocused = s.focusRow === row.id;
    const markFocus = (): void => {
      if (isFocused) focusLine = out.length - 1;
    };
    const marker = isFocused ? p.accent("> ") : p.raw("  ");
    if (row.kind === "toggle") {
      const label = truncateToWidth(
        sanitizeRender(row.label),
        Math.max(4, w - 12),
      );
      out.push(
        marker + label.padEnd(Math.max(4, w - 8)) + p.muted(rowText(row)),
      );
      markFocus();
      if (isFocused) out.push(p.dim(`    enter toggles`));
      continue;
    }
    if (row.kind === "picker") {
      const value = rowText(row);
      const label = truncateToWidth(
        sanitizeRender(row.label),
        Math.max(4, w - Math.max(4, value.length) - 4),
      );
      out.push(
        marker +
          label +
          p.muted(": ") +
          p.accent(truncateToWidth(value, w - 12)) +
          p.muted(" ▸"),
      );
      markFocus();
      if (isFocused) out.push(p.dim(`    enter opens the picker`));
      continue;
    }
    // text rows
    const label = truncateToWidth(
      sanitizeRender(row.label),
      Math.max(4, w - 14),
    );
    if (row.kind === "editor" && isFocused && s.field?.kind === "editor") {
      out.push(marker + p.bold(label));
      markFocus();
      const edLines = s.field.render(w - 3);
      for (const l of edLines) out.push("   " + l);
    } else if (row.kind === "input" && isFocused && s.field?.kind === "input") {
      const labelW = Math.min(label.length, Math.max(4, w - 10));
      const label2 = truncateToWidth(label, labelW);
      const rest = Math.max(2, w - 2 - labelW - 2);
      out.push(marker + label2 + p.muted(": ") + s.field.render(rest)[0]);
      markFocus();
    } else {
      const value = truncateToWidth(
        rowText(row),
        Math.max(4, w - label.length - 6),
      );
      out.push(marker + label + p.muted(": ") + (value || p.muted("(empty)")));
    }
    if (row.hint)
      out.push(
        p.dim(`    ${truncateToWidth(sanitizeRender(row.hint), w - 4)}`),
      );
  }
  // Selection-driven clamping (the list pane's counterpart): a switch with
  // many cases or a doc with many args makes the inspector taller than
  // the pane, and the focused row would otherwise land off-screen. The
  // offset is a pure function of (rows, focusRow, field, h) — recomputed
  // per frame, no persistent state, no allocations beyond the existing
  // per-frame line build (the slice only when the window actually moves).
  let view = out;
  if (focusLine >= 0 && out.length > h) {
    const scroll = Math.min(Math.max(0, focusLine - h + 1), out.length - h);
    if (scroll > 0) view = out.slice(scroll);
  }
  while (view.length < h) view.push("");
  return view;
}

export function renderValidationLine(
  width: number,
  s: Pick<RenderState, "phase" | "validation" | "statusText" | "statusLevel">,
  p: Palette,
): string {
  let base: string;
  if (s.phase !== "edit") {
    base = p.dim(" ready");
  } else if (s.validation.ok) {
    base = p.success(" ✓ valid");
  } else {
    const first = s.validation.errors[0] ?? "invalid";
    const more =
      s.validation.errors.length > 1
        ? `  (+${s.validation.errors.length - 1} more)`
        : "";
    // Validation errors interpolate def-derived strings (node ids,
    // edge labels, arg keys) — sanitize before they reach the TUI
    // (Security-M1).
    base =
      p.error(
        ` ✗ ${truncateToWidth(sanitizeRender(first), Math.max(20, Math.floor(width * 0.5)))}`,
      ) + p.error(more);
  }
  if (s.statusText) {
    const color =
      s.statusLevel === "error"
        ? p.error
        : s.statusLevel === "success"
          ? p.success
          : s.statusLevel === "warning"
            ? p.warning
            : p.muted;
    const status = color(
      ` ${truncateToWidth(
        sanitizeRender(s.statusText),
        Math.max(10, Math.floor(width * 0.45)),
      )}`,
    );
    return truncateToWidth(base + status, width);
  }
  return base;
}

export function renderHelpLine(
  width: number,
  mode: "edit" | "pick/new",
  p: Palette,
): string {
  let text = "q quit";
  if (mode === "edit") {
    const fullText =
      "q quit · ↑↓ list · tab field · enter picker · n node · w wire · x del · " +
      "d dup-as · s save · r run · a arg/case · u/i move · c case op · " +
      "ctrl+z undo · ctrl+shift+z redo";
    if (width >= visibleWidth(fullText) + 4) {
      text = fullText;
    } else if (width >= 90) {
      text =
        "q quit · ↑↓ list · tab field · n node · w wire · x del · s save · r run · ctrl+z undo";
    } else {
      text =
        "q quit · ↑↓ list · tab · n node · w wire · x del · s save · r run · ctrl+z undo";
    }
  }
  return p.dim(truncateToWidth(text, width));
}

export function padTo(lines: string[], height: number): string[] {
  while (lines.length < height) lines.push("");
  return lines;
}
