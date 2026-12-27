// Human-readable recovery notices for interrupted pipeline and workflow runs.
// This module is pure message construction; persistence and marker discovery
// live in their respective focused modules.

// ---------------------------------------------------------------------------
// Pipeline recovery message (the "what do I do now" notice)
// ---------------------------------------------------------------------------

/** Facts a recovery notice needs (the in-session and on-restart sites). */
interface PipelineRecoveryFacts {
  /** Ledger command: "deep-plan" | "review" | "review-quick" | "review-project" | "workflow" (legacy ledger runs of the removed /review-focused command may still say "review-focused"). */
  command: string;
  /** Display label: the deep-plan prompt preview / focused-review label ("focused themed code review on: ...") / "themed code review" / "quick code review". */
  label?: string;
  runId: string;
  /** Last phase reached: "start" (nothing completed) or a phase label. */
  lastPhase?: string;
  /** Absolute sidecar run dir (`<delegations>/<session>/<runId>`); undefined for in-memory sessions (nothing persisted). */
  runDir?: string;
  /** How the run stopped: a phase failure (default) or cancel/abort/crash. */
  kind?: "failed" | "interrupted";
  /** The failure reason (phase error / abort reason) — shown verbatim. */
  reason?: string;
  /** Completed phase count (in-session notices know it; restart notices omit it). */
  completed?: number;
  /** Total phase count for this command. */
  total?: number;
  /** Full original command argument — the restart-from-scratch hint (previewed). */
  commandArgs?: string;
  /** Orphan runs only: the session dir name the run belongs to (open that session to resume). */
  sessionHint?: string;
}

/** Max chars of the original argument shown in the restart-from-scratch hint. */
const RECOVERY_ARGS_PREVIEW_MAX = 60;

/**
 * The exact command that restarts the pipeline from scratch (fresh run, no
 * carry-over): argument-less commands restart bare; deep-plan / focused
 * review embed the original argument (previewed — a truncated preview is
 * still recognizable, and the primary recovery path is the resume, which
 * never needs the argument typed); deslop maps its recorded scope
 * ("changes" | "project") back to the command that reproduces it. Runs
 * recorded before resume support lack the argument — the placeholder says
 * to re-enter it.
 */
export function freshRestartCommand(
  command: string,
  commandArgs?: string,
): string {
  const arg = (commandArgs ?? "").trim();
  // The former /review-focused command was merged into /review with an
  // optional focus: legacy ledger runs of it restart with the merged form.
  const restart = command === "review-focused" ? "review" : command;
  // deep-plan's prompt and (legacy) review-focused's focus are REQUIRED
  // arguments; /review and /review-quick take the focus OPTIONALLY. Embed
  // the recorded argument (previewed — a truncated preview is still
  // recognizable, and the primary recovery path is the resume, which never
  // needs the argument typed); a run recorded before resume support (no
  // argument) gets a placeholder instead. Runs whose command takes no
  // argument restart bare.
  if (
    command === "deep-plan" ||
    command === "review-focused" ||
    ((command === "review" || command === "review-quick") && arg)
  ) {
    if (!arg)
      return `/${restart} <${command === "deep-plan" ? "prompt" : "focus"}>`;
    const preview =
      arg.length <= RECOVERY_ARGS_PREVIEW_MAX
        ? arg
        : arg.slice(0, RECOVERY_ARGS_PREVIEW_MAX) + "…";
    return `/${restart} "${preview}"`;
  }
  // The deslop scope is recorded in commandArgs; map it back to the command
  // that reproduces it (an unknown/missing value fails safe to the
  // change-scoped run, like the /pipeline-resume handler).
  if (command === "deslop") {
    return commandArgs === "project" ? "/deslop-project" : "/deslop";
  }
  // A workflow run re-runs from scratch by name (the recorded name is
  // commandArgs — a /workflow-resume <runId> that reuses the completed
  // nodes is the better path when node outputs were persisted).
  if (command === "workflow") {
    const name = (commandArgs ?? "").trim();
    return name ? `/workflow ${name}` : "/workflows";
  }
  return `/${command}`;
}

