/**
 * Dialog stack for the TUI workflow editor (workflow-editor.ts): the
 * in-surface confirm / prompt / picker (SelectList) management.
 *
 * No ctx.ui.select/confirm/input calls happen while the surface is open
 * (the host would swap editorContainer and destroy it) — so menus,
 * prompts, and the delete confirm live inside the surface, stacked one
 * at a time with absolute input priority: prompt > confirm > menu.
 *
 * The stack owns its three states (MenuState / PromptState /
 * ConfirmState) and the widgets behind them; the editor delegates and
 * reads the states back (its menu/prompt/confirm accessors point at
 * them). It never imports the editor class — the editor passes a
 * Palette, a menu-height computation, and an onChange (requestRender)
 * callback, and the selection callbacks.
 */

import { Input, SelectList, type SelectItem } from "@earendil-works/pi-tui";
import { isEnter, isEscape, keyChar } from "./workflow-editor-keys.js";
import {
  sanitizeRender,
  selectListTheme,
  type Palette,
} from "./workflow-editor-render.js";

export interface MenuState {
  list: SelectList;
  title: string;
  /** Where focus returns when the menu closes without a selection. */
  returnFocus: string | null; // row id or null (list)
}

export interface PromptState {
  comp: Input;
  title: string;
  onDone: (value: string | null) => void;
}

export interface ConfirmState {
  title: string;
  onYes: () => void;
}

export class DialogStack {
  menu: MenuState | null = null;
  prompt: PromptState | null = null;
  confirm: ConfirmState | null = null;

  constructor(
    private readonly palette: Palette,
    private readonly menuHeight: () => number,
    private readonly onChange: () => void,
  ) {}

  /** Open a picker menu from a list of string options (values stay raw;
   *  labels are render-sanitized — agent names are catalog-derived,
   *  Security-M1). */
  openMenu(
    title: string,
    options: string[],
    returnFocus: string | null,
    onSelect: (value: string) => void,
    onCancel: () => void,
  ): void {
    const items: SelectItem[] = options.map((o) => ({
      value: o,
      // Render-side sanitization (Security-M1): agent names are
      // catalog-derived (a project agent file name is untrusted
      // input) — the VALUE stays raw for applyText.
      label: sanitizeRender(o),
    }));
    this.openSelectList(title, items, returnFocus, onSelect, onCancel);
  }

  /** Open a picker menu from pre-built items (the template phase). */
  openSelectList(
    title: string,
    items: SelectItem[],
    returnFocus: string | null,
    onSelect: (value: string) => void,
    onCancel: () => void,
  ): void {
    const list = new SelectList(
      items,
      Math.max(1, this.menuHeight()),
      selectListTheme(this.palette),
    );
    list.onSelect = (item: SelectItem) => {
      this.menu = null;
      onSelect(item.value);
      this.onChange();
    };
    list.onCancel = () => {
      this.menu = null;
      onCancel();
    };
    this.menu = { list, title, returnFocus };
    this.onChange();
  }

  openPrompt(
    title: string,
    placeholder: string,
    onDone: (value: string | null) => void,
  ): void {
    const comp = new Input({ prompt: title, placeholder });
    comp.onSubmit = (v: string) => {
      this.prompt = null;
      onDone(v);
      this.onChange();
    };
    comp.onEscape = () => {
      this.prompt = null;
      onDone(null);
      this.onChange();
    };
    comp.focused = true;
    this.prompt = { comp, title, onDone };
    this.onChange();
  }

  openConfirm(title: string, onYes: () => void): void {
    this.confirm = { title, onYes };
    this.onChange();
  }

  /** Feed a key to the topmost open dialog. Returns true when a dialog
   *  was open and consumed the key (dialogs have absolute input
   *  priority). */
  consumeInput(data: string): boolean {
    if (this.prompt) {
      this.prompt.comp.handleInput(data);
      return true;
    }
    if (this.confirm) {
      const c = keyChar(data);
      if (isEnter(data) || c === "y") {
        const onYes = this.confirm.onYes;
        this.confirm = null;
        onYes();
      } else if (isEscape(data) || c === "n") {
        this.confirm = null;
        this.onChange();
      }
      return true;
    }
    if (this.menu) {
      this.menu.list.handleInput(data);
      return true;
    }
    return false;
  }

  /** Drop all open dialogs (the surface is closing). */
  clear(): void {
    this.menu = null;
    this.prompt = null;
    this.confirm = null;
  }
}
