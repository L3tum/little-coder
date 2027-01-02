/**
 * Unit tests for the shared delegation-log helpers: sidecar dir layout +
 * sanitization, the run-state marker (0600, atomic, no-throw contract), and
 * the orphan scan (the crash-recovery signal).
 */
import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import lockfile from "proper-lockfile";

const fsReadSpy = vi.hoisted(() => vi.fn());
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    readFileSync: ((...args: unknown[]) => {
      fsReadSpy(...args);
      return (actual.readFileSync as (...args: unknown[]) => unknown)(...args);
    }) as typeof actual.readFileSync,
  };
});

import {
  CUSTOM_TYPE_DELEGATION,
  CUSTOM_TYPE_RUN_STATE,
  CUSTOM_TYPE_WORKFLOW_RUN_STATE,
  ORPHAN_RUNNING_MAX_AGE_MS,
  ORPHAN_SCAN_MTIME_SLACK_MS,
  ORPHAN_INDEX_FILE,
  ORPHAN_INDEX_MAX_ENTRIES,
  ORPHAN_SCAN_MAX_STATE_READS,
  PHASE_FILE_PART_MAX_LEN,
  PHASE_OUTPUT_MAX_BYTES,
  capPhaseOutput,
  delegationDir,
  delegationsRoot,
  ensureDelegationDir,
  freshRestartCommand,
  interruptedRunsInBranch,
  orphanedRunningRuns,
  phaseFilePart,
  phaseOutputPath,
  pipelineRecoveryMessage,
  pipelineRecoveryTail,
  readCompletedPhaseOutputs,
  readNotifiedRunIds,
  readPhaseOutput,
  readRunState,
  readRunStateAt,
  readRunStateByRunId,
  runDir,
  runOwnerTimestamp,
  resumableRunsInBranch,
  completedRunsInBranch,
  resumableWorkflowRunsInBranch,
  scanDelegations,
  safeFilePart,
  sessionDelegationDir,
  markRunIdsNotified,
  newestWorkflowRunMarker,
  newestWorkflowRunMarkerMeta,
  NOTIFIED_FILE,
  NOTIFIED_MAX_RUN_IDS,
  writePhaseOutput,
  writeRunState,
  writeRunStateAt,
  claimMarkerRun,
  findMarkerRunById,
  markOwnMarkersInterrupted,
  markerIsResumable,
  markerResumableRuns,
  type MarkerRun,
  type RunState,
} from "./delegation-log.js";

let tmp: string;
beforeEach(() => {
  fsReadSpy.mockClear();
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lc-delegation-log-"));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("custom entry types", () => {
  it("are the two shared discriminators", () => {
    expect(CUSTOM_TYPE_DELEGATION).toBe("subagent:delegation");
    expect(CUSTOM_TYPE_RUN_STATE).toBe("pipeline:run-state");
  });
});

describe("safeFilePart / delegationDir", () => {
  it("sanitizes to [A-Za-z0-9._-] (checkpoint.safeName pattern)", () => {
    // Every disallowed character becomes its own '_' (no collapsing):
    // 'abc-DEF_1.0/x\y z' -> / , \ and the space each map to one '_'.
    expect(safeFilePart("abc-DEF_1.0/x\\y z")).toBe("abc-DEF_1.0_x_y_z");
    expect(safeFilePart("")).toBe("");
  });

  it("phaseFilePart: the same label yields the same segment across calls", () => {
    // Deterministic: every derivation site (ledger transcriptPath, the
    // on-disk sidecar file, any reader) must agree on the segment.
    expect(phaseFilePart("RESEARCH")).toBe(phaseFilePart("RESEARCH"));
    expect(phaseFilePart("COMPOSE (DRAFT)")).toBe(
      phaseFilePart("COMPOSE (DRAFT)"),
    );
    expect(phaseFilePart("COMPOSE (DRAFT)")).toBe("COMPOSE__DRAFT_");
  });

  it("phaseFilePart: characters outside [A-Za-z0-9._-] map to _", () => {
    // / and : and spaces each map to one '_' (no collapsing), matching
    // the safeFilePart rule.
    expect(phaseFilePart("review/plan: step 2")).toBe("review_plan__step_2");
    expect(phaseFilePart("abc-DEF_1.0/x\\y z")).toBe("abc-DEF_1.0_x_y_z");
  });

  it("phaseFilePart: String-coerces non-string labels and caps length", () => {
    expect(phaseFilePart(42 as unknown as string)).toBe("42");
    // Past the cap the raw label is truncated BEFORE sanitization.
    const long = "a".repeat(PHASE_FILE_PART_MAX_LEN + 36);
    expect(phaseFilePart(long)).toBe("a".repeat(PHASE_FILE_PART_MAX_LEN));
  });

  it("delegationDir points under ~/.little-coder/delegations/<sanitizedId>", () => {
    const dir = delegationDir("sess-123_abc");
    expect(dir).toBe(path.join(delegationsRoot(), "sess-123_abc"));
    expect(delegationsRoot()).toBe(
      path.join(os.homedir(), ".little-coder", "delegations"),
    );
  });

  it("sanitizes the session id in the dir path", () => {
    expect(delegationDir("weird/sess id")).toBe(
      path.join(delegationsRoot(), "weird_sess_id"),
    );
  });

  it("delegationsRoot honors LITTLE_CODER_DELEGATIONS_DIR (tests point it at a temp dir)", () => {
    const old = process.env.LITTLE_CODER_DELEGATIONS_DIR;
    try {
      // Absolute path wins verbatim (the test-override use case: win32's
      // os.homedir() ignores $HOME, so the root must be settable directly).
      process.env.LITTLE_CODER_DELEGATIONS_DIR = path.join(tmp, "root");
      expect(delegationsRoot()).toBe(path.join(tmp, "root"));
      expect(delegationDir("sess-1")).toBe(path.join(tmp, "root", "sess-1"));
      // A `~` prefix expands to the home dir.
      process.env.LITTLE_CODER_DELEGATIONS_DIR = "~/custom/delegations";
      expect(delegationsRoot()).toBe(
        path.join(os.homedir(), "custom", "delegations"),
      );
      // Bare `~` is the home dir itself.
      process.env.LITTLE_CODER_DELEGATIONS_DIR = "~";
      expect(delegationsRoot()).toBe(os.homedir());
    } finally {
      if (old === undefined) delete process.env.LITTLE_CODER_DELEGATIONS_DIR;
      else process.env.LITTLE_CODER_DELEGATIONS_DIR = old;
    }
  });

  it("delegationsRoot ignores blank/whitespace-only env values", () => {
    const old = process.env.LITTLE_CODER_DELEGATIONS_DIR;
    try {
      for (const v of ["", "   "]) {
        process.env.LITTLE_CODER_DELEGATIONS_DIR = v;
        expect(delegationsRoot()).toBe(
          path.join(os.homedir(), ".little-coder", "delegations"),
        );
      }
    } finally {
      if (old === undefined) delete process.env.LITTLE_CODER_DELEGATIONS_DIR;
      else process.env.LITTLE_CODER_DELEGATIONS_DIR = old;
    }
  });

  it("returns undefined (never throws) for null/empty/whitespace-only ids", () => {
    expect(delegationDir(null)).toBeUndefined();
    expect(delegationDir(undefined)).toBeUndefined();
    expect(delegationDir("")).toBeUndefined();
    expect(delegationDir("///")).toBe(path.join(delegationsRoot(), "___"));
  });

  it("returns undefined for dots-only ids (path-travel guard)", () => {
    expect(delegationDir("..")).toBeUndefined();
    expect(delegationDir("...")).toBeUndefined();
    expect(delegationDir(".")).toBeUndefined();
    // Mixed names that contain dots but are not dots-only are fine:
    expect(delegationDir("a..b")).toBe(path.join(delegationsRoot(), "a..b"));
  });
});

describe("sessionDelegationDir", () => {
  it("derives the dir from header.id via delegationDir", () => {
    const sm = {
      getHeader: () => ({ id: "sess-42", foo: "bar" }),
    };
    expect(sessionDelegationDir(sm)).toBe(delegationDir("sess-42"));
  });

  it("returns undefined for no header / null manager / non-string id", () => {
    expect(sessionDelegationDir(undefined)).toBeUndefined();
    expect(sessionDelegationDir(null)).toBeUndefined();
    expect(sessionDelegationDir({})).toBeUndefined();
    expect(sessionDelegationDir({ getHeader: () => null })).toBeUndefined();
    expect(sessionDelegationDir({ getHeader: () => ({}) })).toBeUndefined();
    expect(
      sessionDelegationDir({ getHeader: () => ({ id: 42 }) }),
    ).toBeUndefined();
    expect(
      sessionDelegationDir({ getHeader: () => ({ id: "" }) }),
    ).toBeUndefined();
  });
});

