/**
 * Delegation Log Extension
 *
 * Two jobs for the subagent/pipeline persistence that the subagent tool and
 * the mode-commands pipelines write (see _shared/delegation-log.js):
 *
 * 1. RENDERER — `pipeline:run-state` entries render as one compact line
 *    (paths, not text — the full phase outputs live in the sidecar files
 *    the entries reference); completed `workflow:run-state` subagent pointers
 *    get the same treatment without adding workflow progress noise. Clicking
 *    a line with a `transcriptPath`/`transcriptPaths` expands a bounded
 *    child-transcript preview inline; normal Ctrl+O expansion does the same. This keeps
 *    pipeline phase progress compact while making each subagent inspectable.
 *    `subagent:delegation`
 *    entries are deliberately NOT rendered: the subagent tool's own
 *    call/result rendering already reports every run (agent, mode,
 *    ok/failed, output, usage), so a second line per run would be
 *    redundant noise. The entries are still appended to the session JSONL
 *    (state persistence, never sent to the LLM) and remain the durable
 *    in-session pointer at each run's sidecar transcript — the TUI simply
 *    skips custom entries that have no registered renderer.
 *
 * 2. INTERRUPTION DETECTION — at session_start, surface a pipeline run that
 *    a crash left in flight:
 *    (a) IN-BRANCH scan — the session's own `pipeline:run-state` ledger:
 *        every run whose entries never reached a terminal "end" entry was
 *        interrupted (covers every session whose file was flushed). This
 *        scan is SKIPPED on `reason: "reload"` (a reload can fire mid-run —
 *        flagging a live run would poison the notified.json dedupe) and is
 *        additionally gated on the on-disk state.json marker via a
 *        PROCESS-LIVENESS check: a `running` marker whose `startedAt` is
 *        AFTER this extension module loaded may still have a live run
 *        behind it (an in-process session switch) and is deferred to the
 *        age-gated orphan scan; a `running` marker started by an earlier
 *        process is necessarily dead — a fresh crash — and notifies now;
 *    (b) ORPHAN scan — on-disk state.json markers still `running` older than
 *        24 h: the crash signature for the fresh-session window where the
 *        ledger entries were never flushed (a run whose owning process died
 *        cannot legitimately keep running — with the per-phase watchdog
 *        disabled by default, there is no time budget to bound it either). It
 *        is scheduled with `setImmediate` so the synchronous walk over every
 *        session dir cannot stall session startup.
 *
 *    Both are best-effort and notification-only (re-run the command to
 *    continue); recovery must never break session start. Each run is
 *    notified exactly ONCE: a `<root>/notified.json` runId set (atomic
 *    write) suppresses repeat notifications across launches, so a crashed
 *    run does not re-warn on every session start. The whole hook is
 *    skipped in subagent child processes
 *    (LITTLE_CODER_SUBAGENT / PI_SUBAGENT_DEPTH — the same guard the
 *    mode-commands handlers use): children have fresh sessions, so a scan
 *    there is pure waste.
 */

