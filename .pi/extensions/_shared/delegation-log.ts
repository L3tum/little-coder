/**
 * Shared delegation/pipeline persistence helpers (the "delegation log").
 *
 * Two concerns share this module:
 *
 * 1. CUSTOM-ENTRY SHAPES — the two custom session entry types the subagent
 *    tool and the programmatic pipelines append via `pi.appendEntry`
 *    (state persistence, NOT sent to the LLM — see
 *    core/extensions/types.d.ts appendEntry docs). `CustomEntry.data` is
 *    `unknown`, so every extension needs the shared shapes to read what the
 *    others wrote:
 *      - `subagent:delegation`  — one per subagent tool run (written by the
 *        subagent extension);
 *      - `pipeline:run-state`   — start / per-phase / end entries per
 *        pipeline run (written by mode-commands/pipeline.ts).
 *    Entries store PATHS, never phase text (a single phase output can
 *    exceed the 64 KB threading budget — the full text lives in the
 *    sidecar files these entries point at).
 *
 * 2. SIDECAR LAYOUT — `~/.little-coder/delegations/<sanitizedSessionId>/`
 *    holds the durable artifacts that a crash must not lose:
 *      - `<sessionDir>/<runId>.jsonl`           — full child transcript JSONL
 *        (written by the CHILD pi process when spawned with
 *        `--session <path>`, the same file mode as any pi session file);
 *      - `<sessionDir>/<runId>/state.json`      — the parent-written
 *        run-state marker (0600, atomic). Written `running` at pipeline
 *        start and again at every terminal path; a hard crash leaves it at
 *        `running`, which is exactly the crash signature the orphan scan
 *        detects.
 *      - `<root>/notified.json`                 — the runIds the
 *        interruption notification has already fired for, so a crash
 *        notifies once instead of on every session start.
 *
 *    The dir is deliberately plain user data under ~/.little-coder (the
 *    checkpoint extension's dir-shape precedent) — it is `rm -rf`-safe.
 *    Sidecars are NOT pruned automatically (like pi's own sessions); the
 *    user is free to delete the dir at any time. It is NEVER under
 *    ~/.pi/agent/sessions, so the /resume selector can never see child
 *    transcripts.
 *
 * No function in this module may throw for caller-controlled inputs
 * (null ids, unreadable dirs, read-only filesystems) — recording must
 * never break a delegation or pipeline run.
 */

import { randomBytes } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import lockfile from "proper-lockfile";
// Re-exported (and typed via settings-write.d.mts) from atomic-write.mjs:
// 0600 temp + rename with O_EXCL | O_NOFOLLOW temp creation — crash-safe.
import { atomicWriteJson } from "./settings-write.mjs";

// ---------------------------------------------------------------------------
// Custom-entry types + shared shapes
// ---------------------------------------------------------------------------

/** Custom entry type for one subagent tool run (subagent extension). */
export const CUSTOM_TYPE_DELEGATION = "subagent:delegation";
/** Custom entry type for pipeline run-state (mode-commands pipelines). */
export const CUSTOM_TYPE_RUN_STATE = "pipeline:run-state";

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
  /** Command discriminator: "review" | "review-focused" | "review-project" | "deep-plan". */
  command: string;
  /** "start" | a phase label | "end". */
  phase: string;
  status: "running" | "ok" | "failed";
  transcriptPath?: string;
  error?: string;
  cwd?: string;
  startedAt?: string;
  finishedAt?: string;
  /** Timestamp of this entry (phase/end entries). */
  at?: string;
  /** deep-plan: the spec file the run wrote (terminal entry only). */
  specPath?: string;
}

// ---------------------------------------------------------------------------
// Sidecar layout
// ---------------------------------------------------------------------------

/** Collision-safe run id: `Date.now()` + 3 random hex bytes. Single source of
 * truth for the runId format shared by the subagent tool, the pipelines,
 * sidecar filenames, the state.json run dirs, the orphan-scan runId walk,
 * and the notified.json dedupe — if the format drifts, the scans stop
 * matching. */
export function makeRunId(): string {
  return `${Date.now()}-${randomBytes(3).toString("hex")}`;
}

/**
 * Sanitize an arbitrary name (session id, agent name, phase label) for use
 * as a single path segment — the `checkpoint.safeName` pattern
 * (checkpoint/index.ts): anything outside [A-Za-z0-9._-] becomes `_`.
 */
