import { describe, expect, it, vi } from "vitest";
import { BashModeEditor } from "./editor.ts";

describe("bash history navigation invalidation", () => {
  it("does not apply a pending history item over a newer draft", async () => {
    let resolveRead!: (entries: string[]) => void;
    const editor = Object.create(BashModeEditor.prototype) as any;
    let draft = "ec";
    editor.optionsRef = {
      getHistoryEntries: vi.fn(
        () =>
          new Promise<string[]>((resolve) => {
            resolveRead = resolve;
          }),
      ),
      onNotify: vi.fn(),
    };
    editor.shellHistoryIndex = -1;
    editor.shellHistoryItems = [];
    editor.shellHistoryDraft = "";
    editor.shellHistoryNavigation = null;
    editor.shellHistoryQueuedDirection = null;
    editor.shellHistoryQueuedGeneration = 0;
    editor.shellHistoryGeneration = 0;
    editor.getExpandedText = () => draft;
    editor.setText = (text: string) => {
      draft = text;
    };
    editor.clearGhostSuggestion = vi.fn();
    editor.scheduleGhostUpdate = vi.fn();

    editor.navigateShellHistory(-1);
    const pending = editor.shellHistoryNavigation as Promise<void>;
    draft = "ecx";
    editor.shellHistoryGeneration++;
    resolveRead(["echo old"]);
    await pending;

    expect(draft).toBe("ecx");
  });
});
