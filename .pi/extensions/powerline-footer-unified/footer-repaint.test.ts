import { describe, expect, it, vi } from "vitest";
import type { ReadonlyFooterDataProvider } from "@earendil-works/pi-coding-agent";
import { installFooterStatusRepaintHook } from "./footer-repaint.ts";
import type { PowerlineState } from "./state.ts";

type TestProvider = ReadonlyFooterDataProvider & {
  setExtensionStatus: (key: string, text: string | undefined) => void;
  clearExtensionStatuses?: () => void;
};

function makeState(): PowerlineState {
  return {
    restoreFooterStatusRepaintHook: null,
  } as unknown as PowerlineState;
}

function makeProvider({ withClear = true }: { withClear?: boolean } = {}) {
  const statuses = new Map<string, string>();
  const receivers: unknown[] = [];
  const setExtensionStatus = vi.fn(function (
    this: unknown,
    key: string,
    text: string | undefined,
  ) {
    receivers.push(this);
    if (text === undefined) statuses.delete(key);
    else statuses.set(key, text);
  });
  const clearExtensionStatuses = vi.fn(function (this: unknown) {
    receivers.push(this);
    statuses.clear();
  });
  const provider: TestProvider = {
    getGitBranch: () => null,
    getExtensionStatuses: () => statuses,
    getAvailableProviderCount: () => 0,
    onBranchChange: () => () => undefined,
    setExtensionStatus,
  };
  if (withClear) provider.clearExtensionStatuses = clearExtensionStatuses;

  return {
    provider,
    setExtensionStatus,
    clearExtensionStatuses,
    statuses,
    receivers,
  };
}

function makeReadonlyProvider(): ReadonlyFooterDataProvider {
  return Object.freeze({
    getGitBranch: () => null,
    getExtensionStatuses: () => new Map<string, string>(),
    getAvailableProviderCount: () => 0,
    onBranchChange: () => () => undefined,
  }) as unknown as ReadonlyFooterDataProvider;
}

