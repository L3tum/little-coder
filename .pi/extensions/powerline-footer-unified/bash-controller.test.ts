import { describe, expect, it, vi } from "vitest";

const readProjectMock = vi.hoisted(() =>
  vi.fn(async (cwd: string) => [
    { command: `project-${cwd}`, cwd, timestamp: 1 },
  ]),
);
const readGlobalMock = vi.hoisted(() => vi.fn(async () => ["global"]));

vi.mock("./bash-mode/history.ts", () => ({
  appendProjectHistoryAsync: vi.fn(async () => {}),
  flushProjectHistoryWrites: vi.fn(async () => {}),
  readProjectHistoryAsync: readProjectMock,
  readGlobalShellHistoryAsync: readGlobalMock,
  matchHistoryEntries: (entries: string[], prefix: string, limit: number) =>
    entries.filter((entry) => entry.startsWith(prefix)).slice(0, limit),
}));

import { createBashController } from "./bash-controller.ts";

describe("bash history navigation", () => {
  it("uses the managed shell cwd and refreshes on every navigation", async () => {
    const state: any = {
      currentCtx: { cwd: "/context" },
      bashSession: { state: { cwd: "/shell" } },
    };
    const controller = createBashController(state, {
      requestStatusRender: vi.fn(),
    });

    const first = await controller.getShellHistoryEntries("");
    expect(first).toContain("project-/shell");
    expect(first).not.toContain("project-/context");
    await controller.getShellHistoryEntries("");
    expect(readProjectMock).toHaveBeenCalledTimes(2);
    expect(readProjectMock).toHaveBeenNthCalledWith(2, "/shell");
  });

  it("discards a history read when the shell cwd changes", async () => {
    let resolveProject!: (entries: any[]) => void;
    readProjectMock.mockImplementationOnce(
      () =>
        new Promise<any[]>((resolve) => {
          resolveProject = resolve;
        }),
    );
    const state: any = {
      currentCtx: { cwd: "/context" },
      bashSession: { state: { cwd: "/project-a" } },
    };
    const controller = createBashController(state, {
      requestStatusRender: vi.fn(),
    });
    const pending = controller.getShellHistoryEntries("");
    state.bashSession.state.cwd = "/project-b";
    resolveProject([{ command: "from-a", cwd: "/project-a", timestamp: 1 }]);
    const entries = await pending;
    expect(entries).toContain("project-/project-b");
    expect(entries).not.toContain("from-a");
  });
});
