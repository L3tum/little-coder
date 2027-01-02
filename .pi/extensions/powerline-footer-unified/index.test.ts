import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { PowerlineCtx, PowerlineState } from "./state.ts";

const h = vi.hoisted(() => ({
  state: undefined as any,
  layoutDeps: undefined as any,
  hooksDeps: undefined as any,
  editorSetupDeps: undefined as any,
  stashDeps: undefined as any,
  fixedEditorDeps: undefined as any,
  useRealEditorSetup: false,
  renderers: undefined as any,
  installFooterStatusRepaintHook: vi.fn(),
  computeResponsiveLayout: vi.fn(),
  readSettings: vi.fn(),
  readPersistedStashHistory: vi.fn(),
  detectCustomCompactionEnabled: vi.fn(),
  getGitStatus: vi.fn(),
  readCoreContextUsage: vi.fn(),
  readDangerousCall: vi.fn(),
  controllers: {} as any,
}));

vi.mock("./gather.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./gather.ts")>();
  return {
    ...actual,
    readSettings: h.readSettings,
    readPersistedStashHistory: h.readPersistedStashHistory,
    detectCustomCompactionEnabled: h.detectCustomCompactionEnabled,
  };
});

vi.mock("./layout.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./layout.ts")>();
  return {
    ...actual,
    createLineRenderers: (state: PowerlineState, deps: any) => {
      h.state = state;
      h.layoutDeps = deps;
      h.renderers = actual.createLineRenderers(state, deps);
      return h.renderers;
    },
    computeResponsiveLayout: h.computeResponsiveLayout,
  };
});

vi.mock("./hooks.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./hooks.ts")>();
  return {
    ...actual,
    createEventHooks: (deps: any) => {
      h.hooksDeps = deps;
      return actual.createEventHooks(deps);
    },
  };
});

vi.mock("./shortcuts-config.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./shortcuts-config.ts")>();
  return {
    ...actual,
    resolveShortcutConfig: vi.fn(() => ({ ...actual.DEFAULT_SHORTCUTS })),
  };
});

vi.mock("./editor-setup.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./editor-setup.ts")>();
  return {
    ...actual,
    createEditorSetup: vi.fn((state: PowerlineState, deps: any) => {
      h.editorSetupDeps = deps;
      if (h.useRealEditorSetup) {
        h.controllers.editorSetup = actual.createEditorSetup(state, deps);
      }
      return h.controllers.editorSetup;
    }),
  };
});
vi.mock("./welcome-setup.ts", () => ({
  createWelcomeSetup: vi.fn(() => h.controllers.welcome),
}));
vi.mock("./fixed-editor-controller.ts", () => ({
  createFixedEditorController: vi.fn((_state: PowerlineState, deps: any) => {
    h.fixedEditorDeps = deps;
    return h.controllers.fixedEditor;
  }),
}));
vi.mock("./bash-controller.ts", () => ({
  createBashController: vi.fn(() => h.controllers.bash),
  getShellCwd: vi.fn(() => "/tmp"),
  getShellPath: vi.fn(() => "/bin/sh"),
}));
vi.mock("./openai-usage.ts", () => ({
  createOpenAIUsageController: vi.fn(() => h.controllers.openai),
}));
vi.mock("./stash.ts", () => ({
  createStashController: vi.fn((_state: PowerlineState, deps: any) => {
    h.stashDeps = deps;
    return h.controllers.stash;
  }),
}));
vi.mock("./chat-jump.ts", () => ({
  createChatJumpController: vi.fn(() => h.controllers.chatJump),
}));
vi.mock("./footer-repaint.ts", () => ({
  installFooterStatusRepaintHook: h.installFooterStatusRepaintHook,
  runFooterStatusRepaintRestore: vi.fn(),
}));

vi.mock("./bash-mode/completion.ts", () => ({
  BashCompletionEngine: class {
    getGhostSuggestion = vi.fn();
  },
}));
vi.mock("./bash-mode/transcript.ts", () => ({
  BashTranscriptStore: class {
    clear = vi.fn();
    getSnapshot = vi.fn(() => ({ commands: [], truncatedCommands: 0 }));
  },
}));

vi.mock("./working-vibes.ts", () => ({
  initVibeManager: vi.fn(),
  onVibeAgentEnd: vi.fn(),
  onVibeAgentStart: vi.fn(),
  onVibeBeforeAgentStart: vi.fn(),
  onVibeToolCall: vi.fn(),
  generateVibesBatch: vi.fn(),
  getVibeFileCount: vi.fn(),
  getVibeMode: vi.fn(),
  getVibeModel: vi.fn(),
  getVibeTheme: vi.fn(),
  hasVibeFile: vi.fn(),
  setVibeMode: vi.fn(),
  setVibeModel: vi.fn(),
  setVibeTheme: vi.fn(),
}));

