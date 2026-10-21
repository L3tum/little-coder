import {
  createBashToolDefinition,
  createLocalBashOperations,
  DEFAULT_MAX_LINES,
  formatSize,
  truncateTail,
  type TruncationResult,
} from "@earendil-works/pi-coding-agent";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import { randomBytes } from "node:crypto";
import { createWriteStream, type WriteStream } from "node:fs";
import { tmpdir } from "node:os";
import { Type } from "@sinclair/typebox";
import { isAbsolute, join, relative, resolve } from "node:path";
import { fileFreshnessKey } from "../_shared/freshness.mjs";
import {
  getAgentDir,
  pkgSettingsRoot,
  resolveKey,
  resolveLittleCoderSettings,
  updateGlobalSettings,
} from "../_shared/little-coder-settings.mjs";
import { isProjectTrustedFailClosed } from "../_shared/project-trust.mjs";

/** Bounded bash output limit default (bytes) — see BASH_MAX_BYTES_MIN/MAX. */
export const BASH_MAX_BYTES_DEFAULT = 4096;
const BASH_MAX_BYTES_MIN = 256;
const BASH_MAX_BYTES_MAX = 1048576;
const BASH_MAX_BYTES_KEY = "bash_max_output_bytes";
const BASH_UPDATE_THROTTLE_MS = 100;

function defaultTempFilePath(prefix: string): string {
  const id = randomBytes(8).toString("hex");
  return join(tmpdir(), `${prefix}-${id}.log`);
}

function byteLength(text: string): number {
  return Buffer.byteLength(text, "utf-8");
}

/**
 * Streaming output accumulator with bounded memory (rolling tail +
 * overflow-to-/tmp persistence) — the same bounded pattern the bash tool
 * uses, exported so other executors (permission-gate's dangerous_tool)
 * truncate identically instead of buffering unbounded.
 */
export class OutputAccumulator {
  private readonly maxLines: number;
  private readonly maxBytes: number;
  private readonly maxRollingBytes: number;
  private readonly tempFilePrefix: string;
  private readonly decoder = new TextDecoder();
  private rawChunks: Buffer[] = [];
  private tailText = "";
  private tailBytes = 0;
  private tailStartsAtLineBoundary = true;
  private totalRawBytes = 0;
  private totalDecodedBytes = 0;
  private totalLines = 1;
  private currentLineBytes = 0;
  private finished = false;
  private tempFilePath: string | undefined;
  private tempFileStream: WriteStream | undefined;

  constructor(options: {
    maxLines: number;
    maxBytes: number;
    tempFilePrefix: string;
  }) {
    this.maxLines = options.maxLines;
    this.maxBytes = options.maxBytes;
    this.maxRollingBytes = Math.max(this.maxBytes * 2, 1);
    this.tempFilePrefix = options.tempFilePrefix;
  }

  append(data: Buffer): void {
    if (this.finished)
      throw new Error("Cannot append to a finished output accumulator");
    this.totalRawBytes += data.length;
    this.appendDecodedText(this.decoder.decode(data, { stream: true }));
    if (this.tempFileStream || this.shouldUseTempFile()) {
      this.ensureTempFile();
      this.tempFileStream?.write(data);
    } else if (data.length > 0) {
      this.rawChunks.push(data);
    }
  }

  finish(): void {
    if (this.finished) return;
    this.finished = true;
    this.appendDecodedText(this.decoder.decode());
    if (this.shouldUseTempFile()) this.ensureTempFile();
  }

  snapshot(options: { persistIfTruncated?: boolean } = {}): OutputSnapshot {
    const tailTruncation = truncateTail(this.getSnapshotText(), {
      maxLines: this.maxLines,
      maxBytes: this.maxBytes,
    });
    const truncated =
      this.totalLines > this.maxLines || this.totalDecodedBytes > this.maxBytes;
    const truncation = {
      ...tailTruncation,
      truncated,
      truncatedBy: truncated
        ? (tailTruncation.truncatedBy ??
          (this.totalDecodedBytes > this.maxBytes ? "bytes" : "lines"))
        : null,
      totalLines: this.totalLines,
      totalBytes: this.totalDecodedBytes,
      maxLines: this.maxLines,
      maxBytes: this.maxBytes,
    };
    if (options.persistIfTruncated && truncation.truncated)
      this.ensureTempFile();
    return {
      content: truncation.content,
      truncation,
      fullOutputPath: this.tempFilePath,
    };
  }

