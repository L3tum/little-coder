/**
 * little-coder web-UI (owner process + fleet state + attached-TUI ops).
 *
 * See plans/webui-implementation-plan-v2.md for the full design. P1:
 *   - registers this TUI process as a fleet member on session_start and
 *     keeps its sessionFile/sessionName fresh (5 s refresh tick);
 *   - owns the shared state file at <agentDir>/little-coder-webui.json
 *     (all reads/writes under the shared proper-lockfile lock);
 *   - when `little_coder.web_ui` is enabled and no live owner exists,
 *     claims ownership (tie-break: oldest startedAt, then lower pid, decided
 *     inside ONE locked read) and serves the resolved port (default
 *     http://127.0.0.1:15151; WEBUI_PORT / little_coder.web_ui_port override);
 *     the BIND is loopback (127.0.0.1) unless a well-formed web-UI password
 *     record is set, in which case 0.0.0.0 (LAN) — re-converged on the ≤1 Hz
 *     server poll tick (see the bind host policy in server.mjs);
 *   - `/web-ui on|off|status` and `/web-ui-dirs add|rm|list` commands;
 *   - the 500 ms ops poll for attached-TUI members (send/abort/compact),
 *     dispatched via the retained session-start context;
 *   - never releases ownership on /quit — death-driven reaping is the
 *     successor path (a /quit owner is reaped by the next tick of a
 *     survivor, ≤ ~5-10 s).
 *
 * SESSION-REPLACEMENT MODEL (the /resume-crash fix): pi re-runs this
 * FACTORY for every in-process session replacement (/new, /resume, /fork
 * — the module is cached, the factory re-initialized) and RE-IMPORTS the
 * whole module on /reload and on a cross-cwd session switch (the resource
 * loader clears its extension-module cache in both cases). So:
 *   - fleet-lifetime state (server, RPC child manager, ownership,
 *     whitelist, timers) lives at MODULE SCOPE in `fleet` below — shared
 *     across factory invocations, i.e. it genuinely survives a same-cwd
 *     replacement;
 *   - per-session state (retained ctx, mode, web-child env) lives in a
 *     `FleetInstance`; `session_start` re-points `fleet.current`, and the
 *     background passes (tick / ops poll / owner controls) resolve EVERY
 *     ctx/pi access through `fleet.current` — a torn-down session's ctx is
 *     NEVER used after its `session_shutdown` (pi invalidates the session's
 *     extension runtime at the replacement; using the old ctx threw
 *     "stale ctx" from the 5 s tick and took the whole process down on
 *     /resume);
 *   - `session_shutdown` "quit"/"reload" tears this module scope down
 *     fully (the process exits, or a fresh module scope rebuilds from
 *     scratch); "new"/"resume"/"fork" merely detach (the successor's
 *     session_start re-attaches within milliseconds, and an unref'd
 *     watchdog tears the fleet down if no successor re-attaches in this
 *     module scope — the re-imported-module case).
 */
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  assertOwner,
  claimOwnerIfWinner,
  getWebUiAllowedOrigins,
  getWebUiPort,
  listSessionsForCwd,
  popMyOps,
  readMembers,
  readWebUiPasswordHashCached,
  readWebUiSetting,
  readWebUiState,
  registerMember,
  releaseOwner,
  removeMember,
  updateWebUiBinding,
} from "../_shared/webui-state.mjs";
import { pidAlive } from "../_shared/concurrency.mjs";
import { tailWindowEntries } from "../_shared/entry-stream.mjs";
import { subagentParentPid } from "../_shared/webui-parent-pid.mjs";
import { isSubagentProcess } from "../_shared/subagent-process.ts";
import { randomUUID } from "node:crypto";
import { readFileSync, realpathSync, statSync, type Stats } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { startWebUiServer, type WebUiServerHandle } from "./server.mjs";
import { createOwnerControls, type OwnerControls } from "./owner-controls.ts";
import {
  createRpcChildManager,
  type RpcChildManager,
  type RpcChildRecord,
} from "./rpc-children.ts";
import { createDirWhitelist } from "./web-ui-dirs.ts";
import { registerWebUiCommands } from "./commands.ts";
// workflow-gates.ts is the TUI's canonical policy module. Keep this as a
// lazy, variable-specifier dynamic import: the extension-boundary lint rule
// intentionally forbids a static cross-extension import, while the server
// still receives the exact same policy callbacks (and server.mjs remains
// plain ESM). The local structural type keeps the runtime import lazy.
type WorkflowScope = "project" | "global" | "bundled";
type WorkflowAction = "open" | "run" | "save" | "duplicate" | "delete";
type WorkflowGatesModule = {
  visibleWorkflows(cwd: string): {
    visible: Array<{ name: string; scope: WorkflowScope }>;
  };
  workflowGateRefusal: (
    cwd: string,
    name: string,
    scope: WorkflowScope | "run",
    action?: WorkflowAction,
  ) => string | null;
  resolveWorkflowSettings(cwd: string): {
    maxFanOut: number;
    maxSubagentsPerRun: number;
    codeNodeTimeoutMs: number;
  };
};
// Keep the specifier in a variable so the boundary scanner does not treat
// this runtime service import as a static edge.
const workflowGatesSpecifier = "../workflow-runner/workflow-gates.js";
let workflowGatesModule: Promise<WorkflowGatesModule> | null = null;
function loadWorkflowGates(): Promise<WorkflowGatesModule> {
  return (workflowGatesModule ??= import(workflowGatesSpecifier));
}
import {
  delegationDir,
  delegationsRoot,
  newestWorkflowRunMarkerMeta,
} from "../_shared/delegation-log.js";
import {
  readWorkflowRunMarkerFreshness,
  type WorkflowRunMarkerFreshness,
} from "../_shared/delegation-log-state.ts";
import {
  areProjectAgentsTrusted,
  discoverAgentCatalog,
  projectAgentsDirFor,
  readSettings,
  redactProjectAgents,
} from "../_shared/delegation/api.ts";

const WWW_DIR = join(dirname(fileURLToPath(import.meta.url)), "www");

/**
 * Resolve the NEWEST WORKFLOW run-state marker for a web-UI child — the
 * `workflowRunStatus` callback for the server's `workflow.status` op (the
 * dashboard's run-status strip polls it ~1/s while a workflow child pane is
 * open).
 *
 * The runId is minted INSIDE the child process, so the server (plain .mjs —
 * it cannot import this TS module's delegation-log) learns the marker path
 * through this callback: child session id → per-session sidecar dir →
 * newest `<runId>/state.json` whose `command` is "workflow" (pipeline runs
 * share the same dir shape and must not light up the workflow strip).
 * Delegates to the shared two-phase `newestWorkflowRunMarkerMeta` helper
 * (delegation-log.ts): stat-only candidate pass, then newest-mtime-first
 * read + parse.
 *
 * Both per-poll costs are cached (the strip polls ~1/s):
 *   - the child's session id is re-read through `mgr.getSessionId` on each
 *     poll: /new, /resume, /fork and session replacement can change it
 *     without changing the RPC child id;
 *   - the marker read is identity-gated per delegation dir (see
 *     markerMetaCache): the parent mtime gate is supplemented by a stat-only
 *     freshness snapshot for EVERY run directory. Unchanged snapshots reuse
 *     the cached parse without reading marker JSON; a winner-only identity
 *     change reads/parses only that file, while any other candidate or
 *     missing-state change triggers the full two-phase scan. Run-dir/file
 *     mtime + size + ctime + inode invalidate rewrites and atomic replacements
 *     even when mtimes are restored.
 *
 * NEVER throws: any failure (no session yet, unreadable dir) resolves to
 * null. After a child has exited, the last resolved session dir is used as
 * a fallback so its terminal marker remains visible.
 */

/**
 * Per-delegation-dir marker cache for the ~1/s poll (see
 * resolveWorkflowRunState for the gate). Invariant: `latestPath !== null`
 * iff `value !== null`. A NEW run marker normally mints a FRESH `<runId>/`
 * subdir (the runner mints a new runId per run, including /workflow-resume;
 * writeRunState mkdirs it on first write), which changes the dir's mtime.
 * The short negative-cache TTL below also covers the mkdir/state-write gap
 * where that directory already exists but its first marker does not yet.
 * The freshness snapshot covers every run directory, including missing
 * state.json and skipped candidates. Winner identity additionally includes
 * size, ctime, and inode; mtime alone is not sufficient for in-place or
 * atomic-replacement rewrites.
 */
const markerMetaCache = new Map<
  string,
  {
    dirMtimeMs: number;
    freshness: WorkflowRunMarkerFreshness[];
    latestPath: string | null;
    latestMtimeMs: number | null;
    latestSize: number | null;
    latestCtimeMs: number | null;
    latestIno: number | null;
    value: Record<string, unknown> | null;
    scannedAt: number;
  }
>();

// A runner can mkdir a new <runId> directory just before writing its first
// state.json. If a poll catches that gap, the parent dir mtime has already
// moved but there is no winner to stat. Re-scan a cached null shortly so
// this race cannot pin the pane at "no run" until some later directory
// mtime change. Immediate polls still get the zero-scan fast path.
const WORKFLOW_MARKER_NULL_RESCAN_MS = 250;

/** Last successfully resolved delegation dir for each RPC child. A dead
 *  child can no longer answer get_state/getSessionId, but its durable
 *  marker is still needed to deliver the terminal run status. Key by the
 *  manager object as well as child id so independent managers never share
 *  a fallback accidentally. */
const workflowSessionDirs = new WeakMap<object, Map<number, string>>();