import type {
  EntryRenderer,
  ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { Container, MouseRegion, Text } from "@earendil-works/pi-tui";
import { realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import {
  CUSTOM_TYPE_RUN_STATE,
  CUSTOM_TYPE_WORKFLOW_RUN_STATE,
  delegationsRoot,
  interruptedRunsInBranch,
  markRunIdsNotified,
  markerHasLiveOwner,
  markerIsRetired,
  orphanedRunningRuns,
  runOwnerTimeMs,
  pipelineRecoveryMessage,
  readNotifiedRunIds,
  readRunStateByRunId,
  resolveRunDirectoryByRunId,
  sessionDelegationDir,
  type RunStateEntryData,
} from "../_shared/delegation-log.js";
import { tailWindowEntries } from "../_shared/entry-stream.mjs";
import { stripAnsi } from "../_shared/terminal.js";
import { isSubagentProcess } from "../_shared/subagent-process.ts";

/** Wall-clock time this extension module loaded (= this process started).
 * A `running` marker started BEFORE this cannot have a live run behind it
 * on any non-reload session_start (the process that started it is gone); a
 * marker started AFTER may be a run still live in THIS process (in-process
 * session switch) — those keep deferring to the age-gated orphan scan so a
 * live run's runId is never poisoned into notified.json. */
const MODULE_LOADED_AT = Date.now();

const TRANSCRIPT_PREVIEW_BYTES = 512 * 1024;
const TRANSCRIPT_PREVIEW_ENTRIES = 80;
const TRANSCRIPT_PREVIEW_TEXT_BYTES = 64 * 1024;

/** Compact, terminal-safe rendering for a persisted child JSONL entry. */
function transcriptEntryText(entry: Record<string, unknown>): string {
  if (entry.type === "message") {
    const msg =
      entry.message && typeof entry.message === "object"
        ? (entry.message as Record<string, unknown>)
        : {};
    const role = typeof msg.role === "string" ? msg.role : "message";
    const content = msg.content;
    const blocks = Array.isArray(content) ? content : [];
    const text =
      typeof content === "string"
        ? content
        : blocks
            .map((block) => {
              if (!block || typeof block !== "object") return "";
              const b = block as Record<string, unknown>;
              return b.type === "text" && typeof b.text === "string"
                ? b.text
                : "";
            })
            .filter(Boolean)
            .join("\n");
    const thinking = blocks
      .map((block) => {
        if (!block || typeof block !== "object") return "";
        const b = block as Record<string, unknown>;
        return b.type === "thinking" && typeof b.thinking === "string"
          ? b.thinking
          : "";
      })
      .filter(Boolean)
      .join("\n");
    const tools = blocks
      .map((block) => {
        if (!block || typeof block !== "object") return "";
        const b = block as Record<string, unknown>;
        if (b.type !== "toolCall") return "";
        let args = "";
        try {
          args = JSON.stringify(b.arguments ?? {});
        } catch {
          args = "{}";
        }
        return `⚙ ${typeof b.name === "string" ? b.name : "tool"} ${args}`;
      })
      .filter(Boolean);
    return [
      `${role}:`,
      text,
      thinking ? `thinking:\n${thinking}` : "",
      ...tools,
    ]
      .filter(Boolean)
      .join("\n");
  }
  if (entry.type === "custom")
    return `[${String(entry.customType ?? "custom")}]`;
  if (entry.type === "compaction") return "— context compacted —";
  try {
    return JSON.stringify(entry);
  } catch {
    return `[${String(entry.type ?? "entry")}]`;
  }
}

/** Read only a bounded tail; a multi-GB child session is never slurped. */
function transcriptPreview(path: string): string {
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
    )
      return `transcript unavailable: ${path}`;
    const st = statSync(candidate);
    const entries =
      tailWindowEntries(candidate, st.size, TRANSCRIPT_PREVIEW_BYTES) ?? [];
    const selected = entries.slice(-TRANSCRIPT_PREVIEW_ENTRIES);
    let text = selected.map(transcriptEntryText).filter(Boolean).join("\n\n");
    if (!text) text = "transcript has not been written yet";
    if (text.length > TRANSCRIPT_PREVIEW_TEXT_BYTES)
      text = `${text.slice(0, TRANSCRIPT_PREVIEW_TEXT_BYTES)}\n…`;
    if (
      st.size > TRANSCRIPT_PREVIEW_BYTES ||
      entries.length > TRANSCRIPT_PREVIEW_ENTRIES ||
      text.length >= TRANSCRIPT_PREVIEW_TEXT_BYTES
    ) {
      text += "\n… showing a bounded tail of the transcript …";
    }
    return text;
  } catch {
    return `transcript unavailable: ${path}`;
  }
}

