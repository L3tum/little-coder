import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const statMock = vi.hoisted(() => vi.fn());
const openMock = vi.hoisted(() => vi.fn());

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  statMock.mockImplementation(actual.stat);
  openMock.mockImplementation(actual.open);
  return { ...actual, stat: statMock, open: openMock };
});

import {
  readGlobalShellHistoryAsync,
  readProjectHistoryAsync,
} from "./history.ts";

let home: string;
let histfile: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "powerline-history-abort-"));
  histfile = join(home, "history");
  writeFileSync(histfile, "old\n");
  vi.stubEnv("HOME", home);
  vi.stubEnv("HISTFILE", histfile);
  statMock.mockClear();
  openMock.mockClear();
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

describe("abortable history filesystem operations", () => {
  it("races initial stat operations against abort", async () => {
    statMock
      .mockImplementationOnce(() => new Promise(() => {}))
      .mockImplementationOnce(() => new Promise(() => {}));
    const globalController = new AbortController();
    const globalPending = readGlobalShellHistoryAsync(
      "/bin/bash",
      globalController.signal,
    );
    await vi.waitFor(() => expect(statMock).toHaveBeenCalled());
    globalController.abort();
    expect(await globalPending).toEqual([]);

    const projectController = new AbortController();
    const projectPending = readProjectHistoryAsync(
      join(home, "project"),
      projectController.signal,
    );
    projectController.abort();
    expect(await projectPending).toEqual([]);
  });

  it("evicts a hung read so a retry opens the file again", async () => {
    let releaseRead: (() => void) | undefined;
    const handle = {
      stat: vi.fn(async () => ({ size: 4 })),
      read: vi.fn(
        () =>
          new Promise<{ bytesRead: number }>((resolve) => {
            releaseRead = () => resolve({ bytesRead: 0 });
          }),
      ),
      close: vi.fn(async () => {}),
    };
    openMock.mockImplementationOnce(() => handle as any);
    const controller = new AbortController();
    const pending = readGlobalShellHistoryAsync("/bin/bash", controller.signal);
    await vi.waitFor(() => expect(openMock).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(handle.read).toHaveBeenCalled());

    controller.abort();
    expect(await pending).toEqual([]);
    writeFileSync(histfile, "new\n");
    const retry = await readGlobalShellHistoryAsync("/bin/bash");
    expect(retry).toEqual(["new"]);
    expect(openMock).toHaveBeenCalledTimes(2);
    releaseRead?.();
  });
});