function rememberWorkflowSessionDir(
  mgr: object,
  childId: number,
  dir: string,
): void {
  let dirs = workflowSessionDirs.get(mgr);
  if (!dirs) {
    dirs = new Map();
    workflowSessionDirs.set(mgr, dirs);
  }
  dirs.set(childId, dir);
}

function lastWorkflowSessionDir(
  mgr: object,
  childId: number,
): string | undefined {
  return workflowSessionDirs.get(mgr)?.get(childId);
}

/** A status probe is either a completed filesystem probe, a transient RPC
 *  failure (which must be retried), or a confirmed closed child. */
export type WorkflowRunProbe = "ok" | "transient" | "closed";
export interface WorkflowRunStatusDetail {
  run: Record<string, unknown> | null;
  probe: WorkflowRunProbe;
  sessionId: string | null;
}

type WorkflowSessionManager = Pick<RpcChildManager, "getSessionId"> &
  Partial<Pick<RpcChildManager, "listChildren">>;

interface WorkflowSessionCacheEntry {
  sessionId: string;
  dir: string;
  refreshedAt: number;
  revision: number | null;
  sessionFile: string | null | undefined;
}

// The RPC child id can outlive /new, /resume and /fork. Cache the last good
// session id, but invalidate it from the manager's sessionRevision (or from
// the explicit invalidation hook below). The TTL is only a backstop for a
// child that changes its session without using the web-RPC control surface.
const WORKFLOW_SESSION_REFRESH_MS = 30_000;
const workflowSessionCache = new WeakMap<
  object,
  Map<number, WorkflowSessionCacheEntry>
>();
const workflowSessionPending = new WeakMap<
  object,
  Map<number, Promise<unknown>>
>();
const workflowSessionGeneration = new WeakMap<object, Map<number, number>>();

/** A terminal marker which was current immediately before a session/run
 *  invalidation. It must not be mistaken for the replacement run while the
 *  child writes its first new state.json (notably when the session id stays
 *  unchanged across /workflow). */
interface WorkflowInvalidatedMarker {
  dir: string;
  sessionId: string;
  runId: string | null;
  path: string | null;
}
const workflowInvalidatedMarkers = new WeakMap<
  object,
  Map<number, WorkflowInvalidatedMarker>
>();

function workflowChildRecord(
  mgr: WorkflowSessionManager,
  childId: number,
): RpcChildRecord | null {
  try {
    return (
      mgr.listChildren?.().find((c) => c && Number(c.id) === childId) ?? null
    );
  } catch {
    return null;
  }
}

function workflowChildClosed(rec: RpcChildRecord | null): boolean {
  if (!rec) return false;
  const status = (rec as unknown as { status?: unknown }).status;
  return (
    rec.status === "dead" ||
    rec.exited === true ||
    // `closeChild` sets `closed` as soon as closure is REQUESTED. The
    // process is not confirmed gone until its exit handler marks it dead.
    (rec.closed === true && status !== "closing") ||
    status === "closed"
  );
}

function workflowRecordHas(rec: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(rec, key);
}

/** Compare the session identity fields exposed by RpcChildRecord. Null is a
 *  real invalidation state (the next get_state must repopulate it), while
 *  an older adapter which omits a field provides no change signal. */
function workflowRecordSessionChanged(
  before: RpcChildRecord | null,
  after: RpcChildRecord | null,
): boolean {
  if (!before || !after) return false;
  return (
    (workflowRecordHas(after, "sessionId") &&
      after.sessionId !== undefined &&
      before.sessionId !== after.sessionId) ||
    (workflowRecordHas(after, "sessionRevision") &&
      after.sessionRevision !== undefined &&
      before.sessionRevision !== after.sessionRevision) ||
    (workflowRecordHas(after, "sessionFile") &&
      after.sessionFile !== undefined &&
      before.sessionFile !== after.sessionFile)
  );
}

function workflowMarkerOrNull(dir: string): Record<string, unknown> | null {
  try {
    return latestWorkflowMarker(dir);
  } catch {
    markerMetaCache.delete(dir);
    return null;
  }
}

/** Read a marker in the context of one child's invalidation generation. */
function workflowMarkerForChild(
  mgr: object,
  childId: number,
  sessionId: string | null,
  dir: string,
): Record<string, unknown> | null {
  const marker = workflowMarkerOrNull(dir);
  const byChild = workflowInvalidatedMarkers.get(mgr);
  const rejected = byChild?.get(childId);
  if (!rejected) return marker;
  if (
    rejected.dir !== dir ||
    (rejected.sessionId && sessionId && rejected.sessionId !== sessionId)
  ) {
    byChild?.delete(childId);
    return marker;
  }
  if (!marker) return null;
  const hit = markerMetaCache.get(dir);
  const sameIdentity =
    rejected.runId !== null ? marker.runId === rejected.runId : !marker.runId;
  const sameLocation =
    rejected.path !== null && hit?.latestPath === rejected.path;
  if (
    sameIdentity &&
    (sameLocation || rejected.path === null || !hit?.latestPath)
  )
    return null;
  // A different run id/path is the replacement run. Clear the tombstone so
  // later polls can follow that run normally.
  byChild?.delete(childId);
  return marker;
}

function workflowClosedStatus(
  mgr: WorkflowSessionManager,
  childId: number,
  sessionId: string | null = null,
  recordOverride: RpcChildRecord | null = null,
): WorkflowRunStatusDetail {
  const record = recordOverride ?? workflowChildRecord(mgr, childId);
  const currentSession =
    typeof record?.sessionId === "string" && record.sessionId
      ? record.sessionId
      : null;
  const effectiveSession = currentSession || sessionId;
  let fallback = lastWorkflowSessionDir(mgr, childId);
  if (currentSession && currentSession !== sessionId) {
    // Supersede any probe which started for the previous identity. The
    // manager record already carries the replacement id, so only the
    // index-level generation/pending state needs to be invalidated here.
    workflowSessionPending.get(mgr)?.delete(childId);
    const generations = workflowSessionGenerationMap(mgr);
    generations.set(childId, (generations.get(childId) ?? 0) + 1);
    const currentDir = delegationDir(currentSession);
    // A different live session identity invalidates the old fallback too:
    // a dead child with a brand-new session may not have written a marker
    // yet, and must not resurrect the previous session's terminal run.
    fallback = currentDir;
    if (currentDir) {
      rememberWorkflowSessionDir(mgr, childId, currentDir);
      workflowSessionMap(workflowSessionCache, mgr).set(childId, {
        sessionId: currentSession,
        dir: currentDir,
        refreshedAt: Date.now(),
        revision: record?.sessionRevision ?? null,
        sessionFile: record?.sessionFile,
      });
    } else {
      // Do not let a later record with an omitted/unknown session id
      // resurrect the previous session's marker after this replacement was
      // observed. The next get_state (if the child becomes usable) will
      // establish a fresh fallback.
      const oldDir = lastWorkflowSessionDir(mgr, childId);
      if (oldDir) markerMetaCache.delete(oldDir);
      workflowSessionDirs.get(mgr)?.delete(childId);
      workflowSessionCache.get(mgr)?.delete(childId);
    }
  }
  return {
    run: fallback
      ? workflowMarkerForChild(mgr, childId, effectiveSession, fallback)
      : null,
    probe: "closed",
    sessionId: effectiveSession,
  };
}

function workflowSessionMap(
  cache: WeakMap<object, Map<number, WorkflowSessionCacheEntry>>,
  mgr: object,
): Map<number, WorkflowSessionCacheEntry> {
  let byChild = cache.get(mgr);
  if (!byChild) {
    byChild = new Map();
    cache.set(mgr, byChild);
  }
  return byChild;
}

function workflowSessionPendingMap(mgr: object): Map<number, Promise<unknown>> {
  let byChild = workflowSessionPending.get(mgr);
  if (!byChild) {
    byChild = new Map();
    workflowSessionPending.set(mgr, byChild);
  }
  return byChild;
}

function workflowSessionGenerationMap(mgr: object): Map<number, number> {
  let byChild = workflowSessionGeneration.get(mgr);
  if (!byChild) {
    byChild = new Map();
    workflowSessionGeneration.set(mgr, byChild);
  }
  return byChild;
}

/** Invalidate both the session-id memo and the marker memo for a replaced
 *  session/run. The last dir remains as a dead-child fallback, but can never
 *  be used to turn a transient timeout into a confirmed exit. A terminal
 *  marker from before the invalidation is separately suppressed until a
 *  different run is observed; this matters when /workflow keeps the same
 *  session id and the old marker was terminal (which would otherwise stop
 *  the browser's poll before the replacement run appears).
 *
 *  `preserveMarker` is used for child_close itself: closing a child is not a
 *  request to forget its final workflow status. */
export function invalidateWorkflowSession(
  mgr: object | null,
  childId: number,
  options: { preserveMarker?: boolean } = {},
): void {
  if (!mgr) return;
  childId = Number(childId);
  if (!Number.isInteger(childId) || childId <= 0) return;
  const oldDir = lastWorkflowSessionDir(mgr, childId);
  const oldEntry = workflowSessionCache.get(mgr)?.get(childId);
  if (!options.preserveMarker && oldDir) {
    const marker = workflowMarkerOrNull(oldDir);
    if (
      marker &&
      ["ok", "failed", "rejected"].includes(String(marker.status ?? ""))
    ) {
      let byChild = workflowInvalidatedMarkers.get(mgr);
      if (!byChild) {
        byChild = new Map();
        workflowInvalidatedMarkers.set(mgr, byChild);
      }
      byChild.set(childId, {
        dir: oldDir,
        sessionId: oldEntry?.sessionId ?? "",
        runId:
          typeof marker.runId === "string" && marker.runId
            ? marker.runId
            : null,
        path: markerMetaCache.get(oldDir)?.latestPath ?? null,
      });
    }
  }
  try {
    (mgr as Partial<RpcChildManager>).invalidateSessionId?.(childId);
  } catch {
    // The index-level cache is still invalidated below.
  }
  workflowSessionCache.get(mgr)?.delete(childId);
  workflowSessionPending.get(mgr)?.delete(childId);
  const generations = workflowSessionGenerationMap(mgr);
  generations.set(childId, (generations.get(childId) ?? 0) + 1);
  if (oldDir) markerMetaCache.delete(oldDir);
}

