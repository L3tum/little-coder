import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { resolve } from "node:path";
import {
  claimMarkerRun,
  claimedTargetIsComplete,
  findMarkerRunById,
  markOwnMarkersInterrupted,
  markerIsResumable,
  markerIsRetired,
  markerResumableRuns,
  readCompletedPhaseOutputs,
  readRunStateAt,
  readRunStateByRunId,
  resumableRunsInBranch,
} from "../_shared/delegation-log.js";
import { autoresearchModePrompt } from "../_shared/mode-prompts.js";
import {
  DELIVERY_RECOVERY,
  ensureDelivered,
  listActivePipelines,
  runDeepPlanPipeline,
  runDeslopPipeline,
  runQuickReviewPipeline,
  runReadmePipeline,
  runThemedReviewPipeline,
  pipelineSessionKey,
  stopActivePipelines,
  type DeslopScope,
  type PipelineCtx,
  type PipelineResumeState,
} from "./pipeline.js";
import { isSubagentProcess } from "../_shared/subagent-process.ts";
import {
  clearHandoffState,
  DEEP_PLAN_HANDOFF_RULE,
  DESLOP_HANDOFF_RULE,
  modeBeforeAgentStart,
  registerModeCommands,
  STATIC_DEEP_PLAN_PROMPT,
  STATIC_DESLOP_PROMPT,
  switchMode,
  switchModeAndDeliverReport,
} from "./mode-state.js";
export {
  DEEP_PLAN_APPROVAL_TRIGGERS,
  DEEP_PLAN_HANDOFF_REMINDER,
  DESLOP_HANDOFF_REMINDER,
} from "./mode-state.js";
export { DEEP_PLAN_HANDOFF_RULE, DESLOP_HANDOFF_RULE } from "./mode-state.js";
import {
  hasPipelineRunForSession,
  hasPipelineRunPending,
  launchPipeline,
  ledgerDelegationDir,
  pipelineCtx,
  pipelineResumeAdmissionError,
  refuseResumeWhilePipelinePending,
  waitForPipelineRuns,
} from "./pipeline-runtime.js";
export { hasPipelineRunPending, waitForPipelineRuns };

