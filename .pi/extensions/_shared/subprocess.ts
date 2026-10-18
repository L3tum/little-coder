import {
  spawn,
  type ChildProcess,
  type SpawnOptions,
} from "node:child_process";

export type ManagedSubprocessStatus =
  "running" | "exited" | "error" | "stopping";

export interface ManagedSubprocess {
  id: number;
  name: string;
  command: string;
  args: string[];
  cwd?: string;
  pid?: number;
  startedAt: number;
  stoppedAt?: number;
  status: ManagedSubprocessStatus;
  exitCode?: number | null;
  signal?: NodeJS.Signals | null;
  error?: string;
  child: ChildProcess;
}

export interface StartSubprocessOptions extends SpawnOptions {
  name?: string;
}

export interface RegisterSubprocessOptions {
  name?: string;
  cwd?: SpawnOptions["cwd"];
}

// ---------------------------------------------------------------------------
// Shared (cross-instance) subprocess registry
// ---------------------------------------------------------------------------
// Cross-instance dedup (Lever 5): pi's per-extension jiti loader creates ONE
// module instance per importing extension (moduleCache: false), and the
// `--import` preload (subprocess-preload.mjs, loaded via native ESM) gets a
// SEPARATE instance of this file — so each instance used to carry its own
// child map, id counter, and child→id WeakMap (the registry existed ×2,
// invisible to the other). The registry therefore lives on globalThis under
// the documented key `__littleCoderSubprocessRegistry` (repo idiom: see
// `__littleCoderSessionOutlineCache` in _shared/session-history.ts and
// `__littleCoderSubprocessPreloadInstalled` in _shared/subprocess-preload.mjs)
// so every instance — preload, jiti extensions, and the session-store-meter
// /memory command — sees the SAME set of live children. Shape: `{ processes:
// Map<id, ManagedSubprocess>, nextId: number, childIds: WeakMap<child, id>,
// childStartedAt: WeakMap<child, startedAt> }`; entries still self-remove on
// exit/error, so the shared map stays bounded by the live child count.
const SUBPROCESS_REGISTRY_GLOBAL_KEY = "__littleCoderSubprocessRegistry";

export interface SubprocessRegistry {
  processes: Map<number, ManagedSubprocess>;
  nextId: number;
  childIds: WeakMap<ChildProcess, number>;
  childStartedAt: WeakMap<ChildProcess, number>;
}

function subprocessRegistry(): SubprocessRegistry {
  const g = globalThis as Record<string, unknown>;
  let reg = g[SUBPROCESS_REGISTRY_GLOBAL_KEY] as SubprocessRegistry | undefined;
  if (
    !reg ||
    typeof reg !== "object" ||
    !(reg.processes instanceof Map) ||
    !(reg.childIds instanceof WeakMap) ||
    !(reg.childStartedAt instanceof WeakMap) ||
    typeof reg.nextId !== "number"
  ) {
    reg = {
      processes: new Map(),
      nextId: 1,
      childIds: new WeakMap(),
      childStartedAt: new WeakMap(),
    };
    g[SUBPROCESS_REGISTRY_GLOBAL_KEY] = reg;
  }
  return reg;
}

/**
 * Test hook: the shared backing store — the identical object stored on
 * `globalThis.__littleCoderSubprocessRegistry` (seed/assert the dedup).
 */
export function __getSubprocessRegistry(): SubprocessRegistry {
  return subprocessRegistry();
}

function unregisterWhenDone(entry: ManagedSubprocess): void {
  let finalized = false;

  const finalize = () => {
    if (finalized) return;
    finalized = true;
    entry.stoppedAt = Date.now();
    subprocessRegistry().processes.delete(entry.id);
  };

  entry.child.once("error", (err) => {
    entry.status = "error";
    entry.error = err.message;
    finalize();
  });

  entry.child.once("close", (code, signal) => {
    if (!finalized) {
      entry.status = code === 0 ? "exited" : "error";
      entry.exitCode = code;
      entry.signal = signal;
    }
    finalize();
  });
}