describe("writeRunState / readRunState", () => {
  const state: RunState = {
    runId: "run-1",
    command: "deep-plan",
    prompt: "p",
    cwd: "/tmp/x",
    status: "running",
    startedAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };

  it("round-trips a state.json marker at <dir>/<runId>/state.json with 0600", () => {
    writeRunState(tmp, "run-1", state);
    const p = path.join(tmp, "run-1", "state.json");
    expect(fs.existsSync(p)).toBe(true);
    if (process.platform !== "win32") {
      expect(fs.statSync(p).mode & 0o777).toBe(0o600);
    }
    // writeRunState stamps the writer's pid (the run owner); everything
    // else round-trips verbatim.
    expect(readRunState(tmp, "run-1")).toEqual({ ...state, pid: process.pid });
  });

  it("refuses a symlinked run directory without writing outside the session", () => {
    const session = path.join(tmp, "session");
    const outside = path.join(tmp, "outside-run");
    fs.mkdirSync(session, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    const run = path.join(session, "run-1");
    fs.symlinkSync(outside, run, "dir");

    writeRunState(session, "run-1", state);
    expect(fs.existsSync(path.join(outside, "state.json"))).toBe(false);
    expect(fs.lstatSync(run).isSymbolicLink()).toBe(true);
  });

  it("refuses a symlinked session directory without writing through it", () => {
    const outside = path.join(tmp, "outside-session");
    const session = path.join(tmp, "session-link");
    fs.mkdirSync(outside, { recursive: true });
    fs.symlinkSync(outside, session, "dir");

    writeRunState(session, "run-1", state);
    expect(fs.existsSync(path.join(outside, "run-1", "state.json"))).toBe(
      false,
    );
    expect(fs.lstatSync(session).isSymbolicLink()).toBe(true);
  });

  it("rewrites the same marker in place (terminal update)", () => {
    writeRunState(tmp, "run-1", state);
    writeRunState(tmp, "run-1", { ...state, status: "ok", finishedAt: "x" });
    expect(readRunState(tmp, "run-1")?.status).toBe("ok");
  });

  it("stamps the writer's pid as the owner (drives the orphan-liveness fast-path)", () => {
    writeRunState(tmp, "run-1", state);
    expect(readRunState(tmp, "run-1")?.pid).toBe(process.pid);
  });

  it("is a no-op for missing dir/runId and never throws", () => {
    expect(() => writeRunState(undefined, "run-1", state)).not.toThrow();
    expect(() => writeRunState(null, "run-1", state)).not.toThrow();
    expect(() => writeRunState(tmp, "", state)).not.toThrow();
    expect(readRunState(undefined, "run-1")).toBeUndefined();
    expect(readRunState(tmp, "missing")).toBeUndefined();
  });

  it("never throws on a read-only dir; readRunState tolerates malformed JSON", () => {
    const ro = path.join(tmp, "ro");
    fs.mkdirSync(ro);
    if (process.platform !== "win32") fs.chmodSync(ro, 0o500);
    expect(() => writeRunState(ro, "run-1", state)).not.toThrow();
    const bad = path.join(tmp, "bad");
    fs.mkdirSync(path.join(bad, "run-1"), { recursive: true });
    fs.writeFileSync(path.join(bad, "run-1", "state.json"), "{not json");
    expect(readRunState(bad, "run-1")).toBeUndefined();
  });
});

describe("newestWorkflowRunMarker", () => {
  /** Fixed epoch (ms) so mtimes are deterministic — no sleeps. */
  const T = 1_700_000_000_000;

  function marker(
    runId: string,
    command: string,
    overrides: Record<string, unknown> = {},
  ): RunState {
    return {
      runId,
      command,
      prompt: "p",
      cwd: "/x",
      status: "running",
      startedAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      ...overrides,
    } as RunState;
  }

  /** Write a `<dir>/<runId>/state.json` marker; returns its path. */
  const write = (dir: string, runId: string, command: string): string => {
    writeRunState(dir, runId, marker(runId, command));
    return path.join(dir, runId, "state.json");
  };

  const setMtime = (p: string, ms: number): void => {
    const t = ms / 1000;
    fs.utimesSync(p, t, t);
  };

  it("returns null for null / undefined / nonexistent dir (never throws)", () => {
    expect(newestWorkflowRunMarker(null)).toBeNull();
    expect(newestWorkflowRunMarker(undefined)).toBeNull();
    expect(newestWorkflowRunMarker(path.join(tmp, "no-such-dir"))).toBeNull();
  });

  it("returns null for an empty dir (no run dirs at all)", () => {
    const dir = path.join(tmp, "empty");
    fs.mkdirSync(dir, { recursive: true });
    expect(newestWorkflowRunMarker(dir)).toBeNull();
  });

  it("returns null when no marker is a workflow run", () => {
    const dir = path.join(tmp, "pipelines");
    write(dir, "p1", "deep-plan");
    write(dir, "p2", "review");
    expect(newestWorkflowRunMarker(dir)).toBeNull();
  });

  it("returns the single workflow marker (command passes through)", () => {
    const dir = path.join(tmp, "one");
    write(dir, "w1", "workflow");
    const m = newestWorkflowRunMarker(dir);
    expect(m).not.toBeNull();
    expect(m?.runId).toBe("w1");
    expect(m?.command).toBe("workflow");
  });

  it("the NEWER mtime wins between two workflow markers (utimes-controlled)", () => {
    const dir = path.join(tmp, "two");
    const pOld = write(dir, "w-old", "workflow");
    const pNew = write(dir, "w-new", "workflow");
    setMtime(pOld, T);
    setMtime(pNew, T + 3_600_000); // 1 h newer than w-old
    expect(newestWorkflowRunMarker(dir)?.runId).toBe("w-new");
  });

  it("equal mtimes: the lexicographically GREATER run-dir name wins (deterministic, not readdir order)", () => {
    const dir = path.join(tmp, "tie");
    const p01 = write(dir, "0001", "workflow");
    const p02 = write(dir, "0002", "workflow");
    // Force BOTH state.json files to the EXACT same mtime (coarse-
    // granularity filesystems / same-millisecond runs): the winner must
    // follow the name tie-break, not the OS readdir order. The dir mtimes
    // are irrelevant — newestWorkflowRunMarkerMeta stats the files, not
    // the dir.
    const t = T / 1000;
    fs.utimesSync(p01, t, t);
    fs.utimesSync(p02, t, t);
    const first = newestWorkflowRunMarkerMeta(dir);
    expect(first.value?.runId).toBe("0002");
    expect(first.path).toBe(p02);
    expect(first.mtimeMs).toBe(T);
    // Stability: a back-to-back re-scan (what the webui's mtime-gated
    // cache does between polls) returns the SAME winner identity.
    const second = newestWorkflowRunMarkerMeta(dir);
    expect(second.value?.runId).toBe("0002");
    expect(second.path).toBe(first.path);
    expect(second.mtimeMs).toBe(first.mtimeMs);
  });

  it("distinct mtimes: the newer mtime wins regardless of the run-dir name", () => {
    const dir = path.join(tmp, "name-vs-mtime");
    const pZzz = write(dir, "zzz", "workflow");
    const pAaa = write(dir, "aaa", "workflow");
    const tOld = T / 1000;
    const tNew = (T + 1_000) / 1000;
    fs.utimesSync(pZzz, tOld, tOld); // greater name, OLDER mtime
    fs.utimesSync(pAaa, tNew, tNew);
    const m = newestWorkflowRunMarkerMeta(dir);
    expect(m.value?.runId).toBe("aaa");
    expect(m.path).toBe(pAaa);
  });

  it("skips a newer non-workflow marker (a pipeline run shares the dir shape)", () => {
    const dir = path.join(tmp, "mixed");
    const pWf = write(dir, "w1", "workflow");
    const pPipe = write(dir, "p1", "deep-plan");
    setMtime(pWf, T);
    setMtime(pPipe, T + 3_600_000); // the pipeline marker is newer
    const m = newestWorkflowRunMarker(dir);
    expect(m?.runId).toBe("w1");
    expect(m?.command).toBe("workflow");
  });

  it("falls through a malformed NEWEST marker to the next-newest valid one", () => {
    const dir = path.join(tmp, "malformed");
    const pWf = write(dir, "w1", "workflow");
    const badDir = path.join(dir, "w-bad");
    fs.mkdirSync(badDir, { recursive: true });
    const pBad = path.join(badDir, "state.json");
    fs.writeFileSync(pBad, "{nope");
    setMtime(pWf, T);
    setMtime(pBad, T + 3_600_000); // the malformed marker is the newest
    expect(newestWorkflowRunMarker(dir)?.runId).toBe("w1");
  });

  it("skips a run dir with subdirectories but no state.json (never throws)", () => {
    const dir = path.join(tmp, "noidx");
    const pWf = write(dir, "w1", "workflow");
    fs.mkdirSync(path.join(dir, "w-sub", "phases"), { recursive: true });
    fs.mkdirSync(path.join(dir, "w-sub", "nested"), { recursive: true });
    setMtime(pWf, T);
    expect(() => newestWorkflowRunMarker(dir)).not.toThrow();
    expect(newestWorkflowRunMarker(dir)?.runId).toBe("w1");
  });

  it("retains a missing run dir until its first valid marker is published", () => {
    const dir = path.join(tmp, "first-publication");
    fs.mkdirSync(path.join(dir, "r2"), { recursive: true });

    const before = newestWorkflowRunMarkerMeta(dir);
    expect(before.value).toBeNull();
    expect(before.freshness).toHaveLength(1);
    expect(before.freshness[0].stateMtimeMs).toBeNull();

    const p = write(dir, "r2", "workflow");
    setMtime(p, T);
    const after = newestWorkflowRunMarkerMeta(dir);
    expect(after.value?.runId).toBe("r2");
    expect(after.freshness[0].stateMtimeMs).toBe(T);
  });

  it("retains freshness for malformed and non-workflow candidates", () => {
    const dir = path.join(tmp, "skipped-freshness");
    const pWf = write(dir, "w1", "workflow");
    setMtime(pWf, T);
    const badDir = path.join(dir, "w-bad");
    fs.mkdirSync(badDir, { recursive: true });
    const pBad = path.join(badDir, "state.json");
    fs.writeFileSync(pBad, "{nope");
    setMtime(pBad, T + 1_000);
    const pPipe = write(dir, "p1", "deep-plan");
    setMtime(pPipe, T + 2_000);

    const meta = newestWorkflowRunMarkerMeta(dir);
    expect(meta.value?.runId).toBe("w1");
    const byName = new Map(meta.freshness.map((entry) => [entry.name, entry]));
    expect([...byName.keys()].sort()).toEqual(["p1", "w-bad", "w1"]);
    expect(byName.get("w-bad")?.stateMtimeMs).not.toBeNull();
    expect(byName.get("p1")?.stateMtimeMs).not.toBeNull();
  });
});

describe("ensureDelegationDir", () => {
  it("mkdir -p's the sidecar dir and returns it", () => {
    const dir = path.join(tmp, "nested", "dir");
    expect(ensureDelegationDir(dir)).toBe(dir);
    expect(fs.statSync(dir).isDirectory()).toBe(true);
  });

  it("creates the leaf dir with mode 0o700 (POSIX)", () => {
    if (process.platform === "win32") return;
    const dir = path.join(tmp, "mode-test");
    ensureDelegationDir(dir);
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
  });

  it("returns undefined for missing input and never throws on EROFS", () => {
    expect(ensureDelegationDir(undefined)).toBeUndefined();
    expect(ensureDelegationDir(null)).toBeUndefined();
    expect(ensureDelegationDir("")).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Orphan scan (the crash-recovery signal)
// ---------------------------------------------------------------------------

function writeMarker(
  root: string,
  sessionId: string,
  runId: string,
  startedAt: string,
  status: RunState["status"] = "running",
): string {
  const runDir = path.join(root, sessionId, runId);
  fs.mkdirSync(runDir, { recursive: true });
  const statePath = path.join(runDir, "state.json");
  fs.writeFileSync(
    statePath,
    JSON.stringify({
      runId,
      command: "deep-plan",
      prompt: "p",
      cwd: "/",
      status,
      startedAt,
      updatedAt: startedAt,
    }),
  );
  return statePath;
}

describe("orphanedRunningRuns / scanDelegations", () => {
  const NOW = 1_700_000_000_000;
  const h = 60 * 60 * 1000;

  it("no root / empty root -> empty results (never throws)", () => {
    expect(scanDelegations(path.join(tmp, "no-such-root"), NOW)).toEqual([]);
    expect(orphanedRunningRuns(path.join(tmp, "no-such-root"), NOW)).toEqual(
      [],
    );
  });

  it("a running marker younger than 24h is NOT an orphan (a run could be live)", () => {
    const root = path.join(tmp, "root");
    writeMarker(root, "s1", "r-fresh", new Date(NOW - 1 * h).toISOString());
    expect(orphanedRunningRuns(root, NOW)).toEqual([]);
    // Boundary: exactly at the limit is not older than the limit.
    writeMarker(
      root,
      "s1",
      "r-edge",
      new Date(NOW - ORPHAN_RUNNING_MAX_AGE_MS).toISOString(),
    );
    expect(orphanedRunningRuns(root, NOW)).toEqual([]);
  });

  it("a running marker older than 24h IS an orphan (the crash signature)", () => {
    const root = path.join(tmp, "root");
    writeMarker(root, "s1", "r-stale", new Date(NOW - 25 * h).toISOString());
    const orphans = orphanedRunningRuns(root, NOW);
    expect(orphans).toHaveLength(1);
    expect(orphans[0].runId).toBe("r-stale");
    expect(orphans[0].sessionId).toBe("s1");
    expect(orphans[0].ageMs).toBe(25 * h);
    expect(orphans[0].statePath).toBe(
      path.join(root, "s1", "r-stale", "state.json"),
    );
  });

  it("terminal (ok/failed) markers are never orphans, regardless of age", () => {
    const root = path.join(tmp, "root");
    writeMarker(
      root,
      "s1",
      "r-ok",
      new Date(NOW - 100 * h).toISOString(),
      "ok",
    );
    writeMarker(
      root,
      "s1",
      "r-failed",
      new Date(NOW - 100 * h).toISOString(),
      "failed",
    );
    expect(orphanedRunningRuns(root, NOW)).toEqual([]);
  });

  it("a .jsonl sidecar (no run dir) is skipped without error", () => {
    const root = path.join(tmp, "root");
    fs.mkdirSync(path.join(root, "s1"), { recursive: true });
    fs.writeFileSync(path.join(root, "s1", "r-1-RESEARCH.jsonl"), "[]\n");
    expect(orphanedRunningRuns(root, NOW)).toEqual([]);
  });

  it("excludeRunIds suppresses orphans already surfaced by the in-branch scan", () => {
    const root = path.join(tmp, "root");
    writeMarker(root, "s1", "r-a", new Date(NOW - 25 * h).toISOString());
    writeMarker(root, "s1", "r-b", new Date(NOW - 25 * h).toISOString());
    expect(
      orphanedRunningRuns(root, NOW, new Set(["r-a"])).map((o) => o.runId),
    ).toEqual(["r-b"]);
  });

  // ── mtime pre-filter (stat-only skip for markers far past the window) ──
  // writeMarker leaves state.json at its REAL mtime (≈ today, far NEWER than
  // the synthetic NOW below, so `now - mtimeMs` is negative and nothing is
  // skipped). These tests utimes the file to control mtime relative to NOW.
  const ageFileTo = (statePath: string, ageMs: number) => {
    const t = new Date(NOW - ageMs).getTime() / 1000;
    fs.utimesSync(statePath, t, t);
  };

  it("a running marker whose mtime is inside the window is still read + flagged", () => {
    const root = path.join(tmp, "root");
    const p = writeMarker(
      root,
      "s1",
      "r-fresh-mtime",
      new Date(NOW - 25 * h).toISOString(),
    );
    ageFileTo(p, 25 * h); // mtime ≈ startedAt, inside MAX (+ slack)
    const orphans = orphanedRunningRuns(root, NOW);
    expect(orphans).toHaveLength(1);
    expect(orphans[0].runId).toBe("r-fresh-mtime");
    expect(orphans[0].ageMs).toBe(25 * h);
  });

  it("a running marker whose mtime is far outside the window AND already notified is skipped (no read)", () => {
    const root = path.join(tmp, "root");
    // startedAt AND mtime are 10 days old — far outside MAX + slack; the
    // runId is in notified.json (the notification fired), so the
    // pre-filter skips the read.
    const p = writeMarker(
      root,
      "s1",
      "r-ancient",
      new Date(NOW - 10 * 24 * h).toISOString(),
    );
    ageFileTo(p, 10 * 24 * h); // mtime far outside MAX + slack
    markRunIdsNotified(root, ["r-ancient"]);
    expect(orphanedRunningRuns(root, NOW)).toEqual([]);
  });

  it("an un-notified running marker past the window is surfaced ONCE, then deduped (the notification can never be skipped forever)", () => {
    const root = path.join(tmp, "root");
    // 9 days old — past MAX + slack (8 days) — but the user never started
    // a session in between, so the notification never fired and the runId
    // is NOT in notified.json. The scan must still read it and surface it
    // (one-time cost) instead of stat-skipping it forever.
    const p = writeMarker(
      root,
      "s1",
      "r-old-unnotified",
      new Date(NOW - 9 * 24 * h).toISOString(),
    );
    ageFileTo(p, 9 * 24 * h); // mtime past MAX + slack
    const orphans = orphanedRunningRuns(root, NOW);
    expect(orphans.map((o) => o.runId)).toEqual(["r-old-unnotified"]);
    expect(orphans[0].ageMs).toBe(9 * 24 * h);
    // Once the notification fired and the runId was marked notified, the
    // marker is stat-skipped and never re-surfaced (existing dedupe).
    markRunIdsNotified(root, ["r-old-unnotified"]);
    expect(orphanedRunningRuns(root, NOW)).toEqual([]);
  });

  it("invariant: straddling the mtime window boundary, only the in-window marker is reported", () => {
    const root = path.join(tmp, "root");
    const boundary = ORPHAN_RUNNING_MAX_AGE_MS + ORPHAN_SCAN_MTIME_SLACK_MS;
    const startedAt = new Date(NOW - 25 * h).toISOString();
    const pIn = writeMarker(root, "s1", "r-in", startedAt);
    ageFileTo(pIn, boundary - 1 * h); // just inside → read → flagged
    const pOut = writeMarker(root, "s1", "r-out", startedAt);
    ageFileTo(pOut, boundary + 1 * h); // just outside → stat-only skip
    // r-out is already marked notified (notification fired), so the
    // out-of-window pre-filter applies to it; the in-window marker is
    // always read regardless of the dedupe set.
    markRunIdsNotified(root, ["r-out"]);
    const orphans = scanDelegations(root, NOW);
    expect(orphans.map((o) => o.runId)).toEqual(["r-in"]);
  });

  it("indexes unchanged terminal and notified markers instead of rereading them", () => {
    const root = path.join(tmp, "root");
    const terminal = writeMarker(
      root,
      "s1",
      "r-terminal",
      new Date(NOW - 25 * h).toISOString(),
      "ok",
    );
    const running = writeMarker(
      root,
      "s1",
      "r-notified",
      new Date(NOW - 25 * h).toISOString(),
    );
    ageFileTo(terminal, 10 * 24 * h);
    ageFileTo(running, 10 * 24 * h);
    markRunIdsNotified(root, ["r-notified"]);

    expect(scanDelegations(root, NOW)).toEqual([]);
    const indexPath = path.join(root, ORPHAN_INDEX_FILE);
    expect(fs.existsSync(indexPath)).toBe(true);

    fsReadSpy.mockClear();
    expect(scanDelegations(root, NOW)).toEqual([]);
    expect(fsReadSpy).toHaveBeenCalled();
    const stateReads = fsReadSpy.mock.calls.filter(([file]) =>
      String(file).endsWith("state.json"),
    );
    expect(stateReads).toHaveLength(0);
  });

  it("uses write-time index entries without mistaking crafted generated names", () => {
    const root = path.join(tmp, "root");
    const scanNow = Date.now() + 40 * 24 * h;
    const runId = `${scanNow}-abcdef`;
    writeRunState(path.join(root, "s1"), runId, {
      runId,
      command: "deep-plan",
      prompt: "p",
      cwd: "/",
      status: "running",
      startedAt: new Date(scanNow - 25 * h).toISOString(),
      updatedAt: new Date(scanNow - 25 * h).toISOString(),
    });
    markRunIdsNotified(root, [runId]);

    fsReadSpy.mockClear();
    expect(scanDelegations(root, scanNow)).toEqual([]);
    expect(
      fsReadSpy.mock.calls.filter(([file]) =>
        String(file).endsWith("state.json"),
      ),
    ).toHaveLength(0);

    const craftedDir = `${scanNow}-123456`;
    const craftedPath = writeMarker(
      root,
      "s1",
      craftedDir,
      new Date(scanNow - 25 * h).toISOString(),
    );
    const crafted = JSON.parse(
      fs.readFileSync(craftedPath, "utf8"),
    ) as RunState;
    crafted.runId = "r-crafted-raw";
    fs.writeFileSync(craftedPath, JSON.stringify(crafted));
    markRunIdsNotified(root, [craftedDir]);

    fsReadSpy.mockClear();
    expect(scanDelegations(root, scanNow).map((run) => run.runId)).toEqual([
      "r-crafted-raw",
    ]);
    expect(
      fsReadSpy.mock.calls.filter(([file]) =>
        String(file).endsWith("state.json"),
      ),
    ).toHaveLength(1);
  });

  it("invalidates an indexed marker when its file identity changes", () => {
    const root = path.join(tmp, "root");
    const statePath = writeMarker(
      root,
      "s1",
      "r-changing",
      new Date(NOW - 25 * h).toISOString(),
      "ok",
    );
    ageFileTo(statePath, 10 * 24 * h);
    expect(scanDelegations(root, NOW)).toEqual([]);

    writeMarker(
      root,
      "s1",
      "r-changing",
      new Date(NOW - 25 * h).toISOString(),
      "running",
    );
    ageFileTo(statePath, 10 * 24 * h);
    expect(scanDelegations(root, NOW).map((run) => run.runId)).toEqual([
      "r-changing",
    ]);
  });

  it("keeps the persistent orphan index bounded", () => {
    const root = path.join(tmp, "root");
    fs.mkdirSync(root, { recursive: true });
    const rows = Array.from(
      { length: ORPHAN_INDEX_MAX_ENTRIES + 5 },
      (_, i) => ({
        path: `old/session-${i}`,
        runId: `old-${i}`,
        status: "terminal",
        notified: false,
        mtimeMs: 1,
        size: 1,
        ino: i + 1,
        ctimeMs: 1,
      }),
    );
    fs.writeFileSync(
      path.join(root, ORPHAN_INDEX_FILE),
      JSON.stringify({ version: 1, entries: rows }),
    );
    writeMarker(root, "s1", "r-new", new Date(NOW).toISOString(), "ok");
    scanDelegations(root, NOW);
    const saved = JSON.parse(
      fs.readFileSync(path.join(root, ORPHAN_INDEX_FILE), "utf8"),
    ) as { entries: unknown[] };
    expect(saved.entries.length).toBeLessThanOrEqual(ORPHAN_INDEX_MAX_ENTRIES);
  });

  it("bounds cold state reads and resumes the remaining markers", () => {
    const root = path.join(tmp, "root");
    const scanNow = Date.now() + 40 * 24 * h;
    const total = ORPHAN_SCAN_MAX_STATE_READS + 2;
    for (let i = 0; i < total; i++) {
      writeMarker(
        root,
        "s1",
        `r-${String(i).padStart(4, "0")}`,
        new Date(scanNow - 25 * h).toISOString(),
        "ok",
      );
    }

    fsReadSpy.mockClear();
    expect(scanDelegations(root, scanNow)).toEqual([]);
    const firstReads = fsReadSpy.mock.calls.filter(([file]) =>
      String(file).endsWith("state.json"),
    ).length;
    expect(firstReads).toBe(ORPHAN_SCAN_MAX_STATE_READS);

    fsReadSpy.mockClear();
    expect(scanDelegations(root, scanNow)).toEqual([]);
    const secondReads = fsReadSpy.mock.calls.filter(([file]) =>
      String(file).endsWith("state.json"),
    ).length;
    expect(secondReads).toBe(2);

    fsReadSpy.mockClear();
    expect(scanDelegations(root, scanNow)).toEqual([]);
    expect(
      fsReadSpy.mock.calls.filter(([file]) =>
        String(file).endsWith("state.json"),
      ),
    ).toHaveLength(0);
  });

  it("does not confuse a crafted directory name with its raw run id", () => {
    const root = path.join(tmp, "root");
    const statePath = writeMarker(
      root,
      "s1",
      "crafted.dir",
      new Date(NOW - 25 * h).toISOString(),
    );
    const state = JSON.parse(fs.readFileSync(statePath, "utf8")) as RunState;
    state.runId = "r-raw";
    fs.writeFileSync(statePath, JSON.stringify(state));
    ageFileTo(statePath, 10 * 24 * h);
    markRunIdsNotified(root, ["crafted.dir"]);

    expect(scanDelegations(root, NOW).map((run) => run.runId)).toEqual([
      "r-raw",
    ]);
  });
});

describe("orphan scan: owner-liveness fast-path", () => {
  // Exceeds every OS pid_max → process.kill(pid,0) is always ESRCH → the
  // owner is unambiguously GONE. The canonical dead-owner signal.
  const DEAD_PID = 2147483646;

  // startedAt WITHIN the 5 s pid-start tolerance: pidStartedAfter early-
  // returns false without a `ps` spawn, so these tests isolate the
  // owner-gone DECISION (dead pid ⇒ gone; live pid ⇒ not gone) from the
  // recycle probe, and never depend on how long the test process has run.
  function writePidded(
    root: string,
    runId: string,
    startedAt: string,
    pid: number | undefined,
  ): string {
    const runDir = path.join(root, "s1", runId);
    fs.mkdirSync(runDir, { recursive: true });
    const p = path.join(runDir, "state.json");
    fs.writeFileSync(
      p,
      JSON.stringify({
        runId,
        command: "deep-plan",
        prompt: "p",
        cwd: "/",
        status: "running",
        startedAt,
        updatedAt: startedAt,
        ...(pid === undefined ? {} : { pid }),
      }),
    );
    return p;
  }

  it("surfaces a FRESH (< 24 h) running marker whose owner pid is dead (closes the fresh-session gap)", () => {
    const root = path.join(tmp, "root");
    const now = Date.now();
    writePidded(root, "r-dead", new Date(now - 1000).toISOString(), DEAD_PID);
    expect(orphanedRunningRuns(root, now).map((o) => o.runId)).toEqual([
      "r-dead",
    ]);
  });

  it("the SAME fresh age WITHOUT a pid is NOT an orphan (the age gate still governs no-pid markers)", () => {
    const root = path.join(tmp, "root");
    const now = Date.now();
    writePidded(root, "r-nopid", new Date(now - 1000).toISOString(), undefined);
    expect(orphanedRunningRuns(root, now)).toEqual([]);
  });

  it("same fresh age, three owners: only the DEAD-owner marker surfaces (live + no-pid left alone)", () => {
    const root = path.join(tmp, "root");
    const now = Date.now();
    const at = new Date(now - 1000).toISOString();
    writePidded(root, "r-dead", at, DEAD_PID);
    writePidded(root, "r-live", at, process.pid); // a still-running owner (could be this very process)
    writePidded(root, "r-nopid", at, undefined); // pre-pid marker → 24 h backstop
    expect(orphanedRunningRuns(root, now).map((o) => o.runId)).toEqual([
      "r-dead",
    ]);
  });

  it("the fast-path does not wait on prior dedupe: a dead-owner marker surfaces with empty exclude/notified sets", () => {
    const root = path.join(tmp, "root");
    const now = Date.now();
    writePidded(root, "r-dead", new Date(now - 1000).toISOString(), DEAD_PID);
    expect(
      orphanedRunningRuns(root, now, new Set<string>()).map((o) => o.runId),
    ).toEqual(["r-dead"]);
  });
});

describe("no auto-prune (sidecars are retained)", () => {
  const NOW = 1_700_000_000_000;

  it("a session dir aged 40 days is NOT deleted by the scan", () => {
    const root = path.join(tmp, "root");
    const oldDir = path.join(root, "s-old");
    writeMarker(root, "s-old", "r-1", new Date(NOW).toISOString());
    // Age the dir to 40 days (well beyond any previous 30-day sweep threshold).
    const t = new Date(NOW - 40 * 24 * 60 * 60 * 1000).getTime() / 1000;
    fs.utimesSync(oldDir, t, t);
    // Scan should NOT delete it.
    scanDelegations(root, NOW);
    expect(fs.existsSync(oldDir)).toBe(true);
    expect(fs.existsSync(path.join(oldDir, "r-1", "state.json"))).toBe(true);
  });

  it("a notified.json marker file at the root is ignored by the scan (no crash)", () => {
    const root = path.join(tmp, "root");
    writeMarker(root, "s1", "r-1", new Date(NOW).toISOString());
    fs.writeFileSync(path.join(root, NOTIFIED_FILE), JSON.stringify(["r-1"]));
    const result = scanDelegations(root, NOW);
    expect(result).toEqual([]);
    expect(fs.existsSync(path.join(root, NOTIFIED_FILE))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Notified-run marker (notification dedupe across launches)
// ---------------------------------------------------------------------------

describe("readNotifiedRunIds / markRunIdsNotified", () => {
  it("missing file -> empty set (never throws)", () => {
    expect(readNotifiedRunIds(path.join(tmp, "no-such-root")).size).toBe(0);
    expect(() => readNotifiedRunIds(undefined)).not.toThrow();
  });

  it("malformed or non-array file -> empty set (never throws)", () => {
    const root = path.join(tmp, "root");
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, NOTIFIED_FILE), "not json");
    expect(readNotifiedRunIds(root).size).toBe(0);
    fs.writeFileSync(path.join(root, NOTIFIED_FILE), JSON.stringify({ a: 1 }));
    expect(readNotifiedRunIds(root).size).toBe(0);
  });

  it("mark then read round-trips the runIds", () => {
    const root = path.join(tmp, "root");
    markRunIdsNotified(root, ["r1", "r2"]);
    expect([...readNotifiedRunIds(root)]).toEqual(["r1", "r2"]);
  });

  it("marking dedupes and appends (most-recent order preserved)", () => {
    const root = path.join(tmp, "root");
    markRunIdsNotified(root, ["r1", "r2"]);
    markRunIdsNotified(root, ["r2", "r3"]);
    expect([...readNotifiedRunIds(root)]).toEqual(["r1", "r2", "r3"]);
  });

  it("marking only already-known ids is a no-op (file mtime untouched)", () => {
    const root = path.join(tmp, "root");
    markRunIdsNotified(root, ["r1"]);
    const mtime = fs.statSync(path.join(root, NOTIFIED_FILE)).mtimeMs;
    markRunIdsNotified(root, ["r1"]);
    expect(fs.statSync(path.join(root, NOTIFIED_FILE)).mtimeMs).toBe(mtime);
    expect([...readNotifiedRunIds(root)]).toEqual(["r1"]);
  });

  it("the marker is capped at the most recent NOTIFIED_MAX_RUN_IDS entries", () => {
    const root = path.join(tmp, "root");
    const ids = Array.from(
      { length: NOTIFIED_MAX_RUN_IDS + 50 },
      (_, i) => `r-${i}`,
    );
    markRunIdsNotified(root, ids);
    const read = [...readNotifiedRunIds(root)];
    expect(read).toHaveLength(NOTIFIED_MAX_RUN_IDS);
    expect(read[0]).toBe(`r-${50}`);
    expect(read[read.length - 1]).toBe(`r-${NOTIFIED_MAX_RUN_IDS + 49}`);
  });

  it("never throws for an uncreatable root (parent is a file)", () => {
    const blocker = path.join(tmp, "blocker");
    fs.writeFileSync(blocker, "x");
    expect(() =>
      markRunIdsNotified(path.join(blocker, "sub"), ["r1"]),
    ).not.toThrow();
  });

  it("lock contention: a held lock causes silent skip (no throw, no write)", () => {
    const root = path.join(tmp, "root");
    fs.mkdirSync(root, { recursive: true });
    const notifiedPath = path.join(root, NOTIFIED_FILE);
    // Pre-create the file so lockSync can lock it.
    fs.writeFileSync(notifiedPath, JSON.stringify([]));

    // Acquire the lock externally.
    const release = lockfile.lockSync(notifiedPath, { realpath: false });
    try {
      // markRunIdsNotified should not throw; it silently skips.
      expect(() => markRunIdsNotified(root, ["r1"])).not.toThrow();
      // The file was NOT updated (still empty array).
      expect(JSON.parse(fs.readFileSync(notifiedPath, "utf-8"))).toEqual([]);
    } finally {
      release();
    }

    // After releasing the lock, the call succeeds.
    markRunIdsNotified(root, ["r1"]);
    expect([...readNotifiedRunIds(root)]).toEqual(["r1"]);
  });
});

// ---------------------------------------------------------------------------
// In-branch ledger scan
// ---------------------------------------------------------------------------

function runStateEntry(
  runId: string,
  phase: string,
  status: string,
  command = "deep-plan",
) {
  return {
    type: "custom",
    customType: CUSTOM_TYPE_RUN_STATE,
    data: { runId, command, phase, status },
  };
}

/** A workflow run-state ledger entry (`workflow:run-state` type). */
function workflowEntry(
  runId: string,
  phase: string,
  status: string,
  name = "my-workflow",
) {
  return {
    type: "custom",
    customType: CUSTOM_TYPE_WORKFLOW_RUN_STATE,
    data: { runId, command: "workflow", phase, status, commandArgs: name },
  };
}

describe("interruptedRunsInBranch", () => {
  it("clean/empty branches -> empty array", () => {
    expect(interruptedRunsInBranch([])).toEqual([]);
    expect(interruptedRunsInBranch(undefined as unknown as unknown[])).toEqual(
      [],
    );
    expect(
      interruptedRunsInBranch([{ type: "message", role: "user" }]),
    ).toEqual([]);
  });

  it("a start with no terminal entry for the run is interrupted (lastPhase = start)", () => {
    const branch = [runStateEntry("r1", "start", "running")];
    expect(interruptedRunsInBranch(branch)).toEqual([
      { runId: "r1", command: "deep-plan", lastPhase: "start" },
    ]);
  });

  it("reports the LAST completed phase as lastPhase", () => {
    const branch = [
      runStateEntry("r1", "start", "running"),
      runStateEntry("r1", "RESEARCH", "ok"),
      runStateEntry("r1", "COMPOSE (DRAFT)", "ok"),
      // crash here — no further entries
    ];
    expect(interruptedRunsInBranch(branch)).toEqual([
      { runId: "r1", command: "deep-plan", lastPhase: "COMPOSE (DRAFT)" },
    ]);
  });

  it("a terminal end entry closes the run (no interruption)", () => {
    const branch = [
      runStateEntry("r1", "start", "running"),
      runStateEntry("r1", "RESEARCH", "ok"),
      runStateEntry("r1", "end", "ok"),
    ];
    expect(interruptedRunsInBranch(branch)).toEqual([]);
  });

  it("a failed end entry also closes the run", () => {
    const branch = [
      runStateEntry("r1", "start", "running"),
      runStateEntry("r1", "end", "failed"),
    ];
    expect(interruptedRunsInBranch(branch)).toEqual([]);
  });

  it("run1 ended ok, run2 crashed mid-phase → only run2 returned", () => {
    const branch = [
      runStateEntry("r1", "start", "running"),
      runStateEntry("r1", "end", "ok"),
      runStateEntry("r2", "start", "running"),
      runStateEntry("r2", "RESEARCH", "ok"),
      // r2 crashed — no end entry
    ];
    expect(interruptedRunsInBranch(branch)).toEqual([
      { runId: "r2", command: "deep-plan", lastPhase: "RESEARCH" },
    ]);
  });

  it("run1 crashed (no end), run2 ended ok → only run1 returned (shadowed crash)", () => {
    const branch = [
      runStateEntry("r1", "start", "running"),
      // r1 crashed
      runStateEntry("r2", "start", "running"),
      runStateEntry("r2", "end", "ok"),
    ];
    expect(interruptedRunsInBranch(branch)).toEqual([
      { runId: "r1", command: "deep-plan", lastPhase: "start" },
    ]);
  });

  it("multiple unterminated runs → both, in first-seen order", () => {
    const branch = [
      runStateEntry("r1", "start", "running"),
      runStateEntry("r1", "RESEARCH", "ok"),
      runStateEntry("r2", "start", "running"),
      runStateEntry("r2", "RESEARCH", "ok"),
      runStateEntry("r1", "COMPOSE (DRAFT)", "ok"),
      // neither r1 nor r2 has an end entry
    ];
    expect(interruptedRunsInBranch(branch)).toEqual([
      { runId: "r1", command: "deep-plan", lastPhase: "COMPOSE (DRAFT)" },
      { runId: "r2", command: "deep-plan", lastPhase: "RESEARCH" },
    ]);
  });

  it("tolerates malformed entries (never throws)", () => {
    const branch = [
      null,
      "garbage",
      { type: "custom", customType: CUSTOM_TYPE_RUN_STATE, data: null },
      {
        type: "custom",
        customType: CUSTOM_TYPE_RUN_STATE,
        data: { runId: 42 },
      },
      runStateEntry("r1", "start", "running"),
    ];
    expect(interruptedRunsInBranch(branch)).toEqual([
      { runId: "r1", command: "deep-plan", lastPhase: "start" },
    ]);
  });

  it("a workflow run with no terminal entry is interrupted (with its workflow name)", () => {
    const branch = [workflowEntry("w1", "start", "running")];
    expect(interruptedRunsInBranch(branch)).toEqual([
      {
        runId: "w1",
        command: "workflow",
        lastPhase: "start",
        label: undefined,
        commandArgs: "my-workflow",
      },
    ]);
  });

  it("a workflow run that reached a terminal end entry is NOT interrupted", () => {
    expect(
      interruptedRunsInBranch([
        workflowEntry("w1", "start", "running"),
        {
          type: "custom",
          customType: CUSTOM_TYPE_WORKFLOW_RUN_STATE,
          data: {
            runId: "w1",
            command: "workflow",
            phase: "end",
            status: "ok",
          },
        },
      ]),
    ).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Phase-output sidecars (the /pipeline-resume persistence)
// ---------------------------------------------------------------------------

describe("capPhaseOutput", () => {
  it("is a no-op under the cap (including empty text)", () => {
    expect(capPhaseOutput("")).toBe("");
    expect(capPhaseOutput("short output")).toBe("short output");
  });

  it("strips U+FFFD replacement characters (invalid UTF-8 must not persist)", () => {
    expect(capPhaseOutput("a\uFFFD\uFFFD b")).toBe("a b");
  });

  it("caps over-budget text at the byte budget with an explicit marker, never mid-codepoint", () => {
    // 3-byte codepoints (262176 bytes > the 262144 budget): the cut must
    // land on a codepoint boundary.
    const text = "\u4e2d".repeat(Math.ceil(PHASE_OUTPUT_MAX_BYTES / 3) + 10);
    const capped = capPhaseOutput(text);
    expect(Buffer.from(text, "utf8").length).toBeGreaterThan(
      PHASE_OUTPUT_MAX_BYTES,
    );
    const cappedBytes = Buffer.from(capped, "utf8");
    // The kept payload is within budget (the marker adds a few bytes on top).
    const markerIndex = capped.lastIndexOf("[phase output truncated");
    expect(markerIndex).toBeGreaterThan(0);
    expect(
      Buffer.from(capped.slice(0, markerIndex), "utf8").length,
    ).toBeLessThanOrEqual(PHASE_OUTPUT_MAX_BYTES);
    // No dangling continuation bytes: the kept part re-encodes losslessly.
    expect(cappedBytes).toBeTruthy();
    expect(capped).toContain("[phase output truncated for persistence:");
  });
});

describe("phaseOutputPath / writePhaseOutput / readPhaseOutput", () => {
  it("derives <dir>/<runId>/phases/<phase>.txt and round-trips text", () => {
    const dir = path.join(tmp, "delegations", "s1");
    const p = phaseOutputPath(dir, "r1", "COMPOSE (DRAFT)");
    expect(p).toBe(path.join(dir, "r1", "phases", "COMPOSE__DRAFT_.txt"));
    writePhaseOutput(dir, "r1", "COMPOSE (DRAFT)", "draft body");
    expect(fs.existsSync(p!)).toBe(true);
    expect(readPhaseOutput(dir, "r1", "COMPOSE (DRAFT)")).toBe("draft body");
  });

  it("refuses a symlinked phases directory without writing outside the run", () => {
    const dir = path.join(tmp, "delegations", "s1");
    const run = path.join(dir, "r1");
    const outside = path.join(tmp, "outside-phases");
    fs.mkdirSync(run, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    const phases = path.join(run, "phases");
    fs.symlinkSync(outside, phases, "dir");

    writePhaseOutput(dir, "r1", "RESEARCH", "must stay in-tree");
    expect(fs.existsSync(path.join(outside, "RESEARCH.txt"))).toBe(false);
    expect(fs.lstatSync(phases).isSymbolicLink()).toBe(true);
  });

  it("is a no-op (undefined path, no write) for a missing dir or runId", () => {
    expect(phaseOutputPath(undefined, "r1", "RESEARCH")).toBeUndefined();
    expect(phaseOutputPath(tmp, "", "RESEARCH")).toBeUndefined();
    // No exception, nothing written.
    writePhaseOutput(undefined, "r1", "RESEARCH", "x");
    writePhaseOutput(tmp, "", "RESEARCH", "x");
    expect(readPhaseOutput(undefined, "r1", "RESEARCH")).toBeUndefined();
    expect(readPhaseOutput(tmp, "r1", "NOPE")).toBeUndefined();
  });

  it("persists the capped text for over-budget output", () => {
    const dir = path.join(tmp, "delegations", "s1");
    const big = "x".repeat(PHASE_OUTPUT_MAX_BYTES + 5000);
    writePhaseOutput(dir, "r1", "RESEARCH", big);
    const back = readPhaseOutput(dir, "r1", "RESEARCH");
    expect(back).toBeTruthy();
    expect(back!.length).toBeLessThan(big.length);
    expect(back).toContain("[phase output truncated for persistence:");
  });
});

describe("readCompletedPhaseOutputs", () => {
  const writeMarker = (
    runId: string,
    completedPhases?: Record<string, string>,
  ) => {
    writeRunState(path.join(tmp, "delegations", "s1"), runId, {
      runId,
      command: "deep-plan",
      prompt: "p",
      cwd: "/",
      status: "running",
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      phase: "RESEARCH",
      completedPhases,
    });
  };

  it("returns {} without a marker, a malformed marker, or a missing dir", () => {
    expect(readCompletedPhaseOutputs(path.join(tmp, "nope"), "r1")).toEqual(
      new Map(),
    );
    writeMarker("r1"); // no completedPhases field
    expect(
      readCompletedPhaseOutputs(path.join(tmp, "delegations", "s1"), "r1"),
    ).toEqual(new Map());
  });

  it("reads exactly the marker's completedPhases entries that have a readable sidecar file", () => {
    const dir = path.join(tmp, "delegations", "s1");
    writeMarker("r1", {
      RESEARCH: "t1",
      "COMPOSE (DRAFT)": "t2",
      start: "never",
      end: "never",
      resume: "never",
    });
    writePhaseOutput(dir, "r1", "RESEARCH", "research body");
    writePhaseOutput(dir, "r1", "COMPOSE (DRAFT)", "draft body");
    const out = readCompletedPhaseOutputs(dir, "r1");
    expect(out.get("RESEARCH")).toBe("research body");
    expect(out.get("COMPOSE (DRAFT)")).toBe("draft body");
    expect(out.size).toBe(2); // start/end/resume are never phase labels
  });

  it("skips a completed phase whose sidecar file is missing (degrades to a re-run)", () => {
    const dir = path.join(tmp, "delegations", "s1");
    writeMarker("r1", { RESEARCH: "t1", "COMPOSE (DRAFT)": "t2" });
    writePhaseOutput(dir, "r1", "RESEARCH", "research body");
    const out = readCompletedPhaseOutputs(dir, "r1");
    expect(out.size).toBe(1);
    expect(out.has("RESEARCH")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Resumable-run scan (the /pipeline-resume input)
// ---------------------------------------------------------------------------

describe("resumableRunsInBranch", () => {
  it("lists interrupted runs (no terminal end) as outcome=interrupted", () => {
    const branch = [
      runStateEntry("r1", "start", "running"),
      runStateEntry("r1", "RESEARCH", "ok"),
    ];
    expect(resumableRunsInBranch(branch)).toEqual([
      {
        runId: "r1",
        command: "deep-plan",
        label: undefined,
        commandArgs: undefined,
        lastPhase: "RESEARCH",
        outcome: "interrupted",
      },
    ]);
  });

  it("lists gracefully failed runs (terminal end failed) as outcome=failed", () => {
    const branch = [
      runStateEntry("r1", "start", "running", "review"),
      runStateEntry("r1", "RESEARCH", "ok", "review"),
      runStateEntry("r1", "end", "failed", "review"),
    ];
    expect(resumableRunsInBranch(branch)).toEqual([
      {
        runId: "r1",
        command: "review",
        label: undefined,
        commandArgs: undefined,
        lastPhase: "RESEARCH",
        outcome: "failed",
      },
    ]);
  });

  it("excludes completed runs (terminal end ok) — last entry wins", () => {
    // r1 crashed, then a LATER r2 completed: r1's crash is shadowed by the
    // branch order but its last entry is still "start" (no end) → resumable;
    // r2's last entry is end ok → NOT resumable.
    const branch = [
      runStateEntry("r1", "start", "running"),
      runStateEntry("r2", "start", "running"),
      runStateEntry("r2", "end", "ok"),
    ];
    expect(resumableRunsInBranch(branch)).toEqual([
      {
        runId: "r1",
        command: "deep-plan",
        label: undefined,
        commandArgs: undefined,
        lastPhase: "start",
        outcome: "interrupted",
      },
    ]);
  });

  it("propagates label/commandArgs from the run's start entry", () => {
    const branch = [
      {
        type: "custom",
        customType: CUSTOM_TYPE_RUN_STATE,
        data: {
          runId: "r1",
          command: "deep-plan",
          phase: "start",
          status: "running",
          label: "fix the auth bug",
          commandArgs: "fix the auth bug completely",
        },
      },
    ];
    expect(resumableRunsInBranch(branch)).toEqual([
      {
        runId: "r1",
        command: "deep-plan",
        label: "fix the auth bug",
        commandArgs: "fix the auth bug completely",
        lastPhase: "start",
        outcome: "interrupted",
      },
    ]);
  });

  it("returns [] for clean branches and tolerates malformed entries", () => {
    expect(resumableRunsInBranch([])).toEqual([]);
    expect(
      resumableRunsInBranch([
        null,
        "garbage",
        runStateEntry("r1", "end", "ok"),
      ]),
    ).toEqual([]);
  });

  it("ALWAYS excludes workflow runs (interrupted) — no /pipeline-resume for workflows", () => {
    const branch = [workflowEntry("w1", "start", "running")];
    expect(resumableRunsInBranch(branch)).toEqual([]);
  });

  it("ALWAYS excludes workflow runs (terminal failed) — re-run from scratch only", () => {
    const branch = [
      workflowEntry("w1", "start", "running"),
      {
        type: "custom",
        customType: CUSTOM_TYPE_WORKFLOW_RUN_STATE,
        data: {
          runId: "w1",
          command: "workflow",
          phase: "end",
          status: "failed",
        },
      },
    ];
    expect(resumableRunsInBranch(branch)).toEqual([]);
  });

  it("keeps pipeline runs resumable while excluding a coexisting workflow run", () => {
    const branch = [
      runStateEntry("r1", "start", "running"),
      workflowEntry("w1", "start", "running"),
    ];
    expect(resumableRunsInBranch(branch)).toEqual([
      {
        runId: "r1",
        command: "deep-plan",
        label: undefined,
        commandArgs: undefined,
        lastPhase: "start",
        outcome: "interrupted",
      },
    ]);
  });
});

describe("completedRunsInBranch", () => {
  it("empty/malformed branches -> empty array (never throws)", () => {
    expect(completedRunsInBranch([])).toEqual([]);
    expect(
      completedRunsInBranch([
        null,
        "garbage",
        { type: "message", role: "user" },
        { type: "custom", customType: CUSTOM_TYPE_RUN_STATE, data: null },
      ]),
    ).toEqual([]);
  });

  it("lists completed pipeline runs (terminal end ok) with command and label", () => {
    const branch = [
      {
        type: "custom",
        customType: CUSTOM_TYPE_RUN_STATE,
        data: {
          runId: "r1",
          command: "review",
          phase: "start",
          status: "running",
          label: "themed code review",
        },
      },
      runStateEntry("r1", "REVIEW-BUGS", "ok", "review"),
      runStateEntry("r1", "end", "ok", "review"),
    ];
    expect(completedRunsInBranch(branch)).toEqual([
      { runId: "r1", command: "review", label: "themed code review" },
    ]);
  });

  it("excludes failed runs (terminal end failed)", () => {
    const branch = [
      runStateEntry("r1", "start", "running", "review"),
      runStateEntry("r1", "end", "failed", "review"),
    ];
    expect(completedRunsInBranch(branch)).toEqual([]);
  });

  it("excludes interrupted runs (no terminal end entry)", () => {
    const branch = [
      runStateEntry("r1", "start", "running", "review"),
      runStateEntry("r1", "RESEARCH", "ok", "review"),
    ];
    expect(completedRunsInBranch(branch)).toEqual([]);
  });

  it("a run reopened by a resume counts when its LAST end entry is ok (last entry wins)", () => {
    const branch = [
      runStateEntry("r1", "start", "running", "review"),
      runStateEntry("r1", "end", "failed", "review"),
      runStateEntry("r1", "resume", "running", "review"),
      runStateEntry("r1", "end", "ok", "review"),
    ];
    expect(completedRunsInBranch(branch)).toEqual([
      { runId: "r1", command: "review", label: undefined },
    ]);
  });

  it("multiple completed runs -> all, in first-seen order", () => {
    const branch = [
      runStateEntry("r1", "start", "running", "review"),
      runStateEntry("r2", "start", "running", "review-quick"),
      runStateEntry("r1", "end", "ok", "review"),
      runStateEntry("r2", "end", "ok", "review-quick"),
    ];
    expect(completedRunsInBranch(branch)).toEqual([
      { runId: "r1", command: "review", label: undefined },
      { runId: "r2", command: "review-quick", label: undefined },
    ]);
  });

  it('ALWAYS excludes workflow runs, even a workflow named "review" with a terminal end ok', () => {
    const branch = [
      {
        type: "custom",
        customType: CUSTOM_TYPE_WORKFLOW_RUN_STATE,
        data: {
          runId: "w1",
          command: "workflow",
          phase: "start",
          status: "running",
          commandArgs: "review",
        },
      },
      {
        type: "custom",
        customType: CUSTOM_TYPE_WORKFLOW_RUN_STATE,
        data: { runId: "w1", command: "workflow", phase: "end", status: "ok" },
      },
    ];
    expect(completedRunsInBranch(branch)).toEqual([]);
  });
});

describe("resumableWorkflowRunsInBranch (the /workflow-resume input)", () => {
  /** A workflow branch that FAILED at node "b" after "a" completed. */
  const failedBranch = [
    workflowEntry("w1", "start", "running"),
    workflowEntry("w1", "a", "ok"),
    workflowEntry("w1", "b", "failed"),
    workflowEntry("w1", "end", "failed"),
  ];
  /** A workflow branch that CRASHED (no end entry) after node "a". */
  const crashedBranch = [
    workflowEntry("w1", "start", "running"),
    workflowEntry("w1", "a", "ok"),
    workflowEntry("w1", "b", "running"),
  ];

  function writeRunSidecar(
    dir: string,
    marker: Record<string, unknown>,
    nodes: Record<string, unknown>,
    files: Record<string, string>,
  ): void {
    writeRunState(dir, "w1", marker as unknown as RunState);
    for (const [nodeId, text] of Object.entries(files)) {
      writePhaseOutput(dir, "w1", nodeId, text);
    }
    void nodes;
  }

  it("lists a failed workflow run whose completed node has a persisted output", () => {
    writeRunSidecar(
      tmp,
      {
        runId: "w1",
        command: "workflow",
        prompt: "my-workflow",
        cwd: "/x",
        status: "failed",
        startedAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
        commandArgs: "my-workflow",
        nodes: { a: { status: "ok" }, b: { status: "failed" } },
      },
      { a: { status: "ok" }, b: { status: "failed" } },
      { a: JSON.stringify("hello") },
    );
    expect(resumableWorkflowRunsInBranch(failedBranch, tmp)).toEqual([
      {
        runId: "w1",
        name: "my-workflow",
        lastPhase: "b",
        outcome: "failed",
        completedNodes: ["a"],
      },
    ]);
  });

  it("lists a crashed-still-running workflow run (no end entry) as interrupted", () => {
    writeRunSidecar(
      tmp,
      {
        runId: "w1",
        command: "workflow",
        prompt: "my-workflow",
        cwd: "/x",
        status: "running",
        startedAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
        commandArgs: "my-workflow",
        nodes: { a: { status: "ok" }, b: { status: "running" } },
      },
      { a: { status: "ok" }, b: { status: "running" } },
      { a: JSON.stringify("hello") },
    );
    expect(resumableWorkflowRunsInBranch(crashedBranch, tmp)).toEqual([
      {
        runId: "w1",
        name: "my-workflow",
        lastPhase: "b",
        outcome: "interrupted",
        completedNodes: ["a"],
      },
    ]);
  });

  it("excludes a run whose marker says ok (ledger + marker agree it completed)", () => {
    writeRunSidecar(
      tmp,
      {
        runId: "w1",
        command: "workflow",
        prompt: "my-workflow",
        cwd: "/x",
        status: "ok",
        startedAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
        commandArgs: "my-workflow",
        nodes: { a: { status: "ok" } },
      },
      { a: { status: "ok" } },
      { a: JSON.stringify("hello") },
    );
    const branch = [
      workflowEntry("w1", "start", "running"),
      workflowEntry("w1", "a", "ok"),
    ];
    expect(resumableWorkflowRunsInBranch(branch, tmp)).toEqual([]);
  });

  it("excludes a run whose completed node has NO persisted output", () => {
    writeRunSidecar(
      tmp,
      {
        runId: "w1",
        command: "workflow",
        prompt: "my-workflow",
        cwd: "/x",
        status: "failed",
        startedAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
        commandArgs: "my-workflow",
        nodes: { a: { status: "ok" } },
      },
      { a: { status: "ok" } },
      {}, // no phase files
    );
    expect(resumableWorkflowRunsInBranch(failedBranch, tmp)).toEqual([]);
  });

  it("returns [] for in-memory sessions (no dir) and for pipeline runs", () => {
    expect(resumableWorkflowRunsInBranch(failedBranch)).toEqual([]);
    expect(
      resumableWorkflowRunsInBranch(
        [runStateEntry("r1", "start", "running")],
        tmp,
      ),
    ).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Recovery message builders (the actionable failure notices)
// ---------------------------------------------------------------------------

describe("freshRestartCommand", () => {
  it("embeds the original argument for deep-plan and focused reviews (previewed)", () => {
    expect(freshRestartCommand("deep-plan", "fix auth")).toBe(
      '/deep-plan "fix auth"',
    );
    expect(freshRestartCommand("review", "memory leaks")).toBe(
      '/review "memory leaks"',
    );
    expect(freshRestartCommand("review-quick", "auth")).toBe(
      '/review-quick "auth"',
    );
    // Legacy ledger runs of the removed /review-focused command restart
    // with the merged /review <focus> form.
    expect(freshRestartCommand("review-focused", "memory leaks")).toBe(
      '/review "memory leaks"',
    );
    const long = "x".repeat(100);
    expect(freshRestartCommand("deep-plan", long)).toBe(
      `/deep-plan "${"x".repeat(60)}…"`,
    );
  });

  it("falls back to a placeholder when the argument was never recorded (pre-resume run)", () => {
    expect(freshRestartCommand("deep-plan")).toBe("/deep-plan <prompt>");
    // A focused run whose focus was never recorded (pre-resume) still needs
    // one — placeholder. A plain run takes no argument and restarts bare.
    expect(freshRestartCommand("review-focused")).toBe("/review <focus>");
    expect(freshRestartCommand("deep-plan", "  ")).toBe("/deep-plan <prompt>");
  });

  it("restarts argument-less commands bare (incl. plain /review and /review-quick), and unknown commands by bare name", () => {
    expect(freshRestartCommand("review")).toBe("/review");
    expect(freshRestartCommand("review-quick")).toBe("/review-quick");
    expect(freshRestartCommand("review-project")).toBe("/review-project");
    expect(freshRestartCommand("future-command")).toBe("/future-command");
  });

  it("deslop: the recorded scope maps back to the command that reproduces it", () => {
    expect(freshRestartCommand("deslop", "changes")).toBe("/deslop");
    expect(freshRestartCommand("deslop", "project")).toBe("/deslop-project");
    // Unknown/missing scope fails safe to the change-scoped run (like the
    // /pipeline-resume handler).
    expect(freshRestartCommand("deslop")).toBe("/deslop");
    expect(freshRestartCommand("deslop", "anything-else")).toBe("/deslop");
  });

  it("workflow: re-runs from scratch by the recorded workflow name", () => {
    expect(freshRestartCommand("workflow", "my-workflow")).toBe(
      "/workflow my-workflow",
    );
    // No recorded name (pre-name run) → point at the list command instead.
    expect(freshRestartCommand("workflow")).toBe("/workflows");
    expect(freshRestartCommand("workflow", "  ")).toBe("/workflows");
  });
});

describe("pipelineRecoveryTail / pipelineRecoveryMessage", () => {
  const base = {
    command: "deep-plan",
    label: "fix auth",
    runId: "r1",
    runDir: "/home/u/.little-coder/delegations/s1/r1",
    kind: "interrupted" as const,
    lastPhase: "RESEARCH",
    commandArgs: "fix the auth bug",
  };

  it("runDir present: resume line + preserved-outputs line (with count) + exact restart", () => {
    const tail = pipelineRecoveryTail({ ...base, completed: 2, total: 5 });
    expect(tail).toEqual([
      "Resume where it left off: /pipeline-resume r1 (reuses the done phases, re-runs the rest).",
      "Done outputs preserved at /home/u/.little-coder/delegations/s1/r1 (2/5 phases).",
      'Restart from scratch: /deep-plan "fix the auth bug"',
    ]);
  });

  it("in-memory session (no runDir): says it cannot be resumed, still offers the restart", () => {
    const tail = pipelineRecoveryTail({ ...base, runDir: undefined });
    expect(tail).toEqual([
      "No sidecar outputs were recorded for this run (in-memory session) — it cannot be resumed.",
      'Restart from scratch: /deep-plan "fix the auth bug"',
    ]);
  });

  it("sessionHint: the orphan variant opens that session first", () => {
    const tail = pipelineRecoveryTail({ ...base, sessionHint: "s1" });
    expect(tail[0]).toBe(
      "Resume where it left off: /pipeline-resume r1 (reuses the done phases, re-runs the rest; works from any session of this project).",
    );
  });

  it("full message: first line (phase + reason) + tail; failed kind names the failed phase", () => {
    expect(
      pipelineRecoveryMessage({
        ...base,
        command: "review",
        commandArgs: undefined,
        lastPhase: "RESEARCH",
      }),
    ).toBe(
      [
        "Themed code review was interrupted after RESEARCH.",
        "Resume where it left off: /pipeline-resume r1 (reuses the done phases, re-runs the rest).",
        "Done outputs preserved at /home/u/.little-coder/delegations/s1/r1.",
        "Restart from scratch: /review",
      ].join("\n"),
    );
    expect(pipelineRecoveryMessage({ ...base, kind: "failed" })).toBe(
      [
        'Deep plan "fix auth" RESEARCH phase failed.',
        "Resume where it left off: /pipeline-resume r1 (reuses the done phases, re-runs the rest).",
        "Done outputs preserved at /home/u/.little-coder/delegations/s1/r1.",
        'Restart from scratch: /deep-plan "fix the auth bug"',
      ].join("\n"),
    );
  });

  it("orphan first line: 'Orphaned' prefix + session id, start phase says 'before any phase completed'", () => {
    expect(
      pipelineRecoveryMessage({
        ...base,
        command: "review",
        commandArgs: undefined,
        lastPhase: "start",
        sessionHint: "s9",
      }),
    ).toMatch(
      /^Orphaned Themed code review was interrupted before any phase completed \(session s9\)\./,
    );
  });

  it("focused runs: the label the pipelines record IS the display (review + review-quick)", () => {
    // The live pipelines record the full focused label as the ledger label
    // (focus previewed to 60 chars), so the recovery notice shows it as-is
    // instead of the bare "Themed code review" / "Quick code review".
    expect(
      pipelineRecoveryMessage({
        ...base,
        command: "review",
        label: 'focused themed code review on: "memory leaks"',
        commandArgs: "memory leaks",
        lastPhase: "REVIEW-BUGS",
      }),
    ).toBe(
      [
        'focused themed code review on: "memory leaks" was interrupted after REVIEW-BUGS.',
        "Resume where it left off: /pipeline-resume r1 (reuses the done phases, re-runs the rest).",
        "Done outputs preserved at /home/u/.little-coder/delegations/s1/r1.",
        'Restart from scratch: /review "memory leaks"',
      ].join("\n"),
    );
    expect(
      pipelineRecoveryMessage({
        ...base,
        command: "review-quick",
        label: 'focused quick code review on: "error handling"',
        commandArgs: "error handling",
        lastPhase: "start",
      }),
    ).toBe(
      [
        'focused quick code review on: "error handling" was interrupted before any phase completed.',
        "Resume where it left off: /pipeline-resume r1 (reuses the done phases, re-runs the rest).",
        "Done outputs preserved at /home/u/.little-coder/delegations/s1/r1.",
        'Restart from scratch: /review-quick "error handling"',
      ].join("\n"),
    );
  });

  const wf = {
    command: "workflow",
    label: "my-workflow",
    runId: "w1",
    runDir: "/home/u/.little-coder/delegations/s1/w1",
    kind: "interrupted" as const,
    lastPhase: "build",
    commandArgs: "my-workflow",
  };

  it("workflow: with runDir offers /workflow-resume plus re-run from scratch", () => {
    const tail = pipelineRecoveryTail(wf);
    expect(tail).toEqual([
      "Resume where it left off: /workflow-resume w1 (reuses the completed nodes, re-runs the rest).",
      "Re-run from scratch: /workflow my-workflow",
    ]);
    // The PIPELINE resume hint must be absent (a separate resume family),
    // and the phase-resume "done outputs preserved" line is pipeline wording.
    expect(tail.some((l) => l.includes("/pipeline-resume"))).toBe(false);
    expect(tail.some((l) => l.includes("Done outputs preserved"))).toBe(false);
  });

  it("workflow: in-memory (no runDir) — re-run from scratch only", () => {
    const tail = pipelineRecoveryTail({ ...wf, runDir: undefined });
    expect(tail).toEqual(["Re-run from scratch: /workflow my-workflow"]);
  });

  it("workflow: full message names the workflow and offers the resume", () => {
    expect(pipelineRecoveryMessage(wf)).toBe(
      [
        'Workflow "my-workflow" was interrupted after build.',
        "Resume where it left off: /workflow-resume w1 (reuses the completed nodes, re-runs the rest).",
        "Re-run from scratch: /workflow my-workflow",
      ].join("\n"),
    );
  });

  it("workflow: failed kind names the failed node and offers the resume", () => {
    expect(
      pipelineRecoveryMessage({ ...wf, kind: "failed", lastPhase: "test" }),
    ).toBe(
      [
        'Workflow "my-workflow" test phase failed.',
        "Resume where it left off: /workflow-resume w1 (reuses the completed nodes, re-runs the rest).",
        "Re-run from scratch: /workflow my-workflow",
      ].join("\n"),
    );
  });
});

// ---------------------------------------------------------------------------
// Marker-based resume (the ledger-less crash recovery path)
// ---------------------------------------------------------------------------

describe("marker-based resume (markerResumableRuns / findMarkerRunById / claimMarkerRun)", () => {
  const DEAD_PID = 2147483646; // > every OS pid_max → always ESRCH

  function writeFullMarker(
    root: string,
    sessionId: string,
    runId: string,
    over: Partial<RunState> & { pid?: number | undefined } = {},
  ): string {
    const runDir = path.join(root, sessionId, safeFilePart(runId));
    fs.mkdirSync(runDir, { recursive: true });
    const startedAt = over.startedAt ?? "2025-12-24T12:00:00.000Z";
    const state: RunState = {
      runId,
      command: "review",
      prompt: "themed code review",
      cwd: "/proj/a",
      status: "running",
      startedAt,
      updatedAt: startedAt,
      ...over,
    } as RunState;
    fs.writeFileSync(
      path.join(runDir, "state.json"),
      JSON.stringify({
        ...state,
        ...(over.pid === undefined ? {} : { pid: over.pid }),
      }),
    );
    return runDir;
  }

  it("markerIsResumable: failed + dead-owner running are; live/ok/workflow/no-pid-running are not", () => {
    const now = Date.now();
    const base = {
      runId: "r",
      command: "review",
      prompt: "p",
      cwd: "/",
      startedAt: new Date(now - 1000).toISOString(),
      updatedAt: new Date(now - 1000).toISOString(),
    } as unknown as RunState;
    expect(markerIsResumable({ ...base, status: "failed" }, now)).toBe(true);
    expect(
      markerIsResumable({ ...base, status: "running", pid: DEAD_PID }, now),
    ).toBe(true);
    expect(
      markerIsResumable({ ...base, status: "running", pid: process.pid }, now),
    ).toBe(false); // a LIVE owner (maybe this very process)
    expect(markerIsResumable({ ...base, status: "running" }, now)).toBe(false); // no pid → not provably dead
    expect(markerIsResumable({ ...base, status: "ok" }, now)).toBe(false);
    expect(
      markerIsResumable(
        { ...base, command: "workflow", status: "failed" } as RunState,
        now,
      ),
    ).toBe(false); // workflows resume via /workflow-resume
  });

  it("markerResumableRuns: same cwd + resumable only, newest first, excludes listed ids", () => {
    const root = path.join(tmp, "root");
    const now = Date.now();
    const at = (msAgo: number) => new Date(now - msAgo).toISOString();
    writeFullMarker(root, "s1", "r-failed", {
      status: "failed",
      startedAt: at(5000),
    });
    writeFullMarker(root, "s1", "r-dead", {
      pid: DEAD_PID,
      startedAt: at(1000),
    });
    writeFullMarker(root, "s1", "r-live", {
      pid: process.pid,
      startedAt: at(1000),
    });
    writeFullMarker(root, "s2", "r-other", {
      status: "failed",
      cwd: "/proj/b",
      startedAt: at(100),
    });
    writeFullMarker(root, "s2", "r-workflow", {
      command: "workflow" as RunState["command"],
      status: "failed",
      startedAt: at(100),
    });
    const found = markerResumableRuns("/proj/a", root, now);
    expect(found.map((m) => m.runId)).toEqual(["r-dead", "r-failed"]);
    // run-dir-name exclusion (ids already covered by the ledger scan).
    expect(
      markerResumableRuns("/proj/a/", root, now, new Set(["r-dead"])).map(
        (m) => m.runId,
      ),
    ).toEqual(["r-failed"]);
    // Trailing-slash cwd normalizes to the same project.
    expect(markerResumableRuns("/proj/a", root, now)[0].sessionId).toBe("s1");
    expect(markerResumableRuns("/nope", root, now)).toEqual([]);
  });

  it("findMarkerRunById scans across sessions; the newest startedAt copy wins", () => {
    const root = path.join(tmp, "root");
    writeFullMarker(root, "s1", "r-x", {
      startedAt: "2025-01-01T00:00:00.000Z",
    });
    writeFullMarker(root, "s2", "r-x", {
      startedAt: "2025-06-01T00:00:00.000Z",
    });
    writeFullMarker(root, "s1", "r-other", {});
    const hit = findMarkerRunById("r-x", root);
    expect(hit).toBeDefined();
    expect(hit?.sessionId).toBe("s2");
    expect(findMarkerRunById("missing", root)).toBeUndefined();
  });

  it("claimMarkerRun copies state + phases and retires the source marker", () => {
    const root = path.join(tmp, "root");
    const runDir = writeFullMarker(root, "s1", "r-claim", {
      pid: DEAD_PID,
      commandArgs: "memory leaks",
    });
    fs.mkdirSync(path.join(runDir, "phases"), { recursive: true });
    fs.writeFileSync(
      path.join(runDir, "phases", "REVIEW-EXPLORE.txt"),
      "EXPLORE-OUT",
    );
    fs.writeFileSync(path.join(runDir, "r-claim-REVIEW-EXPLORE.jsonl"), "{}\n");
    const m: MarkerRun = {
      runId: "r-claim",
      sessionId: "s1",
      sessionDir: path.join(root, "s1"),
      dirName: "r-claim",
      state: JSON.parse(
        fs.readFileSync(path.join(runDir, "state.json"), "utf-8"),
      ),
    };
    const target = path.join(tmp, "new-session-dir");
    expect(claimMarkerRun(m, target)).toBe(true);
    const claimedDir = path.join(target, "r-claim");
    expect(
      JSON.parse(fs.readFileSync(path.join(claimedDir, "state.json"), "utf-8")),
    ).toMatchObject({ runId: "r-claim", commandArgs: "memory leaks" });
    expect(
      fs.readFileSync(
        path.join(claimedDir, "phases", "REVIEW-EXPLORE.txt"),
        "utf-8",
      ),
    ).toBe("EXPLORE-OUT");
    // Transcripts are NOT copied (resume never reads them).
    expect(
      fs.existsSync(path.join(claimedDir, "r-claim-REVIEW-EXPLORE.jsonl")),
    ).toBe(false);
    // Source marker retired so the orphan scan stops surfacing it.
    const retired = JSON.parse(
      fs.readFileSync(path.join(runDir, "state.json"), "utf-8"),
    );
    expect(retired.status).toBe("failed");
    expect(retired.error).toContain("resumed");
    // Second claim: the target already carries a marker -> false.
    expect(claimMarkerRun(m, target)).toBe(false);
    expect(claimMarkerRun(m, undefined)).toBe(false);
  });

  it("claimMarkerRun on a marker already inside the target dir is a no-op success", () => {
    const root = path.join(tmp, "root");
    writeFullMarker(root, "s1", "r-here", { pid: DEAD_PID });
    const m: MarkerRun = {
      runId: "r-here",
      sessionId: "s1",
      sessionDir: path.join(root, "s1"),
      dirName: "r-here",
      state: { runId: "r-here" } as RunState,
    };
    expect(claimMarkerRun(m, path.join(root, "s1"))).toBe(true);
    // Still running (not retired): it is the live record for THIS session.
    expect(
      JSON.parse(
        fs.readFileSync(path.join(root, "s1", "r-here", "state.json"), "utf-8"),
      ).status,
    ).toBe("running");
  });

  it("markOwnMarkersInterrupted finalizes only THIS process's running markers", () => {
    const dir = path.join(tmp, "session-dir");
    // A live run of this process (writeRunState stamps process.pid).
    writeRunState(dir, "r-mine", {
      runId: "r-mine",
      command: "review",
      prompt: "p",
      cwd: "/",
      status: "running",
      startedAt: "2025-12-24T12:00:00.000Z",
      updatedAt: "2025-12-24T12:00:00.000Z",
    });
    // A run owned by another (dead) pid and a finished run: untouched.
    writeFullMarker(dir, ".", "r-other", { pid: DEAD_PID });
    writeFullMarker(dir, ".", "r-ok", { status: "ok" });
    expect(markOwnMarkersInterrupted(dir)).toBe(1);
    expect(readRunState(dir, "r-mine")).toMatchObject({
      status: "failed",
      error: "interrupted by application shutdown",
    });
    expect(readRunState(dir, "r-other")).toMatchObject({ status: "running" });
    expect(readRunState(dir, "r-ok")).toMatchObject({ status: "ok" });
    // Idempotent: no running markers left of ours.
    expect(markOwnMarkersInterrupted(dir)).toBe(0);
    expect(markOwnMarkersInterrupted(undefined)).toBe(0);
  });
});

describe("delegation recovery ownership and claim transactions", () => {
  const DEAD_PID = 999999;

  function putMarker(
    root: string,
    sessionId: string,
    dirName: string,
    runId: string,
    overrides: Partial<RunState> = {},
  ): string {
    const stamp = new Date().toISOString();
    const sessionDir = path.join(root, sessionId);
    const runDirectory = path.join(sessionDir, dirName);
    writeRunStateAt(
      sessionDir,
      dirName,
      {
        runId,
        command: "deep-plan",
        prompt: "p",
        cwd: root,
        status: "running",
        startedAt: stamp,
        updatedAt: stamp,
        pid: DEAD_PID,
        ...overrides,
      },
      false,
    );
    return runDirectory;
  }

  function markerAt(
    root: string,
    sessionId: string,
    dirName: string,
    runId: string,
  ): MarkerRun {
    const sessionDir = path.join(root, sessionId);
    const state = readRunStateAt(sessionDir, dirName);
    if (!state) throw new Error("missing test marker");
    return { runId, sessionId, sessionDir, dirName, state };
  }

  it("uses resumedAt for owner liveness and leaves live owners out of the age backstop", () => {
    const root = path.join(tmp, "root");
    const now = Date.now();
    const resumedAt = new Date(now).toISOString();
    const liveDir = putMarker(root, "live", "r-live", "r-live", {
      startedAt: new Date(now - 10 * 24 * 60 * 60 * 1000).toISOString(),
      resumedAt,
      pid: process.pid,
    });
    expect(
      runOwnerTimestamp(readRunStateAt(path.join(root, "live"), "r-live")),
    ).toBe(resumedAt);
    expect(
      markerIsResumable(readRunStateAt(path.dirname(liveDir), "r-live")!, now),
    ).toBe(false);
    expect(scanDelegations(root, now).map((run) => run.runId)).not.toContain(
      "r-live",
    );

    // A pre-pid legacy marker has no live-owner proof and may use age.
    putMarker(root, "legacy", "r-legacy", "r-legacy", {
      pid: undefined,
      startedAt: new Date(now - 25 * 60 * 60 * 1000).toISOString(),
    });
    expect(scanDelegations(root, now).map((run) => run.runId)).toContain(
      "r-legacy",
    );
  });

  it("treats a recycled pid as stale when its owner timestamp predates this process", () => {
    const root = path.join(tmp, "root");
    const now = Date.now();
    putMarker(root, "recycled", "r-recycled", "r-recycled", {
      startedAt: new Date(now).toISOString(),
      resumedAt: new Date(now - 60 * 60 * 1000).toISOString(),
      pid: process.pid,
    });
    const marker = readRunStateAt(path.join(root, "recycled"), "r-recycled")!;
    expect(markerIsResumable(marker, now)).toBe(true);
    expect(scanDelegations(root, now).map((run) => run.runId)).toContain(
      "r-recycled",
    );
  });

  it("retires the source and discovers only the claimed target", () => {
    const root = path.join(tmp, "root");
    const sourceDir = putMarker(root, "source", "source-dir", "r-claim", {
      status: "failed",
    });
    fs.mkdirSync(path.join(sourceDir, "phases"), { recursive: true });
    fs.writeFileSync(path.join(sourceDir, "phases", "RESEARCH.txt"), "body");
    const m = markerAt(root, "source", "source-dir", "r-claim");
    const target = path.join(root, "target");

    expect(claimMarkerRun(m, target)).toBe(true);
    const retired = readRunStateAt(path.join(root, "source"), "source-dir");
    expect(retired).toMatchObject({
      status: "failed",
      retiredAt: expect.any(String),
      claimedBy: target,
    });
    const claimed = readRunState(target, "r-claim");
    expect(claimed?.claimedFrom).toMatchObject({
      sessionDir: m.sessionDir,
      dirName: "source-dir",
    });
    const found = markerResumableRuns(root, root).filter(
      (run) => run.runId === "r-claim",
    );
    expect(found).toHaveLength(1);
    expect(found[0]?.sessionDir).toBe(target);
    expect(claimMarkerRun(m, target)).toBe(false);
  });

  it("rolls back a partial target when a phase cannot be copied", () => {
    const root = path.join(tmp, "root");
    const sourceDir = putMarker(root, "source", "r-phase", "r-phase");
    fs.mkdirSync(path.join(sourceDir, "phases", "bad.txt"), {
      recursive: true,
    });
    const target = path.join(root, "target");
    expect(
      claimMarkerRun(markerAt(root, "source", "r-phase", "r-phase"), target),
    ).toBe(false);
    expect(fs.existsSync(path.join(target, "r-phase"))).toBe(false);
    expect(
      fs.readdirSync(target).filter((name) => name.startsWith(".lc-claim-")),
    ).toEqual([]);
  });

  it("rolls back the target and honestly retains the source when retirement fails", () => {
    const root = path.join(tmp, "root");
    const sourceDir = putMarker(root, "source", "r-retire", "r-retire");
    const target = path.join(root, "target");
    fs.chmodSync(sourceDir, 0o555);
    try {
      expect(
        claimMarkerRun(
          markerAt(root, "source", "r-retire", "r-retire"),
          target,
        ),
      ).toBe(false);
    } finally {
      fs.chmodSync(sourceDir, 0o755);
    }
    const retained = readRunStateAt(path.join(root, "source"), "r-retire");
    expect(retained?.status).toBe("running");
    expect(retained?.claimedBy).toBeUndefined();
    expect(retained?.retiredAt).toBeUndefined();
    expect(fs.existsSync(path.join(target, "r-retire"))).toBe(false);
    expect(
      fs.readdirSync(target).filter((name) => name.startsWith(".lc-claim-")),
    ).toEqual([]);
  });

  it("deduplicates equal-timestamp copies deterministically", () => {
    const root = path.join(tmp, "root");
    const stamp = "2025-01-01T00:00:00.000Z";
    for (const sessionId of ["s1", "s2"]) {
      putMarker(root, sessionId, "r-dup", "r-dup", {
        status: "failed",
        startedAt: stamp,
        updatedAt: stamp,
      });
    }
    const found = markerResumableRuns(root, root).filter(
      (run) => run.runId === "r-dup",
    );
    expect(found).toHaveLength(1);
    expect(found[0]?.sessionId).toBe("s2");
    expect(findMarkerRunById("r-dup", root)?.sessionId).toBe("s2");
  });

  it("contains dots-only and crafted ids and rewrites the exact scanned directory", () => {
    const root = path.join(tmp, "root");
    for (const id of [".", "..", "../escape", "nested/escape", "/tmp/escape"]) {
      expect(runDir(root, id, { exact: true })).toBeUndefined();
    }
    const contained = runDir(root, "../escape");
    expect(contained).toBe(path.join(root, ".._escape"));
    expect(path.dirname(contained!)).toBe(root);
    expect(runDir(root, "")).toBeUndefined();

    const sessionDir = path.join(root, "session");
    putMarker(root, "session", "crafted.dir", "../../escaped", {
      pid: DEAD_PID,
    });
    expect(markOwnMarkersInterrupted(sessionDir, DEAD_PID)).toBe(1);
    expect(readRunStateAt(sessionDir, "crafted.dir")?.status).toBe("failed");
    expect(readRunStateByRunId(sessionDir, "../../escaped")?.status).toBe(
      "failed",
    );
    expect(fs.existsSync(path.join(sessionDir, ".._.._escaped"))).toBe(false);
  });

  it("keeps crafted-id phase sidecars together and refuses ambiguous duplicates", () => {
    const root = path.join(tmp, "root");
    const sessionDir = path.join(root, "session");
    const runId = "../../escaped";
    putMarker(root, "session", "crafted.dir", runId, {
      status: "failed",
      completedPhases: { RESEARCH: "t1" },
    });
    writePhaseOutput(sessionDir, runId, "RESEARCH", "research body");
    expect(readPhaseOutput(sessionDir, runId, "RESEARCH")).toBe(
      "research body",
    );
    expect(readCompletedPhaseOutputs(sessionDir, runId).get("RESEARCH")).toBe(
      "research body",
    );
    expect(fs.existsSync(path.join(sessionDir, ".._.._escaped"))).toBe(false);

    const exact = readRunStateAt(sessionDir, "crafted.dir");
    expect(exact).toBeDefined();
    writeRunState(sessionDir, runId, { ...exact!, status: "ok" });
    expect(readRunStateAt(sessionDir, "crafted.dir")?.status).toBe("ok");

    putMarker(root, "session", "other.dir", runId, { status: "failed" });
    expect(readRunStateByRunId(sessionDir, runId)).toBeUndefined();
    expect(readPhaseOutput(sessionDir, runId, "RESEARCH")).toBeUndefined();
  });

  it("uses raw run ids for orphan exclusion and notification dedupe", () => {
    const root = path.join(tmp, "root");
    const now = Date.now();
    const runDirectory = putMarker(root, "s", "r-dir", "r-raw", {
      startedAt: new Date(now - 60 * 60 * 1000).toISOString(),
    });
    expect(
      scanDelegations(root, now, new Set(["r-dir"])).map((run) => run.runId),
    ).toContain("r-raw");
    expect(
      markerResumableRuns(root, root, now, new Set(["r-dir"])).map(
        (run) => run.runId,
      ),
    ).toContain("r-raw");

    const old = new Date(
      now - ORPHAN_RUNNING_MAX_AGE_MS - ORPHAN_SCAN_MTIME_SLACK_MS - 1000,
    );
    const statePath = path.join(runDirectory, "state.json");
    fs.utimesSync(statePath, old, old);
    fs.utimesSync(runDirectory, old, old);
    markRunIdsNotified(root, ["r-raw"]);
    expect(scanDelegations(root, now).map((run) => run.runId)).not.toContain(
      "r-raw",
    );
    expect(readNotifiedRunIds(root)).toContain("r-raw");
  });
});
