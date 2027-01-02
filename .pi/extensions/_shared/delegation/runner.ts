/**
 * Subagent process runner.
 *
 * Spawns isolated `pi` processes and streams results back via callbacks.
 */

import { spawn } from "node:child_process";
import { startSubprocess } from "../subprocess.ts";
import {
  acquireSlot,
  releaseSlot,
  borrowSlot,
  unborrowSlot,
  getProcessSlotId,
  isSlotLendable,
  SUBAGENT_SLOT_ENV,
  SUBAGENT_SLOT_PARENT_ENV,
  sleepAbortable,
} from "../concurrency.mjs";
import { createTrailingThrottle } from "../throttle.mjs";
import { isSubagentProcess } from "../subagent-process.ts";
// Shared spawn/AGENTS.md policy (.pi/extensions/_shared/process-policy.mjs,
// re-exported by bin/launcher-helpers.mjs for the launcher): same base-vs-
// project AGENTS.md guard the top-level launcher applies when it composes
// the parent's argv (bin/little-coder.mjs) and the SAME heap-cap parser it
// uses, so children run the parent's exact behaviour and the two spawn
// sites can never drift — and no extension layer imports from bin/.
import { shouldAppendAgentsMd, heapCapArg } from "../process-policy.mjs";
import {
  hasPlannotatorExtension,
  includePlanModeTools,
} from "../plannotator-tools.mjs";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
// AgentToolResult is re-exported by pi-agent-core which is not always installed.
// Define the minimal shape we need locally.
type AgentToolResult<TDetails = unknown> = {
  content: Array<{ type: "text"; text: string }>;
  details?: TDetails;
  isError?: boolean;
  usage?: Record<string, number>;
};
import type { AgentConfig } from "./agents.ts";
import { findAgentByName } from "./agents.ts";
import { parseInheritedCliArgs } from "./runner-cli.js";
import { getMaxQueuedSubagents } from "./settings.js";
import { processPiAbortJsonLine, processPiJsonLine } from "./runner-events.js";
import {
  type DelegationMode,
  type SingleResult,
  type SubagentDetails,
  applyAbortOutcome,
  describeAbortReason,
  emptyUsage,
  getFinalOutput,
  isResultError,
  normalizeCompletedResult,
} from "./types.ts";
// Same retryable/overflow classification pi's own agent loop uses
// (pi-coding-agent imports the same symbols from this entry point), so a
// subagent-level retry means "transient" exactly the same way an in-session
// retry does. pi-ai is a direct dependency, and pi-coding-agent (which we
// already import) depends on it, so it is always resolvable.
import {
  isContextOverflow,
  isRetryableAssistantError,
} from "@earendil-works/pi-ai/compat";

const isWindows = process.platform === "win32";
const SIGKILL_TIMEOUT_MS = 5000;
// Fallback for older/stream-truncated children that never emit
// agent_settled. Current pi emits agent_settled after the prompt settles,
// which lets the normal path finish immediately.
const AGENT_END_GRACE_MS = 2000;
// stdout and stderr are separate pipes. Once agent_settled arrives, give
// already-written stderr abort records one short drain window before the
// print-mode child is finalized; a close event normally wins this race.
const SETTLED_STDERR_DRAIN_MS = 25;
const SUBAGENT_DEPTH_ENV = "PI_SUBAGENT_DEPTH";
const SUBAGENT_MAX_DEPTH_ENV = "PI_SUBAGENT_MAX_DEPTH";
const SUBAGENT_STACK_ENV = "PI_SUBAGENT_STACK";
const SUBAGENT_PREVENT_CYCLES_ENV = "PI_SUBAGENT_PREVENT_CYCLES";
const PI_OFFLINE_ENV = "PI_OFFLINE";
// Inline the task as a single argv element only while it is comfortably under
// the OS per-argument limit (Linux MAX_ARG_STRLEN is 128 KiB; macOS ARG_MAX is
// 256 KiB across all args+env). Larger tasks — the pipeline synthesis and final
// composition embed full prior outputs verbatim — are written to a 0600 temp
// file and referenced with @file so spawn cannot throw E2BIG and the task (which
// may carry repository content) is not exposed on the process command line.
export const TASK_INLINE_MAX_BYTES = 64 * 1024;
// Cross-reference: this is the SAME magnitude as mode-commands/pipeline.ts
// PHASE_THREAD_MAX_BYTES on purpose — a full-budget threaded phase output is
// exactly what decides whether the NEXT phase's task routes inline or through
// the @file temp-file path above. Change one, reconsider the other.

/**
 * Maximum number of UTF-8 bytes retained from a subagent's stderr. The ring
 * is a rolling byte tail, so multibyte input cannot make the cap depend on
 * UTF-16 code-unit count. The cap also covers signal/spawn-error diagnostics
 * appended at close time.
 */
export const SUBAGENT_STDERR_MAX_BYTES = 64 * 1024;
/** @deprecated Use SUBAGENT_STDERR_MAX_BYTES; retained for API compatibility. */
export const SUBAGENT_STDERR_MAX_CHARS = SUBAGENT_STDERR_MAX_BYTES;
const SUBAGENT_STDERR_TAIL_MAX_BYTES = SUBAGENT_STDERR_MAX_BYTES;

/** Maximum buffered bytes in an unterminated subagent stdout JSONL line. */
export const SUBAGENT_STDOUT_MAX_BYTES = 1024 * 1024;
/** Explicit line-oriented alias for callers that prefer that name. */
export const SUBAGENT_STDOUT_LINE_MAX_BYTES = SUBAGENT_STDOUT_MAX_BYTES;

// Shared fan-out ceilings. The subagent tool caps parallel tasks at
// MAX_SUBAGENT_PARALLEL_TASKS and runs at most MAX_SUBAGENT_CONCURRENCY of
// them at once; the programmatic pipelines (mode-commands) reuse the same
// concurrency so the two surfaces cannot drift to different ceilings. Each
// slot is a FULL pi process (~300-500 MB RSS).
export const MAX_SUBAGENT_PARALLEL_TASKS = 8;
export const DEFAULT_SUBAGENT_CONCURRENCY = 4;
// Runaway subagents previously had no turn ceiling unless the caller set
// LITTLE_CODER_MAX_TURNS. Keep a finite backstop for every child (including
// nested children): loop-guard normally catches repeated work much earlier,
// while this bounds a child that keeps making different but unproductive
// calls. The value is injected into the child environment below so both
// turn-cap and finalize-warn resolve the same ceiling. An explicit
// LITTLE_CODER_MAX_TURNS (including 0) always wins.
export const DEFAULT_SUBAGENT_MAX_TURNS = 500;
// Transient-remote-error retry budget: a child whose final LLM call hit a
// transient provider/transport failure (rate limit, 5xx, dropped connection,
// stream cut short, bare 400 with a lost error body) is respawned up to
// this many times TOTAL.
export const SUBAGENT_MAX_ATTEMPTS = 3;
// Exponential backoff between respawns: the gap after attempt N is
// SUBAGENT_RETRY_BASE_BACKOFF_MS * SUBAGENT_RETRY_BACKOFF_GROWTH^(N-1),
// randomized by ±SUBAGENT_RETRY_JITTER so parallel subagents do not re-strike
// the provider in lockstep. Defaults give ~30 s then ~60 s (±25%) — a
// ~1.5 min retry window, long enough for transient provider cooldowns
// (rate limits, overload) to actually clear.
export const SUBAGENT_RETRY_BASE_BACKOFF_MS = 30_000;
export const SUBAGENT_RETRY_BACKOFF_GROWTH = 2;
export const SUBAGENT_RETRY_JITTER = 0.25;

/**
 * Milliseconds to wait before retrying after attempt `attempt` (1-based,
 * i.e. 1 = the wait before the 2nd spawn). Jitter is applied through
 * `rand()` (injectable for tests; 0.5 lands on the exact base).
 */
export function computeRetryBackoffMs(
  attempt: number,
  rand: () => number = Math.random,
): number {
  const base =
    SUBAGENT_RETRY_BASE_BACKOFF_MS *
    SUBAGENT_RETRY_BACKOFF_GROWTH ** Math.max(0, attempt - 1);
  const jitter = 1 + (rand() * 2 - 1) * SUBAGENT_RETRY_JITTER;
  return Math.round(base * jitter);
}

/** Maps signal names to their POSIX numbers for exit code computation. */
const SIGNAL_MAP: Record<string, number> = {
  SIGHUP: 1,
  SIGINT: 2,
  SIGQUIT: 3,
  SIGILL: 4,
  SIGTRAP: 5,
  SIGABRT: 6,
  SIGFPE: 8,
  SIGSEGV: 11,
  SIGPIPE: 13,
  SIGALRM: 14,
  SIGTERM: 15,
  SIGKILL: 9,
  SIGCHLD: 17,
  SIGCONT: 18,
  SIGSTOP: 19,
  SIGTSTP: 20,
  SIGTTIN: 21,
  SIGTTOU: 22,
  SIGBREAK: 21,
  SIGBUS: 10,
  SIGINFO: 29,
  SIGIO: 29,
  SIGIOT: 6,
  SIGLOST: 29,
  SIGPOLL: 29,
  SIGPROF: 27,
  SIGPWR: 30,
  SIGSTKFLT: 16,
  SIGSYS: 12,
  SIGUNUSED: 31,
  SIGURG: 23,
  SIGUSR1: 10,
  SIGUSR2: 12,
  SIGVTALRM: 26,
  SIGWINCH: 28,
  SIGXCPU: 24,
  SIGXFSZ: 25,
};

