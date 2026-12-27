// Copy a durable marker run into the current session's sidecar directory.
// The source marker is retired only after the state and phase sidecars have
// been copied, preserving the original claim/resume semantics.

import { randomBytes } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { ensureDelegationDir, runDir } from "./delegation-log-layout.ts";
import {
  readRunStateAt,
  resolveRunDirectoryByRunId,
  writeRunStateAt,
  type RunState,
} from "./delegation-log-state.ts";
import { markerIsRetired } from "./delegation-log-liveness.ts";
import type { MarkerRun } from "./delegation-log-markers.ts";

function sameCompletedPhases(a: RunState, b: RunState): boolean {
  const left = a.completedPhases ?? {};
  const right = b.completedPhases ?? {};
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  return (
    leftKeys.length === rightKeys.length &&
    leftKeys.every((phase) => left[phase] === right[phase])
  );
}

/**
 * Validate a target produced by `claimMarkerRun`. The source is located via
 * target provenance, so this works both for a source retry and for a
 * same-directory target. `allowAdvanced` permits a target that has since
 * resumed and written newer state; an untouched snapshot must still be
 * complete and identical to the source snapshot.
 */
export function claimedTargetIsComplete(
  m: MarkerRun,
  targetDir: string,
  targetState: RunState,
  allowAdvanced = false,
): boolean {
  const from = targetState.claimedFrom;
  if (!from || targetState.runId !== m.runId) return false;
  if (
    !allowAdvanced &&
    (from.dirName !== m.dirName ||
      resolve(from.sessionDir) !== resolve(m.sessionDir))
  ) {
    return false;
  }
  const sourceState = readRunStateAt(from.sessionDir, from.dirName);
  if (
    !sourceState ||
    sourceState.runId !== targetState.runId ||
    !markerIsRetired(sourceState) ||
    !targetState.claimedAt ||
    targetState.claimedAt !== sourceState.claimedAt ||
    (from.sourceStartedAt && from.sourceStartedAt !== sourceState.startedAt)
  ) {
    return false;
  }
  if (
    allowAdvanced &&
    from.targetUpdatedAt &&
    targetState.updatedAt !== from.targetUpdatedAt
  ) {
    return true;
  }
  if (
    (from.targetUpdatedAt && from.targetUpdatedAt !== targetState.updatedAt) ||
    !sameCompletedPhases(targetState, sourceState)
  ) {
    return false;
  }
  const sourceRun = runDir(from.sessionDir, from.dirName, { exact: true });
  const targetRun = resolveRunDirectoryByRunId(targetDir, targetState.runId);
  if (!sourceRun || !targetRun) return false;
  const sourcePhases = join(sourceRun, "phases");
  if (!existsSync(sourcePhases)) return true;
  let names: string[];
  try {
    if (!statSync(sourcePhases).isDirectory()) return false;
    names = readdirSync(sourcePhases);
  } catch {
    return false;
  }
  for (const name of names) {
    if (!name.endsWith(".txt")) continue;
    try {
      if (!statSync(join(sourcePhases, name)).isFile()) return false;
      if (!statSync(join(targetRun, "phases", name)).isFile()) return false;
    } catch {
      return false;
    }
  }
  return true;
}

/**
 * Claim a marker-run for the CURRENT session: copy `state.json` + the
 * `phases/` sidecars into `<targetDir>/<runId>/` so `continueRunLedger`,
 * `readCompletedPhaseOutputs` and every downstream path work UNCHANGED
 * (the run dir contract is "marker + sidecars live in the running
 * session's dir"), then RETIRE the source marker (status "failed" + a
 * provenance note) so the orphan scan never nags about a run that is being
 * resumed elsewhere. Returns false when the target run dir already carries
 * a marker (a previous resume owns it) or the target is not writable.
 */
