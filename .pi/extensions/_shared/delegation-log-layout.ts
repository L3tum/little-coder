// Sidecar path derivation and directory creation.
// All producers and consumers use these helpers so run ids, phase labels,
// and session ids map to the same on-disk locations.

import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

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
  return runDir(delegationsRoot(), String(sessionId));
}

/**
 * The one safe derivation for a run directory. Normal callers pass the raw
 * run id and get the same sanitized path segment as every other writer. The
 * `exact` form is for names obtained from readdir (already on disk): it never
 * sanitizes them, which lets shutdown rewrite the exact directory it scanned
 * even when a crafted marker's recorded run id differs from its dir name.
 *
 * Both forms reject dots-only segments and verify that the resolved result is
 * a direct child of `root`; a crafted id therefore cannot escape the sidecar
 * tree through `..`, an absolute path, or a separator.
 */
export interface RunDirOptions {
  exact?: boolean;
}

export function runDir(
  root: string | null | undefined,
  id: string,
  options: RunDirOptions = {},
): string | undefined {
  if (!root || typeof id !== "string" || !id) return undefined;
  if (
    options.exact &&
    (id.includes("/") || id.includes("\\") || /^\.*$/.test(id))
  ) {
    return undefined;
  }
  const segment = options.exact ? id : safeFilePart(id);
  if (!segment || segment.includes("\0") || /^\.*$/.test(segment))
    return undefined;
  const rootAbsolute = resolve(root);
  const candidateAbsolute = resolve(rootAbsolute, segment);
  // A direct-child check is stronger than a prefix check: it rejects `..`,
  // absolute crafted ids, and any accidental nested path without rejecting
  // legitimate dots inside an otherwise safe segment.
  if (dirname(candidateAbsolute) !== rootAbsolute) return undefined;
  return join(root, segment);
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
  try {
    const header = sessionManager.getHeader?.();
    if (!header || typeof header !== "object") return undefined;
    const id = (header as { id?: unknown }).id;
    if (typeof id !== "string" || !id) return undefined;
    return delegationDir(id);
  } catch {
    // A stale session manager must not turn shutdown/recovery into an
    // unhandled rejection. Treat it exactly like an in-memory session.
    return undefined;
  }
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