type WorkflowFreshnessChange = "unchanged" | "winner" | "other";

/** Compare two stat-only snapshots without reading any marker contents.
 * A change confined to the cached winner can use the single-file refresh
 * path; an added/removed run directory or a change to any other candidate
 * requires a full selection scan. Run-directory identity and metadata are
 * included even when state.json is missing. */
function classifyWorkflowFreshnessChange(
  before: WorkflowRunMarkerFreshness[],
  after: WorkflowRunMarkerFreshness[],
  latestPath: string | null,
): WorkflowFreshnessChange {
  const beforeByName = new Map(before.map((entry) => [entry.name, entry]));
  const afterByName = new Map(after.map((entry) => [entry.name, entry]));
  const names = new Set([...beforeByName.keys(), ...afterByName.keys()]);
  let winnerChanged = false;
  for (const name of names) {
    const oldEntry = beforeByName.get(name);
    const newEntry = afterByName.get(name);
    if (!oldEntry || !newEntry) return "other";
    if (
      oldEntry.runDir !== newEntry.runDir ||
      oldEntry.runDirIno !== newEntry.runDirIno
    )
      return "other";
    const stateChanged =
      oldEntry.stateMtimeMs !== newEntry.stateMtimeMs ||
      oldEntry.stateSize !== newEntry.stateSize ||
      oldEntry.stateCtimeMs !== newEntry.stateCtimeMs ||
      oldEntry.stateIno !== newEntry.stateIno;
    const runDirChanged =
      oldEntry.runDirMtimeMs !== newEntry.runDirMtimeMs ||
      oldEntry.runDirCtimeMs !== newEntry.runDirCtimeMs;
    if (!stateChanged && !runDirChanged) continue;
    // Only a change in the winning run directory can be handled by the
    // existing one-file refresh. Every other candidate is a selection
    // change (or a missing-state publication), so rescan before returning.
    if (oldEntry.statePath !== latestPath) return "other";
    winnerChanged = true;
  }
  return winnerChanged ? "winner" : "unchanged";
}

/**
 * identity-gated read of the newest workflow marker under `dir` (cache shape:
 * see markerMetaCache):
 *   - dir mtime unchanged: refresh the stat-only snapshot for all run dirs;
 *     an unchanged winner identity returns the cached parse without reading
 *     marker JSON, and a winner-only identity change reads/parses ONLY that
 *     one file;
 *   - any added/removed run dir or changed non-winner/missing-state candidate
 *     → the full two-phase scan via newestWorkflowRunMarkerMeta;
 *   - dir mtime unchanged AND no winner was cached → serve a fresh null
 *     cache entry without scanning, but re-scan after a short negative-cache
 *     TTL (a run directory can exist just before its first state.json);
 *   - otherwise (first poll for this dir, or the dir changed) → the full
 *     two-phase scan via newestWorkflowRunMarkerMeta.
 * `statSync(dir)` THROWS when the dir is missing — resolveWorkflowRunState's
 * catch turns that into null and drops this dir's cache entry (the next
 * poll rescans from a fresh stat). A vanished / rewritten winner marker is
 * NOT an error: the code below falls through to a full scan, which may
 * surface an OLDER run's marker.
 */
function latestWorkflowMarker(dir: string): Record<string, unknown> | null {
  const dirMtimeMs = statSync(dir).mtimeMs;
  const hit = markerMetaCache.get(dir);
  if (hit && hit.dirMtimeMs === dirMtimeMs) {
    // The parent mtime gate avoids a scan for the usual new-run case. When
    // it is unchanged, refresh the stat-only snapshot for ALL run dirs:
    // state.json creation does not move the parent mtime, and skipped
    // candidates can be replaced without changing the winning file.
    const currentFreshness = readWorkflowRunMarkerFreshness(dir);
    if (currentFreshness !== null) {
      const change = classifyWorkflowFreshnessChange(
        hit.freshness,
        currentFreshness,
        hit.latestPath,
      );
      if (change === "unchanged") {
        if (
          hit.latestPath === null &&
          Date.now() - hit.scannedAt < WORKFLOW_MARKER_NULL_RESCAN_MS
        )
          return hit.value; // null — fresh negative cache entry
        if (hit.latestPath !== null) return hit.value;
        // An expired negative cache entry still needs its periodic full scan.
      } else if (change === "winner" && hit.latestPath !== null) {
        const currentWinner = currentFreshness.find(
          (entry) => entry.statePath === hit.latestPath,
        );
        if (currentWinner) {
          const sameState =
            currentWinner.stateMtimeMs !== null &&
            currentWinner.stateMtimeMs === hit.latestMtimeMs &&
            currentWinner.stateSize === hit.latestSize &&
            currentWinner.stateCtimeMs === hit.latestCtimeMs &&
            currentWinner.stateIno === hit.latestIno;
          if (sameState) {
            // Only run-directory metadata changed. The winning file is
            // unchanged, so retain its parse and advance the snapshot.
            markerMetaCache.set(dir, {
              ...hit,
              freshness: currentFreshness,
            });
            return hit.value;
          }
          // Rewritten in place, or atomically replaced with a restored
          // mtime: read + parse ONLY that one file. Size + ctime + inode
          // catch rewrites which mtime alone cannot distinguish.
          const data = readWorkflowMarkerFile(hit.latestPath);
          if (data !== null && currentWinner.stateMtimeMs !== null) {
            markerMetaCache.set(dir, {
              ...hit,
              freshness: currentFreshness,
              latestMtimeMs: currentWinner.stateMtimeMs,
              latestSize: currentWinner.stateSize,
              latestCtimeMs: currentWinner.stateCtimeMs,
              latestIno: currentWinner.stateIno,
              value: data,
            });
            return data;
          }
        }
      }
      // Another candidate changed, the winner vanished/became invalid, or
      // the negative cache expired → fall through to a full scan.
    }
  }
  const meta = newestWorkflowRunMarkerMeta(dir);
  let winnerSt: Stats | null = null;
  if (meta.path) {
    try {
      winnerSt = statSync(meta.path);
    } catch {
      // The shared scan already parsed the winner; a concurrent replacement
      // can make this stat fail. The next poll will retry the identity stat.
    }
  }
  markerMetaCache.set(dir, {
    dirMtimeMs,
    freshness: meta.freshness,
    latestPath: meta.path,
    latestMtimeMs: winnerSt?.mtimeMs ?? meta.mtimeMs,
    latestSize: winnerSt?.size ?? null,
    latestCtimeMs: winnerSt?.ctimeMs ?? null,
    latestIno: winnerSt?.ino ?? null,
    value: meta.value,
    scannedAt: Date.now(),
  });
  return meta.value;
}

/**
 * Read + parse ONE run-state marker path; null unless it parses to a
 * non-array object with `command === "workflow"` (the same winner check
 * the full scan applies). A vanished / mid-write / overwritten file
 * resolves to null (never throws) — the caller then falls through to a
 * full scan, which decides what, if anything, is the newest workflow.
 */