export function safeFilePart(name: string): string {
  return String(name).replace(/[^A-Za-z0-9._-]/g, "_");
}

/**
 * Cap on the raw phase-label length fed into a sidecar filename. Phase
 * labels are short agent/phase names ("RESEARCH", "COMPOSE (DRAFT)",
 * "REVIEW-SYNTHESIS"), so the cap exists only to keep a pathological
 * label from bloating the filename past filesystem limits.
 */
export const PHASE_FILE_PART_MAX_LEN = 64;

/**
 * The ONLY derivation from a phase label to its sidecar path segment:
 * String-coerce, cap at PHASE_FILE_PART_MAX_LEN, then safeFilePart.
 * The ledger entry's transcriptPath, the on-disk sidecar file, and any
 * reader must all go through this function — the same label must yield
 * the SAME segment at every derivation site, because a drift (a different
 * sanitization or cap at one site) silently disables crash recovery: the
 * run-state marker/ledger would point at a transcript file the reader
 * never finds (or write one it never reads).
 */
export function phaseFilePart(phase: string): string {
  return safeFilePart(String(phase).slice(0, PHASE_FILE_PART_MAX_LEN));
}

/**
 * Root of the sidecar tree: `~/.little-coder/delegations`, or
 * `LITTLE_CODER_DELEGATIONS_DIR` when set (a `~` prefix is expanded to the
 * home dir, mirroring the `PI_CODING_AGENT_DIR` convention). Tests use the
 * env override to point the tree at a temp dir — on win32 `os.homedir()`
 * ignores `$HOME`, so without the override those tests would have to skip.
 */
export function delegationsRoot(): string {
  const env = process.env.LITTLE_CODER_DELEGATIONS_DIR;
  if (env && env.trim()) {
    const v = env.trim();
    if (v === "~") return homedir();
    if (v.startsWith("~/") || v.startsWith("~\\")) {
      return join(homedir(), v.slice(2));
    }
    return v;
  }
  return join(homedir(), ".little-coder", "delegations");
}

/**
 * Per-session sidecar dir: `~/.little-coder/delegations/<sanitizedSessionId>`.
 * Returns `undefined` (never throws) for a null/empty session id — an
 * in-memory session simply has no on-disk sidecars.
 */
export function delegationDir(
  sessionId: string | null | undefined,
): string | undefined {
  if (!sessionId) return undefined;
  const sanitized = safeFilePart(sessionId);
  if (!sanitized) return undefined;
  // Path-travel guard: a dots-only segment (".", "..", "..." etc.) would
  // escape the sidecar root via join(root, "..").
  if (/^\.*$/.test(sanitized)) return undefined;
  return join(delegationsRoot(), sanitized);
}

/**
 * Per-session sidecar dir derived from a session manager (the one derivation
 * every producer/consumer must use — a drift silently disables crash recovery):
 * header id -> delegationDir. `undefined` for in-memory sessions (no id).
 */
export function sessionDelegationDir(
  sessionManager?: { getHeader?: () => unknown } | null,
): string | undefined {
  if (!sessionManager || typeof sessionManager !== "object") return undefined;
  const header = sessionManager.getHeader?.();
  if (!header || typeof header !== "object") return undefined;
  const id = (header as { id?: unknown }).id;
  if (typeof id !== "string" || !id) return undefined;
  return delegationDir(id);
}

/** On-disk run-state marker (the crash-recovery "start/terminal file"). */
export interface RunState {
  runId: string;
  command: string;
  /** Display label/preview passed by the pipeline (a ≤40-60 char preview),
   * not the full prompt text. The field name is historical (persisted
   * schema — do not rename). */
  prompt: string;
  cwd: string;
  status: "running" | "ok" | "failed";
  startedAt: string;
  updatedAt: string;
  /** Last phase reached (phase entries live in the session ledger). */
  phase?: string;
  error?: string;
  finishedAt?: string;
  /** deep-plan: the spec file the run wrote. */
  specPath?: string;
}

/**
 * Atomically write `<dir>/<runId>/state.json` (0600, temp + rename).
 * No-op when `dir` or `runId` is missing; NEVER throws (a read-only
 * sidecar dir or a vanished parent must not break the pipeline run that
 * is writing its marker).
 */
export function writeRunState(
  dir: string | null | undefined,
  runId: string,
  state: RunState,
): void {
  if (!dir || !runId) return;
  try {
    atomicWriteJson(join(dir, safeFilePart(runId), "state.json"), state);
  } catch {
    /* best-effort recording */
  }
}

