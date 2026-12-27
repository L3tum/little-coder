// Marker-based resume discovery and shutdown finalization.
// These helpers find durable run markers without relying on a session ledger;
// claimMarkerRun lives in delegation-log-copy.ts because it copies the run
// directory into the current session.

import { readdirSync } from "node:fs";
import { resolve } from "node:path";
import { delegationsRoot, runDir } from "./delegation-log-layout.ts";
import {
  markerHasLiveOwner,
  markerIsRetired,
  markerOwnerGone,
  RUN_MARKER_MAX_AGE_MS,
  runOwnerTimeMs,
} from "./delegation-log-liveness.ts";
import {
  readRunStateAt,
  writeRunStateAt,
  type RunState,
} from "./delegation-log-state.ts";

// ---------------------------------------------------------------------------
// Marker-based resume (runs whose session ledger was never persisted)
//
// A crashed pipeline run usually leaves NO session file behind: pi creates
// the session .jsonl lazily, only on the FIRST assistant message, and a
// pipeline that dies mid-fan-out never emits one — the in-branch ledger scan
// then has nothing to read, while the durable marker (`state.json`) + phase
// sidecars under the delegations dir still hold EVERYTHING a resume needs
// (command, commandArgs, cwd, completedPhases + outputs). /pipeline-resume
// uses these helpers to find and CLAIM such runs from any session of the
// same project: the crash warning's old advice ("open that session first")
// was unactionable when the session file does not exist.
// ---------------------------------------------------------------------------

/** A durable run marker found by scanning the delegations root. */
export interface MarkerRun {
  /** Run id as recorded in the marker. */
  runId: string;
  /** Sanitized session id (the sidecar dir name). */
  sessionId: string;
  /** Absolute path of the sidecar session dir (the marker's home). */
  sessionDir: string;
  /** Run dir name inside the session dir (`safeFilePart(runId)` at write). */
  dirName: string;
  state: RunState;
}

/**
 * Whether this marker describes a run /pipeline-resume may continue from
 * disk: a graceful "failed" run, or a "running" run whose owner pid is
 * provably gone (crash/kill). WORKFLOW markers are excluded (they resume
 * through /workflow-resume against the workflow ledger); a LIVE owner —
 * possibly this very process — is never resumable elsewhere. Exported for
 * the /pipeline-resume marker fallback (a marker found BY ID carries no
 * vetting; the list scan applies it internally).
 */
export function markerIsResumable(
  state: RunState,
  nowMs: number = Date.now(),
): boolean {
  if (!state || typeof state.runId !== "string" || !state.runId) return false;
  if (markerIsRetired(state) || state.command === "workflow") return false;
  if (state.status === "failed") return true;
  if (state.status !== "running") return false;
  const ownerSince = runOwnerTimeMs(state, nowMs);
  const live = markerHasLiveOwner(state, ownerSince);
  if (live) return false;
  if (markerOwnerGone(state, ownerSince)) return true;
  // The age backstop is only for markers with no provable live owner. In
  // particular, an old marker with a live pid is still a live run; pre-pid
  // legacy markers remain recoverable through this age gate.
  return nowMs - ownerSince > RUN_MARKER_MAX_AGE_MS;
}

/** Parse one `<sessionDir>/<dirName>/state.json`; absent/malformed → undefined. */
function readMarkerAt(
  sessionDir: string,
  dirName: string,
): RunState | undefined {
  return readRunStateAt(sessionDir, dirName);
}

function markerKey(m: Pick<MarkerRun, "sessionDir" | "dirName">): string {
  return `${resolve(m.sessionDir)}\0${m.dirName}`;
}

function compareMarkersNewest(a: MarkerRun, b: MarkerRun): number {
  const at = runOwnerTimeMs(a.state, 0);
  const bt = runOwnerTimeMs(b.state, 0);
  // The final path tie-break makes equal-timestamp copies deterministic
  // regardless of readdir order (larger path wins, as for workflow markers).
  return (
    bt - at ||
    markerKey(b).localeCompare(markerKey(a)) ||
    b.runId.localeCompare(a.runId)
  );
}

function withoutClaimedSources(candidates: MarkerRun[]): MarkerRun[] {
  const sources = new Set<string>();
  for (const candidate of candidates) {
    const from = candidate.state.claimedFrom;
    if (
      from &&
      typeof from.sessionDir === "string" &&
      typeof from.dirName === "string"
    ) {
      sources.add(`${resolve(from.sessionDir)}\0${from.dirName}`);
    }
  }
  return candidates.filter((candidate) => !sources.has(markerKey(candidate)));
}

/**
 * Resumable runs of ONE PROJECT found purely on disk (no session ledger
 * involved): every delegations dir's markers whose recorded `cwd` matches
 * `cwd` and that pass `markerIsResumable`, newest started first. This is
 * what makes `/pipeline-resume` work in a FRESH session after a crash —
 * the ledger-less twin of `resumableRunsInBranch`.
 */
