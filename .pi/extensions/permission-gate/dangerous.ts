// Dangerous-command execution channel. Approved commands use pi's local bash
// operations, the same bounded output accumulator, environment scrubbing, and
// timeout behavior as the built-in bash tool.

import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  createLocalBashOperations,
  DEFAULT_MAX_LINES,
  formatSize,
  type BashOperations,
} from "@earendil-works/pi-coding-agent";
import { delimiter, join } from "node:path";
import { Type } from "@sinclair/typebox";
import { scanBashSegmentsDetailed } from "../_shared/bash-segments.ts";
import {
  BASH_MAX_BYTES_DEFAULT,
  OutputAccumulator,
  type OutputSnapshot,
  resolveBashMaxBytes,
} from "../_shared/bash-output.ts";
import {
  getAgentDir,
  readShellSettings,
} from "../_shared/little-coder-settings.mjs";
import {
  loadSecurityViews,
  type PrefixPolicyResult,
} from "../_shared/security-policy.mjs";
import { awayDangerousNote, getAwayMode } from "../_shared/away-state.mjs";
import { beginHumanWait, endHumanWait } from "../_shared/human-wait.mjs";
import { allowBashPrefix, getSafePrefixes } from "./allowlist.ts";
import {
  promptPermanentApproval,
  type PermanentApproval,
} from "./permanent-approval.ts";
import {
  DANGEROUS_PROMPT_TITLE,
  evaluateBashGated,
  isExactSessionApproval,
  prefixPolicyForSources,
  recallCoversSegment,
  scanExactApprovalCommand,
  stripSafeStderrRedirects,
} from "./policy.ts";
import {
  effectiveSandbox,
  markDangerousCall,
  saveExactSessionApproval,
  sessionIdOf,
} from "./session.ts";

// ───────────────────────────────────────────────────────────────────────
// dangerous_tool: the execution channel for commands the sandbox gate
// denied.
//
// The block reason for a denied bash call tells the agent to call THIS
// tool with the same command. The tool prompts the user ('Dangerous
// Command, Execute?') and, on approval, executes the command with pi's
// standard local shell operations (same shell/env semantics as the bash
// tool) and returns the output. It is on the concurrency user-wait list
// (DEFAULT_USER_WAIT_TOOLS), so while the prompt is up the process
// releases its session slot AND audio-clues plays the attention cue — the
// same bell + audio the ask_user tool gets. It is also excluded from the
// tool-call timeout (tool-timeout's human-wait exclusion): the wait is
// for a human, not for CPU. The EXECUTION phase after approval is still
// bounded (DEFAULT_DANGEROUS_EXEC_TIMEOUT_SEC) — the exclusion only
// covers the human wait.

/**
 * Default cap on the EXECUTION phase of an approved dangerous_tool call
 * (seconds). The human wait (the confirm prompt) is unbounded BY design
 * (user-wait: slot released, tool-timeout excluded), but once approved the
 * command runs like a bash call — and bash calls are bounded
 * (tool-timeout's 30-minute default). dangerous_tool is on tool-timeout's
 * exclusion list, so its name-based exemption covers the WHOLE call;
 * without this cap an approved `sleep infinity` would hang with nothing
 * left to abort it. A per-call `timeout` param still shortens/extends it.
 */
export const DEFAULT_DANGEROUS_EXEC_TIMEOUT_SEC = 30 * 60;

/**
 * ops.exec's timeout unit is SECONDS (pi's own bash tool passes its
 * "Timeout in seconds" param straight through); its internal ceiling is
 * the ms timer's 2_147_483_647 ms expressed in seconds (2147.483647) —
 * clamped to the same value so a huge user value never trips ops.exec's
 * "Invalid timeout: maximum is …" throw.
 */
const MAX_DANGEROUS_EXEC_TIMEOUT_SEC = 2_147_483_647 / 1000;

/** Live output-update throttle for onUpdate (identical to the bash tool). */
const DANGEROUS_UPDATE_THROTTLE_MS = 100;

// One local shell-operations instance per resolved shellPath (default: a
// shared singleton). createLocalBashOperations does no I/O at creation,
// but re-creating it per call would defeat the per-shell caching of pi's
// shell-config resolution.
const dangerousBashOpsByShell = new Map<string, BashOperations>();

function getDangerousBashOps(shellPath?: string): BashOperations {
  const key = shellPath ?? "";
  let ops = dangerousBashOpsByShell.get(key);
  if (!ops) {
    ops = createLocalBashOperations(shellPath ? { shellPath } : undefined);
    dangerousBashOpsByShell.set(key, ops);
  }
  return ops;
}

