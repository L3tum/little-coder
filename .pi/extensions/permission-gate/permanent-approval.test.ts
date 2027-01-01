import { describe, expect, it, vi } from "vitest";
import {
  PermanentApprovalComponent,
  promptPermanentApproval,
} from "./permanent-approval.ts";

const theme = { fg: (_role: string, text: string) => text } as any;
const tui = { requestRender: vi.fn() } as any;

describe("permanent dangerous-command approval", () => {
  it("edits the prefix and toggles global scope with Tab", () => {
    const done = vi.fn();
    const component = new PermanentApprovalComponent(
      tui,
      theme,
      "rm -rf ./data",
      done,
    );
    component.focused = true;
    expect(component.render(100).join("\n")).toContain(
      "Save command prefix permanently",
    );
    (component as any).input.setValue("rm -rf ./data && echo done");
    component.handleInput("\t");
    expect(component.render(100).join("\n")).toContain("[x] Apply globally");
    component.handleInput("\r");
    expect(done).toHaveBeenCalledWith({
      prefix: "rm -rf ./data && echo done",
      global: true,
    });
  });

  it("rejects an empty prefix and can be cancelled", () => {
    const done = vi.fn();
    const component = new PermanentApprovalComponent(
      tui,
      theme,
      "rm -rf ./data",
      done,
    );
    (component as any).input.setValue("   ");
    component.handleInput("\r");
    expect(done).not.toHaveBeenCalled();
    component.handleInput("\x1b");
    expect(done).toHaveBeenCalledWith(null);
  });

  it("provides a project/global fallback outside the TUI", async () => {
    const ctx: any = {
      ui: {
        input: vi.fn().mockResolvedValue("rm -rf ./data && echo done"),
        select: vi.fn().mockResolvedValue("Every project"),
      },
    };
    await expect(
      promptPermanentApproval(ctx, "rm -rf ./data"),
    ).resolves.toEqual({
      prefix: "rm -rf ./data && echo done",
      global: true,
    });
  });

  it("cancels the fallback without saving when the scope prompt is dismissed", async () => {
    const ctx: any = {
      ui: {
        input: vi.fn().mockResolvedValue("rm -rf ./data"),
        select: vi.fn().mockResolvedValue(undefined),
      },
    };
    await expect(
      promptPermanentApproval(ctx, "rm -rf ./data"),
    ).resolves.toBeNull();
  });

  it("falls back to input/select when custom UI returns undefined (RPC)", async () => {
    const ctx: any = {
      ui: {
        custom: vi.fn().mockResolvedValue(undefined),
        input: vi.fn().mockResolvedValue("rm -rf ./data && echo done"),
        select: vi.fn().mockResolvedValue("Every project"),
      },
    };
    await expect(
      promptPermanentApproval(ctx, "rm -rf ./data"),
    ).resolves.toEqual({
      prefix: "rm -rf ./data && echo done",
      global: true,
    });
    expect(ctx.ui.custom).toHaveBeenCalledTimes(1);
    expect(ctx.ui.input).toHaveBeenCalledWith(
      "Permanent command prefix",
      "rm -rf ./data",
    );
    expect(ctx.ui.select).toHaveBeenCalledWith("Permanent approval scope", [
      "Current project only",
      "Every project",
    ]);
  });

  it("keeps explicit null from custom UI as cancellation without fallback", async () => {
    const ctx: any = {
      ui: {
        custom: vi.fn().mockResolvedValue(null),
        input: vi.fn(),
        select: vi.fn(),
      },
    };
    await expect(
      promptPermanentApproval(ctx, "rm -rf ./data"),
    ).resolves.toBeNull();
    expect(ctx.ui.input).not.toHaveBeenCalled();
    expect(ctx.ui.select).not.toHaveBeenCalled();
  });

  it("returns the custom modal's saved approval without fallback", async () => {
    const approval = { prefix: "mkdir -p ./data", global: false };
    const ctx: any = {
      ui: {
        custom: vi.fn().mockResolvedValue(approval),
        input: vi.fn(),
        select: vi.fn(),
      },
    };
    await expect(
      promptPermanentApproval(ctx, "mkdir -p ./data"),
    ).resolves.toEqual(approval);
    expect(ctx.ui.input).not.toHaveBeenCalled();
    expect(ctx.ui.select).not.toHaveBeenCalled();
  });

  it.each([[null], [undefined]])(
    "cancels fallback input when it returns %s",
    async (value) => {
      const ctx: any = {
        ui: {
          custom: vi.fn().mockResolvedValue(undefined),
          input: vi.fn().mockResolvedValue(value),
          select: vi.fn(),
        },
      };
      await expect(
        promptPermanentApproval(ctx, "rm -rf ./data"),
      ).resolves.toBeNull();
      expect(ctx.ui.select).not.toHaveBeenCalled();
    },
  );
});
