// Durable run-state markers and workflow marker selection.
// Marker writes remain atomic and best-effort; readers tolerate missing or
// malformed sidecars.

import { readFileSync, readdirSync, statSync, type Stats } from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  runDir,
  safeFilePart,
  writeDelegationRunJson,
} from "./delegation-log-layout.ts";
import { recordOrphanIndex } from "./delegation-log-orphan-index.ts";

/** On-disk run-state marker (the crash-recovery "start/terminal file"). */
/**
 * Per-node progress for a WORKFLOW run (the `workflow:run-state` marker).
 * The web dashboard's run-status strip renders one row per node from this
 * map; built-in pipeline runs never set it. `status` mirrors the node's
 * execution outcome: "running" while in flight, "ok" on success,
 * "skipped" when the node lives on a switch branch that was not taken
 * (it never runs), "failed" on a node error, "rejected" when a gate the
 * user declined (or had no UI for) ends the run. `at` is the ISO time of
 * the transition; `error` is the node's error message (truncated by the
 * writer) for failed nodes.
 */
export interface WorkflowNodeRunState {
  status: "running" | "ok" | "skipped" | "failed" | "rejected";
  at?: string;
  error?: string;
  /**
   * Persisted child-transcript sidecars for this node. A map-fanned node has
   * one path per item; transient retries may leave more than one path for a
   * single item. The web UI turns these into clickable transcript links.
   */
  transcriptPaths?: string[];
  /** Latest sidecar, retained as a convenience for older dashboard readers. */
  transcriptPath?: string;
}

export interface RunState {
  runId: string;
  command: string;
  /** Display label/preview passed by the pipeline (a ≤40-60 char preview),
   * not the full prompt text. The field name is historical (persisted
   * schema — do not rename); the full original argument lives in
   * `commandArgs`. */
  prompt: string;
  cwd: string;
  /** "running" | "ok" | "failed" | "rejected" (workflow gate decline). */
  status: "running" | "ok" | "failed" | "rejected";
  startedAt: string;
  updatedAt: string;
  /** Last phase reached (phase entries live in the session ledger). */
  phase?: string;
  error?: string;
  finishedAt?: string;
  /** deep-plan: the spec file the run wrote. */
  specPath?: string;
  /**
   * The FULL original command argument (deep-plan prompt / focused-review
   * focus) — what a restart from scratch must reproduce and what a resume
   * (/pipeline-resume) feeds back into the pipeline, so the user never
   * retypes it. Capped at COMMAND_ARGS_MAX_BYTES with an explicit marker;
   * when the cap is hit (pathological paste), the full text is still in the
   * session transcript where the command was typed, and the resume notices
   * fall back to "restart from scratch". Additive-only: readers must
   * tolerate its absence (pre-resume runs).
   */
  commandArgs?: string;
  /**
   * COMPLETED (ok) phases: exact phase label → ISO completion timestamp.
   * Drives /pipeline-resume: a phase is reused only if listed here AND its
   * `phases/<phase>.txt` sidecar is still readable. Additive-only.
   */
  completedPhases?: Record<string, string>;
  /**
   * ISO time of the most recent /pipeline-resume attempt. NO programmatic
   * reader: like `finishedAt` / `error` / `specPath` on this marker it exists
   * for a human reconstructing a crash window (was this run resumed before it
   * died?). Deliberately kept — do not "delete the unused field" without also
   * deciding that forensic reconstruction is off the table for resumed runs.
   */
  resumedAt?: string;
  /** Source session that claimed this marker into another session. */
  claimedBy?: string;
  /** Time of the claim (also copied to the target for provenance). */
  claimedAt?: string;
  /** Explicit retirement marker; claimed sources are not resume candidates. */
  retiredAt?: string;
  /** Identity of the source copied into this target. */
  claimedFrom?: {
    sessionId: string;
    sessionDir: string;
    dirName: string;
    /** Source snapshot identity, used to reject stale/partial retries. */
    sourceStartedAt?: string;
    /** Target updatedAt at the atomic rename; later writes invalidate retry. */
    targetUpdatedAt?: string;
  };
  /**
   * WORKFLOW runs only: the EFFECTIVE run args (declared defaults applied),
   * persisted so /workflow-resume can re-run with identical `{{args.*}}`
   * resolution. Additive-only: pipeline markers never set it.
   */
  workflowArgs?: Record<string, string>;
  /**
   * WORKFLOW runs only: the runId this run resumed from (a /workflow-resume
   * run records it; the fresh run gets its own new runId). Additive-only.
   */
  resumedFrom?: string;
  /**
   * WORKFLOW runs only: node id → per-node progress (see
   * WorkflowNodeRunState). Updated as each node starts and finishes so the
   * web dashboard can render a live node-status strip. Additive-only: the
   * runner writes it for every run (an empty object at start), readers must
   * tolerate its absence (pre-node-status markers).
   */
  nodes?: Record<string, WorkflowNodeRunState>;
  /**
   * The PID of the process that LAST wrote this marker — i.e. the run's
   * current owner (a resume re-stamps it to the resuming process). Written
   * automatically by `writeRunState`; callers need not set it.
   *
   * It drives the orphan scan's OWNER-LIVENESS fast-path: a `running`
   * marker whose owner pid is demonstrably GONE (dead, or recycled by a
   * process that started after the run began) is a fresh crash and is
   * surfaced immediately, WITHOUT waiting out the 24 h age gate — which is
   * the only reason a crashed pipeline (especially a brand-new session
   * whose .jsonl pi never created, so the ledger scan finds nothing) felt
   * "lost" for a day. Additive-only: markers written before owner pid
   * existed carry no pid and fall back to the 24 h age gate (which can
   * never false-positive on a still-live owner).
   */
  pid?: number;
}

