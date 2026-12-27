// In-branch ledger scanning for interrupted, resumable, completed, and
// workflow runs. The scan is deliberately tolerant of malformed entries.

import {
  CUSTOM_TYPE_RUN_STATE,
  CUSTOM_TYPE_WORKFLOW_RUN_STATE,
  type RunStateEntryData,
} from "./delegation-log-entries.ts";
import { readPhaseOutput } from "./delegation-log-phases.ts";
import { readRunStateByRunId } from "./delegation-log-state.ts";

// ---------------------------------------------------------------------------
// In-branch ledger scan
// ---------------------------------------------------------------------------

/** A pipeline run whose ledger shows start-but-no-end (interrupted). */
interface InterruptedRun {
  runId: string;
  command: string;
  /** Last phase label recorded for the run (for "after phase X"). */
  lastPhase: string;
  /** Display label from the run's start entry (prompt preview, …). */
  label?: string;
  /** Full original command argument from the run's start entry (restart hint). */
  commandArgs?: string;
}

/**
 * A pipeline run that /pipeline-resume can continue. The two resumable
 * shapes: "interrupted" — start but no terminal end entry (a hard crash /
 * kill / quit mid-flight); "failed" — a terminal end entry with status
 * "failed" (a graceful phase failure). Both keep their completed phase
 * outputs in the sidecar, so a resume re-runs only what is missing.
 * Completed runs (end "ok") are NOT resumable — nothing is left to do.
 */
interface ResumableRun {
  runId: string;
  command: string;
  /** Display label from the run's start entry (prompt preview, …). */
  label?: string;
  /** Full original command argument from the run's start entry. */
  commandArgs?: string;
  /** Last phase label recorded for the run (for "after phase X"). */
  lastPhase: string;
  outcome: "interrupted" | "failed";
}

interface BranchRunInfo {
  runId: string;
  command: string;
  label?: string;
  commandArgs?: string;
  lastPhase: string;
  /**
   * True when the run is a WORKFLOW run (`workflow:run-state` entries) rather
   * than a built-in pipeline run (`pipeline:run-state`). The two families
   * resume through different commands: pipelines via /pipeline-resume
   * (resumableRunsInBranch filters workflows OUT), workflows via
   * /workflow-resume (resumableWorkflowRunsInBranch); interruptedRunsInBranch
   * keeps both. Determined from the run's first run-state entry's customType.
   */
  isWorkflow: boolean;
  /**
   * The status of the run's LAST entry when it is a terminal end entry —
   * last-entry-wins: a /pipeline-resume attempt appends a `resume` entry
   * AFTER a previous `end` entry, which reopens the run; while that attempt
   * is in flight (or after it crashes) the run is interrupted again, and a
   * resumed run that completes ends with its new `end` entry.
   */
  terminalStatus?: "ok" | "failed" | "rejected";
}

interface BranchEntryLike {
  type?: unknown;
  customType?: unknown;
  data?: unknown;
}

/**
 * The data + kind of a run-state ledger entry, for BOTH run-state types
 * (`pipeline:run-state` and `workflow:run-state`). Unknown custom types and
 * malformed data are ignored (return undefined). `isWorkflow` tells the
 * caller which type the entry was, so the scan can route workflow runs to
 * /workflow-resume recovery instead of /pipeline-resume.
 */
function runStateData(
  entry: BranchEntryLike,
): { data: RunStateEntryData; isWorkflow: boolean } | undefined {
  if (!entry || typeof entry !== "object") return undefined;
  if (entry.type !== "custom") return undefined;
  const isWorkflow = entry.customType === CUSTOM_TYPE_WORKFLOW_RUN_STATE;
  const isPipeline = entry.customType === CUSTOM_TYPE_RUN_STATE;
  if (!isWorkflow && !isPipeline) return undefined;
  const d = entry.data;
  if (!d || typeof d !== "object") return undefined;
  if (typeof (d as RunStateEntryData).runId !== "string") return undefined;
  return { data: d as RunStateEntryData, isWorkflow };
}