/**
 * Build the same spawn environment the built-in bash tool uses (pi's
 * resolveSpawnContext): the process env with pi's bin dir prepended to
 * PATH (the getShellEnv equivalent), plus the PI_* session metadata
 * (exposeSessionEnvironment defaults to true for the bash tool).
 * Inherited PI_* values are deleted first — a stale value from a parent
 * process must not masquerade as THIS session's identity. Best-effort:
 * missing session metadata just runs the command without it.
 */
const PROVIDER_API_KEY_ENV = /(?:^|_)(?:API_KEY|APIKEY|API_TOKEN)$/;
const PROVIDER_CREDENTIAL_ENV = new Set([
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "AWS_SECURITY_TOKEN",
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "FORGEJO_TOKEN",
  "HF_TOKEN",
  "HUGGING_FACE_HUB_TOKEN",
  "AZURE_CLIENT_SECRET",
]);

/** Remove provider credentials from a copied child environment. PATH/HOME
 * and the other ordinary shell variables are left untouched. */
function scrubProviderApiKeys(env: NodeJS.ProcessEnv): void {
  for (const key of Object.keys(env)) {
    const upper = key.toUpperCase();
    if (PROVIDER_API_KEY_ENV.test(upper) || PROVIDER_CREDENTIAL_ENV.has(upper))
      delete env[key];
  }
}

function buildDangerousEnv(ctx: ExtensionContext): NodeJS.ProcessEnv {
  const binDir = join(getAgentDir(), "bin");
  const pathKey =
    Object.keys(process.env).find((k) => k.toLowerCase() === "path") ?? "PATH";
  const currentPath = process.env[pathKey] ?? "";
  const pathEntries = currentPath.split(delimiter).filter(Boolean);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    [pathKey]: pathEntries.includes(binDir)
      ? currentPath
      : [binDir, currentPath].filter(Boolean).join(delimiter),
  };
  // The shell must not inherit provider secrets merely because the parent
  // process has them. Work on the copy, never mutate process.env itself.
  scrubProviderApiKeys(env);
  delete env.PI_SESSION_ID;
  delete env.PI_SESSION_FILE;
  delete env.PI_PROVIDER;
  delete env.PI_MODEL;
  delete env.PI_REASONING_LEVEL;
  try {
    const sm = ctx.sessionManager;
    const sessionId = sm?.getSessionId?.();
    if (typeof sessionId === "string" && sessionId !== "")
      env.PI_SESSION_ID = sessionId;
    const sessionFile = sm?.getSessionFile?.();
    if (typeof sessionFile === "string" && sessionFile !== "")
      env.PI_SESSION_FILE = sessionFile;
    const model = ctx.model as { provider?: string; id?: string } | undefined;
    if (model?.provider) env.PI_PROVIDER = model.provider;
    if (model?.id) env.PI_MODEL = model.id;
    if (typeof ctx.thinkingLevel === "string")
      env.PI_REASONING_LEVEL = ctx.thinkingLevel;
  } catch {
    // session metadata is best-effort — the command runs without it
  }
  return env;
}

/**
 * Execute an approved command with pi's local shell operations and shape
 * the result EXACTLY like the bash tool does:
 *   - bounded memory (the bash tool's OutputAccumulator — rolling tail +
 *     overflow-to-/tmp persistence, not an unbounded in-memory buffer);
 *   - the SAME `bash_max_output_bytes` limit the bash tool uses
 *     (/bash-limit), with the same tail-truncation footers;
 *   - the user's pi settings shellPath + shellCommandPrefix (the built-in
 *     bash tool honors both; dangerous_tool now honors both too);
 *   - the same spawn env (process env + pi bin dir on PATH + PI_* session
 *     metadata, with provider API keys scrubbed — see buildDangerousEnv);
 *   - a default execution-phase timeout (DEFAULT_DANGEROUS_EXEC_TIMEOUT_SEC)
 *     with a per-call override, and the same "Command aborted" /
 *     "Command timed out after N seconds" / "Command exited with code N"
 *     error shapes.
 */