/**
 * Atomically write `<dir>/<runId>/state.json` (0600, temp + rename).
 * No-op when `dir` or `runId` is missing; NEVER throws (a read-only
 * sidecar dir or a vanished parent must not break the pipeline run that
 * is writing its marker).
 */
function writeStateDirectory(
  sessionDirectory: string,
  runDirectory: string,
  state: RunState,
  stampPid: boolean,
): boolean {
  try {
    // Stamp the writer as owner unless a caller is copying an existing
    // owner snapshot (claim staging) or preserving a scanned owner pid.
    const writtenState = {
      ...state,
      ...(stampPid ? { pid: process.pid } : {}),
    };
    writeDelegationRunJson(
      sessionDirectory,
      runDirectory,
      "state.json",
      writtenState,
    );
    // Index the exact on-disk directory name at write time. This lets a cold
    // orphan scan skip verified old markers without reading state.json, while
    // legacy/hand-crafted markers still get read and validated by the scan.
    try {
      const sessionDir = dirname(runDirectory);
      recordOrphanIndex(
        dirname(sessionDir),
        basename(sessionDir),
        basename(runDirectory),
        writtenState,
        statSync(join(runDirectory, "state.json")),
      );
    } catch {
      // The marker is already durable; indexing is strictly an optimization.
    }
    return true;
  } catch {
    return false;
  }
}

/** Write a marker at the exact scanned run-directory name. */
export function writeRunStateAt(
  dir: string | null | undefined,
  dirName: string,
  state: RunState,
  stampPid = true,
): boolean {
  const runDirectory = runDir(dir, dirName, { exact: true });
  return runDirectory && dir
    ? writeStateDirectory(dir, runDirectory, state, stampPid)
    : false;
}

/** Read a marker at the exact scanned run-directory name. */
export function readRunStateAt(
  dir: string | null | undefined,
  dirName: string,
): RunState | undefined {
  const runDirectory = runDir(dir, dirName, { exact: true });
  if (!runDirectory) return undefined;
  try {
    const parsed = JSON.parse(
      readFileSync(join(runDirectory, "state.json"), "utf-8"),
    );
    if (
      parsed &&
      typeof parsed === "object" &&
      typeof parsed.runId === "string"
    ) {
      return parsed as RunState;
    }
  } catch {
    /* missing/malformed */
  }
  return undefined;
}

export function writeRunState(
  dir: string | null | undefined,
  runId: string,
  state: RunState,
): void {
  const runDirectory = resolveRunDirectoryByRunId(dir, runId);
  if (runDirectory && dir) writeStateDirectory(dir, runDirectory, state, true);
}

/** Read a run-state marker; `undefined` when absent or malformed. */
export function readRunState(
  dir: string | null | undefined,
  runId: string,
): RunState | undefined {
  const runDirectory = runDir(dir, runId);
  if (!runDirectory) return undefined;
  // Use the derived segment directly; this also avoids reconstructing a
  // crafted raw id from a path string.
  try {
    const parsed = JSON.parse(
      readFileSync(join(runDirectory, "state.json"), "utf-8"),
    );
    if (parsed && typeof parsed === "object" && parsed.runId === runId) {
      return parsed as RunState;
    }
  } catch {
    /* missing/malformed */
  }
  return undefined;
}