/**
 * One pass over a session branch collecting per-run ledger info for ALL
 * `pipeline:run-state` runs (interrupted, failed, completed alike).
 *
 * Return order: the order in which each runId's FIRST entry appears in the
 * branch. Per-run `command`/`label`/`commandArgs` come from the run's
 * entries (start/resume entries carry them), `lastPhase` is the last
 * non-start/non-resume/non-end phase label (default "start"), and
 * `terminalStatus` is the status of the run's LAST entry when that entry
 * is a terminal end entry (last-entry-wins — see ResumableRun).
 *
 * Never throws on malformed entries.
 */
function scanRunsInBranch(branch: readonly unknown[]): BranchRunInfo[] {
  const firstSeen: string[] = [];
  const seenSet = new Set<string>();
  const meta = new Map<
    string,
    {
      command?: string;
      label?: string;
      commandArgs?: string;
      isWorkflow: boolean;
    }
  >();
  const lastEntry = new Map<string, { phase?: unknown; status?: unknown }>();
  const lastPhase = new Map<string, string>();

  for (const entry of branch ?? []) {
    const rs = runStateData(entry as BranchEntryLike);
    if (!rs) continue;
    const d = rs.data;
    if (!seenSet.has(d.runId)) {
      seenSet.add(d.runId);
      firstSeen.push(d.runId);
      meta.set(d.runId, {
        command:
          typeof d.command === "string" && d.command ? d.command : undefined,
        label: typeof d.label === "string" ? d.label : undefined,
        commandArgs:
          typeof d.commandArgs === "string" ? d.commandArgs : undefined,
        isWorkflow: rs.isWorkflow,
      });
    }
    lastEntry.set(d.runId, { phase: d.phase, status: d.status });
    if (
      typeof d.phase === "string" &&
      d.phase !== "start" &&
      d.phase !== "resume" &&
      d.phase !== "end"
    ) {
      lastPhase.set(d.runId, d.phase);
    }
  }

  return firstSeen.map((runId) => {
    // firstSeen and meta are kept in lockstep (a runId is pushed to
    // firstSeen only when its meta is set), so this fallback is defensive
    // only — but it must carry the FULL value shape (a required `isWorkflow`
    // plus the optional fields) for the union to type-check.
    const m = meta.get(runId) ?? {
      command: undefined,
      label: undefined,
      commandArgs: undefined,
      isWorkflow: false,
    };
    const le = lastEntry.get(runId) ?? {};
    const terminalStatus =
      le.phase === "end" &&
      (le.status === "ok" || le.status === "failed" || le.status === "rejected")
        ? le.status
        : undefined;
    return {
      runId,
      command: m.command ?? "pipeline",
      label: m.label,
      commandArgs: m.commandArgs,
      lastPhase: lastPhase.get(runId) ?? "start",
      terminalStatus,
      isWorkflow: m.isWorkflow === true,
    };
  });
}

/**
 * Scan a session branch (custom entries) for ALL interrupted pipeline runs:
 * every run whose LAST `pipeline:run-state` entry is not a terminal end
 * entry (a hard crash leaves the last entry at whatever the last recorded
 * state was; a /pipeline-resume attempt in flight — or crashed again —
 * reopens a previously terminal run via its `resume` entry).
 *
 * (Completed runs always end with their `end` entry; a run that finished
 * "failed" is NOT interrupted here — it already reported in-session and is
 * resumable via resumableRunsInBranch instead.)
 *
 * Return order: the order in which each runId's FIRST entry appears in the
 * branch. Returns an empty array for clean branches. Never throws on
 * malformed entries.
 */
export function interruptedRunsInBranch(
  branch: readonly unknown[],
): InterruptedRun[] {
  return scanRunsInBranch(branch)
    .filter((r) => r.terminalStatus === undefined)
    .map(({ runId, command, lastPhase, label, commandArgs }) => ({
      runId,
      command,
      lastPhase,
      label,
      commandArgs,
    }));
}

/**
 * Scan a session branch for all runs /pipeline-resume can continue:
 * interrupted runs (no terminal end entry) plus gracefully failed runs
 * (terminal end "failed"). Completed runs (end "ok") are excluded.
 * WORKFLOW runs are ALWAYS excluded — they are a separate resume family
 * with per-NODE (not per-phase) reuse: /workflow-resume →
 * resumableWorkflowRunsInBranch; workflow runs are still surfaced via
 * interruptedRunsInBranch. `label`/`commandArgs` (when the run's start
 * entry carries them) let the command list runs and feed a resume without
 * the user retyping anything; pre-resume runs lack `commandArgs` and the
 * command falls back to "restart from scratch" for them. Never throws on
 * malformed entries.
 */
