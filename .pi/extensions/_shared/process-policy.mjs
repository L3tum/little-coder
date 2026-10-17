import { existsSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { totalmem } from "node:os";

// ---------------------------------------------------------------------------
// Per-process Node heap cap (LITTLE_CODER_MAX_OLD_SPACE_MB)
// ---------------------------------------------------------------------------
// One env knob, with IDENTICAL semantics at every real spawn site: the
// launcher (bin/little-coder.mjs) and the subagent runner
// (.pi/extensions/subagent/runner.ts — its children bypass the launcher and
// run `node <piEntry>` directly). The launcher exports the RESOLVED value to
// its children, and the runner spreads ...process.env, so every depth of the
// process tree resolves the same cap:
//   unset/empty         -> machine-derived default (see defaultOldSpaceMb)
//   0                   -> cap disabled (V8's dynamic default)
//   invalid or negative -> machine-derived default (fail-safe: capped)
//   above 2^43 MB       -> machine-derived default (V8 64-bit byte overflow)
// See docs/architecture.md ("Memory & concurrency").
const MAX_OLD_SPACE_ENV = "LITTLE_CODER_MAX_OLD_SPACE_MB";

/** Hard ceiling for the machine-derived default, in MB. */
export const MAX_DEFAULT_OLD_SPACE_MB = 4096;

/** Floor so 1-4 GB machines still get a usable cap, in MB. */
export const MIN_DEFAULT_OLD_SPACE_MB = 512;

/**
 * Largest ACCEPTED cap, in MB: 2^43 (8 EiB — far above any real machine).
 * `--max-old-space-size=<mb>` is multiplied by 2^20 into a 64-bit BYTE count
 * inside V8, so mb values near 2^44 overflow that count: empirically (node
 * v22.22.3) some values in [~2^44, 2^53) crash node at startup (SIGTRAP in
 * GC during deserialization) and others silently fall back to a ~47 MB heap
 * — either way the whole spawned tree is unusable. Capping at 2^43 keeps the
 * byte product within the signed 64-bit range, so every accepted value is
 * either representable or clamped to "effectively unbounded", never broken.
 */
export const MAX_ACCEPTED_OLD_SPACE_MB = 2 ** 43;

/**
 * Machine-derived default old-space cap in MB: a quarter of system RAM
 * (four concurrently capped children fit in RAM), clamped to
 * [MIN_DEFAULT_OLD_SPACE_MB, MAX_DEFAULT_OLD_SPACE_MB].
 *
 * The old fixed 2048 default HALVED the old-space Node would otherwise give
 * on 8-16 GB machines (steady-state GC tax, reachable ~2 GB hard OOMs) while
 * leaving small machines under-capped. A quarter of RAM keeps 8 concurrent
 * capped children at 2x system RAM worst case (visible via /memory's
 * worst-case line) while capping any single process at 4 GB.
 *
 * `totalMemBytes` is injectable for deterministic tests; it defaults to
 * `os.totalmem()` — the same value any consumer in this process resolves.
 */
export function defaultOldSpaceMb(totalMemBytes = totalmem()) {
  const totalMb = Math.floor(Number(totalMemBytes) / (1024 * 1024));
  return Math.min(
    MAX_DEFAULT_OLD_SPACE_MB,
    Math.max(MIN_DEFAULT_OLD_SPACE_MB, Math.floor(totalMb / 4)),
  );
}

/**
 * Resolved old-space cap in MB (0 = disabled). Unset/empty/invalid/negative
 * or out-of-range (above MAX_ACCEPTED_OLD_SPACE_MB — see that constant for
 * the V8 64-bit byte-overflow reasoning) input resolves to the
 * machine-derived default (fail-safe: capped, never larger).
 */
export function resolveMaxOldSpaceMb(
  env = process.env,
  totalMemBytes = totalmem(),
) {
  const raw = env[MAX_OLD_SPACE_ENV];
  if (raw === undefined || String(raw).trim() === "") {
    return defaultOldSpaceMb(totalMemBytes);
  }
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) return defaultOldSpaceMb(totalMemBytes);
  // Upper bound: above 2^43 MB the V8 byte product (mb × 2^20) wraps or
  // overflows 64 bits — node then either dies before any code runs or
  // boots with a ~47 MB heap (verified on node v22.22.3). Fail safe to the
  // machine-derived default instead of emitting a flag that breaks every
  // descendant in the process tree.
  if (n > MAX_ACCEPTED_OLD_SPACE_MB) return defaultOldSpaceMb(totalMemBytes);
  return n; // 0 = disabled
}

/**
 * `--max-old-space-size=<mb>` node CLI flag for the resolved cap, or null
 * when the cap is disabled (`0`). Prepend it as the FIRST argv element —
 * a valid Node V8 option position, before `--import` and the entry script.
 */
export function heapCapArg(env = process.env, totalMemBytes = totalmem()) {
  const mb = resolveMaxOldSpaceMb(env, totalMemBytes);
  return mb > 0 ? `--max-old-space-size=${mb}` : null;
}

/**
 * Whether the cwd project AGENTS.md should be appended ON TOP of the base
 * system prompt: true when the append file exists and either the base file
 * is missing or the two resolve to different real files (symlink-aware, so
 * a cwd AGENTS.md symlinked to the bundled one is not loaded twice). The
 * top-level launcher (bin/little-coder.mjs) and the subagent runner apply
 * the SAME check so children get the project AGENTS.md with the parent's
 * exact behaviour instead of a duplicated (driftable) copy.
 */
export function shouldAppendSystemPrompt(systemPromptPath, appendPromptPath) {
  if (!appendPromptPath || !existsSync(appendPromptPath)) return false;
  if (!systemPromptPath || !existsSync(systemPromptPath)) return true;
  try {
    return realpathSync(systemPromptPath) !== realpathSync(appendPromptPath);
  } catch {
    return resolve(systemPromptPath) !== resolve(appendPromptPath);
  }
}