function readWorkflowMarkerFile(path: string): Record<string, unknown> | null {
  let data: unknown;
  try {
    data = JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch {
    return null;
  }
  if (
    data !== null &&
    typeof data === "object" &&
    !Array.isArray(data) &&
    (data as Record<string, unknown>).command === "workflow"
  ) {
    return data as Record<string, unknown>;
  }
  return null;
}

/** Resolve a run marker together with the probe's liveness semantics. A
 *  rejected get_state is transient unless listChildren confirms that this
 *  exact child is dead/closed. In particular, never infer an exit from the
 *  error message: RPCs can time out while the child is still ready. */
export async function resolveWorkflowRunStatus(
  mgr: WorkflowSessionManager | null,
  childId: number,
): Promise<WorkflowRunStatusDetail> {
  childId = Number(childId);
  if (!Number.isInteger(childId) || childId <= 0)
    return { run: null, probe: "transient", sessionId: null };
  if (!mgr) return { run: null, probe: "transient", sessionId: null };
  const initialRecord = workflowChildRecord(mgr, childId);
  const cached = workflowSessionCache.get(mgr)?.get(childId);
  // Session id/file changes are identity changes for managers which do not
  // expose sessionRevision (small test/standalone adapters). Check this
  // before the closed fast path too: a dead replacement must not resurrect
  // the previous session's terminal marker.
  const identityChanged = Boolean(
    cached &&
    initialRecord &&
    ((workflowRecordHas(initialRecord, "sessionId") &&
      initialRecord.sessionId !== undefined &&
      cached.sessionId !== initialRecord.sessionId) ||
      (workflowRecordHas(initialRecord, "sessionRevision") &&
        initialRecord.sessionRevision !== undefined &&
        cached.revision !== initialRecord.sessionRevision) ||
      (workflowRecordHas(initialRecord, "sessionFile") &&
        initialRecord.sessionFile !== undefined &&
        cached.sessionFile !== initialRecord.sessionFile)),
  );
  if (identityChanged) {
    const previousSessionId = cached?.sessionId ?? null;
    invalidateWorkflowSession(mgr, childId);
    if (workflowChildClosed(initialRecord)) {
      return workflowClosedStatus(
        mgr,
        childId,
        previousSessionId,
        initialRecord,
      );
    }
  }
  if (workflowChildClosed(initialRecord)) {
    return workflowClosedStatus(mgr, childId, cached?.sessionId ?? null);
  }

  const entry = workflowSessionCache.get(mgr)?.get(childId);
  const generation = workflowSessionGenerationMap(mgr).get(childId) ?? 0;
  const fresh =
    entry && Date.now() - entry.refreshedAt < WORKFLOW_SESSION_REFRESH_MS;
  let cachedMarker: Record<string, unknown> | null = null;
  let cachedTerminal = false;
  if (fresh) {
    const currentDir = delegationDir(entry.sessionId);
    if (!currentDir) {
      // The cached session directory disappeared: do not turn that into a
      // confirmed no-run/terminal response. Invalidate and retry the RPC on
      // the next poll so a replacement session can be discovered.
      invalidateWorkflowSession(mgr, childId);
      return { run: null, probe: "transient", sessionId: null };
    }
    cachedMarker = workflowMarkerForChild(
      mgr,
      childId,
      entry.sessionId,
      currentDir,
    );
    cachedTerminal = Boolean(
      cachedMarker &&
      ["ok", "failed", "rejected"].includes(String(cachedMarker.status ?? "")),
    );
    if (!cachedTerminal) {
      // Running/no-marker polls reuse the session id. A terminal marker is
      // different: revalidate the RPC once so a timeout cannot turn that
      // cached terminal value into a confirmed exit on the next poll.
      return { run: cachedMarker, probe: "ok", sessionId: entry.sessionId };
    }
  }
  let sessionId: string | null =
    fresh && !cachedTerminal ? entry.sessionId : null;

  if (!sessionId) {
    const pendingByChild = workflowSessionPendingMap(mgr);
    let request = pendingByChild.get(childId);
    if (!request) {
      request = Promise.resolve().then(() => mgr.getSessionId(childId));
      pendingByChild.set(childId, request);
      // Remove the shared entry when the RPC settles, not when one waiter
      // resumes. Otherwise a third poll can start a duplicate RPC while the
      // other waiters are still finishing the same request.
      request
        .finally(() => {
          if (pendingByChild.get(childId) === request) {
            pendingByChild.delete(childId);
          }
        })
        .catch(() => {});
    }
    try {
      const raw = await request;
      const currentRecord = workflowChildRecord(mgr, childId);
      if (
        (workflowSessionGenerationMap(mgr).get(childId) ?? 0) !== generation
      ) {
        // A newer invalidation already superseded this request. In
        // particular, do not invalidate the newer request's pending slot
        // again here (which could otherwise cause an invalidation storm).
        return { run: null, probe: "transient", sessionId: null };
      }
      if (workflowChildClosed(currentRecord)) {
        return workflowClosedStatus(mgr, childId, entry?.sessionId ?? null);
      }
      if (workflowRecordSessionChanged(initialRecord, currentRecord)) {
        // The session changed while the RPC was in flight. Do not cache or
        // render the result for the previous identity; the next poll retries.
        invalidateWorkflowSession(mgr, childId);
        return { run: null, probe: "transient", sessionId: null };
      }
      if (typeof raw !== "string" || raw.length === 0) {
        const fallback = entry?.dir ?? lastWorkflowSessionDir(mgr, childId);
        return {
          run: fallback
            ? workflowMarkerForChild(
                mgr,
                childId,
                entry?.sessionId ?? null,
                fallback,
              )
            : null,
          probe: "transient",
          sessionId: entry?.sessionId ?? null,
        };
      }
      sessionId = raw;
      const dir = delegationDir(sessionId);
      if (!dir) {
        return { run: null, probe: "ok", sessionId };
      }
      rememberWorkflowSessionDir(mgr, childId, dir);
      workflowSessionMap(workflowSessionCache, mgr).set(childId, {
        sessionId,
        dir,
        refreshedAt: Date.now(),
        revision: initialRecord?.sessionRevision ?? null,
        sessionFile: initialRecord?.sessionFile,
      });
      return {
        run: workflowMarkerForChild(mgr, childId, sessionId, dir),
        probe: "ok",
        sessionId,
      };
    } catch {
      const currentRecord = workflowChildRecord(mgr, childId);
      if (
        (workflowSessionGenerationMap(mgr).get(childId) ?? 0) !== generation
      ) {
        return { run: null, probe: "transient", sessionId: null };
      }
      const confirmedClosed =
        workflowChildClosed(currentRecord) ||
        workflowChildClosed(initialRecord);
      if (confirmedClosed) {
        return workflowClosedStatus(mgr, childId, entry?.sessionId ?? null);
      }
      if (workflowRecordSessionChanged(initialRecord, currentRecord)) {
        invalidateWorkflowSession(mgr, childId);
        return { run: null, probe: "transient", sessionId: null };
      }
      // Keep the last known marker visible if one exists, but explicitly
      // mark the probe transient so the browser keeps its polling timer.
      const fallback = entry?.dir ?? lastWorkflowSessionDir(mgr, childId);
      return {
        run: fallback
          ? workflowMarkerForChild(
              mgr,
              childId,
              entry?.sessionId ?? null,
              fallback,
            )
          : null,
        probe: "transient",
        sessionId: entry?.sessionId ?? null,
      };
    }
  }

  const dir = delegationDir(sessionId) ?? entry?.dir;
  if (!dir) return { run: null, probe: "ok", sessionId };
  return {
    run: cachedMarker ?? workflowMarkerForChild(mgr, childId, sessionId, dir),
    probe: "ok",
    sessionId,
  };
}

/** Backwards-compatible marker-only callback for embedders which do not
 *  need the probe metadata. */
export async function resolveWorkflowRunState(
  mgr: WorkflowSessionManager | null,
  childId: number,
): Promise<Record<string, unknown> | null> {
  return (await resolveWorkflowRunStatus(mgr, childId)).run;
}

/**
 * Bounded, read-only access to a delegated subagent transcript sidecar.
 *
 * The browser already receives these paths in delegation/workflow ledger
 * entries and workflow node markers. Do not turn that into an arbitrary
 * file-read API: resolve both the root and the candidate through symlinks,
 * require a .jsonl file below the delegation root, and read only the same
 * bounded tail window used by the fleet's dead-member replay.
 */
export const DELEGATION_TRANSCRIPT_HISTORY_LIMIT = 200;
export const DELEGATION_TRANSCRIPT_REPLAY_BYTES = 512 * 1024;

export function readDelegationTranscript(path: unknown): {
  history: Array<Record<string, unknown>>;
  historyLimit: number;
  truncated: boolean;
} | null {
  if (typeof path !== "string" || !path.endsWith(".jsonl")) return null;
  try {
    const root = realpathSync(delegationsRoot());
    const candidate = realpathSync(path);
    const rel = relative(root, candidate);
    if (
      !rel ||
      rel === ".." ||
      rel.startsWith(`..${sep}`) ||
      isAbsolute(rel) ||
      !candidate.endsWith(".jsonl")
    ) {
      return null;
    }
    const st = statSync(candidate);
    if (!st.isFile()) return null;
    const entries = tailWindowEntries(
      candidate,
      st.size,
      DELEGATION_TRANSCRIPT_REPLAY_BYTES,
    );
    if (!entries) return null;
    return {
      history: entries.slice(-DELEGATION_TRANSCRIPT_HISTORY_LIMIT),
      historyLimit: DELEGATION_TRANSCRIPT_HISTORY_LIMIT,
      truncated:
        st.size > DELEGATION_TRANSCRIPT_REPLAY_BYTES ||
        entries.length > DELEGATION_TRANSCRIPT_HISTORY_LIMIT,
    };
  } catch {
    // Missing sidecars are normal while a child is starting, and unreadable
    // paths must never take down the dashboard's transcript pane.
    return null;
  }
}

const STARTED_AT = Date.now();
/**
 * Per-process instance token (per PROCESS, not per session): rides my
 * member entry + owner claim, is validated at op delivery (queueOp/
 * popMyOps) and by the tailer sync (fleet-bridge), and is passed to web
 * children via LITTLE_CODER_OWNER_TOKEN so a child can tell "my owner
 * renewed late" from "my owner's pid was recycled". See the header
 * comment of _shared/webui-state.mjs.
 *
 * MINTED ONCE PER PROCESS via globalThis, NOT once per module evaluation:
 * pi RE-IMPORTS this module on /reload (and on a cross-cwd session switch
 * — the loader clears its extension-module cache when the cwd changes).
 * A token rotation within one process would look to every spawned web
 * child exactly like "the owner's pid was recycled" (their owner-liveness
 * check keys on pid + token) — 30 s after the re-import every child would
 * shut itself down. The pid-recycling defense is unaffected: a REUSED pid
 * belongs to a different process with a fresh globalThis and thus a
 * different token.
 */
const MEMBER_TOKEN_GLOBAL_KEY = "__littleCoderWebUiMemberToken";
export const MY_MEMBER_TOKEN: string = (() => {
  const g = globalThis as Record<string, unknown>;
  const existing = g[MEMBER_TOKEN_GLOBAL_KEY];
  if (typeof existing === "string" && existing.length > 0) return existing;
  const fresh = randomUUID();
  g[MEMBER_TOKEN_GLOBAL_KEY] = fresh;
  return fresh;
})();
/** Owner tick interval (ms). A3 timing invariant (tested in index.test.ts):
 *  OWNER_MISMATCH_GRACE * TICK_MS === MAX_OWNER_AGE_MS (6 * 5000 = 30000). */
export const TICK_MS = 5_000;
/** Consecutive owner-mismatch ticks before a web child concludes its owner's
 *  pid was reused and shuts down. Part of the A3 timing invariant above. */
export const OWNER_MISMATCH_GRACE = 6;
const OPS_POLL_MS = 500;
const HEALTH_TIMEOUT_MS = 500;
/** Consecutive failed health probes before the server is closed+restarted. */
const HEALTH_PROBE_FAILURES = 3;

/** True when this process is an RPC member spawned BY the web-UI. */
function isWebChild(): boolean {
  return process.env.LITTLE_CODER_WEB_CHILD === "1";
}

function webChildOwnerPid(): number | undefined {
  const n = Number(process.env.LITTLE_CODER_OWNER_PID ?? 0);
  return Number.isInteger(n) && n > 0 ? n : undefined;
}

/** The owner's instance token, set by the owner at spawn (new owners only;
 *  undefined for children of legacy owners — the token check then falls
 *  back to the pid-only rule). */
function webChildOwnerToken(): string | undefined {
  const t = process.env.LITTLE_CODER_OWNER_TOKEN;
  return typeof t === "string" && t.length > 0 ? t : undefined;
}

function isBoundPort(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value > 0 &&
    value <= 65535
  );
}

