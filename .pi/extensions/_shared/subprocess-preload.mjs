import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { registerChildProcess } from "./subprocess.ts";

/** @type {typeof globalThis & {__littleCoderSubprocessPreloadInstalled?: boolean}} */
const preloadGlobal = globalThis;

// LITTLE_CODER_TIMING=1: report this preload's own evaluation cost (the
// --import critical path before pi's entry starts). Gated so normal runs
// stay silent; never throws.
try {
  if (process.env.LITTLE_CODER_TIMING === "1") {
    const t0 = performance.now();
    process.nextTick(() => {
      try {
        process.stderr.write(
          `little-coder launch timing: preload=${Math.max(0, Math.round(performance.now() - t0))}ms\n`,
        );
      } catch {
        // ignore
      }
    });
  }
} catch {
  // observability must never break startup
}

if (!preloadGlobal.__littleCoderSubprocessPreloadInstalled) {
  preloadGlobal.__littleCoderSubprocessPreloadInstalled = true;
  const originalSpawn = childProcess.spawn;
  childProcess.spawn = /** @type {typeof childProcess.spawn} */ (
    /**
     * @param {string} command
     * @param {(string | string[]) | import("node:child_process").SpawnOptions} [args]
     * @param {import("node:child_process").SpawnOptions} [options]
     */
    function littleCoderTrackedSpawn(command, args, options) {
      const normalizedArgs = Array.isArray(args) ? args : [];
      const normalizedOptions = Array.isArray(args) ? options : args;
      // Forward the ORIGINAL arity (spawn is variadic: (command[, args][, options]))
      // without typing `arguments`. Single-signature cast: `.call` with a
      // variadic count breaks TS overload resolution on spawn's overloads.
      const spawnImpl =
        /** @type {(command: string, ...rest: unknown[]) => import("node:child_process").ChildProcess} */
        (originalSpawn);
      const child =
        args === undefined
          ? spawnImpl(command)
          : options === undefined
            ? spawnImpl(command, args)
            : spawnImpl(command, args, options);
      try {
        registerChildProcess(
          child,
          String(command),
          normalizedArgs.map(String),
          {
            cwd:
              normalizedOptions && typeof normalizedOptions === "object"
                ? normalizedOptions.cwd
                : undefined,
          },
        );
      } catch {
        // Never let observability break process startup.
      }
      return child;
    }
  );
  syncBuiltinESMExports();
}
