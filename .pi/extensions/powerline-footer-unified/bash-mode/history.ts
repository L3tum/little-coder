import { createHash } from "node:crypto";
import {
  closeSync,
  fstatSync,
  type Stats,
  mkdirSync,
  openSync,
  readSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { mkdir, open, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { homedir } from "node:os";

interface PersistedHistoryEntry {
  command: string;
  cwd: string;
  timestamp: number;
}

const PROJECT_HISTORY_MAX_BYTES = 4 * 1024 * 1024;
const PROJECT_HISTORY_MAX_ENTRIES = 500;
const GLOBAL_HISTORY_TAIL_BYTES = 512 * 1024;
const GLOBAL_HISTORY_MAX_ENTRIES = 500;
const HISTORY_COMMAND_MAX_CHARS = 4096;
const HISTORY_CACHE_MAX_ENTRIES = 32;

interface CacheEntry<T> {
  mtimeMs: number;
  ctimeMs: number;
  size: number;
  value: T;
}
interface PendingHistory<T> {
  promise: Promise<T>;
  controller: AbortController;
  consumers: number;
  settled: boolean;
}
const projectHistoryCache = new Map<
  string,
  CacheEntry<PersistedHistoryEntry[]>
>();
const globalHistoryCache = new Map<string, CacheEntry<string[]>>();
const projectHistoryPending = new Map<
  string,
  PendingHistory<PersistedHistoryEntry[]>
>();
const globalHistoryPending = new Map<string, PendingHistory<string[]>>();

function cacheSet<T>(
  cache: Map<string, CacheEntry<T>>,
  key: string,
  entry: CacheEntry<T>,
): void {
  cache.set(key, entry);
  while (cache.size > HISTORY_CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next().value as string | undefined;
    if (oldest !== undefined) cache.delete(oldest);
  }
}

function versionKey(
  filePath: string,
  mtimeMs: number,
  ctimeMs: number,
  size: number,
): string {
  return `${filePath}\0${mtimeMs}\0${ctimeMs}\0${size}`;
}

function withAbort<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
): Promise<T | null> {
  if (!signal) return promise;
  if (signal.aborted) {
    // The caller has already created this promise, so observe its rejection
    // even though the aborted call returns null without awaiting it.
    void promise.catch(() => {});
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    const finish = (value: T | null): void => {
      signal.removeEventListener("abort", onAbort);
      resolve(value);
    };
    const onAbort = (): void => finish(null);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => finish(value),
      () => finish(null),
    );
  });
}

function registerPending<T>(
  map: Map<string, PendingHistory<T>>,
  key: string,
  pending: PendingHistory<T>,
): void {
  map.set(key, pending);
  const cleanup = (): void => {
    pending.settled = true;
    if (map.get(key) === pending) map.delete(key);
  };
  pending.promise.then(cleanup, cleanup);
}

async function consumePending<T>(
  pending: PendingHistory<T>,
  signal?: AbortSignal,
  onAbandon?: () => void,
): Promise<T | null> {
  if (pending.controller.signal.aborted && pending.consumers === 0) {
    onAbandon?.();
    return null;
  }
  if (signal?.aborted) {
    if (pending.consumers === 0 && !pending.settled) {
      pending.controller.abort();
      onAbandon?.();
    }
    return null;
  }
  pending.consumers++;
  try {
    return await withAbort(pending.promise, signal);
  } finally {
    pending.consumers--;
    if (pending.consumers === 0 && !pending.settled) {
      pending.controller.abort();
      onAbandon?.();
    }
  }
}