/** Read a run-state marker; `undefined` when absent or malformed. */
export function readRunState(
  dir: string | null | undefined,
  runId: string,
): RunState | undefined {
  if (!dir || !runId) return undefined;
  try {
    const parsed = JSON.parse(
      readFileSync(join(dir, safeFilePart(runId), "state.json"), "utf-8"),
    );
    if (
      parsed &&
      typeof parsed === "object" &&
      typeof parsed.runId === "string"
    ) {
      return parsed as RunState;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// Orphan scan
// ---------------------------------------------------------------------------

/** A `state.json` still marked `running` past the orphan age limit. */
export interface OrphanedRun {
  runId: string;
  /** Sanitized session id (the sidecar dir name). */
  sessionId: string;
  state: RunState;
  statePath: string;
  ageMs: number;
}

/**
 * A pipeline run is only live while its owning process is alive, and a run
 * wedged for 24 h without user intervention is treated as dead for scan
 * purposes — the per-phase watchdog is disabled by default (no time budget
 * bounds a phase), so a wedged-but-attached run is the only way a marker
 * this old could still be live. The worst case is one spurious "interrupted
 * run" notification about an abandoned wedged run; the notified.json dedupe
 * keeps it a one-time notice.
 */
export const ORPHAN_RUNNING_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * mtime slack for the scan's cheap pre-filter (see scanDelegations): a
 * `state.json` not touched within ORPHAN_RUNNING_MAX_AGE_MS + this window
 * is skipped WITHOUT a full read ONLY when its runId is already in the
 * notified.json dedupe set — the skip is safe precisely because the
 * notification already fired for that run, so the read could only
 * re-surface a run the dedupe already marked. An un-notified marker past
 * the window is still read and surfaced once (one-time cost): without
 * that, a crash whose user never started a session between the crash and
 * this window would notify never. 7 days keeps recent crashes (user away
 * a few days) fully covered.
 */
export const ORPHAN_SCAN_MTIME_SLACK_MS = 7 * ORPHAN_RUNNING_MAX_AGE_MS;

/**
 * One walk over the sidecar root producing the orphan list: per-run
 * `state.json` markers still `running` older than ORPHAN_RUNNING_MAX_AGE_MS
 * (the crash signature — covers the fresh-session window where the ledger
 * entries were never flushed).
 * `excludeRunIds` suppresses orphans already surfaced by the in-branch
 * ledger scan (the same run would otherwise notify twice).
 * The walk is cheap even on an unpruned tree: a `state.json` whose mtime
 * is older than ORPHAN_RUNNING_MAX_AGE_MS + ORPHAN_SCAN_MTIME_SLACK_MS is
 * stat-only and never fully read — but ONLY when its runId is already in
 * the notified.json dedupe set (loaded once per scan; the skip is safe
 * because the notification already fired for that run). A marker past the
 * window that was never notified is still read and surfaced (one-time
 * cost, then deduped by the notified.json marker). Everything inside the
 * window is read exactly as before.
 * Never deletes anything — sidecars are retained (the dir is safe for the
 * user to delete). Never throws — a missing root or a permission error
 * yields an empty list.
 */
export function scanDelegations(
  root: string = delegationsRoot(),
  now: number = Date.now(),
  excludeRunIds: ReadonlySet<string> = new Set(),
): OrphanedRun[] {
  const orphans: OrphanedRun[] = [];
  // Load the notified-run dedupe set ONCE per scan: the mtime pre-filter
  // may skip a full read only for markers the notification already fired
  // for (an un-notified marker must be read even past the window, or its
  // crash notification could be skipped forever).
  const notified = readNotifiedRunIds(root);
  let sessionNames: string[];
  try {
    const rootSt = lstatSync(root);
    if (!rootSt.isDirectory()) return orphans;
    sessionNames = readdirSync(root);
  } catch {
    return orphans;
  }
  for (const sessionId of sessionNames) {
    const sessionDir = join(root, sessionId);
    let st;
    try {
      st = statSync(sessionDir);
    } catch {
      continue; // vanished between readdir and stat
    }
    if (!st.isDirectory()) continue;
    let runNames: string[];
    try {
      runNames = readdirSync(sessionDir);
    } catch {
      continue;
    }
    for (const runId of runNames) {
      if (excludeRunIds.has(runId)) continue;
      const runDir = join(sessionDir, runId);
      const statePath = join(runDir, "state.json");
      let state: RunState | undefined;
      try {
        const runSt = lstatSync(runDir);
        if (!runSt.isDirectory()) continue;
        const stateSt = statSync(statePath);
        // mtime pre-filter: skip the full read for markers that are BOTH
        // far outside the notification window AND already marked notified
        // (run start is written into startedAt, and a `running` marker's
        // file was written at that same moment, so mtime ≈ startedAt — a
        // fresh or in-window marker can never be skipped). An un-notified
        // marker past the window is still read and surfaced once, then
        // deduped by the notified.json marker.
        if (
          now - stateSt.mtimeMs >
            ORPHAN_RUNNING_MAX_AGE_MS + ORPHAN_SCAN_MTIME_SLACK_MS &&
          notified.has(runId)
        ) {
          continue;
        }
        const parsed = JSON.parse(readFileSync(statePath, "utf-8"));
        if (
          parsed &&
          typeof parsed === "object" &&
          typeof parsed.runId === "string"
        ) {
          state = parsed as RunState;
        }
      } catch {
        continue; // no marker or not a run dir (e.g. a .jsonl sidecar)
      }
      if (!state || state.status !== "running") continue;
      const started = Date.parse(state.startedAt);
      let mtimeMs = now;
      try {
        mtimeMs = statSync(statePath).mtimeMs;
      } catch {
        /* keep fallback */
      }
      const since = Number.isFinite(started) ? started : mtimeMs;
      const ageMs = now - since;
      if (ageMs > ORPHAN_RUNNING_MAX_AGE_MS) {
        orphans.push({
          runId: state.runId,
          sessionId,
          state,
          statePath,
          ageMs,
        });
      }
    }
  }
  return orphans;
}

/** `state.json` markers still `running` past the orphan age limit. */
export function orphanedRunningRuns(
  root: string = delegationsRoot(),
  now: number = Date.now(),
  excludeRunIds: ReadonlySet<string> = new Set(),
): OrphanedRun[] {
  return scanDelegations(root, now, excludeRunIds);
}

// ---------------------------------------------------------------------------
// Notified-run marker (notification dedupe across launches)
// ---------------------------------------------------------------------------

/**
 * Marker file name: `<root>/notified.json` — a JSON array of runIds that
 * the session_start interruption notification has already fired for. A
 * crash notification must fire exactly ONCE per run: without this marker,
 * a single crashed run re-notifies on every session start in every project
 * until the user deletes the sidecar dir, or a later successful run
 * terminates its ledger (in-branch scan). The file lives at the sidecar
 * root, where `scanDelegations` skips non-directory entries, so the scan
 * never touches it.
 */
export const NOTIFIED_FILE = "notified.json";
/** Keep the marker bounded: only the most recent N runIds are retained. */
export const NOTIFIED_MAX_RUN_IDS = 200;

/**
 * Read the set of already-notified runIds. Never throws — a missing or
 * malformed file yields an empty set (nothing notified yet).
 */
export function readNotifiedRunIds(root?: string): Set<string> {
  const set = new Set<string>();
  try {
    const parsed = JSON.parse(
      readFileSync(join(root ?? delegationsRoot(), NOTIFIED_FILE), "utf-8"),
    );
    if (Array.isArray(parsed)) {
      for (const id of parsed) {
        if (typeof id === "string" && id) set.add(id);
      }
    }
  } catch {
    /* missing or malformed → nothing notified */
  }
  return set;
}

/**
 * Record `runIds` as notified (persisted at `<root>/notified.json`, atomic
 * 0600 write, deduped, most-recent-N capped). The read-modify-write is
 * wrapped in a proper-lockfile sync lock on the notified.json path itself
 * (the file is re-read UNDER the lock — the outer read in the handler is a
 * fast-path filter, the locked read is authoritative). "Exactly once" is
 * best-effort: lock contention may produce a duplicate notice, but a crash
 * is never the outcome. No-op (no write) when every id was already
 * recorded. Never throws — a lock acquisition failure or a write failure
 * just means the notification may fire again on the next launch.
 */
export function markRunIdsNotified(
  root: string | undefined,
  runIds: Iterable<string>,
): void {
  const rootDir = root ?? delegationsRoot();
  const notifiedPath = join(rootDir, NOTIFIED_FILE);
  // Ensure the directory exists so the lockfile can be created.
  try {
    mkdirSync(rootDir, { recursive: true });
  } catch {
    return; // uncreatable root — skip silently
  }
  let release: (() => void) | undefined;
  try {
    // Lock the file itself (lockfile works on nonexistent files).
    release = lockfile.lockSync(notifiedPath, { realpath: false });
  } catch {
    // Best-effort: if acquiring the lock fails, silently skip (a re-notify
    // is acceptable, a crash is not).
    return;
  }
  try {
    const ids = readNotifiedRunIds(rootDir);
    let added = false;
    for (const id of runIds) {
      if (id && !ids.has(id)) {
        ids.add(id);
        added = true;
      }
    }
    if (!added) return;
    try {
      atomicWriteJson(
        notifiedPath,
        Array.from(ids).slice(-NOTIFIED_MAX_RUN_IDS),
      );
    } catch {
      /* best-effort — a failed marker write is a re-notify, not a crash */
    }
  } finally {
    try {
      release();
    } catch {
      /* best-effort */
    }
  }
}

// ---------------------------------------------------------------------------
// In-branch ledger scan
// ---------------------------------------------------------------------------

/** A pipeline run whose ledger shows start-but-no-end (interrupted). */
export interface InterruptedRun {
  runId: string;
  command: string;
  /** Last phase label recorded for the run (for "after phase X"). */
  lastPhase: string;
}

interface BranchEntryLike {
  type?: unknown;
  customType?: unknown;
  data?: unknown;
}

function runStateData(entry: BranchEntryLike): RunStateEntryData | undefined {
  if (!entry || typeof entry !== "object") return undefined;
  if (entry.type !== "custom") return undefined;
  if (entry.customType !== CUSTOM_TYPE_RUN_STATE) return undefined;
  const d = entry.data;
  if (!d || typeof d !== "object") return undefined;
  if (typeof (d as RunStateEntryData).runId !== "string") return undefined;
  return d as RunStateEntryData;
}

/**
 * Scan a session branch (custom entries) for ALL interrupted pipeline runs:
 * every runId that has at least one `pipeline:run-state` entry and NO
 * terminal ("end") entry with status "ok" or "failed" is interrupted.
 * (Completed runs always end with their `end` entry; a hard crash leaves
 * the last entry at whatever the last recorded state was.)
 *
 * Return order: the order in which each runId's FIRST entry appears in the
 * branch. Per-run `command` and `lastPhase` are computed from that run's
 * own entries (lastPhase = last non-start/non-end phase label, default
 * "start"; command = from the run's entries).
 *
 * Returns an empty array for clean branches. Never throws on malformed
 * entries.
 */
export function interruptedRunsInBranch(
  branch: readonly unknown[],
): InterruptedRun[] {
  const entries: RunStateEntryData[] = [];
  for (const entry of branch ?? []) {
    const d = runStateData(entry as BranchEntryLike);
    if (d) entries.push(d);
  }
  if (entries.length === 0) return [];

  // Identify which runs are terminated (have a terminal end entry).
  const terminated = new Set<string>();
  for (const d of entries) {
    if (d.phase === "end" && (d.status === "ok" || d.status === "failed")) {
      terminated.add(d.runId);
    }
  }

  // Track first-seen order of each runId.
  const firstSeen: string[] = [];
  const seenSet = new Set<string>();
  for (const d of entries) {
    if (!seenSet.has(d.runId)) {
      seenSet.add(d.runId);
      firstSeen.push(d.runId);
    }
  }

  const results: InterruptedRun[] = [];
  for (const runId of firstSeen) {
    if (terminated.has(runId)) continue;
    // Compute lastPhase and command from this run's own entries.
    let lastPhase = "start";
    let command = "";
    for (const d of entries) {
      if (d.runId !== runId) continue;
      if (typeof d.command === "string" && d.command) command = d.command;
      if (
        typeof d.phase === "string" &&
        d.phase !== "start" &&
        d.phase !== "end"
      ) {
        lastPhase = d.phase;
      }
    }
    results.push({ runId, command, lastPhase });
  }
  return results;
}

/** Ensure the sidecar tree exists (mkdir -p, best-effort, mode 0o700). */
export function ensureDelegationDir(
  dir: string | null | undefined,
): string | undefined {
  if (!dir) return undefined;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  } catch {
    return undefined;
  }
}