  async closeTempFile(): Promise<void> {
    if (!this.tempFileStream) return;
    const stream = this.tempFileStream;
    this.tempFileStream = undefined;
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => {
        stream.off("finish", onFinish);
        reject(error);
      };
      const onFinish = () => {
        stream.off("error", onError);
        resolve();
      };
      stream.once("error", onError);
      stream.once("finish", onFinish);
      stream.end();
    });
  }

  getLastLineBytes(): number {
    return this.currentLineBytes;
  }

  private appendDecodedText(text: string): void {
    if (text.length === 0) return;
    const bytes = byteLength(text);
    this.totalDecodedBytes += bytes;
    this.tailText += text;
    this.tailBytes += bytes;
    if (this.tailBytes > this.maxRollingBytes * 2) this.trimTail();
    let newlines = 0;
    let lastNewline = -1;
    for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) {
      newlines++;
      lastNewline = i;
    }
    if (newlines === 0) {
      this.currentLineBytes += bytes;
    } else {
      this.totalLines += newlines;
      this.currentLineBytes = byteLength(text.slice(lastNewline + 1));
    }
  }

  private trimTail(): void {
    const buffer = Buffer.from(this.tailText, "utf-8");
    if (buffer.length <= this.maxRollingBytes) {
      this.tailBytes = buffer.length;
      return;
    }
    let start = buffer.length - this.maxRollingBytes;
    while (start < buffer.length && (buffer[start] & 0xc0) === 0x80) start++;
    this.tailStartsAtLineBoundary =
      start === 0 ? this.tailStartsAtLineBoundary : buffer[start - 1] === 0x0a;
    this.tailText = buffer.subarray(start).toString("utf-8");
    this.tailBytes = byteLength(this.tailText);
  }

  private getSnapshotText(): string {
    if (this.tailStartsAtLineBoundary) return this.tailText;
    const firstNewline = this.tailText.indexOf("\n");
    return firstNewline === -1
      ? this.tailText
      : this.tailText.slice(firstNewline + 1);
  }

  private shouldUseTempFile(): boolean {
    return (
      this.totalRawBytes > this.maxBytes ||
      this.totalDecodedBytes > this.maxBytes ||
      this.totalLines > this.maxLines
    );
  }

  private ensureTempFile(): void {
    if (this.tempFilePath) return;
    this.tempFilePath = defaultTempFilePath(this.tempFilePrefix);
    this.tempFileStream = createWriteStream(this.tempFilePath);
    for (const chunk of this.rawChunks) {
      this.tempFileStream.write(chunk);
    }
    this.rawChunks = [];
  }
}

/** Return shape of OutputAccumulator.snapshot(). */
export interface OutputSnapshot {
  content: string;
  truncation: TruncationResult;
  fullOutputPath: string | undefined;
}

// Prepared bash tool arguments (matches the `parameters` schema of the
// registered tool below).
interface BashArgs {
  command: string;
  timeout?: number;
  cwd?: string;
}

// ── configurable output limit ──────────────────────────────────────────────
// `little_coder.bash_max_output_bytes` — max bytes of inline (tool-result)
// bash output; beyond it the full output is persisted to a /tmp file. The
// /bash-limit command persists it into the GLOBAL settings file
// (<agentDir>/settings.json) via the shared locked writer. Precedence and
// trust gating match the repo convention (token-limit-guard /
// benchmark-profiles): project scope only when the repo is trusted, then
// global, then the package-shipped file; a freshness-keyed memo makes the
// per-bash-call hot path cost lstat-only until a settings/trust file
// changes. Any read/parse failure (or non-positive-integer value) falls
// open to the default — a settings hiccup must never break bash.
let bashLimitMemo: { key: string; value: number } = {
  key: "",
  value: BASH_MAX_BYTES_DEFAULT,
};

