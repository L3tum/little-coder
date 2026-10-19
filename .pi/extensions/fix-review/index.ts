import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isSubagentProcess } from "../_shared/subagent-process.js";
import { completedRunsInBranch } from "../_shared/delegation-log.js";

/**
 * The instruction `/fix-review` delivers to the main agent as a user message.
 * The review report (from /review, /review-quick, or /review-project) is
 * already in the session transcript — delivered as a data-fenced follow-up
 * user message — so the instruction only has to point at it and set the
 * working contract: highest severity first, delegate self-contained fixes to
 * subagents (EXECUTION is the implementation specialist), verify with the
 * repo's standard checks, and end with a summary.
 */
export const FIX_REVIEW_INSTRUCTION =
  "Please go through the review and address the issues using subagents where appropriate.\n\n" +
  "The review is the most recent review report in this session (delivered as a " +
  "user message by /review, /review-quick, or /review-project). Work through " +
  "its findings, highest severity first, and fix each one in the code. Where a " +
  "fix is self-contained (isolated files or modules, independent findings), " +
  "delegate it to a subagent instead of doing everything in the main session " +
  "— e.g. spawn an EXECUTION subagent with a precise task — and run independent " +
  "fixes in parallel where possible. Verify with the repo's standard checks " +
  "(e.g. npm run typecheck, npx vitest run, npm run lint, as applicable) and " +
  "end with a summary: findings fixed, findings skipped (and why), checks run " +
  "and their results.";

// The run-ledger command names of the pipelines that deliver a review report:
// the themed change-scoped review (focused runs record under "review" with
// the focus as commandArgs), the themed project-wide review, the quick
// review, and the legacy /review-focused command (removed; completed runs of
// it may still sit in older sessions and did deliver a report).
const REVIEW_REPORT_COMMANDS = new Set([
  "review",
  "review-project",
  "review-quick",
  "review-focused",
]);

/**
 * True when a review pipeline run COMPLETED in this session's branch — the
 * run ledger (`pipeline:run-state` entries, recorded in the session itself)
 * is the detection signal: a completed run is exactly one that delivered
 * its report. The ledger beats scanning the transcript for the report text
 * — `type: "custom"` ledger entries are exempt from the compaction payload
 * prune (only `message`/`custom_message` payloads are emptied), so the check
 * still finds a review that an early-session compaction summarized out of
 * the model's context. Workflow runs are excluded by completedRunsInBranch
 * (a user workflow named "review" must not count as a pipeline report).
 */
function hasCompletedReview(
  sessionManager?: { getBranch?: () => unknown[] } | null,
): boolean {
  const branch = sessionManager?.getBranch?.() ?? [];
  return completedRunsInBranch(branch).some((r) =>
    REVIEW_REPORT_COMMANDS.has(r.command),
  );
}

export default function (pi: ExtensionAPI) {
  pi.registerCommand("fix-review", {
    description:
      "Go through the most recent review report in this session and address its issues, using subagents where appropriate",
    handler: async (_args, ctx) => {
      if (isSubagentProcess()) {
        ctx.ui?.notify?.(
          "/fix-review is interactive-only and is disabled in subagent mode.",
          "warning",
        );
        return;
      }
      // Preflight: without a completed review run the instruction would
      // point at a report that does not exist — a confabulated "review" is a
      // realistic risk on the small local models this targets, so warn
      // instead of spending the turn.
      if (!hasCompletedReview(ctx.sessionManager)) {
        ctx.ui?.notify?.(
          "No completed review report found in this session — run /review, /review-quick, or /review-project first.",
          "warning",
        );
        return;
      }
      // A plain user message — the report is already in the transcript, so
      // nothing pipeline-like is needed here. deliverAs: "followUp" works
      // whether the agent is idle (triggers a new turn) or already
      // streaming (queued for after the current turn) — without it pi throws
      // "Agent is already processing" mid-stream.
      pi.sendUserMessage(FIX_REVIEW_INSTRUCTION, { deliverAs: "followUp" });
    },
  });
}
