// SPDX-FileCopyrightText: 2026 Hari Srinivasan <harisrini21@gmail.com>
// SPDX-License-Identifier: AGPL-3.0-only
//
// Vendored AGPL code — part of the @observal/pi-insights vendor copy in this
// directory (see ./LICENSE and the repo-root NOTICE). Split out of the
// original single-file module; behavior preserved verbatim.

import { createReadStream } from "node:fs";
import { extname } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { boundTranscript } from "./transcript.ts";
import type {
  AnyEntry,
  AnyMessage,
  ContentBlock,
  SessionMeta,
} from "./types.ts";

/** Hard limits for the JSONL reader used instead of materializing a whole
 * SessionManager. Pi writes one JSON entry per line; a malformed or oversized
 * line is skipped without allowing it to grow the reader buffer forever. */
export const MAX_SESSION_ENTRIES = 5_000;
export const MAX_SESSION_BYTES = 8 * 1024 * 1024;
export const MAX_SESSION_LINE_BYTES = 1024 * 1024;
export const MAX_TRANSCRIPT_ENTRIES = 2_000;
export const MAX_STATS_SAMPLES = 1_000;

export interface SessionReadBounds {
  maxEntries?: number;
  maxBytes?: number;
  maxLineBytes?: number;
}

function positiveInteger(value: number | undefined, fallback: number): number {
  return value === undefined || !Number.isFinite(value) || value <= 0
    ? fallback
    : Math.floor(value);
}

function nonNegativeInteger(
  value: number | undefined,
  fallback: number,
): number {
  return value === undefined || !Number.isFinite(value) || value < 0
    ? fallback
    : Math.floor(value);
}

