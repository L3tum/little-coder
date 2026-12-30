/** Detached pipeline launch bookkeeping and command-context adapters. */

import { sessionDelegationDir } from "../_shared/delegation-log.js";
import {
  pipelineSessionKey,
  pipelineSessionMatches,
  type PipelineCtx,
} from "./pipeline.js";

/**
 * Per-session sidecar dir for pipeline run-state (the run ledger's
 * state.json marker + phase transcripts). Delegates to the shared
 * `sessionDelegationDir` (header.id → `delegationDir(id)`), the single
 * derivation every producer/consumer must use; undefined for in-memory
 * sessions (recording then degrades to ledger entries only). Kept as a named
 * seam so pipeline.ts stays decoupled from the session manager.
 */
export function ledgerDelegationDir(
  sessionManager?: { getHeader?: () => unknown } | null,
): string | undefined {
  return sessionDelegationDir(sessionManager);
}

/** The pipeline ctx: the command ctx plus the run-ledger sidecar dir and
 * the session's current name (so the ledger only names unnamed sessions —
 * a pipeline run must never clobber a user-assigned name). */
export function pipelineCtx(
  ctx: PipelineCtx,
  sessionManager?: {
    getHeader?: () => unknown;
    getSessionName?: () => string | undefined;
  } | null,
): PipelineCtx {
  let header: unknown;
  try {
    header = sessionManager?.getHeader?.();
  } catch {
    header = undefined;
  }
  const sessionId =
    header && typeof header === "object"
      ? (header as { id?: unknown }).id
      : undefined;
  let currentSessionName: string | undefined;
  try {
    currentSessionName = sessionManager?.getSessionName?.();
  } catch {
    currentSessionName = undefined;
  }
  return {
    ...ctx,
    sessionId:
      typeof sessionId === "string" && sessionId ? sessionId : ctx.sessionId,
    delegationDir: ledgerDelegationDir(sessionManager) ?? ctx.delegationDir,
    currentSessionName,
  };
}

/** Validate command-specific resume admission before a marker is claimed. */
export function pipelineResumeAdmissionError(
  command: string,
  commandArgs: string,
): string | undefined {
  if (command === "deep-plan" && !commandArgs) {
    return "This run predates resume support: its original prompt is not recorded in the ledger. Restart it with /deep-plan <prompt> instead.";
  }
  if (command === "review-focused" && !commandArgs) {
    return "This run predates resume support: its original focus is not recorded in the ledger. Restart it with /review <focus> instead.";
  }
  if (
    ![
      "deep-plan",
      "deslop",
      "review-focused",
      "review",
      "review-quick",
      "review-project",
      "readme",
    ].includes(command)
  ) {
    return `Cannot resume: unknown pipeline command “${command}”.`;
  }
  return undefined;
}

export function refuseResumeWhilePipelinePending(ctx: PipelineCtx): boolean {
  if (!hasPipelineRunPending()) return false;
  ctx.ui?.notify?.(
    `A pipeline is already running in this session${
      lastPipelineLaunchLabel ? ` (${lastPipelineLaunchLabel})` : ""
    } — use /pipeline-stop first.`,
    "warning",
  );
  return true;
}

// ---------------------------------------------------------------------------
// Background launch (command handlers RETURN; drivers keep running)
//
// pi's interactive main loop is strictly sequential: it awaits every
// submitted input through session.prompt(), and extension commands execute
// INSIDE prompt(). A command handler that awaits its whole pipeline
// therefore blocks the input loop for the run's lifetime (tens of minutes):
// keystrokes land in a queue the blocked loop never drains, so
// /pipeline-stop, /pipeline-resume, and even ordinary chat are unreachable
// until the run ends — which is exactly how a long review comes to look
// like a "crash" (the only escape left is killing the app, which leaves
// the run marker `running`, the session file unpersisted, and the user
// convinced the machinery exploded). The ralph loop solved this by arming
// and returning; pipelines now do the same: `launchPipeline` starts the
// driver DETACHED and the input loop stays free, so /pipeline-stop
// dispatches immediately (its design comment lives at its registration).
// ---------------------------------------------------------------------------

/** Label + in-flight bookkeeping for detached pipeline drivers. */
let pipelineRunsPending = 0;
let lastPipelineLaunchLabel = "";
const pipelineRunPromises = new Map<Promise<void>, string>();

/** True while a detached pipeline driver is in flight in this process. */
export function hasPipelineRunPending(): boolean {
  return pipelineRunsPending > 0;
}

/**
 * Resolves once every detached pipeline driver has settled. Command
 * handlers return IMMEDIATELY now (see above), so tests (and any caller
 * that needs "the run is finished") await this instead of the handler.
 */
export async function waitForPipelineRuns(sessionKey?: string): Promise<void> {
  const pending = () =>
    [...pipelineRunPromises].filter(
      ([, key]) =>
        sessionKey === undefined || pipelineSessionMatches(key, sessionKey),
    );
  while (pending().length > 0) {
    await Promise.allSettled(pending().map(([promise]) => promise));
  }
}

export function hasPipelineRunForSession(sessionKey: string): boolean {
  return [...pipelineRunPromises.values()].some((key) =>
    pipelineSessionMatches(key, sessionKey),
  );
}

/**
 * Start a pipeline driver detached from the command handler. One pipeline
 * at a time (the pre-detach design made concurrent launches impossible —
 * the loop was blocked — and phase fan-out already pressures the model
 * server hard enough): a second start is refused with a pointer to
 * /pipeline-stop. Drivers are never-rejecting by contract; the defensive
 * catch keeps a hypothetical throw from becoming an unhandled rejection
 * (which in Node takes the whole app down — the old "crashes at the end"
 * report has exactly this signature as its only surviving candidate).
 */
export function launchPipeline(
  ctx: PipelineCtx,
  label: string,
  start: () => Promise<void>,
): void {
  if (pipelineRunsPending > 0) {
    try {
      ctx.ui?.notify?.(
        `A pipeline is already running in this session${
          lastPipelineLaunchLabel ? ` (${lastPipelineLaunchLabel})` : ""
        } — use /pipeline-stop first.`,
        "warning",
      );
    } catch {
      /* a UI failure must not reject the command handler */
    }
    return;
  }
  let sessionKey = "global";
  try {
    sessionKey = pipelineSessionKey(ctx);
  } catch {
    // The process-local fallback in shutdown can still settle this run.
  }
  pipelineRunsPending++;
  lastPipelineLaunchLabel = label;
  let run: Promise<void>;
  try {
    // Normalize thenables as well as native promises; a malformed start
    // result must still settle the pending count instead of leaking it.
    run = Promise.resolve(start());
  } catch (err) {
    pipelineRunsPending--;
    if (lastPipelineLaunchLabel === label) lastPipelineLaunchLabel = "";
    try {
      ctx.ui?.notify?.(
        `Pipeline ${label} failed to start: ${err instanceof Error ? err.message : String(err)}`,
        "error",
      );
    } catch {
      /* notify must never throw from a backstop */
    }
    return;
  }
  const settle: Promise<void> = run
    .catch((err) => {
      try {
        ctx.ui?.notify?.(
          `Pipeline ${label} ended abnormally: ${err instanceof Error ? err.message : String(err)}`,
          "error",
        );
      } catch {
        /* notify must never throw from a backstop */
      }
    })
    .finally(() => {
      pipelineRunsPending--;
      if (lastPipelineLaunchLabel === label) lastPipelineLaunchLabel = "";
      pipelineRunPromises.delete(settle);
    });
  pipelineRunPromises.set(settle, sessionKey);
}