vi.mock("./git-status.ts", () => ({
  getGitStatus: h.getGitStatus,
  invalidateGitBranch: vi.fn(),
  invalidateGitStatus: vi.fn(),
}));
vi.mock("./context-usage.ts", () => ({
  readCoreContextUsage: h.readCoreContextUsage,
}));
vi.mock("../_shared/dangerous-calls.mjs", () => ({
  readDangerousCall: h.readDangerousCall,
}));

import powerlineFooter from "./index.ts";

type Handler = (event: any, ctx: any) => Promise<unknown> | unknown;

function makeControllers() {
  h.controllers.editorSetup = { setup: vi.fn() };
  h.controllers.welcome = {
    setupHeader: vi.fn(),
    setupOverlay: vi.fn(),
    dismiss: vi.fn(),
    scheduleDismiss: vi.fn(),
  };
  h.controllers.fixedEditor = {
    teardown: vi.fn(),
    install: vi.fn(),
  };
  h.controllers.bash = {
    setBashModeActive: vi.fn(),
    ensureBashSession: vi.fn(),
    runShellCommand: vi.fn(),
    getShellHistoryEntries: vi.fn(() => []),
  };
  h.controllers.openai = {
    refresh: vi.fn(async () => {}),
    startTimer: vi.fn(),
    stop: vi.fn(),
  };
  h.controllers.stash = {
    copyTextToClipboard: vi.fn(),
    openStashHistory: vi.fn(),
    stashOrRestoreEditorText: vi.fn(),
    getEditorTextForClipboard: vi.fn(() => ""),
    runPowerlineShortcut: vi.fn(),
  };
  h.controllers.chatJump = {
    jumpChatToBottom: vi.fn(),
    jumpToChatMessage: vi.fn(),
    followSubmittedEditorToBottom: vi.fn(),
  };
}

function makeContext(sessionId = "session-a", hasUI = false): PowerlineCtx {
  const branch: unknown[] = [];
  return {
    cwd: "/repo/powerline-index-test",
    hasUI,
    thinkingLevel: "high",
    model: {
      id: "test-model",
      provider: "openai",
      contextWindow: 100_000,
    },
    modelRegistry: { isUsingOAuth: () => false },
    sessionManager: {
      getSessionId: () => sessionId,
      getBranch: () => branch,
    },
    ui: {
      setStatus: vi.fn(),
      notify: vi.fn(),
      setEditorComponent: vi.fn(),
      setFooter: vi.fn(),
      setHeader: vi.fn(),
      setWidget: vi.fn(),
      onTerminalInput: vi.fn(() => vi.fn()),
      getEditorText: vi.fn(() => ""),
      setEditorText: vi.fn(),
    },
  } as unknown as PowerlineCtx;
}

