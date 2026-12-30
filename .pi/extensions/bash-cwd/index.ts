import {
  createBashToolDefinition,
  createLocalBashOperations,
  DEFAULT_MAX_LINES,
  formatSize,
} from "@earendil-works/pi-coding-agent";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "@sinclair/typebox";
import { isAbsolute, relative, resolve } from "node:path";
// The bounded output accumulator + the configurable inline-output limit
// live in _shared/bash-output.ts (shared with permission-gate's
// dangerous_tool — moved out of this extension so that consumer needs no
// extension→extension edge). Re-exported below for existing importers/tests.
import {
  BASH_MAX_BYTES_DEFAULT,
  BASH_MAX_BYTES_KEY,
  BASH_MAX_BYTES_MAX,
  BASH_MAX_BYTES_MIN,
  OutputAccumulator,
  normalizeBashMaxBytes,
  resetBashLimitMemo,
  resolveBashMaxBytes,
  type OutputSnapshot,
} from "../_shared/bash-output.ts";
export {
  BASH_MAX_BYTES_DEFAULT,
  OutputAccumulator,
  resetBashLimitMemo,
  resolveBashMaxBytes,
  type OutputSnapshot,
} from "../_shared/bash-output.ts";
import {
  getAgentDir,
  resolveKey,
  resolveLittleCoderSettings,
  updateGlobalSettings,
} from "../_shared/little-coder-settings.mjs";
import { isProjectTrustedFailClosed } from "../_shared/project-trust.mjs";
import { canonicalizePath } from "../_shared/security-policy.mjs";

const BASH_UPDATE_THROTTLE_MS = 100;

// Prepared bash tool arguments (matches the `parameters` schema of the
// registered tool below).
interface BashArgs {
  command: string;
  timeout?: number;
  cwd?: string;
}

export function isWithinDirectory(root: string, target: string): boolean {
  try {
    // canonicalizePath resolves symlinks component-by-component. In
    // particular, `link/..` must not be collapsed lexically before the link
    // is followed.
    const canonicalRoot = canonicalizePath(process.cwd(), root);
    const canonicalTarget = canonicalizePath(process.cwd(), target);
    const rel = relative(canonicalRoot, canonicalTarget);
    return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
  } catch {
    return false;
  }
}

export function resolveWorkspaceCwd(
  requested: string,
  cwd: string,
): { ok: true; path: string } | { ok: false; reason: string } {
  if (typeof requested !== "string") {
    return {
      ok: false,
      reason:
        "Error: bash.cwd must be the current working directory or one of its subdirectories. Rejected: invalid cwd",
    };
  }
  const trimmed = requested.trim();
  if (!trimmed) return { ok: true, path: cwd };
  let resolved: string;
  try {
    // Do not use path.resolve for the decision: it erases link/.. before the
    // symlink can be resolved. The shared helper also handles missing final
    // components, so a not-yet-created subdirectory remains checkable.
    resolved = canonicalizePath(cwd, trimmed);
  } catch {
    // Fail closed on symlink loops and other resolution errors. The fallback
    // is only for the diagnostic, never for an allow decision.
    const rejected = resolve(cwd, trimmed);
    return {
      ok: false,
      reason: `Error: bash.cwd must be the current working directory or one of its subdirectories. Rejected: ${rejected}`,
    };
  }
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
