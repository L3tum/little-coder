/**
 * Regression test: the inspect extension must not keep a print-mode pi
 * process alive.
 *
 * The extension's request watcher (fsWatch on ~/.pi/agent/inspect/requests)
 * is created at load time in EVERY pi process that loads the extension —
 * including transient subagent children (`--mode json -p`). A ref'd
 * FSWatcher pins the Node event loop, so such a child never exits after
 * agent_settled: the subagent parent then waits for a "close" that never
 * comes (its agent_end grace only covers children that FINISHED), and a
 * /subagent run whose child stalls before agent_end hangs forever with no
 * visible feedback. The watcher must therefore be unref'd.
 *
 * The test below loads the real extension in a child node process and
 * requires that process to exit NATURALLY (no process.exit) — exactly the
 * property a print-mode subagent child needs.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";

// ---------------------------------------------------------------------------
// Mocks for the session_shutdown auto-stop unit tests (below).
// The lifetime test above still uses the REAL `spawn` (importOriginal
// spread) and real timers; only the seams the auto-stop path touches are
// replaced.
// ---------------------------------------------------------------------------
const mockState = vi.hoisted(() => ({
  portOpen: false,
  started: [] as Array<{ command: string; args: string[] }>,
  lastChild: null as any,
  nextPid: 424242,
  // When true, the next spawned child has NO pid (spawn before the pid is
  // assigned) — exercises the "nothing recorded, nothing killed" path.
  skipPid: false,
}));

// Port probe seam: createConnection reports the current mockState.portOpen
// ("is something listening on :5462?"). The real node:net module is spread
// through (createServer, lookup, …) so future tests see the real module.
vi.mock("node:net", async (importOriginal) => ({
  ...(await importOriginal()),
  createConnection: vi.fn((_opts: unknown) => {
    const sock: any = {
      setTimeout: vi.fn(),
      once: vi.fn((event: string, handler: () => void) => {
        if (event === "connect" && mockState.portOpen) queueMicrotask(handler);
        else if (event === "error" && !mockState.portOpen)
          queueMicrotask(handler);
      }),
      destroy: vi.fn(),
    };
    return sock;
  }),
}));

// Spawn seam: the extension's startSubprocess returns a fake server child
// (pid 424242) and marks the port open (the "server" bound it). The real
// module is spread through so the registry/lifetime behavior is unchanged.
vi.mock("../_shared/subprocess.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../_shared/subprocess.js")>();
  return {
    ...actual,
    startSubprocess: (
      command: string,
      args: readonly string[] = [],
      _options: Record<string, unknown> = {},
    ) => {
      const child: any = {
        pid: mockState.skipPid ? undefined : mockState.nextPid++,
        stdout: null,
        stderr: {
          on: () => {},
          removeAllListeners: () => {},
          resume: () => {},
        },
        on: (event: string, handler: (...a: unknown[]) => void) => {
          if (event === "exit") {
            child.exitHandler = handler;
            mockState.lastChild = child;
          }
          return child;
        },
        unref: () => {},
        kill: () => {},
      };
      mockState.started.push({ command, args: [...args] });
      mockState.portOpen = true;
      return { child } as never;
    },
  };
});

// spawnSync seam: lets the tests assert the auto-stop path NEVER port-scans
// (findPidsOnPort → lsof/netstat). Real spawnSync is replaced with a spy.
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawnSync: vi.fn() };
});

import inspectExtension, {
  startServer,
  SIGINT_GRACE_MS,
  __resetInspectForTests,
  parseEtimeSeconds,
  pidStartMatchesSpawn,
} from "./index.ts";
import { defaultOldSpaceMb } from "../_shared/process-policy.mjs";

const here = fileURLToPath(new URL(".", import.meta.url));
const extensionPath = fileURLToPath(new URL("./index.ts", import.meta.url));
// .pi/extensions/inspect → repo root is three levels up.
const repoRoot = resolve(here, "..", "..", "..");

const CHILD_SCRIPT = `
// Load the inspect extension, then idle. No process.exit(): if the
// extension holds a ref'd handle (e.g. an un-unref'd FSWatcher), this
// process never terminates and the parent test times out.
import { createRequire } from "node:module";
const require = createRequire(process.argv[3] + "/package.json");
const { createJiti } = require("jiti");
const jiti = createJiti(import.meta.url);
const mod = await jiti.import(process.argv[2]);
const ext = mod.default;
ext({
  on: () => {},
  registerCommand: () => {},
  registerTool: () => {},
});
process.stdout.write("LOADED\\n");
`;

describe("inspect extension process lifetime", () => {
  it("does not pin the event loop (print-mode children can exit)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lc-inspect-test-"));
    const childScript = join(dir, "child.mjs");
    writeFileSync(childScript, CHILD_SCRIPT, "utf8");
    try {
      await new Promise<void>((resolvePromise, rejectPromise) => {
        const proc = spawn(
          process.execPath,
          [childScript, extensionPath, repoRoot],
          { stdio: ["ignore", "pipe", "pipe"] },
        );
        let out = "";
        let err = "";
        proc.stdout.on("data", (c) => (out += c));
        proc.stderr.on("data", (c) => (err += c));
        const timer = setTimeout(() => {
          proc.kill("SIGKILL");
          rejectPromise(
            new Error(
              `child did not exit within 20s — the inspect request ` +
                `watcher is pinning the event loop (subagent print-mode ` +
                `children would hang forever). stdout: ${out.trim()} ` +
                `stderr: ${err.slice(-500)}`,
            ),
          );
        }, 20000);
        proc.on("exit", (code) => {
          clearTimeout(timer);
          if (code === 0) resolvePromise();
          else
            rejectPromise(
              new Error(
                `child exited with code ${code}: stdout=${out.trim()} stderr=${err.slice(-500)}`,
              ),
            );
        });
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    expect(true).toBe(true);
  }, 30000);
});

// ---------------------------------------------------------------------------
// Auto-stop on session_shutdown: kill ONLY the recorded pid of a server
// THIS session spawned (SIGINT → 500ms grace → SIGKILL if still alive).
// A pre-occupied port (someone else's server) is never killed and the auto
// path never port-scans.
// ---------------------------------------------------------------------------
describe("pi-inspect auto-stop on session_shutdown", () => {
  let handlers: Record<string, Array<(...args: any[]) => unknown>> = {};
  let killSpy: ReturnType<typeof vi.spyOn>;

  const loadExtension = () => {
    handlers = {};
    const pi: any = {
      on: (event: string, handler: any) => {
        (handlers[event] ??= []).push(handler);
      },
      registerCommand: () => {},
      registerTool: () => {},
    };
    inspectExtension(pi);
    return handlers;
  };

  const fireShutdown = async () => {
    // The handler sleeps SIGINT_GRACE_MS between the SIGINT and the
    // SIGKILL escalation — run it under fake timers and fast-forward the
    // fixed grace so the suite does not pay real 500 ms per shutdown test.
    vi.useFakeTimers();
    try {
      const p = (async () => {
        for (const h of handlers["session_shutdown"] ?? []) {
          await h({ type: "session_shutdown" });
        }
      })();
      // By the time the IIFE suspends, the handler has synchronously
      // reached its grace sleep (or returned early) — fast-forward it.
      await vi.advanceTimersByTimeAsync(SIGINT_GRACE_MS);
      await p;
    } finally {
      vi.useRealTimers();
    }
  };

  const portScanCalls = async () => {
    const cp = await import("node:child_process");
    const calls = (cp.spawnSync as any).mock.calls as Array<unknown[]>;
    return calls.filter(
      (c) => String(c[0]).includes("lsof") || String(c[0]).includes("netstat"),
    );
  };

  beforeEach(() => {
    __resetInspectForTests();
    mockState.portOpen = false;
    mockState.started.length = 0;
    mockState.lastChild = null;
    mockState.nextPid = 424242;
    mockState.skipPid = false;
    loadExtension();
    // The recorded pid: deliverable for real signals, but DEAD for the
    // liveness probe (signal 0 throws ESRCH) — so no SIGKILL escalation
    // after the SIGINT in the first two tests.
    killSpy = vi.spyOn(process, "kill").mockImplementation(((
      _pid: number,
      signal?: NodeJS.Signals | number,
    ) => {
      if (signal === 0) {
        const err: any = new Error("kill ESRCH");
        err.code = "ESRCH";
        throw err;
      }
      return true;
    }) as any);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    __resetInspectForTests();
  });

  it("kills the recorded pid (SIGINT, no escalation, no port scan) when this session started the server", async () => {
    const ok = await startServer(() => {});
    expect(ok).toBe(true);
    expect(mockState.started).toHaveLength(1);

    await fireShutdown();

    expect(killSpy).toHaveBeenCalledWith(424242, "SIGINT");
    expect(killSpy).not.toHaveBeenCalledWith(424242, "SIGKILL");
    expect(await portScanCalls()).toHaveLength(0);
  });

  it("kills nothing and scans no port when the port was pre-occupied", async () => {
    mockState.portOpen = true; // someone else's server already up
    const ok = await startServer(() => {});
    expect(ok).toBe(true);
    expect(mockState.started).toHaveLength(0); // we spawned nothing

    await fireShutdown();

    expect(killSpy).not.toHaveBeenCalled();
    expect(await portScanCalls()).toHaveLength(0);
  });

  it("escalates to SIGKILL when the recorded pid survives the SIGINT grace", async () => {
    (killSpy as any).mockImplementation(() => true); // pid stays alive
    // The SIGKILL escalation first verifies via `ps -o etime=` that the pid
    // still hosts a process started ~now (our server); report 2s elapsed.
    const cp = await import("node:child_process");
    (cp.spawnSync as any).mockImplementation(((
      cmd: string,
      _args?: readonly string[],
    ) => {
      if (String(cmd) === "ps")
        return { stdout: "00:00:02", stderr: "", status: 0, error: undefined };
      return {};
    }) as any);
    await startServer(() => {});
    await fireShutdown();
    expect(killSpy).toHaveBeenCalledWith(424242, "SIGINT");
    expect(killSpy).toHaveBeenCalledWith(424242, "SIGKILL");
  });

  it("skips SIGKILL when the pid is alive but started well before our spawn (recycled pid)", async () => {
    (killSpy as any).mockImplementation(() => true); // pid stays alive
    // The pid now hosts a process that has been running 99 days — long
    // before our spawn: the OS recycled it, so the escalation must stand down.
    const cp = await import("node:child_process");
    (cp.spawnSync as any).mockImplementation(((
      cmd: string,
      _args?: readonly string[],
    ) => {
      if (String(cmd) === "ps")
        return {
          stdout: "99-00:00:00",
          stderr: "",
          status: 0,
          error: undefined,
        };
      return {};
    }) as any);
    await startServer(() => {});
    await fireShutdown();
    expect(killSpy).toHaveBeenCalledWith(424242, "SIGINT");
    expect(killSpy).not.toHaveBeenCalledWith(424242, "SIGKILL");
    expect(await portScanCalls()).toHaveLength(0);
  });

  it("never signals a stale pid after the server died mid-session", async () => {
    await startServer(() => {});
    mockState.portOpen = false; // server released the port
    mockState.lastChild.exitHandler(); // server process exits on its own
    await fireShutdown();
    expect(killSpy).not.toHaveBeenCalled();
    expect(await portScanCalls()).toHaveLength(0);
  });

  it("a newer server's bookkeeping survives a late duplicate exit of an older server", async () => {
    await startServer(() => {}); // A
    const a = mockState.lastChild;
    const bPid = mockState.nextPid; // next spawn gets pid 424243
    mockState.portOpen = false; // A released the port
    a.exitHandler(); // A exits (clears its own bookkeeping)
    await startServer(() => {}); // B — re-records bookkeeping
    const b = mockState.lastChild;
    expect(b.pid).toBe(bPid);
    a.exitHandler(); // late duplicate exit event for A
    await fireShutdown();
    expect(killSpy).toHaveBeenCalledWith(b.pid, "SIGINT");
    expect(killSpy).not.toHaveBeenCalledWith(a.pid, "SIGINT");
    expect(killSpy).not.toHaveBeenCalledWith(a.pid, "SIGKILL");
  });

  it("concurrent startServer calls share one in-flight start (double-spawn race)", async () => {
    const [a, b] = await Promise.all([
      startServer(() => {}),
      startServer(() => {}),
    ]);
    expect(a).toBe(true);
    expect(b).toBe(true);
    // ONE spawn despite both calls passing the free-port probe: the second
    // call shared the first's in-flight start instead of double-spawning.
    // (Unfixed, the EADDRINUSE loser could be the RECORDED spawn — its exit
    // handler clears the bookkeeping and the survivor is never recorded, so
    // session_shutdown would kill nothing.)
    expect(mockState.started).toHaveLength(1);
    await fireShutdown();
    expect(killSpy).toHaveBeenCalledWith(424242, "SIGINT");
    expect(killSpy).not.toHaveBeenCalledWith(424242, "SIGKILL");
  });

  it("records nothing when the spawn has no pid (never kills an unknown pid)", async () => {
    mockState.skipPid = true; // child.pid is undefined at record time
    const ok = await startServer(() => {});
    expect(ok).toBe(true); // the (mock) server bound the port
    expect(mockState.started).toHaveLength(1);

    await fireShutdown();

    expect(killSpy).not.toHaveBeenCalled();
    expect(await portScanCalls()).toHaveLength(0);
  });

  it("prepends the resolved heap cap flag to the server spawn argv", async () => {
    const saved = process.env.LITTLE_CODER_MAX_OLD_SPACE_MB;
    delete process.env.LITTLE_CODER_MAX_OLD_SPACE_MB;
    try {
      // Unset env -> the machine-derived default (same os.totalmem() this
      // test process sees, so the expectation is self-consistent).
      await startServer(() => {});
      expect(mockState.started[0].args).toEqual([
        `--max-old-space-size=${defaultOldSpaceMb()}`,
        expect.stringContaining("server.js"),
      ]);

      process.env.LITTLE_CODER_MAX_OLD_SPACE_MB = "0"; // cap disabled
      __resetInspectForTests();
      mockState.portOpen = false;
      mockState.started.length = 0;
      await startServer(() => {});
      expect(mockState.started[0].args).toEqual([
        expect.stringContaining("server.js"),
      ]);
    } finally {
      if (saved === undefined) delete process.env.LITTLE_CODER_MAX_OLD_SPACE_MB;
      else process.env.LITTLE_CODER_MAX_OLD_SPACE_MB = saved;
    }
  });
});

describe("parseEtimeSeconds", () => {
  const cases: Array<[string, number | null]> = [
    ["00:00:02", 2],
    ["05:11", 311],
    ["02:05:11", 7511],
    ["1-02:05:11", 93911],
    ["23:59:59", 86399],
    ["abc", null],
    ["", null],
    ["1:2:3:4", null],
    ["99:00:00", 356400],
  ];
  it.each(cases)("parses %j", (input, expected) => {
    expect(parseEtimeSeconds(input)).toBe(expected);
  });
});

// ---------------------------------------------------------------------------
// pidStartMatchesSpawn — the fail-safe gating the SIGKILL escalation
// ("never SIGKILL a recycled pid"). Every failure mode must resolve to
// false (skip the kill), never to a kill of an unverified process.
// ---------------------------------------------------------------------------
describe("pidStartMatchesSpawn (SIGKILL escalation fail-safe)", () => {
  const expectFalse = async (impl: (cmd: string) => unknown) => {
    const cp = await import("node:child_process");
    (cp.spawnSync as any).mockImplementation(impl);
    expect(pidStartMatchesSpawn(424242, Date.now())).toBe(false);
  };

  it("true: ps etime within tolerance of the recorded spawn time", async () => {
    const cp = await import("node:child_process");
    (cp.spawnSync as any).mockImplementation(((cmd: string) => {
      if (String(cmd) === "ps")
        return { stdout: "00:00:02", stderr: "", status: 0 };
      return {};
    }) as any);
    expect(pidStartMatchesSpawn(424242, Date.now())).toBe(true);
  });

  it("false: the pid is already gone (empty ps stdout)", () =>
    expectFalse(((cmd: string) => {
      if (String(cmd) === "ps") return { stdout: "", stderr: "", status: 1 };
      return {};
    }) as any));

  it("false: ps is missing (spawn error, null stdout)", () => {
    const err: any = new Error("spawn ps ENOENT");
    err.code = "ENOENT";
    return expectFalse(((cmd: string) => {
      if (String(cmd) === "ps")
        return { stdout: null, stderr: "", status: null, error: err };
      return {};
    }) as any);
  });

  it("false: unparseable etime output (warns, skips the kill)", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await expectFalse(((cmd: string) => {
        if (String(cmd) === "ps")
          return { stdout: "garbage", stderr: "", status: 0 };
        return {};
      }) as any);
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it("false: the ps invocation itself throws (warns, skips the kill)", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await expectFalse(((cmd: string) => {
        if (String(cmd) === "ps") throw new Error("boom");
        return {};
      }) as any);
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it("false: etime far outside tolerance (the OS recycled the pid)", () =>
    expectFalse(((cmd: string) => {
      if (String(cmd) === "ps")
        return { stdout: "99-00:00:00", stderr: "", status: 0 };
      return {};
    }) as any));
});
