// Source: https://github.com/tmustier/pi-extensions/tree/main/usage-extension
// Integrated for little-coder; keep this source marker for future updates.
/**
 * /usage - Usage statistics dashboard
 *
 * Shows an inline view with usage stats grouped by provider.
 * - Tab cycles: Today → This Week → Last Week → All Time
 * - Arrow keys navigate providers
 * - Enter expands/collapses to show models
 */

import type {
  ExtensionAPI,
  ExtensionCommandContext,
  Theme,
} from "@earendil-works/pi-coding-agent";
import { DynamicBorder } from "@earendil-works/pi-coding-agent";
import {
  CancellableLoader,
  Container,
  Spacer,
  matchesKey,
  visibleWidth,
  truncateToWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { createReadStream, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync, StatementSync } from "node:sqlite";

const require = createRequire(import.meta.url);
import { listSessionFilesAsync } from "../_shared/session-files.mjs";

// =============================================================================
// Types
// =============================================================================

export interface TokenStats {
  total: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface BaseStats {
  messages: number;
  cost: number;
  tokens: TokenStats;
}

export interface ModelStats extends BaseStats {
  sessions: Set<string>;
}

export interface ProviderStats extends BaseStats {
  sessions: Set<string>;
  models: Map<string, ModelStats>;
}

export interface TotalStats extends BaseStats {
  sessions: number;
}

export interface Insight {
  percent: number; // 0-100
  headline: string;
  advice: string;
}

export interface PeriodInsights {
  insights: Insight[];
}

export interface RawMessage {
  sessionId: string;
  timestamp: number;
  cost: number;
  input: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface PeriodRawData {
  messages: RawMessage[];
  sessionCosts: Map<string, number>;
  /** True when sessionCosts is only a bounded LRU sample. */
  sessionCostsTruncated?: boolean;
  /** Exact aggregates; message arrays may be capped for insights. */
  totalCost?: number;
  messageCount?: number;
  largeContextCost?: number;
  uncachedCost?: number;
}

export interface GlobalSessionSpan {
  startMs: number;
  endMs: number;
}

export interface TimeFilteredStats {
  providers: Map<string, ProviderStats>;
  totals: TotalStats;
  insights: PeriodInsights;
}

export interface UsageData {
  today: TimeFilteredStats;
  thisWeek: TimeFilteredStats;
  lastWeek: TimeFilteredStats;
  allTime: TimeFilteredStats;
}

export type TabName = "today" | "thisWeek" | "lastWeek" | "allTime";
type ViewMode = "table" | "insights";

// =============================================================================
// Column Configuration
// =============================================================================

export interface DataColumn {
  label: string;
  width: number;
  dimmed?: boolean;
  getValue: (stats: BaseStats & { sessions: Set<string> | number }) => string;
}

export interface TableLayoutCandidate {
  columns: DataColumn[];
  minNameWidth: number;
  compact?: boolean;
}

export interface TableLayout {
  columns: DataColumn[];
  nameWidth: number;
  tableWidth: number;
  compact: boolean;
}

const MAX_NAME_COL_WIDTH = 26;

const SESSIONS_COLUMN: DataColumn = {
  label: "Sessions",
  width: 9,
  getValue: (s) =>
    formatNumber(typeof s.sessions === "number" ? s.sessions : s.sessions.size),
};

const MSGS_COLUMN: DataColumn = {
  label: "Msgs",
  width: 9,
  getValue: (s) => formatNumber(s.messages),
};

const COST_COLUMN: DataColumn = {
  label: "Cost",
  width: 9,
  getValue: (s) => formatCost(s.cost),
};

const TOKENS_COLUMN: DataColumn = {
  label: "Tokens",
  width: 9,
  getValue: (s) => formatTokens(s.tokens.total),
};

const INPUT_COLUMN: DataColumn = {
  label: "↑In",
  width: 8,
  dimmed: true,
  // Include cacheWrite so this reflects fresh input tokens sent this turn,
  // even for providers like Anthropic that split cached prompt creation out
  // from the regular input token count.
  getValue: (s) => formatTokens(s.tokens.input + s.tokens.cacheWrite),
};

const OUTPUT_COLUMN: DataColumn = {
  label: "↓Out",
  width: 8,
  dimmed: true,
  getValue: (s) => formatTokens(s.tokens.output),
};

const CACHE_COLUMN: DataColumn = {
  label: "Cache",
  width: 8,
  dimmed: true,
  getValue: (s) => formatTokens(s.tokens.cacheRead + s.tokens.cacheWrite),
};

const FULL_DATA_COLUMNS: DataColumn[] = [
  SESSIONS_COLUMN,
  MSGS_COLUMN,
  COST_COLUMN,
  TOKENS_COLUMN,
  INPUT_COLUMN,
  OUTPUT_COLUMN,
  CACHE_COLUMN,
];

const TABLE_LAYOUTS: TableLayoutCandidate[] = [
  { columns: FULL_DATA_COLUMNS, minNameWidth: MAX_NAME_COL_WIDTH },
  {
    columns: [SESSIONS_COLUMN, MSGS_COLUMN, COST_COLUMN, TOKENS_COLUMN],
    minNameWidth: 14,
    compact: true,
  },
  {
    columns: [SESSIONS_COLUMN, COST_COLUMN, TOKENS_COLUMN],
    minNameWidth: 12,
    compact: true,
  },
  { columns: [COST_COLUMN, TOKENS_COLUMN], minNameWidth: 10, compact: true },
  { columns: [COST_COLUMN], minNameWidth: 8, compact: true },
];

// =============================================================================
// Data Collection
// =============================================================================

/** Maximum JSONL record size retained by the streaming parser. */
export const USAGE_JSONL_MAX_LINE_CHARS = 256 * 1024;
/** Yield to the event loop after this many records (backpressure). */
export const USAGE_JSONL_YIELD_EVERY = 500;
/**
 * Cap only the message arrays used by insights. Provider/model/token totals,
 * costs, session spans, and session-cost maps are still accumulated for every
 * valid message, so dashboard aggregates remain exact for large sessions.
 */
export const USAGE_RAW_MESSAGE_CAP_PER_PERIOD = 100_000;
/** Bound deduplication metadata as well as rendered insight samples. */
export const USAGE_DEDUP_HASH_CAP = 100_000;
const USAGE_SESSION_COST_CAP = 1_000;
const USAGE_SESSION_SPAN_CAP = 1_000;
export const USAGE_PENDING_MESSAGE_BYTES = 4 * 1024 * 1024;
const USAGE_STREAM_CHUNK_BYTES = 64 * 1024;
const USAGE_JSONL_HARD_MAX_LINE_CHARS = 4 * 1024 * 1024;

export interface SessionStreamOptions {
  maxLineChars?: number;
  yieldEvery?: number;
  /** Bound the rare case where a session header appears after its messages. */
  maxPendingMessages?: number;
  /** Cap the optional materialized array returned by parseSessionFile. */
  maxMessages?: number;
  /** Cumulative UTF-8 byte budget for messages before a late session header. */
  maxPendingBytes?: number;
  /** Maximum in-memory dedup hashes; overflow is stored exactly on disk. */
  maxDedupHashes?: number;
}

export interface UsageCollectionOptions extends SessionStreamOptions {
  rawMessageCapPerPeriod?: number;
}

async function getAllSessionFiles(signal?: AbortSignal): Promise<string[]> {
  // Replicate Pi's logic: respect PI_CODING_AGENT_DIR env var
  const agentDir =
    process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
  // Shared listing primitive (recursive *.jsonl walk, fail-soft); the
  // lexicographic sort stays local.
  const files = await listSessionFilesAsync(agentDir, {
    recursive: true,
    signal,
  });
  return files.map((f) => f.path).sort();
}

export interface SessionMessage {
  provider: string;
  model: string;
  cost: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  timestamp: number;
}

export interface ParsedSessionFile {
  sessionId: string;
  messages: SessionMessage[];
}

interface ParsedSessionLine {
  sessionId?: string;
  message?: SessionMessage;
  lineBytes?: number;
}

class UsageHashOverflow {
  private readonly db: DatabaseSync;
  private readonly directory: string;
  private readonly insertStatement: StatementSync;
  private readonly hasStatement: StatementSync;
  private readonly deleteStatement: StatementSync;
  private readonly valuesStatement: StatementSync;
  private readonly countStatement: StatementSync;
  private closed = false;
  private inTransaction = false;

  constructor() {
    this.directory = mkdtempSync(join(tmpdir(), "little-coder-usage-hashes-"));
    let db: DatabaseSync | undefined;
    try {
      const { DatabaseSync: SQLiteDatabase } =
        require("node:sqlite") as typeof import("node:sqlite");
      db = new SQLiteDatabase(join(this.directory, "hashes.sqlite"));
      this.db = db;
      db.exec("CREATE TABLE hashes (hash TEXT PRIMARY KEY) WITHOUT ROWID");
      this.insertStatement = db.prepare(
        "INSERT OR IGNORE INTO hashes(hash) VALUES (?)",
      );
      this.hasStatement = db.prepare(
        "SELECT 1 AS present FROM hashes WHERE hash = ?",
      );
      this.deleteStatement = db.prepare("DELETE FROM hashes WHERE hash = ?");
      this.valuesStatement = db.prepare("SELECT hash FROM hashes");
      this.countStatement = db.prepare("SELECT COUNT(*) AS count FROM hashes");
    } catch (error) {
      try {
        db?.close();
      } catch {}
      rmSync(this.directory, { recursive: true, force: true });
      throw error;
    }
  }

  private begin(): void {
    if (this.inTransaction) return;
    this.db.exec("BEGIN");
    this.inTransaction = true;
  }

  commit(): void {
    if (!this.inTransaction) return;
    this.db.exec("COMMIT");
    this.inTransaction = false;
  }

  insert(hash: string): void {
    this.begin();
    this.insertStatement.run(hash);
  }

  has(hash: string): boolean {
    return this.hasStatement.get(hash) !== undefined;
  }

  delete(hash: string): void {
    this.begin();
    this.deleteStatement.run(hash);
  }

  clear(): void {
    this.begin();
    this.db.exec("DELETE FROM hashes");
  }

  count(): number {
    const row = this.countStatement.get() as { count: number | bigint };
    return Number(row.count);
  }

  merge(other: UsageHashOverflow): void {
    other.commit();
    this.commit();
    this.db.prepare("ATTACH DATABASE ? AS source").run(other.directory);
    try {
      this.db.exec(
        "INSERT OR IGNORE INTO main.hashes SELECT hash FROM source.hashes",
      );
    } finally {
      this.db.exec("DETACH DATABASE source");
    }
  }

  *values(): Iterable<string> {
    for (const row of this.valuesStatement.iterate()) {
      yield String((row as { hash: unknown }).hash);
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.commit();
    } finally {
      try {
        this.db.close();
      } finally {
        rmSync(this.directory, { recursive: true, force: true });
      }
    }
  }
}

const hashOverflowBySet = new WeakMap<Set<string>, UsageHashOverflow>();
const rawSetSizeGetter = Object.getOwnPropertyDescriptor(
  Set.prototype,
  "size",
)!.get!;

function rawSetSize(set: Set<string>): number {
  return rawSetSizeGetter.call(set) as number;
}
const openHashOverflows = new Set<UsageHashOverflow>();
const hashOverflowRegistry = new FinalizationRegistry<UsageHashOverflow>(
  (store) => {
    try {
      store.close();
    } finally {
      openHashOverflows.delete(store);
    }
  },
);
process.once("exit", () => {
  for (const store of openHashOverflows) {
    try {
      store.close();
    } catch {}
  }
});

function activateHashOverflow(set: Set<string>): UsageHashOverflow | null {
  const existing = hashOverflowBySet.get(set);
  if (existing) return existing;
  let store: UsageHashOverflow | undefined;
  try {
    store = new UsageHashOverflow();
    for (const hash of set) store.insert(hash);
    hashOverflowBySet.set(set, store);
    openHashOverflows.add(store);
    hashOverflowRegistry.register(set, store);
    return store;
  } catch {
    store?.close();
    return null;
  }
}

function hashSetHas(set: Set<string>, hash: string): boolean {
  return (
    Set.prototype.has.call(set, hash) ||
    (hashOverflowBySet.get(set)?.has(hash) ?? false)
  );
}

function addBoundedHash(
  set: Set<string>,
  hash: string,
  cap = USAGE_DEDUP_HASH_CAP,
  knownNew = false,
): void {
  if (!knownNew && hashSetHas(set, hash)) return;
  let overflow: UsageHashOverflow | null | undefined =
    hashOverflowBySet.get(set);
  if (rawSetSize(set) >= cap) {
    overflow = activateHashOverflow(set);
    if (!overflow) {
      // Fail-soft fallback for runtimes without node:sqlite. Keep memory
      // bounded; supported Node 22 runtimes use the exact disk store above.
      Set.prototype.add.call(set, hash);
      while (rawSetSize(set) > cap) {
        const oldest = Set.prototype.values.call(set).next().value as
          string | undefined;
        if (oldest === undefined) break;
        Set.prototype.delete.call(set, oldest);
      }
      return;
    }
  }
  Set.prototype.add.call(set, hash);
  if (overflow) {
    while (rawSetSize(set) > cap) {
      const oldest = Set.prototype.values.call(set).next().value as
        string | undefined;
      if (oldest === undefined) break;
      Set.prototype.delete.call(set, oldest);
    }
    overflow.insert(hash);
  }
}

function deleteHash(set: Set<string>, hash: string): void {
  Set.prototype.delete.call(set, hash);
  hashOverflowBySet.get(set)?.delete(hash);
}

function hashSetValues(set: Set<string>): Iterable<string> {
  return hashOverflowBySet.get(set)?.values() ?? Set.prototype.values.call(set);
}

function hashSetCount(set: Set<string>): number {
  return hashOverflowBySet.get(set)?.count() ?? rawSetSize(set);
}

function commitHashOverflow(set: Set<string>): void {
  try {
    hashOverflowBySet.get(set)?.commit();
  } catch {}
}

function closeHashOverflow(set: Set<string>): void {
  const store = hashOverflowBySet.get(set);
  if (!store) return;
  try {
    store.close();
  } catch {
    // Cleanup is best-effort; the database has already been removed by close.
  }
  openHashOverflows.delete(store);
  hashOverflowBySet.delete(set);
}

function asSetIterator<T>(values: Iterable<T>): SetIterator<T> {
  const iterator = values[Symbol.iterator]() as SetIterator<T>;
  iterator[Symbol.dispose] ??= () => {
    iterator.return?.();
  };
  return iterator;
}

const exactSessionMerges = new WeakMap<
  Set<string>,
  (other: Set<string>) => void
>();

function createExactSessionSet(): Set<string> {
  const set = new Set<string>();
  exactSessionMerges.set(set, (other) => {
    const otherStore = exactSessionMerges.has(other)
      ? hashOverflowBySet.get(other)
      : undefined;
    if (otherStore) {
      const targetStore = activateHashOverflow(set);
      if (targetStore) {
        targetStore.merge(otherStore);
        return;
      }
    }
    for (const sessionId of hashSetValues(other)) {
      addBoundedHash(set, sessionId);
    }
  });
  Object.defineProperties(set, {
    size: {
      get: () => hashSetCount(set),
    },
    add: {
      value: (value: string) => {
        addBoundedHash(set, value);
        return set;
      },
    },
    has: {
      value: (value: string) => hashSetHas(set, value),
    },
    delete: {
      value: (value: string) => {
        const deleted = Set.prototype.delete.call(set, value) as boolean;
        hashOverflowBySet.get(set)?.delete(value);
        return deleted;
      },
    },
    clear: {
      value: () => {
        Set.prototype.clear.call(set);
        hashOverflowBySet.get(set)?.clear();
      },
    },
    values: {
      value: () => asSetIterator(hashSetValues(set)),
    },
    keys: {
      value: () => asSetIterator(hashSetValues(set)),
    },
    entries: {
      value: () =>
        asSetIterator(
          (function* () {
            for (const value of hashSetValues(set)) {
              yield [value, value] as [string, string];
            }
          })(),
        ),
    },
    forEach: {
      value: (
        callbackfn: (value: string, value2: string, set: Set<string>) => void,
        thisArg?: unknown,
      ) => {
        for (const value of hashSetValues(set)) {
          callbackfn.call(thisArg, value, value, set);
        }
      },
    },
  });
  return set;
}

function mergeExactSessionSets(target: Set<string>, source: Set<string>): void {
  const merge = exactSessionMerges.get(target);
  if (merge) {
    merge(source);
    return;
  }
  for (const sessionId of hashSetValues(source)) target.add(sessionId);
}

function parseSessionLine(
  line: string,
  seenHashes: Set<string>,
  fileHashes: Set<string>,
  dedupHashCap: number,
): ParsedSessionLine {
  try {
    const entry = JSON.parse(line);
    if (!entry || typeof entry !== "object") return {};
    if (entry.type === "session") {
      return {
        sessionId: typeof entry.id === "string" ? entry.id : "",
      };
    }
    if (entry.type !== "message" || entry.message?.role !== "assistant") {
      return {};
    }

    const msg = entry.message;
    if (!msg.usage || !msg.provider || !msg.model) return {};
    const input = msg.usage.input || 0;
    const output = msg.usage.output || 0;
    const cacheRead = msg.usage.cacheRead || 0;
    const cacheWrite = msg.usage.cacheWrite || 0;
    const fallbackTs = entry.timestamp
      ? new Date(entry.timestamp).getTime()
      : 0;
    const timestamp =
      msg.timestamp || (Number.isNaN(fallbackTs) ? 0 : fallbackTs);

    // Keep the ccusage-style hash so copied branched history is deduplicated
    // exactly as it was by the whole-file implementation.
    const totalTokens = input + output + cacheRead + cacheWrite;
    const hash = `${timestamp}:${totalTokens}`;
    if (hashSetHas(seenHashes, hash)) return {};
    addBoundedHash(fileHashes, hash, dedupHashCap, true);
    // Optimistically mark the hash so accepted files need no second commit
    // pass. processSessionFile rolls this back if the file is rejected.
    addBoundedHash(seenHashes, hash, dedupHashCap, true);

    return {
      lineBytes: Buffer.byteLength(line, "utf8"),
      message: {
        provider: msg.provider,
        model: msg.model,
        cost: msg.usage.cost?.total || 0,
        input,
        output,
        cacheRead,
        cacheWrite,
        timestamp,
      },
    };
  } catch {
    // Skip malformed lines and continue with the next record.
    return {};
  }
}

async function yieldToEventLoop(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

/**
 * Async-iterate a JSONL file with a bounded partial-line buffer. The stream's
 * async iterator supplies backpressure; the explicit yield also prevents a
 * large number of tiny records from starving UI/abort callbacks.
 */
async function forEachJsonlLine(
  filePath: string,
  onLine: (line: string) => void | Promise<void>,
  signal: AbortSignal | undefined,
  options: Required<Pick<SessionStreamOptions, "maxLineChars" | "yieldEvery">>,
): Promise<boolean> {
  const stream = createReadStream(filePath, {
    encoding: "utf8",
    highWaterMark: USAGE_STREAM_CHUNK_BYTES,
  });
  const hardLineChars = USAGE_JSONL_HARD_MAX_LINE_CHARS;
  let buffer = "";
  let parts: string[] | null = null;
  let lineLength = 0;
  let discardingOversizedLine = false;
  let records = 0;

  const handleLine = async (line: string): Promise<void> => {
    if (!line.trim()) return;
    records++;
    if (records % options.yieldEvery === 0) {
      await yieldToEventLoop();
      if (signal?.aborted) return;
    }
    if (!signal?.aborted) await onLine(line);
  };

  try {
    for await (const chunk of stream) {
      if (signal?.aborted) return false;
      const text = String(chunk);
      let start = 0;
      while (start < text.length) {
        const newline = text.indexOf("\n", start);
        const end = newline === -1 ? text.length : newline;
        if (!discardingOversizedLine) {
          const part = text.slice(start, end);
          if (parts) {
            parts.push(part);
          } else if (lineLength + part.length <= options.maxLineChars) {
            buffer += part;
          } else {
            parts = [buffer, part];
            buffer = "";
          }
          lineLength += part.length;
          if (lineLength > hardLineChars) {
            discardingOversizedLine = true;
            buffer = "";
            parts = null;
            lineLength = 0;
            console.debug(
              `[usage-dashboard] Skipping JSONL record over ${hardLineChars} chars in ${filePath}`,
            );
          }
        }
        if (newline === -1) break;
        if (!discardingOversizedLine && lineLength > 0) {
          await handleLine(parts ? parts.join("") : buffer);
        }
        buffer = "";
        parts = null;
        lineLength = 0;
        discardingOversizedLine = false;
        start = newline + 1;
        if (signal?.aborted) return false;
      }
    }

    if (signal?.aborted) return false;
    if (!discardingOversizedLine && lineLength > 0) {
      await handleLine(parts ? parts.join("") : buffer);
    }
    return !signal?.aborted;
  } finally {
    stream.destroy();
  }
}

function finiteIntegerOption(
  value: number | undefined,
  fallback: number,
  minimum: number,
): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(minimum, Math.floor(value));
}

async function processSessionFile(
  filePath: string,
  seenHashes: Set<string>,
  onMessage: (
    message: SessionMessage,
    sessionId: string,
  ) => void | Promise<void>,
  signal?: AbortSignal,
  options: SessionStreamOptions = {},
): Promise<{ sessionId: string } | null> {
  const maxLineChars = finiteIntegerOption(
    options.maxLineChars,
    USAGE_JSONL_MAX_LINE_CHARS,
    1,
  );
  const yieldEvery = finiteIntegerOption(
    options.yieldEvery,
    USAGE_JSONL_YIELD_EVERY,
    1,
  );
  const maxPendingMessages = finiteIntegerOption(
    options.maxPendingMessages,
    USAGE_RAW_MESSAGE_CAP_PER_PERIOD,
    0,
  );
  let sessionId = "";
  const maxPendingBytes = finiteIntegerOption(
    options.maxPendingBytes,
    USAGE_PENDING_MESSAGE_BYTES,
    0,
  );
  const dedupHashCap = finiteIntegerOption(
    options.maxDedupHashes,
    USAGE_DEDUP_HASH_CAP,
    1,
  );
  let pending: SessionMessage[] = [];
  let pendingBytes = 0;
  let pendingOverflow = false;
  const fileHashes = new Set<string>();
  let accepted = false;

  try {
    const completed = await forEachJsonlLine(
      filePath,
      async (line) => {
        const parsed = parseSessionLine(
          line,
          seenHashes,
          fileHashes,
          dedupHashCap,
        );
        if (parsed.sessionId !== undefined) {
          sessionId = parsed.sessionId;
          if (sessionId) {
            for (const pendingMessage of pending) {
              await onMessage(pendingMessage, sessionId);
            }
            pending = [];
            pendingBytes = 0;
          }
          return;
        }
        const message = parsed.message;
        if (!message || pendingOverflow) return;
        if (sessionId) {
          await onMessage(message, sessionId);
        } else if (
          pending.length < maxPendingMessages &&
          pendingBytes + (parsed.lineBytes ?? 0) <= maxPendingBytes
        ) {
          // Pi normally writes the session header first. If a hand-written or
          // concatenated file does not, retain only a bounded prefix until the
          // header is known; overflowing files are skipped fail-soft.
          pending.push(message);
          pendingBytes += parsed.lineBytes ?? 0;
        } else {
          pendingOverflow = true;
          pending = [];
        }
      },
      signal,
      { maxLineChars, yieldEvery },
    );
    if (!completed || !sessionId || pendingOverflow || signal?.aborted) {
      return null;
    }
    for (const message of pending) {
      if (signal?.aborted) return null;
      await onMessage(message, sessionId);
    }
    accepted = true;
    return { sessionId };
  } catch {
    return null;
  } finally {
    try {
      if (!accepted) {
        // Rejected files must not suppress the same messages in later files.
        for (const hash of hashSetValues(fileHashes)) {
          deleteHash(seenHashes, hash);
        }
      }
    } finally {
      commitHashOverflow(seenHashes);
      closeHashOverflow(fileHashes);
    }
  }
}

export async function parseSessionFile(
  filePath: string,
  seenHashes: Set<string>,
  signal?: AbortSignal,
  options: SessionStreamOptions = {},
): Promise<ParsedSessionFile | null> {
  const messages: SessionMessage[] = [];
  const maxMessages = finiteIntegerOption(
    options.maxMessages,
    USAGE_RAW_MESSAGE_CAP_PER_PERIOD,
    0,
  );
  const result = await processSessionFile(
    filePath,
    seenHashes,
    (message) => {
      if (messages.length < maxMessages) messages.push(message);
    },
    signal,
    options,
  );
  return result ? { sessionId: result.sessionId, messages } : null;
}

export function accumulateStats(
  target: BaseStats,
  cost: number,
  tokens: {
    total: number;
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
  },
): void {
  target.messages++;
  target.cost += cost;
  target.tokens.total += tokens.total;
  target.tokens.input += tokens.input;
  target.tokens.output += tokens.output;
  target.tokens.cacheRead += tokens.cacheRead;
  target.tokens.cacheWrite += tokens.cacheWrite;
}

export function emptyTokens(): TokenStats {
  return { total: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
}

export function emptyModelStats(): ModelStats {
  return {
    sessions: createExactSessionSet(),
    messages: 0,
    cost: 0,
    tokens: emptyTokens(),
  };
}

export function emptyProviderStats(): ProviderStats {
  return {
    sessions: createExactSessionSet(),
    messages: 0,
    cost: 0,
    tokens: emptyTokens(),
    models: new Map(),
  };
}

export function emptyTimeFilteredStats(): TimeFilteredStats {
  return {
    providers: new Map(),
    totals: { sessions: 0, messages: 0, cost: 0, tokens: emptyTokens() },
    insights: { insights: [] },
  };
}

export function emptyPeriodRawData(): PeriodRawData {
  return {
    messages: [],
    sessionCosts: new Map(),
    totalCost: 0,
    messageCount: 0,
    largeContextCost: 0,
    uncachedCost: 0,
  };
}

export function emptyUsageData(): UsageData {
  return {
    today: emptyTimeFilteredStats(),
    thisWeek: emptyTimeFilteredStats(),
    lastWeek: emptyTimeFilteredStats(),
    allTime: emptyTimeFilteredStats(),
  };
}

export function getPeriodsForTimestamp(
  timestamp: number,
  todayMs: number,
  weekStartMs: number,
  lastWeekStartMs: number,
): TabName[] {
  const periods: TabName[] = ["allTime"];
  if (timestamp >= todayMs) periods.push("today");
  if (timestamp >= weekStartMs) {
    periods.push("thisWeek");
  } else if (timestamp >= lastWeekStartMs) {
    periods.push("lastWeek");
  }
  return periods;
}

type SessionContribution = Record<TabName, boolean>;
type SessionIndex = Record<TabName, Set<string>>;

function emptySessionIndex(): SessionIndex {
  return {
    today: new Set(),
    thisWeek: new Set(),
    lastWeek: new Set(),
    allTime: new Set(),
  };
}

function mergeSessionIndex(target: SessionIndex, source: SessionIndex): void {
  for (const period of TAB_ORDER) {
    for (const id of hashSetValues(source[period])) {
      addBoundedHash(target[period], id, USAGE_DEDUP_HASH_CAP);
    }
  }
}

function closeSessionIndex(index: SessionIndex): void {
  for (const period of TAB_ORDER) closeHashOverflow(index[period]);
}

function sessionIndexSize(index: SessionIndex, period: TabName): number {
  const store = hashOverflowBySet.get(index[period]);
  return store ? store.count() : index[period].size;
}

interface UsageAccumulationContext {
  data: UsageData;
  todayMs: number;
  weekStartMs: number;
  lastWeekStartMs: number;
  rawByPeriod: Record<TabName, PeriodRawData>;
  globalSessionSpans: Map<string, GlobalSessionSpan>;
  rawMessageCapPerPeriod: number;
  sessionIdsByPeriod?: SessionIndex;
  sessionSpansTruncated?: { value: boolean };
}

function newSessionContribution(): SessionContribution {
  return { today: false, thisWeek: false, lastWeek: false, allTime: false };
}

function finishSessionContribution(
  data: UsageData,
  contributed: SessionContribution,
): void {
  if (contributed.today) data.today.totals.sessions++;
  if (contributed.thisWeek) data.thisWeek.totals.sessions++;
  if (contributed.lastWeek) data.lastWeek.totals.sessions++;
  if (contributed.allTime) data.allTime.totals.sessions++;
}

function mergeBaseStats(target: BaseStats, source: BaseStats): void {
  target.messages += source.messages;
  target.cost += source.cost;
  target.tokens.total += source.tokens.total;
  target.tokens.input += source.tokens.input;
  target.tokens.output += source.tokens.output;
  target.tokens.cacheRead += source.tokens.cacheRead;
  target.tokens.cacheWrite += source.tokens.cacheWrite;
}

/** Merge a successfully parsed file into the collection without sharing sets. */
function mergeUsageData(target: UsageData, source: UsageData): void {
  for (const period of TAB_ORDER) {
    const targetPeriod = target[period];
    const sourcePeriod = source[period];
    targetPeriod.totals.sessions += sourcePeriod.totals.sessions;
    mergeBaseStats(targetPeriod.totals, sourcePeriod.totals);

    for (const [providerName, sourceProvider] of sourcePeriod.providers) {
      let targetProvider = targetPeriod.providers.get(providerName);
      if (!targetProvider) {
        targetProvider = emptyProviderStats();
        targetPeriod.providers.set(providerName, targetProvider);
      }
      mergeExactSessionSets(targetProvider.sessions, sourceProvider.sessions);
      mergeBaseStats(targetProvider, sourceProvider);

      for (const [modelName, sourceModel] of sourceProvider.models) {
        let targetModel = targetProvider.models.get(modelName);
        if (!targetModel) {
          targetModel = emptyModelStats();
          targetProvider.models.set(modelName, targetModel);
        }
        mergeExactSessionSets(targetModel.sessions, sourceModel.sessions);
        mergeBaseStats(targetModel, sourceModel);
      }
    }
  }
}

function addSessionCost(
  raw: PeriodRawData,
  sessionId: string,
  cost: number,
): void {
  if (
    !raw.sessionCosts.has(sessionId) &&
    raw.sessionCosts.size >= USAGE_SESSION_COST_CAP
  ) {
    const oldest = raw.sessionCosts.keys().next().value as string | undefined;
    if (oldest !== undefined) raw.sessionCosts.delete(oldest);
    raw.sessionCostsTruncated = true;
  }
  raw.sessionCosts.set(
    sessionId,
    (raw.sessionCosts.get(sessionId) ?? 0) + cost,
  );
}

function mergePeriodRawData(
  target: PeriodRawData,
  source: PeriodRawData,
  messageCap: number,
): void {
  for (const key of [
    "totalCost",
    "messageCount",
    "largeContextCost",
    "uncachedCost",
  ] as const) {
    const value = source[key];
    if (value === undefined) delete target[key];
    else target[key] = (target[key] ?? 0) + value;
  }
  if (source.sessionCostsTruncated) target.sessionCostsTruncated = true;
  for (const [sessionId, cost] of source.sessionCosts) {
    addSessionCost(target, sessionId, cost);
  }
  for (const message of source.messages) {
    if (target.messages.length >= messageCap) break;
    target.messages.push(message);
  }
}

function mergeRawByPeriod(
  target: Record<TabName, PeriodRawData>,
  source: Record<TabName, PeriodRawData>,
  messageCap: number,
): void {
  for (const period of TAB_ORDER) {
    mergePeriodRawData(target[period], source[period], messageCap);
  }
}

function makeRoomForSessionSpan(
  spans: Map<string, GlobalSessionSpan>,
  truncated?: { value: boolean },
): void {
  if (spans.size < USAGE_SESSION_SPAN_CAP) return;
  const oldest = spans.keys().next().value as string | undefined;
  if (oldest !== undefined) spans.delete(oldest);
  if (truncated) truncated.value = true;
}

function mergeSessionSpans(
  target: Map<string, GlobalSessionSpan>,
  source: Map<string, GlobalSessionSpan>,
  targetTruncated?: { value: boolean },
  sourceTruncated?: { value: boolean },
): void {
  if (sourceTruncated?.value && targetTruncated) {
    targetTruncated.value = true;
  }
  for (const [sessionId, span] of source) {
    const existing = target.get(sessionId);
    if (!existing) {
      makeRoomForSessionSpan(target, targetTruncated);
      target.set(sessionId, { ...span });
    } else {
      existing.startMs = Math.min(existing.startMs, span.startMs);
      existing.endMs = Math.max(existing.endMs, span.endMs);
    }
  }
}

function accumulateMessage(
  ctx: UsageAccumulationContext,
  sessionId: string,
  msg: SessionMessage,
  sessionContributed: SessionContribution,
): void {
  // Track real per-session lifetime across every message we see, regardless of
  // which period the message falls into. Used later for the "8h+ session" insight.
  if (msg.timestamp > 0) {
    const span = ctx.globalSessionSpans.get(sessionId);
    if (!span) {
      makeRoomForSessionSpan(ctx.globalSessionSpans, ctx.sessionSpansTruncated);
      ctx.globalSessionSpans.set(sessionId, {
        startMs: msg.timestamp,
        endMs: msg.timestamp,
      });
    } else {
      if (msg.timestamp < span.startMs) span.startMs = msg.timestamp;
      if (msg.timestamp > span.endMs) span.endMs = msg.timestamp;
    }
  }

  const periods = getPeriodsForTimestamp(
    msg.timestamp,
    ctx.todayMs,
    ctx.weekStartMs,
    ctx.lastWeekStartMs,
  );
  const tokens = {
    // Count fresh tokens processed this turn. CacheRead is excluded from the
    // billed-token total, while CacheWrite is fresh input and is included.
    total: msg.input + msg.output + msg.cacheWrite,
    input: msg.input,
    output: msg.output,
    cacheRead: msg.cacheRead,
    cacheWrite: msg.cacheWrite,
  };

  for (const period of periods) {
    const stats = ctx.data[period];
    let providerStats = stats.providers.get(msg.provider);
    if (!providerStats) {
      providerStats = emptyProviderStats();
      stats.providers.set(msg.provider, providerStats);
    }
    let modelStats = providerStats.models.get(msg.model);
    if (!modelStats) {
      modelStats = emptyModelStats();
      providerStats.models.set(msg.model, modelStats);
    }

    modelStats.sessions.add(sessionId);
    accumulateStats(modelStats, msg.cost, tokens);
    providerStats.sessions.add(sessionId);
    accumulateStats(providerStats, msg.cost, tokens);
    accumulateStats(stats.totals, msg.cost, tokens);
    sessionContributed[period] = true;
    if (ctx.sessionIdsByPeriod) {
      addBoundedHash(
        ctx.sessionIdsByPeriod[period],
        sessionId,
        USAGE_DEDUP_HASH_CAP,
      );
    }

    const raw = ctx.rawByPeriod[period];
    raw.totalCost = (raw.totalCost ?? 0) + msg.cost;
    raw.messageCount = (raw.messageCount ?? 0) + 1;
    if (msg.input + msg.cacheRead + msg.cacheWrite > LARGE_CONTEXT_THRESHOLD) {
      raw.largeContextCost = (raw.largeContextCost ?? 0) + msg.cost;
    }
    if (msg.input + msg.cacheWrite > LARGE_CACHE_MISS_THRESHOLD) {
      raw.uncachedCost = (raw.uncachedCost ?? 0) + msg.cost;
    }
    if (raw.messages.length < ctx.rawMessageCapPerPeriod) {
      raw.messages.push({
        sessionId,
        timestamp: msg.timestamp,
        cost: msg.cost,
        input: msg.input,
        cacheRead: msg.cacheRead,
        cacheWrite: msg.cacheWrite,
      });
    }
    // Keep this map exact even when the insight message array is capped.
    addSessionCost(raw, sessionId, msg.cost);
  }
}

export function addMessagesToUsageData(
  data: UsageData,
  sessionId: string,
  messages: SessionMessage[],
  todayMs: number,
  weekStartMs: number,
  lastWeekStartMs: number,
  rawByPeriod: Record<TabName, PeriodRawData>,
  globalSessionSpans: Map<string, GlobalSessionSpan>,
): void {
  const sessionContributed = newSessionContribution();
  const sessionSpansTruncated = { value: false };
  const ctx: UsageAccumulationContext = {
    data,
    todayMs,
    weekStartMs,
    lastWeekStartMs,
    rawByPeriod,
    globalSessionSpans,
    rawMessageCapPerPeriod: USAGE_RAW_MESSAGE_CAP_PER_PERIOD,
    sessionSpansTruncated,
  };
  for (const msg of messages) {
    accumulateMessage(ctx, sessionId, msg, sessionContributed);
  }
  finishSessionContribution(data, sessionContributed);
}

export async function collectUsageData(
  signal?: AbortSignal,
  options: UsageCollectionOptions = {},
): Promise<UsageData | null> {
  const startOfToday = new Date();
  startOfToday.setHours(0, 0, 0, 0);
  const todayMs = startOfToday.getTime();

  // Start of current week (Monday 00:00)
  const startOfWeek = new Date();
  const dayOfWeek = startOfWeek.getDay(); // 0 = Sunday, 1 = Monday, ...
  const daysSinceMonday = dayOfWeek === 0 ? 6 : dayOfWeek - 1;
  startOfWeek.setDate(startOfWeek.getDate() - daysSinceMonday);
  startOfWeek.setHours(0, 0, 0, 0);
  const weekStartMs = startOfWeek.getTime();

  // Start of last week (previous Monday 00:00)
  const startOfLastWeek = new Date(startOfWeek);
  startOfLastWeek.setDate(startOfLastWeek.getDate() - 7);
  const lastWeekStartMs = startOfLastWeek.getTime();

  const data = emptyUsageData();
  const rawByPeriod: Record<TabName, PeriodRawData> = {
    today: emptyPeriodRawData(),
    thisWeek: emptyPeriodRawData(),
    lastWeek: emptyPeriodRawData(),
    allTime: emptyPeriodRawData(),
  };
  const globalSessionSpans = new Map<string, GlobalSessionSpan>();
  const globalSpansTruncated = { value: false };
  const rawMessageCapPerPeriod = finiteIntegerOption(
    options.rawMessageCapPerPeriod,
    USAGE_RAW_MESSAGE_CAP_PER_PERIOD,
    0,
  );

  const sessionFiles = await getAllSessionFiles(signal);
  if (signal?.aborted) return null;
  const seenHashes = new Set<string>();
  const sessionIndex = emptySessionIndex();
  try {
    for (const filePath of sessionFiles) {
      if (signal?.aborted) return null;

      // Aggregate into a file-local transaction. If the stream fails after a
      // prefix of records, none of that prefix leaks into the final dashboard.
      const fileData = emptyUsageData();
      const fileRawByPeriod: Record<TabName, PeriodRawData> = {
        today: emptyPeriodRawData(),
        thisWeek: emptyPeriodRawData(),
        lastWeek: emptyPeriodRawData(),
        allTime: emptyPeriodRawData(),
      };
      const fileSessionSpans = new Map<string, GlobalSessionSpan>();
      const fileSpansTruncated = { value: false };
      const fileSessionIndex = emptySessionIndex();
      const fileContext: UsageAccumulationContext = {
        data: fileData,
        todayMs,
        weekStartMs,
        lastWeekStartMs,
        rawByPeriod: fileRawByPeriod,
        globalSessionSpans: fileSessionSpans,
        rawMessageCapPerPeriod,
        sessionIdsByPeriod: fileSessionIndex,
        sessionSpansTruncated: fileSpansTruncated,
      };
      let activeSessionId: string | null = null;
      let activeContribution = newSessionContribution();
      try {
        const result = await processSessionFile(
          filePath,
          seenHashes,
          (message, id) => {
            if (id !== activeSessionId) {
              if (activeSessionId) {
                finishSessionContribution(fileData, activeContribution);
              }
              activeSessionId = id;
              activeContribution = newSessionContribution();
            }
            accumulateMessage(fileContext, id, message, activeContribution);
          },
          signal,
          {
            maxLineChars: options.maxLineChars,
            yieldEvery: options.yieldEvery,
            maxPendingMessages: options.maxPendingMessages,
            maxPendingBytes: options.maxPendingBytes,
            maxDedupHashes: options.maxDedupHashes,
          },
        );
        if (signal?.aborted) return null;
        if (result) {
          if (activeSessionId) {
            finishSessionContribution(fileData, activeContribution);
          }
          mergeSessionIndex(sessionIndex, fileSessionIndex);
          mergeUsageData(data, fileData);
          mergeRawByPeriod(
            rawByPeriod,
            fileRawByPeriod,
            rawMessageCapPerPeriod,
          );
          mergeSessionSpans(
            globalSessionSpans,
            fileSessionSpans,
            globalSpansTruncated,
            fileSpansTruncated,
          );
        }
      } finally {
        closeSessionIndex(fileSessionIndex);
      }

      await yieldToEventLoop();
      if (signal?.aborted) return null;
    }

    if (signal?.aborted) return null;
    for (const period of TAB_ORDER) {
      data[period].totals.sessions = sessionIndexSize(sessionIndex, period);
    }
    // Classify sessions that are globally long-running once, then reuse across periods.
    const longSessionIds = new Set<string>();
    if (!globalSpansTruncated.value) {
      for (const [id, span] of globalSessionSpans) {
        if (span.endMs - span.startMs >= LONG_SESSION_MS)
          longSessionIds.add(id);
      }
    }

    for (const period of TAB_ORDER) {
      data[period].insights = computeInsights(
        rawByPeriod[period],
        longSessionIds,
      );
    }

    return data;
  } finally {
    closeSessionIndex(sessionIndex);
    closeHashOverflow(seenHashes);
  }
}

// =============================================================================
// Insights
// =============================================================================

const PARALLEL_WINDOW_MS = 2 * 60_000; // exact ±N milliseconds around each message
const PARALLEL_SESSION_THRESHOLD = 4;
const LARGE_CONTEXT_THRESHOLD = 150_000;
const LARGE_CACHE_MISS_THRESHOLD = 100_000;
const LONG_SESSION_MS = 8 * 60 * 60 * 1000;
const TOP_SESSION_COUNT = 5;
const MIN_MESSAGES_FOR_PARALLEL_INSIGHT = 10;
const MIN_PERCENT_TO_SHOW = 1;

/**
 * Insights are weighted by recorded API cost. Periods with zero total cost produce
 * an empty `insights` list — the UI renders a distinct empty-state for that case.
 * Long-running-session classification is passed in from a global pass so that a
 * session's real lifetime is used rather than the slice visible inside this period.
 */
export function computeInsights(
  raw: PeriodRawData,
  longSessionIds: Set<string>,
): PeriodInsights {
  const hasExactSample =
    raw.messageCount !== undefined && raw.messageCount >= raw.messages.length;
  const hasExactSessionCosts = hasExactSample && !raw.sessionCostsTruncated;
  const total =
    raw.totalCost ??
    (hasExactSessionCosts
      ? Array.from(raw.sessionCosts.values()).reduce(
          (sum, cost) => sum + cost,
          0,
        )
      : raw.messages.reduce((sum, m) => sum + m.cost, 0));
  if (total <= 0) {
    return { insights: [] };
  }

  const candidates: Insight[] = [];
  const hasExactTotals =
    hasExactSample &&
    raw.largeContextCost !== undefined &&
    raw.uncachedCost !== undefined;

  // 1. Parallel sessions — ≥ N unique sessions active within an exact ±W ms window.
  // A truncated sample cannot answer this distinct-session sweep accurately;
  // omit it rather than reporting a percentage from a different scope.
  const parallelWeight =
    raw.messageCount !== undefined && raw.messages.length < raw.messageCount
      ? null
      : computeParallelCostWeight(raw.messages);
  if (parallelWeight !== null) {
    candidates.push({
      percent: (parallelWeight / total) * 100,
      headline: `of your cost was while ${PARALLEL_SESSION_THRESHOLD}+ sessions ran in parallel`,
      advice:
        "All sessions share one rate limit. If you don't need them all at once, queueing uses capacity more evenly.",
    });
  }

  // 2. Large context — input + cacheRead + cacheWrite > threshold.
  const largeContextWeight = hasExactTotals
    ? (raw.largeContextCost ?? 0)
    : raw.messages
        .filter(
          (m) => m.input + m.cacheRead + m.cacheWrite > LARGE_CONTEXT_THRESHOLD,
        )
        .reduce((sum, m) => sum + m.cost, 0);
  candidates.push({
    percent: (largeContextWeight / total) * 100,
    headline: `of your cost was at >${formatThresholdTokens(LARGE_CONTEXT_THRESHOLD)} context`,
    advice:
      "Longer sessions are more expensive even when cached. /compact mid-task, /clear when switching to new tasks.",
  });

  // 3. Large uncached prompt — fresh (non-cached) input > threshold, per the v0.2.0 formula.
  const uncachedWeight = hasExactTotals
    ? (raw.uncachedCost ?? 0)
    : raw.messages
        .filter((m) => m.input + m.cacheWrite > LARGE_CACHE_MISS_THRESHOLD)
        .reduce((sum, m) => sum + m.cost, 0);
  candidates.push({
    percent: (uncachedWeight / total) * 100,
    headline: `of your cost came from >${formatThresholdTokens(LARGE_CACHE_MISS_THRESHOLD)}-token uncached prompts`,
    advice:
      "Uncached input is expensive, and often happens when sending a message to a session that has gone idle. /compact before stepping away keeps the cold-start small.",
  });

  // 4. Long-running sessions — classification comes from the global pass so we use
  //    true session lifetime, not just the span visible inside this period slice.
  let longWeight = 0;
  if (hasExactSessionCosts) {
    for (const [sessionId, cost] of raw.sessionCosts) {
      if (longSessionIds.has(sessionId)) longWeight += cost;
    }
  } else if (!hasExactSample) {
    longWeight = raw.messages
      .filter((m) => longSessionIds.has(m.sessionId))
      .reduce((sum, m) => sum + m.cost, 0);
  }
  if (longWeight > 0) {
    candidates.push({
      percent: (longWeight / total) * 100,
      headline: `of your cost came from sessions active for ${LONG_SESSION_MS / 3_600_000}+ hours`,
      advice:
        "These are often background/loop sessions. Continuous usage can add up quickly so make sure it is intentional.",
    });
  }

  // 5. Top-N session concentration. Keep only five values while scanning so
  // exact session-cost maps do not require an O(S log S) sort per period.
  if (!raw.sessionCostsTruncated && raw.sessionCosts.size > TOP_SESSION_COUNT) {
    const top: number[] = [];
    for (const cost of raw.sessionCosts.values()) {
      let index = top.findIndex((existing) => cost > existing);
      if (index === -1) index = top.length;
      if (index < TOP_SESSION_COUNT) {
        top.splice(index, 0, cost);
        if (top.length > TOP_SESSION_COUNT) top.pop();
      }
    }
    const topN = top.length;
    const topWeight = top.reduce((sum, cost) => sum + cost, 0);
    candidates.push({
      percent: (topWeight / total) * 100,
      headline: `of your cost came from your top ${topN} session${topN === 1 ? "" : "s"}`,
      advice:
        "A small number of sessions drives most of your spend. The table view can help pinpoint which ones.",
    });
  }

  const insights = candidates
    .filter((i) => i.percent >= MIN_PERCENT_TO_SHOW)
    .sort((a, b) => b.percent - a.percent);
  return { insights };
}

/**
 * Two-pointer sweep of messages sorted by timestamp. For each message, count the
 * number of distinct session IDs whose messages fall within an exact ± window.
 * Returns the total cost attributable to moments when ≥ threshold sessions were
 * active, or null if the period has too few sessions/messages to call it.
 *
 * Messages with missing/invalid timestamps (parsed as 0) are filtered out first —
 * otherwise they would collapse into a single synthetic instant and inflate the
 * parallel count on older or incomplete logs.
 */
export function computeParallelCostWeight(
  messages: RawMessage[],
): number | null {
  const timed = messages.filter((m) => m.timestamp > 0);
  if (timed.length < MIN_MESSAGES_FOR_PARALLEL_INSIGHT) return null;
  const distinctSessions = new Set(timed.map((m) => m.sessionId));
  if (distinctSessions.size < PARALLEL_SESSION_THRESHOLD) return null;

  const sorted = timed.slice().sort((a, b) => a.timestamp - b.timestamp);
  const sidCount = new Map<string, number>();
  let uniqueCount = 0;
  let left = 0;
  let right = 0;
  let parallelCost = 0;

  for (let i = 0; i < sorted.length; i++) {
    const current = sorted[i]!;
    const high = current.timestamp + PARALLEL_WINDOW_MS;
    const low = current.timestamp - PARALLEL_WINDOW_MS;

    while (right < sorted.length && sorted[right]!.timestamp <= high) {
      const sid = sorted[right]!.sessionId;
      const next = (sidCount.get(sid) ?? 0) + 1;
      sidCount.set(sid, next);
      if (next === 1) uniqueCount++;
      right++;
    }
    while (left < right && sorted[left]!.timestamp < low) {
      const sid = sorted[left]!.sessionId;
      const next = (sidCount.get(sid) ?? 0) - 1;
      if (next === 0) {
        sidCount.delete(sid);
        uniqueCount--;
      } else {
        sidCount.set(sid, next);
      }
      left++;
    }

    if (uniqueCount >= PARALLEL_SESSION_THRESHOLD) parallelCost += current.cost;
  }

  return parallelCost;
}

export function formatThresholdTokens(n: number): string {
  if (n >= 1_000_000) return `${n / 1_000_000}M`;
  if (n >= 1_000) return `${n / 1_000}k`;
  return String(n);
}

export function formatInsightPercent(p: number): string {
  if (p >= 10) return `${Math.round(p)}%`;
  return `${Math.round(p * 10) / 10}%`;
}

// =============================================================================
// Formatting Helpers
// =============================================================================

export function formatCost(cost: number): string {
  if (cost === 0) return "-";
  if (cost < 0.01) return `$${cost.toFixed(4)}`;
  if (cost < 1) return `$${cost.toFixed(2)}`;
  if (cost < 10) return `$${cost.toFixed(2)}`;
  if (cost < 100) return `$${cost.toFixed(1)}`;
  return `$${Math.round(cost)}`;
}

export function formatTokens(count: number): string {
  if (count === 0) return "-";
  if (count < 1000) return count.toString();
  if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
  if (count < 1000000) return `${Math.round(count / 1000)}k`;
  if (count < 10000000) return `${(count / 1000000).toFixed(1)}M`;
  return `${Math.round(count / 1000000)}M`;
}

export function formatNumber(n: number): string {
  if (n === 0) return "-";
  return n.toLocaleString();
}

export function padLeft(s: string, len: number): string {
  const vis = visibleWidth(s);
  if (vis >= len) return s;
  return " ".repeat(len - vis) + s;
}

export function padRight(s: string, len: number): string {
  const vis = visibleWidth(s);
  if (vis >= len) return s;
  return s + " ".repeat(len - vis);
}

export function sumColumnWidths(columns: DataColumn[]): number {
  return columns.reduce((sum, col) => sum + col.width, 0);
}

export function fitCell(
  s: string,
  len: number,
  align: "left" | "right" = "left",
): string {
  if (len <= 0) return "";
  const truncated = truncateToWidth(s, len);
  return align === "right" ? padLeft(truncated, len) : padRight(truncated, len);
}

export function clampLines(lines: string[], width: number): string[] {
  return lines.map((line) => truncateToWidth(line, Math.max(width, 0)));
}

export function pickFittingText(width: number, variants: string[]): string {
  for (const variant of variants) {
    if (visibleWidth(variant) <= width) return variant;
  }
  return variants[variants.length - 1] || "";
}

export function getTableLayout(width: number): TableLayout {
  const safeWidth = Math.max(width, 0);

  for (const candidate of TABLE_LAYOUTS) {
    const columnsWidth = sumColumnWidths(candidate.columns);
    const nameWidth = Math.min(
      MAX_NAME_COL_WIDTH,
      Math.max(safeWidth - columnsWidth, 0),
    );
    if (nameWidth >= candidate.minNameWidth) {
      return {
        columns: candidate.columns,
        nameWidth,
        tableWidth: nameWidth + columnsWidth,
        compact: candidate.compact ?? false,
      };
    }
  }

  const fallback = TABLE_LAYOUTS[TABLE_LAYOUTS.length - 1]!;
  const fallbackColumnsWidth = sumColumnWidths(fallback.columns);
  const fallbackNameWidth = Math.min(
    MAX_NAME_COL_WIDTH,
    Math.max(safeWidth - fallbackColumnsWidth, 0),
  );
  return {
    columns: fallback.columns,
    nameWidth: fallbackNameWidth,
    tableWidth: fallbackNameWidth + fallbackColumnsWidth,
    compact: fallback.compact ?? false,
  };
}

// =============================================================================
// Component
// =============================================================================

const TAB_LABELS: Record<TabName, string> = {
  today: "Today",
  thisWeek: "This Week",
  lastWeek: "Last Week",
  allTime: "All Time",
};

const TAB_ORDER: TabName[] = ["today", "thisWeek", "lastWeek", "allTime"];

export class UsageComponent {
  private activeTab: TabName = "allTime";
  private viewMode: ViewMode = "table";
  private data: UsageData;
  private selectedIndex = 0;
  private expanded = new Set<string>();
  private providerOrder: string[] = [];
  private theme: Theme;
  private requestRender: () => void;
  private done: () => void;

  constructor(
    theme: Theme,
    data: UsageData,
    requestRender: () => void,
    done: () => void,
  ) {
    this.theme = theme;
    this.requestRender = requestRender;
    this.done = done;
    this.data = data;
    this.updateProviderOrder();
  }

  private updateProviderOrder(): void {
    const stats = this.data[this.activeTab];
    this.providerOrder = Array.from(stats.providers.entries())
      .sort((a, b) => b[1].cost - a[1].cost)
      .map(([name]) => name);
    this.selectedIndex = Math.min(
      this.selectedIndex,
      Math.max(0, this.providerOrder.length - 1),
    );
  }

  handleInput(data: string): void {
    if (matchesKey(data, "escape") || matchesKey(data, "q")) {
      this.done();
      return;
    }

    if (matchesKey(data, "v")) {
      this.viewMode = this.viewMode === "table" ? "insights" : "table";
      this.requestRender();
      return;
    }

    if (matchesKey(data, "tab") || matchesKey(data, "right")) {
      const idx = TAB_ORDER.indexOf(this.activeTab);
      this.activeTab = TAB_ORDER[(idx + 1) % TAB_ORDER.length]!;
      this.updateProviderOrder();
      this.requestRender();
    } else if (matchesKey(data, "shift+tab") || matchesKey(data, "left")) {
      const idx = TAB_ORDER.indexOf(this.activeTab);
      this.activeTab =
        TAB_ORDER[(idx - 1 + TAB_ORDER.length) % TAB_ORDER.length]!;
      this.updateProviderOrder();
      this.requestRender();
    } else if (this.viewMode === "table" && matchesKey(data, "up")) {
      if (this.selectedIndex > 0) {
        this.selectedIndex--;
        this.requestRender();
      }
    } else if (this.viewMode === "table" && matchesKey(data, "down")) {
      if (this.selectedIndex < this.providerOrder.length - 1) {
        this.selectedIndex++;
        this.requestRender();
      }
    } else if (
      this.viewMode === "table" &&
      (matchesKey(data, "enter") || matchesKey(data, "space"))
    ) {
      const provider = this.providerOrder[this.selectedIndex];
      if (provider) {
        if (this.expanded.has(provider)) {
          this.expanded.delete(provider);
        } else {
          this.expanded.add(provider);
        }
        this.requestRender();
      }
    }
  }

  // -------------------------------------------------------------------------
  // Render Methods
  // -------------------------------------------------------------------------

  render(width: number): string[] {
    if (this.viewMode === "insights") {
      return clampLines(
        [
          ...this.renderTitle(),
          ...this.renderTabs(width, getTableLayout(width)),
          ...this.renderInsights(width),
          ...this.renderHelp(width),
        ],
        width,
      );
    }

    const layout = getTableLayout(width);
    return clampLines(
      [
        ...this.renderTitle(),
        ...this.renderTabs(width, layout),
        ...this.renderHeader(layout),
        ...this.renderRows(layout),
        ...this.renderTotals(layout),
        ...this.renderFormulaNote(width),
        ...this.renderHelp(width),
      ],
      width,
    );
  }

  private renderTitle(): string[] {
    const th = this.theme;
    const label =
      this.viewMode === "insights" ? "Usage Insights" : "Usage Statistics";
    return [th.fg("accent", th.bold(label)), ""];
  }

  private renderInsights(width: number): string[] {
    const th = this.theme;
    const stats = this.data[this.activeTab];
    const { insights } = stats.insights;
    const hasMessages = stats.totals.messages > 0;
    const hasCost = stats.totals.cost > 0;
    const lines: string[] = [];

    lines.push("What's contributing to your cost?");
    lines.push(
      th.fg("dim", "Approximate, based on local sessions on this machine."),
    );
    lines.push("");
    const note = `${TAB_LABELS[this.activeTab]} · weighted by cost (USD) · these overlap and can sum to >100%`;
    lines.push(th.fg("dim", note));
    lines.push("");

    if (!hasMessages) {
      lines.push(th.fg("dim", "  No usage recorded for this period."));
      lines.push("");
      return lines;
    }
    if (!hasCost) {
      lines.push(th.fg("dim", "  No cost data recorded for this period."));
      lines.push("");
      return lines;
    }
    if (insights.length === 0) {
      lines.push(th.fg("dim", "  No insights above 1% for this period."));
      lines.push("");
      return lines;
    }

    const indent = "     ";
    const adviceWidth = Math.max(width - indent.length, 30);

    for (const insight of insights) {
      const pct = th.fg(
        "accent",
        th.bold(formatInsightPercent(insight.percent)),
      );
      lines.push(`${pct} ${insight.headline}`);
      for (const wrapped of wrapTextWithAnsi(insight.advice, adviceWidth)) {
        lines.push(`${indent}${th.fg("dim", wrapped)}`);
      }
      lines.push("");
    }

    return lines;
  }

  private renderTabs(width: number, layout: TableLayout): string[] {
    const th = this.theme;
    const fullTabs = TAB_ORDER.map((tab) => {
      const label = TAB_LABELS[tab];
      return tab === this.activeTab
        ? th.fg("accent", `[${label}]`)
        : th.fg("dim", ` ${label} `);
    }).join("  ");

    const activeTabOnly = th.fg("accent", `[${TAB_LABELS[this.activeTab]}]`);
    const tabLine = pickFittingText(width, [
      fullTabs,
      `${activeTabOnly}  ${th.fg("dim", "[Tab/←→]")}`,
      activeTabOnly,
    ]);

    // Compact-note only applies to the table view — it's meaningless for insights.
    const infoLines =
      this.viewMode === "table" && layout.compact
        ? wrapTextWithAnsi(
            th.fg("dim", "Compact view. Widen the terminal for more columns."),
            Math.max(width, 1),
          )
        : [];

    return [tabLine, ...infoLines, ""];
  }

  private renderHeader(layout: TableLayout): string[] {
    const th = this.theme;

    let headerLine = fitCell("Provider / Model", layout.nameWidth);
    for (const col of layout.columns) {
      const label = fitCell(col.label, col.width, "right");
      headerLine += col.dimmed ? th.fg("dim", label) : label;
    }

    return [
      th.fg("muted", headerLine),
      th.fg("border", "─".repeat(layout.tableWidth)),
    ];
  }

  private renderDataRow(
    name: string,
    stats: BaseStats & { sessions: Set<string> | number },
    layout: TableLayout,
    options: {
      indent?: number;
      selected?: boolean;
      dimAll?: boolean;
      prefix?: string;
    } = {},
  ): string {
    const th = this.theme;
    const { indent = 0, selected = false, dimAll = false, prefix } = options;

    const rawPrefix = prefix ?? " ".repeat(indent);
    const safePrefix =
      layout.nameWidth > 0
        ? truncateToWidth(rawPrefix, layout.nameWidth, "")
        : "";
    const prefixWidth = visibleWidth(safePrefix);
    const innerNameWidth = Math.max(layout.nameWidth - prefixWidth, 0);
    const truncName =
      innerNameWidth > 0 ? truncateToWidth(name, innerNameWidth) : "";
    const styledName = selected
      ? th.fg("accent", truncName)
      : dimAll
        ? th.fg("dim", truncName)
        : truncName;

    let row =
      safePrefix +
      (innerNameWidth > 0 ? padRight(styledName, innerNameWidth) : "");

    for (const col of layout.columns) {
      const value = fitCell(col.getValue(stats), col.width, "right");
      const shouldDim = col.dimmed || dimAll;
      row += shouldDim ? th.fg("dim", value) : value;
    }

    return row;
  }

  private renderRows(layout: TableLayout): string[] {
    const th = this.theme;
    const stats = this.data[this.activeTab];
    const lines: string[] = [];

    if (this.providerOrder.length === 0) {
      lines.push(th.fg("dim", "  No usage data for this period"));
      return lines;
    }

    for (let i = 0; i < this.providerOrder.length; i++) {
      const providerName = this.providerOrder[i]!;
      const providerStats = stats.providers.get(providerName)!;
      const isSelected = i === this.selectedIndex;
      const isExpanded = this.expanded.has(providerName);
      const arrow = isExpanded ? "▾" : "▸";
      const prefix = isSelected
        ? th.fg("accent", `${arrow} `)
        : th.fg("dim", `${arrow} `);

      lines.push(
        this.renderDataRow(providerName, providerStats, layout, {
          selected: isSelected,
          prefix,
        }),
      );

      if (isExpanded) {
        const models = Array.from(providerStats.models.entries()).sort(
          (a, b) => b[1].cost - a[1].cost,
        );

        for (const [modelName, modelStats] of models) {
          lines.push(
            this.renderDataRow(modelName, modelStats, layout, {
              indent: 4,
              dimAll: true,
            }),
          );
        }
      }
    }

    return lines;
  }

  private renderTotals(layout: TableLayout): string[] {
    const th = this.theme;
    const stats = this.data[this.activeTab];

    let totalRow = fitCell(th.bold("Total"), layout.nameWidth);
    for (const col of layout.columns) {
      const value = fitCell(col.getValue(stats.totals), col.width, "right");
      totalRow += col.dimmed ? th.fg("dim", value) : value;
    }

    return [th.fg("border", "─".repeat(layout.tableWidth)), totalRow, ""];
  }

  private renderFormulaNote(width: number): string[] {
    const line = pickFittingText(width, [
      "Tokens = Input + Output + CacheWrite  ·  ↑In = Input + CacheWrite  (as of 0.2.0)",
      "Tokens = In + Out + CacheWrite  ·  ↑In = In + CacheWrite  (v0.2.0+)",
      "Tokens & ↑In include CacheWrite (v0.2.0+)",
      "Incl. CacheWrite (v0.2.0+)",
    ]);
    return [this.theme.fg("dim", line), ""];
  }

  private renderHelp(width: number): string[] {
    const variants =
      this.viewMode === "insights"
        ? [
            "[Tab/←→] period  [v] table view  [q] close",
            "[Tab] period  [v] table  [q] close",
            "[v] table  [q] close",
            "[q] close",
          ]
        : [
            "[Tab/←→] period  [↑↓] select  [Enter] expand  [v] insights  [q] close",
            "[Tab] period  [↑↓] select  [Enter] expand  [v] insights  [q] close",
            "[↑↓] select  [Enter] expand  [v] insights  [q] close",
            "[↑↓] select  [v] insights  [q] close",
            "[↑↓] select  [q] close",
            "[q] close",
          ];
    const line = pickFittingText(width, variants);
    return [this.theme.fg("dim", line)];
  }

  invalidate(): void {}
  dispose(): void {}
}

// =============================================================================
// Extension Entry Point
// =============================================================================

export default function (pi: ExtensionAPI) {
  pi.registerCommand("usage", {
    description: "Show usage statistics dashboard",
    handler: async (_args: string, ctx: ExtensionCommandContext) => {
      if (!ctx.hasUI) {
        return;
      }

      const data = await ctx.ui.custom<UsageData | null>(
        (tui, theme, _kb, done) => {
          const loader = new CancellableLoader(
            tui,
            (s: string) => theme.fg("accent", s),
            (s: string) => theme.fg("muted", s),
            "Loading Usage...",
          );
          let finished = false;
          const finish = (value: UsageData | null) => {
            if (finished) return;
            finished = true;
            loader.dispose();
            done(value);
          };

          loader.onAbort = () => finish(null);

          collectUsageData(loader.signal)
            .then(finish)
            .catch(() => finish(null));

          return loader;
        },
      );

      if (!data) {
        return;
      }

      await ctx.ui.custom<void>((tui, theme, _kb, done) => {
        const container = new Container();

        // Top border
        container.addChild(new Spacer(1));
        container.addChild(
          new DynamicBorder((s: string) => theme.fg("border", s)),
        );
        container.addChild(new Spacer(1));

        const usage = new UsageComponent(
          theme,
          data,
          () => tui.requestRender(),
          () => done(),
        );

        return {
          render: (w: number) => {
            const borderLines = clampLines(container.render(w), w);
            const usageLines = usage.render(w);
            const bottomBorder = theme.fg("border", "─".repeat(w));
            return clampLines(
              [...borderLines, ...usageLines, "", bottomBorder],
              w,
            );
          },
          invalidate: () => container.invalidate(),
          handleInput: (input: string) => usage.handleInput(input),
          dispose: () => {},
        };
      });
    },
  });
}