export type OnUpdateCallback = (
  partial: AgentToolResult<SubagentDetails>,
) => void;

/**
 * Build the canonical failure SingleResult. Single source of shape for every
 * "runAgent returns an error" path (unknown agent, missing fork snapshot,
 * file-prep failure) and for pipeline callers that synthesize a result after
 * a runAgent throw — so the optional fields (model, stopReason, errorMessage)
 * are set consistently in one place.
 */
export function makeFailureResult(
  agentName: string,
  agentSource: SingleResult["agentSource"],
  task: string,
  message: string,
  model?: string,
): SingleResult {
  return {
    agent: agentName,
    agentSource,
    task,
    exitCode: 1,
    messages: [],
    stderr: message,
    usage: emptyUsage(),
    model,
    stopReason: "error",
    errorMessage: message,
  };
}

// ---------------------------------------------------------------------------
// Process helpers
// ---------------------------------------------------------------------------

/**
 * Derive the spawn command from the current process context so child invocations
 * work on Unix and Windows without going through a shell wrapper.
 */
function resolvePiSpawn(): {
  command: string;
  prefixArgs: string[];
  node: boolean;
} {
  const isNode = /[\\/]node(?:\.exe)?$/i.test(process.execPath);
  if (isNode && process.argv[1]) {
    return {
      command: process.execPath,
      prefixArgs: [process.argv[1]],
      node: true,
    };
  }
  return { command: process.execPath, prefixArgs: [], node: false };
}

// ---------------------------------------------------------------------------
// Bounded stderr tail
// ---------------------------------------------------------------------------

/**
 * A circular UTF-8 byte window. `start` is the oldest retained byte and
 * `bytes` is the number of retained bytes. The buffer has a fixed capacity,
 * so chunk count and source-string size cannot make stderr grow without bound.
 */
type StderrTailRing = {
  buffer: Buffer | undefined;
  start: number;
  bytes: number;
};

function createStderrTailRing(): StderrTailRing {
  return { buffer: undefined, start: 0, bytes: 0 };
}

/** Append raw bytes, retaining only the newest SUBAGENT_STDERR_MAX_BYTES. */
function appendStderrTail(ring: StderrTailRing, input: Buffer | string): void {
  const bytes = Buffer.isBuffer(input) ? input : Buffer.from(input, "utf8");
  if (bytes.length === 0) return;

  const capacity = SUBAGENT_STDERR_TAIL_MAX_BYTES;
  // Copy only the suffix of an oversized input; the original chunk is not
  // retained by the ring.
  const tail =
    bytes.length > capacity ? bytes.subarray(bytes.length - capacity) : bytes;
  const buffer = ring.buffer ?? Buffer.alloc(capacity);
  ring.buffer = buffer;

  if (tail.length >= capacity) {
    tail.copy(buffer, 0, tail.length - capacity);
    ring.start = 0;
    ring.bytes = capacity;
    return;
  }

  if (ring.bytes === 0) ring.start = 0;
  if (ring.bytes + tail.length > capacity) {
    const excess = ring.bytes + tail.length - capacity;
    ring.start = (ring.start + excess) % capacity;
    ring.bytes -= excess;
  }

  const writeIndex = (ring.start + ring.bytes) % capacity;
  const first = Math.min(tail.length, capacity - writeIndex);
  tail.copy(buffer, writeIndex, 0, first);
  if (first < tail.length) tail.copy(buffer, 0, first, tail.length);
  ring.bytes += tail.length;
}

/** Decode only complete UTF-8 sequences in an arbitrary byte window. */
function decodeUtf8Window(bytes: Buffer): string {
  let start = 0;
  while (start < bytes.length) {
    const byte = bytes[start];
    if (byte <= 0x7f || (byte >= 0xc2 && byte <= 0xf4)) break;
    start++; // continuation or invalid lead at the truncated left edge
  }

  let end = start;
  while (end < bytes.length) {
    const lead = bytes[end];
    if (lead <= 0x7f) {
      end++;
      continue;
    }
    const length =
      lead >= 0xc2 && lead <= 0xdf
        ? 2
        : lead >= 0xe0 && lead <= 0xef
          ? 3
          : lead >= 0xf0 && lead <= 0xf4
            ? 4
            : 0;
    if (length === 0) {
      end++;
      continue;
    }
    if (end + length > bytes.length) break; // incomplete right-edge sequence
    let valid = true;
    for (let i = 1; i < length; i++) {
      if ((bytes[end + i] & 0xc0) !== 0x80) valid = false;
    }
    const second = bytes[end + 1];
    if (
      (length === 3 && lead === 0xe0 && second < 0xa0) ||
      (length === 3 && lead === 0xed && second > 0x9f) ||
      (length === 4 && lead === 0xf0 && second < 0x90) ||
      (length === 4 && lead === 0xf4 && second > 0x8f)
    ) {
      valid = false;
    }
    if (!valid) {
      end++;
      continue;
    }
    end += length;
  }
  return bytes.toString("utf8", start, end);
}

/** Materialize the retained byte tail once, at close/finalization time. */
function stderrTailToString(ring: StderrTailRing): string {
  if (ring.bytes === 0) return "";
  const buffer = ring.buffer!;
  const capacity = SUBAGENT_STDERR_TAIL_MAX_BYTES;
  const end = ring.start + ring.bytes;
  const bytes =
    end <= capacity
      ? buffer.subarray(ring.start, end)
      : Buffer.concat(
          [buffer.subarray(ring.start), buffer.subarray(0, end - capacity)],
          ring.bytes,
        );
  // A capped tail can begin or end in a multibyte sequence. Drop only the
  // incomplete boundary sequences; sequences split across input chunks are
  // complete in the ring and decode without replacement characters.
  return decodeUtf8Window(bytes);
}

type LineCallback = (line: string) => boolean | void;

/**
 * Incremental UTF-8 JSONL splitter with a fixed-size line buffer.
 *
 * Only the incoming chunk is searched for newlines. Each fragment is copied
 * into the reusable buffer once; a line is decoded once when its delimiter
 * arrives. There is no accumulated-fragment array and no repeated prefix
 * copying as a line grows. stdout uses the heap cap directly and discards an
 * oversized unterminated record; a complete oversized line is decoded once.
 * stderr can spool overflow to a temporary file so an oversized abort reason
 * is still available when it eventually terminates.
 */
class ByteLineSplitter {
  private buffer: Buffer | undefined;
  private length = 0;
  private discarding = false;
  private overflowDir: string | null = null;
  private overflowFile: string | null = null;
  private overflowFailed = false;
  private readonly capacity: number;

  constructor(
    maxBytes: number,
    private readonly spoolOversize = false,
  ) {
    this.capacity = Number.isFinite(maxBytes)
      ? Math.max(0, Math.floor(maxBytes))
      : 0;
  }

  private append(part: Buffer): void {
    if (part.length === 0) return;
    // The caller has already checked the byte cap, so this allocation is
    // amortized over the whole line rather than repeated for every fragment.
    this.buffer ??= Buffer.allocUnsafe(this.capacity);
    part.copy(this.buffer, this.length);
    this.length += part.length;
  }

