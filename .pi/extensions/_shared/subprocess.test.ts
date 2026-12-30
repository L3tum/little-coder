import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

// We mock the full subprocess module to isolate tests from real child processes
vi.mock("node:child_process", () => {
  const spawn = vi.fn();
  return {
    spawn,
    default: { spawn },
  };
});

import childProcess from "node:child_process";

function makeMockChild(pid = 1234) {
  const onceHandlers: Record<string, Array<(...args: unknown[]) => void>> = {};
  return {
    pid,
    // Mirror real ChildProcess: both null until the child exits (tests set
    // them before firing the recorded close handler).
    exitCode: null as number | null,
    signalCode: null as string | null,
    kill: vi.fn(),
    on: vi.fn(),
    once: vi.fn((_event, handler) => {
      onceHandlers[_event] = onceHandlers[_event] || [];
      onceHandlers[_event].push(handler);
    }),
    _onceHandlers: onceHandlers,
    stdout: null,
    stderr: null,
    stdin: null,
  };
}

import {
  registerChildProcess,
  startSubprocess,
  listSubprocesses,
  stopSubprocess,
  stopAllSubprocesses,
  __resetForTests,
  __getSubprocessRegistry,
} from "./subprocess.js";

describe("subprocess", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    __resetForTests();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // ---------------------------------------------------------------------------
  // registerChildProcess
  // ---------------------------------------------------------------------------

  describe("registerChildProcess", () => {
    it("registers a child process and returns a ManagedSubprocess", () => {
      const child = makeMockChild(5678);

      const entry = registerChildProcess(child as any, "node", ["--version"]);
      expect(entry.id).toBeGreaterThan(0);
      expect(entry.name).toBe("node");
      expect(entry.command).toBe("node");
      expect(entry.args).toEqual(["--version"]);
      expect(entry.pid).toBe(5678);
      expect(entry.status).toBe("running");
    });

    it("deduplicates registration for the same child process", () => {
      const child = makeMockChild(9999);

      const first = registerChildProcess(child as any, "echo", ["hello"]);
      const second = registerChildProcess(child as any, "echo", ["world"]);

      expect(first.id).toBe(second.id);
      expect(second.args).toEqual(["world"]);
    });

    it("unregisters on close event", () => {
      const child = makeMockChild(42);
      const initialLen = listSubprocesses().length;

      registerChildProcess(child as any, "test", ["arg"]);
      expect(listSubprocesses().length).toBe(initialLen + 1);

      // Trigger the close handler
      const closeHandler = (child._onceHandlers?.close || [])[0];
      closeHandler(0, null);

      expect(listSubprocesses().length).toBe(initialLen);
    });

    it("unregisters on error event", () => {
      const child = makeMockChild(42);
      const initialLen = listSubprocesses().length;

      registerChildProcess(child as any, "test", ["arg"]);
      expect(listSubprocesses().length).toBe(initialLen + 1);

      const errorHandler = (child._onceHandlers?.error || [])[0];
      errorHandler(new Error("boom"));

      expect(listSubprocesses().length).toBe(initialLen);
    });

    it("re-registering an already-closed child returns a terminal entry, not a phantom 'running'", () => {
      const child = makeMockChild(77);
      const first = registerChildProcess(child as any, "test", ["arg"]);
      const closeHandler = (child._onceHandlers?.close || [])[0];
      child.exitCode = 0; // a real ChildProcess records this on close
      closeHandler(0, null); // child exits -> entry self-removes
      expect(listSubprocesses()).toHaveLength(0);

      // Same child registered again (a late duplicate bookkeeping call):
      // "close" will never fire again, so the registry must not
      // resurrect a "running" entry no exit event will ever clear.
      const again = registerChildProcess(child as any, "test", ["arg"]);
      expect(again.status).toBe("exited");
      expect(again.exitCode).toBe(0);
      expect(again.id).toBe(1); // stable id for the same child
      expect(again.startedAt).toBe(first.startedAt); // true lifetime, not ~0
      expect(listSubprocesses()).toHaveLength(0); // stays out of the live map
    });

    it("re-registering an error-exited child reports 'error'", () => {
      const child = makeMockChild(78);
      registerChildProcess(child as any, "test", []);
      const errorHandler = (child._onceHandlers?.error || [])[0];
      errorHandler(new Error("spawn ENOENT")); // never started: no exit code
      expect(listSubprocesses()).toHaveLength(0);

      const again = registerChildProcess(child as any, "test", []);
      expect(again.status).toBe("error");
      expect(listSubprocesses()).toHaveLength(0);
    });
  });

  // ---------------------------------------------------------------------------
  // startSubprocess
  // ---------------------------------------------------------------------------

  describe("startSubprocess", () => {
    it("delegates to spawn and registers the child", () => {
      const child = makeMockChild(1111);
      vi.mocked(childProcess.spawn).mockReturnValueOnce(child as any);

      const entry = startSubprocess("node", ["--version"], {
        name: "version-check",
      });

      // Note: name is stripped from spawn options, passed only to registerChildProcess
      expect(childProcess.spawn).toHaveBeenCalledWith(
        "node",
        ["--version"],
        {},
      );
      expect(entry.name).toBe("version-check");
    });

    it("uses command as name when name not provided", () => {
      const child = makeMockChild(2222);
      vi.mocked(childProcess.spawn).mockReturnValueOnce(child as any);

      const entry = startSubprocess("echo", ["hello"]);

      expect(entry.name).toBe("echo");
    });
  });

  // ---------------------------------------------------------------------------
  // listSubprocesses
  // ---------------------------------------------------------------------------

  describe("listSubprocesses", () => {
    it("returns empty list when no processes registered", () => {
      expect(listSubprocesses()).toHaveLength(0);
    });

    it("returns managed subprocesses sorted by id", () => {
      const child1 = makeMockChild(100);
      const child2 = makeMockChild(200);
      const child3 = makeMockChild(300);

      registerChildProcess(child3 as any, "c", []);
      registerChildProcess(child1 as any, "a", []);
      registerChildProcess(child2 as any, "b", []);

      const list = listSubprocesses();
      // Should be sorted by id (registration order)
      expect(list.map((e) => e.id)).toEqual(
        list.map((e) => e.id).sort((a, b) => a - b),
      );
    });
  });

  // ---------------------------------------------------------------------------
  // stopSubprocess
  // ---------------------------------------------------------------------------

  describe("stopSubprocess", () => {
    it("sends SIGTERM to the process", () => {
      const child = makeMockChild(42);
      const entry = registerChildProcess(child as any, "test", []);
      const id = entry.id;

      const result = stopSubprocess(id);
      expect(result).toBe(true);
      expect(child.kill).toHaveBeenCalledWith("SIGTERM");
    });

    it("returns false for missing id", () => {
      expect(stopSubprocess(999999)).toBe(false);
    });

    it("handles kill errors gracefully", () => {
      const child = makeMockChild(42);
      (child.kill as ReturnType<typeof vi.fn>).mockImplementation(() => {
        throw new Error("EPERM");
      });
      const entry = registerChildProcess(child as any, "test", []);

      const result = stopSubprocess(entry.id);
      expect(result).toBe(false);
    });
  });

  // ---------------------------------------------------------------------------
  // stopAllSubprocesses
  // ---------------------------------------------------------------------------

  describe("stopAllSubprocesses", () => {
    it("stops all registered processes", () => {
      const child1 = makeMockChild(100);
      const child2 = makeMockChild(200);

      registerChildProcess(child1 as any, "a", []);
      registerChildProcess(child2 as any, "b", []);

      stopAllSubprocesses();

      expect(child1.kill).toHaveBeenCalledWith("SIGTERM");
      expect(child2.kill).toHaveBeenCalledWith("SIGTERM");
    });
  });
});