async function executeApprovedBash(
  command: string,
  cwd: string,
  timeoutSec: number | undefined,
  signal: AbortSignal | undefined,
  ctx: ExtensionContext,
  onUpdate?: (partial: {
    content: { type: "text"; text: string }[];
    details?: { truncation?: unknown; fullOutputPath?: string };
  }) => void,
): Promise<{
  content: { type: "text"; text: string }[];
  details: { truncation?: unknown; fullOutputPath?: string };
  isError?: boolean;
}> {
  let maxBytes = BASH_MAX_BYTES_DEFAULT;
  try {
    maxBytes = resolveBashMaxBytes(cwd);
  } catch {
    // keep the default limit — the output must still be bounded
  }
  const output = new OutputAccumulator({
    maxLines: DEFAULT_MAX_LINES,
    maxBytes,
    tempFilePrefix: "pi-bash",
  });

  // Shell/env parity with the built-in bash tool: the user's pi-settings
  // shellPath + shellCommandPrefix (project beats global, like pi's
  // settings manager) — a stock shell when neither is configured.
  let shellPath: string | undefined;
  let commandPrefix: string | undefined;
  try {
    const shellSettings = readShellSettings(cwd);
    shellPath = shellSettings.shellPath;
    commandPrefix = shellSettings.shellCommandPrefix;
  } catch {
    // stock shell — a settings hiccup must not block an approved command
  }
  const resolvedCommand =
    typeof commandPrefix === "string" && commandPrefix !== ""
      ? `${commandPrefix}\n${command}`
      : command;

  // The timeout param is in SECONDS (ops.exec's unit — pi's own bash tool
  // passes it through). Reject ≤0/non-finite here with a clear message
  // instead of surfacing ops.exec's "Invalid timeout" from the
  // exec-error branch, and clamp the huge-value ceiling.
  let execTimeout: number;
  if (timeoutSec !== undefined) {
    if (!Number.isFinite(timeoutSec) || timeoutSec <= 0) {
      return {
        content: [
          {
            type: "text",
            text: `Error: timeout must be a finite number of seconds > 0 (got ${timeoutSec})`,
          },
        ],
        details: {},
        isError: true,
      };
    }
    execTimeout = Math.min(timeoutSec, MAX_DANGEROUS_EXEC_TIMEOUT_SEC);
  } else {
    execTimeout = DEFAULT_DANGEROUS_EXEC_TIMEOUT_SEC;
  }

  // Live output updates (throttled, like the bash tool): while the command
  // runs the TUI shows streaming output instead of a frozen pane.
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
    if (updateTimer) {
      clearTimeout(updateTimer);
      updateTimer = undefined;
    }
  };
  const scheduleOutputUpdate = () => {
    if (!onUpdate) return;
    updateDirty = true;
    const delay = DANGEROUS_UPDATE_THROTTLE_MS - (Date.now() - lastUpdateAt);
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

  const finishOutput = async (): Promise<OutputSnapshot> => {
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
  ): {
    text: string;
    details: { truncation?: unknown; fullOutputPath?: string };
  } => {
    const truncation = snapshot.truncation;
    let text = snapshot.content || emptyText;
    let details: { truncation?: unknown; fullOutputPath?: string };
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
    } else {
      details = { fullOutputPath: snapshot.fullOutputPath };
    }
    return { text, details };
  };

  const appendStatus = (text: string, status: string) =>
    `${text ? `${text}\n\n` : ""}${status}`;

  let execError: unknown;
  let exitCode: number | null = null;
  try {
    const result = await getDangerousBashOps(shellPath).exec(
      resolvedCommand,
      cwd,
      {
        onData: (data) => {
          output.append(data);
          scheduleOutputUpdate();
        },
        signal,
        timeout: execTimeout,
        env: buildDangerousEnv(ctx),
      },
    );
    exitCode = result.exitCode;
  } catch (err) {
    execError = err;
  } finally {
    clearUpdateTimer();
  }

  const snapshot = await finishOutput();
  if (execError) {
    const msg =
      execError instanceof Error ? execError.message : String(execError);
    let status = msg;
    if (msg === "aborted") status = "Command aborted";
    else if (msg.startsWith("timeout:"))
      status = `Command timed out after ${msg.split(":")[1]} seconds`;
    const { text: outText, details } = formatOutput(snapshot, "");
    return {
      content: [{ type: "text", text: appendStatus(outText, status) }],
      details,
      isError: true,
    };
  }
  const { text: outputText, details } = formatOutput(snapshot);
  if (exitCode !== null && exitCode !== 0) {
    return {
      content: [
        {
          type: "text",
          text: appendStatus(
            outputText === "(no output)" ? "" : outputText,
            `Command exited with code ${exitCode}`,
          ),
        },
      ],
      details,
      isError: true,
    };
  }
  return { content: [{ type: "text", text: outputText }], details };
}