export function resetBashLimitMemo(): void {
  bashLimitMemo = { key: "", value: BASH_MAX_BYTES_DEFAULT };
}

function bashLimitKey(cwd: string): string {
  let k = `bash-max-bytes|${cwd}|`;
  k += `${fileFreshnessKey(join(cwd, ".pi", "settings.json"))}|`;
  k += `${fileFreshnessKey(join(getAgentDir(), "settings.json"))}|`;
  k += `${fileFreshnessKey(join(pkgSettingsRoot(), ".pi", "settings.json"))}|`;
  k += `${fileFreshnessKey(join(getAgentDir(), "trust.json"))}`;
  return k;
}

function normalizeBashMaxBytes(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  const n = Math.floor(value);
  if (n < 1) return undefined;
  return Math.min(BASH_MAX_BYTES_MAX, Math.max(BASH_MAX_BYTES_MIN, n));
}

export function resolveBashMaxBytes(cwd: string): number {
  const key = bashLimitKey(cwd);
  if (bashLimitMemo.key === key) return bashLimitMemo.value;
  let value = BASH_MAX_BYTES_DEFAULT;
  try {
    const r = resolveLittleCoderSettings(cwd);
    const trusted = isProjectTrustedFailClosed(cwd, r.defaultProjectTrust);
    const v = resolveKey(r, BASH_MAX_BYTES_KEY, trusted);
    value = normalizeBashMaxBytes(v) ?? BASH_MAX_BYTES_DEFAULT;
  } catch (err) {
    console.debug(
      `[bash-cwd] Failed to read bash_max_output_bytes settings: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
  bashLimitMemo = { key, value };
  return value;
}

export function isWithinDirectory(root: string, target: string): boolean {
  const rel = relative(resolve(root), resolve(target));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

export function resolveWorkspaceCwd(
  requested: string,
  cwd: string,
): { ok: true; path: string } | { ok: false; reason: string } {
  const trimmed = requested.trim();
  if (!trimmed) return { ok: true, path: cwd };
  const resolved = resolve(cwd, trimmed);
  if (!isWithinDirectory(cwd, resolved)) {
    return {
      ok: false,
      reason: `Error: bash.cwd must be the current working directory or one of its subdirectories. Rejected: ${resolved}`,
    };
  }
  return { ok: true, path: resolved };
}

export default function (pi: ExtensionAPI) {
  const base = createBashToolDefinition(process.cwd());
  const ops = createLocalBashOperations();

  pi.registerTool({
    ...base,
    name: "bash",
    label: "bash",
    description:
      "Execute a bash command in the current working directory. Returns stdout and stderr. " +
      "Output is truncated to last 2000 lines or the configured byte limit (default 4096 bytes; change with /bash-limit) (whichever is hit first). If truncated, full output is saved to a temp file. " +
      "Optionally provide a timeout in seconds. Optionally provide cwd to run from the current working directory or one of its subdirectories.",
    parameters: Type.Object({
      command: Type.String({ description: "Bash command to execute" }),
      timeout: Type.Optional(
        Type.Number({
          description: "Timeout in seconds (optional, no default timeout)",
        }),
      ),
      cwd: Type.Optional(
        Type.String({
          description:
            "Working directory. Must be current working directory or its subdirectory.",
        }),
      ),
    }),
    prepareArguments(args: unknown) {
      if (!args || typeof args !== "object") return args as BashArgs;
      const preparedArgs = args as Record<string, unknown>;
      return {
        command:
          typeof preparedArgs.command === "string" ? preparedArgs.command : "",
        timeout:
          typeof preparedArgs.timeout === "number"
            ? preparedArgs.timeout
            : undefined,
        cwd:
          typeof preparedArgs.cwd === "string"
            ? preparedArgs.cwd
            : typeof preparedArgs.workingDirectory === "string"
              ? preparedArgs.workingDirectory
              : typeof preparedArgs.working_directory === "string"
                ? preparedArgs.working_directory
                : undefined,
      };
    },
    async execute(_toolCallId, input, signal, onUpdate, ctx) {
      const chosenCwd = typeof input?.cwd === "string" ? input.cwd : "";
      const resolved = resolveWorkspaceCwd(chosenCwd, ctx.cwd);
      if (!resolved.ok) {
        return {
          content: [{ type: "text", text: resolved.reason }],
          details: {},
          isError: true,
        };
      }

      const maxBytes = resolveBashMaxBytes(resolved.path);
      const output = new OutputAccumulator({
        maxLines: DEFAULT_MAX_LINES,
        maxBytes,
        tempFilePrefix: "pi-bash",
      });
      let updateTimer: ReturnType<typeof setTimeout> | undefined;
      let updateDirty = false;
      let lastUpdateAt = 0;

      const emitOutputUpdate = () => {
        if (!onUpdate || !updateDirty) return;
        updateDirty = false;
        lastUpdateAt = Date.now();
        const snapshot = output.snapshot({ persistIfTruncated: true });
        onUpdate({
          content: [{ type: "text", text: snapshot.content || "" }],
          details: {
            truncation: snapshot.truncation.truncated
              ? snapshot.truncation
              : undefined,
            fullOutputPath: snapshot.fullOutputPath,
          },
        });
      };

      const clearUpdateTimer = () => {
        if (!updateTimer) return;
        clearTimeout(updateTimer);
        updateTimer = undefined;
      };

      const scheduleOutputUpdate = () => {
        if (!onUpdate) return;
        updateDirty = true;
        const delay = BASH_UPDATE_THROTTLE_MS - (Date.now() - lastUpdateAt);
        if (delay <= 0) {
          clearUpdateTimer();
          emitOutputUpdate();
          return;
        }
        updateTimer ??= setTimeout(() => {
          updateTimer = undefined;
          emitOutputUpdate();
        }, delay);
      };

      if (onUpdate) onUpdate({ content: [], details: undefined });

      const handleData = (data: Buffer) => {
        output.append(data);
        scheduleOutputUpdate();
      };

      const finishOutput = async () => {
        output.finish();
        clearUpdateTimer();
        emitOutputUpdate();
        const snapshot = output.snapshot({ persistIfTruncated: true });
        await output.closeTempFile();
        return snapshot;
      };

      const formatOutput = (
        snapshot: OutputSnapshot,
        emptyText = "(no output)",
      ) => {
        const truncation = snapshot.truncation;
        let text = snapshot.content || emptyText;
        let details;
        if (truncation.truncated) {
          details = { truncation, fullOutputPath: snapshot.fullOutputPath };
          const startLine = truncation.totalLines - truncation.outputLines + 1;
          const endLine = truncation.totalLines;
          if (truncation.lastLinePartial) {
            const lastLineSize = formatSize(output.getLastLineBytes());
            text += `\n\n[Showing last ${formatSize(truncation.outputBytes)} of line ${endLine} (line is ${lastLineSize}). Full output: ${snapshot.fullOutputPath}]`;
          } else if (truncation.truncatedBy === "lines") {
            text += `\n\n[Showing lines ${startLine}-${endLine} of ${truncation.totalLines}. Full output: ${snapshot.fullOutputPath}]`;
          } else {
            text += `\n\n[Showing lines ${startLine}-${endLine} of ${truncation.totalLines} (${formatSize(truncation.maxBytes)} limit). Full output: ${snapshot.fullOutputPath}]`;
          }
        }
        return { text, details };
      };

      const appendStatus = (text: string, status: string) =>
        `${text ? `${text}\n\n` : ""}${status}`;

      try {
        let exitCode;
        try {
          const result = await ops.exec(input.command, resolved.path, {
            onData: handleData,
            signal,
            timeout: input.timeout,
          });
          exitCode = result.exitCode;
        } catch (err) {
          const snapshot = await finishOutput();
          const { text } = formatOutput(snapshot, "");
          if (err instanceof Error && err.message === "aborted") {
            throw new Error(appendStatus(text, "Command aborted"));
          }
          if (err instanceof Error && err.message.startsWith("timeout:")) {
            const timeoutSecs = err.message.split(":")[1];
            throw new Error(
              appendStatus(
                text,
                `Command timed out after ${timeoutSecs} seconds`,
              ),
            );
          }
          throw err;
        }

        const snapshot = await finishOutput();
        const { text: outputText, details } = formatOutput(snapshot);
        if (exitCode !== 0 && exitCode !== null) {
          throw new Error(
            appendStatus(outputText, `Command exited with code ${exitCode}`),
          );
        }
        return { content: [{ type: "text", text: outputText }], details };
      } finally {
        clearUpdateTimer();
      }
    },
  });

  pi.registerCommand("bash-limit", {
    description:
      "Show or set the bash tool's inline output limit in bytes (default " +
      `${BASH_MAX_BYTES_DEFAULT}; range ${BASH_MAX_BYTES_MIN}..${BASH_MAX_BYTES_MAX}). ` +
      "Output beyond the limit is saved to a /tmp file. Usage: /bash-limit [bytes|reset]. " +
      "Persists to the global settings file (<agentDir>/settings.json).",
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      const notify = (text: string, level: "info" | "warning" | "error") => {
        if (ctx?.hasUI) ctx.ui.notify(text, level);
      };
      const arg = String(args ?? "").trim();
      const cwd = typeof ctx?.cwd === "string" ? ctx.cwd : process.cwd();

      if (arg === "") {
        const effective = resolveBashMaxBytes(cwd);
        const r = resolveLittleCoderSettings(cwd);
        const trusted = isProjectTrustedFailClosed(cwd, r.defaultProjectTrust);
        const configured = normalizeBashMaxBytes(
          resolveKey(r, BASH_MAX_BYTES_KEY, trusted),
        );
        const source =
          configured === undefined
            ? "default"
            : trusted &&
                r.project &&
                typeof r.project[BASH_MAX_BYTES_KEY] === "number"
              ? `${cwd}/.pi/settings.json`
              : `${getAgentDir()}/settings.json`;
        notify(
          `bash inline output limit: ${effective} bytes (${formatSize(effective)}) [${source}]. ` +
            `Set with /bash-limit <bytes>, revert with /bash-limit reset.`,
          "info",
        );
        return;
      }

      if (arg === "reset" || arg === "default") {
        const result = await updateGlobalSettings((doc) => {
          const ns = doc.little_coder;
          if (ns && typeof ns === "object" && !Array.isArray(ns)) {
            delete (ns as Record<string, unknown>)[BASH_MAX_BYTES_KEY];
          }
        });
        if (result.ok) {
          resetBashLimitMemo();
          notify(
            `bash inline output limit reset to default ${BASH_MAX_BYTES_DEFAULT} bytes`,
            "info",
          );
        } else {
          notify(
            `bash-limit: failed to write ${result.path}: ${result.error}`,
            "error",
          );
        }
        return;
      }

      const n = Number(arg);
      if (
        !/^[0-9]+$/.test(arg) ||
        !Number.isInteger(n) ||
        n < BASH_MAX_BYTES_MIN ||
        n > BASH_MAX_BYTES_MAX
      ) {
        notify(
          `bash-limit: expected an integer between ${BASH_MAX_BYTES_MIN} and ${BASH_MAX_BYTES_MAX} bytes`,
          "warning",
        );
        return;
      }

      const result = await updateGlobalSettings((doc) => {
        let ns = doc.little_coder;
        if (!ns || typeof ns !== "object" || Array.isArray(ns)) {
          ns = {};
          doc.little_coder = ns;
        }
        (ns as Record<string, unknown>)[BASH_MAX_BYTES_KEY] = n;
      });
      if (result.ok) {
        resetBashLimitMemo();
        notify(
          `bash inline output limit set to ${n} bytes (${formatSize(n)}) — saved to ${result.path}`,
          "info",
        );
      } else {
        notify(
          `bash-limit: failed to write ${result.path}: ${result.error}`,
          "error",
        );
      }
    },
  });
}
