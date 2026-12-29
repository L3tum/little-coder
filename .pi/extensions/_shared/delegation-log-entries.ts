// Custom session-entry discriminators and their persisted data shapes.
// These types are shared by the subagent, pipeline, and workflow producers;
// keep them independent of the sidecar implementation modules.

// ---------------------------------------------------------------------------
// Custom-entry types + shared shapes
// ---------------------------------------------------------------------------

/** Custom entry type for one subagent tool run (subagent extension). */
export const CUSTOM_TYPE_DELEGATION = "subagent:delegation";
/** Custom entry type for pipeline run-state (mode-commands pipelines). */
export const CUSTOM_TYPE_RUN_STATE = "pipeline:run-state";
/**
 * Custom entry type for WORKFLOW run-state (the workflow-runner extension).
 * Distinct from `pipeline:run-state` so the shared in-branch scan can tell a
 * user-defined workflow run from a built-in pipeline run: both appear in the
 * interrupted list, but they resume through DIFFERENT commands — pipelines
 * via /pipeline-resume (per-phase reuse, resumableRunsInBranch), workflows
 * via /workflow-resume (per-NODE output reuse, resumableWorkflowRunsInBranch).
 * See runStateData / resumableRunsInBranch.
 */
export const CUSTOM_TYPE_WORKFLOW_RUN_STATE = "workflow:run-state";

/**
 * Data shape of a `subagent:delegation` entry (one per subagent tool run).
 * `usage` mirrors the subagent extension's UsageStats inline so _shared
 * stays a dependency-free leaf.
 */
export interface DelegationEntryData {
  runId: string;
  agent: string;
  agentSource: "user" | "project" | "unknown";
  mode: "spawn" | "fork";
  /** Task description, capped at 200 chars. */
  taskPreview: string;
  ok: boolean;
  error?: string;
  /** Sidecar child-transcript JSONL path (spawn mode with an on-disk session only). */
  transcriptPath?: string;
  usage: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    cost: number;
    contextTokens: number;
    turns: number;
  };
  startedAt: string;
  finishedAt: string;
}

/** Data shape of a `pipeline:run-state` entry. */
export interface RunStateEntryData {
  runId: string;
  /** Command discriminator: "review" | "review-quick" | "review-project" | "deep-plan" (legacy ledger runs of the removed /review-focused command may still say "review-focused"). */
  command: string;
  /** "start" | a phase label | "resume" | "end". */
  phase: string;
  /**
   * "running" (in flight) | "ok" | "failed" | "rejected". "rejected" is a
   * WORKFLOW terminal state only: a `gate` node the user declined (or that
   * timed out / had no UI) ends the run deliberately — neither a success nor
   * an error. Built-in pipelines never emit it.
   */
  status: "running" | "ok" | "failed" | "rejected";
  transcriptPath?: string;
  /** All attempts/items when a workflow node fanned out or re-spawned. */
  transcriptPaths?: string[];
  error?: string;
  /**
   * Spawns this phase took, recorded only when it needed more than one
   * (>1): the audit trail for a phase that died on a transient backend
   * failure and was re-spawned (mode-commands runPipelineAgent). Absent means
   * a single spawn, which is every phase of a healthy run.
   */
  attempts?: number;
  cwd?: string;
  startedAt?: string;
  finishedAt?: string;
  /** Timestamp of this entry (phase/end entries). */
  at?: string;
  /** deep-plan: the spec file the run wrote (terminal entry only). */
  specPath?: string;
  /** Display label the run used (deep-plan prompt preview, "themed code review", …) — start/resume entries. */
  label?: string;
  /**
   * The FULL original command argument (deep-plan prompt / focused-review
   * focus) — start/resume entries. What `label` points at is truncated for
   * display; this is what a restart-from-scratch (or a resume, which never
   * asks the user to retype anything) must reproduce. Persisted schema is
   * additive-only: readers must tolerate its absence (pre-resume runs).
   */
  commandArgs?: string;
}