function parseSessionEntry(line: string): AnyEntry | undefined {
  if (!line.trim()) return undefined;
  try {
    const parsed = JSON.parse(line) as AnyEntry;
    if (!parsed || typeof parsed !== "object") return undefined;
    // The session header is metadata, not an entry returned by getEntries().
    if (parsed.type === "session") return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

/**
 * Read a Pi JSONL session without constructing a SessionManager or retaining
 * the complete file. The returned array is capped by entries and bytes; the
 * stream is closed as soon as either bound is reached. This is intentionally
 * a best-effort analytics reader: malformed lines are ignored just as they
 * are by the surrounding insights pipeline.
 */
export async function readSessionEntriesBounded(
  sessionPath: string,
  bounds: SessionReadBounds = {},
): Promise<AnyEntry[]> {
  const maxEntries = positiveInteger(bounds.maxEntries, MAX_SESSION_ENTRIES);
  const maxBytes = nonNegativeInteger(bounds.maxBytes, MAX_SESSION_BYTES);
  const maxLineBytes = positiveInteger(
    bounds.maxLineBytes,
    MAX_SESSION_LINE_BYTES,
  );
  const entries: AnyEntry[] = [];
  if (maxBytes <= 0) return entries;

  const stream = createReadStream(sessionPath);
  const decoder = new StringDecoder("utf8");
  let buffered = "";
  let bytesRead = 0;
  let discardingOversizedLine = false;
  let stoppedForBytes = false;

  const consumeLine = (line: string): boolean => {
    if (discardingOversizedLine) {
      discardingOversizedLine = false;
      return false;
    }
    if (Buffer.byteLength(line, "utf8") > maxLineBytes) return false;
    const entry = parseSessionEntry(line);
    if (entry) entries.push(entry);
    return entries.length >= maxEntries;
  };

  try {
    for await (const value of stream) {
      let chunk = value as Buffer;
      const remaining = maxBytes - bytesRead;
      if (chunk.length > remaining) {
        chunk = chunk.subarray(0, Math.max(0, remaining));
        stoppedForBytes = true;
      }
      bytesRead += chunk.length;
      buffered += decoder.write(chunk);

      let newline = buffered.indexOf("\n");
      while (newline >= 0) {
        const line = buffered.slice(0, newline);
        buffered = buffered.slice(newline + 1);
        if (consumeLine(line)) return entries;
        newline = buffered.indexOf("\n");
      }
      if (Buffer.byteLength(buffered, "utf8") > maxLineBytes) {
        // Discard through the next newline; never retain a pathological line.
        discardingOversizedLine = true;
        buffered = "";
      }
      if (stoppedForBytes) break;
    }
    if (!stoppedForBytes && !discardingOversizedLine && buffered) {
      consumeLine(buffered);
    }
  } catch (error) {
    // A partial read is still useful; a completely unreadable path lets the
    // composition root fall back to SessionManager.open().
    if (entries.length === 0) throw error;
  } finally {
    stream.destroy();
  }
  return entries;
}

export const EXTENSION_TO_LANGUAGE: Record<string, string> = {
  ".ts": "TypeScript",
  ".tsx": "TypeScript",
  ".js": "JavaScript",
  ".jsx": "JavaScript",
  ".py": "Python",
  ".rb": "Ruby",
  ".go": "Go",
  ".rs": "Rust",
  ".java": "Java",
  ".md": "Markdown",
  ".json": "JSON",
  ".yaml": "YAML",
  ".yml": "YAML",
  ".sh": "Shell",
  ".css": "CSS",
  ".html": "HTML",
  ".c": "C",
  ".cpp": "C++",
  ".cs": "C#",
  ".kt": "Kotlin",
  ".swift": "Swift",
};

export function getLanguageFromPath(filePath: string): string | null {
  return EXTENSION_TO_LANGUAGE[extname(filePath).toLowerCase()] ?? null;
}

export function extractTextFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return (content as ContentBlock[])
    .filter((b) => b.type === "text" && typeof b.text === "string")
    .map((b) => b.text as string)
    .join(" ");
}

export function isHumanMessage(msg: AnyMessage): boolean {
  const content = msg.content;
  if (typeof content === "string" && (content as string).trim()) return true;
  if (Array.isArray(content)) {
    return (content as ContentBlock[]).some(
      (b) =>
        b.type === "text" &&
        typeof b.text === "string" &&
        (b.text as string).trim().length > 0,
    );
  }
  return false;
}

export function countNewlines(s: string): number {
  return (s.match(/\n/g) ?? []).length;
}

function pushRecentSample<T>(samples: T[], value: T): void {
  if (samples.length >= MAX_STATS_SAMPLES) samples.shift();
  samples.push(value);
}

/** Detect sessions that were spawned by the insights pipeline itself */
export function isMetaSession(entries: AnyEntry[]): boolean {
  let userMsgCount = 0;
  for (const entry of entries) {
    if (entry.type !== "message") continue;
    const msg = entry.message as AnyMessage | undefined;
    if (!msg) continue;
    if (msg.role === "user" && isHumanMessage(msg)) {
      const text = extractTextFromContent(msg.content);
      if (
        text.includes("RESPOND WITH ONLY A VALID JSON OBJECT") ||
        text.includes("record_facets") ||
        text.includes("extract structured facets") ||
        text.includes("At a Glance")
      )
        return true;
      userMsgCount++;
      if (userMsgCount >= 3) break;
    }
  }
  return false;
}

export function extractSessionStats(entries: AnyEntry[], sessionPath: string) {
  void sessionPath;
  const toolCounts: Record<string, number> = {};
  const languages: Record<string, number> = {};
  const toolErrorCategories: Record<string, number> = {};
  const filesModified = new Set<string>();
  const userResponseTimes: number[] = [];
  const messageHours: number[] = [];
  const userMessageTimestamps: string[] = [];

  let gitCommits = 0;
  let gitPushes = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let totalCost = 0;
  let userInterruptions = 0;
  let toolErrors = 0;
  let usesSubagent = false;
  let usesMcp = false;
  let linesAdded = 0;
  let linesRemoved = 0;
  let userMessageCount = 0;
  let assistantMessageCount = 0;
  let firstPrompt = "";

  const modelUsage: Record<
    string,
    {
      input_tokens: number;
      output_tokens: number;
      cost: number;
      message_count: number;
    }
  > = {};

  let lastAssistantTs: number | null = null;

  // Keep only a bounded recent sample in the persisted metadata. The raw
  // session reader is bounded too, but these arrays must not become a second
  // unbounded representation of a very large session.
  const pushResponseTime = (value: number) =>
    pushRecentSample(userResponseTimes, value);
  const pushMessageHour = (value: number) =>
    pushRecentSample(messageHours, value);
  const pushMessageTimestamp = (value: string) =>
    pushRecentSample(userMessageTimestamps, value);

  // Deduplicate tool call IDs to avoid double-counting branched entries
  const seenToolCallIds = new Set<string>();

  for (const entry of entries) {
    if (entry.type !== "message") continue;
    const msg = entry.message as AnyMessage | undefined;
    if (!msg) continue;

    const msgTs = typeof msg.timestamp === "number" ? msg.timestamp : null;

    // ── assistant message ──
    if (msg.role === "assistant") {
      assistantMessageCount++;
      if (msgTs) lastAssistantTs = msgTs;

      // Model tracking
      const modelName = (msg.model as string) ?? "unknown";

      // Tokens + cost
      const usage = msg.usage as Record<string, unknown> | undefined;
      if (usage) {
        const msgInput = (usage.input as number) ?? 0;
        const msgOutput = (usage.output as number) ?? 0;
        const cost = usage.cost as Record<string, number> | undefined;
        const msgCost = cost?.total ?? 0;

        inputTokens += msgInput;
        outputTokens += msgOutput;
        if (msgCost) totalCost += msgCost;

        if (!modelUsage[modelName])
          modelUsage[modelName] = {
            input_tokens: 0,
            output_tokens: 0,
            cost: 0,
            message_count: 0,
          };
        modelUsage[modelName]!.input_tokens += msgInput;
        modelUsage[modelName]!.output_tokens += msgOutput;
        modelUsage[modelName]!.cost += msgCost;
        modelUsage[modelName]!.message_count++;
      }

      // Tool calls inside content
      const content = msg.content;
      if (Array.isArray(content)) {
        for (const block of content as ContentBlock[]) {
          if (block.type !== "toolCall") continue;
          const toolName = (block.name as string) ?? "";
          const toolId = (block.id as string) ?? Math.random().toString(36);

          if (seenToolCallIds.has(toolId)) continue;
          seenToolCallIds.add(toolId);

          toolCounts[toolName] = (toolCounts[toolName] ?? 0) + 1;

          if (toolName === "subagent") usesSubagent = true;
          if (toolName.startsWith("mcp__")) usesMcp = true;

          const args = (block.arguments as Record<string, unknown>) ?? {};
          const filePath =
            (args.path as string) ?? (args.file_path as string) ?? "";

          if (filePath) {
            const lang = getLanguageFromPath(filePath);
            if (lang) languages[lang] = (languages[lang] ?? 0) + 1;
          }

          if (toolName === "write" && filePath) {
            filesModified.add(filePath);
            const content_ = (args.content as string) ?? "";
            linesAdded += countNewlines(content_) + 1;
          }

          if (toolName === "edit" && filePath) {
            filesModified.add(filePath);
            const edits =
              (args.edits as Array<{
                oldText?: string;
                newText?: string;
                old_string?: string;
                new_string?: string;
              }>) ?? [];
            for (const e of edits) {
              const oldText = e.oldText ?? e.old_string ?? "";
              const newText = e.newText ?? e.new_string ?? "";
              linesAdded += countNewlines(newText) + 1;
              linesRemoved += countNewlines(oldText) + 1;
            }
          }

          if (toolName === "bash") {
            const cmd = (args.command as string) ?? "";
            if (cmd.includes("git commit")) gitCommits++;
            if (cmd.includes("git push")) gitPushes++;
          }
        }
      }
    }

    // ── user message (human) ──
    if (msg.role === "user" && isHumanMessage(msg)) {
      userMessageCount++;
      const text = extractTextFromContent(msg.content);

      if (!firstPrompt && text.trim()) firstPrompt = text.trim().slice(0, 300);

      if (text.includes("[Request interrupted by user")) userInterruptions++;

      if (msgTs) {
        const d = new Date(msgTs);
        pushMessageHour(d.getHours());
        pushMessageTimestamp(d.toISOString());

        if (lastAssistantTs !== null) {
          const gapSec = (msgTs - lastAssistantTs) / 1000;
          if (gapSec > 2 && gapSec < 3600) pushResponseTime(gapSec);
        }
      }
    }

    // ── tool result ──
    if (msg.role === "toolResult") {
      const isError = (msg.isError as boolean) === true;
      if (isError) {
        toolErrors++;
        const resultText = extractTextFromContent(msg.content).toLowerCase();
        let cat = "Other";
        if (resultText.includes("exit code")) cat = "Command Failed";
        else if (
          resultText.includes("rejected") ||
          resultText.includes("doesn't want")
        )
          cat = "User Rejected";
        else if (
          resultText.includes("string to replace not found") ||
          resultText.includes("no changes")
        )
          cat = "Edit Failed";
        else if (resultText.includes("modified since read"))
          cat = "File Changed";
        else if (
          resultText.includes("exceeds maximum") ||
          resultText.includes("too large")
        )
          cat = "File Too Large";
        else if (
          resultText.includes("file not found") ||
          resultText.includes("does not exist")
        )
          cat = "File Not Found";
        toolErrorCategories[cat] = (toolErrorCategories[cat] ?? 0) + 1;
      }
    }
  }

  return {
    toolCounts,
    languages,
    toolErrorCategories,
    filesModified: filesModified.size,
    userResponseTimes,
    messageHours,
    userMessageTimestamps,
    gitCommits,
    gitPushes,
    inputTokens,
    outputTokens,
    totalCost,
    userInterruptions,
    toolErrors,
    usesSubagent,
    usesMcp,
    linesAdded,
    linesRemoved,
    userMessageCount,
    assistantMessageCount,
    firstPrompt,
    modelUsage,
  };
}

export function buildSessionMeta(
  info: {
    id: string;
    path: string;
    cwd: string;
    created: Date;
    modified: Date;
  },
  entries: AnyEntry[],
): SessionMeta {
  const stats = extractSessionStats(entries, info.path);
  return {
    session_id: info.id,
    session_path: info.path,
    project_path: info.cwd,
    start_time: info.created.toISOString(),
    duration_minutes: Math.round(
      (info.modified.getTime() - info.created.getTime()) / 1000 / 60,
    ),
    user_message_count: stats.userMessageCount,
    assistant_message_count: stats.assistantMessageCount,
    tool_counts: stats.toolCounts,
    languages: stats.languages,
    git_commits: stats.gitCommits,
    git_pushes: stats.gitPushes,
    input_tokens: stats.inputTokens,
    output_tokens: stats.outputTokens,
    total_cost: stats.totalCost,
    first_prompt: stats.firstPrompt,
    user_interruptions: stats.userInterruptions,
    user_response_times: stats.userResponseTimes,
    tool_errors: stats.toolErrors,
    tool_error_categories: stats.toolErrorCategories,
    uses_subagent: stats.usesSubagent,
    uses_mcp: stats.usesMcp,
    lines_added: stats.linesAdded,
    lines_removed: stats.linesRemoved,
    files_modified: stats.filesModified,
    message_hours: stats.messageHours,
    user_message_timestamps: stats.userMessageTimestamps,
    model_usage: stats.modelUsage,
  };
}

export function formatTranscript(
  entries: AnyEntry[],
  meta: SessionMeta,
): string {
  const lines: string[] = [
    `Session: ${meta.session_id.slice(0, 8)}`,
    `Date: ${meta.start_time}`,
    `Project: ${meta.project_path}`,
    `Duration: ${meta.duration_minutes} min`,
    "",
  ];

  let messageEntries = 0;
  for (const entry of entries) {
    if (entry.type !== "message") continue;
    messageEntries++;
    if (messageEntries > MAX_TRANSCRIPT_ENTRIES) {
      lines.push(
        "[... later transcript entries omitted for bounded insights ...]",
      );
      break;
    }
    const msg = entry.message as AnyMessage | undefined;
    if (!msg) continue;

    if (msg.role === "user" && isHumanMessage(msg)) {
      const text = extractTextFromContent(msg.content).slice(0, 500);
      if (text.trim()) lines.push(`[User]: ${text}`);
    } else if (msg.role === "assistant") {
      const content = msg.content;
      if (Array.isArray(content)) {
        for (const block of content as ContentBlock[]) {
          if (block.type === "text" && block.text) {
            lines.push(`[Assistant]: ${(block.text as string).slice(0, 300)}`);
          } else if (block.type === "toolCall" && block.name) {
            lines.push(`[Tool: ${block.name as string}]`);
          }
        }
      }
    }
  }

  return boundTranscript(lines.join("\n"));
}
