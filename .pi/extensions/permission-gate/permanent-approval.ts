import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import {
  Container,
  Input,
  Spacer,
  Text,
  getKeybindings,
  truncateToWidth,
  type Focusable,
  type TUI,
} from "@earendil-works/pi-tui";

export interface PermanentApproval {
  /** The edited allowlist prefix (the writer adds its word boundary). */
  prefix: string;
  /** false = current repo only; true = every repo. */
  global: boolean;
}

/**
 * Modal for choosing a permanent allowlist prefix. Tab changes the scope
 * checkbox without leaving the text input; Enter saves and runs the original
 * command, while Escape cancels without executing it.
 */
export class PermanentApprovalComponent extends Container implements Focusable {
  private readonly input: Input;
  private readonly scopeText: Text;
  private readonly errorText: Text;
  private readonly tui: TUI;
  private readonly theme: Theme;
  private readonly done: (result: PermanentApproval | null) => void;
  private global = false;
  private finished = false;
  private _focused = false;

  constructor(
    tui: TUI,
    theme: Theme,
    command: string,
    done: (result: PermanentApproval | null) => void,
  ) {
    super();
    this.tui = tui;
    this.theme = theme;
    this.done = done;

    this.addChild(
      new Text(theme.fg("accent", "Save command prefix permanently"), 1, 0),
    );
    this.addChild(new Spacer(1));
    this.input = new Input({ prompt: "> " });
    this.input.setValue(command);
    this.input.focused = true;
    this.addChild(this.input);
    this.addChild(new Spacer(1));
    this.scopeText = new Text(this.scopeLabel(), 1, 0);
    this.addChild(this.scopeText);
    this.errorText = new Text("", 1, 0);
    this.addChild(this.errorText);
    this.addChild(new Spacer(1));
    this.addChild(
      new Text(
        theme.fg(
          "dim",
          "Enter save & run  ·  Tab toggle project/global  ·  Esc cancel",
        ),
        1,
        0,
      ),
    );
  }

  get focused(): boolean {
    return this._focused;
  }

  set focused(value: boolean) {
    this._focused = value;
    this.input.focused = value;
  }

  private scopeLabel(): string {
    return this.global
      ? "[x] Apply globally (all projects)"
      : "[ ] Apply globally (unchecked = this project only)";
  }

  private finish(result: PermanentApproval | null): void {
    if (this.finished) return;
    this.finished = true;
    this.done(result);
  }

  handleInput(data: string): void {
    const kb = getKeybindings();
    if (kb.matches(data, "tui.select.cancel")) {
      this.finish(null);
      return;
    }
    if (kb.matches(data, "tui.input.tab") || data === "\t") {
      this.global = !this.global;
      this.scopeText.setText(this.theme.fg("accent", this.scopeLabel()));
      this.errorText.setText("");
      this.tui.requestRender();
      return;
    }
    if (
      kb.matches(data, "tui.input.submit") ||
      kb.matches(data, "tui.select.confirm") ||
      data === "\n" ||
      data === "\r"
    ) {
      const prefix = this.input.getValue();
      if (prefix.trim() === "") {
        this.errorText.setText(
          this.theme.fg("warning", "Prefix cannot be empty."),
        );
        this.tui.requestRender();
        return;
      }
      this.finish({ prefix, global: this.global });
      return;
    }
    this.input.handleInput(data);
    this.tui.requestRender();
  }

  render(width: number): string[] {
    const innerWidth = Math.max(1, width - 2);
    const border = (text: string) => this.theme.fg("dim", text);
    const row = (text: string) =>
      `${border("│")}${truncateToWidth(text, innerWidth, "…", true)}${border("│")}`;
    const body = super.render(innerWidth).map(row);
    return [
      border(`╭${"─".repeat(innerWidth)}╮`),
      ...body,
      border(`╰${"─".repeat(innerWidth)}╯`),
    ];
  }

  invalidate(): void {
    super.invalidate();
  }

  dispose(): void {}
}

/**
 * Ask for a permanent prefix. TUI uses the editable modal; other dialog-capable
 * modes get the equivalent two-step input/scope prompts.
 */
export async function promptPermanentApproval(
  ctx: ExtensionContext,
  command: string,
): Promise<PermanentApproval | null> {
  if (typeof ctx.ui.custom === "function") {
    try {
      const result = await ctx.ui.custom<PermanentApproval | null>(
        (tui, theme, _keybindings, done) =>
          new PermanentApprovalComponent(tui, theme, command, done),
        { overlay: true },
      );
      if (result === null) return null;
      if (result !== undefined) return result;
      // RPC hosts can resolve undefined when custom surfaces are unsupported.
      // Fall through to the input/select prompts in that case.
    } catch {
      return null;
    }
  }

  if (typeof ctx.ui.input !== "function" || typeof ctx.ui.select !== "function")
    return null;
  try {
    const prefix = await ctx.ui.input("Permanent command prefix", command);
    if (prefix === null || prefix === undefined) return null;
    if (prefix.trim() === "") return null;
    const scope = await ctx.ui.select("Permanent approval scope", [
      "Current project only",
      "Every project",
    ]);
    if (scope !== "Current project only" && scope !== "Every project")
      return null;
    return { prefix, global: scope === "Every project" };
  } catch {
    return null;
  }
}
