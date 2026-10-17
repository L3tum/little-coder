/**
 * session-store-meter — pure measurement logic (no pi imports, unit-testable).
 *
 * pi core's in-memory session store is append-only: every SessionEntry (user
 * message, assistant message, tool result, compaction entry, ...) stays
 * resident for the life of the process. Compaction only changes what gets
 * sent to the model; it does not free entries. Only `/new` (or a restart)
 * releases the store.
 *
 * The metric: the serialized (JSON) size of the entries. That is the same
 * number pi persists to the session JSONL file, so it is concrete and
 * cross-checkable, and it scales linearly with the in-memory footprint
 * (UTF-16 strings + object overhead make the live heap ~2–3x larger for
 * text-heavy sessions — see `IN_MEMORY_ESTIMATE_FACTOR`).
 */

/** Rough live-heap multiplier for text-heavy sessions (UTF-16 + object overhead). */
export const IN_MEMORY_ESTIMATE_FACTOR = 2.5;

export interface StoreMeasure {
  /** Total serialized bytes across all entries. */
  bytes: number;
  /** Number of entries. */
  count: number;
  /** Serialized bytes bucketed by entry.type (e.g. "message", "compaction"). */
  byType: Record<string, number>;
}

export function emptyMeasure(): StoreMeasure {
  return { bytes: 0, count: 0, byType: {} };
}

function entryType(entry: unknown): string {
  if (entry && typeof entry === "object" && "type" in entry) {
    const t = (entry as { type: unknown }).type;
    if (typeof t === "string") return t;
  }
  return "unknown";
}

function entryBytes(entry: unknown): number {
  try {
    return JSON.stringify(entry)?.length ?? 0;
  } catch {
    // Cycles are not expected in session entries; count as 0 rather than
    // breaking the agent because of a meter.
    return 0;
  }
}

/** Measure a full set of entries. */
export function measureEntries(entries: readonly unknown[]): StoreMeasure {
  const m = emptyMeasure();
  addEntries(m, entries);
  return m;
}

/** Append entries into an existing measure (incremental path). */
export function addEntries(m: StoreMeasure, entries: readonly unknown[]): void {
  for (const e of entries) {
    const b = entryBytes(e);
    m.bytes += b;
    m.count += 1;
    const t = entryType(e);
    m.byType[t] = (m.byType[t] ?? 0) + b;
  }
}

/**
 * Human-readable byte size: "512KB", "1.2MB", "1.05GB".
 * Binary units (1024), one or two decimals, no trailing ".0".
 */
export function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n < 0) return "0B";
  if (n < 1024) return `${Math.round(n)}B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  const digits = v < 10 ? 1 : v < 100 ? 1 : 0;
  return `${v.toFixed(digits).replace(/\.0$/, "")}${units[i]}`;
}

/**
 * Edge-triggered threshold crossing: true exactly when the series moves from
 * below `thresholdBytes` to at-or-above it. Pass 0 as prevBytes on first
 * observation of a session (a fresh session that is already over the
 * threshold should warn immediately — the user inherited a huge store).
 */
export function shouldWarn(
  prevBytes: number,
  nextBytes: number,
  thresholdBytes: number,
): boolean {
  if (thresholdBytes <= 0) return false;
  return prevBytes < thresholdBytes && nextBytes >= thresholdBytes;
}

/** One-line warning copy for the TUI notification. */
export function warnMessage(totalBytes: number, thresholdMB: number): string {
  return (
    `Session store is ${formatBytes(totalBytes)} (over ${thresholdMB}MB). ` +
    `It is kept in memory until /new — /new releases it, and history stays ` +
    `searchable via /pi-vcc-recall. Run /store for a breakdown.`
  );
}

// ---------------------------------------------------------------------------
// /memory report formatting (pure — the command handler collects the data)
// ---------------------------------------------------------------------------

/** The process.memoryUsage() fields the report renders (all in bytes). */
export interface MemoryUsageLike {
  rss: number;
  heapTotal: number;
  heapUsed: number;
  external: number;
  arrayBuffers: number;
}

/** One tracked child for the /memory report (never any output contents). */
export interface MemoryChildSummary {
  name: string;
  pid?: number;
  /** How long the child has been running, in ms (age from the registry). */
  elapsedMs: number;
}

/** Human-readable age: "45s", "2m05s", "1h07m". */
function formatElapsedMs(ms: number): string {
  const s = Math.floor((Number.isFinite(ms) && ms > 0 ? ms : 0) / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m${String(s % 60).padStart(2, "0")}s`;
  const h = Math.floor(m / 60);
  return `${h}h${String(m % 60).padStart(2, "0")}m`;
}

/**
 * Render the /memory report as lines.
 *
 * `memoryUsage` is process.memoryUsage(); `heapLimit` is
 * v8.getHeapStatistics().heap_size_limit (the effective
 * --max-old-space-size cap); `storeEstimate` is the session-store estimate
 * the /store command shows (serialized live-entry bytes ×
 * IN_MEMORY_ESTIMATE_FACTOR); `children` are the live tracked child
 * processes (name + pid + age only — no output contents);
 * `maxConcurrency` (the effective `little_coder.max_concurrency`) drives the
 * worst-case line: heap limit × maxConcurrency is the memory every
 * concurrent child could reach at the same per-process cap — the number an
 * operator needs before the tree can OOM-kill (the parent's own heap is the
 * "heapUsed"/"heap limit" lines above, so this covers the CHILDREN's share
 * only).
 */
export function formatMemoryReport(
  memoryUsage: MemoryUsageLike,
  heapLimit: number,
  storeEstimate: number,
  children: readonly MemoryChildSummary[],
  maxConcurrency?: number,
): string[] {
  const lines: string[] = [
    "Memory (this pi process — the heap limit is the --max-old-space-size cap):",
    `  rss            ${formatBytes(memoryUsage.rss).padStart(9)}`,
    `  heapUsed       ${formatBytes(memoryUsage.heapUsed).padStart(9)}   (heapTotal ${formatBytes(memoryUsage.heapTotal)})`,
    `  heap limit     ${formatBytes(heapLimit).padStart(9)}   (v8 heap_size_limit)`,
    `  external       ${formatBytes(memoryUsage.external).padStart(9)}`,
    `  arrayBuffers   ${formatBytes(memoryUsage.arrayBuffers).padStart(9)}`,
    `  session store  ${formatBytes(storeEstimate).padStart(9)}   (estimated ×${IN_MEMORY_ESTIMATE_FACTOR} — /store for breakdown)`,
  ];
  if (children.length === 0) {
    lines.push("  live children  0");
  } else {
    lines.push(`  live children  ${children.length}`);
    for (const c of children) {
      const pid = Number.isFinite(c.pid) ? String(c.pid) : "?";
      lines.push(
        `    ${c.name}  (pid ${pid}, up ${formatElapsedMs(c.elapsedMs)})`,
      );
    }
  }
  // The report's worst-case line (heap limit × max_concurrency), guarded
  // so a non-integer/absent cap degrades to "line omitted".
  const maxConc =
    typeof maxConcurrency === "number" &&
    Number.isInteger(maxConcurrency) &&
    maxConcurrency > 0
      ? maxConcurrency
      : null;
  if (heapLimit > 0 && maxConc !== null) {
    const worstCaseBytes = heapLimit * maxConc;
    lines.push(
      `  worst case     ${formatBytes(worstCaseBytes).padStart(9)}   (heap limit × max_concurrency=${maxConc} — concurrent children at the cap)`,
    );
  }
  return lines;
}