describe("powerline composition root", () => {
  let handlers: Map<string, Handler[]>;
  let commands: Map<string, any>;
  let shortcuts: Array<{ key: string; options: any }>;
  let pi: ExtensionAPI;

  async function fire(
    event: string,
    eventData: any = {},
    ctx: PowerlineCtx = makeContext(),
  ): Promise<void> {
    for (const handler of handlers.get(event) ?? []) {
      await handler(eventData, ctx);
    }
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    makeControllers();
    h.state = undefined;
    h.layoutDeps = undefined;
    h.hooksDeps = undefined;
    h.editorSetupDeps = undefined;
    h.stashDeps = undefined;
    h.fixedEditorDeps = undefined;
    h.useRealEditorSetup = false;
    h.renderers = undefined;
    h.readSettings.mockReturnValue({
      powerline: { preset: "default" },
      showLastPrompt: false,
    });
    h.readPersistedStashHistory.mockReturnValue([]);
    h.detectCustomCompactionEnabled.mockReturnValue(false);
    h.getGitStatus.mockReturnValue(null);
    h.readCoreContextUsage.mockReturnValue(null);
    h.readDangerousCall.mockReturnValue(null);
    h.computeResponsiveLayout.mockImplementation(
      (_ctx: any, _preset: any, width: number) => ({
        topContent: `top:${width}`,
        secondaryContent: `secondary:${width}`,
      }),
    );
    handlers = new Map();
    commands = new Map();
    shortcuts = [];
    pi = {
      on: vi.fn((event: string, handler: Handler) => {
        const list = handlers.get(event) ?? [];
        list.push(handler);
        handlers.set(event, list);
      }),
      registerCommand: vi.fn((name: string, options: any) => {
        commands.set(name, options);
      }),
      registerShortcut: vi.fn((key: string, options: any) => {
        shortcuts.push({ key, options });
      }),
    } as unknown as ExtensionAPI;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function install(): void {
    powerlineFooter(pi);
    expect(h.state).toBeDefined();
    expect(h.layoutDeps).toBeDefined();
    expect(h.hooksDeps).toBeDefined();
  }

  it("smoke-registers hooks, commands, and shortcuts against mocked Pi", () => {
    expect(() => install()).not.toThrow();

    expect(handlers.has("session_start")).toBe(true);
    expect(handlers.has("session_shutdown")).toBe(true);
    expect(handlers.has("message_end")).toBe(true);
    expect(commands.has("powerline")).toBe(true);
    expect(commands.has("stash-history")).toBe(true);
    expect(commands.has("bash-mode")).toBe(true);
    expect(commands.has("bash-reset")).toBe(true);
    expect(commands.has("vibe")).toBe(true);
    expect(shortcuts.length).toBeGreaterThan(0);
  });

  it("reuses a same-width layout until invalidated, then recomputes", async () => {
    install();
    const ctx = makeContext();
    await fire("session_start", { reason: "startup" }, ctx);

    const first = h.layoutDeps.getResponsiveLayout(80, {});
    const second = h.layoutDeps.getResponsiveLayout(80, {});
    expect(first).toEqual({
      topContent: "top:80",
      secondaryContent: "secondary:80",
    });
    expect(second).toBe(first);
    expect(h.computeResponsiveLayout).toHaveBeenCalledTimes(1);

    h.layoutDeps.resetLayoutCache();
    const recomputed = h.layoutDeps.getResponsiveLayout(80, {});
    expect(recomputed).toEqual({
      topContent: "top:80",
      secondaryContent: "secondary:80",
    });
    expect(h.computeResponsiveLayout).toHaveBeenCalledTimes(2);

    h.layoutDeps.getResponsiveLayout(120, {});
    expect(h.computeResponsiveLayout).toHaveBeenCalledTimes(3);
  });

  it("runs real editor and footer setup through session_start", async () => {
    h.useRealEditorSetup = true;
    install();
    const ctx = makeContext("session-a", true);
    await fire("session_start", { reason: "startup" }, ctx);

    expect(ctx.ui.setEditorComponent).toHaveBeenCalled();
    expect(ctx.ui.setFooter).toHaveBeenCalled();
    const footerFactory = (ctx.ui.setFooter as any).mock.calls.at(-1)![0];
    const unsubscribe = vi.fn();
    const footerData = {
      onBranchChange: vi.fn(() => unsubscribe),
    } as any;
    const tui = { requestRender: vi.fn() } as any;
    const component = footerFactory(tui, {}, footerData);

    expect(h.state.footerDataRef).toBe(footerData);
    expect(h.state.tuiRef).toBe(tui);
    expect(h.installFooterStatusRepaintHook).toHaveBeenCalledWith(
      h.state,
      footerData,
      expect.any(Function),
    );
    expect(footerData.onBranchChange).toHaveBeenCalled();
    component.invalidate();
    expect(h.state.layoutDirty).toBe(true);
    component.dispose();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it("installs and renders the composed footer widgets", async () => {
    install();
    const ctx = makeContext();
    await fire("session_start", { reason: "startup" }, ctx);
    const setWidget = vi.fn();
    const widgetCtx = {
      ...ctx,
      ui: { ...ctx.ui, setWidget },
    } as unknown as PowerlineCtx;

    h.editorSetupDeps.renderers.installPowerlineWidgets(widgetCtx);
    expect(setWidget).toHaveBeenCalledTimes(5);
    const factories = new Map<string, (...args: any[]) => any>();
    for (const [name, factory] of setWidget.mock.calls) {
      factories.set(name, factory);
    }
    expect([...factories.keys()].sort()).toEqual(
      [
        "powerline-status",
        "powerline-top",
        "powerline-secondary",
        "powerline-bash-transcript",
        "powerline-last-prompt",
      ].sort(),
    );

    const theme = { fg: (_key: string, text: string) => text } as any;
    const top = factories.get("powerline-top")!({}, theme);
    const secondary = factories.get("powerline-secondary")!({}, theme);
    expect(top.render(80)).toEqual(["top:80"]);
    expect(secondary.render(80)).toEqual(["secondary:80"]);
    top.invalidate();
    expect(h.state.lastLayoutResult).toBeNull();
    expect(h.state.layoutDirty).toBe(true);

    h.state.footerDataRef = {
      getExtensionStatuses: () => new Map([["gate", "[warn] ready"]]),
    } as any;
    const status = factories.get("powerline-status")!();
    expect(status.render(80)).toEqual([" [warn] ready"]);
    status.invalidate();
    expect(h.state.layoutDirty).toBe(true);

    h.state.showLastPrompt = true;
    h.state.lastUserPrompt = "  hello   world  ";
    const lastPrompt = factories.get("powerline-last-prompt")!();
    expect(lastPrompt.render(80)[0]).toContain("hello world");

    h.state.bashModeActive = true;
    h.state.bashTranscript.getSnapshot.mockReturnValue({
      commands: [{ command: "echo hello", output: ["done"], exitCode: 0 }],
      truncatedCommands: 2,
    });
    const bash = factories.get("powerline-bash-transcript")!({}, theme);
    const bashLines = bash.render(80).join("\n");
    expect(bashLines).toContain("2 earlier commands truncated");
    expect(bashLines).toContain("echo hello");
    expect(bashLines).toContain("done");
  });

  it("wires controller callbacks and welcome dismissal through the root", async () => {
    install();
    const ctx = makeContext();
    await fire("session_start", { reason: "startup" }, ctx);

    h.stashDeps.jumpChatToBottom(ctx);
    expect(h.controllers.chatJump.jumpChatToBottom).toHaveBeenCalledWith(ctx);
    h.stashDeps.jumpToChatMessage(ctx, "user", "next");
    expect(h.controllers.chatJump.jumpToChatMessage).toHaveBeenCalledWith(
      ctx,
      "user",
      "next",
    );
    h.stashDeps.setBashModeActive(true, ctx);
    expect(h.controllers.bash.setBashModeActive).toHaveBeenCalledWith(
      true,
      ctx,
    );

    h.fixedEditorDeps.copyTextToClipboard(ctx, "editor text", "Copied");
    expect(h.controllers.stash.copyTextToClipboard).toHaveBeenCalledWith(
      ctx,
      "editor text",
      "Copied",
    );

    const footerData = {} as any;
    h.editorSetupDeps.footerRepaint.install(footerData);
    expect(h.installFooterStatusRepaintHook).toHaveBeenCalledWith(
      h.state,
      footerData,
      expect.any(Function),
    );

    h.hooksDeps.welcomeDismissScheduler.schedule(ctx);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.controllers.welcome.dismiss).toHaveBeenCalledWith(ctx);
  });

  it("coalesces composition-root renders and cancels them on shutdown", async () => {
    install();
    const ctx = makeContext();
    await fire("session_start", { reason: "startup" }, ctx);
    const requestRender = vi.fn();
    h.state.tuiRef = { requestRender };
    h.state.lastEditorInputAt = 0;

    h.hooksDeps.requestStatusRender();
    h.hooksDeps.requestStatusRender();
    expect(requestRender).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(32);
    expect(requestRender).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(requestRender).toHaveBeenCalledTimes(1);

    h.hooksDeps.requestStatusRender();
    await fire("session_shutdown", {}, ctx);
    await vi.advanceTimersByTimeAsync(1000);
    expect(requestRender).toHaveBeenCalledTimes(1);
  });

  it("forces an immediate render without waiting for the typing debounce", async () => {
    install();
    const ctx = makeContext();
    await fire("session_start", { reason: "startup" }, ctx);
    const requestRender = vi.fn();
    h.state.tuiRef = { requestRender };
    h.state.lastEditorInputAt = Date.now();

    h.hooksDeps.requestImmediateStatusRender({ deferDuringTyping: false });
    expect(h.state.forceNextLayoutRecompute).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(requestRender).toHaveBeenCalledTimes(1);
  });

  it("defers an immediate render while typing and flushes after the debounce", async () => {
    install();
    const ctx = makeContext();
    await fire("session_start", { reason: "startup" }, ctx);
    const requestRender = vi.fn();
    h.state.tuiRef = { requestRender };
    h.state.lastEditorInputAt = Date.now();

    h.hooksDeps.requestImmediateStatusRender();
    expect(h.state.forceNextLayoutRecompute).toBe(false);
    await vi.advanceTimersByTimeAsync(149);
    expect(requestRender).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(requestRender).toHaveBeenCalledTimes(1);
  });

  it("toggles Powerline off and on with complete resource cleanup", async () => {
    install();
    const ctx = makeContext("session-a", true);
    await fire("session_start", { reason: "startup" }, ctx);
    const disposeBash = vi.fn();
    const restoreRepaint = vi.fn();
    const unsubscribeInput = vi.fn();
    const dismissOverlay = vi.fn();
    h.state.bashSession = { dispose: disposeBash } as any;
    h.state.restoreFooterStatusRepaintHook = restoreRepaint;
    h.state.stashShortcutInputUnsubscribe = unsubscribeInput;
    h.state.dismissWelcomeOverlay = dismissOverlay;
    h.state.footerDataRef = {} as any;
    h.state.tuiRef = { requestRender: vi.fn() } as any;
    h.state.currentEditor = {} as any;

    const toggle = commands.get("powerline")!.handler;
    await toggle("", ctx);

    expect(h.state.enabled).toBe(false);
    expect(h.state.bashSession).toBeNull();
    expect(h.state.footerDataRef).toBeNull();
    expect(h.state.tuiRef).toBeNull();
    expect(h.state.currentEditor).toBeNull();
    expect(h.state.restoreFooterStatusRepaintHook).toBeNull();
    expect(h.state.stashShortcutInputUnsubscribe).toBeNull();
    expect(h.state.dismissWelcomeOverlay).toBeNull();
    expect(disposeBash).toHaveBeenCalledTimes(1);
    expect(restoreRepaint).toHaveBeenCalledTimes(1);
    expect(unsubscribeInput).toHaveBeenCalledTimes(1);
    expect(dismissOverlay).toHaveBeenCalledTimes(1);
    expect(h.controllers.fixedEditor.teardown).toHaveBeenCalled();
    expect(ctx.ui.setFooter).toHaveBeenCalledWith(undefined);
    expect(ctx.ui.setEditorComponent).toHaveBeenCalledWith(undefined);
    expect(ctx.ui.notify).toHaveBeenLastCalledWith(
      "Powerline disabled",
      "info",
    );

    await toggle("", ctx);
    expect(h.state.enabled).toBe(true);
    expect(h.controllers.editorSetup.setup).toHaveBeenCalledWith(ctx);
    expect(ctx.ui.notify).toHaveBeenLastCalledWith("Powerline enabled", "info");
  });

  it("resets bash sessions and reports restart failures", async () => {
    install();
    const ctx = makeContext();
    await fire("session_start", { reason: "startup" }, ctx);
    const reset = commands.get("bash-reset")!.handler;
    const first = { dispose: vi.fn() };
    h.state.bashSession = first as any;
    h.state.bashModeActive = true;
    h.controllers.bash.ensureBashSession.mockResolvedValue({} as any);

    await reset("", ctx);
    expect(first.dispose).toHaveBeenCalledTimes(1);
    expect(h.controllers.bash.ensureBashSession).toHaveBeenCalledTimes(1);
    expect(ctx.ui.notify).toHaveBeenLastCalledWith(
      "Bash session reset",
      "info",
    );

    const second = { dispose: vi.fn() };
    h.state.bashSession = second as any;
    h.state.bashModeActive = true;
    h.controllers.bash.ensureBashSession.mockRejectedValue(
      new Error("shell unavailable"),
    );
    await reset("", ctx);
    expect(second.dispose).toHaveBeenCalledTimes(1);
    expect(h.state.bashModeActive).toBe(false);
    expect(ctx.ui.notify).toHaveBeenLastCalledWith(
      "Failed to restart shell session: shell unavailable",
      "error",
    );
  });

  it("resets branch-scoped state and repaints on session_tree", async () => {
    install();
    const first = makeContext("session-a");
    await fire("session_start", { reason: "startup" }, first);
    const second = makeContext("session-b");
    const requestRender = vi.fn();
    const previousSubagents = h.state.subagentActivity;
    h.state.tuiRef = { requestRender };
    h.state.lastEditorInputAt = 0;
    h.state.currentThinkingLevel = "high";
    h.state.liveAssistantUsage = {} as any;
    h.state.subagentUsage = {
      input: 1,
      output: 2,
      cacheRead: 3,
      cacheWrite: 4,
      cost: 5,
    };
    h.state.dangerousActivity = { count: 2, lastDecision: "denied" };

    await fire("session_tree", {}, second);

    expect(h.state.currentCtx).toBe(second);
    expect(h.state.currentThinkingLevel).toBeNull();
    expect(h.state.liveAssistantUsage).toBeNull();
    expect(h.state.subagentUsage).toBeNull();
    expect(h.state.subagentActivity).not.toBe(previousSubagents);
    expect(h.state.dangerousActivity).toEqual({
      count: 0,
      lastDecision: null,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(requestRender).toHaveBeenCalledTimes(1);
  });

  it("resets session state and releases UI, editor, and render resources on shutdown", async () => {
    install();
    const ctx = makeContext("session-a", true);
    await fire("session_start", { reason: "startup" }, ctx);

    const oldBash = { dispose: vi.fn() };
    const restoreRepaint = vi.fn();
    const unsubscribeInput = vi.fn();
    const dismissOverlay = vi.fn();
    h.state.bashSession = oldBash as any;
    h.state.restoreFooterStatusRepaintHook = restoreRepaint;
    h.state.stashShortcutInputUnsubscribe = unsubscribeInput;
    h.state.dismissWelcomeOverlay = dismissOverlay;
    h.state.welcomeHeaderActive = true;
    h.state.welcomeOverlayShouldDismiss = true;
    h.state.bashModeActive = true;
    h.state.footerDataRef = {} as any;
    h.state.getThinkingLevelFn = vi.fn();
    h.state.currentThinkingLevel = "high";
    h.state.liveAssistantUsage = {} as any;
    h.state.subagentUsage = {
      input: 1,
      output: 2,
      cacheRead: 3,
      cacheWrite: 4,
      cost: 5,
    };
    h.state.tuiRef = { requestRender: vi.fn() } as any;
    h.state.currentEditor = {} as any;
    h.state.stashedEditorText = "draft";

    const generation = h.state.sessionGeneration;
    await fire("session_shutdown", {}, ctx);

    expect(h.state.sessionGeneration).toBe(generation + 1);
    expect(h.state.currentCtx).toBeNull();
    expect(h.state.footerDataRef).toBeNull();
    expect(h.state.getThinkingLevelFn).toBeNull();
    expect(h.state.currentThinkingLevel).toBeNull();
    expect(h.state.liveAssistantUsage).toBeNull();
    expect(h.state.subagentUsage).toBeNull();
    expect(h.state.bashSession).toBeNull();
    expect(h.state.bashModeActive).toBe(false);
    expect(h.state.tuiRef).toBeNull();
    expect(h.state.currentEditor).toBeNull();
    expect(h.state.layoutDirty).toBe(true);
    expect(h.state.lastLayoutResult).toBeNull();
    expect(oldBash.dispose).toHaveBeenCalledTimes(1);
    expect(restoreRepaint).toHaveBeenCalledTimes(1);
    expect(unsubscribeInput).toHaveBeenCalledTimes(1);
    expect(dismissOverlay).toHaveBeenCalledTimes(1);
    expect(h.controllers.fixedEditor.teardown).toHaveBeenCalledWith({
      resetExtendedKeyboardModes: true,
    });
    expect(h.controllers.openai.stop).toHaveBeenCalledTimes(1);
    expect(h.state.welcomeHeaderActive).toBe(false);
    expect(h.state.welcomeOverlayShouldDismiss).toBe(false);
  });

  it("starts a fresh session with reloaded settings and disposed prior bash state", async () => {
    install();
    const first = makeContext("session-a", true);
    await fire("session_start", { reason: "startup" }, first);
    const oldBash = { dispose: vi.fn() };
    h.state.bashSession = oldBash as any;
    h.state.stashedEditorText = "old draft";
    h.readSettings.mockReturnValue({
      powerline: { preset: "minimal" },
      showLastPrompt: true,
    });

    const second = makeContext("session-b", true);
    await fire("session_start", { reason: "reload" }, second);

    expect(oldBash.dispose).toHaveBeenCalledTimes(1);
    expect(h.state.currentCtx).toBe(second);
    expect(h.state.sessionGeneration).toBe(2);
    expect(h.state.stashedEditorText).toBeNull();
    expect(h.state.showLastPrompt).toBe(true);
    expect(h.state.config.preset).toBe("minimal");
    expect(h.controllers.editorSetup.setup).toHaveBeenCalledWith(second);
    expect(h.controllers.welcome.dismiss).toHaveBeenCalledWith(second);
    expect(h.controllers.openai.refresh).toHaveBeenCalledWith(second);
    expect(h.controllers.openai.startTimer).toHaveBeenCalledWith(second);
  });
});
