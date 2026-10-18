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
  // assigned) — exercises the "record the handle anyway (kill via the
  // handle is a safe no-op until the process exists)" path.
  skipPid: false,
  // The fake server's SIGINT behavior: true = it dies on SIGINT (normal);
  // false = it ignores SIGINT (stubborn — exercises the SIGKILL escalation).
  dieOnSigint: true,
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
        // The handle's own exit state — the extension's SIGKILL-escalation
        // gate reads these (null while the process is alive).
        exitCode: null,
        signalCode: null,
        // Signals delivered to the handle (asserted by the tests).
        killed: [] as Array<string | undefined>,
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
        kill: (signal?: NodeJS.Signals) => {
          child.killed.push(signal);
          if (signal === "SIGINT" && mockState.dieOnSigint) {
            // SIGINT took: report the exit on the handle (the real
            // process would emit 'exit' and Node would set these).
            child.exitCode = 0;
            child.signalCode = "SIGINT";
            child.exitHandler?.();
          }
          return true;
        },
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
// Auto-stop on session_shutdown: kill ONLY the server THIS session spawned,
// via the retained ChildProcess handle (SIGINT → 500ms grace → SIGKILL if
// still alive). The handle is the process identity — no pid lookup, no
// ps/PowerShell probe, and a reused pid number can never mislead it. A
// pre-occupied port (someone else's server) is never killed and the auto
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
    mockState.dieOnSigint = true;
    loadExtension();
    // Canary: the handle-based auto-stop path must NEVER signal via a raw
    // pid number (process.kill) — only via the retained ChildProcess
    // handle, which cannot hit a recycled pid.
    killSpy = vi.spyOn(process, "kill");
  });

  afterEach(() => {
    vi.restoreAllMocks();
    __resetInspectForTests();
  });

  it("kills the recorded server (SIGINT, no escalation, no port scan) when this session started the server", async () => {
    const ok = await startServer(() => {});
    expect(ok).toBe(true);
    expect(mockState.started).toHaveLength(1);
    const server = mockState.lastChild;

    await fireShutdown();

    // The default fake server dies on SIGINT → no escalation.
    expect(server.killed).toEqual(["SIGINT"]);
    expect(killSpy).not.toHaveBeenCalled(); // no raw-pid signaling
    expect(await portScanCalls()).toHaveLength(0);
  });

  it("kills nothing and scans no port when the port was pre-occupied", async () => {
    mockState.portOpen = true; // someone else's server already up
    const ok = await startServer(() => {});
    expect(ok).toBe(true);
    expect(mockState.started).toHaveLength(0); // we spawned nothing
    expect(mockState.lastChild).toBeNull(); // nothing recorded

    await fireShutdown();

    expect(killSpy).not.toHaveBeenCalled();
    expect(await portScanCalls()).toHaveLength(0);
  });

  it("escalates to SIGKILL when the server survives the SIGINT grace", async () => {
    mockState.dieOnSigint = false; // the server ignores SIGINT
    await startServer(() => {});
    const server = mockState.lastChild;
    await fireShutdown();
    expect(server.killed).toEqual(["SIGINT", "SIGKILL"]);
    expect(killSpy).not.toHaveBeenCalled();
    expect(await portScanCalls()).toHaveLength(0);
  });

  it("signals only the CURRENT server's handle when its pid number was reused", async () => {
    // A: our first server. It dies mid-session — after which the OS may
    // hand its pid number to any new process.
    await startServer(() => {});
    const a = mockState.lastChild;
    mockState.portOpen = false; // A released the port
    a.exitHandler(); // A exits (clears its own bookkeeping)
    // B: a new server whose fake pid allocator reuses the SAME number —
    // same number, different process. A pid-based kill would be ambiguous.
    mockState.nextPid = a.pid;
    await startServer(() => {});
    const b = mockState.lastChild;
    expect(b.pid).toBe(a.pid);
    expect(a).not.toBe(b);

    await fireShutdown();

    // Only B's handle is signaled — A's exited handle is never touched,
    // even though both share a pid number.
    expect(b.killed).toEqual(["SIGINT"]);
    expect(a.killed).toEqual([]);
    expect(killSpy).not.toHaveBeenCalled();
    expect(await portScanCalls()).toHaveLength(0);
  });

  it("never signals after the server died mid-session", async () => {
    await startServer(() => {});
    mockState.portOpen = false; // server released the port
    mockState.lastChild.exitHandler(); // server process exits on its own
    await fireShutdown();
    expect(mockState.lastChild.killed).toEqual([]);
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
    expect(b.killed).toEqual(["SIGINT"]);
    expect(a.killed).toEqual([]);
    expect(killSpy).not.toHaveBeenCalled();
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
    expect(mockState.lastChild.killed).toEqual(["SIGINT"]);
    expect(killSpy).not.toHaveBeenCalled();
  });

  it("records the handle even when the spawn has no pid (kill via the handle is a safe no-op)", async () => {
    mockState.skipPid = true; // child.pid is undefined at record time
    const ok = await startServer(() => {});
    expect(ok).toBe(true); // the (mock) server bound the port
    expect(mockState.started).toHaveLength(1);
    const server = mockState.lastChild;
    expect(server.pid).toBeUndefined();

    await fireShutdown();

    // The handle was recorded and signaled — a raw-pid path would have had
    // nothing to target here (the old "never kill an unknown pid" case).
    expect(server.killed).toEqual(["SIGINT"]);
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