export function resumableRunsInBranch(
  branch: readonly unknown[],
): ResumableRun[] {
  return scanRunsInBranch(branch)
    .filter((r) => r.terminalStatus !== "ok" && !r.isWorkflow)
    .map((r) => ({
      runId: r.runId,
      command: r.command,
      label: r.label,
      commandArgs: r.commandArgs,
      lastPhase: r.lastPhase,
      outcome: r.terminalStatus === "failed" ? "failed" : "interrupted",
    }));
}

/**
 * A COMPLETED pipeline run (terminal end "ok") — the inverse filter of
 * resumableRunsInBranch, for consumers that need to know a run FINISHED in a
 * branch (e.g. /fix-review's preflight: "is there a review report in this
 * session" — a completed review run is exactly one that delivered its
 * report). WORKFLOW runs are ALWAYS excluded, like in resumableRunsInBranch:
 * a user workflow named e.g. "review" is a different run family and must
 * never count as a pipeline report. `label` comes from the run's first
 * entry when it carries one. Never throws on malformed entries.
 */
interface CompletedRun {
  runId: string;
  command: string;
  /** Display label from the run's start entry (prompt preview, …). */
  label?: string;
}

export function completedRunsInBranch(
  branch: readonly unknown[],
): CompletedRun[] {
  return scanRunsInBranch(branch)
    .filter((r) => r.terminalStatus === "ok" && !r.isWorkflow)
    .map(({ runId, command, label }) => ({ runId, command, label }));
}

/**
 * A WORKFLOW run /workflow-resume can continue: its ledger run is not `ok`
 * (interrupted / failed / rejected / crashed-still-running), its
 * `state.json` marker — when present — is not `ok` either (the marker
 * wins, mirroring readCompletedPhaseOutputs), AND at least one node
 * completed (marker status "ok") with a persisted, readable output file
 * (`<runDir>/phases/<nodeId>.txt` — the node's JSON string | string[]
 * value, written by the runner when the node completed).
 */
interface ResumableWorkflowRun {
  runId: string;
  /** The workflow name (start-entry commandArgs / marker prompt). */
  name?: string;
  /** The run's last ledger phase (the failed node, when it failed). */
  lastPhase: string;
  outcome: "interrupted" | "failed" | "rejected";
  /** Node ids that completed and whose persisted output is readable. */
  completedNodes: string[];
}

/**
 * The /workflow-resume counterpart of resumableRunsInBranch: all WORKFLOW
 * runs in `branch` that stopped short of `ok` and have at least one
 * completed node with a persisted output (the seed a resume reuses instead
 * of re-running — subagents are not re-spawned, approved gates never
 * re-prompt). Pipeline runs are excluded. `dir` is the session sidecar dir
 * (sessionDelegationDir); in-memory sessions have no persisted node
 * outputs, so `dir` is null/undefined and the result is [] — there is
 * nothing a resume could reuse. Never throws on malformed entries.
 */
export function resumableWorkflowRunsInBranch(
  branch: readonly unknown[],
  dir?: string | null,
): ResumableWorkflowRun[] {
  if (!dir) return [];
  const out: ResumableWorkflowRun[] = [];
  for (const r of scanRunsInBranch(branch)) {
    if (!r.isWorkflow) continue;
    if (r.terminalStatus === "ok") continue;
    const marker = readRunStateByRunId(dir, r.runId);
    if (marker && marker.status === "ok") continue; // marker wins: run completed
    const completedNodes: string[] = [];
    const nodes = marker?.nodes;
    if (nodes && typeof nodes === "object") {
      for (const [nodeId, st] of Object.entries(nodes)) {
        if (!st || st.status !== "ok") continue;
        const saved = readPhaseOutput(dir, r.runId, nodeId);
        if (saved === undefined) continue; // no persisted output to seed
        completedNodes.push(nodeId);
      }
    }
    if (completedNodes.length === 0) continue;
    out.push({
      runId: r.runId,
      name: r.commandArgs || marker?.prompt || undefined,
      lastPhase: r.lastPhase,
      outcome: r.terminalStatus ?? "interrupted",
      completedNodes,
    });
  }
  return out;
}