/** Resolve the socket port, preferring the live handle and then the
 *  persisted owner endpoint. This is the port used by every health probe. */
function actualServerPort(handle: WebUiServerHandle | null): number {
  try {
    const handlePort = handle?.port;
    if (isBoundPort(handlePort)) return handlePort;
  } catch {
    // A broken/injected handle must not take down the owner tick; use the
    // persisted endpoint or configured fallback below.
  }
  const recorded = readWebUiState()?.owner?.port;
  if (isBoundPort(recorded)) return recorded;
  return getWebUiPort();
}

async function healthCheck(port: number, ownerPid: number): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, {
      signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
    });
    const body = (await res.json()) as { ok?: boolean; ownerPid?: number };
    return body.ok === true && body.ownerPid === ownerPid;
  } catch {
    return false;
  }
}

// ── fleet state (module scope) ─────────────────────────────────────────────

/**
 * The live session instance for THIS process. pi re-runs the factory per
 * session (see the header SESSION-REPLACEMENT MODEL), so every per-session
 * bit lives here. `fleet.current` is re-pointed on session_start and
 * cleared on the instance's session_shutdown; ALL background work (the 5 s
 * tick, the 500 ms ops poll, the owner controls) resolves ctx/pi through
 * `fleet.current` — never through a captured per-session reference, because
 * a torn-down session's ctx (and its runner's runtime) is invalidated and
 * using it throws.
 */
interface FleetInstance {
  pi: ExtensionAPI;
  retainedCtx: ExtensionContext | null;
  mode: "tui" | "rpc" | "json" | "print" | null;
  webChild: boolean;
  subagent: boolean;
  childOwnerPid: number | undefined;
  childOwnerToken: string | undefined;
  /** R3 (pid-reuse): consecutive mismatched orphan checks for THIS
   *  session instance (per-instance, not module-scope: the check keys on
   *  this instance's spawn-time env, and the counter must not accumulate
   *  across a process's sessions). */
  ownerMismatchStreak: number;
}

/**
 * Fleet-lifetime state, SHARED by every factory invocation in this process
 * (module scope — see the header SESSION-REPLACEMENT MODEL). It survives a
 * same-cwd /new, /resume, /fork (the successor instance re-points
 * `current`), and is fully torn down on "quit" (process exit) and "reload"
 * (a fresh module scope rebuilds from scratch).
 */
const fleet = {
  /** The live session instance (session_start sets, session_shutdown
   *  clears). Null during the (millisecond) replacement gap and while a
   *  detached module scope awaits a successor that never comes in this
   *  scope. */
  current: null as FleetInstance | null,
  server: null as WebUiServerHandle | null,
  /** Actual port to reuse after a health-driven restart (not config 0). */
  restartPort: null as number | null,
  isOwner: false,
  tickTimer: null as NodeJS.Timeout | null,
  opsTimer: null as NodeJS.Timeout | null,
  tickRunning: false,
  /** In-flight tick promise, so command handlers can await the actual bind. */
  tickPromise: null as Promise<void> | null,
  refreshCommands: null as (() => void) | null,
  /** /quit latch (process is exiting): no background pass may re-claim or
   *  rebind after the teardown. */
  shuttingDown: false,
  /** Consecutive failed health probes (server lifetime — module scope
   *  with the server). */
  unhealthyStreak: 0,
  activeRpcMgr: null as RpcChildManager | null,
  activeOwnerControls: null as OwnerControls | null,
  /** Single shared whitelist instance: the command handlers AND the owner
   *  server operate on the same object, so the allowlist never drifts.
   *  Module scope (not per-instance) because the server outlives session
   *  replacement while commands are re-registered per session. */
  whitelist: createDirWhitelist(),
  /** Detach watchdog (see session_shutdown): unref'd timer that tears the
   *  fleet down if no successor instance re-attaches in THIS module scope
   *  (the re-imported-module case — cross-cwd switch). */
  detachWatchdog: null as NodeJS.Timeout | null,
};

/** How long a detached module scope keeps the fleet alive while awaiting a
 *  successor instance's session_start. Same-cwd replacements re-attach
 *  within milliseconds (pi creates the successor session's runtime — and
 *  thus re-runs the factory — BEFORE firing session_start). If the timer
 *  wins instead, no successor exists in this module scope (the module was
 *  re-imported for a cross-cwd switch) and the fleet must tear down, or
 *  the old server squats the port and the old owner entry keeps renewing
 *  forever. Must be < MAX_OWNER_AGE_MS (30 s) so the fresh module scope
 *  re-claims promptly after the release. Exported for tests (the watchdog
 * is fired deterministically via the captured setTimeout callback). */
export const DETACH_TEARDOWN_MS = 10_000;

/** Terminal notify: route to the LIVE session's UI. Silent while detached
 *  (no live session) — a notification must never throw into a tick. */
const notify = (message: string, type?: "info" | "warning" | "error") => {
  const ctx = fleet.current?.retainedCtx;
  if (!ctx?.hasUI) return;
  try {
    ctx.ui.notify(message, type ?? "info");
  } catch {
    // notify must never break a tick
  }
};

/** Bind failed: probe /health to identify the squatter and notify with
 *  its pid; fetch failure (refused/wedged/timeout) → generic message +
 *  lsof hint. Called on EVERY consecutive bind failure — the old
 *  one-shot latch went silent after the first failure, leaving a wedged
 *  owner squatting the port a permanent, un-surfaced outage. */
async function notifyPortBusy(): Promise<void> {
  // A health-driven restart reuses the actual ephemeral port. On the initial
  // port-0 bind failure, prefer another owner's persisted endpoint when one
  // is available; otherwise retain the configured-port fallback.
  const configured = getWebUiPort();
  const recorded = readWebUiState()?.owner?.port;
  const port = isBoundPort(fleet.restartPort)
    ? fleet.restartPort
    : configured === 0 && isBoundPort(recorded)
      ? recorded
      : configured;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, {
      signal: AbortSignal.timeout(750),
    });
    const body = (await res.json()) as { ownerPid?: number };
    if (typeof body.ownerPid === "number") {
      notify(
        `web-UI: port ${port} busy — held by pid ${body.ownerPid} (the recorded owner is stale; kill it or use /web-ui force-release; lsof -i :${port})`,
        "warning",
      );
      return;
    }
  } catch {
    // no /health answer — generic message below
  }
  notify(
    `web-UI: port ${port} is busy — not owning the server (lsof -i :${port} to find the holder)`,
    "warning",
  );
}

function myMemberFields(inst: FleetInstance) {
  const { retainedCtx, webChild, subagent, childOwnerPid } = inst;
  // The retained ctx of the LIVE session — safe: myMemberFields is only
  // ever called from the tick while fleet.current is set (session_start
  // re-points it; session_shutdown clears it before any further tick).
  const sm = retainedCtx?.sessionManager;
  const sessionFile = sm?.getSessionFile();
  const sessionName = sm?.getSessionName();
  // A4: the launcher sets LITTLE_CODER_WEB_CHILD_ID on web-UI children;
  // include it only when it parses to a positive integer (the owner uses
  // it to correlate manager children ↔ grandchild pids unambiguously).
  const wcid = Number(process.env.LITTLE_CODER_WEB_CHILD_ID ?? 0);
  // Hoisted (finding 8): the old spread called subagentParentPid() TWICE
  // per myMemberFields() (condition + value). The helper memoizes, so
  // this was only wasted calls — but the single call is the point of the
  // memo, and the double call made that invisible at the call site.
  const parentPid = subagent ? subagentParentPid() : undefined;
  return {
    pid: process.pid,
    startedAt: STARTED_AT,
    cwd: retainedCtx?.cwd ?? process.cwd(),
    // Subagent members register as "print" UNCONDITIONALLY: the real
    // subagent runner hardcodes `--mode json` (subagent tool runner), so
    // a non-print subagent mode must NOT be coerced to "tui" — "tui"
    // would make them owner-election candidates. Election filters on
    // mode === "tui", so "print" is display-only (findings 1+2).
    mode: webChild ? "web-rpc" : subagent ? "print" : "tui",
    // Per-process instance token (see MY_MEMBER_TOKEN): persists in the
    // member entry; a same-pid re-registration under a foreign token
    // (recycled pid) replaces the entry wholesale instead of merging.
    token: MY_MEMBER_TOKEN,
    ...(childOwnerPid ? { parentPid: childOwnerPid } : {}),
    // Subagent: flag for the UI's grouping + best-effort grandparent pid
    // (parent pi runtime — the direct parent is the launcher wrapper).
    // Omitted when unresolvable (non-Linux / procfs unavailable): the UI
    // then shows the subagent as a standalone card. Memoized in the
    // helper — the grandparent pid is constant for this process's life.
    ...(subagent
      ? {
          subagent: true,
          ...(parentPid !== undefined ? { parentPid } : {}),
        }
      : {}),
    ...(Number.isInteger(wcid) && wcid > 0 ? { webChildId: wcid } : {}),
    ...(sessionFile ? { sessionFile } : {}),
    ...(sessionName ? { sessionName } : {}),
  };
}