export default function delegationLogExtension(pi: ExtensionAPI): void {
  // -----------------------------------------------------------------------
  // Renderer (one compact line; transcript text is loaded only on expansion)
  //
  // NOTE: there is deliberately NO renderer for `subagent:delegation`
  // entries. The subagent tool's renderCall/renderResult already reports
  // each run (agent, mode, ok/failed, output, usage); rendering the ledger
  // entry too would double-print the same status (plus a 200-char task
  // preview and the full transcript path) on top of it. An unregistered
  // customType renders nothing in the TUI (addCustomEntryToChat skips it),
  // so the entries stay invisible while remaining persisted in the session
  // JSONL.
  // -----------------------------------------------------------------------

  const renderRunState: EntryRenderer<RunStateEntryData> = (entry, options) => {
    const d = entry.data;
    if (!d || typeof d !== "object") return undefined;
    const error = d.error ? ` (${stripAnsi(d.error)})` : "";
    const spec = d.specPath ? ` [spec: ${stripAnsi(d.specPath)}]` : "";
    const summaryText = `⚙ ${stripAnsi(d.command)}: ${stripAnsi(d.phase)} ${stripAnsi(d.status)}${error}${spec}`;
    const summary = new Text(summaryText, 0, 0);
    const paths = [
      ...new Set(
        (
          d.transcriptPaths ?? (d.transcriptPath ? [d.transcriptPath] : [])
        ).filter((path): path is string => typeof path === "string" && !!path),
      ),
    ];
    // Keep the old compact Text component for entries without a sidecar.
    // A clicked phase gets an inline transcript preview, just like the
    // normal subagent output expansion, without embedding it in the ledger.
    if (!paths.length) return summary;
    summary.setText(`${summaryText} [click: transcript]`);
    let expanded = options?.expanded === true;
    const previewText = (): string =>
      paths
        .map((path, index) =>
          paths.length > 1
            ? `--- transcript ${index + 1}/${paths.length} ---\n${transcriptPreview(path)}`
            : transcriptPreview(path),
        )
        .join("\n\n");
    const preview = new Text(expanded ? previewText() : "", 0, 0);
    const box = new Container();
    const row = new MouseRegion(summary, (event) => {
      if (event.type === "click" && event.button === "left") {
        expanded = !expanded;
        preview.setText(expanded ? previewText() : "");
        box.invalidate();
        return { handled: true, render: true };
      }
      return undefined;
    });
    box.addChild(row);
    box.addChild(preview);
    return box;
  };
  pi.registerEntryRenderer(CUSTOM_TYPE_RUN_STATE, renderRunState);
  pi.registerEntryRenderer<RunStateEntryData>(
    CUSTOM_TYPE_WORKFLOW_RUN_STATE,
    (entry, options, theme) => {
      const d = entry.data as RunStateEntryData | undefined;
      // Workflow progress already has its own node strip. Keep the session
      // ledger quiet for code/gate/running transitions; only the completed
      // subagent pointer needs a clickable transcript row.
      if (!d?.transcriptPath && !d?.transcriptPaths?.length) return undefined;
      return renderRunState(entry, options, theme);
    },
  );

  // -----------------------------------------------------------------------
  // Interruption detection (session_start)
  // -----------------------------------------------------------------------

  pi.on("session_start", (event, ctx) => {
    // Subagent child processes: fresh sessions, nothing to recover from.
    if (isSubagentProcess()) {
      return;
    }
    if (!ctx.hasUI) return;
    const notify = (message: string): void => {
      try {
        ctx.ui.notify?.(message, "warning");
      } catch {
        /* recovery must never break session start */
      }
    };

    // Notification dedupe: a crash notifies exactly once per runId. Without
    // this marker the orphan scan would re-notify the same run on every
    // session start (per project) — sidecars are never pruned, so until
    // the user deletes the dir (or the 200-id cap rolls the id out). Read
    // once at the top; ids notified in THIS call are marked once at the end.
    const notified = readNotifiedRunIds();
    const newlyNotified: string[] = [];
    const excludedRunIds = new Set<string>(notified);

    // (a) In-branch ledger scan: a `pipeline:run-state` start with no
    // terminal "end" entry for the same runId is an interrupted run.
    //
    // RELOAD is special: session_start ALSO fires on an in-process extension
    // `reload`, which can land WHILE a pipeline is still running. The
    // in-branch scan would then flag the live run as "interrupted" and write
    // its runId to notified.json; if that run later genuinely crashes, its
    // crash notification would be suppressed until the 200-id dedupe cap
    // rolls the id out of notified.json — poisoning the dedupe the orphan
    // scan relies on. On reload we skip the in-branch scan entirely and
    // leave the age-gated orphan scan (b) as the sole detector (it only
    // fires once a marker is 24 h old, so a live run can never be caught by
    // it).
    if (event.reason !== "reload") {
      try {
        // Every start-without-terminal-end run in this session's ledger, in
        // first-seen order (a branch can hold several interrupted runs —
        // e.g. an older crashed run shadowed by a later successful one).
        const interrupted = interruptedRunsInBranch(
          ctx.sessionManager.getBranch(),
        );
        // One marker dir for the whole loop: header id -> per-session
        // sidecar dir (undefined for in-memory sessions).
        const dir = sessionDelegationDir(ctx.sessionManager);
        for (const run of interrupted) {
          if (notified.has(run.runId)) continue;
          // PROCESS-LIVENESS CROSS-CHECK: the in-branch scan sees a
          // start-without-end but has no way to know the run's fate. The
          // one way a run can still be LIVE when session_start fires is if
          // THIS process started it (an in-process session switch) — reload
          // already skips this scan entirely, so on any reason reaching here
          // only the current process's own runs are at risk. Compare the
          // marker's startedAt against MODULE_LOADED_AT (process start):
          //   - marker started BEFORE this process loaded → that process is
          //     gone → a `running` marker is a FRESH CRASH → notify now
          //     (previously such a crash waited up to 24 h for the orphan
          //     scan to age the marker out);
          //   - marker started AFTER module load (or unparseable) → a run
          //     may still be live in this process → defer to the age-gated
          //     orphan scan, keeping the runId out of notified.json so a
          //     later genuine crash is never pre-marked as notified.
          // An absent (in-memory session / no sidecars) or terminal marker
          // also falls through to the normal in-branch notification. The
          // per-run marker read is isolated: one malformed marker must not
          // break the notification for the other runs.
          let marker;
          try {
            marker = readRunStateByRunId(dir, run.runId);
          } catch {
            marker = undefined;
          }
          // A resumed run keeps its original startedAt but receives a new
          // owner timestamp and pid. Use that owner timestamp here too: a
          // newer process must not mistake its own recycled pid for a stale
          // pre-resume marker. Legacy markers without pid retain the
          // timestamp-only heuristic.
          if (marker && markerIsRetired(marker)) {
            excludedRunIds.add(run.runId);
            continue;
          }
          const markerOwnerMs = marker ? runOwnerTimeMs(marker, NaN) : NaN;
          const mayBeLiveInProcess =
            !!marker &&
            marker.status === "running" &&
            Number.isFinite(markerOwnerMs) &&
            markerOwnerMs >= MODULE_LOADED_AT &&
            (typeof marker.pid !== "number" ||
              markerHasLiveOwner(marker, markerOwnerMs));
          if (!mayBeLiveInProcess) {
            excludedRunIds.add(run.runId);
            // The full recovery message: what happened + where the done
            // work is + /pipeline-resume <runId> (reuses the done phases) +
            // the exact restart-from-scratch command.
            notify(
              stripAnsi(
                pipelineRecoveryMessage({
                  command: run.command,
                  label: run.label,
                  runId: run.runId,
                  lastPhase: run.lastPhase,
                  runDir: resolveRunDirectoryByRunId(dir, run.runId),
                  kind: "interrupted",
                  commandArgs: run.commandArgs,
                }),
              ),
            );
            newlyNotified.push(run.runId);
          }
        }
      } catch {
        /* best-effort */
      }
    }

    // (b) Orphan scan: state.json markers still `running` past the 24 h
    // limit — closes the fresh-session crash gap the ledger cannot cover.
    // Deferred off the startup hot path with setImmediate: the walk is
    // synchronous FS over EVERY session dir, so a large sidecar tree must
    // not stall session startup; the in-branch scan above stays
    // synchronous (in-memory, cheap). A notification arriving a tick later
    // is unobservable.
    try {
      setImmediate(() => {
        try {
          // Orphan notices are PER-PROJECT: a crashed run from ANOTHER
          // project must not ping this project's TUI (its notice points at
          // that project's session — resuming from here is impossible). The
          // current project is this session's cwd — the same source the
          // pipeline stores in the marker's `cwd`, so a same-project run
          // always matches; resolve() only normalizes form (trailing slash,
          // dot segments) and is pure string math for absolute paths. A
          // marker lacking a cwd (corrupt) still notifies: better one
          // unattributed notice than a silently swallowed crash.
          const projectCwd = resolve(ctx.cwd ?? process.cwd());
          for (const orphan of orphanedRunningRuns(
            undefined,
            Date.now(),
            excludedRunIds,
          )) {
            if (orphan.state.cwd && resolve(orphan.state.cwd) !== projectCwd) {
              continue;
            }
            notify(
              stripAnsi(
                pipelineRecoveryMessage({
                  command: orphan.state.command,
                  label: orphan.state.prompt,
                  runId: orphan.runId,
                  lastPhase: orphan.state.phase ?? "start",
                  runDir: dirname(orphan.statePath),
                  kind: "interrupted",
                  commandArgs: orphan.state.commandArgs,
                  sessionHint: orphan.sessionId,
                }),
              ),
            );
            newlyNotified.push(orphan.runId);
          }
        } catch {
          /* best-effort */
        }
        // Mark everything notified in THIS call (in-branch + orphan) once,
        // at the end of the deferred pass.
        if (newlyNotified.length > 0) {
          try {
            markRunIdsNotified(undefined, newlyNotified);
          } catch {
            /* best-effort */
          }
        }
      });
    } catch {
      /* best-effort — scheduling must never break session start either */
    }
  });
}