function recoveryDisplay(command: string, label?: string): string {
  switch (command) {
    case "deep-plan":
      return label ? `Deep plan "${label}"` : "Deep plan";
    case "review-focused":
      // Legacy: the removed /review-focused command (merged into /review
      // <focus>); old ledger runs still display with the former label.
      return label
        ? `Focused themed review on: "${label}"`
        : "Focused themed review";
    case "review-project":
      return "Project-wide themed review";
    case "review-quick":
      // A focused /review-quick run records label "focused quick code
      // review on: ..." — show it (a bare run's label is "quick code
      // review", indistinguishable from the fallback).
      return label?.startsWith("focused") ? label : "Quick code review";
    case "review":
      // A focused /review run records label "focused themed code review
      // on: ..." — show it (a bare run's label is "themed code review",
      // indistinguishable from the fallback).
      return label?.startsWith("focused") ? label : "Themed code review";
    case "workflow":
      return label ? `Workflow "${label}"` : "Workflow";
    default:
      return label ? `${command} "${label}"` : command;
  }
}

/**
 * The recovery TAIL: the "what do I do now" lines every pipeline failure
 * notice carries — how to RESUME the same run reusing the done phases
 * (`/pipeline-resume <runId>`), where the done outputs are preserved, and
 * how to restart from scratch (the exact command with the original
 * argument). The in-session failure notices (mode-commands/pipeline.ts)
 * build their own first line (phase + reason, matching the pre-resume
 * wording) and append these; the on-restart notices (delegation-log
 * extension) use pipelineRecoveryMessage, which adds the first line.
 *
 * In-memory sessions (no `runDir`) cannot be resumed — the lines say so
 * instead of pointing at a dir that does not exist.
 */
export function pipelineRecoveryTail(f: PipelineRecoveryFacts): string[] {
  const lines: string[] = [];
  // WORKFLOW runs resume per-NODE (a /workflow-resume reuses every
  // completed node's persisted output and re-runs the rest); the re-run
  // from scratch stays the fallback when nothing was persisted. No
  // /pipeline-resume hint, no "done outputs preserved" line (that wording
  // is the phase-resume map's, not the node-seed's).
  if (f.command === "workflow") {
    if (f.runDir) {
      lines.push(
        `Resume where it left off: ${f.sessionHint ? "open that session, then " : ""}/workflow-resume ${f.runId} (reuses the completed nodes, re-runs the rest).`,
      );
    }
    lines.push(
      `Re-run from scratch: ${freshRestartCommand("workflow", f.commandArgs)}`,
    );
    return lines;
  }
  if (f.runDir) {
    // Marker-claim resume (markerResumableRuns + claimMarkerRun) makes
    // /pipeline-resume work from ANY session of the run's project, so the
    // old "open that session, then" advice is dropped: it was unactionable
    // whenever the crash never persisted the session file (pi writes it
    // lazily, on the first assistant message — a mid-run crash produced
    // none, so there was no session to open).
    lines.push(
      `Resume where it left off: /pipeline-resume ${f.runId} (reuses the done phases, re-runs the rest${
        f.sessionHint ? "; works from any session of this project" : ""
      }).`,
    );
    const count =
      typeof f.completed === "number" && typeof f.total === "number"
        ? ` (${f.completed}/${f.total} phases)`
        : "";
    lines.push(`Done outputs preserved at ${f.runDir}${count}.`);
  } else {
    lines.push(
      "No sidecar outputs were recorded for this run (in-memory session) — it cannot be resumed.",
    );
  }
  if (f.command) {
    lines.push(
      `Restart from scratch: ${freshRestartCommand(f.command, f.commandArgs)}`,
    );
  }
  return lines;
}

/**
 * The full on-restart interruption notice: a first line describing what
 * happened (phase reached, any reason, orphan/session context) plus the
 * recovery tail (see pipelineRecoveryTail). This is the message the
 * delegation-log extension prints when a session (re)starts and a pipeline
 * run in it has no terminal ledger entry.
 */
export function pipelineRecoveryMessage(f: PipelineRecoveryFacts): string {
  const display = recoveryDisplay(f.command, f.label);
  const phase =
    f.lastPhase && f.lastPhase !== "start" && f.lastPhase !== "startup"
      ? f.lastPhase
      : undefined;
  const reason = f.reason ? `: ${f.reason}` : "";
  let phrase: string;
  if (f.kind === "failed") {
    phrase = phase
      ? `${phase} phase failed${reason}`
      : `could not start${reason}`;
  } else {
    phrase = phase
      ? `was interrupted after ${phase}${reason ? ` (${reason})` : ""}`
      : `was interrupted before any phase completed${
          reason ? ` (${reason})` : ""
        }`;
  }
  if (f.sessionHint) phrase += ` (session ${f.sessionHint})`;
  const firstLine = `${f.sessionHint ? "Orphaned " : ""}${display} ${phrase}.`;
  return [firstLine, ...pipelineRecoveryTail(f)].join("\n");
}
