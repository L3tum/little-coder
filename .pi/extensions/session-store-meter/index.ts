import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { statSync } from "node:fs";
import { getHeapStatistics } from "node:v8";

import {
  IN_MEMORY_ESTIMATE_FACTOR,
  addEntries,
  emptyMeasure,
  formatBytes,
  formatMemoryReport,
  measureEntries,
  shouldWarn,
  warnMessage,
  type StoreMeasure,
} from "./meter.ts";
import { listSubprocesses } from "../_shared/subprocess.js";
import { parseBoolean } from "../_shared/parse-boolean.ts";
// The effective child-process concurrency: the configured global cap
// (little_coder.max_concurrency) lowered by the free-RAM budget. /memory
// uses it to surface the worst-case tree (heap limit × concurrency).
import { effectiveMaxConcurrency } from "../_shared/concurrency.mjs";
import { getMaxConcurrency } from "../_shared/little-coder-settings.mjs";

/**
 * session-store-meter
 *
 * pi core's in-memory session store is append-only: every entry (messages,
 * tool results, compaction summaries) stays resident until `/new` or a
 * restart — compaction only shrinks what gets sent to the model. This
 * extension makes that growth visible:
 *
 *   - Footer: `store 84MB` — estimated in-memory footprint of the current
 *     session store (measured live-entry bytes × UTF-16/object-overhead
 *     factor), updated after turns and as tool results land.
 *
 * The live entries are measured directly (sessionManager.getEntries()),
 * not via the session file: little-coder's store-prune patch empties
 * pre-compaction content payloads in memory while the on-disk file is
 * deliberately kept full (it is the rehydrate source for branching), so
 * the file size only reflects the live store before any compaction.
 * When entries cannot be measured, the file size is used as a fallback
 * proxy (the pre-prune relationship).
 *   - One-time warning when the estimate crosses
 *     LITTLE_CODER_SESSION_STORE_WARN_MB (default 500): "/new releases the
 *     store; history stays searchable via /pi-vcc-recall."
 *   - `/store` command: entry count, serialized vs in-memory size, per-type
 *     breakdown, session file path.
 *   - `/memory` command: this process's memory (rss/heap/heap limit via
 *     v8.heap_size_limit — shows the effective --max-old-space-size cap),
 *     the same session-store estimate /store shows, and the live tracked
 *     child processes (name/pid/age) from the shared subprocess registry
 *     (`globalThis.__littleCoderSubprocessRegistry`). No new env vars.
 *
 * Opt out with LITTLE_CODER_NO_SESSION_STORE_METER=1.
 */

const STATUS_KEY = "session-store";
const THROTTLE_MS = 2000;
const DEFAULT_WARN_MB = 500;

const DISABLED =
  parseBoolean(process.env.LITTLE_CODER_NO_SESSION_STORE_METER) === true;

function warnThresholdBytes(): number {
  const raw = process.env.LITTLE_CODER_SESSION_STORE_WARN_MB;
  if (!raw) return DEFAULT_WARN_MB * 1024 * 1024;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n * 1024 * 1024 : 0; // 0 = disable
}

