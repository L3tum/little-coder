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
 *        detects. Also carries `completedPhases` (phase → completion time),
 *        which is the resume map for which phase outputs to reuse;
 *      - `<sessionDir>/<runId>/phases/<phase>.txt` — the preserved output
 *        of every COMPLETED phase (0600, atomic, byte-capped): the input a
 *        pipeline resume (/pipeline-resume) feeds back in place of re-running
 *        that phase. Workflow runs reuse the SAME sidecar layout for their
 *        per-NODE outputs (`<nodeId>.txt`, JSON-encoded string | string[]) —
 *        the input /workflow-resume reuses instead of re-running the node;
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
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import lockfile from "proper-lockfile";
// Re-exported (and typed via settings-write.d.mts) from atomic-write.mjs:
// 0600 temp + rename with O_EXCL | O_NOFOLLOW temp creation — crash-safe.
import { atomicWriteJson, atomicWriteText } from "./settings-write.mjs";
import { pidAlive, pidStartedAfter } from "./concurrency.mjs";

// ---------------------------------------------------------------------------
// Custom-entry types + shared shapes
// ---------------------------------------------------------------------------

/** Custom entry type for one subagent tool run (subagent extension). */
export const CUSTOM_TYPE_DELEGATION = "subagent:delegation";
/** Custom entry type for pipeline run-state (mode-commands pipelines). */
export const CUSTOM_TYPE_RUN_STATE = "pipeline:run-state";
/**
 * Custom entry type for WORKFLOW run-state (the workflow-runner extension).
 * Distinct from `pipeline:run-state` so the shared in-branch scan can tell a
 * user-defined workflow run from a built-in pipeline run: both appear in the
 * interrupted list, but they resume through DIFFERENT commands — pipelines
 * via /pipeline-resume (per-phase reuse, resumableRunsInBranch), workflows
 * via /workflow-resume (per-NODE output reuse, resumableWorkflowRunsInBranch).
 * See runStateData / resumableRunsInBranch.
 */