/** One full 5 s pass: setting gate → member refresh → election → server.
 *  Never runs two passes concurrently (interval + session_start + command
 *  handlers all invoke tick; concurrent passes would race on
 *  server/isOwner). */
async function tickOnce(): Promise<void> {
  if (fleet.shuttingDown || fleet.tickRunning) return;
  fleet.tickRunning = true;
  try {
    // The live session instance — or null while detached (the
    // millisecond replacement gap, or a detached module scope awaiting a
    // successor). Every ctx/pi access below goes through it; a stale
    // (torn-down) session's ctx is never touched.
    const inst = fleet.current;

    // Orphan cleanup: a web-UI child whose owner died lives forever
    // otherwise. Checked BEFORE the setting gate so it runs even if the
    // setting flips off in the meantime. shutdown() is terminal.
    //
    // Fast path: the owner pid is genuinely dead → shut down now
    // (unchanged).
    if (
      inst?.webChild &&
      inst.childOwnerPid !== undefined &&
      !pidAlive(inst.childOwnerPid)
    ) {
      inst.ownerMismatchStreak = 0; // the fast path takes over
      notify(
        "web-UI: owner process is gone — exiting this web-UI child",
        "warning",
      );
      // In pi RPC mode ctx.shutdown() NEVER exits the process without
      // further RPC traffic — the child would linger as a zombie holding
      // its concurrency slot. A hard exit is the reliable terminal path.
      // (Finding 8: nothing runs after exit() — in particular no
      // removeMember — so this child's member entry stays in the state
      // file. That is BY DESIGN: dead-pid reaping self-heals it on the
      // next live member's registerMember (≤ one 5 s tick), and an
      // unclean half-write after a terminal exit would be worse.)
      process.exit(0);
    }
    // Slow path: the owner pid is ALIVE but the state file no longer
    // records it as owner. pidAlive alone can't tell "the real owner
    // renewed late" from "the owner was SIGKILLed and its pid was
    // REUSED by an unrelated process" — the reused pid keeps this child
    // alive forever (the new owner's manager has no record of it, so
    // the H6 grandchild sweep can't reach it either). The owner entry
    // is renewed every 5 s by the live owner (MAX_OWNER_AGE_MS 30 s
    // staleness), so a stale/mismatched entry means the recorded owner
    // is no longer actively owning. The INSTANCE TOKEN closes the one
    // case the pid check alone can't see: the owner's pid reused by ANOTHER
    // little-coder instance that re-claimed — the pid still matches, but
    // the owner entry's token (or its absence) does not match the one my
    // owner set at spawn. (childOwnerToken undefined = legacy owner →
    // pid-only rule, unchanged.) NOTE: a brief ownerless fleet is NOT an
    // orphan — the grace window (OWNER_MISMATCH_GRACE consecutive ticks,
    // one full staleness window) rides out election gaps where owner is
    // briefly null during failover. Only pid-reuse is the accepted-risk
    // case this check closes.
    if (inst?.webChild && inst.childOwnerPid !== undefined) {
      const ownerRec = readWebUiState()?.owner;
      const ownerMatches =
        ownerRec?.pid === inst.childOwnerPid &&
        (inst.childOwnerToken === undefined ||
          (ownerRec !== undefined && ownerRec.token === inst.childOwnerToken));
      if (ownerMatches) {
        inst.ownerMismatchStreak = 0;
      } else {
        inst.ownerMismatchStreak += 1;
        if (inst.ownerMismatchStreak >= OWNER_MISMATCH_GRACE) {
          notify(
            "web-UI: recorded owner is stale (pid reuse suspected) — exiting this web-UI child",
            "warning",
          );
          // Hard exit — same reason as the fast path above: in RPC mode
          // ctx.shutdown() does not terminate the process.
          process.exit(0);
        }
      }
    }
    const enabled = readWebUiSetting();
    if (!enabled) {
      await stopAll(true);
      return;
    }
    if (!inst) {
      // Detached: nothing to refresh (the successor's session_start
      // fires its own immediate tick; the watchdog covers the case where
      // no successor comes in this module scope).
      return;
    }

    // Enabled: keep my membership fresh (TUI, web children, subagents).
    await registerMember(myMemberFields(inst));

    // INVARIANT (finding 1 — the old guard was a no-op for subagents):
    // web children, subagents, and non-tui members ONLY refresh
    // membership above — they NEVER run the ops poll, the HTTP server,
    // or the owner election below. The old form `webChild ||
    // (mode !== "tui" && !subagent)` let a non-print subagent fall
    // through to claimOwnerIfWinner (PoC-confirmed: a subagent won the
    // owner slot). Owner election's mode === "tui" filter is the
    // backstop, but a subagent must not even reach the election path.
    if (inst.webChild || inst.subagent || inst.mode !== "tui") return;
    if (!fleet.opsTimer) {
      fleet.opsTimer = setInterval(() => void opsPoll(), OPS_POLL_MS);
      fleet.opsTimer.unref?.();
    }

    if (fleet.isOwner) {
      // Join manager child ↔ grandchild pid by the child's UNIQUE id (A4):
      // the manager matches a live child by `c.id === childId` (exact match,
      // first registration wins — see rpc-children.ts). A member without
      // webChildId (an OLD-version child) passes null → manager no-op, so
      // the H6 orphan sweep simply can't reach that grandchild (documented,
      // accepted).
      // Replaces the old cwd match: two children in the SAME allowed dir
      // (legal) cross-attributed, and the H6 sweep could SIGKILL the
      // wrong live session. Cheap: one readMembers() + a small loop, once
      // per 5 s tick.
      for (const m of readMembers()) {
        if (
          m.mode === "web-rpc" &&
          typeof m.pid === "number" &&
          typeof m.cwd === "string" &&
          // Cross-manager child-id reuse guard: manager ids restart at 1
          // per manager instance, so after an owner failover a LINGERING
          // old-owner member (reaped within ~5-10 s) reporting
          // webChildId 1 would be attributed to the NEW manager's child
          // #1 (first-registration-wins, exact id match) and the H6
          // sweep could SIGTERM the wrong grandchild. Old-owner
          // children report the OLD owner's pid; our own children report
          // this owner's pid. (The full fix — instance-unique join
          // tokens — is a tracked follow-up.)
          m.parentPid === process.pid
        ) {
          fleet.activeRpcMgr?.noteRuntimePid(
            typeof m.webChildId === "number" ? m.webChildId : null,
            m.pid,
          );
        }
      }
      // Self-heal: health-probe, restart the server if needed, re-assert.
      // Require HEALTH_PROBE_FAILURES consecutive failures before closing:
      // a single flaky 500 ms probe must not close the server (which used
      // to SIGTERM every spawned RPC child on rebind).
      const healthy = fleet.server
        ? await healthCheck(actualServerPort(fleet.server), process.pid)
        : false;
      if (healthy) {
        fleet.unhealthyStreak = 0;
      } else {
        fleet.unhealthyStreak += 1;
        if (fleet.unhealthyStreak >= HEALTH_PROBE_FAILURES && fleet.server) {
          // Preserve the kernel-assigned port across a health restart. Using
          // getWebUiPort() here would turn a port-0 deployment back into an
          // ephemeral bind (and health checks would probe 0).
          fleet.restartPort = actualServerPort(fleet.server);
          fleet.server.close();
          fleet.server = null;
          fleet.unhealthyStreak = 0;
        }
      }
      if (!fleet.server) {
        try {
          fleet.server = await startServer(
            isBoundPort(fleet.restartPort) ? fleet.restartPort : undefined,
          );
        } catch {
          fleet.server = null;
        }
      }
      if (fleet.server) {
        const res = await assertOwner(process.pid, STARTED_AT, MY_MEMBER_TOKEN);
        if (res.ok) {
          // assertOwner renewed our entry in place (already-owner) or
          // re-claimed it when the owner slot was null (e.g. after a
          // force-release) — either way we own it. A fresh claim has no
          // endpoint yet, so publish the live handle as well.
          if (fleet.server) {
            await updateWebUiBinding(
              process.pid,
              fleet.server.host ?? "127.0.0.1",
              fleet.server.port,
            );
          }
          fleet.isOwner = true;
        } else if (res.reason === "owner-live") {
          // WE LOST OWNERSHIP to a live claim: our renewedAt aged out
          // (stale re-claim by another member) or a force-release let a
          // new claim land. Step down: closing our server + SIGTERMing
          // our children frees the port for the winning claimant (the
          // children's owner-liveness tick would orphan-kill them anyway).
          await stopAll(false);
          fleet.isOwner = false;
        }
      } else {
        // Bind failed (foreign squatter): never hold ownership without a
        // server — release so a successor can claim+bind next tick.
        // Re-notify on EVERY consecutive failure (no one-shot latch):
        // a wedged owner squatting the port is a permanent outage and
        // must keep surfacing in the terminal, with the holder's pid
        // when /health answers.
        await releaseOwner(process.pid);
        fleet.isOwner = false;
        await notifyPortBusy();
      }
      return;
    }

    // Not the owner: claim when I am the winner (no live owner + oldest
    // startedAt / lower pid). On a win, bind the server FIRST-class: a
    // failed bind releases the claim this tick (retried next tick).
    //
    // m4 (/web-ui off race): the off command's stopAll can land in the
    // await gaps between the setting read at the top of this tick and
    // this election — without the re-read, a stale tick would re-claim +
    // rebind after the user disabled the feature. Re-read the setting
    // synchronously (one cheap read) right before the claim: if it
    // flipped off, the off command owns the shutdown and this tick
    // backs off. Residual exposure (an off landing between a won
    // election and the bind) is bounded by one 5 s tick — the off
    // command's stopAll is the source of truth and the next tick's
    // top-of-tick disabled path self-stops.
    if (!readWebUiSetting()) return;
    const claim = await claimOwnerIfWinner(
      process.pid,
      STARTED_AT,
      MY_MEMBER_TOKEN,
    );
    if (!claim.ok) return;
    try {
      fleet.server = await startServer();
      fleet.isOwner = true;
    } catch {
      await releaseOwner(process.pid);
      fleet.isOwner = false;
      await notifyPortBusy();
    }
  } finally {
    fleet.tickRunning = false;
  }
}