export function registerChildProcess(
  child: ChildProcess,
  command: string,
  args: readonly string[] = [],
  options: RegisterSubprocessOptions = {},
): ManagedSubprocess {
  const reg = subprocessRegistry();
  const existingId = reg.childIds.get(child);
  if (existingId !== undefined) {
    const existing = reg.processes.get(existingId);
    if (existing) {
      existing.name = options.name || existing.name;
      existing.command = command || existing.command;
      existing.args = [...args];
      if (typeof options.cwd === "string") existing.cwd = options.cwd;
      return existing;
    }
    // API defense (unreachable in the current call graph): re-registration of an
    // already-finalized child. The preload registers each child exactly once at
    // spawn, and startSubprocess's follow-up registration runs back-to-back while
    // the child is still live (hitting the live-entry branch above) — so no
    // caller today can present a finished child here. Kept as a guard for any
    // future re-registration: "close" will never fire again, so a fresh "running"
    // entry would leak as running forever. Return a terminal bookkeeping entry
    // instead — kept OUT of the live map (which stays bounded by live children)
    // and without re-attaching exit listeners. startedAt is carried over from the
    // ORIGINAL registration (childStartedAt) so the terminal entry reports the
    // process's true lifetime, not ~0.
    const entry: ManagedSubprocess = {
      id: existingId, // stable: the original id for this child
      name: options.name || command,
      command,
      args: [...args],
      cwd: typeof options.cwd === "string" ? options.cwd : undefined,
      pid: child.pid,
      startedAt: reg.childStartedAt.get(child) ?? Date.now(),
      status:
        typeof child.exitCode === "number" ||
        typeof child.signalCode === "string"
          ? "exited"
          : "error",
      exitCode: child.exitCode ?? null,
      signal: child.signalCode ?? null,
      stoppedAt: Date.now(),
      child,
    };
    return entry;
  }

  const entry: ManagedSubprocess = {
    id: reg.nextId++,
    name: options.name || command,
    command,
    args: [...args],
    cwd: typeof options.cwd === "string" ? options.cwd : undefined,
    pid: child.pid,
    startedAt: Date.now(),
    status: "running",
    child,
  };
  reg.processes.set(entry.id, entry);
  reg.childIds.set(child, entry.id);
  reg.childStartedAt.set(child, entry.startedAt);
  unregisterWhenDone(entry);
  return entry;
}

export function startSubprocess(
  command: string,
  args: readonly string[] = [],
  options: StartSubprocessOptions = {},
): ManagedSubprocess {
  const { name, ...spawnOptions } = options;
  const child = spawn(command, [...args], spawnOptions);
  return registerChildProcess(child, command, args, {
    name,
    cwd: spawnOptions.cwd,
  });
}

export const StartSubprocess = startSubprocess;

export function listSubprocesses(): ManagedSubprocess[] {
  return [...subprocessRegistry().processes.values()].sort(
    (a, b) => a.id - b.id,
  );
}

export function stopSubprocess(
  id: number,
  signal: NodeJS.Signals = "SIGTERM",
): boolean {
  const reg = subprocessRegistry();
  const entry = reg.processes.get(id);
  if (!entry) return false;
  entry.status = "stopping";
  try {
    entry.child.kill(signal);
    return true;
  } catch (err) {
    if (!entry.stoppedAt) {
      entry.status = "error";
      entry.error = err instanceof Error ? err.message : String(err);
      entry.stoppedAt = Date.now();
    }
    reg.processes.delete(id);
    return false;
  }
}

export function stopAllSubprocesses(): void {
  for (const entry of listSubprocesses()) stopSubprocess(entry.id);
}

/** Reset internal state. Intended for test cleanup only. */
export function __resetForTests(): void {
  const reg = subprocessRegistry();
  reg.processes.clear();
  reg.nextId = 1;
  // Replace (not just rely on GC): stale child→id pairs from a previous
  // test must not survive into the next one.
  reg.childIds = new WeakMap();
  reg.childStartedAt = new WeakMap();
}
