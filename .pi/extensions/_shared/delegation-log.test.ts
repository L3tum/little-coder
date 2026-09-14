/**
 * Unit tests for the shared delegation-log helpers: sidecar dir layout +
 * sanitization, the run-state marker (0600, atomic, no-throw contract), and
 * the orphan scan (the crash-recovery signal).
 */
import { describe, expect, it, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import lockfile from "proper-lockfile";
import {
  CUSTOM_TYPE_DELEGATION,
  CUSTOM_TYPE_RUN_STATE,
  ORPHAN_RUNNING_MAX_AGE_MS,
  ORPHAN_SCAN_MTIME_SLACK_MS,
  PHASE_FILE_PART_MAX_LEN,
  delegationDir,
  delegationsRoot,
  ensureDelegationDir,
  interruptedRunsInBranch,
  orphanedRunningRuns,
  phaseFilePart,
  readNotifiedRunIds,
  readRunState,
  scanDelegations,
  safeFilePart,
  sessionDelegationDir,
  markRunIdsNotified,
  NOTIFIED_FILE,
  NOTIFIED_MAX_RUN_IDS,
  writeRunState,
  type RunState,
} from "./delegation-log.js";

let tmp: string;
beforeEach(() => {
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
    expect(readRunState(tmp, "run-1")).toEqual(state);
  });

  it("rewrites the same marker in place (terminal update)", () => {
    writeRunState(tmp, "run-1", state);
    writeRunState(tmp, "run-1", { ...state, status: "ok", finishedAt: "x" });
    expect(readRunState(tmp, "run-1")?.status).toBe("ok");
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
});
