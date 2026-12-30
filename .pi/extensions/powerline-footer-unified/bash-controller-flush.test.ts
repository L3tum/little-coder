import { describe, expect, it, vi } from "vitest";

const appendMock = vi.hoisted(() => vi.fn());
const flushMock = vi.hoisted(() => vi.fn(async () => {}));

vi.mock("./bash-mode/history.ts", () => ({
  appendProjectHistoryAsync: appendMock,
  flushProjectHistoryWrites: flushMock,
  matchHistoryEntries: (entries: string[], prefix: string, limit: number) =>
    entries.filter((entry) => entry.startsWith(prefix)).slice(0, limit),
  readGlobalShellHistoryAsync: vi.fn(async () => []),
  readProjectHistoryAsync: vi.fn(async () => []),
}));

vi.mock("./bash-mode/bash-session.ts", () => ({
  ManagedBashSession: class {
    state: any;
    private readonly onSuccess: (command: string, cwd: string) => void;

    constructor(...args: any[]) {
      this.state = { cwd: "/shell", running: false };
      this.onSuccess = args[4] as (command: string, cwd: string) => void;
    }

    async ensureReady(): Promise<void> {}

    async runCommand(command: string): Promise<void> {
      this.state.running = false;
      this.onSuccess(command, this.state.cwd);
    }
  },
}));

import { createBashController } from "./bash-controller.ts";

describe("bash command history flush", () => {
  it("waits for the success callback append before flushing", async () => {
    let resolveAppend!: () => void;
    appendMock.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveAppend = resolve;
        }),
    );
    const state: any = {
      currentCtx: { cwd: "/context" },
      bashSession: null,
    };
    const controller = createBashController(state, {
      requestStatusRender: vi.fn(),
    });
    const running = controller.runShellCommand("echo hi", {
      ui: { notify: vi.fn() },
    } as any);

    await vi.waitFor(() => expect(appendMock).toHaveBeenCalledTimes(1));
    expect(flushMock).not.toHaveBeenCalled();
    resolveAppend();
    await running;
    expect(flushMock).toHaveBeenCalledTimes(1);
  });
});