/** A marker and the exact child directory that contains it. */
export interface RunStateMatch {
  dirName: string;
  state: RunState;
}

/**
 * Locate a raw run id even when its directory name was crafted differently.
 * The normal derived path wins; otherwise exactly one exact child may match.
 * `null` means ambiguous duplicates; `undefined` means no match.
 */
export function findRunStateByRunId(
  dir: string | null | undefined,
  runId: string,
): RunStateMatch | null | undefined {
  try {
    if (!dir) return undefined;
    const direct = readRunState(dir, runId);
    if (direct) return { dirName: safeFilePart(runId), state: direct };
    let found: RunStateMatch | undefined;
    const names = readdirSync(dir).sort();
    for (const dirName of names) {
      if (dirName.startsWith(".lc-claim-")) continue;
      const candidate = readRunStateAt(dir, dirName);
      if (candidate?.runId !== runId) continue;
      if (found) return null;
      found = { dirName, state: candidate };
    }
    return found;
  } catch {
    return undefined;
  }
}

/** Resolve the normal or exact-existing directory for a raw run id. */
export function resolveRunDirectoryByRunId(
  dir: string | null | undefined,
  runId: string,
): string | undefined {
  try {
    const direct = runDir(dir, runId);
    if (!direct) return undefined;
    const match = findRunStateByRunId(dir, runId);
    if (match === null) return undefined;
    return match ? runDir(dir, match.dirName, { exact: true }) : direct;
  } catch {
    return undefined;
  }
}

/** Read a raw run id, refusing ambiguous exact-directory duplicates. */
export function readRunStateByRunId(
  dir: string | null | undefined,
  runId: string,
): RunState | undefined {
  return findRunStateByRunId(dir, runId)?.state;
}

/** Stat-only identity of one run directory and its optional state.json.
 * Every run directory is represented, including directories whose first
 * marker has not been published and markers which the workflow selector will
 * skip (malformed or non-workflow documents). */
export interface WorkflowRunMarkerFreshness {
  name: string;
  runDir: string;
  runDirMtimeMs: number;
  runDirCtimeMs: number;
  runDirIno: number;
  statePath: string;
  stateMtimeMs: number | null;
  stateSize: number | null;
  stateCtimeMs: number | null;
  stateIno: number | null;
}

/** The complete result of a workflow-marker scan, including the stat-only
 * freshness snapshot used by identity-gated callers. */
export interface NewestWorkflowRunMarkerMeta {
  value: Record<string, unknown> | null;
  path: string | null;
  mtimeMs: number | null;
  freshness: WorkflowRunMarkerFreshness[];
}

/**
 * Stat every run directory and its state.json without parsing any marker.
 * A null state identity means that state.json is absent, unreadable, or not
 * a regular file. Null is returned when the session directory itself cannot
 * be read, so callers do not mistake an unreadable directory for an empty
 * one and reuse a stale cached value.
 */
export function readWorkflowRunMarkerFreshness(
  dir: string | null | undefined,
): WorkflowRunMarkerFreshness[] | null {
  if (!dir) return [];
  try {
    const freshness: WorkflowRunMarkerFreshness[] = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const runPath = join(dir, entry.name);
      let runSt: Stats;
      try {
        runSt = statSync(runPath);
        if (!runSt.isDirectory()) continue;
      } catch {
        // The directory vanished or became unreadable during the scan. It
        // will be added/removed on the next freshness pass if it reappears.
        continue;
      }
      const statePath = join(runPath, "state.json");
      let stateSt: Stats | null = null;
      try {
        const candidate = statSync(statePath);
        if (candidate.isFile()) stateSt = candidate;
      } catch {
        // Missing state.json is a first-class freshness state: publishing
        // the first marker must invalidate a cached result.
      }
      freshness.push({
        name: entry.name,
        runDir: runPath,
        runDirMtimeMs: runSt.mtimeMs,
        runDirCtimeMs: runSt.ctimeMs,
        runDirIno: runSt.ino,
        statePath,
        stateMtimeMs: stateSt?.mtimeMs ?? null,
        stateSize: stateSt?.size ?? null,
        stateCtimeMs: stateSt?.ctimeMs ?? null,
        stateIno: stateSt?.ino ?? null,
      });
    }
    freshness.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    return freshness;
  } catch {
    return null;
  }
}

