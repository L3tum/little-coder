/**
 * Field lifecycle state machine for the TUI workflow editor (the
 * "focused inspector field" half of workflow-editor.ts, extracted by
 * the review — Architecture-M2: it is the most stateful part of the
 * editor, and it is unit-testable in isolation behind FieldSessionHost).
 *
 * The two kinds of text row each embed a native pi-tui editing
 * component:
 *   - kind "editor" → pi-tui Editor (multi-line): the doc is live-
 *     synced on EVERY change (liveEdit); the history snapshot commits
 *     at the commit point (Enter, or focus leaving) — typing alone
 *     never creates an undo entry;
 *   - kind "input"  → pi-tui Input (single-line): commits on Enter or
 *     focus-leave (a rename that collides is rejected: doc unchanged,
 *     field reset to the old value).
 *
 * The session owns: the open field component + its row (`field`), the
 * `submitGuard` (the stale-row/submit sequencing guard — see its doc),
 * the live-edit change logic, and the commit semantics (both
 * commitEditorField and commitInputField, including the empty-submit
 * no-op that keeps a double-Enter from wiping the committed value).
 * Everything else — rows, list state, history, the trust TTL, render,
 * the action handlers — stays in WorkflowEditorComponent and is
 * reached only through the FieldSessionHost seam.
 */

import { Editor, Input, type TUI } from "@earendil-works/pi-tui";
import {
  editorTheme,
  rowText,
  type Palette,
  type StatusLevel,
} from "./workflow-editor-render.js";
import { type Row } from "./workflow-editor-rows.js";

/** The open field: the native editing component + the row it edits. */
export interface FieldComp {
  comp: Editor | Input;
  row: Row;
}

/**
 * The narrow host seam the field session talks to. The component
 * implements it with closures over its own state — the session never
 * touches the doc, the list or the history directly.
 */
export interface FieldSessionHost {
  /** The inspector row id holding pane focus (null = list pane);
   *  blurField only commits when focus is actually on the open field. */
  focusRow(): string | null;
  /** Resolve a row id against the LIVE rows (rebuilding them when
   *  dirty); undefined when the id no longer exists (stale-row
   *  detection). */
  rowById(id: string): Row | undefined;
  /** History commit point (web "change event"): snapshot when the doc
   *  actually changed since the last commit. */
  commitHistory(): boolean;
  /** Synchronous revalidation (commit/blur and every structural action
   *  flush through here). */
  revalidate(): void;
  /** Debounced revalidation for per-keystroke live edits (~150 ms from
   *  the last keystroke). */
  revalidateDebounced(): void;
  /** Ask the host TUI for a re-render frame. */
  requestRender(): void;
  /** Set the component's status line. */
  status(msg: string, level: StatusLevel): void;
  /** Mark the inspector rows structurally dirty (rebuilt on the next
   *  refresh — e.g. a non-editor row's live edit, a rename re-key). */
  setRowsDirty(dirty: boolean): void;
  /** A committed node rename re-keyed the list — re-point the list
   *  selection onto the renamed entry (no-op when it is gone). */
  rekeyNodeSelection(nodeId: string): void;
}

/**
 * The open-field lifecycle of the workflow editor. Constructed once per
 * editor surface with the host seam and the TUI/theme inputs the
 * editing components need.
 */
export class FieldSession {
  /** The open field (the native editing component + its row); null
   *  when the list pane (or a picker/toggle row) holds focus. */
  field: FieldComp | null = null;

  /** The editor row whose Enter-commit is in flight. pi-tui's verified
   *  submit order (editor.js submitValue): the clear's onChange("")
   *  fires BEFORE onSubmit(result) — so the pre-submit "" momentarily
   *  applies "" to the doc via liveEdit (the guard is not set yet — it
   *  is set inside the onSubmit callback), and onSubmit then re-applies
   *  the submitted text (or no-ops when empty). The guard still consumes
   *  one subsequent change for the same row: the NEXT Enter's pre-submit
   *  "" is swallowed (that is what keeps a double-Enter from wiping the
   *  committed value); if no change fires, the next real edit consumes
   *  it instead (applied after the guard is cleared — no lost keystroke).
   *  A stale guard left by an empty submit is harmless: only a ""
   *  change would be swallowed, and non-empty changes pass through once
   *  the guard is cleared. Cleared on focus change. */
  submitGuard: Row | null = null;

  private readonly host: FieldSessionHost;
  private readonly tui: TUI;
  private readonly palette: Palette;

  constructor(host: FieldSessionHost, tui: TUI, palette: Palette) {
    this.host = host;
    this.tui = tui;
    this.palette = palette;
  }

  /** Open the editing component for `row` (picker/toggle/hint rows
   *  have no field — Enter activates the row itself). The component is
   *  seeded from the LIVE doc (rowText reads the current doc at call
   *  time), so re-opening after an edit never re-seeds a stale
   *  snapshot. */
  openField(row: Row): void {
    if (row.kind === "picker" || row.kind === "toggle" || row.kind === "hint")
      return;
    if (row.kind === "editor") {
      const ed = new Editor(this.tui, editorTheme(this.palette), {
        paddingX: 0,
        autocompleteMaxVisible: 0,
      });
      ed.setText(rowText(row, true));
      ed.onChange = (v: string) => this.liveEdit(row, v);
      ed.onSubmit = (result: string) => {
        this.submitGuard = row;
        this.commitEditorField(row, result);
      };
      ed.focused = true;
      this.field = { comp: ed, row };
    } else {
      const inp = new Input({ prompt: "" });
      inp.setValue(rowText(row));
      inp.onSubmit = (v: string) => this.commitInputField(row, v);
      inp.focused = true;
      this.field = { comp: inp, row };
    }
  }