describe("installFooterStatusRepaintHook", () => {
  it("wraps both status mutators, preserves their receiver, and restores them", () => {
    const state = makeState();
    const {
      provider,
      setExtensionStatus,
      clearExtensionStatuses,
      statuses,
      receivers,
    } = makeProvider();
    const requestRender = vi.fn();

    installFooterStatusRepaintHook(state, provider, requestRender);

    expect(provider.setExtensionStatus).not.toBe(setExtensionStatus);
    expect(provider.clearExtensionStatuses).not.toBe(clearExtensionStatuses);
    provider.setExtensionStatus("review", "ready");
    expect(statuses.get("review")).toBe("ready");
    provider.clearExtensionStatuses?.();
    expect(statuses.size).toBe(0);
    expect(setExtensionStatus).toHaveBeenCalledWith("review", "ready");
    expect(clearExtensionStatuses).toHaveBeenCalledOnce();
    expect(requestRender).toHaveBeenCalledTimes(2);
    expect(receivers).toEqual([provider, provider]);

    const restore = state.restoreFooterStatusRepaintHook;
    expect(restore).toBeTypeOf("function");
    restore?.();
    expect(provider.setExtensionStatus).toBe(setExtensionStatus);
    expect(provider.clearExtensionStatuses).toBe(clearExtensionStatuses);

    // Cleanup is idempotent and does not leave a shadow method behind.
    restore?.();
    expect(provider.setExtensionStatus).toBe(setExtensionStatus);
    expect(provider.clearExtensionStatuses).toBe(clearExtensionStatuses);
  });

  it("does not invent a clear method when the provider does not have one", () => {
    const state = makeState();
    const { provider, setExtensionStatus } = makeProvider({ withClear: false });
    const requestRender = vi.fn();

    installFooterStatusRepaintHook(state, provider, requestRender);
    expect(provider.clearExtensionStatuses).toBeUndefined();
    provider.setExtensionStatus("review", "ready");
    expect(requestRender).toHaveBeenCalledOnce();

    state.restoreFooterStatusRepaintHook?.();
    expect(provider.setExtensionStatus).toBe(setExtensionStatus);
    expect(provider.clearExtensionStatuses).toBeUndefined();
  });

  it("restores inherited host methods without leaving shadow properties", () => {
    const statuses = new Map<string, string>();
    class HostProvider {
      getGitBranch() {
        return null;
      }
      getExtensionStatuses() {
        return statuses;
      }
      getAvailableProviderCount() {
        return 0;
      }
      onBranchChange() {
        return () => undefined;
      }
      setExtensionStatus(key: string, text: string | undefined) {
        if (text === undefined) statuses.delete(key);
        else statuses.set(key, text);
      }
      clearExtensionStatuses() {
        statuses.clear();
      }
    }

    const state = makeState();
    const provider = new HostProvider();
    const originalSet = provider.setExtensionStatus;
    const originalClear = provider.clearExtensionStatuses;
    installFooterStatusRepaintHook(state, provider, vi.fn());
    expect(Object.hasOwn(provider, "setExtensionStatus")).toBe(true);
    expect(Object.hasOwn(provider, "clearExtensionStatuses")).toBe(true);

    state.restoreFooterStatusRepaintHook?.();

    expect(Object.hasOwn(provider, "setExtensionStatus")).toBe(false);
    expect(Object.hasOwn(provider, "clearExtensionStatuses")).toBe(false);
    expect(provider.setExtensionStatus).toBe(originalSet);
    expect(provider.clearExtensionStatuses).toBe(originalClear);
  });

  it("leaves accessor-based mutators untouched", () => {
    const state = makeState();
    const originalSet = vi.fn();
    let implementation: TestProvider["setExtensionStatus"] = originalSet;
    const clearExtensionStatuses = vi.fn();
    const provider = {
      getGitBranch: () => null,
      getExtensionStatuses: () => new Map<string, string>(),
      getAvailableProviderCount: () => 0,
      onBranchChange: () => () => undefined,
      get setExtensionStatus() {
        return implementation;
      },
      set setExtensionStatus(method: TestProvider["setExtensionStatus"]) {
        implementation = method.bind(provider);
      },
      clearExtensionStatuses,
    } as unknown as TestProvider;
    const requestRender = vi.fn();

    installFooterStatusRepaintHook(state, provider, requestRender);

    expect(provider.setExtensionStatus).toBe(originalSet);
    expect(provider.clearExtensionStatuses).toBe(clearExtensionStatuses);
    expect(state.restoreFooterStatusRepaintHook).toBeNull();
    provider.setExtensionStatus("review", "ready");
    expect(requestRender).not.toHaveBeenCalled();
  });

  it("retains cleanup when a patched inherited provider is frozen", () => {
    const statuses = new Map<string, string>();
    const prototype = {
      setExtensionStatus(key: string, text: string | undefined) {
        if (text === undefined) statuses.delete(key);
        else statuses.set(key, text);
      },
      clearExtensionStatuses() {
        statuses.clear();
      },
    };
    const provider = Object.assign(Object.create(prototype), {
      getGitBranch: () => null,
      getExtensionStatuses: () => statuses,
      getAvailableProviderCount: () => 0,
      onBranchChange: () => () => undefined,
    }) as unknown as TestProvider;
    const state = makeState();
    const requestRender = vi.fn();
    installFooterStatusRepaintHook(state, provider, requestRender);
    const firstSet = provider.setExtensionStatus;
    const firstClear = provider.clearExtensionStatuses;
    const firstRestore = state.restoreFooterStatusRepaintHook;
    Object.freeze(provider);

    expect(() =>
      installFooterStatusRepaintHook(state, provider, requestRender),
    ).not.toThrow();

    expect(state.restoreFooterStatusRepaintHook).toBe(firstRestore);
    expect(provider.setExtensionStatus).toBe(firstSet);
    expect(provider.clearExtensionStatuses).toBe(firstClear);
  });

  it("is a no-op for a read-only provider without status mutators", () => {
    const state = makeState();
    const provider = makeReadonlyProvider();
    const requestRender = vi.fn();

    expect(() =>
      installFooterStatusRepaintHook(state, provider, requestRender),
    ).not.toThrow();
    expect(state.restoreFooterStatusRepaintHook).toBeNull();
    expect(requestRender).not.toHaveBeenCalled();
  });

  it("is a no-op when a writable-looking provider is frozen", () => {
    const state = makeState();
    const { provider, setExtensionStatus, clearExtensionStatuses } =
      makeProvider();
    Object.freeze(provider);
    const requestRender = vi.fn();

    expect(() =>
      installFooterStatusRepaintHook(state, provider, requestRender),
    ).not.toThrow();
    expect(provider.setExtensionStatus).toBe(setExtensionStatus);
    expect(provider.clearExtensionStatuses).toBe(clearExtensionStatuses);
    expect(state.restoreFooterStatusRepaintHook).toBeNull();

    provider.setExtensionStatus("review", "ready");
    expect(requestRender).not.toHaveBeenCalled();
  });

  it("reinstalls without stacking wrappers and ignores stale restoration", () => {
    const state = makeState();
    const { provider, setExtensionStatus, clearExtensionStatuses } =
      makeProvider();
    const requestRender = vi.fn();

    installFooterStatusRepaintHook(state, provider, requestRender);
    const firstSet = provider.setExtensionStatus;
    const firstClear = provider.clearExtensionStatuses;
    const firstRestore = state.restoreFooterStatusRepaintHook;

    installFooterStatusRepaintHook(state, provider, requestRender);
    const secondSet = provider.setExtensionStatus;
    const secondClear = provider.clearExtensionStatuses;
    const secondRestore = state.restoreFooterStatusRepaintHook;
    expect(secondSet).not.toBe(firstSet);
    expect(secondClear).not.toBe(firstClear);

    provider.setExtensionStatus("review", "ready");
    provider.clearExtensionStatuses?.();
    expect(requestRender).toHaveBeenCalledTimes(2);

    // The old footer's cleanup must not undo the replacement installation.
    firstRestore?.();
    expect(provider.setExtensionStatus).toBe(secondSet);
    expect(provider.clearExtensionStatuses).toBe(secondClear);

    secondRestore?.();
    expect(provider.setExtensionStatus).toBe(setExtensionStatus);
    expect(provider.clearExtensionStatuses).toBe(clearExtensionStatuses);
  });

  it("restores the previous provider before a later read-only no-op", () => {
    const state = makeState();
    const first = makeProvider();
    const requestRender = vi.fn();
    installFooterStatusRepaintHook(state, first.provider, requestRender);

    installFooterStatusRepaintHook(
      state,
      makeReadonlyProvider(),
      requestRender,
    );

    expect(first.provider.setExtensionStatus).toBe(first.setExtensionStatus);
    expect(first.provider.clearExtensionStatuses).toBe(
      first.clearExtensionStatuses,
    );
    expect(state.restoreFooterStatusRepaintHook).toBeNull();
  });

  it("does not overwrite a method replaced by another extension", () => {
    const state = makeState();
    const { provider } = makeProvider();
    installFooterStatusRepaintHook(state, provider, vi.fn());
    const replacement = vi.fn();
    provider.setExtensionStatus = replacement;

    state.restoreFooterStatusRepaintHook?.();

    expect(provider.setExtensionStatus).toBe(replacement);
  });
});
