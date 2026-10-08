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
export function addEntries(
  m: StoreMeasure,
  entries: readonly unknown[],
): void {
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