export function claimMarkerRun(
  m: MarkerRun,
  targetDir: string | null | undefined,
  nowMs: number = Date.now(),
): boolean {
  const ensured = ensureDelegationDir(targetDir);
  if (!ensured) return false;
  const srcRun = runDir(m.sessionDir, m.dirName, { exact: true });
  const dstRun = runDir(ensured, m.runId);
  if (!srcRun || !dstRun) return false;
  if (resolve(srcRun) === resolve(dstRun)) {
    // Same dir — validate an existing claim snapshot, while allowing a
    // legitimate target to advance after its first resume.
    const targetState = readRunStateAt(m.sessionDir, m.dirName);
    if (!targetState) return false;
    return (
      !targetState.claimedFrom ||
      claimedTargetIsComplete(m, ensured, targetState, true)
    );
  }
  // Never expose a partial target. A pre-existing directory (even one with
  // no state.json) is left alone for the caller to inspect/recover.
  if (existsSync(dstRun)) return false;

  const sourceState = readRunStateAt(m.sessionDir, m.dirName);
  if (!sourceState || sourceState.runId !== m.runId) return false;
  const stamp = new Date(nowMs).toISOString();
  const stagingName = `.lc-claim-${process.pid}-${randomBytes(6).toString("hex")}`;
  const stagingDir = join(ensured, stagingName);
  let staged = false;
  try {
    mkdirSync(stagingDir, { recursive: false, mode: 0o700 });
    staged = true;
    // The target owns a fresh pid/resume timestamp; startedAt remains the
    // original run's identity. claimedFrom is target provenance, while the
    // source gets claimedBy/retiredAt below.
    const {
      claimedBy: _claimedBy,
      retiredAt: _retiredAt,
      ...targetBase
    } = sourceState;
    const targetState = {
      ...targetBase,
      pid: process.pid,
      resumedAt: stamp,
      updatedAt: stamp,
      claimedAt: stamp,
      claimedFrom: {
        sessionId: m.sessionId,
        sessionDir: m.sessionDir,
        dirName: m.dirName,
        sourceStartedAt: sourceState.startedAt,
        targetUpdatedAt: stamp,
      },
    };
    if (!writeRunStateAt(ensured, stagingName, targetState, false)) {
      throw new Error("could not stage target state");
    }
    const phasesSrc = join(srcRun, "phases");
    if (existsSync(phasesSrc) && statSync(phasesSrc).isDirectory()) {
      const phasesDst = join(stagingDir, "phases");
      mkdirSync(phasesDst, { recursive: true, mode: 0o700 });
      for (const name of readdirSync(phasesSrc)) {
        if (!name.endsWith(".txt")) continue;
        const sourcePhase = join(phasesSrc, name);
        if (!statSync(sourcePhase).isFile()) {
          throw new Error(`phase sidecar is not a file: ${name}`);
        }
        // Any failed phase copy aborts the claim: the rename would otherwise
        // expose a target with only a subset of its saved outputs.
        copyFileSync(sourcePhase, join(phasesDst, name));
      }
    }
    if (existsSync(dstRun)) throw new Error("target appeared during claim");
    renameSync(stagingDir, dstRun);
    staged = false;
  } catch {
    if (staged) {
      try {
        rmSync(stagingDir, { recursive: true, force: true });
      } catch {
        /* best-effort staging cleanup */
      }
    }
    return false;
  }

  // Retirement is best-effort, but success is reported honestly: if the
  // source cannot be retired, remove the newly renamed target and let the
  // caller retry the claim from the still-valid source.
  const retired = writeRunStateAt(
    m.sessionDir,
    m.dirName,
    {
      ...sourceState,
      status: "failed",
      error: sourceState.error
        ? `${sourceState.error} (resumed from this marker into another session)`
        : "resumed from this marker into another session",
      updatedAt: stamp,
      claimedBy: targetDir ?? ensured,
      claimedAt: stamp,
      retiredAt: stamp,
    },
    false,
  );
  if (!retired) {
    try {
      rmSync(dstRun, { recursive: true, force: true });
    } catch {
      /* the target may remain; callers must not treat a failed claim as read */
    }
    return false;
  }
  return true;
}
