import { opendir } from "node:fs/promises";
import { spawn } from "node:child_process";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import type {
  AutocompleteItem,
  AutocompleteProvider,
  AutocompleteSuggestions,
} from "@earendil-works/pi-tui";
import {
  matchHistoryEntries,
  readGlobalShellHistoryAsync,
  readProjectHistoryAsync,
} from "./history.ts";
import type { ExtendedCompletionItem, GhostSuggestion } from "./types.ts";

interface TokenContext {
  line: string;
  cursorCol: number;
  beforeCursor: string;
  afterCursor: string;
  token: string;
  tokenStart: number;
  tokenEnd: number;
  tokenIndex: number;
  previousTokens: string[];
}

export interface OneOffBashCommandContext {
  prefix: string;
  command: string;
  offset: number;
}

const GIT_SUBCOMMANDS = [
  "add",
  "bisect",
  "branch",
  "checkout",
  "cherry-pick",
  "clean",
  "clone",
  "commit",
  "diff",
  "fetch",
  "grep",
  "init",
  "log",
  "merge",
  "mv",
  "pull",
  "push",
  "rebase",
  "reset",
  "restore",
  "revert",
  "rm",
  "show",
  "stash",
  "status",
  "switch",
  "tag",
  "worktree",
];

const GIT_REFS_TTL_MS = 3000;
const PATH_SUGGESTION_TTL_MS = 1000;
const PATH_CACHE_MAX_ENTRIES = 5000;
const COMPLETION_CACHE_MAX_CWDS = 8;
const GIT_OUTPUT_MAX_CHARS = 256 * 1024;
const GIT_TIMEOUT_MS = 250;

interface GitRefsCacheEntry {
  refs: string[];
  timestamp: number;
}
interface PendingGitRefs {
  promise: Promise<string[] | null>;
  controller: AbortController;
  consumers: number;
  settled: boolean;
}
interface PathEntry {
  name: string;
  directory: boolean;
}
interface PathCacheEntry {
  entries: PathEntry[];
  timestamp: number;
  truncated?: boolean;
}
interface PendingPathRead {
  promise: Promise<PathEntry[]>;
  consumers: number;
  settled: boolean;
  cancelled: boolean;
}
const gitRefsCache = new Map<string, GitRefsCacheEntry>();
const gitRefsPending = new Map<string, PendingGitRefs>();
const pathSuggestionCache = new Map<string, PathCacheEntry>();
const pathPrefixCache = new Map<string, PathCacheEntry>();
const pathReadsPending = new Map<string, PendingPathRead>();

function setBoundedCache<V>(
  cache: Map<string, V>,
  key: string,
  value: V,
): void {
  cache.set(key, value);
  while (cache.size > COMPLETION_CACHE_MAX_CWDS) {
    const oldest = cache.keys().next().value as string | undefined;
    if (oldest !== undefined) cache.delete(oldest);
  }
}

function awaitWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal,
): Promise<T | null> {
  if (signal.aborted) return Promise.resolve(null);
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

function tokenizeBeforeCursor(text: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let escaped = false;

  for (const char of text) {
    if (escaped) {
      current += char;
      escaped = false;
      continue;
    }

    if (char === "\\") {
      escaped = true;
      current += char;
      continue;
    }

    if (quote) {
      current += char;
      if (char === quote) quote = null;
      continue;
    }

    if (char === "'" || char === '"') {
      quote = char;
      current += char;
      continue;
    }

    if (/\s/.test(char)) {
      if (current) {
        tokens.push(current);
        current = "";
      }
      continue;
    }

    current += char;
  }

  if (current) tokens.push(current);
  return tokens;
}

function getTokenContext(line: string, cursorCol: number): TokenContext {
  const beforeCursor = line.slice(0, cursorCol);
  const afterCursor = line.slice(cursorCol);
  const tokens = tokenizeBeforeCursor(beforeCursor);

  let tokenStart = 0;
  for (let i = beforeCursor.length - 1; i >= 0; i -= 1) {
    const char = beforeCursor[i];
    if (char && /\s/.test(char)) {
      tokenStart = i + 1;
      break;
    }
  }

  let tokenEnd = cursorCol;
  for (let i = cursorCol; i < line.length; i += 1) {
    const char = line[i];
    if (char && /\s/.test(char)) break;
    tokenEnd = i + 1;
  }

  return {
    line,
    cursorCol,
    beforeCursor,
    afterCursor,
    token: line.slice(tokenStart, tokenEnd),
    tokenStart,
    tokenEnd,
    tokenIndex: Math.max(0, tokens.length - 1),
    previousTokens: tokens,
  };
}

export function getOneOffBashCommandContext(
  line: string,
): OneOffBashCommandContext | null {
  if (line.startsWith("!!")) {
    return {
      prefix: "!!",
      command: line.slice(2),
      offset: 2,
    };
  }

  if (line.startsWith("!")) {
    return {
      prefix: "!",
      command: line.slice(1),
      offset: 1,
    };
  }

  return null;
}

function supportsShouldTriggerFileCompletion(
  provider: AutocompleteProvider,
): provider is AutocompleteProvider & {
  shouldTriggerFileCompletion(
    lines: string[],
    cursorLine: number,
    cursorCol: number,
  ): boolean;
} {
  return (
    "shouldTriggerFileCompletion" in provider &&
    typeof provider.shouldTriggerFileCompletion === "function"
  );
}

function isExtendedCompletionItem(
  item: AutocompleteItem,
): item is ExtendedCompletionItem {
  return (
    "replacement" in item &&
    typeof item.replacement === "string" &&
    "startCol" in item &&
    typeof item.startCol === "number" &&
    "endCol" in item &&
    typeof item.endCol === "number"
  );
}

function uniqueByReplacement(
  items: ExtendedCompletionItem[],
): ExtendedCompletionItem[] {
  const best = new Map<string, ExtendedCompletionItem>();
  for (const item of items) {
    const key = `${item.startCol}:${item.endCol}:${item.replacement}`;
    const existing = best.get(key);
    if (!existing || item.score > existing.score) {
      best.set(key, item);
    }
  }
  return [...best.values()].sort(
    (a, b) => b.score - a.score || a.label.localeCompare(b.label),
  );
}

function pathBase(
  token: string,
  cwd: string,
): { dir: string; prefix: string; displayPrefix: string } {
  const expanded = token.startsWith("~/")
    ? join(process.env.HOME || "", token.slice(2))
    : token;

  const hasSlash = expanded.includes("/");
  if (!hasSlash) {
    return { dir: cwd, prefix: expanded, displayPrefix: "" };
  }

  const baseDir = expanded.endsWith("/")
    ? expanded.slice(0, -1)
    : dirname(expanded);
  const resolvedDir = isAbsolute(baseDir) ? baseDir : resolve(cwd, baseDir);
  const prefix = expanded.endsWith("/") ? "" : basename(expanded);
  const displayPrefix = token.endsWith("/")
    ? token
    : token.slice(0, Math.max(0, token.length - prefix.length));
  return { dir: resolvedDir, prefix, displayPrefix };
}

function escapeShellPath(value: string): string {
  return value.replace(/([\\\s"'`$&|;<>()[\]{}?!*])/g, "\\$1");
}

function setPendingPathRead(dir: string, pending: PendingPathRead): void {
  pathReadsPending.set(dir, pending);
  while (pathReadsPending.size > COMPLETION_CACHE_MAX_CWDS) {
    const oldestKey = pathReadsPending.keys().next().value as
      string | undefined;
    if (oldestKey === undefined) break;
    const oldest = pathReadsPending.get(oldestKey);
    if (oldest) oldest.cancelled = true;
    pathReadsPending.delete(oldestKey);
  }
}

function abandonPathRead(dir: string, pending: PendingPathRead): void {
  pending.cancelled = true;
  if (pathReadsPending.get(dir) === pending) pathReadsPending.delete(dir);
}

async function consumePathRead(
  dir: string,
  pending: PendingPathRead,
  signal: AbortSignal,
): Promise<PathEntry[] | null> {
  if (pending.cancelled) {
    abandonPathRead(dir, pending);
    return null;
  }
  if (signal.aborted) {
    if (pending.consumers === 0 && !pending.settled)
      abandonPathRead(dir, pending);
    return null;
  }
  pending.consumers++;
  try {
    return await awaitWithAbort(pending.promise, signal);
  } finally {
    pending.consumers--;
    if (pending.consumers === 0 && !pending.settled) {
      abandonPathRead(dir, pending);
    }
  }
}

function comparePathEntries(a: PathEntry, b: PathEntry): number {
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

/** Keep the lexicographically smallest `limit` entries with a max-heap. */
function offerPathEntry(
  heap: PathEntry[],
  entry: PathEntry,
  limit: number,
): void {
  if (heap.length < limit) {
    heap.push(entry);
    let index = heap.length - 1;
    while (index > 0) {
      const parent = (index - 1) >> 1;
      if (comparePathEntries(heap[parent]!, entry) >= 0) break;
      heap[index] = heap[parent]!;
      index = parent;
    }
    heap[index] = entry;
    return;
  }
  if (comparePathEntries(entry, heap[0]!) >= 0) return;
  heap[0] = entry;
  let index = 0;
  for (;;) {
    const left = index * 2 + 1;
    if (left >= heap.length) break;
    const right = left + 1;
    const child =
      right < heap.length && comparePathEntries(heap[right]!, heap[left]!) > 0
        ? right
        : left;
    if (comparePathEntries(heap[child]!, entry) <= 0) break;
    heap[index] = heap[child]!;
    index = child;
  }
  heap[index] = entry;
}

function sortedPathHeap(heap: PathEntry[]): PathEntry[] {
  return heap.slice().sort(comparePathEntries);
}

async function readPathEntries(
  dir: string,
  prefix: string,
  signal: AbortSignal,
): Promise<PathEntry[] | null> {
  const pendingKey = `${dir}\0prefix:${prefix}`;
  const prefixCached = pathPrefixCache.get(pendingKey);
  if (
    prefixCached &&
    Date.now() - prefixCached.timestamp < PATH_SUGGESTION_TTL_MS
  ) {
    return prefixCached.entries;
  }

  const cached = pathSuggestionCache.get(dir);
  if (cached && Date.now() - cached.timestamp < PATH_SUGGESTION_TTL_MS) {
    const matches = cached.entries
      .filter((entry) => entry.name.startsWith(prefix))
      .slice(0, 100);
    // A complete raw index is authoritative. For a truncated top-5000 index,
    // 100 matches are sufficient; sparse prefixes need the exact scan below.
    if (!cached.truncated || matches.length >= 100) {
      setBoundedCache(pathPrefixCache, pendingKey, {
        entries: matches,
        timestamp: Date.now(),
      });
      return matches;
    }
  }

  const existing = pathReadsPending.get(pendingKey);
  if (existing) return consumePathRead(pendingKey, existing, signal);

  const record: PendingPathRead = {
    promise: Promise.resolve([]),
    consumers: 0,
    settled: false,
    cancelled: false,
  };
  record.promise = (async (): Promise<PathEntry[]> => {
    const directory = await opendir(dir);
    const bounded: PathEntry[] = [];
    const matches: PathEntry[] = [];
    let rawCount = 0;
    try {
      for await (const entry of directory) {
        if (record.cancelled) return [];
        rawCount++;
        const mapped = {
          name: entry.name,
          directory: entry.isDirectory(),
        };
        offerPathEntry(bounded, mapped, PATH_CACHE_MAX_ENTRIES);
        if (entry.name.startsWith(prefix)) {
          offerPathEntry(matches, mapped, 100);
        }
      }
      const sortedBounded = sortedPathHeap(bounded);
      const sortedMatches = sortedPathHeap(matches);
      if (!record.cancelled && pathReadsPending.get(pendingKey) === record) {
        setBoundedCache(pathSuggestionCache, dir, {
          entries: sortedBounded,
          timestamp: Date.now(),
          truncated: rawCount > PATH_CACHE_MAX_ENTRIES,
        });
        setBoundedCache(pathPrefixCache, pendingKey, {
          entries: sortedMatches,
          timestamp: Date.now(),
        });
      }
      return sortedMatches;
    } finally {
      await directory.close().catch(() => {});
    }
  })();
  setPendingPathRead(pendingKey, record);
  const cleanup = (): void => {
    record.settled = true;
    if (pathReadsPending.get(pendingKey) === record) {
      pathReadsPending.delete(pendingKey);
    }
  };
  record.promise.then(cleanup, cleanup);
  return consumePathRead(pendingKey, record, signal);
}

function pathLowerBound(entries: PathEntry[], prefix: string): number {
  let low = 0;
  let high = entries.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (entries[middle]!.name < prefix) low = middle + 1;
    else high = middle;
  }
  return low;
}

async function getPathSuggestions(
  token: string,
  cwd: string,
  signal: AbortSignal,
): Promise<ExtendedCompletionItem[]> {
  if (!token || signal.aborted) return [];
  const { dir, prefix, displayPrefix } = pathBase(token, cwd);
  const entries = await readPathEntries(dir, prefix, signal);
  if (!entries || signal.aborted) return [];

  const items: ExtendedCompletionItem[] = [];
  const start = prefix ? pathLowerBound(entries, prefix) : 0;
  for (
    let index = start;
    index < entries.length && items.length < 100;
    index++
  ) {
    const entry = entries[index]!;
    if (prefix && !entry.name.startsWith(prefix)) break;
    const suffix = entry.directory ? "/" : "";
    const label = `${displayPrefix}${entry.name}${suffix}`;
    const replacement = `${displayPrefix}${escapeShellPath(entry.name)}${suffix}`;
    items.push({
      value: replacement,
      label,
      replacement,
      startCol: 0,
      endCol: 0,
      source: "path",
      score: 40 + (entry.directory ? 4 : 0),
    });
  }
  return items;
}

function runGitAsync(
  args: string[],
  cwd: string,
  signal: AbortSignal,
): Promise<string[] | null> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve(null);
      return;
    }
    let proc: ReturnType<typeof spawn>;
    try {
      proc = spawn("git", args, {
        cwd,
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {
      resolve(null);
      return;
    }

    let stdout = "";
    let outputTruncated = false;
    let settled = false;
    const finish = (entries: string[] | null): void => {
      if (settled) return;
      settled = true;
      if (timeoutId) clearTimeout(timeoutId);
      signal.removeEventListener("abort", onAbort);
      resolve(entries);
    };
    const kill = (): void => {
      try {
        proc.kill();
      } catch {
        // The process may have exited between the event and kill().
      }
    };
    const onAbort = (): void => {
      kill();
      finish(null);
    };

    proc.stdout?.on("data", (data: Buffer | string) => {
      if (outputTruncated) return;
      const chunk = String(data);
      const remaining = GIT_OUTPUT_MAX_CHARS - stdout.length;
      if (chunk.length > remaining) {
        outputTruncated = true;
        stdout += chunk.slice(0, Math.max(0, remaining));
      } else {
        stdout += chunk;
      }
    });
    proc.on("close", (code) => {
      if (code !== 0) {
        finish(null);
        return;
      }
      const lines = stdout.split("\n");
      if (outputTruncated && !stdout.endsWith("\n")) lines.pop();
      finish(lines.map((line) => line.trim()).filter(Boolean));
    });
    proc.on("error", () => finish(null));
    signal.addEventListener("abort", onAbort, { once: true });
    const timeoutId = setTimeout(() => {
      kill();
      finish(null);
    }, GIT_TIMEOUT_MS);
    if (signal.aborted) onAbort();
  });
}

async function getGitRefs(
  cwd: string,
  signal: AbortSignal,
): Promise<string[] | null> {
  if (signal.aborted) return null;
  const cached = gitRefsCache.get(cwd);
  if (cached && Date.now() - cached.timestamp < GIT_REFS_TTL_MS) {
    return cached.refs;
  }

  let pending = gitRefsPending.get(cwd);
  if (
    pending &&
    (pending.settled ||
      (pending.controller.signal.aborted && pending.consumers === 0))
  ) {
    gitRefsPending.delete(cwd);
    pending = undefined;
  }
  if (!pending) {
    const controller = new AbortController();
    const record: PendingGitRefs = {
      promise: Promise.resolve([]),
      controller,
      consumers: 0,
      settled: false,
    };
    const promise = (async (): Promise<string[] | null> => {
      const [branches, tags] = await Promise.all([
        runGitAsync(
          ["branch", "--format=%(refname:short)"],
          cwd,
          controller.signal,
        ),
        runGitAsync(["tag", "--list"], cwd, controller.signal),
      ]);
      if (!branches || !tags || controller.signal.aborted) return null;
      return [...new Set([...branches, ...tags])].slice(0, 500);
    })();
    record.promise = promise;
    pending = record;
    gitRefsPending.set(cwd, record);
    promise.then(
      () => {
        record.settled = true;
        if (gitRefsPending.get(cwd) === record) gitRefsPending.delete(cwd);
      },
      () => {
        record.settled = true;
        if (gitRefsPending.get(cwd) === record) gitRefsPending.delete(cwd);
      },
    );
  }

  const active = pending;
  active.consumers++;
  try {
    const refs = await awaitWithAbort(active.promise, signal);
    if (active.controller.signal.aborted) return null;
    if (refs && !signal.aborted) {
      setBoundedCache(gitRefsCache, cwd, {
        refs,
        timestamp: Date.now(),
      });
    }
    return refs;
  } finally {
    active.consumers--;
    if (active.consumers === 0 && !active.settled) {
      active.controller.abort();
    }
  }
}

async function getGitSuggestions(
  ctx: TokenContext,
  cwd: string,
  signal: AbortSignal,
): Promise<ExtendedCompletionItem[]> {
  const tokens = ctx.previousTokens;
  if (tokens[0] !== "git" || signal.aborted) return [];

  if (ctx.tokenIndex <= 1) {
    return GIT_SUBCOMMANDS.filter((command) =>
      command.startsWith(ctx.token),
    ).map((command) => ({
      value: command,
      label: command,
      replacement: command,
      startCol: 0,
      endCol: 0,
      source: "git",
      score: 52,
    }));
  }

  const subcommand = tokens[1] ?? "";
  if (
    ![
      "checkout",
      "switch",
      "merge",
      "rebase",
      "branch",
      "show",
      "diff",
    ].includes(subcommand)
  ) {
    return [];
  }

  const refs = await getGitRefs(cwd, signal);
  if (!refs || signal.aborted) return [];
  return refs
    .filter((ref) => ref.startsWith(ctx.token))
    .slice(0, 100)
    .map((ref) => ({
      value: ref,
      label: ref,
      replacement: ref,
      startCol: 0,
      endCol: 0,
      source: "git",
      score: 50,
    }));
}

function canUseHistorySuggestion(ctx: TokenContext): boolean {
  return ctx.cursorCol === ctx.line.length && ctx.line.trim().length > 0;
}

function withRange(
  items: ExtendedCompletionItem[],
  startCol: number,
  endCol: number,
): ExtendedCompletionItem[] {
  return items.map((item) => ({ ...item, startCol, endCol }));
}

function applyCompletionToLine(
  line: string,
  item: ExtendedCompletionItem,
): string {
  return (
    line.slice(0, item.startCol) + item.replacement + line.slice(item.endCol)
  );
}

function commandHead(value: string): string {
  return tokenizeBeforeCursor(value.trim())[0] ?? "";
}

function findNewestHistoryMatchForHead(
  entries: string[],
  prefix: string,
  head: string,
): string | null {
  for (const rawEntry of entries) {
    const entry = rawEntry.trim();
    if (!entry || !entry.startsWith(prefix)) continue;
    if (commandHead(entry) !== head) continue;
    return entry;
  }
  return null;
}

function getCuratedCommandFallback(prefix: string): GhostSuggestion | null {
  const trimmed = prefix.trim();
  if (!trimmed) return null;

  if ("cd".startsWith(trimmed)) {
    return { value: "cd ..", source: "path" };
  }

  if ("git".startsWith(trimmed)) {
    return { value: "git status", source: "git" };
  }

  return null;
}

function isLikelyGitCommandHead(prefix: string): boolean {
  const trimmed = prefix.trim();
  return trimmed.length >= 2 && "git".startsWith(trimmed);
}

function boostValidatedItemsFromGlobalHistory(
  line: string,
  items: ExtendedCompletionItem[],
  globalHistoryMatches: string[],
): ExtendedCompletionItem[] {
  if (items.length === 0 || globalHistoryMatches.length === 0) {
    return items;
  }

  const boosts = new Map<string, number>();
  for (const [index, value] of globalHistoryMatches.entries()) {
    boosts.set(value, Math.max(1, 4 - index));
  }

  return items.map((item) => {
    const boost = boosts.get(applyCompletionToLine(line, item));
    return boost ? { ...item, score: item.score + boost } : item;
  });
}

export class BashCompletionEngine {
  async getGhostSuggestion(
    line: string,
    cwd: string,
    shellPath: string,
    signal: AbortSignal,
  ): Promise<GhostSuggestion | null> {
    if (signal.aborted) return null;
    const projectHistoryEntries = await readProjectHistoryAsync(cwd, signal);
    if (signal.aborted) return null;

    if (line.trim().length === 0) {
      const prefix = line;
      const projectHistory = matchHistoryEntries(
        projectHistoryEntries.map((entry) => entry.command),
        line,
        1,
      );
      if (projectHistory.length > 0) {
        return {
          value: `${prefix}${projectHistory[0]!}`,
          source: "project-history",
        };
      }

      return null;
    }

    const ctx = getTokenContext(line, line.length);
    if (!canUseHistorySuggestion(ctx)) return null;

    const projectHistory = matchHistoryEntries(
      projectHistoryEntries.map((entry) => entry.command),
      line,
      10,
    );
    if (projectHistory.length > 0) {
      return { value: projectHistory[0]!, source: "project-history" };
    }

    if (ctx.tokenIndex === 0) {
      const globalEntries = await readGlobalShellHistoryAsync(
        shellPath,
        signal,
      );
      if (signal.aborted) return null;
      return this.getCommandPositionGhostSuggestion(line, globalEntries);
    }

    const [deterministic, globalEntries] = await Promise.all([
      this.getDeterministicInlineSuggestions(ctx, cwd, signal),
      readGlobalShellHistoryAsync(shellPath, signal),
    ]);
    if (signal.aborted) return null;
    const globalHistory = matchHistoryEntries(globalEntries, line, 5);
    const ranked = boostValidatedItemsFromGlobalHistory(
      line,
      uniqueByReplacement(deterministic),
      globalHistory,
    );

    for (const item of ranked) {
      const value = this.buildInlineSuggestionValue(line, item);
      if (value) {
        return { value, source: item.source };
      }
    }

    return null;
  }

  private getCommandPositionGhostSuggestion(
    line: string,
    globalHistoryEntries: string[],
  ): GhostSuggestion | null {
    if (isLikelyGitCommandHead(line)) {
      const globalMatch = findNewestHistoryMatchForHead(
        globalHistoryEntries,
        line,
        "git",
      );
      if (globalMatch) {
        return { value: globalMatch, source: "global-history" };
      }
    }

    return getCuratedCommandFallback(line);
  }

  private async getDeterministicInlineSuggestions(
    ctx: TokenContext,
    cwd: string,
    signal: AbortSignal,
  ): Promise<ExtendedCompletionItem[]> {
    const [gitItems, pathItems] = await Promise.all([
      getGitSuggestions(ctx, cwd, signal),
      getPathSuggestions(ctx.token, cwd, signal),
    ]);
    if (signal.aborted) return [];
    return uniqueByReplacement([
      ...withRange(gitItems, ctx.tokenStart, ctx.tokenEnd),
      ...withRange(pathItems, ctx.tokenStart, ctx.tokenEnd),
    ]);
  }

  private buildInlineSuggestionValue(
    line: string,
    item: ExtendedCompletionItem,
  ): string | null {
    const value = applyCompletionToLine(line, item);
    if (!value.startsWith(line) || value === line) {
      return null;
    }
    return value;
  }
}

export class BashAutocompleteProvider implements AutocompleteProvider {
  getSuggestions(
    _lines?: string[],
    _cursorLine?: number,
    _cursorCol?: number,
    _options?: { signal: AbortSignal; force?: boolean },
  ): Promise<AutocompleteSuggestions | null> {
    return Promise.resolve(null);
  }

  applyCompletion(
    lines: string[],
    cursorLine: number,
    cursorCol: number,
    item: AutocompleteItem,
  ): {
    lines: string[];
    cursorLine: number;
    cursorCol: number;
  } {
    if (!isExtendedCompletionItem(item)) {
      throw new Error(
        "Expected an extended completion item for bash autocomplete",
      );
    }

    return applyExtendedCompletion(lines, cursorLine, item);
  }

  shouldTriggerFileCompletion(): boolean {
    return false;
  }
}

function applyExtendedCompletion(
  lines: string[],
  cursorLine: number,
  item: ExtendedCompletionItem,
): {
  lines: string[];
  cursorLine: number;
  cursorCol: number;
} {
  const currentLine = lines[cursorLine] || "";
  const startCol = Math.max(0, Math.min(item.startCol, currentLine.length));
  const endCol = Math.max(startCol, Math.min(item.endCol, currentLine.length));
  const nextLine =
    currentLine.slice(0, startCol) +
    item.replacement +
    currentLine.slice(endCol);
  const nextLines = [...lines];
  nextLines[cursorLine] = nextLine;
  return {
    lines: nextLines,
    cursorLine,
    cursorCol: startCol + item.replacement.length,
  };
}

export class OneOffBashAutocompleteProvider implements AutocompleteProvider {
  getSuggestions(
    _lines?: string[],
    _cursorLine?: number,
    _cursorCol?: number,
    _options?: { signal: AbortSignal; force?: boolean },
  ): Promise<AutocompleteSuggestions | null> {
    return Promise.resolve(null);
  }

  applyCompletion(
    lines: string[],
    cursorLine: number,
    cursorCol: number,
    item: AutocompleteItem,
  ): {
    lines: string[];
    cursorLine: number;
    cursorCol: number;
  } {
    if (!isExtendedCompletionItem(item)) {
      throw new Error(
        "Expected an extended completion item for one-off bash autocomplete",
      );
    }

    return applyExtendedCompletion(lines, cursorLine, item);
  }

  shouldTriggerFileCompletion(
    lines: string[],
    cursorLine: number,
    cursorCol: number,
  ): boolean {
    const bang =
      cursorLine === 0 ? getOneOffBashCommandContext(lines[0] || "") : null;
    return bang !== null && cursorCol >= bang.offset;
  }
}

export class ModeAwareAutocompleteProvider implements AutocompleteProvider {
  private readonly defaultProvider: AutocompleteProvider | undefined;
  private readonly bashProvider: AutocompleteProvider;
  private readonly oneOffBashProvider: AutocompleteProvider;
  private readonly isBashModeActive: () => boolean;

  constructor(
    defaultProvider: AutocompleteProvider | undefined,
    bashProvider: AutocompleteProvider,
    oneOffBashProvider: AutocompleteProvider,
    isBashModeActive: () => boolean,
  ) {
    this.defaultProvider = defaultProvider;
    this.bashProvider = bashProvider;
    this.oneOffBashProvider = oneOffBashProvider;
    this.isBashModeActive = isBashModeActive;
  }

  getSuggestions(
    lines: string[],
    cursorLine: number,
    cursorCol: number,
    options: { signal: AbortSignal; force?: boolean },
  ): Promise<AutocompleteSuggestions | null> {
    if (this.isBashModeActive()) {
      return this.bashProvider.getSuggestions(
        lines,
        cursorLine,
        cursorCol,
        options,
      );
    }

    const shouldUseOneOffBash =
      supportsShouldTriggerFileCompletion(this.oneOffBashProvider) &&
      this.oneOffBashProvider.shouldTriggerFileCompletion(
        lines,
        cursorLine,
        cursorCol,
      );
    if (shouldUseOneOffBash) {
      return this.oneOffBashProvider.getSuggestions(
        lines,
        cursorLine,
        cursorCol,
        options,
      );
    }

    return (
      this.defaultProvider?.getSuggestions(
        lines,
        cursorLine,
        cursorCol,
        options,
      ) ?? Promise.resolve(null)
    );
  }

  applyCompletion(
    lines: string[],
    cursorLine: number,
    cursorCol: number,
    item: AutocompleteItem,
    prefix: string,
  ) {
    if (this.isBashModeActive()) {
      return this.bashProvider.applyCompletion(
        lines,
        cursorLine,
        cursorCol,
        item,
        prefix,
      );
    }

    const shouldUseOneOffBash =
      supportsShouldTriggerFileCompletion(this.oneOffBashProvider) &&
      this.oneOffBashProvider.shouldTriggerFileCompletion(
        lines,
        cursorLine,
        cursorCol,
      );
    if (shouldUseOneOffBash) {
      return this.oneOffBashProvider.applyCompletion(
        lines,
        cursorLine,
        cursorCol,
        item,
        prefix,
      );
    }

    if (!this.defaultProvider) {
      return { lines, cursorLine, cursorCol };
    }
    return this.defaultProvider.applyCompletion(
      lines,
      cursorLine,
      cursorCol,
      item,
      prefix,
    );
  }

  shouldTriggerFileCompletion(
    lines: string[],
    cursorLine: number,
    cursorCol: number,
  ): boolean {
    if (this.isBashModeActive()) {
      if (!supportsShouldTriggerFileCompletion(this.bashProvider)) {
        return true;
      }

      return this.bashProvider.shouldTriggerFileCompletion(
        lines,
        cursorLine,
        cursorCol,
      );
    }

    const shouldUseOneOffBash =
      supportsShouldTriggerFileCompletion(this.oneOffBashProvider) &&
      this.oneOffBashProvider.shouldTriggerFileCompletion(
        lines,
        cursorLine,
        cursorCol,
      );
    if (shouldUseOneOffBash) {
      return true;
    }

    if (
      !this.defaultProvider ||
      !supportsShouldTriggerFileCompletion(this.defaultProvider)
    ) {
      return false;
    }

    return this.defaultProvider.shouldTriggerFileCompletion(
      lines,
      cursorLine,
      cursorCol,
    );
  }
}