/**
 * The newest WORKFLOW run-state marker under a session delegation dir:
 * the parsed marker (or null) plus the WINNING marker's path + mtimeMs
 * (both null when no marker won). The `freshness` snapshot retains stat
 * identity for every run directory and state.json, including missing,
 * malformed, and non-workflow candidates, so identity-gated callers can
 * detect any candidate change without reparsing unchanged markers.
 *
 * Two-phase: (1) stat every run directory and `<runId>/state.json` (cheap —
 * no parse), retaining freshness even when state.json is absent; (2) read +
 * parse NEWEST mtime first, returning the first parsed marker whose `command`
 * is "workflow". Non-workflow markers (pipeline runs share the dir shape) are
 * skipped, as are unreadable / malformed / mid-write markers. Never throws:
 * any failure resolves to value:null (the caller's strip then shows "no run
 * detected").
 *
 * Winner selection is DETERMINISTIC: candidates are ordered by mtime
 * descending, and EQUAL mtimes (coarse-granularity filesystems, two
 * runs started in the same millisecond) tie-break on the run-dir name —
 * the lexicographically GREATER name wins. Run ids are
 * `epochMillis-<random hex>` (makeRunId): the fixed-width epoch prefix
 * makes name order equal chronological order for runs started in
 * different milliseconds, so the greater name IS the later run there;
 * only a same-millisecond pair relies on the random suffix, where the
 * winner is a stable choice (not necessarily the later run). That
 * stability is the invariant the webui's mtime-gated cache
 * (latestWorkflowMarker) depends on — it keys its cached winner
 * identity (path + mtime) on this scan, and a readdir-order-dependent
 * tie-break would make the dashboard's "newest run" flip between
 * rescans.
 *
 * @param {string | null | undefined} dir session delegation dir
 * @returns {value, path, mtimeMs, freshness} parsed marker + winning
 *   path/mtime (all null when no workflow marker won) and the complete
 *   stat-only freshness snapshot
 */
export function newestWorkflowRunMarkerMeta(
  dir: string | null | undefined,
): NewestWorkflowRunMarkerMeta {
  const none = (): NewestWorkflowRunMarkerMeta => ({
    value: null,
    path: null,
    mtimeMs: null,
    freshness: [],
  });
  try {
    if (!dir) return none();
    // Phase 1: retain stat-only freshness for EVERY run directory, even when
    // state.json is missing or the marker will later be skipped. The webui
    // uses this snapshot to notice first publication and skipped-candidate
    // replacement without parsing unchanged markers on every poll.
    const freshness = readWorkflowRunMarkerFreshness(dir);
    if (freshness === null) return none();
    const candidates: { name: string; path: string; mtimeMs: number }[] = [];
    for (const candidate of freshness) {
      if (candidate.stateMtimeMs === null) continue;
      candidates.push({
        name: candidate.name,
        path: candidate.statePath,
        mtimeMs: candidate.stateMtimeMs,
      });
    }
    // mtime descending; on EQUAL mtimes the lexicographically greater
    // run-dir name wins (the deterministic tie-break documented above).
    candidates.sort(
      (a, b) =>
        b.mtimeMs - a.mtimeMs ||
        (a.name < b.name ? 1 : a.name > b.name ? -1 : 0),
    );
    // Phase 2: parse newest first until a workflow marker wins. Missing,
    // malformed, and non-workflow candidates remain in `freshness` so a
    // later change to any of them invalidates the caller's cache.
    for (const c of candidates) {
      try {
        const data = JSON.parse(readFileSync(c.path, "utf8")) as Record<
          string,
          unknown
        >;
        if (data && typeof data === "object" && data.command === "workflow") {
          return {
            value: data,
            path: c.path,
            mtimeMs: c.mtimeMs,
            freshness,
          };
        }
      } catch {
        /* skip unreadable / mid-write markers */
      }
    }
    return { value: null, path: null, mtimeMs: null, freshness };
  } catch {
    return none();
  }
}

/**
 * The newest WORKFLOW run-state marker under a session delegation dir,
 * or null. Value-only view of newestWorkflowRunMarkerMeta (the webui
 * polls the meta variant so it can mtime-gate its reads; every other
 * consumer — /workflow-status, the workflow runner — only needs the
 * parsed doc).
 *
 * @param {string | null | undefined} dir session delegation dir
 * @returns {Record<string, unknown> | null}
 */
export function newestWorkflowRunMarker(
  dir: string | null | undefined,
): Record<string, unknown> | null {
  return newestWorkflowRunMarkerMeta(dir).value;
}
