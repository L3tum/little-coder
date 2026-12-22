/**
 * Live subagent activity for the footer's `subagents` segment.
 *
 * The footer watches the subagent TOOL's execution lifecycle in THIS
 * process (pi's agent loop emits tool_execution_start / _update / _end as a
 * matched pair for EVERY call — gate-blocked and aborted paths included —
 * and _update rides the tool's own ≤4 Hz streaming partials):
 *
 *   start  → register the call with its expected task count (1 single,
 *            N parallel) under its toolCallId;
 *   update → refine the live count from the partial's details.results
 *            (tasks still exitCode -1); an EMPTY results array is the
 *            tool's "queued/degraded notice" partial shape (makeDetails([]))
 *            and means "count unknown" — the previous count is kept, so a
 *            call waiting on a concurrency slot never shows as 0 running;
 *   end    → settle the call: drop the live entry and fold the per-task
 *            outcomes into the done/failed totals.
 *
 * The counters live for the current session branch (reset on session_start
 * / session_tree, exactly like `subagentUsage`), so the segment reads
 * "what is running right now, and what this session has run".
 *
 * Failure classification is the footer's OWN conservative mirror of the
 * subagent tool's success rule (which additionally inspects final-output
 * text — out of scope for a status line): a settled task failed when its
 * exit code is non-zero or its stopReason says error/aborted.
 */

export interface SubagentActivity {
  /** Live task counts per in-flight subagent tool call. */
  live: Map<string, number>;
  /** Settled tasks that ended OK (this session branch). */
  done: number;
  /** Settled tasks that ended as a failure (this session branch). */
  failed: number;
}

export function createSubagentActivity(): SubagentActivity {
  return { live: new Map(), done: 0, failed: 0 };
}

/** Expected task count of a subagent call's args (parallel `tasks` or 1). */
export function subagentTaskCountFromArgs(args: unknown): number {
  if (args && typeof args === "object") {
    const tasks = (args as { tasks?: unknown }).tasks;
    if (Array.isArray(tasks) && tasks.length > 0) return tasks.length;
  }
  return 1;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The per-task result rows of a tool result/partial, if it has them. */
function resultsOf(payload: unknown): unknown[] | null {
  if (!isRecord(payload)) return null;
  const details = payload.details;
  if (!isRecord(details) || !Array.isArray(details.results)) return null;
  return details.results;
}

/** A settled task row that FAILED (exitCode non-zero, or stopReason
 *  error/aborted). Running rows (exitCode -1) never count as failed. */
function taskFailed(row: unknown): boolean {
  if (!isRecord(row)) return true; // unrecognizable row → count as failed
  const exitCode = row.exitCode;
  if (typeof exitCode !== "number") return true;
  if (exitCode === -1) return false; // still running
  if (exitCode !== 0) return true;
  return row.stopReason === "error" || row.stopReason === "aborted";
}

/** Running-task count from a streaming partial, or null when the payload
 *  carries no task rows at all (queued/degraded notice, malformed shape) —
 *  null means "keep the previous count". */
export function subagentRunningFromPartial(partial: unknown): number | null {
  const results = resultsOf(partial);
  if (!results || results.length === 0) return null;
  return results.filter((r) => isRecord(r) && r.exitCode === -1).length;
}

/** Fold a tool_execution_start into the activity. Returns true on change. */
export function applySubagentStart(
  activity: SubagentActivity,
  toolCallId: string,
  args: unknown,
): boolean {
  activity.live.set(toolCallId, subagentTaskCountFromArgs(args));
  return true;
}

/** Fold a tool_execution_update into the activity. Returns true when the
 *  live count actually changed (quiet updates must not re-render). */
export function applySubagentUpdate(
  activity: SubagentActivity,
  toolCallId: string,
  partial: unknown,
): boolean {
  if (!activity.live.has(toolCallId)) return false;
  const running = subagentRunningFromPartial(partial);
  if (running === null || activity.live.get(toolCallId) === running)
    return false;
  activity.live.set(toolCallId, running);
  return true;
}

/** Fold a tool_execution_end into the activity: drop the live entry and
 *  settle the tasks. A call whose result carries no task rows (gate-blocked,
 *  unknown agent, aborted before any turn) settles as ONE task — failed when
 *  the tool reported isError. Returns true when the call was tracked. */
export function applySubagentEnd(
  activity: SubagentActivity,
  toolCallId: string,
  result: unknown,
  isError: boolean,
): boolean {
  const tracked = activity.live.delete(toolCallId);
  const results = resultsOf(result);
  if (results && results.length > 0) {
    const failed = results.filter(taskFailed).length;
    activity.done += results.length - failed;
    activity.failed += failed;
    return tracked;
  }
  if (isError) activity.failed += 1;
  else activity.done += 1;
  return tracked;
}

export interface SubagentCounts {
  running: number;
  done: number;
  failed: number;
}

export function subagentActivityCounts(
  activity: SubagentActivity,
): SubagentCounts {
  let running = 0;
  for (const n of activity.live.values()) running += n;
  return { running, done: activity.done, failed: activity.failed };
}
