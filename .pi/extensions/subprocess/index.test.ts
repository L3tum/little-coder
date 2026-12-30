import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../_shared/subprocess.js", () => ({
  listSubprocesses: vi.fn(),
  stopSubprocess: vi.fn(),
}));

import { listSubprocesses, stopSubprocess } from "../_shared/subprocess.js";
import { createMockPi } from "../_shared/test-mock.ts";
import subprocessExtension from "./index.ts";

function entry(overrides: Record<string, unknown> = {}) {
  return {
    id: 1,
    name: "worker",
    command: "node",
    args: ["worker.ts"],
    pid: 123,
    startedAt: Date.now() - 1_000,
    status: "running",
    child: {},
    ...overrides,
  } as any;
}

function setup() {
  const mock = createMockPi();
  subprocessExtension(mock.pi as any);
  const commands = Object.fromEntries(
    (mock.pi.registerCommand as any).mock.calls.map((call: any[]) => [
      call[0],
      call[1].handler,
    ]),
  );
  expect(commands.subprocesses).toBeTypeOf("function");
  expect(commands.subprocess).toBeTypeOf("function");
  return { ...mock, commands };
}

function context() {
  return { ui: { notify: vi.fn() } };
}

describe("subprocess command composition root", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(listSubprocesses).mockReset();
    vi.mocked(stopSubprocess).mockReset();
  });

  it("lists managed processes with pid, status, command, and age formatting", async () => {
    const mock = setup();
    const now = Date.now();
    vi.mocked(listSubprocesses).mockReturnValue([
      entry({ id: 4, startedAt: now - 1_000 }),
      entry({
        id: 5,
        name: "minutes",
        pid: undefined,
        startedAt: now - 61_000,
      }),
      entry({
        id: 6,
        name: "hours",
        startedAt: now - 3_600_000,
      }),
      entry({ id: 7, name: "future", startedAt: now + 10_000 }),
    ]);
    const ctx = context();

    await mock.commands.subprocesses(null, ctx);
    const text = ctx.ui.notify.mock.calls[0][0];
    expect(text).toContain("Managed subprocesses:");
    expect(text).toContain("4  worker");
    expect(text).toContain("pid=123");
    expect(text).toContain("pid=?");
    expect(text).toMatch(/1m \d+s/);
    expect(text).toContain("1h 0m");
    expect(text).toContain("0s");
    expect(text).toContain("node worker.ts");
    expect(text).toContain("Stop one with /subprocesses stop <id>");
  });

  it("reports an empty registry from both list entry points", async () => {
    const mock = setup();
    vi.mocked(listSubprocesses).mockReturnValue([]);
    const pluralCtx = context();
    await mock.commands.subprocesses("", pluralCtx);
    expect(pluralCtx.ui.notify).toHaveBeenCalledWith(
      "No managed subprocesses are running.",
    );

    const aliasCtx = context();
    await mock.commands.subprocess(undefined, aliasCtx);
    expect(aliasCtx.ui.notify).toHaveBeenCalledWith(
      "No managed subprocesses are running.",
    );
  });

  it("validates /subprocesses stop ids and reports stop success or failure", async () => {
    const mock = setup();
    const ctx = context();
    for (const args of ["stop", "stop nope", "stop 0", "stop 1.5"])
      await mock.commands.subprocesses(args, ctx);
    expect(ctx.ui.notify).toHaveBeenCalledTimes(4);
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      "Usage: /subprocesses stop <id>",
      "error",
    );

    vi.mocked(stopSubprocess)
      .mockReturnValueOnce(true)
      .mockReturnValueOnce(false);
    await mock.commands.subprocesses("stop 8", ctx);
    await mock.commands.subprocesses("stop 9", ctx);
    expect(stopSubprocess).toHaveBeenNthCalledWith(1, 8);
    expect(stopSubprocess).toHaveBeenNthCalledWith(2, 9);
    expect(ctx.ui.notify).toHaveBeenCalledWith("Stopping subprocess 8", "info");
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      "No subprocess with id 9",
      "error",
    );
  });

  it("supports the compact /subprocess alias and its usage errors", async () => {
    const mock = setup();
    vi.mocked(listSubprocesses).mockReturnValue([
      entry({ id: 3, name: "alias", pid: 99, status: "exited" }),
    ]);
    const listCtx = context();
    await mock.commands.subprocess("  ", listCtx);
    expect(listCtx.ui.notify).toHaveBeenCalledWith("3: alias pid=99 exited");

    const usageCtx = context();
    await mock.commands.subprocess("stop nope", usageCtx);
    await mock.commands.subprocess("status", usageCtx);
    expect(usageCtx.ui.notify).toHaveBeenCalledTimes(2);
    expect(usageCtx.ui.notify).toHaveBeenCalledWith(
      "Usage: /subprocess stop <id>",
      "error",
    );

    vi.mocked(stopSubprocess)
      .mockReturnValueOnce(true)
      .mockReturnValueOnce(false);
    await mock.commands.subprocess("stop 3", usageCtx);
    await mock.commands.subprocess("stop 4", usageCtx);
    expect(usageCtx.ui.notify).toHaveBeenCalledWith(
      "Stopping subprocess 3",
      "info",
    );
    expect(usageCtx.ui.notify).toHaveBeenCalledWith(
      "No subprocess with id 4",
      "error",
    );
  });

  it("pins the plural and alias parser edge cases", async () => {
    const mock = setup();
    vi.mocked(stopSubprocess).mockReturnValue(false);
    const pluralCtx = context();
    await mock.commands.subprocesses("stop 8 trailing", pluralCtx);
    expect(stopSubprocess).toHaveBeenCalledWith(8);
    expect(pluralCtx.ui.notify).toHaveBeenCalledWith(
      "No subprocess with id 8",
      "error",
    );

    const aliasCtx = context();
    await mock.commands.subprocess("stop 8 trailing", aliasCtx);
    expect(aliasCtx.ui.notify).toHaveBeenCalledWith(
      "Usage: /subprocess stop <id>",
      "error",
    );
    await mock.commands.subprocess("stop 0", aliasCtx);
    expect(stopSubprocess).toHaveBeenCalledWith(0);
    expect(aliasCtx.ui.notify).toHaveBeenCalledWith(
      "No subprocess with id 0",
      "error",
    );
  });
});