async function tick(requestedEnabled = false): Promise<void> {
  // Return the SAME in-flight pass to command handlers. In particular,
  // `/web-ui on` can await the listen callback and then print the real
  // ephemeral URL instead of printing configured port 0. A pass can, however,
  // have read enabled=false before the on command persisted its setting. After
  // awaiting that pass, verify the requested state and run one fresh pass when
  // the server still needs to be started. The follow-up bound prevents a bind
  // failure from turning into an unbounded retry loop.
  let awaitedInFlight = false;
  let followedUp = false;
  for (;;) {
    const inFlight = fleet.tickPromise;
    if (inFlight) {
      awaitedInFlight = true;
      await inFlight;
      // The raw tickOnce promise can resolve before the first tick() wrapper's
      // finally callback runs. It is complete now, so clear only that exact
      // promise; a newer pass must never be cleared by this waiter.
      if (fleet.tickPromise === inFlight) fleet.tickPromise = null;
      // A timer or another command may have queued a newer pass while this
      // waiter was suspended. Do not report enabled until that pass has also
      // finished its listen/persist work.
      if (fleet.tickPromise) {
        awaitedInFlight = true;
        continue;
      }
    } else {
      const promise = tickOnce();
      fleet.tickPromise = promise;
      try {
        await promise;
      } finally {
        if (fleet.tickPromise === promise) fleet.tickPromise = null;
      }
    }
    if (
      requestedEnabled &&
      awaitedInFlight &&
      !followedUp &&
      !fleet.shuttingDown &&
      readWebUiSetting() &&
      !fleet.server
    ) {
      followedUp = true;
      continue;
    }
    return;
  }
}

function ensureTick(): void {
  if (fleet.tickTimer) return;
  fleet.tickTimer = setInterval(() => void tick(), TICK_MS);
  fleet.tickTimer.unref?.();
}

function stopOpsPoll(): void {
  if (fleet.opsTimer) {
    clearInterval(fleet.opsTimer);
    fleet.opsTimer = null;
  }
}

/** Stop everything: ops poll, server, RPC children + controls. When
 *  `releaseOwnership` is true and this process owns it, the owner entry
 *  is released so a successor can claim immediately; when the server is
 *  closed while owning, `isOwner` is always cleared. */
async function stopAll(releaseOwnership: boolean): Promise<void> {
  stopOpsPoll();
  if (fleet.server) {
    fleet.server.close();
    fleet.server = null;
  }
  fleet.restartPort = null;
  if (fleet.activeRpcMgr) {
    try {
      fleet.activeRpcMgr.close();
    } catch {
      // ignore
    }
    fleet.activeRpcMgr = null;
    fleet.activeOwnerControls = null;
  }
  if (fleet.isOwner) {
    // Accepted race: a concurrent tick() may re-claim ownership in the gap
    // before releaseOwner lands; it self-heals within one 5 s tick. Do NOT
    // "fix" this by reordering/adding a lock — that inverts the lock.
    if (releaseOwnership) await releaseOwner(process.pid);
    fleet.isOwner = false;
  }
}

/** Bind the owner server with the P3 control surface + RPC child manager.
 *  Reuses the existing manager/controls when present — a rebind after a
 *  flaky health probe must NOT SIGTERM the spawned children. Only
 *  stopAll() clears them.
 *
 *  The controls resolve pi/ctx LAZILY through fleet.current (the live
 *  session instance), so they stay correct across a same-cwd session
 *  replacement without rebinding. */
async function startServer(restartPort?: number): Promise<WebUiServerHandle> {
  fleet.activeOwnerControls ??= createOwnerControls(
    () => fleet.current?.pi ?? null,
    () => fleet.current?.retainedCtx ?? null,
  );
  fleet.activeRpcMgr ??= createRpcChildManager({
    listAllowedDirs: () => fleet.whitelist.list(),
    listSessionsForCwd: (cwd) => listSessionsForCwd(cwd),
    // Spawned children learn my instance token (LITTLE_CODER_OWNER_TOKEN)
    // so their owner-liveness check survives an owner pid reuse by
    // ANOTHER little-coder instance (pid match alone can't see it).
    ownerToken: MY_MEMBER_TOKEN,
  });
  const handle = await startWebUiServer({
    // Initial bind uses the resolved configuration. A health restart passes
    // the actual bound port explicitly, so port 0 never leaks into restart
    // or health logic.
    port: restartPort ?? getWebUiPort(),
    staticDir: WWW_DIR,
    ownerPid: process.pid,
    ownerControls: fleet.activeOwnerControls,
    rpcMgr: fleet.activeRpcMgr,
    // Arity/`this`-safe wrappers (the server just calls fn(dir)).
    addAllowedDir: (dir: string) => fleet.whitelist.add(dir),
    removeAllowedDir: (dir: string) => fleet.whitelist.remove(dir),
    // Workflow ops: the agent catalog for the editor's subagent node
    // inspector (the TS extension tree — server.mjs is plain ESM). The
    // editor only needs identity + defaults, so the heavy fields
    // (systemPrompt, filePath, tools) stay out of the HTTP payload.
    // Project-agent DESCRIPTIONS are redacted for an untrusted repo —
    // the SAME policy + shared placeholder string the subagent tool
    // applies (the repo writes the description, so an untrusted one must
    // not leak into the dashboard). readSettings is mtime/size-gated,
    // and is skipped entirely when the catalog has no project agents.
    workflowAgents: (cwd: string) => {
      const catalog = discoverAgentCatalog(cwd);
      const dir = projectAgentsDirFor(catalog);
      const agents = redactProjectAgents(
        catalog,
        dir ? areProjectAgentsTrusted(readSettings(), dir) : true,
      );
      return agents.map((a) => ({
        name: a.name,
        description: a.description,
        source: a.source,
        ...(a.model ? { model: a.model } : {}),
        ...(a.thinking ? { thinking: a.thinking } : {}),
      }));
    },
    // Workflow ops: use the TUI's canonical trust-filtered listing, action
    // gate, and trust-gated settings resolver. server.mjs is plain ESM and
    // cannot import this TS module tree directly, so these are injected
    // callbacks rather than direct imports.
    workflowList: async (cwd: string) =>
      (await loadWorkflowGates()).visibleWorkflows(cwd).visible,
    workflowGateRefusal: async (
      cwd: string,
      name: string,
      scope: string,
      action?: string,
    ): Promise<string | null> => {
      const gates = await loadWorkflowGates();
      if (scope === "run") return gates.workflowGateRefusal(cwd, name, "run");
      const resolvedScope = scope as WorkflowScope;
      const resolvedAction = (action ?? "run") as WorkflowAction;
      if (resolvedAction === "run")
        return gates.workflowGateRefusal(cwd, name, resolvedScope, "run");
      return gates.workflowGateRefusal(
        cwd,
        name,
        resolvedScope,
        resolvedAction as Exclude<WorkflowAction, "run">,
      );
    },
    workflowSettings: async (cwd: string) =>
      (await loadWorkflowGates()).resolveWorkflowSettings(cwd),
    // Workflow ops: newest workflow run-state marker for a child (the
    // run-status strip). fleet.activeRpcMgr is assigned by the `??=` above
    // before this server exists; stopAll() may null it later — the
    // helper then just returns null.
    workflowRunStatus: (childId: number) =>
      resolveWorkflowRunStatus(fleet.activeRpcMgr, childId),
    readDelegationTranscript,
    workflowSessionChanged: (
      childId: number,
      options: { preserveMarker?: boolean } = {},
    ) => invalidateWorkflowSession(fleet.activeRpcMgr, childId, options),
    // Lazy: the server consults this per request (when a password is set),
    // so /web-ui-password set/clear applies without a server restart.
    // The CACHED reader (P1): re-checks the settings file's mtimeMs+size
    // cheaply per request instead of synchronously reading + JSON.parsing
    // the whole global settings file on every request; a set/clear changes
    // mtimeMs so the next request re-reads (the lazy contract is preserved).
    getPasswordHash: () => readWebUiPasswordHashCached(),
    // Lazy: the same-origin gate consults this per request, so a
    // WEBUI_ALLOWED_ORIGINS / little_coder.web_ui_allowed_origins edit
    // applies without a server restart. This is the ONLY way a
    // non-loopback origin passes the CSRF gate — the server never trusts
    // the request's Host header (DNS-rebinding defense).
    getAllowedOrigins: () => getWebUiAllowedOrigins(),
  });
  // The real server also publishes this itself; doing it here keeps the
  // contract true for injected/test server handles and for owner re-claims.
  await updateWebUiBinding(
    process.pid,
    handle.host ?? "127.0.0.1",
    handle.port,
  );
  fleet.restartPort = null;
  fleet.refreshCommands?.();
  return handle;
}