  /** Multi-line live sync (every change; no history yet). Multi-line
   *  text edits never change the row structure, so only non-editor
   *  rows mark the model dirty. */
  liveEdit(row: Row, v: string): void {
    // Post-submit guard: pi-tui's verified submit order is
    // clear → onChange("") → onSubmit(result), so the pre-submit ""
    // reaches liveEdit BEFORE submitGuard is set (it is set inside the
    // onSubmit callback) and momentarily applies "" to the doc; onSubmit
    // then re-applies the submitted text (or no-ops when empty). The
    // guard consumes one subsequent change for the same row: the NEXT
    // Enter's pre-submit "" is swallowed (that is what keeps a
    // double-Enter from wiping the committed value); if no change fires,
    // the next real edit consumes it instead (applied after the guard is
    // cleared — no lost keystroke). A stale guard left by an empty
    // submit is harmless: only a "" change is swallowed; non-empty
    // changes pass through once the guard is cleared. A focus change
    // clears the guard via closeField.
    if (this.submitGuard === row) {
      this.submitGuard = null;
      if (v === "") return;
    }
    if (!row.applyText) return;
    const r = row.applyText(v);
    if (r.error) {
      // Multi-line fields never have structural rejects, but stay safe:
      this.host.status(r.error, "error");
    } else if (r.changed) {
      if (row.kind !== "editor") this.host.setRowsDirty(true);
      this.host.revalidateDebounced();
    }
    this.host.requestRender();
  }

  /** Enter in a multi-line field: the doc already holds the submitted
   *  text (live-synced on every keystroke) — re-apply the submitted
   *  (trimmed) text explicitly so the history commit point holds
   *  exactly the committed text, then commit the history snapshot. An
   *  empty submit (a second Enter on the cleared editor) is a no-op:
   *  the doc already holds the committed value. */
  commitEditorField(row: Row, result: string): void {
    // NO-OP GUARD: pi-tui's Editor fires onSubmit on EVERY Enter — a second
    // Enter on the already-cleared editor submits "". The doc already holds
    // the live-synced text (possibly "" after a deliberate clear), so an
    // empty submit must not re-apply "" and wipe the value just committed —
    // just commit the history point.
    if (result === "") {
      this.submitGuard = null;
      this.host.commitHistory();
      this.host.revalidate();
      this.host.requestRender();
      return;
    }
    const r = row.applyText?.(result);
    if (r?.error) {
      this.host.status(r.error, "error");
    } else {
      this.host.commitHistory();
    }
    this.host.revalidate();
    this.host.requestRender();
  }

  /** Enter in a single-line field: apply, commit, and return focus to
   *  the list (the field closes on Enter — the stale-row double commit
   *  on the next focus change is gone by construction). */
  commitInputField(row: Row, v: string): void {
    if (!row.applyText) return;
    // NO-OP GUARD: Enter on an unchanged field must not dirty the doc
    // (or the history) — just return focus to the list.
    if (v === rowText(row)) {
      this.closeField();
      this.host.requestRender();
      return;
    }
    const r = row.applyText(v);
    if (r.error) {
      this.host.status(`reverted: ${r.error}`, "warning");
      if (this.field?.comp instanceof Input)
        this.field.comp.setValue(rowText(row));
      this.host.requestRender();
      return;
    }
    // The row model may be re-keyed (a rename) — mark it dirty and, for
    // node renames, re-point the list selection onto the renamed entry.
    this.host.setRowsDirty(true);
    const m = row.id.match(/^n\.(.+)\.id$/);
    if (m) this.host.rekeyNodeSelection(v.trim());
    this.closeField();
    this.host.commitHistory();
    this.host.revalidate();
    this.host.requestRender();
  }

  /** Focus is leaving the current field: commit single-line edits (the
   *  multi-line Editor already live-synced the doc — committing history
   *  is what gives an Esc-blur of a changed editor an undo entry). */
  blurField(): void {
    if (this.field && this.host.focusRow()) {
      const { row, comp } = this.field;
      // STALE-ROW GUARD: the doc may have re-keyed (a rename committed
      // via Enter) or removed this row since the field opened; rowById
      // rebuilds the rows when dirty, so a missing id means the field's
      // closure no longer matches the live doc.
      if (!this.host.rowById(row.id)) {
        this.closeField();
        return;
      }
      if (row.kind === "input" && row.applyText && comp instanceof Input) {
        const v = comp.getValue();
        const cur = rowText(row);
        if (v !== cur) {
          const r = row.applyText(v);
          if (r.error) {
            this.host.status(`reverted: ${r.error}`, "warning");
            comp.setValue(cur);
          } else {
            this.host.commitHistory();
            this.host.revalidate();
          }
        }
      } else {
        // Multi-line Editor (or any other non-input row): the doc is
        // already live-synced — just commit the history point.
        this.host.commitHistory();
        this.host.revalidate();
      }
      this.host.requestRender();
    }
    this.closeField();
  }

  /** Unfocus the current field without committing (the caller already
   *  applied or rejected the edit). */
  closeField(): void {
    this.field = null;
    this.submitGuard = null;
  }

  /** Drop the open field WITHOUT touching the submit guard — the doc
   *  was replaced under the field (undo/redo) or the focused row
   *  disappeared (rows refresh). A guard left behind is consumed by at
   *  most one "" change and cleared on the next focus change. */
  dropField(): void {
    this.field = null;
  }
}
