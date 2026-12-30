import { describe, expect, it } from "vitest";
import { createOwnerControls, THINKING_LEVELS } from "./owner-controls.ts";

function fakePi() {
  const models = [
    { provider: "llamacpp", id: "Qwen-Alt", name: "Qwen Alt" },
    { provider: "llamacpp", id: "Qwen-Fast", name: "Qwen Fast" },
  ];
  const pi: Record<string, any> = {
    _activeTools: ["read", "bash"],
    setModel: async (m: any) => (m && m.provider ? true : false),
    getThinkingLevel: () => "medium",
    setThinkingLevel: (level: string) => {
      pi._thinking = level;
    },
    getActiveTools: () => pi._activeTools,
    getAllTools: () =>
      ["read", "bash", "edit", "write"].map((name) => ({ name })),
    setActiveTools: (names: string[]) => {
      pi._activeTools = names;
    },
    setSessionName: (name: string) => {
      pi._name = name;
    },
    getCommands: () => [
      { name: "myext", description: "x", source: "extension" },
    ],
  };
  const ctx: Record<string, any> = {
    isIdle: () => true,
    abort: () => {},
    compact: () => {},
    shutdown: () => {},
    getContextUsage: () => ({ tokens: 100, contextWindow: 1000, percent: 10 }),
    modelRegistry: { getAvailable: () => models },
    model: { provider: "llamacpp", id: "Qwen-Alt" },
    cwd: "/x",
  };
  return { pi, ctx, models };
}

describe("owner controls", () => {
  it("lists models with the current highlighted", async () => {
    const { pi, ctx } = fakePi();
    const oc = createOwnerControls(
      () => pi as never,
      () => ctx as any,
    );
    const { models, current } = await oc.listModels();
    expect(models).toHaveLength(2);
    expect(current).toMatchObject({ provider: "llamacpp", id: "Qwen-Alt" });
  });

  it("setModel resolves an available model and rejects unknown ones", async () => {
    const { pi, ctx } = fakePi();
    const oc = createOwnerControls(
      () => pi as never,
      () => ctx as any,
    );
    await expect(oc.setModel("llamacpp", "Qwen-Fast")).resolves.toMatchObject({
      ok: true,
    });
    await expect(oc.setModel("nope", "nope")).rejects.toThrow(
      /not in the available list/,
    );
  });

  it("get/set thinking level with validation", () => {
    const { pi, ctx } = fakePi();
    const oc = createOwnerControls(
      () => pi as never,
      () => ctx as any,
    );
    expect(oc.getThinking()).toMatchObject({ level: "medium" });
    expect(oc.getThinking().levels).toEqual([...THINKING_LEVELS]);
    expect(oc.setThinking("low")).toMatchObject({ level: "low" });
    expect(() => oc.setThinking("bogus")).toThrow(
      /thinking level must be one of/,
    );
  });

  it("get/set tools with validation against the tool set", () => {
    const { pi, ctx } = fakePi();
    const oc = createOwnerControls(
      () => pi as never,
      () => ctx as any,
    );
    expect(oc.getTools()).toMatchObject({ active: ["read", "bash"] });
    expect(oc.setTools(["read", "edit"])).toMatchObject({
      active: ["read", "edit"],
    });
    expect(() => oc.setTools(["nope"])).toThrow(/unknown tool/);
  });

  it("rename, compact, stop, usage, isIdle", () => {
    const { pi, ctx } = fakePi();
    const oc = createOwnerControls(
      () => pi as never,
      () => ctx as any,
    );
    expect(oc.rename("my session")).toEqual({ ok: true });
    expect(pi._name).toBe("my session");
    oc.compact();
    oc.stop();
    expect(oc.usage()).toMatchObject({ tokens: 100, percent: 10 });
    expect(oc.isIdle()).toBe(true);
  });

  it("commands() merges runtime + builtin palette", () => {
    const { pi, ctx } = fakePi();
    const oc = createOwnerControls(
      () => pi as never,
      () => ctx as any,
    );
    const palette = oc.commands();
    const names = new Set(palette.map((p) => p.name));
    expect(names.has("myext")).toBe(true);
    const bnew = palette.find((p) => p.name === "new")!;
    expect(bnew.drivable).toBe("terminal");
    expect(palette.find((p) => p.name === "myext")!.drivable).toBe("control");
  });

  it("throws a clear error when the session is not ready (no ctx)", async () => {
    const { pi } = fakePi();
    const oc = createOwnerControls(
      () => pi as never,
      () => null,
    );
    await expect(oc.listModels()).rejects.toThrow(/session not ready/);
    expect(() => oc.stop()).toThrow(/session not ready/);
    // isIdle/usage degrade gracefully instead of throwing
    expect(oc.isIdle()).toBe(true);
    expect(oc.usage()).toBeNull();
  });

  it("throws a clear error when detached (no current pi facade)", async () => {
    const { ctx } = fakePi();
    const oc = createOwnerControls(
      () => null,
      () => ctx as any,
    );
    await expect(oc.setModel("llamacpp", "Qwen-Alt")).rejects.toThrow(
      /session not ready/,
    );
    expect(() => oc.getThinking()).toThrow(/session not ready/);
    // ctx-backed controls still work with a live ctx; commands() degrades
    expect(oc.compact()).toEqual({ ok: true });
    expect(oc.commands().length).toBeGreaterThan(0);
  });
});