export default function (pi: ExtensionAPI) {
  if (typeof pi.on === "function") {
    pi.on("before_agent_start", modeBeforeAgentStart);
  }
  registerModeCommands(pi);

  pi.registerCommand("review", {
    description:
      "Run themed code review: an explore context pass (git history, relevant paths), then the 7 themed subagents (security, architecture, tests, bugs, performance, linting, ponytail) + one synthesis. Optional: a focus message every reviewer pays special attention to (e.g. /review memory leaks)",
    handler: async (args, ctx) => {
      if (isSubagentProcess()) {
        ctx.ui?.notify?.(
          "/review is interactive-only and is disabled in subagent mode.",
          "warning",
        );
        return;
      }

      // The optional focus (the former /review-focused) narrows every themed
      // reviewer and the synthesis to the caller's concern.
      const focus = args?.trim() || undefined;
      launchPipeline(ctx, "/review", () =>
        runThemedReviewPipeline(
          pi,
          pipelineCtx(ctx, ctx.sessionManager),
          "review",
          (prompt, reportText) =>
            switchModeAndDeliverReport(pi, ctx, "review", prompt, reportText),
          focus,
        ),
      );
    },
  });

  pi.registerCommand("review-quick", {
    description:
      "Quick review: run ONE built-in REVIEW subagent over the current changes (no themed fan-out, no synthesis) — the fast /review. Optional: a focus message the reviewer pays special attention to (e.g. /review-quick error handling)",
    handler: async (args, ctx) => {
      if (isSubagentProcess()) {
        ctx.ui?.notify?.(
          "/review-quick is interactive-only and is disabled in subagent mode.",
          "warning",
        );
        return;
      }

      // The optional focus narrows the single REVIEW subagent to the
      // caller's concern (the former /review-focused style).
      const focus = args?.trim() || undefined;
      launchPipeline(ctx, "/review-quick", () =>
        runQuickReviewPipeline(
          pi,
          pipelineCtx(ctx, ctx.sessionManager),
          (prompt, reportText) =>
            switchModeAndDeliverReport(
              pi,
              ctx,
              "review-quick",
              prompt,
              reportText,
            ),
          focus,
        ),
      );
    },
  });

  pi.registerCommand("review-project", {
    description:
      "Run themed project-wide code review across the entire codebase (not just changes): an explore context pass, then the 7 themed subagents + one synthesis",
    handler: async (_args, ctx) => {
      if (isSubagentProcess()) {
        ctx.ui?.notify?.(
          "/review-project is interactive-only and is disabled in subagent mode.",
          "warning",
        );
        return;
      }

      launchPipeline(ctx, "/review-project", () =>
        runThemedReviewPipeline(
          pi,
          pipelineCtx(ctx, ctx.sessionManager),
          "review-project",
          (prompt, reportText) =>
            switchModeAndDeliverReport(
              pi,
              ctx,
              "review-project",
              prompt,
              reportText,
            ),
        ),
      );
    },
  });

  pi.registerCommand("readme", {
    description:
      'Run the README pipeline: README-REVIEWER scans README.md for LLM-written pitfalls (verbose filler, "not X, it\'s Y" framing, unverified commands), then README-WRITER fixes the findings — or writes README.md from scratch when it is missing',
    handler: async (args, ctx) => {
      if (isSubagentProcess()) {
        ctx.ui?.notify?.(
          "/readme is interactive-only and is disabled in subagent mode.",
          "warning",
        );
        return;
      }
      if (args?.trim()) {
        ctx.ui?.notify?.("Usage: /readme (no arguments)", "warning");
        return;
      }
      // The /readme pipeline arms neither a mode nor a handoff, but an
      // ALREADY-armed deep-plan/deslop handoff would otherwise fire its
      // one-shot reminder on this pipeline's result-relay turn (injecting a
      // "spawn EXECUTION/DESLOPPIFY next" instruction into a turn whose only
      // job is relaying the README report) and spend the budget the genuine
      // plan-approval turn needs. Resetting at pipeline entry keeps the
      // documented invariant ("entering any pipeline/mode resets the state").
      clearHandoffState();
      launchPipeline(ctx, "/readme", () =>
        runReadmePipeline(pi, pipelineCtx(ctx, ctx.sessionManager)),
      );
    },
  });

  pi.registerCommand("deep-plan", {
    description:
      "Run the deep planning pipeline (research → draft → dual parallel review → final spec); after approval a fresh EXECUTION subagent implements it",
    handler: async (args, ctx) => {
      if (isSubagentProcess()) {
        ctx.ui?.notify?.(
          "/deep-plan is interactive-only and is disabled in subagent mode.",
          "warning",
        );
        return;
      }

      const prompt = args?.trim();
      if (!prompt) {
        ctx.ui?.notify?.(
          "Usage: /deep-plan <description of the change or feature to plan>",
          "warning",
        );
        return;
      }

      // The 4-phase pipeline (RESEARCH → COMPOSE DRAFT → dual parallel review
      // → COMPOSE FINAL), the plannotator plan-mode handshake, the spec-file
      // write, and the mode switch + follow-up handoff message all live in
      // runDeepPlanPipeline (./pipeline.js) — same programmatic, never-
      // rejecting contract as the themed review pipeline.
      launchPipeline(ctx, "/deep-plan", () =>
        runDeepPlanPipeline(pi, pipelineCtx(ctx, ctx.sessionManager), prompt, {
          modePrompt: STATIC_DEEP_PLAN_PROMPT,
          handoffRule: DEEP_PLAN_HANDOFF_RULE,
          switchMode: (prompt, armDeepPlan, switchOpts) =>
            switchMode(pi, ctx, "deep-plan", prompt, armDeepPlan, {
              assumeFresh: switchOpts?.assumeFresh,
              ensureDelivered: (p, c, text) =>
                ensureDelivered(
                  p,
                  c,
                  text,
                  "deep-plan mode message",
                  DELIVERY_RECOVERY.mode,
                ),
            }),
        }),
      );
    },
  });

  // /deslop and /deslop-project run the SAME deslop pipeline (REVIEW-SLOP
  // detect → PLAN fix plan → plan file → carrier + deslop mode); they differ
  // only in the scan scope threaded into Phase 1's task: the current
  // uncommitted changes vs the entire codebase. Interactive-only (subagent-
  // mode guard), mirroring /deep-plan.
  const registerDeslopCommand = (
    name: "deslop" | "deslop-project",
    scope: DeslopScope,
  ) =>
    pi.registerCommand(name, {
      description:
        scope === "project"
          ? "Run the deslop pipeline over the ENTIRE codebase (slop review → fix plan); after approval a fresh DESLOPPIFY subagent applies the behavior-preserving fix"
          : "Run the deslop pipeline over the current uncommitted changes (slop review → fix plan); after approval a fresh DESLOPPIFY subagent applies the behavior-preserving fix",
      handler: async (_args, ctx) => {
        if (isSubagentProcess()) {
          ctx.ui?.notify?.(
            `/${name} is interactive-only and is disabled in subagent mode.`,
            "warning",
          );
          return;
        }
        // The 2-phase pipeline (REVIEW-SLOP → PLAN), the plannotator plan-mode
        // handshake, the plan-file write, and the mode switch + follow-up
        // handoff message all live in runDeslopPipeline (./pipeline.js).
        launchPipeline(ctx, `/${name}`, () =>
          runDeslopPipeline(pi, pipelineCtx(ctx, ctx.sessionManager), scope, {
            modePrompt: STATIC_DESLOP_PROMPT,
            handoffRule: DESLOP_HANDOFF_RULE,
            switchMode: (prompt, armDeslop, switchOpts) =>
              switchMode(pi, ctx, "deslop", prompt, armDeslop, {
                assumeFresh: switchOpts?.assumeFresh,
                ensureDelivered: (p, c, text) =>
                  ensureDelivered(
                    p,
                    c,
                    text,
                    "deslop mode message",
                    DELIVERY_RECOVERY.mode,
                  ),
              }),
          }),
        );
      },
    });

  registerDeslopCommand("deslop", "changes");
  registerDeslopCommand("deslop-project", "project");

  // The pipelines run as background drivers DETACHED from their command
  // handlers (see launchPipeline), so pi's input loop stays free while a run
  // is in flight and this command dispatches immediately — that is what
  // makes the documented off-switch actually reachable (a handler that
  // awaited its pipeline blocked the loop, so /pipeline-stop could never
  // run while it was needed — same lesson /ralph-stop learned). It aborts
  // each active run's controller: in-flight phase children are
  // SIGTERM→SIGKILLed through the controller chain, queued phases stop
  // spawning, and the driver unwinds to its stop path — finalizing the
  // ledger so /pipeline-resume continues the run later.
  pi.registerCommand("pipeline-stop", {
    description:
      "Stop active pipeline runs in this session (/review, /deep-plan, /deslop, /readme, …); completed phases stay resumable via /pipeline-resume",
    handler: async (_args, ctx) => {
      if (isSubagentProcess()) {
        ctx.ui?.notify?.(
          "/pipeline-stop is interactive-only and is disabled in subagent mode.",
          "warning",
        );
        return;
      }
      const sessionKey = pipelineSessionKey(ctx);
      const active = listActivePipelines(sessionKey);
      if (active.length === 0) {
        ctx.ui?.notify?.("No pipeline is running in this session.", "info");
        return;
      }
      const stopped = stopActivePipelines(undefined, sessionKey);
      if (stopped.length === 0) {
        // Everything active was already aborting (watchdog/host cancel).
        ctx.ui?.notify?.(
          `Active pipeline(s) are already stopping: ${active
            .map((p) => p.label)
            .join(", ")}`,
          "info",
        );
        return;
      }
      ctx.ui?.notify?.(
        `Stopping ${stopped.length} pipeline run(s): ${stopped
          .map((p) => p.label)
          .join(
            ", ",
          )} — in-flight phases are being killed; completed phases are preserved for /pipeline-resume.`,
        "info",
      );
    },
  });

  pi.registerCommand("pipeline-resume", {
    description:
      "Resume an interrupted or failed pipeline run, reusing its completed phases (no args: list resumable runs — this session's ledger plus this project's saved run markers)",
    handler: async (args, ctx) => {
      if (isSubagentProcess()) {
        ctx.ui?.notify?.(
          "/pipeline-resume is interactive-only and is disabled in subagent mode.",
          "warning",
        );
        return;
      }

      const arg = args?.trim();
      const dir = ledgerDelegationDir(ctx.sessionManager);
      const branch =
        (
          ctx.sessionManager as
            { getBranch?: () => unknown[] } | null | undefined
        )?.getBranch?.() ?? [];
      const runs = resumableRunsInBranch(branch).filter((run) => {
        if (!dir) return true;
        try {
          const marker = readRunStateByRunId(dir, run.runId);
          return !marker || !markerIsRetired(marker);
        } catch {
          return true;
        }
      });
      // Marker fallback: runs of THIS project that survive only on disk. A
      // run whose session died before the first assistant message has NO
      // session file (pi writes it lazily), so its ledger is gone while the
      // durable marker + phase sidecars survive — the ledger-only scan above
      // cannot see it, which made every fresh-session crash unresumable
      // (the warning told the user to resume a run that "did not exist").
      // Newest first; ids already listed from the ledger are not duplicated.
      const markerRuns = markerResumableRuns(
        ctx.cwd ?? process.cwd(),
        undefined,
        undefined,
        new Set(runs.map((r) => r.runId)),
      );

      // No args: list the resumable runs (ledger first, then markers).
      if (!arg) {
        if (runs.length === 0 && markerRuns.length === 0) {
          ctx.ui?.notify?.(
            "No resumable pipeline runs in this session's ledger or this project's saved run markers (interrupted or failed runs with preserved phases).",
            "info",
          );
          return;
        }
        const lines = runs.map((r) => {
          const label = r.label ? ` “${r.label}”` : "";
          return `${r.runId} — ${r.command}${label}, ${r.outcome}, last phase: ${r.lastPhase}`;
        });
        for (const m of markerRuns) {
          const label = m.state.prompt ? ` “${m.state.prompt}”` : "";
          const outcome =
            m.state.status === "failed" ? "failed" : "interrupted";
          const lastPhase =
            m.state.phase && m.state.phase !== "start"
              ? `last phase: ${m.state.phase}`
              : "no phase completed";
          lines.push(
            `${m.runId} — ${m.state.command}${label}, ${outcome}, ${lastPhase} (older session of this project — resuming claims its preserved outputs)`,
          );
        }
        ctx.ui?.notify?.(
          `Resumable pipeline runs:\n${lines.join("\n")}\nUse /pipeline-resume <runId> to continue one (completed phases are reused, the rest is re-run).`,
          "info",
        );
        return;
      }

      // Admission is checked before any marker claim. A refused resume must
      // not move a marker into this session and then discover that another
      // detached pipeline is still running.
      if (refuseResumeWhilePipelinePending(ctx)) return;

      // Rebuild the resume state: the ORIGINAL run identity + the completed
      // phases' preserved outputs (phase label -> text). Pre-resume runs
      // lack commandArgs in the ledger — deep-plan / focused review cannot
      // faithfully resume them (their argument is gone from the ledger), so
      // those are pointed at a fresh restart instead.
      let command: string;
      let state: PipelineResumeState;
      const run = runs.find((r) => r.runId === arg);
      if (run) {
        command = run.command;
        if (dir) {
          const marker = readRunStateByRunId(dir, run.runId);
          state = {
            runId: run.runId,
            label: run.label ?? marker?.prompt ?? run.command,
            commandArgs: run.commandArgs ?? marker?.commandArgs ?? "",
            saved: readCompletedPhaseOutputs(dir, run.runId),
          };
        } else {
          // In-memory session: nothing was persisted (no sidecar), so a resume
          // cannot reuse any phase — it re-runs everything under the same runId.
          ctx.ui?.notify?.(
            "No sidecar outputs for this run (in-memory session) — the resume re-runs every phase under the same run.",
            "warning",
          );
          state = {
            runId: run.runId,
            label: run.label ?? run.command,
            commandArgs: run.commandArgs ?? "",
            saved: new Map(),
          };
        }
      } else {
        // ---- Marker path: a run this session's ledger never saw ----
        const m = findMarkerRunById(arg);
        if (!m) {
          ctx.ui?.notify?.(
            `No resumable run with id “${arg}” in this session's ledger or in any saved run marker. Use /pipeline-resume (no args) to list everything resumable in this project.`,
            "warning",
          );
          return;
        }
        if (m.state.command === "workflow") {
          ctx.ui?.notify?.(
            `Run ${arg} is a WORKFLOW run — resume it with /workflow-resume ${arg}.`,
            "warning",
          );
          return;
        }
        if (
          typeof m.state.cwd !== "string" ||
          resolve(m.state.cwd) !== resolve(ctx.cwd ?? process.cwd())
        ) {
          ctx.ui?.notify?.(
            `Run ${arg} belongs to the project “${typeof m.state.cwd === "string" ? m.state.cwd : "(unknown)"}” — open a session there and run /pipeline-resume ${arg} to continue it.`,
            "warning",
          );
          return;
        }
        if (!markerIsResumable(m.state)) {
          ctx.ui?.notify?.(
            m.state.status === "running"
              ? `Run ${arg} is still recorded as running (owner pid ${m.state.pid ?? "?"}) — stop it with /pipeline-stop in the session that runs it before resuming.`
              : `Run ${arg} already terminated (status ${m.state.status}) — nothing to resume; start fresh with the matching /command.`,
            "warning",
          );
          return;
        }
        const admissionError = pipelineResumeAdmissionError(
          m.state.command,
          m.state.commandArgs ?? "",
        );
        if (admissionError) {
          ctx.ui?.notify?.(admissionError, "warning");
          return;
        }
        if (!dir) {
          ctx.ui?.notify?.(
            "No sidecar dir for this session (in-memory) — the resume cannot claim the marker's outputs; it re-runs every phase.",
            "warning",
          );
          state = {
            runId: m.runId,
            label: m.state.prompt || m.state.command,
            commandArgs: m.state.commandArgs ?? "",
            saved: new Map(),
          };
        } else {
          const claimed = claimMarkerRun(m, dir);
          let marker = claimed ? readRunStateByRunId(dir, m.runId) : undefined;
          if (!claimed) {
            // A prior successful claim may be retried, but only when its
            // target and the retired source describe the SAME claim. Never
            // accept an arbitrary stale/partial target through `claim || read`.
            const candidate = readRunStateByRunId(dir, m.runId);
            const source = readRunStateAt(m.sessionDir, m.dirName);
            if (
              candidate &&
              source &&
              markerIsRetired(source) &&
              candidate.runId === m.runId &&
              claimedTargetIsComplete(m, dir, candidate)
            ) {
              marker = candidate;
            }
          }
          if (!marker) {
            ctx.ui?.notify?.(
              `Could not claim run ${arg} for this session (the marker dir is unwritable or the target is incomplete?) — resume it from the session that ran it, or start fresh.`,
              "warning",
            );
            return;
          }
          state = {
            runId: m.runId,
            label: marker.prompt || m.state.command,
            commandArgs: marker.commandArgs ?? "",
            saved: readCompletedPhaseOutputs(dir, m.runId),
          };
        }
        command = m.state.command;
        ctx.ui?.notify?.(
          `Claimed run ${arg} from session ${m.sessionId} into this session — its completed phases are now resumable here.`,
          "info",
        );
      }
      const admissionError = pipelineResumeAdmissionError(
        command,
        state.commandArgs,
      );
      if (admissionError) {
        ctx.ui?.notify?.(admissionError, "warning");
        return;
      }
      if (state.saved.size > 0) {
        ctx.ui?.notify?.(
          `Resuming ${command} ${state.runId}: reusing ${state.saved.size} completed phase${state.saved.size === 1 ? "" : "s"}.`,
          "info",
        );
      }

      const pctx = pipelineCtx(ctx, ctx.sessionManager);
      const switchToReviewMode =
        (modeName: string) => (prompt: string, reportText: string) =>
          switchModeAndDeliverReport(pi, ctx, modeName, prompt, reportText);
      switch (command) {
        case "deep-plan":
          if (!state.commandArgs) {
            ctx.ui?.notify?.(
              "This run predates resume support: its original prompt is not recorded in the ledger. Restart it with /deep-plan <prompt> instead.",
              "warning",
            );
            return;
          }
          launchPipeline(ctx, "/pipeline-resume deep-plan", () =>
            runDeepPlanPipeline(
              pi,
              pctx,
              state.commandArgs,
              {
                modePrompt: STATIC_DEEP_PLAN_PROMPT,
                handoffRule: DEEP_PLAN_HANDOFF_RULE,
                switchMode: (prompt, armDeepPlan, switchOpts) =>
                  switchMode(pi, ctx, "deep-plan", prompt, armDeepPlan, {
                    assumeFresh: switchOpts?.assumeFresh,
                    ensureDelivered: (p, c, text) =>
                      ensureDelivered(
                        p,
                        c,
                        text,
                        "deep-plan mode message",
                        DELIVERY_RECOVERY.mode,
                      ),
                  }),
              },
              state,
            ),
          );
          return;
        case "deslop":
          // The scope is recorded as the run's commandArgs ("changes" or
          // "project"); an unknown/missing value fails safe to the
          // change-scoped run.
          const scope: DeslopScope =
            state.commandArgs === "project" ? "project" : "changes";
          launchPipeline(ctx, "/pipeline-resume deslop", () =>
            runDeslopPipeline(
              pi,
              pctx,
              scope,
              {
                modePrompt: STATIC_DESLOP_PROMPT,
                handoffRule: DESLOP_HANDOFF_RULE,
                switchMode: (prompt, armDeslop, switchOpts) =>
                  switchMode(pi, ctx, "deslop", prompt, armDeslop, {
                    assumeFresh: switchOpts?.assumeFresh,
                    ensureDelivered: (p, c, text) =>
                      ensureDelivered(
                        p,
                        c,
                        text,
                        "deslop mode message",
                        DELIVERY_RECOVERY.mode,
                      ),
                  }),
              },
              state,
            ),
          );
          return;
        case "review-focused":
          // Legacy ledger runs of the removed /review-focused command (merged
          // into /review with an optional focus): the SAME change-scoped
          // themed pipeline, narrowed to the original focus (threaded into
          // every reviewer + synthesis). A focused run of the merged command
          // is recorded under "review" with commandArgs = focus instead.
          if (!state.commandArgs) {
            ctx.ui?.notify?.(
              "This run predates resume support: its original focus is not recorded in the ledger. Restart it with /review <focus> instead.",
              "warning",
            );
            return;
          }
          launchPipeline(ctx, "/pipeline-resume review", () =>
            runThemedReviewPipeline(
              pi,
              pctx,
              "review",
              switchToReviewMode("review"),
              state.commandArgs,
              state,
            ),
          );
          return;
        case "review":
          // The focus, when the run was focused (/review <focus>), is the
          // run's commandArgs — it re-enters every themed reviewer and the
          // synthesis exactly as in the original run.
          launchPipeline(ctx, "/pipeline-resume review", () =>
            runThemedReviewPipeline(
              pi,
              pctx,
              "review",
              switchToReviewMode("review"),
              state.commandArgs || undefined,
              state,
            ),
          );
          return;
        case "review-quick":
          // Single-phase run: a completed REVIEW phase means the run already
          // delivered its report, so a resume re-runs at most the one phase.
          // The focus, when the run was focused, is the run's commandArgs.
          launchPipeline(ctx, "/pipeline-resume review-quick", () =>
            runQuickReviewPipeline(
              pi,
              pctx,
              switchToReviewMode("review-quick"),
              state.commandArgs || undefined,
              state,
            ),
          );
          return;
        case "review-project":
          launchPipeline(ctx, "/pipeline-resume review-project", () =>
            runThemedReviewPipeline(
              pi,
              pctx,
              "review-project",
              switchToReviewMode("review-project"),
              undefined,
              state,
            ),
          );
          return;
        case "readme":
          // No command arguments. A saved WRITER phase (the LAST phase of
          // both paths) is a redelivery; a saved REVIEW phase reuses the
          // review; the writer is re-run when absent.
          // Same handoff-reset contract as the direct /readme handler: an
          // armed deep-plan/deslop reminder must not fire on this resume's
          // result-relay turn.
          clearHandoffState();
          launchPipeline(ctx, "/pipeline-resume readme", () =>
            runReadmePipeline(pi, pctx, state),
          );
          return;
        default:
          ctx.ui?.notify?.(
            `Cannot resume: unknown pipeline command “${command}”.`,
            "warning",
          );
      }
    },
  });

  // Graceful exits (Ctrl+C twice, /quit, window close/SIGHUP) and session
  // replacement (/new, /switchSession, /reload) emit session_shutdown right
  // before the runtime (or the process) goes away. A detached driver cannot
  // survive either — its command ctx goes stale and the process is leaving —
  // so stop its children deterministically (instead of leaving them to die
  // from stdin EOF whenever) and finalize the markers THIS process owns:
  // an ordinary quit must not look like a crash on next start (orphan
  // warning + "running" marker). The runs stay resumable either way: the
  // marker fallback accepts "failed" markers too.
  pi.on("session_shutdown", async (_event, sctx) => {
    if (isSubagentProcess()) return;
    const shutdownCtx = sctx as PipelineCtx;
    let sessionKey = "global";
    try {
      sessionKey = pipelineSessionKey(shutdownCtx);
    } catch {
      // A malformed/stale context still gets the process-local fallback
      // below; shutdown must never reject before aborting its children.
    }
    // A session_shutdown ctx can outlive its session manager (notably on
    // /new, /switchSession and /reload). In that case there is no reliable
    // session key to scope the in-memory registry, even though the detached
    // launches still have their original keys. Fall back to all work in this
    // process rather than leaving a hung driver and a running marker behind.
    let headerUsable: boolean;
    try {
      const header = shutdownCtx?.sessionManager?.getHeader?.();
      headerUsable = Boolean(
        header &&
        typeof header === "object" &&
        typeof (header as { id?: unknown }).id === "string" &&
        (header as { id?: unknown }).id,
      );
    } catch {
      headerUsable = false;
    }
    const hasMatchingPipeline =
      hasPipelineRunForSession(sessionKey) ||
      listActivePipelines(sessionKey).length > 0;
    const processPipelineWork =
      hasPipelineRunPending() || listActivePipelines().length > 0;
    const fallbackToProcess =
      processPipelineWork &&
      (sessionKey === "global" || (!headerUsable && !hasMatchingPipeline));
    try {
      stopActivePipelines(
        undefined,
        fallbackToProcess ? undefined : sessionKey,
      );
    } catch {
      /* best effort — the runtime is going away anyway */
    }
    try {
      markOwnMarkersInterrupted(
        ledgerDelegationDir(
          shutdownCtx?.sessionManager as
            { getHeader?: () => unknown } | null | undefined,
        ) ?? shutdownCtx?.delegationDir,
      );
    } catch {
      /* best effort */
    }
    // Let the affected detached drivers unwind and persist their terminal
    // markers. With a stale ctx the affected set is the whole process; with a
    // valid session, other sessions' drivers are deliberately not awaited.
    try {
      await waitForPipelineRuns(fallbackToProcess ? undefined : sessionKey);
    } catch {
      /* best effort during shutdown */
    }
  });

  pi.registerCommand("autoresearch", {
    description: "Enter autoresearch mode",
    handler: async (_args, ctx) => {
      await switchMode(pi, ctx, "autoresearch", autoresearchModePrompt());
    },
  });
}
