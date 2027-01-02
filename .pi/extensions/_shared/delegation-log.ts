// Public delegation-log compatibility facade.
// Keep this file as the stable import boundary for pi's extension loader and
// existing importers. Implementations live in focused sibling modules; every
// focused module depends on lower-level siblings, never on this facade.

// Custom-entry shapes.
export {
  CUSTOM_TYPE_DELEGATION,
  CUSTOM_TYPE_RUN_STATE,
  CUSTOM_TYPE_WORKFLOW_RUN_STATE,
} from "./delegation-log-entries.ts";
export type {
  DelegationEntryData,
  RunStateEntryData,
} from "./delegation-log-entries.ts";

// Sidecar layout.
export {
  PHASE_FILE_PART_MAX_LEN,
  delegationDir,
  delegationsRoot,
  ensureDelegationDir,
  makeRunId,
  phaseFilePart,
  runDir,
  safeFilePart,
  sessionDelegationDir,
} from "./delegation-log-layout.ts";
export type { RunDirOptions } from "./delegation-log-layout.ts";

// Run-state markers.
export {
  findRunStateByRunId,
  newestWorkflowRunMarker,
  newestWorkflowRunMarkerMeta,
  readRunState,
  readRunStateAt,
  readRunStateByRunId,
  resolveRunDirectoryByRunId,
  writeRunState,
  writeRunStateAt,
} from "./delegation-log-state.ts";
export type {
  RunState,
  RunStateMatch,
  WorkflowNodeRunState,
} from "./delegation-log-state.ts";

// Phase outputs.
export {
  PHASE_OUTPUT_MAX_BYTES,
  capPhaseOutput,
  phaseOutputPath,
  readCompletedPhaseOutputs,
  readPhaseOutput,
  writePhaseOutput,
} from "./delegation-log-phases.ts";

// Notification dedupe.
export {
  NOTIFIED_FILE,
  NOTIFIED_MAX_RUN_IDS,
  markRunIdsNotified,
  readNotifiedRunIds,
} from "./delegation-log-notified.ts";

// Shared owner-liveness and claim provenance.
export {
  RUN_MARKER_MAX_AGE_MS,
  markerHasLiveOwner,
  markerIsRetired,
  markerOwnerGone,
  runOwnerTimeMs,
  runOwnerTimestamp,
} from "./delegation-log-liveness.ts";

// Orphan scan.
export {
  ORPHAN_RUNNING_MAX_AGE_MS,
  ORPHAN_SCAN_MTIME_SLACK_MS,
  ORPHAN_CURSOR_FILE,
  ORPHAN_INDEX_FILE,
  ORPHAN_INDEX_MAX_ENTRIES,
  ORPHAN_SCAN_MAX_STATE_READS,
  orphanedRunningRuns,
  scanDelegations,
} from "./delegation-log-orphans.ts";

// Marker-based resume and copy.
export {
  findMarkerRunById,
  markOwnMarkersInterrupted,
  markerIsResumable,
  markerResumableRuns,
} from "./delegation-log-markers.ts";
export {
  claimMarkerRun,
  claimedTargetIsComplete,
} from "./delegation-log-copy.ts";
export type { MarkerRun } from "./delegation-log-markers.ts";

// In-branch ledger scans.
export {
  completedRunsInBranch,
  interruptedRunsInBranch,
  resumableRunsInBranch,
  resumableWorkflowRunsInBranch,
} from "./delegation-log-ledger.ts";

// Recovery messages.
export {
  freshRestartCommand,
  pipelineRecoveryMessage,
  pipelineRecoveryTail,
} from "./delegation-log-recovery.ts";