/** The 500 ms attached-TUI ops poll (never throws into the interval).
 *  Worst-case op delivery latency is 500 ms — acceptable for a local
 *  dashboard — and the doubled period halves the state-file read rate
 *  on every TUI member process. Delivered through fleet.current (the
 *  LIVE session's pi + ctx) — never a previous session's. */
async function opsPoll(): Promise<void> {
  if (fleet.shuttingDown) return;
  const inst = fleet.current;
  if (!inst) return; // detached: a successor (or the watchdog) decides next
  try {
    const res = await popMyOps(process.pid, MY_MEMBER_TOKEN);
    if (!res.ok) return;
    for (const op of res.ops) {
      if (op.op === "send") {
        if (
          typeof op.text === "string" &&
          op.text.trimStart().startsWith("/")
        ) {
          // Defense-in-depth (rule 6): the server refuses slash sends at
          // enqueue; this closes a direct write to the shared ops-queue file.
          continue;
        }
        if (typeof op.text === "string" && op.text) {
          const deliverAs =
            op.deliverAs === "steer" || op.deliverAs === "followUp"
              ? op.deliverAs
              : undefined;
          try {
            inst.pi.sendUserMessage(
              op.text,
              deliverAs ? { deliverAs } : undefined,
            );
          } catch (err) {
            notify(
              `web-UI: failed to deliver queued message: ${String(err)}`,
              "error",
            );
          }
        }
      } else if (op.op === "abort") {
        try {
          inst.retainedCtx?.abort();
        } catch {
          // abort on a finished turn is a no-op
        }
      } else if (op.op === "compact") {
        try {
          inst.retainedCtx?.compact();
        } catch {
          notify("web-UI: compact failed (see terminal)", "warning");
        }
      }
      // unknown op types are dropped
    }
  } catch {
    // a poll error must never kill the timer
  }
}

/**
 * @internal Test-only escape hatch: deterministically tears down the
 * module-scope fleet state (timers, latches, handles) so a failing test
 * cannot poison later tests in the same file. Mirrors the /quit terminal
 * path minus the member removal (each test's state dir is fresh anyway).
 */
export async function __resetFleetForTests(): Promise<void> {
  try {
    fleet.shuttingDown = true;
    if (fleet.detachWatchdog) {
      clearTimeout(fleet.detachWatchdog);
      fleet.detachWatchdog = null;
    }
    if (fleet.tickTimer) {
      clearInterval(fleet.tickTimer);
      fleet.tickTimer = null;
    }
    const drainStart = Date.now();
    while (fleet.tickRunning && Date.now() - drainStart < 5000) {
      await new Promise((r) => setTimeout(r, 10));
    }
    await stopAll(false);
    fleet.shuttingDown = false;
    fleet.current = null;
  } catch {
    // Never fail the harness teardown.
  }
}

export default function (pi: ExtensionAPI) {
  const webChild = isWebChild();
  // Subagent processes are NOT exempted any more: they register as fleet
  // members (so the dashboard can show them) but keep their real mode
  // ("print") — owner election only considers mode "tui" members (see
  // claimOwnerIfWinner), and the tick guard below stops them before the
  // ops poll / server / owner paths. webChild and subagent are mutually
  // exclusive spawn paths; webChild wins if both were ever set.
  const subagent = !webChild && isSubagentProcess();
  const childOwnerPid = webChild ? webChildOwnerPid() : undefined;
  const childOwnerToken = webChild ? webChildOwnerToken() : undefined;

  // THIS session's instance. pi re-runs this factory for every in-process
  // session replacement (/new, /resume, /fork) and re-imports the module
  // on /reload — so nothing the fleet needs to survive the replacement
  // lives in this closure (see the header SESSION-REPLACEMENT MODEL); the
  // handlers below make the instance live and detach it again.
  const inst: FleetInstance = {
    pi,
    retainedCtx: null,
    mode: null,
    webChild,
    subagent,
    childOwnerPid,
    childOwnerToken,
    ownerMismatchStreak: 0,
  };

  // ── lifecycle ────────────────────────────────────────────────────────────

  pi.on("session_start", (_event, ctx) => {
    inst.retainedCtx = ctx;
    inst.mode = ctx.mode;
    // This instance is live now. The predecessor in this module scope (if
    // any) already had its session_shutdown fire — pi tears the old
    // session down BEFORE creating the new one — so a pending detach
    // watchdog is superseded: the fleet state (server, RPC children,
    // ownership, whitelist) continues UNBROKEN across the replacement,
    // and the owner controls re-point at this instance's pi/ctx (their
    // getters resolve through fleet.current).
    //
    // A terminal (quit/reload) teardown latches fleet.shuttingDown: in
    // production a same-scope session_start can't follow it (quit exits
    // the process, /reload re-imports the module with a fresh scope) —
    // but lift the latch anyway so a same-scope successor can rebuild
    // the fleet (the test harness exercises exactly that shape).
    fleet.shuttingDown = false;
    fleet.current = inst;
    if (fleet.detachWatchdog) {
      clearTimeout(fleet.detachWatchdog);
      fleet.detachWatchdog = null;
    }
    // json: no presence. tui + web children + subagents register (a
    // subagent's "print" mode passes so it appears in the fleet; the tick
    // guard keeps it out of the ops poll / server / owner paths).
    if (ctx.mode !== "tui" && !webChild && !subagent) return;
    ensureTick();
    void tick(); // immediate first pass (register + election ≤ 1 tick)
  });

  pi.on("session_shutdown", async (event) => {
    const reason = (event as { reason?: string }).reason;
    // TERMINAL for this module scope:
    //   "quit"   — the process exits; death-driven reaping is the
    //              successor path (ownership intentionally NOT released —
    //              a live pid would wedge a same-pid successor's claim).
    //   "reload" — pi clears its extension-module cache and RE-IMPORTS
    //              this module: the successor instance lives in a FRESH
    //              module scope whose (empty) fleet state cannot reach
    //              ours. We must stop serving, or the old server squats
    //              the port and the old owner entry keeps renewing
    //              forever — ownership IS released so the fresh scope
    //              re-claims on its first tick.
    if (reason === "quit" || reason === "reload") {
      // The latch blocks every NEW tick immediately; then wait for an
      // IN-FLIGHT tick to drain. A tick mid-claim/mid-bind sits in an
      // await gap, and its post-await writes (fleet.server /
      // fleet.isOwner) would otherwise land AFTER the teardown below —
      // resurrecting state that this module scope's successor (a fresh
      // re-import after /reload; the test harness's next session) would
      // inherit. The timer is cleared below, so at most the one tick
      // already running can remain.
      fleet.shuttingDown = true;
      if (fleet.detachWatchdog) {
        clearTimeout(fleet.detachWatchdog);
        fleet.detachWatchdog = null;
      }
      if (fleet.tickTimer) {
        clearInterval(fleet.tickTimer);
        fleet.tickTimer = null;
      }
      const drainStart = Date.now();
      while (fleet.tickRunning && Date.now() - drainStart < 5000) {
        await new Promise((r) => setTimeout(r, 10));
      }
      await stopAll(reason === "reload");
      await removeMember(process.pid);
      return;
    }
    // DETACH: in-process replacement (/new, /resume, /fork — and a
    // malformed event with no reason, which must NOT kill the fleet).
    // pi re-runs the factory for the successor session; when the cwd is
    // unchanged the module — and this fleet state — is the same, and the
    // successor's session_start re-points fleet.current within
    // milliseconds. The server, RPC children, ownership, and whitelist
    // survive, and the successor re-registers the member with the NEW
    // sessionFile (the fleet-bridge tailer re-keys on the change, so open
    // panes follow automatically). Our own retained ctx is invalidated at
    // this point — but this instance never touches it again: every
    // background pass resolves through fleet.current.
    if (fleet.current !== inst) return; // already superseded (defensive)
    fleet.current = null;
    if (fleet.detachWatchdog) clearTimeout(fleet.detachWatchdog);
    fleet.detachWatchdog = setTimeout(() => {
      fleet.detachWatchdog = null;
      // If no successor re-attached in THIS module scope, the module was
      // re-imported (cross-cwd switch) and this fleet state is
      // unreachable from the new scope: tear it down so the new scope can
      // claim + bind (otherwise the old server squats the port forever).
      if (fleet.current === null && !fleet.shuttingDown) {
        void stopAll(true);
      }
    }, DETACH_TEARDOWN_MS);
    fleet.detachWatchdog.unref?.();
  });

  // ── commands ─────────────────────────────────────────────────────────────

  /** Notify for command handlers: prefer the live command ctx, fall back
   *  to the retained session ctx. */
  const note =
    (ctx: ExtensionCommandContext) =>
    (message: string, type?: "info" | "warning" | "error") => {
      if (ctx?.hasUI) {
        try {
          ctx.ui.notify(message, type ?? "info");
          return;
        } catch {
          // fall through to the retained ctx
        }
      }
      notify(message, type);
    };

  // Subagents keep the fleet handlers (member registration + cleanup) but
  // register NO commands: a print-mode subagent has no user typing in it,
  // and /web-ui* there would be pure noise.
  fleet.refreshCommands = null;
  if (!subagent) {
    fleet.refreshCommands = registerWebUiCommands(pi, {
      note,
      tick,
      stopAll,
      whitelist: fleet.whitelist,
    });
  }
}
