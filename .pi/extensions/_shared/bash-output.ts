/**
 * Bounded bash output: the streaming accumulator + the configurable
 * inline-output limit (`little_coder.bash_max_output_bytes`).
 *
 * Moved out of the bash-cwd extension (which still owns the bash TOOL and
 * the /bash-limit command, and re-exports all of this) so permission-gate's
 * dangerous_tool can share the exact same bounded streaming/truncation
 * behaviour without an extension→extension edge.
 *
 * JITI NOTE: the freshness-keyed memo behind resolveBashMaxBytes is
 * module-scope MUTABLE state consumed from more than one extension, so it
 * lives on globalThis (`__littleCoderBashLimitMemo`) — per-importer jiti
 * module copies would otherwise carry divergent memos (see the repo idiom
 * in _shared/subprocess.ts / _shared/session-history.ts). resetBashLimitMemo
 * resets the SHARED memo, so a settings-file write invalidates it for every
 * consumer at once, exactly like the pre-move single-copy behavior.
 */
import { randomBytes } from "node:crypto";
import { createWriteStream, type WriteStream } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  truncateTail,
  type TruncationResult,
} from "@earendil-works/pi-coding-agent";
import { fileFreshnessKey } from "./freshness.mjs";
import {
  getAgentDir,
  pkgSettingsRoot,
  resolveKey,
  resolveLittleCoderSettings,
} from "./little-coder-settings.mjs";
import { isProjectTrustedFailClosed } from "./project-trust.mjs";

/** Bounded bash output limit default (bytes) — see BASH_MAX_BYTES_MIN/MAX. */
export const BASH_MAX_BYTES_DEFAULT = 4096;
export const BASH_MAX_BYTES_MIN = 256;
export const BASH_MAX_BYTES_MAX = 1048576;
export const BASH_MAX_BYTES_KEY = "bash_max_output_bytes";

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
  private tempFileError: Error | undefined;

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
      this.writeTempFile(data);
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
      fullOutputPath: this.tempFileError ? undefined : this.tempFilePath,
    };
  }

  async closeTempFile(): Promise<void> {
    const stream = this.tempFileStream;
    this.tempFileStream = undefined;
    // The stream may have failed before closeTempFile() was called. Do not
    // wait for another error/finish event in that case: the error has
    // already been observed by the listener installed in ensureTempFile().
    if (this.tempFileError) {
      if (stream && !stream.destroyed) stream.destroy();
      throw this.tempFileError;
    }
    if (!stream) return;
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        stream.off("error", onError);
        stream.off("finish", onFinish);
        stream.off("close", onClose);
      };
      const fail = (error: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(this.recordTempFileError(error));
      };
      const onError = (error: Error) => fail(error);
      const onFinish = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      };
      const onClose = () => {
        fail(
          this.tempFileError ??
            new Error("Temporary output stream closed before finishing"),
        );
      };
      stream.once("error", onError);
      stream.once("finish", onFinish);
      stream.once("close", onClose);
      try {
        stream.end();
      } catch (error) {
        fail(error);
      }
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
    if (this.tempFilePath || this.tempFileError) return;
    const path = defaultTempFilePath(this.tempFilePrefix);
    let stream: WriteStream;
    try {
      stream = createWriteStream(path);
    } catch (error) {
      this.recordTempFileError(error);
      this.rawChunks = [];
      return;
    }
    this.tempFilePath = path;
    this.tempFileStream = stream;
    // createWriteStream reports open/write failures asynchronously. Attach
    // this listener before the first write (and keep it for the stream's
    // lifetime), rather than waiting for closeTempFile() to add a one-shot
    // listener. Otherwise an invalid TMPDIR becomes an uncaught ENOENT.
    stream.on("error", (error) => {
      this.recordTempFileError(error);
    });
    for (const chunk of this.rawChunks) this.writeTempFile(chunk);
    this.rawChunks = [];
  }

  private writeTempFile(data: Buffer): void {
    if (this.tempFileError || !this.tempFileStream) return;
    try {
      this.tempFileStream.write(data);
    } catch (error) {
      // Some write-after-end/write-after-destroy failures are synchronous.
      // Route them through the same terminal error state as async errors.
      this.recordTempFileError(error);
    }
  }

  private recordTempFileError(error: unknown): Error {
    if (!this.tempFileError) {
      this.tempFileError =
        error instanceof Error ? error : new Error(String(error));
    }
    // Never advertise a partial file as the full-output artifact. The
    // accumulator remains usable for its bounded inline snapshot, while
    // closeTempFile() rejects so the tool result reports the persistence
    // failure instead of silently losing output.
    this.tempFilePath = undefined;
    const stream = this.tempFileStream;
    if (stream && !stream.destroyed) stream.destroy();
    return this.tempFileError;
  }
}

/** Return shape of OutputAccumulator.snapshot(). */
export interface OutputSnapshot {
  content: string;
  truncation: TruncationResult;
  fullOutputPath: string | undefined;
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
type BashLimitMemo = { key: string; value: number };

// The shared backing store for the memo (see the module header): lives on
// globalThis under the documented key `__littleCoderBashLimitMemo` so every
// jiti module copy (bash-cwd, permission-gate) reads AND resets the SAME
// memo (repo idiom: `__littleCoderSubprocessRegistry` in
// _shared/subprocess.ts).
const BASH_LIMIT_MEMO_GLOBAL_KEY = "__littleCoderBashLimitMemo";

function bashLimitMemo(): BashLimitMemo {
  const g = globalThis as Record<string, unknown>;
  let memo = g[BASH_LIMIT_MEMO_GLOBAL_KEY] as BashLimitMemo | undefined;
  if (
    !memo ||
    typeof memo !== "object" ||
    typeof memo.key !== "string" ||
    typeof memo.value !== "number"
  ) {
    memo = { key: "", value: BASH_MAX_BYTES_DEFAULT };
    g[BASH_LIMIT_MEMO_GLOBAL_KEY] = memo;
  }
  return memo;
}

/** Test hook: the shared backing store (seed/assert the dedup). */
export function __getBashLimitMemo(): BashLimitMemo {
  return bashLimitMemo();
}

export function resetBashLimitMemo(): void {
  const memo = bashLimitMemo();
  memo.key = "";
  memo.value = BASH_MAX_BYTES_DEFAULT;
}

function bashLimitKey(cwd: string): string {
  let k = `bash-max-bytes|${cwd}|`;
  k += `${fileFreshnessKey(join(cwd, ".pi", "settings.json"))}|`;
  k += `${fileFreshnessKey(join(getAgentDir(), "settings.json"))}|`;
  k += `${fileFreshnessKey(join(pkgSettingsRoot(), ".pi", "settings.json"))}|`;
  k += `${fileFreshnessKey(join(getAgentDir(), "trust.json"))}`;
  return k;
}

export function normalizeBashMaxBytes(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  const n = Math.floor(value);
  if (n < 1) return undefined;
  return Math.min(BASH_MAX_BYTES_MAX, Math.max(BASH_MAX_BYTES_MIN, n));
}

export function resolveBashMaxBytes(cwd: string): number {
  const key = bashLimitKey(cwd);
  if (bashLimitMemo().key === key) return bashLimitMemo().value;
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
  const memo = bashLimitMemo();
  memo.key = key;
  memo.value = value;
  return value;
}