function readBoundedFileSync(
  filePath: string,
  maxBytes: number,
): string | null {
  let fd: number | undefined;
  try {
    fd = openSync(filePath, "r");
    const size = fstatSync(fd).size;
    if (size > maxBytes) return null;
    const buffer = Buffer.alloc(size);
    let offset = 0;
    while (offset < size) {
      const count = readSync(fd, buffer, offset, size - offset, offset);
      if (count === 0) break;
      offset += count;
    }
    return buffer.subarray(0, offset).toString("utf8");
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

async function readBoundedFileAsync(
  filePath: string,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<string | null> {
  try {
    const handle = await open(filePath, "r");
    try {
      if (signal?.aborted) return null;
      const info = await handle.stat();
      if (info.size > maxBytes) return null;
      if (signal?.aborted) return null;
      const buffer = Buffer.alloc(info.size);
      let offset = 0;
      while (offset < info.size) {
        if (signal?.aborted) return null;
        const { bytesRead } = await handle.read(
          buffer,
          offset,
          info.size - offset,
          offset,
        );
        if (bytesRead === 0) break;
        offset += bytesRead;
      }
      if (signal?.aborted) return null;
      return buffer.subarray(0, offset).toString("utf8");
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

/** Read a bounded suffix and discard a partial first line. */
function readTailSync(filePath: string, maxBytes: number): string | null {
  let fd: number | undefined;
  try {
    fd = openSync(filePath, "r");
    const size = fstatSync(fd).size;
    const length = Math.min(size, maxBytes + 1);
    const start = Math.max(0, size - length);
    const buffer = Buffer.alloc(length);
    let offset = 0;
    while (offset < length) {
      const count = readSync(
        fd,
        buffer,
        offset,
        length - offset,
        start + offset,
      );
      if (count === 0) break;
      offset += count;
    }
    let lineStart = 0;
    if (start > 0 && offset > 0) {
      if (buffer[0] === 10) {
        lineStart = 1; // the extra byte was exactly the previous newline
      } else {
        const newline = buffer.indexOf(10, 1);
        if (newline < 0) return "";
        lineStart = newline + 1;
      }
    }
    return buffer.subarray(lineStart, offset).toString("utf8");
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

async function readTailAsync(
  filePath: string,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<string | null> {
  try {
    const handle = await open(filePath, "r");
    try {
      if (signal?.aborted) return null;
      const info = await handle.stat();
      const length = Math.min(info.size, maxBytes + 1);
      const start = Math.max(0, info.size - length);
      if (signal?.aborted) return null;
      const buffer = Buffer.alloc(length);
      let offset = 0;
      while (offset < length) {
        if (signal?.aborted) return null;
        const { bytesRead } = await handle.read(
          buffer,
          offset,
          length - offset,
          start + offset,
        );
        if (bytesRead === 0) break;
        offset += bytesRead;
      }
      let lineStart = 0;
      if (start > 0 && offset > 0) {
        if (buffer[0] === 10) {
          lineStart = 1;
        } else {
          const newline = buffer.indexOf(10, 1);
          if (newline < 0) return "";
          lineStart = newline + 1;
        }
      }
      if (signal?.aborted) return null;
      return buffer.subarray(lineStart, offset).toString("utf8");
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

function getHomeDir(): string {
  return process.env.HOME || process.env.USERPROFILE || homedir();
}

function getHistoryDir(): string {
  return join(getHomeDir(), ".pi", "agent", "powerline-footer", "bash-history");
}

function projectKey(cwd: string): string {
  // Percent-encoding is injective for ordinary paths. Very long paths can
  // exceed a filesystem filename limit, so use a bounded collision-resistant
  // key (UTF-16LE also preserves lone surrogates) instead of failing writes.
  try {
    const encoded = encodeURIComponent(cwd);
    if (`p-${encoded}.json`.length <= 200) return `p-${encoded}`;
  } catch {}
  return `p-${createHash("sha256").update(cwd, "utf16le").digest("hex")}`;
}

function projectHistoryPath(cwd: string): string {
  return join(getHistoryDir(), `${projectKey(cwd)}.json`);
}

function normalizePersistedEntries(value: unknown): PersistedHistoryEntry[] {
  if (!Array.isArray(value)) return [];

  const entries: PersistedHistoryEntry[] = [];
  for (const entry of value) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry))
      continue;
    const command = cleanHistoryCommand(
      typeof entry.command === "string" ? entry.command : "",
    );
    const cwd = cleanHistoryCommand(
      typeof entry.cwd === "string" ? entry.cwd : "",
    );
    const timestamp =
      typeof entry.timestamp === "number" && Number.isFinite(entry.timestamp)
        ? entry.timestamp
        : 0;
    if (!command || !cwd || !timestamp) continue;
    entries.push({ command, cwd, timestamp });
  }
  entries.sort((a, b) => b.timestamp - a.timestamp);
  return entries.slice(0, PROJECT_HISTORY_MAX_ENTRIES);
}

function parseProjectHistory(raw: string): PersistedHistoryEntry[] {
  const parsed = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return [];
  }
  return normalizePersistedEntries((parsed as { entries?: unknown }).entries);
}

export function readProjectHistory(cwd: string): PersistedHistoryEntry[] {
  const filePath = projectHistoryPath(cwd);
  let info;
  try {
    info = statSync(filePath);
    if (!info.isFile() || info.size > PROJECT_HISTORY_MAX_BYTES) return [];
  } catch {
    return [];
  }

  const cached = projectHistoryCache.get(filePath);
  if (
    cached &&
    cached.mtimeMs === info.mtimeMs &&
    cached.ctimeMs === info.ctimeMs &&
    cached.size === info.size
  ) {
    return cached.value.slice();
  }

  try {
    const raw = readBoundedFileSync(filePath, PROJECT_HISTORY_MAX_BYTES);
    if (raw === null) return [];
    const entries = parseProjectHistory(raw);
    cacheSet(projectHistoryCache, filePath, {
      mtimeMs: info.mtimeMs,
      ctimeMs: info.ctimeMs,
      size: info.size,
      value: entries,
    });
    return entries.slice();
  } catch (error) {
    // Project history is a best-effort cache; malformed data must not prevent
    // shell command entry or ghost suggestions.
    console.debug(
      `[powerline-footer] Failed to read bash project history from ${filePath}:`,
      error,
    );
    return [];
  }
}

export async function readProjectHistoryAsync(
  cwd: string,
  signal?: AbortSignal,
  onStat?: (info: Stats) => void,
): Promise<PersistedHistoryEntry[]> {
  const filePath = projectHistoryPath(cwd);
  let info;
  try {
    info = await withAbort(stat(filePath), signal);
    if (!info || !info.isFile()) return [];
    onStat?.(info);
    if (info.size > PROJECT_HISTORY_MAX_BYTES) return [];
  } catch {
    return [];
  }
  if (signal?.aborted) return [];

  const cached = projectHistoryCache.get(filePath);
  if (
    cached &&
    cached.mtimeMs === info.mtimeMs &&
    cached.ctimeMs === info.ctimeMs &&
    cached.size === info.size
  ) {
    return cached.value.slice();
  }

  const pendingKey = versionKey(
    filePath,
    info.mtimeMs,
    info.ctimeMs,
    info.size,
  );
  const existing = projectHistoryPending.get(pendingKey);
  if (existing) {
    const result = await consumePending(existing, signal, () => {
      if (projectHistoryPending.get(pendingKey) === existing) {
        projectHistoryPending.delete(pendingKey);
      }
    });
    if (existing.controller.signal.aborted && !signal?.aborted) {
      if (projectHistoryPending.get(pendingKey) === existing) {
        projectHistoryPending.delete(pendingKey);
      }
      return readProjectHistoryAsync(cwd, signal, onStat);
    }
    return result ?? [];
  }

  const controller = new AbortController();
  const record: PendingHistory<PersistedHistoryEntry[]> = {
    promise: Promise.resolve([]),
    controller,
    consumers: 0,
    settled: false,
  };
  record.promise = (async (): Promise<PersistedHistoryEntry[]> => {
    const raw = await readBoundedFileAsync(
      filePath,
      PROJECT_HISTORY_MAX_BYTES,
      controller.signal,
    );
    if (raw === null || controller.signal.aborted) return [];
    const entries = parseProjectHistory(raw);
    if (!controller.signal.aborted) {
      cacheSet(projectHistoryCache, filePath, {
        mtimeMs: info.mtimeMs,
        ctimeMs: info.ctimeMs,
        size: info.size,
        value: entries,
      });
    }
    return entries;
  })();
  registerPending(projectHistoryPending, pendingKey, record);
  try {
    return (
      (await consumePending(record, signal, () => {
        if (projectHistoryPending.get(pendingKey) === record) {
          projectHistoryPending.delete(pendingKey);
        }
      })) ?? []
    );
  } catch (error) {
    console.debug(
      `[powerline-footer] Failed to read bash project history from ${filePath}:`,
      error,
    );
    return [];
  }
}

function appendedHistoryEntries(
  existing: PersistedHistoryEntry[],
  command: string,
  entryCwd: string,
): PersistedHistoryEntry[] | null {
  const normalizedCommand = cleanHistoryCommand(command);
  if (!normalizedCommand) return null;
  const normalizedCwd = cleanHistoryCommand(entryCwd) ?? "";
  return [
    {
      command: normalizedCommand,
      cwd: normalizedCwd,
      timestamp: Date.now(),
    },
    ...existing.filter((entry) => entry.command !== normalizedCommand),
  ].slice(0, PROJECT_HISTORY_MAX_ENTRIES);
}

function serializeHistoryEntries(
  entries: PersistedHistoryEntry[],
): string | null {
  const header = '{\n  "version": 1,\n  "entries": [\n';
  const footer = "\n  ]\n}\n";
  const chunks: string[] = [];
  let bytes = Buffer.byteLength(header) + Buffer.byteLength(footer);
  for (const entry of entries) {
    const chunk = JSON.stringify(entry, null, 2)
      .split("\n")
      .map((line) => `    ${line}`)
      .join("\n");
    const piece = `${chunks.length > 0 ? ",\n" : ""}${chunk}`;
    const pieceBytes = Buffer.byteLength(piece, "utf8");
    if (bytes + pieceBytes > PROJECT_HISTORY_MAX_BYTES) break;
    chunks.push(piece);
    bytes += pieceBytes;
  }
  if (chunks.length === 0) return null;
  entries.length = chunks.length;
  return `${header}${chunks.join("")}${footer}`;
}

export function appendProjectHistory(
  cwd: string,
  command: string,
  entryCwd: string,
): void {
  const filePath = projectHistoryPath(cwd);

  // Never replace an oversized existing cache with a one-entry file. The
  // reader is bounded, so an oversized external file is left untouched.
  try {
    if (statSync(filePath).size > PROJECT_HISTORY_MAX_BYTES) {
      console.debug(
        `[powerline-footer] Leaving oversized bash project history untouched: ${filePath}`,
      );
      return;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      console.debug(
        `[powerline-footer] Failed to stat bash project history ${filePath}:`,
        error,
      );
      return;
    }
  }

  const next = appendedHistoryEntries(
    readProjectHistory(cwd),
    command,
    entryCwd,
  );
  if (!next) return;

  try {
    mkdirSync(dirname(filePath), { recursive: true });
    const serialized = serializeHistoryEntries(next);
    if (serialized === null) {
      console.debug(
        `[powerline-footer] Refusing to write oversized bash project history: ${filePath}`,
      );
      return;
    }
    writeFileSync(filePath, serialized);
    const info = statSync(filePath);
    cacheSet(projectHistoryCache, filePath, {
      mtimeMs: info.mtimeMs,
      ctimeMs: info.ctimeMs,
      size: info.size,
      value: next,
    });
  } catch (error) {
    // History persistence should never block a successful shell command.
    console.debug(
      `[powerline-footer] Failed to persist bash project history to ${filePath}:`,
      error,
    );
  }
}

let projectHistoryWriteQueue: Promise<void> = Promise.resolve();

export function appendProjectHistoryAsync(
  cwd: string,
  command: string,
  entryCwd: string,
): Promise<void> {
  projectHistoryWriteQueue = projectHistoryWriteQueue
    .catch(() => {})
    .then(async () => {
      const filePath = projectHistoryPath(cwd);
      let info: Stats | undefined;
      const existing = await readProjectHistoryAsync(
        cwd,
        undefined,
        (statInfo) => {
          info = statInfo;
        },
      );
      if (info && info.size > PROJECT_HISTORY_MAX_BYTES) {
        console.debug(
          `[powerline-footer] Leaving oversized bash project history untouched: ${filePath}`,
        );
        return;
      }
      const next = appendedHistoryEntries(existing, command, entryCwd);
      if (!next) return;
      const serialized = serializeHistoryEntries(next);
      if (serialized === null) {
        console.debug(
          `[powerline-footer] Refusing to write oversized bash project history: ${filePath}`,
        );
        return;
      }
      try {
        await mkdir(dirname(filePath), { recursive: true });
        await writeFile(filePath, serialized, "utf8");
        const writtenInfo = await stat(filePath);
        cacheSet(projectHistoryCache, filePath, {
          mtimeMs: writtenInfo.mtimeMs,
          ctimeMs: writtenInfo.ctimeMs,
          size: writtenInfo.size,
          value: next,
        });
      } catch (error) {
        console.debug(
          `[powerline-footer] Failed to persist bash project history to ${filePath}:`,
          error,
        );
      }
    })
    .catch((error) => {
      console.debug(
        "[powerline-footer] Queued bash history append failed:",
        error,
      );
    });
  return projectHistoryWriteQueue;
}

export async function flushProjectHistoryWrites(): Promise<void> {
  await projectHistoryWriteQueue;
}

function cleanHistoryCommand(value: string | null | undefined): string | null {
  const command = value?.trim();
  if (!command) return null;
  if (command.length <= HISTORY_COMMAND_MAX_CHARS) return command;
  let end = HISTORY_COMMAND_MAX_CHARS;
  const last = command.charCodeAt(end - 1);
  const next = command.charCodeAt(end);
  if (last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
    end--;
  }
  return command.slice(0, end);
}

function parseZshHistoryLine(line: string): string | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  if (!trimmed.startsWith(":")) return cleanHistoryCommand(trimmed);
  const parts = trimmed.split(";");
  if (parts.length < 2) return null;
  return cleanHistoryCommand(parts.slice(1).join(";"));
}

function parseGlobalHistory(raw: string, shellName: string): string[] {
  if (shellName.includes("fish")) {
    // Keep a ring of the newest commands rather than retaining every match
    // from the (already bounded) history tail.
    const ring = new Array<string>(GLOBAL_HISTORY_MAX_ENTRIES);
    let count = 0;
    for (const match of raw.matchAll(/^\s*-\s*cmd:\s*(.+)$/gm)) {
      const command = cleanHistoryCommand(match[1]);
      if (!command) continue;
      ring[count % GLOBAL_HISTORY_MAX_ENTRIES] = command;
      count++;
    }
    const retained = Math.min(count, GLOBAL_HISTORY_MAX_ENTRIES);
    const commands = Array.from(
      { length: retained },
      (_, index) =>
        ring[(count - retained + index) % GLOBAL_HISTORY_MAX_ENTRIES]!,
    );
    return commands.reverse();
  }

  const entries: string[] = [];
  let end = raw.length;
  while (end > 0 && entries.length < GLOBAL_HISTORY_MAX_ENTRIES) {
    if (raw.charCodeAt(end - 1) === 10) end--;
    if (end <= 0) break;
    const start = raw.lastIndexOf("\n", end - 1) + 1;
    const line = raw.slice(start, end);
    const command = shellName.includes("zsh")
      ? parseZshHistoryLine(line)
      : cleanHistoryCommand(line);
    if (command) entries.push(command);
    if (start === 0) break;
    end = start - 1;
  }
  return entries;
}

function globalHistoryFile(shellPath: string): {
  filePath: string;
  shellName: string;
} {
  const shellName = shellPath.split("/").pop()?.toLowerCase() ?? "";
  const home = getHomeDir();
  if (shellName.includes("fish")) {
    return {
      filePath: join(home, ".local", "share", "fish", "fish_history"),
      shellName,
    };
  }
  return {
    filePath:
      process.env.HISTFILE ||
      join(home, shellName.includes("zsh") ? ".zsh_history" : ".bash_history"),
    shellName,
  };
}

export function readGlobalShellHistory(shellPath: string): string[] {
  const { filePath, shellName } = globalHistoryFile(shellPath);
  const cacheKey = `${filePath}\0${shellName}`;
  try {
    const info = statSync(filePath);
    if (!info.isFile()) return [];
    const cached = globalHistoryCache.get(cacheKey);
    if (
      cached &&
      cached.mtimeMs === info.mtimeMs &&
      cached.ctimeMs === info.ctimeMs &&
      cached.size === info.size
    ) {
      return cached.value.slice();
    }
    const raw = readTailSync(filePath, GLOBAL_HISTORY_TAIL_BYTES);
    if (raw === null) return [];
    const entries = parseGlobalHistory(raw, shellName);
    cacheSet(globalHistoryCache, cacheKey, {
      mtimeMs: info.mtimeMs,
      ctimeMs: info.ctimeMs,
      size: info.size,
      value: entries,
    });
    return entries.slice();
  } catch (error) {
    // Global shell history is optional recall data; predictions degrade to
    // other sources when the file cannot be read or parsed.
    console.debug(
      `[powerline-footer] Failed to read global shell history for ${shellName}:`,
      error,
    );
    return [];
  }
}

export async function readGlobalShellHistoryAsync(
  shellPath: string,
  signal?: AbortSignal,
): Promise<string[]> {
  const { filePath, shellName } = globalHistoryFile(shellPath);
  const cacheKey = `${filePath}\0${shellName}`;
  try {
    const info = await withAbort(stat(filePath), signal);
    if (!info || !info.isFile() || signal?.aborted) return [];
    const cached = globalHistoryCache.get(cacheKey);
    if (
      cached &&
      cached.mtimeMs === info.mtimeMs &&
      cached.ctimeMs === info.ctimeMs &&
      cached.size === info.size
    ) {
      return cached.value.slice();
    }

    const pendingKey = `${versionKey(filePath, info.mtimeMs, info.ctimeMs, info.size)}\0${shellName}`;
    const existing = globalHistoryPending.get(pendingKey);
    if (existing) {
      const result = await consumePending(existing, signal, () => {
        if (globalHistoryPending.get(pendingKey) === existing) {
          globalHistoryPending.delete(pendingKey);
        }
      });
      if (existing.controller.signal.aborted && !signal?.aborted) {
        if (globalHistoryPending.get(pendingKey) === existing) {
          globalHistoryPending.delete(pendingKey);
        }
        return readGlobalShellHistoryAsync(shellPath, signal);
      }
      return result ?? [];
    }

    const controller = new AbortController();
    const record: PendingHistory<string[]> = {
      promise: Promise.resolve([]),
      controller,
      consumers: 0,
      settled: false,
    };
    record.promise = (async (): Promise<string[]> => {
      const raw = await readTailAsync(
        filePath,
        GLOBAL_HISTORY_TAIL_BYTES,
        controller.signal,
      );
      if (raw === null || controller.signal.aborted) return [];
      const entries = parseGlobalHistory(raw, shellName);
      if (!controller.signal.aborted) {
        cacheSet(globalHistoryCache, cacheKey, {
          mtimeMs: info.mtimeMs,
          ctimeMs: info.ctimeMs,
          size: info.size,
          value: entries,
        });
      }
      return entries;
    })();
    registerPending(globalHistoryPending, pendingKey, record);
    return (
      (await consumePending(record, signal, () => {
        if (globalHistoryPending.get(pendingKey) === record) {
          globalHistoryPending.delete(pendingKey);
        }
      })) ?? []
    );
  } catch (error) {
    console.debug(
      `[powerline-footer] Failed to read global shell history for ${shellName}:`,
      error,
    );
    return [];
  }
}

export function matchHistoryEntries(
  entries: string[],
  prefix: string,
  limit: number,
): string[] {
  const maxMatches = Number.isFinite(limit)
    ? Math.max(0, Math.floor(limit))
    : 0;
  if (maxMatches === 0) return [];
  const trimmedPrefix = prefix.trim();
  const seen = new Set<string>();
  const matches: string[] = [];

  for (const rawEntry of entries) {
    const entry = rawEntry?.trim();
    if (!entry || seen.has(entry)) continue;
    if (trimmedPrefix && !entry.startsWith(trimmedPrefix)) continue;
    seen.add(entry);
    matches.push(entry);
    if (matches.length >= maxMatches) break;
  }

  return matches;
}