export default function (pi: ExtensionAPI): void {
  if (DISABLED) return;

  const warnThreshold = warnThresholdBytes();

  let lastFileBytes = 0; // last observed session-file size
  let lastMemEstimate = 0;
  let lastShown = "";
  let lastUpdateAt = 0;
  let hasWarned = false;
  let hasSeenSession = false;

  // Incremental measurement cache: the live store is APPEND-ONLY between
  // the reset points below (session_start / session_compact / switch /
  // shutdown), so a refresh re-serializes only the entries appended since
  // the last measurement (O(new), not O(store) — a full re-measure every
  // forced refresh is O(n²) over a long session, peaking exactly at the
  // warn threshold this meter exists for). session_compact resets the
  // cache because the store-prune patch empties pre-boundary payloads IN
  // PLACE (same entries, smaller bytes — the cached baseline would then
  // overestimate until the next reset).
  let measuredCount = 0; // entries folded into measuredBaseline
  let measuredBaseline = emptyMeasure();

  function resetMeasureCache(): void {
    measuredCount = 0;
    measuredBaseline = emptyMeasure();
  }

  /** Stat the current session file; fall back to the last known size. */
  function currentFileBytes(ctx: ExtensionContext): number {
    try {
      const file = ctx.sessionManager.getSessionFile();
      if (file) return statSync(file).size;
    } catch {
      // File may not exist yet (brand-new session) or be unreadable —
      // the meter must never disturb the agent.
    }
    return lastFileBytes;
  }

  /**
   * Measure the live in-memory store: serialized bytes of the entries the
   * process actually holds. little-coder's store-prune patch empties
   * pre-compaction payloads in memory without touching the file, so after
   * a compaction this is (much) smaller than the file. Returns 0 when the
   * entries cannot be measured (caller falls back to the file proxy).
   *
   * Incremental: between reset points the store is append-only, so only
   * the suffix appended since the last call is serialized (see the cache
   * note above). A shrink (store replaced without a reset event) or a
   * fresh reset forces a one-time full re-measure.
   */
  function currentLiveBytes(ctx: ExtensionContext): number {
    try {
      const entries = ctx.sessionManager.getEntries() as readonly unknown[];
      if (!Array.isArray(entries) || entries.length === 0) return 0;
      if (entries.length < measuredCount) {
        // Shrank without a reset event (defensive) — re-measure from zero.
        resetMeasureCache();
      }
      if (entries.length > measuredCount) {
        addEntries(measuredBaseline, entries.slice(measuredCount));
        measuredCount = entries.length;
      }
      return measuredBaseline.bytes;
    } catch {
      return 0; // best-effort — the meter must never disturb the agent
    }
  }

  function refresh(ctx: ExtensionContext, force: boolean): void {
    const now = Date.now();
    if (!force && now - lastUpdateAt < THROTTLE_MS) return;
    lastUpdateAt = now;

    const fileBytes = currentFileBytes(ctx);
    lastFileBytes = fileBytes;
    const liveBytes = currentLiveBytes(ctx);
    // Live entries are the true store footprint; the file size is only a
    // proxy when they cannot be measured (it stays full by design — see
    // currentLiveBytes).
    const memEstimate = Math.round(
      (liveBytes > 0 ? liveBytes : fileBytes) * IN_MEMORY_ESTIMATE_FACTOR,
    );

    if (ctx.hasUI) {
      const text = fileBytes > 0 ? `store ${formatBytes(memEstimate)}` : "";
      if (text !== lastShown) {
        lastShown = text;
        ctx.ui.setStatus(STATUS_KEY, text || undefined);
      }

      if (!hasWarned && warnThreshold > 0) {
        const justCrossed = hasSeenSession
          ? shouldWarn(lastMemEstimate, memEstimate, warnThreshold)
          : memEstimate >= warnThreshold; // resumed into an already-large store
        if (justCrossed) {
          hasWarned = true;
          ctx.ui.notify(
            warnMessage(memEstimate, Math.round(warnThreshold / 1024 / 1024)),
            "warning",
          );
        }
      }
    }

    lastMemEstimate = memEstimate;
    hasSeenSession = true;
  }

  function reset(ctx: ExtensionContext, force: boolean): void {
    lastFileBytes = 0;
    lastMemEstimate = 0;
    lastShown = "";
    hasWarned = false;
    hasSeenSession = false;
    resetMeasureCache();
    refresh(ctx, force);
  }

  /**
   * Measure the live session store (best-effort — never disturbs the agent).
   * Shared estimate path for both /store and /memory: serialized bytes of
   * the in-memory entries, × IN_MEMORY_ESTIMATE_FACTOR at the call site.
   */
  function measureStore(ctx: ExtensionContext): StoreMeasure {
    try {
      const entries = ctx.sessionManager.getEntries() as readonly unknown[];
      if (Array.isArray(entries)) return measureEntries(entries);
    } catch {
      // measurement is best-effort
    }
    return emptyMeasure();
  }

  pi.on("session_start", (_event, ctx) => reset(ctx, true));

  // Store only grows while entries land: update as tool results arrive
  // (throttled) and always at the quiet points.
  pi.on("tool_result", (_event, ctx) => refresh(ctx, false));
  pi.on("turn_end", (_event, ctx) => refresh(ctx, true));
  // Compaction prunes pre-boundary payloads IN PLACE (entries keep their
  // positions, their content shrinks) — reset the incremental cache so the
  // pruned store is measured once in full, then incrementally again.
  // ORDERING PIN: any FUTURE patch that mutates entry contents in place
  // without a count change MUST resetMeasureCache() before (or with) the
  // mutation — the shrink guard in currentLiveBytes catches entry-COUNT
  // decreases only, not same-count content shrinkage. A missed reset leaves
  // a stale OVER-estimate in measuredBaseline (the meter warns earlier,
  // never under-reports) — cosmetic, not correctness.
  pi.on("session_compact", (_event, ctx) => {
    resetMeasureCache();
    refresh(ctx, true);
  });

  // A session switch replaces the store — clear the stale value and the
  // measurement cache; the new session's session_start re-arms the meter.
  pi.on("session_before_switch", (_event, ctx) => {
    resetMeasureCache();
    if (ctx.hasUI && lastShown) {
      ctx.ui.setStatus(STATUS_KEY, undefined);
      lastShown = "";
    }
  });

  // Quit / reload / session replacement tears the runtime down — clear.
  pi.on("session_shutdown", (_event, ctx) => {
    resetMeasureCache();
    if (ctx.hasUI && lastShown) {
      ctx.ui.setStatus(STATUS_KEY, undefined);
      lastShown = "";
    }
  });

  pi.registerCommand("store", {
    description:
      "Show the in-memory session store size and breakdown (freed by /new)",
    handler: async (_args, ctx) => {
      if (!ctx.hasUI) return;

      let fileBytes = 0;
      let sessionFile = "";
      try {
        sessionFile = ctx.sessionManager.getSessionFile() ?? "";
        if (sessionFile) fileBytes = statSync(sessionFile).size;
      } catch {
        // leave zeros
      }

      const m = measureStore(ctx);
      const memEstimate = Math.round(m.bytes * IN_MEMORY_ESTIMATE_FACTOR);

      const byType = Object.entries(m.byType)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 8)
        .map(([t, b]) => `  ${t.padEnd(16)} ${formatBytes(b).padStart(9)}`);

      const lines = [
        "Session store (in-memory, append-only — compaction prunes the pre-boundary part in place; /new or restart frees it all):",
        `  entries        ${String(m.count).padStart(9)}`,
        `  live bytes     ${formatBytes(m.bytes).padStart(9)}   (measured from in-memory entries)`,
        `  in-memory      ${formatBytes(memEstimate).padStart(9)}   (estimated ×${IN_MEMORY_ESTIMATE_FACTOR})`,
        `  session file   ${formatBytes(fileBytes).padStart(9)}   (on disk — kept full: rehydrate source)`,
        "",
        "  by entry type:",
        ...byType,
        "",
        sessionFile ? `  file ${sessionFile}` : "  file (not available)",
        "  /new releases it; history stays searchable via /pi-vcc-recall.",
      ];
      ctx.ui.notify(lines.join("\n"), "info");
    },
  });

  pi.registerCommand("memory", {
    description:
      "Show this process's memory: rss/heap/heap limit, session-store estimate, and live tracked children",
    handler: async (_args, ctx) => {
      if (!ctx.hasUI) return;

      const memoryUsage = process.memoryUsage();
      let heapLimit: number;
      try {
        heapLimit = getHeapStatistics().heap_size_limit;
      } catch {
        heapLimit = 0; // v8 should always be present; degrade gracefully
      }

      // Same estimate path as /store (live entries × IN_MEMORY_ESTIMATE_FACTOR).
      const storeEstimate = Math.round(
        measureStore(ctx).bytes * IN_MEMORY_ESTIMATE_FACTOR,
      );

      // Live children from the shared (globalThis-backed) subprocess
      // registry: name + pid + elapsed only — never output contents.
      const now = Date.now();
      const children = listSubprocesses().map((e) => ({
        name: e.name,
        pid: e.pid,
        elapsedMs: now - e.startedAt,
      }));

      const lines = formatMemoryReport(
        memoryUsage,
        heapLimit,
        storeEstimate,
        children,
        effectiveMaxConcurrency(getMaxConcurrency()),
      );
      ctx.ui.notify(lines.join("\n"), "info");
    },
  });
}
