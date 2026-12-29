// Completed-phase output sidecars used to seed pipeline and workflow resumes.
// Outputs are byte-capped, UTF-8-safe, atomically written, and never throw
// into the running pipeline.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  phaseFilePart,
  runDir,
  writeDelegationRunText,
} from "./delegation-log-layout.ts";
import {
  findRunStateByRunId,
  resolveRunDirectoryByRunId,
} from "./delegation-log-state.ts";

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
  const runDirectory = runDir(dir, runId);
  if (!runDirectory) return undefined;
  return join(runDirectory, "phases", phaseFilePart(phase) + ".txt");
}

/** Resolve the exact run directory when a legacy/crafted name differs. */
function phaseOutputPathForExistingRun(
  dir: string | null | undefined,
  runId: string,
  phase: string,
): string | undefined {
  const runDirectory = resolveRunDirectoryByRunId(dir, runId);
  if (!runDirectory) return undefined;
  return join(runDirectory, "phases", phaseFilePart(phase) + ".txt");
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
  if (!dir) return;
  const runDirectory = resolveRunDirectoryByRunId(dir, runId);
  if (!runDirectory) return;
  try {
    writeDelegationRunText(
      dir,
      runDirectory,
      phaseFilePart(phase) + ".txt",
      capPhaseOutput(text ?? ""),
      true,
    );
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
  const p = phaseOutputPathForExistingRun(dir, runId, phase);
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
  const match = findRunStateByRunId(dir, runId);
  const completed = match?.state.completedPhases;
  if (!completed || typeof completed !== "object") return out;
  for (const phase of Object.keys(completed)) {
    if (!phase || phase === "start" || phase === "end" || phase === "resume")
      continue;
    const text = readPhaseOutput(dir, runId, phase);
    if (text !== undefined) out.set(phase, text);
  }
  return out;
}
