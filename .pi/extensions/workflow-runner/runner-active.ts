/** Active workflow-run registry shared by executeWorkflow and /workflow-stop. */

export interface ActiveRun {
  runId: string;
  name: string;
  controller: AbortController;
}

/** The newest in-flight run for `runKey` (Map insertion order), if any. */
function newestRun(entry: { runs: Map<string, ActiveRun> }): string {
  let id = "";
  for (const runId of entry.runs.keys()) id = runId;
  return id;
}

const activeRuns = new Map<
  string,
  { runs: Map<string, ActiveRun>; latest: string }
>();

/** The newest in-flight run for `runKey`, if any. */
export function getActiveRun(runKey: string): ActiveRun | undefined {
  const entry = activeRuns.get(runKey);
  if (!entry) return undefined;
  return entry.runs.get(entry.latest) ?? entry.runs.get(newestRun(entry));
}

/**
 * Abort ALL in-flight runs for `runKey` via their controllers. Returns how
 * many were aborted (0 when none is active). The runs' own finally-block
 * cleanup removes them from the registry as they terminate.
 */
export function stopWorkflowRun(runKey: string): number {
  const entry = activeRuns.get(runKey);
  if (!entry || entry.runs.size === 0) return 0;
  const aborted = entry.runs.size;
  for (const run of entry.runs.values())
    run.controller.abort(new Error("stopped by /workflow-stop"));
  return aborted;
}

/** Register one run without disturbing any concurrent run with the same key. */
export function addActiveRun(
  runKey: string,
  runId: string,
  name: string,
  controller: AbortController,
): void {
  const entry = activeRuns.get(runKey) ?? {
    runs: new Map<string, ActiveRun>(),
    latest: "",
  };
  entry.runs.set(runId, { runId, name, controller });
  entry.latest = runId;
  activeRuns.set(runKey, entry);
}

/** Remove exactly one run and drop the key after its final run terminates. */
export function removeActiveRun(runKey: string, runId: string): void {
  const entry = activeRuns.get(runKey);
  if (!entry) return;
  entry.runs.delete(runId);
  if (entry.latest === runId) entry.latest = newestRun(entry);
  if (entry.runs.size === 0) activeRuns.delete(runKey);
}