export const CUSTOM_TYPE_WORKFLOW_RUN_STATE = "workflow:run-state";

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
  /** Command discriminator: "review" | "review-quick" | "review-project" | "deep-plan" (legacy ledger runs of the removed /review-focused command may still say "review-focused"). */
  command: string;
  /** "start" | a phase label | "resume" | "end". */
  phase: string;
  /**
   * "running" (in flight) | "ok" | "failed" | "rejected". "rejected" is a
   * WORKFLOW terminal state only: a `gate` node the user declined (or that
   * timed out / had no UI) ends the run deliberately — neither a success nor
   * an error. Built-in pipelines never emit it.
   */
  status: "running" | "ok" | "failed" | "rejected";
  transcriptPath?: string;
  error?: string;
  /**
   * Spawns this phase took, recorded only when it needed more than one
   * (>1): the audit trail for a phase that died on a transient backend
   * failure and was re-spawned (mode-commands runPipelineAgent). Absent means
   * a single spawn, which is every phase of a healthy run.
   */
  attempts?: number;
  cwd?: string;
  startedAt?: string;
  finishedAt?: string;
  /** Timestamp of this entry (phase/end entries). */
  at?: string;
  /** deep-plan: the spec file the run wrote (terminal entry only). */
  specPath?: string;
  /** Display label the run used (deep-plan prompt preview, "themed code review", …) — start/resume entries. */
  label?: string;
  /**
   * The FULL original command argument (deep-plan prompt / focused-review
   * focus) — start/resume entries. What `label` points at is truncated for
   * display; this is what a restart-from-scratch (or a resume, which never
   * asks the user to retype anything) must reproduce. Persisted schema is
   * additive-only: readers must tolerate its absence (pre-resume runs).
   */
  commandArgs?: string;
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
export function writeRunState(
  dir: string | null | undefined,
  runId: string,
  state: RunState,
): void {
  if (!dir || !runId) return;
  try {
    // Stamp the writer as the run's owner (see RunState.pid). The process
    // writing this marker IS the process running the pipeline; a later
    // resume rewrites it from the resuming process and re-stamps correctly.
    atomicWriteJson(join(dir, safeFilePart(runId), "state.json"), {
      ...state,
      pid: process.pid,
    });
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

/**
 * The newest WORKFLOW run-state marker under a session delegation dir:
 * the parsed marker (or null) plus the WINNING marker's path + mtimeMs
 * (both null when no marker won). The path/mtimeMs pair exists so a
 * caller that POLLS this (the webui's ~1/s run-status strip) can gate
 * repeated full scans on mtimes: while the dir's mtime AND the winner's
 * mtime are unchanged, a cached parse is still valid — a NEW run always
 * mints a fresh `<runId>/` subdir (writeRunState mkdirs it on first
 * write, which bumps the dir's mtime), and a live run's in-place
 * state.json updates change only the winner's mtime.
 *
 * Two-phase: (1) stat every `<runId>/state.json` (cheap — no parse),
 * (2) read + parse NEWEST mtime first, returning the first parsed marker
 * whose `command` is "workflow". Non-workflow markers (pipeline runs
 * share the dir shape) are skipped, as are unreadable / malformed /
 * mid-write markers. Never throws: any failure resolves to value:null
 * (the caller's strip then shows "no run detected").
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
 * @returns {value, path, mtimeMs} parsed marker + winning path/mtime, all
 *   null when no workflow marker won (or the dir is unreadable/absent)
 */
export function newestWorkflowRunMarkerMeta(dir: string | null | undefined): {
  value: Record<string, unknown> | null;
  path: string | null;
  mtimeMs: number | null;
} {
  const none = { value: null, path: null, mtimeMs: null };
  try {
    if (!dir) return none;
    const candidates: { name: string; path: string; mtimeMs: number }[] = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      try {
        const p = join(dir, entry.name, "state.json");
        const st = statSync(p);
        if (st.isFile())
          candidates.push({ name: entry.name, path: p, mtimeMs: st.mtimeMs });
      } catch {
        /* no marker in this run dir */
      }
    }
    // mtime descending; on EQUAL mtimes the lexicographically greater
    // run-dir name wins (the deterministic tie-break documented above).
    candidates.sort(
      (a, b) =>
        b.mtimeMs - a.mtimeMs ||
        (a.name < b.name ? 1 : a.name > b.name ? -1 : 0),
    );
    for (const c of candidates) {
      try {
        const data = JSON.parse(readFileSync(c.path, "utf8")) as Record<
          string,
          unknown
        >;
        if (data && typeof data === "object" && data.command === "workflow") {
          return { value: data, path: c.path, mtimeMs: c.mtimeMs };
        }
      } catch {
        /* skip unreadable / mid-write markers */
      }
    }
    return none;
  } catch {
    return none;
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

// ---------------------------------------------------------------------------
// Phase-output sidecars (the /pipeline-resume input)
// ---------------------------------------------------------------------------

/**
 * Persistence cap for one phase's raw output (256 KB). Generous on purpose:
 * a phase is only RE-RUN when its output exceeds this (degradation, never
 * data loss — the full transcript sidecar always has the raw text). The
 * threading budget (64 KB in mode-commands/pipeline.ts) is a strict prefix
 * of this cap, so a resume threads `truncate(saved)` byte-identically to
 * what the original run threaded for outputs under the cap.
 */
export const PHASE_OUTPUT_MAX_BYTES = 256 * 1024;

/**
 * Cap a phase's raw output for persistence (same discipline as
 * pipeline.ts's truncateForThreading): strip U+FFFD replacement characters
 * (a local model can emit invalid UTF-8 into transcript text, and the
 * persisted file must stay valid UTF-8), then cut at the budget BYTES
 * (never mid-codepoint) with an explicit marker. No-op under the cap.
 */
export function capPhaseOutput(text: string): string {
  if (!text) return text;
  const cleaned = text.includes("\uFFFD") ? text.replace(/\uFFFD/g, "") : text;
  const buf = Buffer.from(cleaned, "utf8");
  if (buf.length <= PHASE_OUTPUT_MAX_BYTES) return cleaned;
  let bytes = PHASE_OUTPUT_MAX_BYTES;
  while (bytes > 0 && (buf[bytes] & 0xc0) === 0x80) bytes--;
  const keptKb = Math.floor(bytes / 1024);
  const totalKb = Math.floor(buf.length / 1024);
  return (
    buf.subarray(0, bytes).toString("utf8") +
    `\n[phase output truncated for persistence: showing ${keptKb} KB of ${totalKb} KB]`
  );
}

/**
 * The one derivation site for a completed phase's preserved-output path:
 * `<delegationDir>/<runId>/phases/<phaseFilePart(phase)>.txt` (the run dir
 * also holds state.json, so it is a directory — never confused with a
 * `*.jsonl` transcript sidecar by the orphan scan). `undefined` for a
 * missing dir (in-memory session — nothing is persisted there).
 */
export function phaseOutputPath(
  dir: string | null | undefined,
  runId: string,
  phase: string,
): string | undefined {
  if (!dir || !runId) return undefined;
  return join(
    dir,
    safeFilePart(runId),
    "phases",
    phaseFilePart(phase) + ".txt",
  );
}

/**
 * Persist a completed phase's output (0600, atomic). NEVER throws — a
 * failed persistence must not break the pipeline run; the degradation is a
 * resume that simply re-runs the phase.
 */
export function writePhaseOutput(
  dir: string | null | undefined,
  runId: string,
  phase: string,
  text: string | undefined | null,
): void {
  const p = phaseOutputPath(dir, runId, phase);
  if (!p) return;
  try {
    atomicWriteText(p, capPhaseOutput(text ?? ""));
  } catch {
    /* best-effort persistence */
  }
}

/** Read one phase's preserved output; `undefined` when absent. */
export function readPhaseOutput(
  dir: string | null | undefined,
  runId: string,
  phase: string,
): string | undefined {
  const p = phaseOutputPath(dir, runId, phase);
  if (!p) return undefined;
  try {
    return readFileSync(p, "utf8");
  } catch {
    return undefined;
  }
}

/**
 * Read every COMPLETED phase's preserved output for a run — the resume
 * input. The state.json marker's `completedPhases` map drives which
 * sidecar files are read: a phase is reusable only if the parent recorded
 * it ok AND the file is still present. Missing marker / malformed JSON /
 * missing file all degrade to "no preserved outputs" (a resume then
 * re-runs everything under the same runId). Never throws.
 */
export function readCompletedPhaseOutputs(
  dir: string | null | undefined,
  runId: string,
): Map<string, string> {
  const out = new Map<string, string>();
  if (!dir || !runId) return out;
  const completed = readRunState(dir, runId)?.completedPhases;
  if (!completed || typeof completed !== "object") return out;
  for (const phase of Object.keys(completed)) {
    if (!phase || phase === "start" || phase === "end" || phase === "resume")
      continue;
    const text = readPhaseOutput(dir, runId, phase);
    if (text !== undefined) out.set(phase, text);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Orphan scan
// ---------------------------------------------------------------------------

/** A `state.json` still marked `running` past the orphan age limit. */
interface OrphanedRun {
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
      // OWNER-LIVENESS fast-path (mirrors the pending-prompt-outbox / fleet
      // gone-owner rule in concurrency.mjs): a `running` marker whose owner
      // pid is demonstrably GONE — dead, or recycled by a process that
      // started after this run began — is a fresh crash; surface it NOW.
      // This closes the fresh-session gap promptly: when pi never created
      // the session .jsonl (it writes it lazily, only on the first assistant
      // message), the in-branch ledger scan finds nothing and this marker is
      // the ONLY durable survivor holding the run identity + commandArgs.
      // A still-alive owner (a long run in another process, or this very
      // process) is NOT flagged; the 24 h age gate stays as the backstop for
      // pre-pid markers, and a live owner can never trip it into a false
      // positive even if the run legitimately exceeds 24 h. pidStartedAfter
      // self-guards (invalid/dead pid, tolerance window) and is memoized.
      const ownerGone =
        typeof state.pid === "number" &&
        (!pidAlive(state.pid) || pidStartedAfter(state.pid, since));
      if (ownerGone || ageMs > ORPHAN_RUNNING_MAX_AGE_MS) {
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
 * a single crashed run re-notifies on every session start (per project)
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

/** True when a `running` marker's owner process is provably gone. */
function markerOwnerGone(state: RunState, sinceMs: number): boolean {
  return (
    typeof state.pid === "number" &&
    (!pidAlive(state.pid) || pidStartedAfter(state.pid, sinceMs))
  );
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
export function markerIsResumable(state: RunState, nowMs: number = Date.now()): boolean {
  if (!state || typeof state.runId !== "string" || !state.runId) return false;
  if (state.command === "workflow") return false;
  if (state.status === "failed") return true;
  if (state.status !== "running") return false;
  const started = Date.parse(state.startedAt);
  return markerOwnerGone(state, Number.isFinite(started) ? started : nowMs);
}

/** Parse one `<sessionDir>/<dirName>/state.json`; absent/malformed → undefined. */
function readMarkerAt(
  sessionDir: string,
  dirName: string,
): RunState | undefined {
  try {
    const parsed = JSON.parse(
      readFileSync(join(sessionDir, dirName, "state.json"), "utf-8"),
    );
    if (
      parsed &&
      typeof parsed === "object" &&
      typeof parsed.runId === "string"
    ) {
      return parsed as RunState;
    }
  } catch {
    /* not a run dir / unreadable */
  }
  return undefined;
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
  const out: MarkerRun[] = [];
  if (!cwd) return out;
  const want = resolve(cwd);
  let sessionNames: string[];
  try {
    sessionNames = readdirSync(root);
  } catch {
    return out;
  }
  for (const sessionId of sessionNames) {
    const sessionDir = join(root, sessionId);
    let runNames: string[];
    try {
      if (!statSync(sessionDir).isDirectory()) continue;
      runNames = readdirSync(sessionDir);
    } catch {
      continue;
    }
    for (const dirName of runNames) {
      if (excludeRunIds.has(dirName)) continue;
      const state = readMarkerAt(sessionDir, dirName);
      if (!state || !markerIsResumable(state, nowMs)) continue;
      if (typeof state.cwd !== "string" || resolve(state.cwd) !== want) {
        continue;
      }
      out.push({ runId: state.runId, sessionId, sessionDir, dirName, state });
    }
  }
  out.sort((a, b) => {
    const ta = Date.parse(a.state.startedAt);
    const tb = Date.parse(b.state.startedAt);
    return (Number.isFinite(tb) ? tb : 0) - (Number.isFinite(ta) ? ta : 0);
  });
  return out;
}

/**
 * Find one run's durable marker ANYWHERE under the root (no status/cwd
 * filter — the CALLER decides what a hit means: resumable here, live
 * elsewhere, already finished, or owned by another project). A resumed run
 * can leave several copies of its marker; the most recently started wins.
 */
export function findMarkerRunById(
  runId: string,
  root: string = delegationsRoot(),
): MarkerRun | undefined {
  if (!runId) return undefined;
  let best: MarkerRun | undefined;
  let sessionNames: string[];
  try {
    sessionNames = readdirSync(root);
  } catch {
    return undefined;
  }
  for (const sessionId of sessionNames) {
    const sessionDir = join(root, sessionId);
    let runNames: string[];
    try {
      if (!statSync(sessionDir).isDirectory()) continue;
      runNames = readdirSync(sessionDir);
    } catch {
      continue;
    }
    for (const dirName of runNames) {
      const state = readMarkerAt(sessionDir, dirName);
      if (!state || state.runId !== runId) continue;
      const started = Number.isFinite(Date.parse(state.startedAt))
        ? Date.parse(state.startedAt)
        : 0;
      const bestStarted = best
        ? Number.isFinite(Date.parse(best.state.startedAt))
          ? Date.parse(best.state.startedAt)
          : 0
        : -Infinity;
      if (!best || started > bestStarted) {
        best = { runId, sessionId, sessionDir, dirName, state };
      }
    }
  }
  return best;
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
  const srcRun = join(m.sessionDir, m.dirName);
  const dstRun = join(ensured, safeFilePart(m.runId));
  if (resolve(srcRun) === resolve(dstRun)) return true; // same dir — nothing to copy
  if (existsSync(join(dstRun, "state.json"))) return false;
  try {
    mkdirSync(dstRun, { recursive: true, mode: 0o700 });
    copyFileSync(join(srcRun, "state.json"), join(dstRun, "state.json"));
    const phasesSrc = join(srcRun, "phases");
    if (existsSync(phasesSrc) && statSync(phasesSrc).isDirectory()) {
      const phasesDst = join(dstRun, "phases");
      mkdirSync(phasesDst, { recursive: true, mode: 0o700 });
      for (const name of readdirSync(phasesSrc)) {
        if (!name.endsWith(".txt")) continue;
        try {
          copyFileSync(join(phasesSrc, name), join(phasesDst, name));
        } catch {
          /* best-effort per file — a lost phase just re-runs */
        }
      }
    }
  } catch {
    return false;
  }
  // Retire the source marker (see doc). writeRunState re-stamps pid —
  // harmless: only `running` markers are ever scanned for liveness.
  writeRunState(m.sessionDir, m.runId, {
    ...m.state,
    status: "failed",
    error: m.state.error
      ? `${m.state.error} (resumed from this marker into another session)`
      : "resumed from this marker into another session",
    updatedAt: new Date(nowMs).toISOString(),
  });
  return true;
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
    const state = readMarkerAt(dir, dirName);
    if (!state || state.status !== "running") continue;
    if (state.pid !== pid) continue; // a live run of ANOTHER process
    writeRunState(dir, state.runId, {
      ...state,
      status: "failed",
      error: reason,
      finishedAt: new Date(nowMs).toISOString(),
      updatedAt: new Date(nowMs).toISOString(),
    });
    finalized++;
  }
  return finalized;
}

// ---------------------------------------------------------------------------
// In-branch ledger scan
// ---------------------------------------------------------------------------

/** A pipeline run whose ledger shows start-but-no-end (interrupted). */
interface InterruptedRun {
  runId: string;
  command: string;
  /** Last phase label recorded for the run (for "after phase X"). */
  lastPhase: string;
  /** Display label from the run's start entry (prompt preview, …). */
  label?: string;
  /** Full original command argument from the run's start entry (restart hint). */
  commandArgs?: string;
}

/**
 * A pipeline run that /pipeline-resume can continue. The two resumable
 * shapes: "interrupted" — start but no terminal end entry (a hard crash /
 * kill / quit mid-flight); "failed" — a terminal end entry with status
 * "failed" (a graceful phase failure). Both keep their completed phase
 * outputs in the sidecar, so a resume re-runs only what is missing.
 * Completed runs (end "ok") are NOT resumable — nothing is left to do.
 */
interface ResumableRun {
  runId: string;
  command: string;
  /** Display label from the run's start entry (prompt preview, …). */
  label?: string;
  /** Full original command argument from the run's start entry. */
  commandArgs?: string;
  /** Last phase label recorded for the run (for "after phase X"). */
  lastPhase: string;
  outcome: "interrupted" | "failed";
}

interface BranchRunInfo {
  runId: string;
  command: string;
  label?: string;
  commandArgs?: string;
  lastPhase: string;
  /**
   * True when the run is a WORKFLOW run (`workflow:run-state` entries) rather
   * than a built-in pipeline run (`pipeline:run-state`). The two families
   * resume through different commands: pipelines via /pipeline-resume
   * (resumableRunsInBranch filters workflows OUT), workflows via
   * /workflow-resume (resumableWorkflowRunsInBranch); interruptedRunsInBranch
   * keeps both. Determined from the run's first run-state entry's customType.
   */
  isWorkflow: boolean;
  /**
   * The status of the run's LAST entry when it is a terminal end entry —
   * last-entry-wins: a /pipeline-resume attempt appends a `resume` entry
   * AFTER a previous `end` entry, which reopens the run; while that attempt
   * is in flight (or after it crashes) the run is interrupted again, and a
   * resumed run that completes ends with its new `end` entry.
   */
  terminalStatus?: "ok" | "failed" | "rejected";
}

interface BranchEntryLike {
  type?: unknown;
  customType?: unknown;
  data?: unknown;
}

/**
 * The data + kind of a run-state ledger entry, for BOTH run-state types
 * (`pipeline:run-state` and `workflow:run-state`). Unknown custom types and
 * malformed data are ignored (return undefined). `isWorkflow` tells the
 * caller which type the entry was, so the scan can route workflow runs to
 * /workflow-resume recovery instead of /pipeline-resume.
 */
function runStateData(
  entry: BranchEntryLike,
): { data: RunStateEntryData; isWorkflow: boolean } | undefined {
  if (!entry || typeof entry !== "object") return undefined;
  if (entry.type !== "custom") return undefined;
  const isWorkflow = entry.customType === CUSTOM_TYPE_WORKFLOW_RUN_STATE;
  const isPipeline = entry.customType === CUSTOM_TYPE_RUN_STATE;
  if (!isWorkflow && !isPipeline) return undefined;
  const d = entry.data;
  if (!d || typeof d !== "object") return undefined;
  if (typeof (d as RunStateEntryData).runId !== "string") return undefined;
  return { data: d as RunStateEntryData, isWorkflow };
}

/**
 * One pass over a session branch collecting per-run ledger info for ALL
 * `pipeline:run-state` runs (interrupted, failed, completed alike).
 *
 * Return order: the order in which each runId's FIRST entry appears in the
 * branch. Per-run `command`/`label`/`commandArgs` come from the run's
 * entries (start/resume entries carry them), `lastPhase` is the last
 * non-start/non-resume/non-end phase label (default "start"), and
 * `terminalStatus` is the status of the run's LAST entry when that entry
 * is a terminal end entry (last-entry-wins — see ResumableRun).
 *
 * Never throws on malformed entries.
 */
function scanRunsInBranch(branch: readonly unknown[]): BranchRunInfo[] {
  const firstSeen: string[] = [];
  const seenSet = new Set<string>();
  const meta = new Map<
    string,
    {
      command?: string;
      label?: string;
      commandArgs?: string;
      isWorkflow: boolean;
    }
  >();
  const lastEntry = new Map<string, { phase?: unknown; status?: unknown }>();
  const lastPhase = new Map<string, string>();

  for (const entry of branch ?? []) {
    const rs = runStateData(entry as BranchEntryLike);
    if (!rs) continue;
    const d = rs.data;
    if (!seenSet.has(d.runId)) {
      seenSet.add(d.runId);
      firstSeen.push(d.runId);
      meta.set(d.runId, {
        command:
          typeof d.command === "string" && d.command ? d.command : undefined,
        label: typeof d.label === "string" ? d.label : undefined,
        commandArgs:
          typeof d.commandArgs === "string" ? d.commandArgs : undefined,
        isWorkflow: rs.isWorkflow,
      });
    }
    lastEntry.set(d.runId, { phase: d.phase, status: d.status });
    if (
      typeof d.phase === "string" &&
      d.phase !== "start" &&
      d.phase !== "resume" &&
      d.phase !== "end"
    ) {
      lastPhase.set(d.runId, d.phase);
    }
  }

  return firstSeen.map((runId) => {
    // firstSeen and meta are kept in lockstep (a runId is pushed to
    // firstSeen only when its meta is set), so this fallback is defensive
    // only — but it must carry the FULL value shape (a required `isWorkflow`
    // plus the optional fields) for the union to type-check.
    const m = meta.get(runId) ?? {
      command: undefined,
      label: undefined,
      commandArgs: undefined,
      isWorkflow: false,
    };
    const le = lastEntry.get(runId) ?? {};
    const terminalStatus =
      le.phase === "end" &&
      (le.status === "ok" || le.status === "failed" || le.status === "rejected")
        ? le.status
        : undefined;
    return {
      runId,
      command: m.command ?? "pipeline",
      label: m.label,
      commandArgs: m.commandArgs,
      lastPhase: lastPhase.get(runId) ?? "start",
      terminalStatus,
      isWorkflow: m.isWorkflow === true,
    };
  });
}

/**
 * Scan a session branch (custom entries) for ALL interrupted pipeline runs:
 * every run whose LAST `pipeline:run-state` entry is not a terminal end
 * entry (a hard crash leaves the last entry at whatever the last recorded
 * state was; a /pipeline-resume attempt in flight — or crashed again —
 * reopens a previously terminal run via its `resume` entry).
 *
 * (Completed runs always end with their `end` entry; a run that finished
 * "failed" is NOT interrupted here — it already reported in-session and is
 * resumable via resumableRunsInBranch instead.)
 *
 * Return order: the order in which each runId's FIRST entry appears in the
 * branch. Returns an empty array for clean branches. Never throws on
 * malformed entries.
 */
export function interruptedRunsInBranch(
  branch: readonly unknown[],
): InterruptedRun[] {
  return scanRunsInBranch(branch)
    .filter((r) => r.terminalStatus === undefined)
    .map(({ runId, command, lastPhase, label, commandArgs }) => ({
      runId,
      command,
      lastPhase,
      label,
      commandArgs,
    }));
}

/**
 * Scan a session branch for all runs /pipeline-resume can continue:
 * interrupted runs (no terminal end entry) plus gracefully failed runs
 * (terminal end "failed"). Completed runs (end "ok") are excluded.
 * WORKFLOW runs are ALWAYS excluded — they are a separate resume family
 * with per-NODE (not per-phase) reuse: /workflow-resume →
 * resumableWorkflowRunsInBranch; workflow runs are still surfaced via
 * interruptedRunsInBranch. `label`/`commandArgs` (when the run's start
 * entry carries them) let the command list runs and feed a resume without
 * the user retyping anything; pre-resume runs lack `commandArgs` and the
 * command falls back to "restart from scratch" for them. Never throws on
 * malformed entries.
 */
export function resumableRunsInBranch(
  branch: readonly unknown[],
): ResumableRun[] {
  return scanRunsInBranch(branch)
    .filter((r) => r.terminalStatus !== "ok" && !r.isWorkflow)
    .map((r) => ({
      runId: r.runId,
      command: r.command,
      label: r.label,
      commandArgs: r.commandArgs,
      lastPhase: r.lastPhase,
      outcome: r.terminalStatus === "failed" ? "failed" : "interrupted",
    }));
}

/**
 * A COMPLETED pipeline run (terminal end "ok") — the inverse filter of
 * resumableRunsInBranch, for consumers that need to know a run FINISHED in a
 * branch (e.g. /fix-review's preflight: "is there a review report in this
 * session" — a completed review run is exactly one that delivered its
 * report). WORKFLOW runs are ALWAYS excluded, like in resumableRunsInBranch:
 * a user workflow named e.g. "review" is a different run family and must
 * never count as a pipeline report. `label` comes from the run's first
 * entry when it carries one. Never throws on malformed entries.
 */
interface CompletedRun {
  runId: string;
  command: string;
  /** Display label from the run's start entry (prompt preview, …). */
  label?: string;
}

export function completedRunsInBranch(
  branch: readonly unknown[],
): CompletedRun[] {
  return scanRunsInBranch(branch)
    .filter((r) => r.terminalStatus === "ok" && !r.isWorkflow)
    .map(({ runId, command, label }) => ({ runId, command, label }));
}

/**
 * A WORKFLOW run /workflow-resume can continue: its ledger run is not `ok`
 * (interrupted / failed / rejected / crashed-still-running), its
 * `state.json` marker — when present — is not `ok` either (the marker
 * wins, mirroring readCompletedPhaseOutputs), AND at least one node
 * completed (marker status "ok") with a persisted, readable output file
 * (`<runDir>/phases/<nodeId>.txt` — the node's JSON string | string[]
 * value, written by the runner when the node completed).
 */
interface ResumableWorkflowRun {
  runId: string;
  /** The workflow name (start-entry commandArgs / marker prompt). */
  name?: string;
  /** The run's last ledger phase (the failed node, when it failed). */
  lastPhase: string;
  outcome: "interrupted" | "failed" | "rejected";
  /** Node ids that completed and whose persisted output is readable. */
  completedNodes: string[];
}

/**
 * The /workflow-resume counterpart of resumableRunsInBranch: all WORKFLOW
 * runs in `branch` that stopped short of `ok` and have at least one
 * completed node with a persisted output (the seed a resume reuses instead
 * of re-running — subagents are not re-spawned, approved gates never
 * re-prompt). Pipeline runs are excluded. `dir` is the session sidecar dir
 * (sessionDelegationDir); in-memory sessions have no persisted node
 * outputs, so `dir` is null/undefined and the result is [] — there is
 * nothing a resume could reuse. Never throws on malformed entries.
 */
export function resumableWorkflowRunsInBranch(
  branch: readonly unknown[],
  dir?: string | null,
): ResumableWorkflowRun[] {
  if (!dir) return [];
  const out: ResumableWorkflowRun[] = [];
  for (const r of scanRunsInBranch(branch)) {
    if (!r.isWorkflow) continue;
    if (r.terminalStatus === "ok") continue;
    const marker = readRunState(dir, r.runId);
    if (marker && marker.status === "ok") continue; // marker wins: run completed
    const completedNodes: string[] = [];
    const nodes = marker?.nodes;
    if (nodes && typeof nodes === "object") {
      for (const [nodeId, st] of Object.entries(nodes)) {
        if (!st || st.status !== "ok") continue;
        const saved = readPhaseOutput(dir, r.runId, nodeId);
        if (saved === undefined) continue; // no persisted output to seed
        completedNodes.push(nodeId);
      }
    }
    if (completedNodes.length === 0) continue;
    out.push({
      runId: r.runId,
      name: r.commandArgs || marker?.prompt || undefined,
      lastPhase: r.lastPhase,
      outcome: r.terminalStatus ?? "interrupted",
      completedNodes,
    });
  }
  return out;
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

// ---------------------------------------------------------------------------
// Pipeline recovery message (the "what do I do now" notice)
// ---------------------------------------------------------------------------

/** Facts a recovery notice needs (the in-session and on-restart sites). */
interface PipelineRecoveryFacts {
  /** Ledger command: "deep-plan" | "review" | "review-quick" | "review-project" | "workflow" (legacy ledger runs of the removed /review-focused command may still say "review-focused"). */
  command: string;
  /** Display label: the deep-plan prompt preview / focused-review label ("focused themed code review on: ...") / "themed code review" / "quick code review". */
  label?: string;
  runId: string;
  /** Last phase reached: "start" (nothing completed) or a phase label. */
  lastPhase?: string;
  /** Absolute sidecar run dir (`<delegations>/<session>/<runId>`); undefined for in-memory sessions (nothing persisted). */
  runDir?: string;
  /** How the run stopped: a phase failure (default) or cancel/abort/crash. */
  kind?: "failed" | "interrupted";
  /** The failure reason (phase error / abort reason) — shown verbatim. */
  reason?: string;
  /** Completed phase count (in-session notices know it; restart notices omit it). */
  completed?: number;
  /** Total phase count for this command. */
  total?: number;
  /** Full original command argument — the restart-from-scratch hint (previewed). */
  commandArgs?: string;
  /** Orphan runs only: the session dir name the run belongs to (open that session to resume). */
  sessionHint?: string;
}

/** Max chars of the original argument shown in the restart-from-scratch hint. */
const RECOVERY_ARGS_PREVIEW_MAX = 60;

/**
 * The exact command that restarts the pipeline from scratch (fresh run, no
 * carry-over): argument-less commands restart bare; deep-plan / focused
 * review embed the original argument (previewed — a truncated preview is
 * still recognizable, and the primary recovery path is the resume, which
 * never needs the argument typed); deslop maps its recorded scope
 * ("changes" | "project") back to the command that reproduces it. Runs
 * recorded before resume support lack the argument — the placeholder says
 * to re-enter it.
 */
export function freshRestartCommand(
  command: string,
  commandArgs?: string,
): string {
  const arg = (commandArgs ?? "").trim();
  // The former /review-focused command was merged into /review with an
  // optional focus: legacy ledger runs of it restart with the merged form.
  const restart = command === "review-focused" ? "review" : command;
  // deep-plan's prompt and (legacy) review-focused's focus are REQUIRED
  // arguments; /review and /review-quick take the focus OPTIONALLY. Embed
  // the recorded argument (previewed — a truncated preview is still
  // recognizable, and the primary recovery path is the resume, which never
  // needs the argument typed); a run recorded before resume support (no
  // argument) gets a placeholder instead. Runs whose command takes no
  // argument restart bare.
  if (
    command === "deep-plan" ||
    command === "review-focused" ||
    ((command === "review" || command === "review-quick") && arg)
  ) {
    if (!arg)
      return `/${restart} <${command === "deep-plan" ? "prompt" : "focus"}>`;
    const preview =
      arg.length <= RECOVERY_ARGS_PREVIEW_MAX
        ? arg
        : arg.slice(0, RECOVERY_ARGS_PREVIEW_MAX) + "…";
    return `/${restart} "${preview}"`;
  }
  // The deslop scope is recorded in commandArgs; map it back to the command
  // that reproduces it (an unknown/missing value fails safe to the
  // change-scoped run, like the /pipeline-resume handler).
  if (command === "deslop") {
    return commandArgs === "project" ? "/deslop-project" : "/deslop";
  }
  // A workflow run re-runs from scratch by name (the recorded name is
  // commandArgs — a /workflow-resume <runId> that reuses the completed
  // nodes is the better path when node outputs were persisted).
  if (command === "workflow") {
    const name = (commandArgs ?? "").trim();
    return name ? `/workflow ${name}` : "/workflows";
  }
  return `/${command}`;
}

function recoveryDisplay(command: string, label?: string): string {
  switch (command) {
    case "deep-plan":
      return label ? `Deep plan "${label}"` : "Deep plan";
    case "review-focused":
      // Legacy: the removed /review-focused command (merged into /review
      // <focus>); old ledger runs still display with the former label.
      return label
        ? `Focused themed review on: "${label}"`
        : "Focused themed review";
    case "review-project":
      return "Project-wide themed review";
    case "review-quick":
      // A focused /review-quick run records label "focused quick code
      // review on: ..." — show it (a bare run's label is "quick code
      // review", indistinguishable from the fallback).
      return label?.startsWith("focused") ? label : "Quick code review";
    case "review":
      // A focused /review run records label "focused themed code review
      // on: ..." — show it (a bare run's label is "themed code review",
      // indistinguishable from the fallback).
      return label?.startsWith("focused") ? label : "Themed code review";
    case "workflow":
      return label ? `Workflow "${label}"` : "Workflow";
    default:
      return label ? `${command} "${label}"` : command;
  }
}

/**
 * The recovery TAIL: the "what do I do now" lines every pipeline failure
 * notice carries — how to RESUME the same run reusing the done phases
 * (`/pipeline-resume <runId>`), where the done outputs are preserved, and
 * how to restart from scratch (the exact command with the original
 * argument). The in-session failure notices (mode-commands/pipeline.ts)
 * build their own first line (phase + reason, matching the pre-resume
 * wording) and append these; the on-restart notices (delegation-log
 * extension) use pipelineRecoveryMessage, which adds the first line.
 *
 * In-memory sessions (no `runDir`) cannot be resumed — the lines say so
 * instead of pointing at a dir that does not exist.
 */
export function pipelineRecoveryTail(f: PipelineRecoveryFacts): string[] {
  const lines: string[] = [];
  // WORKFLOW runs resume per-NODE (a /workflow-resume reuses every
  // completed node's persisted output and re-runs the rest); the re-run
  // from scratch stays the fallback when nothing was persisted. No
  // /pipeline-resume hint, no "done outputs preserved" line (that wording
  // is the phase-resume map's, not the node-seed's).
  if (f.command === "workflow") {
    if (f.runDir) {
      lines.push(
        `Resume where it left off: ${f.sessionHint ? "open that session, then " : ""}/workflow-resume ${f.runId} (reuses the completed nodes, re-runs the rest).`,
      );
    }
    lines.push(
      `Re-run from scratch: ${freshRestartCommand("workflow", f.commandArgs)}`,
    );
    return lines;
  }
  if (f.runDir) {
    // Marker-claim resume (markerResumableRuns + claimMarkerRun) makes
    // /pipeline-resume work from ANY session of the run's project, so the
    // old "open that session, then" advice is dropped: it was unactionable
    // whenever the crash never persisted the session file (pi writes it
    // lazily, on the first assistant message — a mid-run crash produced
    // none, so there was no session to open).
    lines.push(
      `Resume where it left off: /pipeline-resume ${f.runId} (reuses the done phases, re-runs the rest${
        f.sessionHint ? "; works from any session of this project" : ""
      }).`,
    );
    const count =
      typeof f.completed === "number" && typeof f.total === "number"
        ? ` (${f.completed}/${f.total} phases)`
        : "";
    lines.push(`Done outputs preserved at ${f.runDir}${count}.`);
  } else {
    lines.push(
      "No sidecar outputs were recorded for this run (in-memory session) — it cannot be resumed.",
    );
  }
  if (f.command) {
    lines.push(
      `Restart from scratch: ${freshRestartCommand(f.command, f.commandArgs)}`,
    );
  }
  return lines;
}

/**
 * The full on-restart interruption notice: a first line describing what
 * happened (phase reached, any reason, orphan/session context) plus the
 * recovery tail (see pipelineRecoveryTail). This is the message the
 * delegation-log extension prints when a session (re)starts and a pipeline
 * run in it has no terminal ledger entry.
 */
export function pipelineRecoveryMessage(f: PipelineRecoveryFacts): string {
  const display = recoveryDisplay(f.command, f.label);
  const phase =
    f.lastPhase && f.lastPhase !== "start" && f.lastPhase !== "startup"
      ? f.lastPhase
      : undefined;
  const reason = f.reason ? `: ${f.reason}` : "";
  let phrase: string;
  if (f.kind === "failed") {
    phrase = phase
      ? `${phase} phase failed${reason}`
      : `could not start${reason}`;
  } else {
    phrase = phase
      ? `was interrupted after ${phase}${reason ? ` (${reason})` : ""}`
      : `was interrupted before any phase completed${
          reason ? ` (${reason})` : ""
        }`;
  }
  if (f.sessionHint) phrase += ` (session ${f.sessionHint})`;
  const firstLine = `${f.sessionHint ? "Orphaned " : ""}${display} ${phrase}.`;
  return [firstLine, ...pipelineRecoveryTail(f)].join("\n");
}