export function markerResumableRuns(
  cwd: string,
  root: string = delegationsRoot(),
  nowMs: number = Date.now(),
  excludeRunIds: ReadonlySet<string> = new Set(),
): MarkerRun[] {
  const candidates: MarkerRun[] = [];
  if (!cwd) return candidates;
  const want = resolve(cwd);
  let sessionNames: string[];
  try {
    sessionNames = readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return candidates;
  }
  for (const sessionId of sessionNames) {
    const sessionDir = runDir(root, sessionId, { exact: true });
    if (!sessionDir) continue;
    let runNames: string[];
    try {
      runNames = readdirSync(sessionDir);
    } catch {
      continue;
    }
    for (const dirName of runNames) {
      // Claim staging is incomplete by definition and must never be
      // discovered as a resumable target.
      if (dirName.startsWith(".lc-claim-")) continue;
      const state = readMarkerAt(sessionDir, dirName);
      if (!state || markerIsRetired(state)) continue;
      // Exclusion sets always contain raw run ids, never directory names.
      if (excludeRunIds.has(state.runId)) continue;
      if (!markerIsResumable(state, nowMs)) continue;
      if (typeof state.cwd !== "string" || resolve(state.cwd) !== want) {
        continue;
      }
      candidates.push({
        runId: state.runId,
        sessionId,
        sessionDir,
        dirName,
        state,
      });
    }
  }
  // A claim can leave a source and target with the same raw run id. If the
  // source retirement failed, provenance still removes that source. Then
  // choose one deterministic copy per raw id, newest owner timestamp first.
  const deduped = new Map<string, MarkerRun[]>();
  for (const candidate of withoutClaimedSources(candidates)) {
    const group = deduped.get(candidate.runId) ?? [];
    group.push(candidate);
    deduped.set(candidate.runId, group);
  }
  const out = [...deduped.values()]
    .map((group) => [...group].sort(compareMarkersNewest)[0])
    .filter((candidate): candidate is MarkerRun => Boolean(candidate));
  out.sort(
    (a, b) => compareMarkersNewest(a, b) || a.runId.localeCompare(b.runId),
  );
  return out;
}

/**
 * Find one run's durable marker ANYWHERE under the root (no status/cwd
 * filter — the CALLER decides what a hit means: resumable here, live
 * elsewhere, already finished, or owned by another project). A resumed run
 * can leave several copies of its marker; the most recently resumed owner
 * timestamp wins, with a path tie-break for equal timestamps.
 */
export function findMarkerRunById(
  runId: string,
  root: string = delegationsRoot(),
): MarkerRun | undefined {
  if (!runId) return undefined;
  let candidates: MarkerRun[] = [];
  let sessionNames: string[];
  try {
    sessionNames = readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return undefined;
  }
  for (const sessionId of sessionNames) {
    const sessionDir = runDir(root, sessionId, { exact: true });
    if (!sessionDir) continue;
    let runNames: string[];
    try {
      runNames = readdirSync(sessionDir);
    } catch {
      continue;
    }
    for (const dirName of runNames) {
      if (dirName.startsWith(".lc-claim-")) continue;
      const state = readMarkerAt(sessionDir, dirName);
      if (!state || state.runId !== runId || markerIsRetired(state)) continue;
      candidates.push({ runId, sessionId, sessionDir, dirName, state });
    }
  }
  candidates = withoutClaimedSources(candidates);
  candidates.sort(compareMarkersNewest);
  return candidates[0];
}

/**
 * Graceful-exit finalization: mark every `running` marker the CALLING
 * process owns as failed when the session (or the app) shuts down. The
 * detached pipeline drivers cannot finish their own ledger when the process
 * is leaving, and a marker left `running` makes an ordinary Ctrl+C/quit
 * look like a CRASH on next start (orphan warning + no distinction from a
 * real kill). Synchronous by design — a shutdown tick gets no await budget.
 * The runs stay resumable: `markerIsResumable` accepts "failed" markers.
 */
export function markOwnMarkersInterrupted(
  dir: string | null | undefined,
  pid: number = process.pid,
  reason = "interrupted by application shutdown",
  nowMs: number = Date.now(),
): number {
  if (!dir) return 0;
  let finalized = 0;
  let runNames: string[];
  try {
    runNames = readdirSync(dir);
  } catch {
    return 0;
  }
  for (const dirName of runNames) {
    if (dirName.startsWith(".lc-claim-")) continue;
    const state = readMarkerAt(dir, dirName);
    if (!state || state.status !== "running") continue;
    if (state.pid !== pid) continue; // a live run of ANOTHER process
    const stamp = new Date(nowMs).toISOString();
    // Rewrite the exact directory that was scanned, not a path derived from
    // a potentially crafted state.runId. Preserve the supplied pid so tests
    // and shutdown callers can finalize fake owners deterministically.
    if (
      writeRunStateAt(
        dir,
        dirName,
        {
          ...state,
          status: "failed",
          error: reason,
          finishedAt: stamp,
          updatedAt: stamp,
        },
        false,
      )
    ) {
      finalized++;
    }
  }
  return finalized;
}
