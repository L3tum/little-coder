// Dangerous-call activity tracker for the `dangerous` footer segment.
//
// The permission gate flags every dangerous-scope bash invocation in the
// shared store (_shared/dangerous-calls.mjs — see its header for the full
// design). The footer is a SEPARATE extension in the SAME process, so it
// picks the flags up by reading that store: `refreshDangerousActivity`
// pulls this session's record and folds it into a small in-state snapshot;
// the hooks call it on the bash/dangerous_tool execution lifecycle (the
// same tool_execution subscription pattern as subagent-tracker.ts) and on
// session lifecycle changes, re-rendering only when the visible snapshot
// actually changed.
//
// The tracker is deliberately split for testability:
//   • applyDangerousRecord — pure fold (record view → activity box),
//   • refreshDangerousActivity — fold with an INJECTABLE reader (the
//     default reads the shared store; tests fake the reader, no files).
// Every read path is fail-safe: a missing/corrupt store shows "no flags",
// never throws (flagging is an affordance, never a crash surface).

import { readDangerousCall } from "../_shared/dangerous-calls.mjs";

/** What the `dangerous` segment renders for this session branch. */
export interface DangerousActivity {
  /** Dangerous-scope invocations flagged so far (0 = segment hidden). */
  count: number;
  /** Outcome label of the most recent flag (approved / auto-allowed /
   *  denied), or null when nothing is flagged. */
  lastDecision: string | null;
}

export function createDangerousActivity(): DangerousActivity {
  return { count: 0, lastDecision: null };
}

/** Segment-context view (mirrors subagentActivityCounts). */
export function dangerousActivityCounts(a: DangerousActivity): {
  count: number;
  lastDecision: string | null;
} {
  return { count: a.count, lastDecision: a.lastDecision };
}

/** The minimal record shape applyDangerousRecord consumes (a live
 *  DangerousCallRecord, a test literal — anything field-compatible). */
export interface DangerousRecordView {
  count?: unknown;
  lastDecision?: unknown;
}

/**
 * Fold one store record (null = none) into the activity box. Returns true
 * only when the visible snapshot CHANGED (the caller re-renders on true —
 * the no-op discipline of applySubagentUpdate).
 */
export function applyDangerousRecord(
  a: DangerousActivity,
  rec: DangerousRecordView | null | undefined,
): boolean {
  const raw = typeof rec?.count === "number" ? rec.count : 0;
  const count = Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;
  const lastDecision =
    rec && typeof rec.lastDecision === "string" && rec.lastDecision !== ""
      ? rec.lastDecision
      : null;
  if (a.count === count && a.lastDecision === lastDecision) return false;
  a.count = count;
  a.lastDecision = lastDecision;
  return true;
}

/** Reader seam: this session's record, or null. */
export type DangerousReader = (
  sessionId: string | null,
) => DangerousRecordView | null;

/** Production reader: the shared store (lock-free snapshot read, never
 *  throws — see dangerous-calls.mjs). */
export const sharedDangerousReader: DangerousReader = (sessionId) =>
  readDangerousCall(sessionId);

/**
 * Read this session's record through `read` and fold it in. Returns true
 * when the visible snapshot changed. NEVER throws: a reader failure keeps
 * the previous snapshot (the segment shows last-known flags, not a crash).
 */
export function refreshDangerousActivity(
  a: DangerousActivity,
  sessionId: string | null,
  read: DangerousReader = sharedDangerousReader,
): boolean {
  try {
    return applyDangerousRecord(a, read(sessionId));
  } catch {
    return false;
  }
}