  private removeOverflow(): void {
    if (this.overflowDir) {
      try {
        fs.rmSync(this.overflowDir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup; the process is already finalizing.
      }
    }
    this.overflowDir = null;
    this.overflowFile = null;
  }

  private writeOverflow(part: Buffer): void {
    if (part.length === 0 || this.overflowFailed || !this.spoolOversize) return;
    try {
      if (!this.overflowFile) {
        this.overflowDir = fs.mkdtempSync(
          path.join(os.tmpdir(), "pi-subagent-line-"),
        );
        this.overflowFile = path.join(this.overflowDir, "line.jsonl");
      }
      fs.appendFileSync(this.overflowFile, part, { mode: 0o600 });
    } catch {
      this.overflowFailed = true;
      this.removeOverflow();
    }
  }

  private startOverflow(part: Buffer): void {
    this.discarding = true;
    if (this.spoolOversize && !this.overflowFailed) {
      // Spool only after the in-memory residual crosses its byte cap. The
      // heap stays bounded even when a complete abort record arrives in many
      // chunks; the file is removed on delimiter, reset, or final flush.
      if (this.length > 0 && this.buffer) {
        this.writeOverflow(this.buffer.subarray(0, this.length));
      }
      this.writeOverflow(part);
    }
    this.length = 0;
  }

  private readOverflow(): string | null {
    if (!this.overflowFile || this.overflowFailed) return null;
    try {
      let line = fs.readFileSync(this.overflowFile, "utf8");
      if (line.endsWith("\r")) line = line.slice(0, -1);
      return line;
    } catch {
      return null;
    }
  }

  private takeLine(): string {
    if (!this.buffer || this.length === 0) {
      this.length = 0;
      return "";
    }
    let end = this.length;
    if (this.buffer[end - 1] === 0x0d) end--;
    const line = this.buffer.toString("utf8", 0, end);
    this.length = 0;
    return line;
  }

  /** Materialize a complete oversized stdout line once, without a fragment list. */
  private takeOversizedLine(part: Buffer): string {
    const bytes =
      this.length > 0 && this.buffer
        ? Buffer.concat(
            [this.buffer.subarray(0, this.length), part],
            this.length + part.length,
          )
        : part;
    let end = bytes.length;
    if (end > 0 && bytes[end - 1] === 0x0d) end--;
    this.length = 0;
    return bytes.toString("utf8", 0, end);
  }

  private resetLine(): void {
    this.length = 0;
    this.discarding = false;
    this.overflowFailed = false;
    this.removeOverflow();
  }

  reset(): void {
    // Release the fixed allocation at finalization; resetLine() deliberately
    // keeps it between lines so a busy stdout stream does not allocate again.
    this.buffer = undefined;
    this.resetLine();
  }

  push(chunk: Buffer | string, onLine: LineCallback): boolean {
    const data =
      typeof chunk === "string"
        ? Buffer.from(chunk, "utf8")
        : Buffer.isBuffer(chunk)
          ? chunk
          : Buffer.from(chunk);
    let offset = 0;
    while (offset < data.length) {
      const newline = data.indexOf(0x0a, offset);
      const complete = newline >= 0;
      const end = complete ? newline : data.length;
      const part = data.subarray(offset, end);
      let line: string | null = null;

      if (this.discarding) {
        this.writeOverflow(part);
        if (complete) line = this.readOverflow();
      } else if (complete) {
        if (this.length + part.length > this.capacity) {
          if (this.spoolOversize) {
            this.startOverflow(part);
            line = this.readOverflow();
          } else {
            // Preserve the historical stdout contract: a complete line is
            // parseable even when it crosses the unterminated-line cap. The
            // fixed buffer still bounds all accumulated fragments; this final
            // concatenation happens once, at the delimiter.
            line = this.takeOversizedLine(part);
          }
        } else {
          this.append(part);
          line = this.length > 0 ? this.takeLine() : null;
        }
      } else if (this.length + part.length > this.capacity) {
        this.startOverflow(part);
      } else {
        this.append(part);
      }

      if (complete) {
        this.resetLine();
        if (line && onLine(line) === false) {
          this.reset();
          return false;
        }
        offset = newline + 1;
        continue;
      }
      break;
    }
    return true;
  }

  finish(onLine: LineCallback): void {
    if (!this.discarding && this.length > 0) {
      const line = this.takeLine();
      if (line.length > 0) onLine(line);
    }
    this.reset();
  }
}

// ---------------------------------------------------------------------------
// Temp file helpers
// ---------------------------------------------------------------------------

function writePromptToTempFile(
  agentName: string,
  prompt: string,
): { dir: string; filePath: string } {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagent-"));
  const safeName = agentName.replace(/[^\w.-]+/g, "_");
  const filePath = path.join(tmpDir, `prompt-${safeName}.md`);
  fs.writeFileSync(filePath, prompt, { encoding: "utf-8", mode: 0o600 });
  return { dir: tmpDir, filePath };
}

export function writeForkSessionToTempFile(
  agentName: string,
  sessionJsonl: string,
): { dir: string; filePath: string } {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagent-"));
  const safeName = agentName.replace(/[^\w.-]+/g, "_");
  const filePath = path.join(tmpDir, `fork-${safeName}.jsonl`);
  fs.writeFileSync(filePath, sessionJsonl, { encoding: "utf-8", mode: 0o600 });
  return { dir: tmpDir, filePath };
}

/**
 * Write a large task message to a 0600 temp file so it can be passed to the
 * child via an `@file` reference instead of as one oversized argv element.
 * Content is the FULL task message text (identical to what the inline path
 * puts on argv, e.g. `Task: ...` or the fork-mode folded prompt), so the
 * child sees exactly the inline-format content apart from the `<file>`
 * wrapper the CLI adds around the read content.
 */
export function writeTaskToTempFile(
  agentName: string,
  message: string,
): { dir: string; filePath: string } {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagent-"));
  const safeName = agentName.replace(/[^\w.-]+/g, "_");
  const rand = randomBytes(4).toString("hex");
  const filePath = path.join(tmpDir, `task-${safeName}-${rand}.md`);
  try {
    fs.writeFileSync(filePath, message, {
      encoding: "utf-8",
      mode: 0o600,
    });
  } catch (err) {
    // The dir was created but the file write failed (ENOSPC/etc.). The
    // caller can't clean it up (we never return it), so the creator must.
    // Rethrow so runAgent's prep catch still reports the failure.
    cleanupTempDir(tmpDir);
    throw err;
  }
  return { dir: tmpDir, filePath };
}

/**
 * Compose the task user message the child receives.
 *
 * Spawn mode (agentPrompt undefined): the plain `Task: <task>` message —
 * the per-agent prompt rides on --append-system-prompt instead.
 *
 * Fork mode (agentPrompt set) — the "alternative" prompt mode: the forked
 * child continues the PARENT's conversation, so its system prompt must NOT
 * be rewritten with the agent prompt. The prompt is injected as normal
 * message content instead, positioned between the forked parent context
 * and the task itself.
 */
export function foldAgentPromptIntoTask(
  task: string,
  agentPrompt?: string | null,
): string {
  if (!agentPrompt || !agentPrompt.trim()) return `Task: ${task}`;
  return `${agentPrompt.trim()}\n\n---\n\nTask: ${task}`;
}

/**
 * Decide how the task reaches the child: inline task message argv element
 * while under TASK_INLINE_MAX_BYTES, otherwise a 0600 temp file referenced as
 * `@<file>`. `agentPrompt` (fork mode) is folded into the message FIRST, so
 * the routing decision measures the full message that will actually be sent.
 * Extracted as a pure-ish function so the routing decision is
 * unit-testable without spawning; `dir` is the temp dir to clean up (null for
 * the inline path).
 */
export function resolveTaskArg(
  agentName: string,
  task: string,
  agentPrompt?: string | null,
): { dir: string | null; arg: string } {
  const message = foldAgentPromptIntoTask(task, agentPrompt ?? null);
  // Measure in UTF-8 BYTES, not code units: multibyte tasks (CJK, emoji) can
  // be up to 4x longer in bytes than in JS string length, and the E2BIG/argv
  // budget is a byte budget. Buffer.byteLength measures without encoding the
  // string, so there is no fast-path to avoid. A code-unit check would inline
  // a 60K-char CJK task (180 KB bytes) and hit E2BIG anyway.
  if (Buffer.byteLength(message, "utf8") > TASK_INLINE_MAX_BYTES) {
    const tmp = writeTaskToTempFile(agentName, message);
    return { dir: tmp.dir, arg: `@${tmp.filePath}` };
  }
  return { dir: null, arg: message };
}

function cleanupTempDir(dir: string | null): void {
  if (!dir) return;
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

// ---------------------------------------------------------------------------
// Build pi CLI arguments
// ---------------------------------------------------------------------------

const inheritedCliArgs = parseInheritedCliArgs(process.argv);

/**
 * The model a child run ACTUALLY runs with: the agent's configured model
 * (already carrying the `subagent_models` override when overrides were
 * applied) else the parent's inherited `--model`. SINGLE SOURCE OF TRUTH for
 * both the `--model` spawn arg (buildPiArgs) and the model shown while the
 * run is in flight / after it finished (attemptResult seed, failure
 * results) — the display and the spawn can never drift. Once the child
 * reports its own model (assistant message metadata) that real value
 * replaces this configured guess (updateAssistantMetadata).
 */
export function resolveChildModel(agent: AgentConfig): string | undefined {
  return agent.model ?? inheritedCliArgs.fallbackModel;
}

/**
 * Fresh-transcript path for a transient-retry attempt N ≥ 2: a retried child
 * must start a FRESH session, never continue the dead attempt's partial
 * transcript (it would re-read the failed turn as context). `<base>-r<N>.jsonl`
 * keeps the sidecar next to the original (same dir/name prefix). Like pi's
 * own session files, the sidecars are retained — the delegations dir is
 * safe for the user to delete manually.
 */
export function transcriptRetryPath(base: string, attempt: number): string {
  const suffix = `-r${attempt}.jsonl`;
  return base.endsWith(".jsonl")
    ? base.slice(0, -".jsonl".length) + suffix
    : base + suffix;
}

/**
 * Starting attempt number for a SPAWN child's transcript sidecar: the first
 * N whose sidecar path (N = 1 → the base, N ≥ 2 → transcriptRetryPath)
 * does NOT already exist on disk.
 *
 * WHY: attemptNo resets to 1 per runAgent call, but a caller's sidecar base
 * path can be deterministic across calls (the pipeline ledger's
 * phaseTranscriptPath is per run+phase), so a cross-run re-spawn — e.g.
 * /pipeline-resume re-running a phase the crashed run's first attempt
 * already wrote a transcript for — would otherwise --session an EXISTING
 * file, and pi RESUMES an existing session path as the child's context
 * (the dead attempt's transcript: duplicated task, poisoned context).
 * 1 when the base is free (the common case — fresh runs are unchanged).
 * Fork mode never scans: its --session is the fork source transcript,
 * resumed as context by design.
 */
export function spawnTranscriptStartAttempt(base: string): number {
  let attempt = 1;
  while (
    fs.existsSync(attempt === 1 ? base : transcriptRetryPath(base, attempt))
  ) {
    attempt += 1;
  }
  return attempt;
}

/** Realpath-equal path comparison with a resolve() fallback for missing paths. */
function samePath(a: string, b: string): boolean {
  try {
    return fs.realpathSync(a) === fs.realpathSync(b);
  } catch {
    return path.resolve(a) === path.resolve(b);
  }
}

/**
 * Which project's `<cwd>/AGENTS.md` (if any) a child gets appended to its
 * system prompt, and if so which file. A subagent gets the PARENT's
 * AGENTS.md when it works in the same cwd as the parent, and its OWN
 * AGENTS.md otherwise. A same cwd means the same file, so this is "the
 * child's <cwd>/AGENTS.md" — spelled by the parent's cwd while they match.
 * Mirrors the top-level launcher (bin/little-coder.mjs) so children see the
 * project AGENTS.md with the SAME behaviour as the parent process:
 *
 * - SAME cwd as the parent (realpath-equal): the parent's AGENTS.md (the
 *   same file) — appended iff the parent's launcher appended it too, i.e.
 *   it exists and is a different file from the base system prompt (the same
 *   symlink-aware dedupe; e.g. running from the package root where bundled
 *   AGENTS.md == cwd AGENTS.md must not be loaded twice).
 * - DIFFERENT cwd: the child's own AGENTS.md (same dedupe guard).
 */
export function resolveChildAgentsMdPath(opts: {
  childCwd: string;
  parentCwd: string;
  baseSystemPromptPath?: string;
}): string | null {
  const { childCwd, parentCwd, baseSystemPromptPath } = opts;
  // statSync/existsSync can throw on a delete-race or unusual FS failure:
  // runAgent's contract is "returns a SingleResult even on failure", and
  // this call runs BEFORE the prep try/catch — so degrade to "no project
  // AGENTS.md" (the child still gets the proxied base prompt) instead of
  // rejecting.
  try {
    const candidate = samePath(parentCwd, childCwd)
      ? path.join(parentCwd, "AGENTS.md")
      : path.join(childCwd, "AGENTS.md");
    if (!fs.existsSync(candidate) || !fs.statSync(candidate).isFile()) {
      return null;
    }
    if (!shouldAppendAgentsMd(baseSystemPromptPath, candidate)) return null;
    return candidate;
  } catch {
    return null;
  }
}

export function buildPiArgs(
  agent: AgentConfig,
  systemPromptPath: string | null,
  taskArg: string,
  delegationMode: DelegationMode,
  forkSessionPath: string | null,
  transcriptPath: string | null = null,
  agentsMdPath: string | null = null,
): string[] {
  const args: string[] = [
    "--mode",
    "json",
    ...inheritedCliArgs.extensionArgs,
    ...inheritedCliArgs.alwaysProxy,
    "-p",
  ];

  if (delegationMode === "spawn") {
    // Spawn children normally run --no-session (throwaway). When a caller
    // supplies a transcriptPath sidecar, pi creates a NEW session at that
    // explicit (nonexistent) path (SessionManager._setSessionFile else
    // branch) and persists the full child transcript there — the
    // crash-surviving record the parent's delegation entry references.
    if (transcriptPath) {
      args.push("--session", transcriptPath);
    } else {
      args.push("--no-session");
    }
  } else if (forkSessionPath) {
    args.push("--session", forkSessionPath);
  }

  const model = resolveChildModel(agent);
  if (model) args.push("--model", model);

  const thinking = agent.thinking ?? inheritedCliArgs.fallbackThinking;
  if (thinking) args.push("--thinking", thinking);

  const childHasPlannotator = hasPlannotatorExtension(
    inheritedCliArgs.extensionArgs,
  );
  const withPlannerTools = (tools: string[]) =>
    childHasPlannotator ? includePlanModeTools(tools) : tools;
  if (agent.tools && agent.tools.length > 0) {
    args.push("--tools", withPlannerTools(agent.tools).join(","));
  } else if (agent.tools === undefined) {
    if (inheritedCliArgs.fallbackTools !== undefined) {
      // Preserve the parent's allowlist, but retain the planner definitions
      // in the child registry when plannotator was inherited.
      const fallbackTools = withPlannerTools(
        inheritedCliArgs.fallbackTools.split(","),
      ).join(",");
      args.push("--tools", fallbackTools);
    } else if (inheritedCliArgs.fallbackNoTools) {
      // Keep ordinary tools disabled, but retain the planner definitions so
      // its planning phase can activate the submit tool. Idle strips both.
      if (childHasPlannotator) {
        args.push("--tools", includePlanModeTools([]).join(","));
      } else {
        args.push("--no-tools");
      }
    }
  }

  if (agentsMdPath) args.push("--append-system-prompt", agentsMdPath);
  // Fork mode: the child continues the parent's conversation, so its system
  // prompt is NOT rewritten with the per-agent prompt — the prompt was
  // folded into the task message (foldAgentPromptIntoTask) instead. Spawn
  // children still get it as a system-prompt append.
  if (systemPromptPath && delegationMode !== "fork") {
    args.push("--append-system-prompt", systemPromptPath);
  }
  args.push(taskArg);
  return args;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export interface RunAgentOptions {
  /** Fallback working directory when the task doesn't specify one. */
  cwd: string;
  /** All available agent configs. */
  agents: AgentConfig[];
  /** Name of the agent to run. */
  agentName: string;
  /** Task description. */
  task: string;
  /** Optional override working directory. */
  taskCwd?: string;
  /** Context mode: spawn (fresh) or fork (session snapshot + task). */
  delegationMode: DelegationMode;
  /** Serialized parent session snapshot used when delegationMode is "fork". */
  forkSessionSnapshotJsonl?: string;
  /**
   * Pre-written fork session snapshot file, shared across a parallel fan-out
   * (one write of the full session instead of one per task). When set,
   * runAgent uses it as-is and does NOT clean it up — the caller owns the
   * temp dir and must remove it after all tasks finish.
   */
  forkSessionSnapshotFile?: { dir: string; filePath: string };
  /** Override the agent's system prompt for this run. */
  systemPromptOverride?: string;
  /**
   * Spawn-mode transcript sidecar: when set, the child is spawned with
   * `--session <path>` (instead of `--no-session`) and persists its full
   * transcript there. A transient-retry respawn (attempt N ≥ 2) uses
   * `<path>-r<N>.jsonl` instead — the retried child must start a FRESH
   * session, never continue the dead attempt's partial transcript (it
   * would re-read the failed turn as context). The SAME fresh-session rule
   * holds across run boundaries: a LATER runAgent call given the same base
   * path (a cross-run re-spawn, e.g. /pipeline-resume of a failed phase)
   * starts at the first `-r<N>` suffix that is free on disk
   * (spawnTranscriptStartAttempt), so a child never --sessions a transcript
   * an earlier call wrote. The LAST attempt's actual path is returned in
   * `SingleResult.transcriptPath`. runAgent never deletes this file
   * (caller-owned sidecar, not a `*TmpDir` local).
   */
  transcriptPath?: string;
  /** Current delegation depth of the caller process. */
  parentDepth: number;
  /** Delegation stack from the caller process (ancestor agent names). */
  parentAgentStack: string[];
  /** Maximum allowed delegation depth to propagate to child processes. */
  maxDepth: number;
  /** Whether cycle prevention should be enforced in child processes. */
  preventCycles: boolean;
  /** Abort signal for cancellation. */
  signal?: AbortSignal;
  /** Streaming update callback. */
  onUpdate?: OnUpdateCallback;
  /** Extra environment variables for the spawned process. */
  env?: Record<string, string>;
  /** Factory to wrap results into SubagentDetails. */
  makeDetails: (results: SingleResult[]) => SubagentDetails;
}

// ---------------------------------------------------------------------------
// Transient-remote-error retry
// ---------------------------------------------------------------------------

// A 400 whose response body was lost/empty — the openai SDK's generic
// "400 status code (no body)" shape for any non-2xx whose body it could not
// read. pi-ai's overflow classifier treats this exact text as context
// overflow (Cerebras's overflow signature), and its retryable pattern does
// not cover plain 400s, so without this override the run would fail fast.
// But this is the ONLY overflow signal with an empty body: with no body
// there is nothing to confirm overflow, and the same message is what a
// transient server/gateway rejection produces when the error body is
// dropped. We therefore treat it as transient (observed in automatic
// pipelines). Cost of a false positive: a real overflow just burns the
// retry budget (each respawn overflows again, quickly) instead of failing
// on the first attempt. Explicit overflow text and 413-no-body (which can
// only be size overflow) still fail fast.
const BARE_400_NO_BODY_RE = /^400\s*(?:status code)?\s*\(no body\)/i;

/**
 * Whether a finished subagent run failed on a TRANSIENT remote/provider error
 * worth respawning for.
 *
 * Reuses pi-ai's own classifiers so "transient" means exactly what pi's
 * in-session retries mean: overloaded/rate-limit/5xx/connection-drop/stream
 * cut short. Also treated as transient: a bare "400 status code (no body)"
 * (see BARE_400_NO_BODY_RE) — ambiguous between context overflow and a
 * transient rejection whose error body was lost, so it gets the retry
 * budget. Deliberately NOT retryable (fail fast, a fresh spawn cannot fix
 * them):
 *  - EXPLICIT context overflow (e.g. "prompt is too long: X tokens > Y
 *    maximum", llama.cpp "exceeds the available context size", 413 no
 *    body) — a re-spawn overflows again at the same point;
 *  - quota/billing exhaustion (pi's NON_RETRYABLE_PROVIDER_LIMIT list);
 *  - anything that is not stopReason "error" — aborts, timeouts, spawn
 *    failures, prep failures, unknown agents.
 */
export function isTransientRemoteFailure(result: SingleResult): boolean {
  if (result.exitCode === -1) return false; // never even spawned
  if (result.stopReason !== "error") return false;
  const text =
    (typeof result.errorMessage === "string" && result.errorMessage.trim()) ||
    (typeof result.stderr === "string" && result.stderr.trim()) ||
    "";
  if (!text) return false;
  // Bare 400-no-body: ambiguous (overflow vs dropped-body rejection), so
  // unlike explicit overflow text it gets the retry budget (see above).
  if (BARE_400_NO_BODY_RE.test(text)) return true;
  // isRetryableAssistantError/isContextOverflow only read stopReason and
  // errorMessage off the AssistantMessage they are given.
  const probe = {
    stopReason: "error",
    errorMessage: text,
  } as Parameters<typeof isRetryableAssistantError>[0];
  if (isContextOverflow(probe, 0)) return false;
  return isRetryableAssistantError(probe);
}

/** Re-export the canonical abortable sleep from the shared concurrency module. */
export { sleepAbortable };

/**
 * Run `produce()` and, while it keeps failing on a transient remote error,
 * back off and retry up to `maxAttempts` total spawns. Aborting the signal
 * during a backoff stops retrying and returns the current (failed) result.
 * The FIRST non-transient outcome — success or hard failure — is returned
 * unchanged. Returns how many attempts were made so callers can annotate
 * exhausted retries.
 */
export async function withTransientRetry(
  produce: () => Promise<SingleResult>,
  signal?: AbortSignal,
  maxAttempts: number = SUBAGENT_MAX_ATTEMPTS,
  backoffForAttempt: (attempt: number) => number = computeRetryBackoffMs,
): Promise<{ result: SingleResult; attempts: number }> {
  let result = await produce();
  let attempts = 1;
  while (
    attempts < maxAttempts &&
    !signal?.aborted &&
    isTransientRemoteFailure(result)
  ) {
    const backoff = backoffForAttempt(attempts);
    const completed = await sleepAbortable(backoff, signal);
    if (!completed) break;
    attempts += 1;
    result = await produce();
  }
  return { result, attempts };
}

/**
 * Spawn a single subagent process and collect its results.
 *
 * Returns a SingleResult even on failure (exitCode > 0, stderr populated).
 *
 * Transient remote/provider failures (rate limit, 5xx, dropped connection,
 * stream cut short, bare 400-no-body — see isTransientRemoteFailure) are
 * retried up to SUBAGENT_MAX_ATTEMPTS total spawns with exponential
 * backoff + jitter (computeRetryBackoffMs); an exhausted budget is annotated
 * into the
 * returned error text. Explicit context overflow, quota exhaustion, aborts,
 * timeouts, and spawn/prep failures are never retried.
 */
/**
 * In-process BACKPRESSURE for fan-out, in front of the machine-wide slot
 * gate: counts ACTIVE (queued or running) runAgent calls in this process.
 * Past `little_coder.max_queued_subagents` (default 64; 0 = unlimited) a
 * call is refused with a retryable error BEFORE it queues — a runaway
 * fan-out (a model spawning hundreds of tasks) must not turn the shared
 * slot queue into hundreds of waiters, and its queue deadline ends in a
 * refusal anyway (subagent waits use onTimeout: "fail", never the
 * uncounted degrade — that combination is what keeps a fan-out from
 * stampeding past the cap). The gate holds the full window a task can
 * block: entry → slot queue → spawn → settle.
 */
// Pi's extension loader can evaluate a shared module once per importing
// extension. Keep the admission counter on globalThis so those copies still
// form one process-wide backpressure gate instead of silently multiplying the
// effective cap by the number of loader copies.
const ACTIVE_RUN_STATE_KEY = "__littleCoderDelegationActiveRunState";

type ActiveRunState = { count: number };

function activeRunState(): ActiveRunState {
  const globals = globalThis as Record<string, unknown>;
  const existing = globals[ACTIVE_RUN_STATE_KEY] as ActiveRunState | undefined;
  if (
    !existing ||
    typeof existing.count !== "number" ||
    !Number.isFinite(existing.count) ||
    existing.count < 0
  ) {
    const state: ActiveRunState = { count: 0 };
    globals[ACTIVE_RUN_STATE_KEY] = state;
    return state;
  }
  return existing;
}

/** Live count of ACTIVE (queued or running) runAgent calls in this process. */
export function activeSubagentRunCount(): number {
  return activeRunState().count;
}

export async function runAgent(opts: RunAgentOptions): Promise<SingleResult> {
  const cap = getMaxQueuedSubagents();
  const state = activeRunState();
  if (cap > 0 && state.count >= cap) {
    const refused = findAgentByName(opts.agents, opts.agentName);
    return makeFailureResult(
      opts.agentName,
      refused?.source ?? "unknown",
      opts.task,
      `Too many subagent runs are already active in this process ` +
        `(${state.count}/${cap} queued or running — raise ` +
        `little_coder.max_queued_subagents to allow more). This call was ` +
        `refused before queueing; retry once some finish.`,
      refused ? resolveChildModel(refused) : undefined,
    );
  }
  state.count++;
  try {
    return await runAgentInner(opts);
  } finally {
    state.count--;
  }
}

async function runAgentInner(opts: RunAgentOptions): Promise<SingleResult> {
  const {
    cwd,
    agents,
    agentName,
    task,
    taskCwd,
    delegationMode,
    forkSessionSnapshotJsonl,
    forkSessionSnapshotFile,
    systemPromptOverride,
    parentDepth,
    parentAgentStack,
    maxDepth,
    preventCycles,
    signal,
    onUpdate,
    makeDetails,
    env,
    transcriptPath,
  } = opts;

  const agent = findAgentByName(agents, agentName);
  if (!agent) {
    const available = agents.map((a) => `"${a.name}"`).join(", ") || "none";
    return makeFailureResult(
      agentName,
      "unknown",
      task,
      `Unknown agent: "${agentName}". Available agents: ${available}.`,
    );
  }

  if (
    delegationMode === "fork" &&
    (!forkSessionSnapshotJsonl || !forkSessionSnapshotJsonl.trim())
  ) {
    return makeFailureResult(
      agentName,
      agent.source,
      task,
      "Cannot run in fork mode: missing parent session snapshot context.",
      resolveChildModel(agent),
    );
  }

  // The child's project AGENTS.md (see resolveChildAgentsMdPath): the
  // PARENT's AGENTS.md (same file) while the child works in the parent's
  // cwd, otherwise the child's own — with the launcher's dedupe guard in
  // both cases, mirroring the parent process's behaviour.
  const childAgentsMdPath = resolveChildAgentsMdPath({
    childCwd: taskCwd ?? cwd,
    parentCwd: process.cwd(),
    baseSystemPromptPath: inheritedCliArgs.fallbackSystemPrompt,
  });

  // Write support files (system prompt, fork session snapshot, oversized task)
  // to temp files. A failure here (ENOSPC etc.) must NOT throw out of
  // runAgent — the documented contract is "returns a SingleResult even on
  // failure". The catch below cleans up any temp dir already created in this
  // sequence (this early return never reaches the outer try/finally that
  // cleans up after the spawn).
  let promptTmpDir: string | null = null;
  let promptTmpPath: string | null = null;
  let forkSessionTmpDir: string | null = null;
  let forkSessionTmpPath: string | null = null;
  let taskTmpDir: string | null = null;
  let taskArg: string;
  // Set when the fork snapshot file is shared with other concurrent tasks —
  // runAgent must not delete a file another in-flight task is reading.
  let forkSessionShared = false;
  try {
    const effectivePrompt = systemPromptOverride ?? agent.systemPrompt;
    if (effectivePrompt.trim() && delegationMode === "spawn") {
      // Spawn children carry the agent prompt on --append-system-prompt.
      // Fork children must NOT rewrite the system prompt (the fork continues
      // the parent's conversation) — the prompt is folded into the task
      // message below (resolveTaskArg) instead.
      const tmp = writePromptToTempFile(agent.name, effectivePrompt);
      promptTmpDir = tmp.dir;
      promptTmpPath = tmp.filePath;
    }

    if (delegationMode === "fork" && forkSessionSnapshotJsonl) {
      if (forkSessionSnapshotFile) {
        // Caller-written shared snapshot (parallel fan-out): use as-is.
        forkSessionShared = true;
        forkSessionTmpDir = forkSessionSnapshotFile.dir;
        forkSessionTmpPath = forkSessionSnapshotFile.filePath;
      } else {
        const tmp = writeForkSessionToTempFile(
          agent.name,
          forkSessionSnapshotJsonl,
        );
        forkSessionTmpDir = tmp.dir;
        forkSessionTmpPath = tmp.filePath;
      }
    }

    // Route very large tasks through a temp file + @file reference (see
    // TASK_INLINE_MAX_BYTES) so they never become a single oversized argv
    // element. Fork mode folds the agent prompt into the task message (the
    // "alternative" prompt mode — a normal message between the forked parent
    // context and the task, not a system-prompt rewrite).
    const resolvedTask = resolveTaskArg(
      agent.name,
      task,
      delegationMode === "fork" ? effectivePrompt : undefined,
    );
    taskTmpDir = resolvedTask.dir;
    taskArg = resolvedTask.arg;
  } catch (err) {
    // Clean up anything this sequence already created (the caller-owned
    // shared fork snapshot is NOT one of them) — the early return below never
    // enters the outer try/finally that runs after the spawn.
    cleanupTempDir(promptTmpDir);
    if (!forkSessionShared) cleanupTempDir(forkSessionTmpDir);
    cleanupTempDir(taskTmpDir);
    return makeFailureResult(
      agent.name,
      agent.source,
      task,
      `Failed to prepare subagent files: ${
        err instanceof Error ? err.message : String(err)
      }`,
      resolveChildModel(agent),
    );
  }

  // Global concurrency gate: a machine-wide slot for this run, held for the
  // WHOLE run (including transient retries) and released in the outer
  // finally below.
  //
  // Slot BORROWING first: if THIS process holds a slot the subagent can
  // inherit (our session slot, or a slot we inherited from our own parent
  // via SUBAGENT_SLOT_ENV — the first subagent of a waiting level borrows
  // or hands off the parent's loan, one slot per waiting pair), lend it:
  // borrowSlot is the atomic first-writer-wins gate under
  // the shared lock, so of N parallel tasks the first one borrows and the
  // rest fall through to their own acquireSlot. The slot owner pid stays
  // the OWNER process (reaped by owner liveness); the child's own
  // before_agent_start does not re-acquire (the concurrency extension
  // skips LITTLE_CODER_SUBAGENT / PI_SUBAGENT_DEPTH processes), so there is
  // no double count.
  //
  // Fail-safe: a degraded acquire (queue-wait timeout / state or lock
  // failure) holds NO slot and runs anyway — a concurrency failure must
  // never kill a subagent; releaseSlot(null) is a no-op. The degrade is
  // marked in the shared state file (recordDegradedRun inside acquireSlot)
  // and reported through onUpdate so the uncounted run is visible. Aborting
  // while queued returns a failure result (nothing held).
  const abortBeforeSpawn = (cleanup: () => void): SingleResult => {
    cleanup();
    // Surface the aborting controller's reason (e.g. the pipeline phase
    // watchdog's "exceeded the … ms phase timeout", or a user cancel) so
    // the queued-abort message is diagnosable on its own.
    const reason = describeAbortReason(signal?.reason);
    const base = "Aborted while waiting for a global concurrency slot";
    return makeFailureResult(
      agent.name,
      agent.source,
      task,
      reason ? `${base}: ${reason}` : `${base}.`,
      resolveChildModel(agent),
    );
  };
  // Clean up the temp dirs created above — an early return never reaches
  // the outer try/finally that owns cleanup (mirrors the prep-failure path).
  const cleanupPrep = (): void => {
    cleanupTempDir(promptTmpDir);
    if (!forkSessionShared) cleanupTempDir(forkSessionTmpDir);
    cleanupTempDir(taskTmpDir);
  };
  let slotId: string | null = null;
  let borrowedSlot: string | null = null;
  const isSubagent = isSubagentProcess();
  const processSlotId = getProcessSlotId();
  const inheritedSlotId = isSubagent ? process.env[SUBAGENT_SLOT_ENV] : null;
  const lendableSlotId = processSlotId ?? inheritedSlotId ?? null;
  // A nested child inherits the loan its parent is holding while it waits.
  // Transfer that loan to the child instead of queuing for a second slot;
  // without this handoff a cap-full pool can wait until the queue deadline
  // even though the parent cannot finish until this child does.
  const inheritedSlotParentPid = isSubagent
    ? Number(process.env[SUBAGENT_SLOT_PARENT_ENV])
    : NaN;
  const canHandoffSlot =
    inheritedSlotId !== null &&
    lendableSlotId === inheritedSlotId &&
    Number.isSafeInteger(inheritedSlotParentPid) &&
    inheritedSlotParentPid > 0;
  if (lendableSlotId && (canHandoffSlot || isSlotLendable(lendableSlotId))) {
    const borrow = canHandoffSlot
      ? await borrowSlot(lendableSlotId, process.pid, inheritedSlotParentPid)
      : await borrowSlot(lendableSlotId, process.pid);
    if (borrow.borrowed) {
      slotId = lendableSlotId;
      borrowedSlot = lendableSlotId;
      if (signal?.aborted) {
        // Borrowing has no wait to interrupt — check explicitly and give
        // the loan back before the early return (mirrors the aborted
        // acquire below; nothing must be held at that point).
        await unborrowSlot(lendableSlotId, process.pid);
        slotId = null;
        return abortBeforeSpawn(cleanupPrep);
      }
    }
  }
  if (slotId === null) {
    const slot = await acquireSlot({
      signal,
      // Fan-out rule: a queue deadline REFUSES the run (nothing held,
      // nothing marked degraded, nothing spawned). Degrading instead would
      // release every simultaneous waiter past the cap at once — the
      // uncounted stampede this gate exists to prevent.
      onTimeout: "fail",
      onWait: (count, max) => {
        if (!onUpdate) return;
        onUpdate({
          content: [
            {
              type: "text",
              text: `Queued — waiting for a free instance slot (${count}/${max} running)…`,
            },
          ],
          details: makeDetails([]),
        });
      },
    });
    if (slot.slotId === null && "aborted" in slot) {
      return abortBeforeSpawn(cleanupPrep);
    }
    if (slot.slotId === null && "expired" in slot) {
      // Queue deadline passed (onTimeout: "fail"): refuse the run cleanly —
      // no spawn, no degraded marker, a retryable tool error upstream.
      cleanupPrep();
      const waitedS = Math.max(1, Math.round((slot.waitedMs ?? 0) / 1000));
      const poolNote =
        slot.count >= 0
          ? ` (${slot.count} slot${slot.count === 1 ? "" : "s"} still busy the whole time)`
          : "";
      return makeFailureResult(
        agent.name,
        agent.source,
        task,
        `Concurrency queue wait expired after ~${waitedS}s${poolNote}: ` +
          `the run was NOT started and nothing was spawned. Raise ` +
          `little_coder.concurrency_queue_max_wait_ms if this queue is ` +
          `legitimately long, or stop the active runs (/pipeline-stop) ` +
          `and retry.`,
        resolveChildModel(agent),
      );
    }
    if (slot.slotId === null && "degraded" in slot) {
      // Visible over-admission notice: this subagent starts UNCOUNTED
      // against the cap regardless of WHY there is no slot. The "queued"
      // line above just stops otherwise, which reads as "started while the
      // limit was reached". Branch on the reason: "state-error" means the
      // slot state/lock failed (no queue wait was ever entered), while
      // "queue-timeout" means the queue wait ran out first.
      const degradedReason = "reason" in slot ? slot.reason : "queue-timeout";
      const degradedText =
        degradedReason === "state-error"
          ? "Concurrency slot state/lock failed — this subagent runs UNCOUNTED against the cap…"
          : "Concurrency queue wait ended without a slot — this subagent runs UNCOUNTED against the cap…";
      if (onUpdate) {
        onUpdate({
          content: [{ type: "text", text: degradedText }],
          details: makeDetails([]),
        });
      }
    }
    slotId = slot.slotId;
  }

  // One spawn attempt: fresh result object, its own event collection, and
  // its own live-update closure. Retried by withTransientRetry below.
  // `attemptNo` counts spawn attempts so a transient-retry respawn (N ≥ 2)
  // gets a FRESH transcript sidecar (transcriptRetryPath) — never the dead
  // attempt's partial file. The LAST attempt's actual path lands in
  // SingleResult.transcriptPath; earlier attempt files are left in place
  // (retained like pi's own session files — the delegations dir is safe to
  // delete manually).
  //
  // A cross-run re-spawn (e.g. /pipeline-resume of a failed phase) calls
  // runAgent fresh, so attemptNo would reset to 1 — but the sidecar base
  // path is deterministic per run+phase, and the crashed attempt's
  // transcript is usually already on disk at the base. Starting the counter
  // past any existing sidecar (spawnTranscriptStartAttempt) keeps the
  // fresh-session invariant across run boundaries: every attempt of THIS
  // call gets a path no earlier attempt ever wrote. Spawn mode only — a
  // fork child's --session IS the fork source transcript, resumed as
  // context by design.
  let attemptNo =
    delegationMode === "spawn" && transcriptPath
      ? spawnTranscriptStartAttempt(transcriptPath) - 1
      : 0;
  const runSingleAttempt = async (): Promise<SingleResult> => {
    attemptNo += 1;
    const attemptTranscriptPath =
      delegationMode === "spawn" && transcriptPath
        ? attemptNo === 1
          ? transcriptPath
          : transcriptRetryPath(transcriptPath, attemptNo)
        : undefined;
    const attemptResult: SingleResult = {
      agent: agentName,
      agentSource: agent.source,
      task,
      exitCode: -1,
      messages: [],
      stderr: "",
      usage: emptyUsage(),
      // Seeded with the model this attempt is SPAWNED with so the running
      // display shows it from the first frame; the child's own reported
      // model takes over as soon as the first assistant message arrives.
      model: resolveChildModel(agent),
    };

    const emitUpdate = () => {
      if (!onUpdate) return;
      onUpdate({
        content: [
          {
            type: "text",
            text: getFinalOutput(attemptResult.messages) || "(running...)",
          },
        ],
        details: makeDetails([attemptResult]),
      });
    };

    // Coalesce the per-line streaming updates to ≤ 4 Hz (trailing edge, the
    // emit re-reads attemptResult so the latest state always wins). A burst
    // of child stdout lines previously fired one parent TUI re-render each;
    // the FINAL update flushes immediately at finalization below, and the
    // throttle is cleared on failure/abort so no stale trailing emit leaks
    // out after the child is gone.
    const updateThrottle = createTrailingThrottle(emitUpdate);

    const piArgs = buildPiArgs(
      agent,
      promptTmpPath,
      taskArg,
      delegationMode,
      forkSessionTmpPath,
      attemptTranscriptPath ?? null,
      childAgentsMdPath,
    );
    let wasAborted = false;

    // Stderr is accumulated in a bounded circular tail and materialized ONCE
    // after the child exits. This avoids both the old unbounded chunk array and
    // the O(n²) string copying of `attemptResult.stderr += chunk.toString()`.
    // No code reads attemptResult.stderr mid-stream — every reader
    // (normalizeCompletedResult, isTransientRemoteFailure, the retry-note
    // append, the delegation ledger preview) runs after the close — so the
    // field is materialized only at finalization below.
    const stderrTail = createStderrTailRing();
    // The close/error append sites keep the old
    // `(stderr.trim() ? "\n" : "")` prefix semantics. Appending the prefix and
    // diagnostic through the same tail also bounds those final diagnostics.
    const appendStderr = (text: string): void => {
      const current = stderrTailToString(stderrTail);
      appendStderrTail(stderrTail, (current.trim() ? "\n" : "") + text);
    };

    const exitCode = await new Promise<number>((resolve) => {
      const nextDepth = Math.max(0, Math.floor(parentDepth)) + 1;
      const propagatedMaxDepth = Math.max(0, Math.floor(maxDepth));
      // Canonical name (agent.name), not the raw requested casing: the
      // tool path can request "execution" for "EXECUTION", and the stack
      // feeds the cycle guard's "Current stack" display — entries must
      // read consistently across tool- and command-launched runs.
      const propagatedStack = [...parentAgentStack, agent.name];
      const { command, prefixArgs, node } = resolvePiSpawn();
      // Per-process Node heap cap for subagent children. Subagent spawns
      // bypass the launcher (resolvePiSpawn() runs `node <piEntry>`
      // directly), so the child needs its own flag — same shared policy
      // module (heapCapArg/resolveMaxOldSpaceMb) the launcher uses, so the
      // two spawn sites can never drift (machine-derived default cap;
      // unset/invalid -> default, 0 -> disabled, see the module header).
      // Node-only V8 option: prepended as the FIRST argv element, and only
      // on real node spawns (a non-node command would reject it). The
      // resolved value reaches nested subagents through the ...process.env
      // spread at the spawn call below (and the launcher exports the
      // resolved value to its own children), so every depth of the tree
      // resolves the same cap. See docs/architecture.md ("Memory &
      // concurrency").
      const heapCap = node ? heapCapArg() : null;
      const spawnArgs = heapCap
        ? [heapCap, ...prefixArgs, ...piArgs]
        : [...prefixArgs, ...piArgs];
      const proc = startSubprocess(command, spawnArgs, {
        name: `subagent:${agent.name}`,
        cwd: taskCwd ?? cwd,
        shell: false,
        stdio: ["pipe", "pipe", "pipe"],
        env: {
          // The caller's `env` is spread FIRST (after the process base) so
          // the fixed/computed keys below always win — a caller must not be
          // able to override the subagent markers or the lendable slot.
          ...process.env,
          ...env,
          [SUBAGENT_DEPTH_ENV]: String(nextDepth),
          [SUBAGENT_MAX_DEPTH_ENV]: String(propagatedMaxDepth),
          [SUBAGENT_STACK_ENV]: JSON.stringify(propagatedStack),
          [SUBAGENT_PREVENT_CYCLES_ENV]: preventCycles ? "1" : "0",
          [PI_OFFLINE_ENV]: "1",
          LITTLE_CODER_SUBAGENT: "1",
          // A child without an explicit cap must not be able to run forever.
          // Preserve caller/process overrides verbatim (0 disables the cap),
          // and supply the backstop only when neither one is present.
          LITTLE_CODER_MAX_TURNS:
            env?.LITTLE_CODER_MAX_TURNS ??
            process.env.LITTLE_CODER_MAX_TURNS ??
            String(DEFAULT_SUBAGENT_MAX_TURNS),
          // Lendable slot for the chain: the child's first subagent can
          // borrow or hand off this loan (one slot per waiting pair).
          // Undefined when this run holds nothing (degraded) — an undefined
          // value removes the var from the child env.
          [SUBAGENT_SLOT_ENV]: slotId ?? undefined,
          // The child needs to know which pid currently holds the loan so
          // it can hand that loan off to itself on its next delegation.
          [SUBAGENT_SLOT_PARENT_ENV]: slotId ? String(process.pid) : undefined,
        },
      }).child;

      proc.stdin!.on("error", () => {
        /* ignore broken pipe on fast exits */
      });
      proc.stdin!.end();

      // Both pipes are parsed as raw bytes. In particular, a UTF-8 sequence
      // may straddle any two data events; decoding a whole string buffer per
      // chunk would corrupt it and would also leave the residual line
      // unbounded. The splitters retain only an unterminated line (up to the
      // byte cap) and decode complete lines at their boundaries.
      const stdoutLines = new ByteLineSplitter(SUBAGENT_STDOUT_MAX_BYTES);
      // Pi redirects ordinary stdout writes to stderr in JSON/RPC modes.
      // Abort-reason JSONL can therefore arrive on either pipe; keep a
      // separate partial-line splitter so diagnostics remain untouched.
      const stderrLines = new ByteLineSplitter(SUBAGENT_STDERR_MAX_BYTES, true);
      let didClose = false;
      let settled = false;
      let abortHandler: (() => void) | undefined;
      let semanticCompletionTimer: NodeJS.Timeout | undefined;
      let settledDrainTimer: NodeJS.Timeout | undefined;
      let settledFromAgent = false;

      const clearSettledDrainTimer = () => {
        if (settledDrainTimer) {
          clearTimeout(settledDrainTimer);
          settledDrainTimer = undefined;
        }
      };

      const clearSemanticCompletionTimer = () => {
        if (semanticCompletionTimer) {
          clearTimeout(semanticCompletionTimer);
          semanticCompletionTimer = undefined;
        }
      };

      const terminateChild = () => {
        if (isWindows) {
          if (proc.pid !== undefined) {
            const killer = spawn(
              "taskkill",
              ["/T", "/F", "/PID", String(proc.pid)],
              {
                stdio: "ignore",
              },
            );
            killer.unref();
          }
          return;
        }

        proc.kill("SIGTERM");
        const sigkillTimer = setTimeout(() => {
          if (!didClose) proc.kill("SIGKILL");
        }, SIGKILL_TIMEOUT_MS);
        sigkillTimer.unref();
      };

      const flushStderrRemainder = () => {
        stderrLines.finish((line) => {
          if (line.trim()) processPiAbortJsonLine(line, attemptResult);
        });
      };

      const finish = (code: number) => {
        if (settled) return;
        settled = true;
        // Release any oversized-line spool and residual bytes on every exit
        // path, including spawn/error before a close event is guaranteed.
        stdoutLines.reset();
        stderrLines.reset();
        clearSemanticCompletionTimer();
        clearSettledDrainTimer();
        if (signal && abortHandler) {
          signal.removeEventListener("abort", abortHandler);
        }
        resolve(code);
      };

      const finishFromAgentSettled = () => {
        if (didClose || settled || settledDrainTimer) return;
        // agent_settled is emitted after the prompt's finally path, so all
        // agent events have already been written. The print-mode process can
        // still be kept alive by an extension handle; terminate it now rather
        // than adding the full agent_end grace delay to every subagent.
        settledFromAgent = true;
        clearSemanticCompletionTimer();
        proc.stdout!.removeListener("data", onStdoutData);
        stdoutLines.reset();
        // Do not remove the stderr listener yet: Pi may have redirected the
        // child's abort-reason write to this pipe, and its final chunks can
        // arrive just after the settled event on the other pipe.
        settledDrainTimer = setTimeout(() => {
          settledDrainTimer = undefined;
          if (didClose || settled) return;
          flushStderrRemainder();
          proc.stderr!.removeListener("data", onStderrData);
          finish(0);
        }, SETTLED_STDERR_DRAIN_MS);
        terminateChild();
      };

      const flushLine = (line: string) => {
        if (processPiJsonLine(line, attemptResult)) updateThrottle.update();
        if (attemptResult.sawAgentSettled) {
          finishFromAgentSettled();
          return;
        }
        maybeFinishFromAgentEnd();
      };

      const flushStdoutRemainder = () => {
        if (settled || settledFromAgent) {
          stdoutLines.reset();
          return;
        }
        stdoutLines.finish((line) => {
          if (settled || settledFromAgent) return false;
          flushLine(line);
          return !settled && !settledFromAgent;
        });
      };

      const maybeFinishFromAgentEnd = () => {
        if (
          !attemptResult.sawAgentEnd ||
          attemptResult.sawAgentSettled ||
          didClose ||
          settled
        )
          return;
        clearSemanticCompletionTimer();
        semanticCompletionTimer = setTimeout(() => {
          if (
            didClose ||
            settled ||
            attemptResult.sawAgentSettled ||
            !attemptResult.sawAgentEnd
          )
            return;
          flushStdoutRemainder();
          // Flushing the tail can itself reveal agent_settled; that path has
          // terminated the child and is draining stderr before finalizing.
          if (settled || settledFromAgent) return;
          proc.stdout!.removeListener("data", onStdoutData);
          flushStderrRemainder();
          proc.stderr!.removeListener("data", onStderrData);
          finish(0);
          terminateChild();
        }, AGENT_END_GRACE_MS);
        semanticCompletionTimer.unref();
      };

      const onStdoutData = (chunk: Buffer) => {
        stdoutLines.push(chunk, (line) => {
          if (settled || settledFromAgent) return false;
          flushLine(line);
          return !settled && !settledFromAgent;
        });
      };

      const onStderrData = (chunk: Buffer) => {
        // Keep the diagnostics ring in bytes and parse abort JSONL from the
        // same raw bytes. Complete records are emitted before the residual
        // line is capped, so a large record is not lost with the old tail.
        appendStderrTail(stderrTail, chunk);
        stderrLines.push(chunk, (line) => {
          if (line.trim()) processPiAbortJsonLine(line, attemptResult);
        });
      };

      proc.stdout!.on("data", onStdoutData);
      proc.stderr!.on("data", onStderrData);

      proc.on("close", (code: number | null, signal: NodeJS.Signals | null) => {
        didClose = true;
        clearSettledDrainTimer();
        // The final stderr chunk may not have ended in a newline. It is
        // still a complete abort record at process close; ordinary stderr
        // diagnostics remain in the bounded ring above.
        flushStderrRemainder();
        flushStdoutRemainder();
        if (settledFromAgent || attemptResult.sawAgentSettled) {
          finish(0);
        } else if (signal) {
          const signalNumber = SIGNAL_MAP[signal] ?? 0;
          appendStderr(`Process killed by signal ${signal}.`);
          finish(128 + signalNumber);
        } else {
          finish(code ?? 0);
        }
      });

      proc.on("error", (err) => {
        appendStderr(err.message);
        finish(1);
      });

      // Abort handling
      if (signal) {
        abortHandler = () => {
          if (didClose || settled) return;
          wasAborted = true;
          terminateChild();
        };
        if (signal.aborted) abortHandler();
        else signal.addEventListener("abort", abortHandler, { once: true });
      }
    });

    attemptResult.stderr = stderrTailToString(stderrTail);
    attemptResult.exitCode = exitCode;
    const normalized = normalizeCompletedResult(
      attemptResult,
      wasAborted,
      signal?.reason,
    );
    // The child's loop_guard_abort line is authoritative: it exists only
    // when the child's in-extension loop guard CONFIRMED a step loop twice
    // (second confirmation, after a correction nudge) and self-aborted.
    // Force the abort outcome with the loop reason — deliberately overriding
    // the hasSemanticCompletion success-clear, since a looped child that
    // narrated on an earlier turn would otherwise be read as "semantic
    // success" with stale partial text. (hasSemanticCompletion itself is
    // untouched: non-loop aborts keep the pinned "abort is noise after true
    // semantic success" behavior.)
    if (attemptResult.loopAbortReason) {
      applyAbortOutcome(normalized, attemptResult.loopAbortReason);
    }
    // The child's tool_timeout_abort line is authoritative the same way: it
    // exists only when the child's tool-timeout extension fired (a tool
    // call outlived the per-call limit) and the child self-aborted. A
    // child whose call hung is not a success even if an earlier turn
    // narrated — force the abort outcome with the timeout reason so the
    // PARENT model can adapt (narrower command, own timeout) instead of
    // re-delegating the same hung call.
    if (attemptResult.toolTimeoutAbortReason) {
      applyAbortOutcome(normalized, attemptResult.toolTimeoutAbortReason);
    }
    // A turn-cap abort is authoritative too: the child exhausted its
    // backstop rather than semantically completing, even if an earlier turn
    // emitted final-looking text. Surface the cap reason to the parent.
    if (attemptResult.turnCapAbortReason) {
      applyAbortOutcome(normalized, attemptResult.turnCapAbortReason);
    }
    // Caller-owned sidecar: carry the attempt's ACTUAL path back (the runner
    // never deletes it — the `finally` below only cleans the *TmpDir locals).
    if (attemptTranscriptPath)
      normalized.transcriptPath = attemptTranscriptPath;
    if (isResultError(normalized)) {
      // Failure/abort: the parent reports the failure result — no trailing
      // "(running...)"-shaped update may leak out after the child is gone.
      updateThrottle.clear();
    } else {
      // Finalization: deliver the final state immediately (never dropped by
      // the trailing coalesce), so the last update is content-complete.
      updateThrottle.flush();
    }
    return normalized;
  };

  try {
    const { result, attempts } = await withTransientRetry(
      runSingleAttempt,
      signal,
    );
    if (attempts > 1 && isResultError(result)) {
      // Make it visible to the parent model that the failure survived the
      // full retry budget (otherwise the error text reads like a one-shot).
      const note = `after ${attempts} attempts`;
      if (
        typeof result.errorMessage === "string" &&
        result.errorMessage.trim()
      ) {
        result.errorMessage = `${result.errorMessage} (${note})`;
      } else if (typeof result.stderr === "string" && result.stderr.trim()) {
        result.stderr = `${result.stderr} (${note})`;
      }
    }
    return result;
  } finally {
    // Borrowed: return the loan (guarded on borrower pid — a deeper chain
    // level that re-borrowed it has already cleared it). Acquired: release.
    // Degraded (slotId null, not borrowed): releaseSlot(null) is a no-op.
    if (borrowedSlot) await unborrowSlot(borrowedSlot, process.pid);
    else await releaseSlot(slotId);
    cleanupTempDir(promptTmpDir);
    if (!forkSessionShared) cleanupTempDir(forkSessionTmpDir);
    cleanupTempDir(taskTmpDir);
  }
}

// ---------------------------------------------------------------------------
// Concurrency helper
// ---------------------------------------------------------------------------

/**
 * Map over items with a bounded number of concurrent workers.
 *
 * Rejection handling: each worker catches its item's rejection and records the
 * FIRST one instead of letting it escape as an unhandled rejection. On the
 * first failure the pool STOPS SCHEDULING new items (fail-fast on the
 * work-stealing loop) — a rejecting item no longer cascades into spawning
 * every remaining worker (a full pi process each, ~300–500 MB) before the
 * error surfaces. Items ALREADY in flight (≤ `concurrency` of them) keep
 * running to completion, and after ALL in-flight workers settle the first
 * recorded error is rethrown — so a failing item can never orphan siblings
 * into unhandled-rejection territory (which crashes the process under Node's
 * default handler) while still surfacing the failure to the caller.
 */
export async function mapConcurrent<TIn, TOut>(
  items: TIn[],
  concurrency: number,
  fn: (item: TIn, index: number) => Promise<TOut>,
): Promise<TOut[]> {
  if (items.length === 0) return [];
  // A non-finite concurrency (NaN from a bad caller) would make `limit` NaN
  // and `Array.from({ length: NaN })` spawn ZERO workers, resolving with a
  // sparse array of holes — silently doing nothing. Clamp to 1 instead.
  const safeConcurrency = Number.isFinite(concurrency)
    ? Math.trunc(concurrency)
    : 1;
  const limit = Math.max(1, Math.min(safeConcurrency, items.length));
  const results: TOut[] = new Array(items.length);
  let nextIndex = 0;
  let firstError: unknown;
  // Once set, workers stop pulling (spawning) new items — only the already
  // in-flight ones (≤ limit) are allowed to settle.
  let scheduling = true;

  const worker = async () => {
    while (true) {
      if (!scheduling) return; // fail-fast: don't spawn more work
      const i = nextIndex++;
      if (i >= items.length) return;
      try {
        results[i] = await fn(items[i], i);
      } catch (err) {
        if (firstError === undefined) firstError = err;
        scheduling = false; // signal siblings to stop scheduling
      }
    }
  };

  await Promise.all(Array.from({ length: limit }, () => worker()));
  if (firstError !== undefined) throw firstError;
  return results;
}
