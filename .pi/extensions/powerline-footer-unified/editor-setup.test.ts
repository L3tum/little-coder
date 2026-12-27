import { describe, expect, it, vi } from "vitest";
import type {
  ReadonlyFooterDataProvider,
  Theme,
} from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import { createEditorSetup, type EditorSetupDeps } from "./editor-setup.ts";
import { installFooterStatusRepaintHook } from "./footer-repaint.ts";
import type { PowerlineCtx, PowerlineState } from "./state.ts";

type FooterComponent = {
  dispose(): void;
  invalidate(): void;
  render(): string[];
};
type FooterFactory = (
  tui: TUI,
  theme: Theme,
  footerData: ReadonlyFooterDataProvider,
) => FooterComponent;
type TestProvider = ReadonlyFooterDataProvider & {
  setExtensionStatus: (key: string, text: string | undefined) => void;
  clearExtensionStatuses: () => void;
};

function makeFooterProvider() {
  const statuses = new Map<string, string>();
  const originalSet = vi.fn((key: string, text: string | undefined) => {
    if (text === undefined) statuses.delete(key);
    else statuses.set(key, text);
  });
  const originalClear = vi.fn(() => statuses.clear());
  const unsubscribe = vi.fn();
  let branchCallback: (() => void) | undefined;
  const provider: TestProvider = {
    getGitBranch: () => null,
    getExtensionStatuses: () => statuses,
    getAvailableProviderCount: () => 0,
    onBranchChange: vi.fn((callback: () => void) => {
      branchCallback = callback;
      return unsubscribe;
    }),
    setExtensionStatus: originalSet,
    clearExtensionStatuses: originalClear,
  };

  return {
    provider,
    originalSet,
    originalClear,
    unsubscribe,
    fireBranchChange: () => branchCallback?.(),
  };
}

function makeHarness() {
  const state = {
    enabled: true,
    currentEditor: null,
    stashShortcutInputUnsubscribe: null,
    config: { fixedEditor: false },
    footerDataRef: null,
    tuiRef: null,
    restoreFooterStatusRepaintHook: null,
  } as unknown as PowerlineState;
  const requestStatusRender = vi.fn();
  const requestImmediateStatusRender = vi.fn();
  const install = vi.fn((footerData: ReadonlyFooterDataProvider) => {
    installFooterStatusRepaintHook(
      state,
      footerData,
      requestImmediateStatusRender,
    );
  });
  const deps = {
    requestStatusRender,
    renderers: { installPowerlineWidgets: vi.fn() },
    fixedEditor: { teardown: vi.fn(), install: vi.fn() },
    bash: {},
    chatJump: {},
    stash: {},
    welcome: {},
    footerRepaint: { install },
  } as unknown as EditorSetupDeps;

  let footerFactory: FooterFactory | undefined;
  const ctx = {
    ui: {
      setWidget: vi.fn(),
      setEditorComponent: vi.fn(),
      setFooter: (factory: FooterFactory) => {
        footerFactory = factory;
      },
    },
  } as unknown as PowerlineCtx;
  const tui = { requestRender: vi.fn() } as unknown as TUI;
  const theme = {} as Theme;

  createEditorSetup(state, deps).setup(ctx);
  if (!footerFactory) throw new Error("footer factory was not registered");

  return {
    state,
    ctx,
    tui,
    theme,
    install,
    requestStatusRender,
    requestImmediateStatusRender,
    footerFactory,
  };
}

describe("editor-setup footer wiring", () => {
  it("installs repaint and branch invalidation and disposes both", () => {
    const h = makeHarness();
    const footer = makeFooterProvider();

    const component = h.footerFactory(h.tui, h.theme, footer.provider);

    expect(h.install).toHaveBeenCalledWith(footer.provider);
    expect(h.state.footerDataRef).toBe(footer.provider);
    expect(h.state.tuiRef).toBe(h.tui);
    expect(footer.provider.setExtensionStatus).not.toBe(footer.originalSet);
    footer.provider.setExtensionStatus("review", "ready");
    expect(h.requestImmediateStatusRender).toHaveBeenCalledOnce();

    footer.fireBranchChange();
    expect(h.requestStatusRender).toHaveBeenCalledOnce();
    component.invalidate();
    expect(h.requestStatusRender).toHaveBeenCalledTimes(2);

    component.dispose();
    expect(footer.unsubscribe).toHaveBeenCalledOnce();
    expect(footer.provider.setExtensionStatus).toBe(footer.originalSet);
    expect(footer.provider.clearExtensionStatuses).toBe(footer.originalClear);
    expect(h.state.restoreFooterStatusRepaintHook).toBeNull();
  });

  it("keeps a newer footer hook when an older footer is disposed late", () => {
    const h = makeHarness();
    const first = makeFooterProvider();
    const second = makeFooterProvider();
    const firstComponent = h.footerFactory(h.tui, h.theme, first.provider);
    const secondComponent = h.footerFactory(h.tui, h.theme, second.provider);
    const secondSet = second.provider.setExtensionStatus;
    const secondClear = second.provider.clearExtensionStatuses;

    firstComponent.dispose();

    expect(first.provider.setExtensionStatus).toBe(first.originalSet);
    expect(second.provider.setExtensionStatus).toBe(secondSet);
    expect(second.provider.clearExtensionStatuses).toBe(secondClear);
    expect(h.state.restoreFooterStatusRepaintHook).toBeTypeOf("function");

    // Disposing the current footer still restores its own original methods.
    secondComponent.dispose();
    expect(second.provider.setExtensionStatus).toBe(second.originalSet);
    expect(second.provider.clearExtensionStatuses).toBe(second.originalClear);
    expect(h.state.restoreFooterStatusRepaintHook).toBeNull();
  });

  it("retains the cleanup callback when footer disposal cannot restore", () => {
    const h = makeHarness();
    const footer = makeFooterProvider();
    const component = h.footerFactory(h.tui, h.theme, footer.provider);
    const restore = h.state.restoreFooterStatusRepaintHook;
    Object.freeze(footer.provider);

    expect(() => component.dispose()).not.toThrow();

    expect(h.state.restoreFooterStatusRepaintHook).toBe(restore);
  });
});