export function registerDangerousTool(pi: ExtensionAPI): void {
  // ── dangerous_tool: the user-confirmed execution channel for denied ──
  // bash commands. Registered unconditionally (it is the escape hatch the
  // gate's block reasons point at); the per-call confirmation inside
  // execute() is the actual gate — the tool itself is not subject to the
  // bash gate (which only inspects bash tool calls).
  pi.registerTool({
    name: "dangerous_tool",
    label: "dangerous_tool",
    description:
      "Run a bash command that the sandbox gate (SAFE_PREFIXES allowlist) denied. " +
      `Prompts the user with '${DANGEROUS_PROMPT_TITLE}', offering 'Yes' (run once), ` +
      "'For this Session' (run once AND remember the exact command for " +
      "exact-only session recall), 'Permanently' (edit and save a prefix for this " +
      "project or globally), or 'No' (deny). If approved, executes " +
      "the command in the working directory (with the same shell/env semantics as the " +
      "bash tool) and returns its output (truncated like the bash tool). Execution is " +
      "capped at 30 minutes unless a shorter timeout is given. " +
      "When the bash tool is blocked, re-run the same command here — do not use ask_user " +
      "to request execution (ask_user cannot run commands).",
    promptSnippet: "Run a sandbox-denied bash command after user confirmation",
    promptGuidelines: [
      "If the bash tool is blocked by the sandbox/whitelist, call dangerous_tool with the same command (and timeout) instead of asking the user via ask_user.",
    ],
    parameters: Type.Object({
      command: Type.String({
        description: "The exact bash command to execute",
      }),
      timeout: Type.Optional(
        Type.Number({
          description: "Timeout in seconds (optional)",
        }),
      ),
    }),
    executionMode: "sequential",
    async execute(
      toolCallId: string,
      params: { command?: unknown; timeout?: unknown },
      signal: AbortSignal | undefined,
      onUpdate: unknown,
      ctx: ExtensionContext,
    ) {
      const command =
        typeof params?.command === "string" ? params.command.trim() : "";
      const timeout =
        typeof params?.timeout === "number" && Number.isFinite(params.timeout)
          ? params.timeout
          : undefined;
      if (!command) {
        return {
          content: [{ type: "text", text: "Error: command is required" }],
          details: {},
          isError: true,
        };
      }
      if (!ctx.hasUI) {
        // Headless denial is still a dangerous-scope outcome (auto-deny —
        // same treatment as the bash gate's ask-without-UI block).
        markDangerousCall(sessionIdOf(ctx), command, "denied");
        return {
          content: [
            {
              type: "text",
              text: "Error: no UI available to confirm — dangerous_tool only executes when a user can approve it (headless). The command was NOT executed.",
            },
          ],
          details: {},
          isError: true,
        };
      }
      const sessionId = sessionIdOf(ctx);
      const onProgress =
        typeof onUpdate === "function"
          ? (u: {
              content: { type: "text"; text: string }[];
              details?: { truncation?: unknown; fullOutputPath?: string };
            }) => (onUpdate as (u: unknown) => void)(u)
          : undefined;
      // "For this Session" recall: an earlier "For this Session" approval
      // lives in the shared per-session store as a session prefix-policy
      // "allow" entry plus an exact-command marker (visible in /security
      // and /insecure-session, cleared on session shutdown). A full-raw-
      // command exact approval recalls before splitting or redirect
      // stripping, unless an individual segment has a stricter deny/ask
      // policy. Otherwise the command must split cleanly (no forbidden
      // operator, no empty segment — the same scan the gate runs, after
      // stripping the safe stderr redirects) AND every segment must be an
      // explicit "For this Session" approval (a session "allow" matching
      // that segment exactly for an approval-created entry; user prefixes
      // retain prefix matching). This keeps the escape channel no looser
      // than the bash gate: `X && <unapproved tail>` is two segments and the
      // unapproved <tail> fails, so it still prompts — and an allowlisted-
      // but-not-approved command also still prompts (only commands the user
      // approved "For this Session" recall). recallCoversSegment returns
      // false for deny/ask anyway, so those policies still prompt.
      // Reuse the bash gate's segment classification for every recall path:
      // python/typescript ask/deny policies must not be bypassed by an exact
      // approval, an ordinary session approval, or away/pass mode.
      let evaluateSessionRecall:
        (() => ReturnType<typeof evaluateBashGated>) | null = null;
      if (sessionId) {
        const views = loadSecurityViews(ctx.cwd, sessionId);
        const prefixPolicyFor = (segment: string): PrefixPolicyResult | null =>
          prefixPolicyForSources(segment, views.prefixSources);
        const exactSessionPrefixes = views.prefixSources.exactPrefixes;
        const sessionPrefixes = views.prefixSources.session;
        const sessionAllowPrefixes =
          sessionPrefixes && typeof sessionPrefixes !== "string"
            ? [...sessionPrefixes.entries]
                .filter(
                  ([prefix, policy]) =>
                    policy === "allow" && !exactSessionPrefixes?.has(prefix),
                )
                .map(([prefix]) => prefix)
            : [];
        const safePrefixes = [...getSafePrefixes(), ...sessionAllowPrefixes];
        const sandbox = effectiveSandbox(ctx.cwd, sessionId);
        // This evaluator is used only after a session recall (or away/pass
        // with dangerous=allow). The recall itself supplies dangerous-scope
        // approval; keep the python/typescript and prefix policies intact so
        // they can still downgrade or reject that approval.
        const recallPolicies = {
          ...sandbox.policies,
          dangerous: "allow",
        } as const;
        evaluateSessionRecall = () =>
          evaluateBashGated(
            command,
            safePrefixes,
            recallPolicies,
            ctx.cwd,
            prefixPolicyFor,
          );
        // The full raw command is the key used when "For this Session" is
        // chosen.  Recall that exact approval before splitting or stripping
        // redirects, so a chained command (or one ending in 2>&1) recalls its
        // own approval instead of looking up only its individual segments.
        let exactApprovalNeedsPrompt = false;
        const exactApproval = prefixPolicyFor(command);
        if (isExactSessionApproval(exactApproval)) {
          const exactScan = scanExactApprovalCommand(command);
          // Preserve a stricter policy attached to an individual segment.
          // Skip the ordinary segment recall below in that case: its raw
          // find form can otherwise match the full-command approval again.
          const hasStrictSegmentPolicy =
            exactScan.kind === "segments" &&
            exactScan.segments.some((segment) => {
              const policy = prefixPolicyFor(segment);
              return policy?.policy === "deny" || policy?.policy === "ask";
            });
          if (
            exactScan.kind !== "segments" ||
            exactScan.segments.length === 0 ||
            hasStrictSegmentPolicy
          ) {
            exactApprovalNeedsPrompt = true;
          } else {
            const decision = evaluateSessionRecall?.();
            if (decision?.kind === "allow") {
              markDangerousCall(sessionId, command, "auto-allowed");
              return executeApprovedBash(
                command,
                ctx.cwd,
                timeout,
                signal,
                ctx,
                onProgress,
              );
            }
            // An exact raw approval never overrides a stricter python/
            // typescript (or prefix) decision. Keep the normal confirmation
            // path; away mode will reject the same decision below.
            exactApprovalNeedsPrompt = true;
          }
        }
        const scan = exactApprovalNeedsPrompt
          ? null
          : scanBashSegmentsDetailed(stripSafeStderrRedirects(command));
        if (
          scan?.kind === "segments" &&
          scan.segments.every((segment) =>
            recallCoversSegment(segment, prefixPolicyFor),
          ) &&
          evaluateSessionRecall?.().kind === "allow"
        ) {
          // Session-recall auto-allow: flagged like any other dangerous-
          // scope invocation (the earlier "For this Session" approval is
          // what makes it run un-prompted).
          markDangerousCall(sessionId, command, "auto-allowed");
          return executeApprovedBash(
            command,
            ctx.cwd,
            timeout,
            signal,
            ctx,
            onProgress,
          );
        }
      }
      // /away: nobody can answer this select. A command the user already
      // approved "For this Session" ran above (recall precedes this check:
      // an explicit pre-departure approval stays approved). Otherwise
      // disable rejects outright; pass consults the EFFECTIVE policies through
      // the same bash-gate decision as recall — `allow` executes (flagged
      // auto-allowed), while python/typescript `ask`/`deny` (and any other
      // non-allow decision) reject because no confirmation can happen.
      const away = getAwayMode(sessionId);
      if (away !== null) {
        const sandbox = effectiveSandbox(ctx.cwd, sessionId);
        const decision = evaluateSessionRecall
          ? evaluateSessionRecall()
          : evaluateBashGated(
              command,
              getSafePrefixes(),
              sandbox.policies,
              ctx.cwd,
            );
        const policyAllow =
          away === "pass" &&
          sandbox.policies.dangerous === "allow" &&
          decision.kind === "allow";
        if (!policyAllow) {
          markDangerousCall(sessionId, command, "denied");
          return {
            content: [
              { type: "text", text: awayDangerousNote({ mode: away }) },
            ],
            details: {},
            isError: true,
          };
        }
        markDangerousCall(sessionId, command, "auto-allowed");
        return executeApprovedBash(
          command,
          ctx.cwd,
          timeout,
          signal,
          ctx,
          onProgress,
        );
      }
      // Publish that THIS call is now blocked on a human (the human-wait
      // marker, keyed by the in-flight toolCallId): the tool-timeout
      // extension re-arms its wall-clock timer on top of it, and the
      // concurrency extension releases the session slot for the duration —
      // the same user-wait treatment as ask_user. ALWAYS cleared in the
      // finally: a rejected/cancelled prompt must never leave a stale wait
      // behind.
      const waitId =
        toolCallId !== "" ? toolCallId : `dangerous-tool-${Date.now()}`;
      beginHumanWait(waitId);
      let choice: string | undefined;
      let permanent: PermanentApproval | null = null;
      try {
        // One approval language (same title as the gate's ask prompt, the
        // body is the command alone). "For this Session" stores an exact
        // command marker; "Permanently" opens the editable prefix/scope
        // modal and saves through the ordinary /allow settings writer.
        choice = await ctx.ui.select(
          `${DANGEROUS_PROMPT_TITLE}\n$ ${command}`,
          ["Yes", "For this Session", "Permanently", "No"],
        );
        if (choice === "Permanently")
          permanent = await promptPermanentApproval(ctx, command);
      } catch {
        choice = undefined; // a cancelled/rejected prompt fails closed
        permanent = null;
      } finally {
        endHumanWait(waitId);
      }
      const approved =
        choice === "Yes" ||
        choice === "For this Session" ||
        (choice === "Permanently" && permanent !== null);
      if (!approved) {
        markDangerousCall(sessionId, command, "denied");
        return {
          content: [
            {
              type: "text",
              text:
                choice === "Permanently"
                  ? "Permanent approval was cancelled; the command was NOT executed."
                  : "User denied execution of this command. Do not retry the same command; choose a different approach or ask the user how to proceed.",
            },
          ],
          details: {},
          isError: true,
        };
      }
      if (choice === "For this Session") {
        const { saved, exact } = saveExactSessionApproval(sessionId, command);
        if (saved)
          ctx.ui.notify(
            exact
              ? `Allowed for this session: "${command}" — the same exact command runs without re-approval until the session ends; additional arguments do not inherit this exact approval, and any existing ordinary word-boundary behavior or blanket policy is preserved (/security shows the entry)`
              : `Allowed for this session: "${command}" — the existing session prefix keeps its ordinary word-boundary behavior (/security shows the entry)`,
            "info",
          );
        else
          ctx.ui.notify(
            `"For this Session" could not be saved — the command ran this once, but the next run will re-prompt`,
            "warning",
          );
      }
      if (choice === "Permanently" && permanent) {
        const where = permanent.global
          ? "globally (all projects)"
          : "for this project";
        try {
          const saved = await allowBashPrefix(
            permanent.prefix,
            ctx.cwd,
            permanent.global,
          );
          if (saved.ok) {
            const savedTo = saved.path ? ` (saved to ${saved.path})` : "";
            ctx.ui.notify(
              saved.added
                ? `Allowed "${saved.prefix.trim()}" permanently ${where}${savedTo}.`
                : `"${saved.prefix.trim()}" is already allowed ${where}.`,
              "info",
            );
          } else {
            ctx.ui.notify(
              `Permanent prefix could not be saved — the command ran this once, but the next run will re-prompt: ${saved.error ?? "unknown error"}`,
              "warning",
            );
          }
        } catch (err) {
          ctx.ui.notify(
            `Permanent prefix could not be saved — the command ran this once, but the next run will re-prompt: ${err instanceof Error ? err.message : String(err)}`,
            "warning",
          );
        }
      }
      // The user sat at this prompt and chose to execute: an approval.
      markDangerousCall(sessionId, command, "approved");
      return executeApprovedBash(
        command,
        ctx.cwd,
        timeout,
        signal,
        ctx,
        onProgress,
      );
    },
  });
}