// ---------------------------------------------------------------------------
// Cross-instance dedup (Lever 5): the child registry lives on globalThis
// (__littleCoderSubprocessRegistry) so EVERY instance of subprocess.ts — the
// `--import` preload, each jiti-loaded extension, and the session-store-meter
// /memory command — sees the SAME set of live children. A "second instance"
// is simulated by reading the shared backing object straight off globalThis.
// ---------------------------------------------------------------------------
const SUBPROCESS_REGISTRY_GLOBAL_KEY = "__littleCoderSubprocessRegistry";

describe("subprocess registry: globalThis cross-instance dedup", () => {
  beforeEach(() => {
    __resetForTests();
  });

  afterEach(() => {
    delete (globalThis as Record<string, unknown>)[
      SUBPROCESS_REGISTRY_GLOBAL_KEY
    ];
  });

  it("__getSubprocessRegistry() is the same object as globalThis.__littleCoderSubprocessRegistry", () => {
    const reg = __getSubprocessRegistry();
    expect(reg.processes).toBeInstanceOf(Map);
    expect(reg.childIds).toBeInstanceOf(WeakMap);
    expect(reg.childStartedAt).toBeInstanceOf(WeakMap);
    expect(typeof reg.nextId).toBe("number");
    expect(
      (globalThis as Record<string, unknown>)[SUBPROCESS_REGISTRY_GLOBAL_KEY],
    ).toBe(reg);
  });

  it("a child registered via registerChildProcess is visible to listSubprocesses() AND the shared globalThis store", () => {
    const child = makeMockChild(4321);
    const entry = registerChildProcess(child as any, "dedup-probe", ["x"]);

    // Visible to the listing accessor (what /subprocess and /memory read).
    expect(listSubprocesses()).toContain(entry);

    // The backing object is the shared store itself: a DIFFERENT module
    // instance reading globalThis sees this very entry (same object).
    const shared = (globalThis as Record<string, unknown>)[
      SUBPROCESS_REGISTRY_GLOBAL_KEY
    ] as { processes: Map<number, unknown> };
    expect(shared).toBeDefined();
    expect(shared.processes.get(entry.id)).toBe(entry);
  });
});

