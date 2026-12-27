// Shared owner-liveness rules for durable run markers.
// A resume keeps `startedAt` immutable but records `resumedAt`; all liveness
// decisions use that owner timestamp so a recycled pid is not mistaken for
// the process that originally started the run.

import { pidAlive, pidStartedAfter } from "./concurrency.mjs";
import type { RunState } from "./delegation-log-state.ts";

/** Age backstop for markers which have no provable live pid owner. */
export const RUN_MARKER_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** The timestamp belonging to the process currently recorded as owner. */
export function runOwnerTimestamp(
  state: RunState | null | undefined,
): string | undefined {
  if (!state) return undefined;
  if (typeof state.resumedAt === "string" && state.resumedAt) {
    return state.resumedAt;
  }
  return typeof state.startedAt === "string" && state.startedAt
    ? state.startedAt
    : undefined;
}

/** Owner timestamp as milliseconds, with an explicit fallback for legacy data. */
export function runOwnerTimeMs(
  state: RunState | null | undefined,
  fallbackMs: number,
): number {
  const parsed = Date.parse(runOwnerTimestamp(state) ?? "");
  return Number.isFinite(parsed) ? parsed : fallbackMs;
}

/** True when a claim has explicitly retired this source marker. */
export function markerIsRetired(state: RunState | null | undefined): boolean {
  return Boolean(
    state &&
    ((typeof state.claimedBy === "string" && state.claimedBy.length > 0) ||
      (typeof state.retiredAt === "string" && state.retiredAt.length > 0)),
  );
}

function validPid(pid: unknown): pid is number {
  return typeof pid === "number" && Number.isInteger(pid) && pid > 0;
}

/** True only when the recorded pid is alive and was not started after the owner timestamp. */
export function markerHasLiveOwner(
  state: RunState,
  ownerSinceMs: number,
): boolean {
  if (!validPid(state.pid)) return false;
  try {
    return pidAlive(state.pid) && !pidStartedAfter(state.pid, ownerSinceMs);
  } catch {
    // A failed probe is not proof of death; retain the conservative live-owner
    // result when the pid itself is alive.
    try {
      return pidAlive(state.pid);
    } catch {
      return false;
    }
  }
}

/** True when the recorded owner is dead or its pid has been recycled. */
export function markerOwnerGone(
  state: RunState,
  ownerSinceMs: number,
): boolean {
  if (!validPid(state.pid)) return false;
  try {
    return !pidAlive(state.pid) || pidStartedAfter(state.pid, ownerSinceMs);
  } catch {
    return false;
  }
}