describe("subprocess defensive registry paths", () => {
  beforeEach(() => {
    __resetForTests();
  });

  afterEach(() => {
    delete (globalThis as Record<string, unknown>)[
      SUBPROCESS_REGISTRY_GLOBAL_KEY
    ];
    vi.restoreAllMocks();
  });

  it("repairs malformed cross-instance registry shapes", () => {
    const shared = globalThis as Record<string, unknown>;
    const malformed = [
      null,
      "not-a-registry",
      {},
      { processes: new Map() },
      {
        processes: new Map(),
        childIds: new WeakMap(),
        childStartedAt: new WeakMap(),
        nextId: "not-a-number",
      },
    ];

    for (const value of malformed) {
      shared[SUBPROCESS_REGISTRY_GLOBAL_KEY] = value;
      const registry = __getSubprocessRegistry();
      expect(registry.processes).toBeInstanceOf(Map);
      expect(registry.childIds).toBeInstanceOf(WeakMap);
      expect(registry.childStartedAt).toBeInstanceOf(WeakMap);
      expect(registry.nextId).toBe(1);
    }
  });

  it("updates duplicate live metadata without losing cwd", () => {
    const child = makeMockChild(8001);
    const first = registerChildProcess(child as any, "echo", ["old"], {
      name: "old-name",
      cwd: "/old",
    });
    const second = registerChildProcess(child as any, "", ["new"], {
      name: "new-name",
      cwd: "/new",
    });

    expect(second).toBe(first);
    expect(second.name).toBe("new-name");
    expect(second.command).toBe("echo");
    expect(second.args).toEqual(["new"]);
    expect(second.cwd).toBe("/new");

    const third = registerChildProcess(child as any, "", []);
    expect(third.name).toBe("new-name");
    expect(third.command).toBe("echo");
    expect(third.cwd).toBe("/new");
  });

  it("preserves cwd and falls back to a real start time for terminal entries", () => {
    const child = makeMockChild(8002);
    registerChildProcess(child as any, "test", [], { cwd: "/tmp" });
    const registry = __getSubprocessRegistry();
    registry.childStartedAt.delete(child as any);
    child.signalCode = "SIGTERM";
    const closeHandler = child._onceHandlers.close[0];
    closeHandler(1, "SIGTERM");

    const again = registerChildProcess(child as any, "test", [], {
      cwd: "/tmp",
    });
    expect(again.cwd).toBe("/tmp");
    expect(again.status).toBe("exited");
    expect(again.signal).toBe("SIGTERM");
    expect(again.startedAt).toBeGreaterThan(0);
    expect(listSubprocesses()).toHaveLength(0);
  });

  it("records non-Error kill failures", () => {
    const child = makeMockChild(8003);
    child.kill.mockImplementation(() => {
      throw "EPERM";
    });
    const entry = registerChildProcess(child as any, "test", []);

    expect(stopSubprocess(entry.id)).toBe(false);
    expect(entry.status).toBe("error");
    expect(entry.error).toBe("EPERM");
    expect(entry.stoppedAt).toBeTypeOf("number");
    expect(listSubprocesses()).toHaveLength(0);
  });

  it("does not overwrite an error finalization when close follows", () => {
    const child = makeMockChild(8004);
    const entry = registerChildProcess(child as any, "test", []);
    child._onceHandlers.error[0](new Error("spawn failed"));
    const stoppedAt = entry.stoppedAt;

    child._onceHandlers.close[0](0, null);
    expect(entry.status).toBe("error");
    expect(entry.error).toBe("spawn failed");
    expect(entry.stoppedAt).toBe(stoppedAt);
  });
});
