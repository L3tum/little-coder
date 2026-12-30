/**
 * Tests for the delegation-log extension: the compact pipeline/workflow
 * run-state entry renderer (delegation entries are deliberately UNRENDERED — the
 * subagent tool's own result rendering already reports each run) and the
 * session_start interruption detection (in-branch ledger scan + orphan
 * state.json scan for the fresh-session crash window).
 */
import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import { join } from "node:path";
import {
  CUSTOM_TYPE_DELEGATION,
  CUSTOM_TYPE_RUN_STATE,
  CUSTOM_TYPE_WORKFLOW_RUN_STATE,
  ORPHAN_RUNNING_MAX_AGE_MS,
  type RunStateEntryData,
} from "../_shared/delegation-log.js";
import delegationLogExtension from "./index.ts";

function makePi(): any {
  const pi = {
    registerEntryRenderer: vi.fn(),
    on: vi.fn(),
  };
  delegationLogExtension(pi as never);
  return pi;
}

function rendererFor(
  pi: any,
  customType: string,
): (entry: any, options?: { expanded?: boolean }, theme?: unknown) => any {
  const call = pi.registerEntryRenderer.mock.calls.find(
    (c: unknown[]) => c[0] === customType,
  );
  expect(call).toBeTruthy();
  return call![1] as (
    entry: any,
    options?: { expanded?: boolean },
    theme?: unknown,
  ) => any;
}

function fireSessionStart(pi: any, ctx: any, event?: unknown): void {
  const call = pi.on.mock.calls.find(
    (c: unknown[]) => c[0] === "session_start",
  );
  expect(call).toBeTruthy();
  (call![1] as (event: unknown, ctx: any) => void)(event ?? {}, ctx);
}

// The handler returns promptly; the orphan scan and the notified.json
// marking run on the next tick (deferred off the startup hot path). Await
// this before asserting anything the orphan pass can observe.
const nextTick = (): Promise<void> => new Promise((r) => setImmediate(r));

// ---------------------------------------------------------------------------
// Renderer — pipeline/workflow run-state (delegation entries stay invisible)
// ---------------------------------------------------------------------------
describe("entry renderers", () => {
  it("registers pipeline/workflow run-state renderers — delegation entries stay unrendered", () => {
    const pi = makePi();
    expect(pi.registerEntryRenderer).toHaveBeenCalledWith(
      CUSTOM_TYPE_RUN_STATE,
      expect.any(Function),
    );
    expect(pi.registerEntryRenderer).toHaveBeenCalledWith(
      CUSTOM_TYPE_WORKFLOW_RUN_STATE,
      expect.any(Function),
    );
    // The subagent tool's own renderCall/renderResult already reports each
    // run; a renderer for the ledger entry would double-print it. The TUI
    // skips unregistered custom types, so the entries persist without noise.
    const delegationCall = pi.registerEntryRenderer.mock.calls.find(
      (c: unknown[]) => c[0] === CUSTOM_TYPE_DELEGATION,
    );
    expect(delegationCall).toBeUndefined();
  });

  it("run-state renderer: compact line with command, phase, status, spec path", () => {
    const pi = makePi();
    const render = rendererFor(pi, CUSTOM_TYPE_RUN_STATE);
    const data: RunStateEntryData = {
      runId: "r1",
      command: "deep-plan",
      phase: "end",
      status: "ok",
      specPath: "/plans/spec.md",
    };
    const line = render({ data }).render(200).join(" ");
    for (const part of ["deep-plan", "end", "ok", "/plans/spec.md"]) {
      expect(line).toContain(part);
    }
  });

  it("run-state renderer: clicking a phase expands its bounded transcript", () => {
    const tmp = fs.mkdtempSync(join(os.tmpdir(), "lc-pipeline-transcript-"));
    const previousDelegationsDir = process.env.LITTLE_CODER_DELEGATIONS_DIR;
    process.env.LITTLE_CODER_DELEGATIONS_DIR = tmp;
    try {
      const path = join(tmp, "child.jsonl");
      fs.writeFileSync(
        path,
        JSON.stringify({
          type: "message",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "pipeline child output" }],
          },
        }) + "\n",
      );
      const pi = makePi();
      const render = rendererFor(pi, CUSTOM_TYPE_RUN_STATE);
      const component = render(
        {
          data: {
            runId: "r1",
            command: "review",
            phase: "research",
            status: "ok",
            transcriptPath: path,
          },
        },
        { expanded: false },
      );
      expect(component.render(200).join(" ")).not.toContain(
        "pipeline child output",
      );
      const dispatched = component.handleMouse({
        type: "click",
        button: "left",
        x: 0,
        y: 0,
        screenX: 0,
        screenY: 0,
        width: 200,
        height: 1,
        shift: false,
        alt: false,
        ctrl: false,
      });
      expect(dispatched?.handled).toBe(true);
      expect(component.render(200).join(" ")).toContain(
        "pipeline child output",
      );
    } finally {
      if (previousDelegationsDir === undefined)
        delete process.env.LITTLE_CODER_DELEGATIONS_DIR;
      else process.env.LITTLE_CODER_DELEGATIONS_DIR = previousDelegationsDir;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("run-state renderer: malformed data renders nothing (undefined) instead of crashing", () => {
    const pi = makePi();
    const render = rendererFor(pi, CUSTOM_TYPE_RUN_STATE);
    expect(render({ data: null })).toBeUndefined();
    expect(render({ data: "garbage" })).toBeUndefined();
    expect(render({})).toBeUndefined();
  });

  it("run-state renderer strips ANSI escapes from interpolated values", () => {
    const pi = makePi();
    const render = rendererFor(pi, CUSTOM_TYPE_RUN_STATE);
    const data: RunStateEntryData = {
      runId: "r1",
      command: "\x1b[31mdeep-plan\x1b[0m",
      phase: "\x1b[31mRESEARCH\x1b[0m",
      status: "running",
      error: "\x1b[31mbad\x1b[0m",
    };
    const line = render({ data }).render(200).join(" ");
    expect(line).not.toContain("\x1b");
    expect(line).toContain("deep-plan");
    expect(line).toContain("RESEARCH");
    expect(line).toContain("bad");
  });
});

// ---------------------------------------------------------------------------
// session_start interruption detection
// ---------------------------------------------------------------------------
describe("session_start interruption detection", () => {
  let tmp: string;
  let oldHome: string | undefined;
  let oldDelRoot: string | undefined;

  beforeEach(() => {
    // The whole hook is skipped in subagent child processes; make sure these
    // tests run as a "parent" even when the suite itself runs inside one.
    vi.stubEnv("LITTLE_CODER_SUBAGENT", "");
    vi.stubEnv("PI_SUBAGENT_DEPTH", "");
    tmp = fs.mkdtempSync(join(os.tmpdir(), "lc-delegation-log-ext-"));
    oldHome = process.env.HOME;
    process.env.HOME = tmp;
    // Pin the sidecar root under the temp dir so the extension's scans and
    // these tests' markers/notified.json agree on EVERY platform (on win32
    // os.homedir() ignores $HOME, so without this the extension would scan
    // the real user's home). The path helpers below already write to this
    // exact path via `tmp`.
    oldDelRoot = process.env.LITTLE_CODER_DELEGATIONS_DIR;
    process.env.LITTLE_CODER_DELEGATIONS_DIR = join(
      tmp,
      ".little-coder",
      "delegations",
    );
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    if (oldHome === undefined) delete process.env.HOME;
    else process.env.HOME = oldHome;
    if (oldDelRoot === undefined)
      delete process.env.LITTLE_CODER_DELEGATIONS_DIR;
    else process.env.LITTLE_CODER_DELEGATIONS_DIR = oldDelRoot;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const runStateEntry = (
    runId: string,
    phase: string,
    status: string,
    command = "deep-plan",
  ) => ({
    type: "custom",
    customType: CUSTOM_TYPE_RUN_STATE,
    data: { runId, command, phase, status },
  });

  // The "current project" for ctx mocks — must equal the markers' cwd for
  // the orphan scan's per-project filter to let them through.
  const PROJ_A = "/proj/a";

  function writeOrphanMarker(
    sessionId: string,
    runId: string,
    ageMs: number,
    command = "review",
    /** null omits the field entirely (corrupt-marker test). */
    cwd: string | null = PROJ_A,
  ): void {
    const runDir = join(tmp, ".little-coder", "delegations", sessionId, runId);
    fs.mkdirSync(runDir, { recursive: true });
    const startedAt = new Date(Date.now() - ageMs).toISOString();
    fs.writeFileSync(
      join(runDir, "state.json"),
      JSON.stringify({
        runId,
        command,
        prompt: "p",
        ...(cwd ? { cwd } : {}),
        status: "running",
        startedAt,
        updatedAt: startedAt,
        phase: "RESEARCH",
      }),
    );
  }

  // A flexible state.json writer for the liveness cross-check tests: unlike
  // writeOrphanMarker it can be given any status (terminal vs running) and an
  // explicit session/run id, so the in-branch run can match its own marker.
  function writeRunStateMarker(
    sessionId: string,
    runId: string,
    opts: {
      status?: string;
      ageMs?: number;
      /** Explicit startedAt (overrides ageMs) — needed to place a marker
       * relative to the extension module's load time (process-liveness
       * cross-check tests). */
      startedAt?: string;
      command?: string;
      phase?: string;
      /** null omits the field entirely (corrupt-marker test). */
      cwd?: string | null;
      pid?: number;
      resumedAt?: string;
    } = {},
  ): void {
    const {
      status = "running",
      ageMs = 0,
      startedAt = new Date(Date.now() - ageMs).toISOString(),
      command = "deep-plan",
      phase = "RESEARCH",
      cwd = PROJ_A,
      pid,
      resumedAt,
    } = opts;
    const runDir = join(tmp, ".little-coder", "delegations", sessionId, runId);
    fs.mkdirSync(runDir, { recursive: true });
    fs.writeFileSync(
      join(runDir, "state.json"),
      JSON.stringify({
        runId,
        command,
        prompt: "p",
        ...(cwd ? { cwd } : {}),
        status,
        startedAt,
        updatedAt: startedAt,
        phase,
        ...(pid !== undefined ? { pid } : {}),
        ...(resumedAt ? { resumedAt } : {}),
      }),
    );
  }

  const interruptedBranch = () => [
    runStateEntry("r1", "start", "running"),
    runStateEntry("r1", "RESEARCH", "ok"),
  ];

  const sessionCtx = (notify: any, extra: Record<string, unknown> = {}) => ({
    hasUI: true,
    cwd: PROJ_A,
    ui: { notify },
    sessionManager: { getBranch: () => interruptedBranch(), ...extra },
  });

  it("a branch run with no terminal entry -> interruption notification (with last phase)", () => {
    const pi = makePi();
    const notify = vi.fn();
    fireSessionStart(pi, {
      hasUI: true,
      ui: { notify },
      sessionManager: {
        getBranch: () => [
          runStateEntry("r1", "start", "running"),
          runStateEntry("r1", "RESEARCH", "ok"),
        ],
      },
    });
    expect(notify).toHaveBeenCalledTimes(1);
    const [message, level] = notify.mock.calls[0];
    expect(message).toContain("Deep plan");
    expect(message).toContain("RESEARCH");
    expect(message).toContain("cannot be resumed");
    expect(message).toContain("Restart from scratch: /deep-plan <prompt>");
    expect(level).toBe("warning");
  });

  it("does not notify a claimed and retired source from the in-branch ledger", async () => {
    writeRunStateMarker("s1", "r1", {
      status: "failed",
      startedAt: new Date().toISOString(),
    });
    const markerPath = join(
      tmp,
      ".little-coder",
      "delegations",
      "s1",
      "r1",
      "state.json",
    );
    const marker = JSON.parse(fs.readFileSync(markerPath, "utf-8"));
    marker.claimedBy = "/tmp/claimed-target";
    marker.retiredAt = new Date().toISOString();
    fs.writeFileSync(markerPath, JSON.stringify(marker));

    const pi = makePi();
    const notify = vi.fn();
    fireSessionStart(
      pi,
      sessionCtx(notify, { getHeader: () => ({ id: "s1" }) }),
    );
    await nextTick();
    expect(notify).not.toHaveBeenCalled();
  });

  it("MULTI-RUN: a shadowed earlier crash notifies; the later completed run does not", async () => {
    // r1: start with no terminal end (the earlier crash, shadowed in the
    // ledger by a later successful run). r2: start -> end ok (completed).
    // The plural in-branch scan must surface ONLY r1.
    const pi = makePi();
    const notify = vi.fn();
    fireSessionStart(pi, {
      hasUI: true,
      ui: { notify },
      sessionManager: {
        getBranch: () => [
          runStateEntry("r1", "start", "running", "plan-one"),
          runStateEntry("r2", "start", "running", "plan-two"),
          runStateEntry("r2", "end", "ok", "plan-two"),
        ],
      },
    });
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0][0]).toContain("plan-one");
    expect(notify.mock.calls[0][0]).not.toContain("plan-two");
    // Still exactly one after the deferred orphan pass.
    await nextTick();
    expect(notify).toHaveBeenCalledTimes(1);
  });

  // -----------------------------------------------------------------------
  // Reload guard — a reload can fire mid-run; flagging a LIVE run as
  // "interrupted" would poison the notified.json dedupe (the core finding).
  // -----------------------------------------------------------------------
  it("reload SKIPS the in-branch scan: a live run is not flagged and not marked notified", async () => {
    const pi = makePi();
    const notify = vi.fn();
    fireSessionStart(pi, sessionCtx(notify), { reason: "reload" });
    expect(notify).not.toHaveBeenCalled();
    // The deferred orphan pass (and its marking) must run too — and still
    // must not flag or mark the live run's id.
    await nextTick();
    expect(notify).not.toHaveBeenCalled();
    const notifiedPath = join(
      tmp,
      ".little-coder",
      "delegations",
      "notified.json",
    );
    expect(fs.existsSync(notifiedPath)).toBe(false);
  });

  it("the in-branch scan STILL runs on resume (control for the reload-skip)", () => {
    const pi = makePi();
    const notify = vi.fn();
    fireSessionStart(pi, sessionCtx(notify), { reason: "resume" });
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0][0]).toContain("Deep plan");
  });

  // -----------------------------------------------------------------------
  // Process-liveness cross-check — a still-`running` marker started by a
  // PREVIOUS process is necessarily dead (fresh crash → notify now); one
  // started AFTER this extension module loaded may still be live in THIS
  // process (in-process session switch) and keeps deferring to the
  // age-gated orphan scan so a live run is never pre-marked as notified.
  // -----------------------------------------------------------------------
  it("FRESH CRASH: a young `running` marker from a previous process notifies immediately (no 24h deferral)", async () => {
    // 1 h old: young, but necessarily started before THIS test process's
    // module load → the process behind it is gone → fresh crash. (This is
    // the case that the old age-gated heuristic deferred for up to 24 h.)
    writeRunStateMarker("s1", "r1", {
      status: "running",
      startedAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
    });
    const pi = makePi();
    const notify = vi.fn();
    fireSessionStart(
      pi,
      sessionCtx(notify, { getHeader: () => ({ id: "s1" }) }),
      { reason: "resume" },
    );
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0][0]).toContain("Deep plan");
    expect(notify.mock.calls[0][0]).toContain("/pipeline-resume r1");
    // The runId lands in notified.json (marking is deferred a tick).
    await nextTick();
    const notifiedPath = join(
      tmp,
      ".little-coder",
      "delegations",
      "notified.json",
    );
    expect(fs.existsSync(notifiedPath)).toBe(true);
    expect(JSON.parse(fs.readFileSync(notifiedPath, "utf-8"))).toContain("r1");
  });

  it("LIVE-IN-PROCESS: a `running` marker started after module load is still deferred (poisoning guard)", async () => {
    // Written during the test → after this module loaded → a run may still
    // be live in this process → no notification, no dedupe poisoning.
    writeRunStateMarker("s1", "r1", {
      status: "running",
      startedAt: new Date().toISOString(),
    });
    const pi = makePi();
    const notify = vi.fn();
    fireSessionStart(
      pi,
      sessionCtx(notify, { getHeader: () => ({ id: "s1" }) }),
      { reason: "resume" },
    );
    expect(notify).not.toHaveBeenCalled();
    // The deferred orphan pass must not mark the live run's id either.
    await nextTick();
    const notifiedPath = join(
      tmp,
      ".little-coder",
      "delegations",
      "notified.json",
    );
    expect(fs.existsSync(notifiedPath)).toBe(false);
  });

  it("RESUMED-IN-PROCESS: a recycled pid plus a recent resumedAt defers the startup interruption", async () => {
    writeRunStateMarker("s1", "r1", {
      status: "running",
      startedAt: new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString(),
      resumedAt: new Date().toISOString(),
      pid: process.pid,
    });
    const pi = makePi();
    const notify = vi.fn();
    fireSessionStart(
      pi,
      sessionCtx(notify, { getHeader: () => ({ id: "s1" }) }),
      { reason: "resume" },
    );
    expect(notify).not.toHaveBeenCalled();
    await nextTick();
    const notifiedPath = join(
      tmp,
      ".little-coder",
      "delegations",
      "notified.json",
    );
    expect(fs.existsSync(notifiedPath)).toBe(false);
  });

  it("a TERMINAL marker (ok/failed) still notifies in-branch (the orphan scan won't catch it)", () => {
    for (const status of ["ok", "failed"] as const) {
      // Reset the dedupe marker between iterations: the previous iteration
      // marked r1 as notified, which would otherwise suppress this one.
      const notifiedPath = join(
        tmp,
        ".little-coder",
        "delegations",
        "notified.json",
      );
      if (fs.existsSync(notifiedPath)) fs.rmSync(notifiedPath);
      writeRunStateMarker("s1", "r1", { status, ageMs: 60 * 1000 });
      const pi = makePi();
      const notify = vi.fn();
      fireSessionStart(
        pi,
        sessionCtx(notify, { getHeader: () => ({ id: "s1" }) }),
        { reason: "resume" },
      );
      expect(notify, `status=${status}`).toHaveBeenCalledTimes(1);
      expect(notify.mock.calls[0][0]).toContain("Deep plan");
    }
  });

  it("an in-branch run with NO marker file (in-memory / no sidecars) still notifies", () => {
    // getHeader returns an id, but no state.json exists for r1 under it.
    const pi = makePi();
    const notify = vi.fn();
    fireSessionStart(
      pi,
      sessionCtx(notify, { getHeader: () => ({ id: "s1" }) }),
      { reason: "resume" },
    );
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it("a run whose marker is `running` but started well before this process still notifies in-branch", async () => {
    // 25 h old → started long before this module loaded → necessarily dead
    // → the in-branch scan notifies now (the orphan scan stays suppressed
    // via excludedRunIds, so no double-notify).
    writeRunStateMarker("s1", "r1", {
      status: "running",
      ageMs: ORPHAN_RUNNING_MAX_AGE_MS + 60_000,
    });
    const pi = makePi();
    const notify = vi.fn();
    fireSessionStart(
      pi,
      sessionCtx(notify, { getHeader: () => ({ id: "s1" }) }),
      { reason: "resume" },
    );
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0][0]).not.toContain("Orphaned");
    // Still exactly one after the deferred orphan pass.
    await nextTick();
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it("a run with a terminal end entry (ok or failed) does not notify", async () => {
    for (const status of ["ok", "failed"] as const) {
      const pi = makePi();
      const notify = vi.fn();
      fireSessionStart(pi, {
        hasUI: true,
        ui: { notify },
        sessionManager: {
          getBranch: () => [
            runStateEntry("r1", "start", "running"),
            runStateEntry("r1", "RESEARCH", "ok"),
            runStateEntry("r1", "end", status),
          ],
        },
      });
      await nextTick(); // the deferred orphan pass must stay quiet too
      expect(notify, `end=${status}`).not.toHaveBeenCalled();
    }
  });

  it("no entries, no orphans -> no notification", async () => {
    const pi = makePi();
    const notify = vi.fn();
    fireSessionStart(pi, {
      hasUI: true,
      ui: { notify },
      sessionManager: { getBranch: () => [] },
    });
    // Also assert after the deferred orphan pass has run.
    await nextTick();
    expect(notify).not.toHaveBeenCalled();
  });

  it("an orphan state.json older than 24h (fresh-session crash gap) -> notification (deferred one tick)", async () => {
    writeOrphanMarker("s1", "r-stale", ORPHAN_RUNNING_MAX_AGE_MS + 60_000);
    const pi = makePi();
    const notify = vi.fn();
    fireSessionStart(pi, {
      hasUI: true,
      cwd: PROJ_A,
      ui: { notify },
      sessionManager: { getBranch: () => [] },
    });
    // The handler returns before the (now deferred) orphan walk runs.
    expect(notify).not.toHaveBeenCalled();
    await nextTick();
    expect(notify).toHaveBeenCalledTimes(1);
    const [message, level] = notify.mock.calls[0];
    expect(message).toContain("Orphaned Themed code review");
    expect(message).toContain("r-stale");
    expect(message).toContain("/pipeline-resume r-stale");
    expect(level).toBe("warning");
  });

  it("a running state.json younger than 24h does NOT notify (the run may be live)", async () => {
    writeOrphanMarker("s1", "r-fresh", 60 * 60 * 1000);
    const pi = makePi();
    const notify = vi.fn();
    fireSessionStart(pi, {
      hasUI: true,
      cwd: PROJ_A,
      ui: { notify },
      sessionManager: { getBranch: () => [] },
    });
    // The deferred orphan pass must still run and decide "may be live".
    await nextTick();
    expect(notify).not.toHaveBeenCalled();
  });

  it("orphan notices are per-project: another project's crash stays silent (this project's notifies)", async () => {
    // Two stale orphan markers: one from THIS project (the ctx cwd), one
    // from a different project. Only the same-project one may notify —
    // the other points at a session that cannot be resumed from here, so
    // pinging this project's TUI with it is pure noise (the reported
    // cross-project notice).
    writeOrphanMarker("s1", "r-mine", ORPHAN_RUNNING_MAX_AGE_MS + 60_000);
    writeOrphanMarker(
      "s2",
      "r-theirs",
      ORPHAN_RUNNING_MAX_AGE_MS + 60_000,
      "review",
      "/proj/b",
    );
    const pi = makePi();
    const notify = vi.fn();
    fireSessionStart(pi, {
      hasUI: true,
      cwd: PROJ_A,
      ui: { notify },
      sessionManager: { getBranch: () => [] },
    });
    await nextTick();
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0][0]).toContain("r-mine");
    expect(notify.mock.calls[0][0]).not.toContain("r-theirs");
  });

  it("an orphan marker without a cwd (corrupt) still notifies (over-notify safety)", async () => {
    writeOrphanMarker(
      "s1",
      "r-nocwd",
      ORPHAN_RUNNING_MAX_AGE_MS + 60_000,
      "review",
      null,
    );
    const pi = makePi();
    const notify = vi.fn();
    fireSessionStart(pi, {
      hasUI: true,
      cwd: PROJ_A,
      ui: { notify },
      sessionManager: { getBranch: () => [] },
    });
    await nextTick();
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0][0]).toContain("r-nocwd");
  });

  it("the same run is not double-notified (in-branch scan + orphan scan)", async () => {
    // In-branch: r1 running (fresh session, marker never written) — plus a
    // stale orphan marker for a DIFFERENT run r2: exactly two distinct
    // notifications (one sync, one on the next tick), and r1 appears only
    // once.
    writeOrphanMarker("s1", "r2", ORPHAN_RUNNING_MAX_AGE_MS + 60_000);
    const pi = makePi();
    const notify = vi.fn();
    fireSessionStart(pi, {
      hasUI: true,
      cwd: PROJ_A,
      ui: { notify },
      sessionManager: {
        getBranch: () => [
          runStateEntry("r1", "start", "running"),
          runStateEntry("r1", "RESEARCH", "ok"),
        ],
      },
    });
    await nextTick();
    expect(notify).toHaveBeenCalledTimes(2);
    expect(notify.mock.calls.map((c: string[]) => c[0])).toEqual(
      expect.arrayContaining([
        expect.stringContaining("Deep plan"),
        expect.stringContaining("r2"),
      ]),
    );
  });

  it("an in-branch run id suppresses the matching orphan marker (no double-notify)", async () => {
    writeOrphanMarker("s1", "r1", ORPHAN_RUNNING_MAX_AGE_MS + 60_000);
    const pi = makePi();
    const notify = vi.fn();
    fireSessionStart(pi, {
      hasUI: true,
      cwd: PROJ_A,
      ui: { notify },
      sessionManager: {
        getBranch: () => [
          runStateEntry("r1", "start", "running"),
          runStateEntry("r1", "RESEARCH", "ok"),
        ],
      },
    });
    // One notification: the in-branch one; the orphan scan (once its
    // deferred walk runs) excludes r1 via excludedRunIds.
    await nextTick();
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0][0]).not.toContain("Orphaned");
  });

  // -----------------------------------------------------------------------
  // notified.json dedupe — a crash notifies exactly ONCE per run, not on
  // every session start (the review spam finding)
  // -----------------------------------------------------------------------
  it("an orphan notifies exactly once: a later session start does not re-notify", async () => {
    writeOrphanMarker("s1", "r-stale", ORPHAN_RUNNING_MAX_AGE_MS + 60_000);
    const firstNotify = vi.fn();
    const secondNotify = vi.fn();
    const ctx = {
      hasUI: true,
      cwd: PROJ_A,
      ui: { notify: firstNotify },
      sessionManager: { getBranch: () => [] },
    };
    fireSessionStart(makePi(), ctx);
    await nextTick(); // first deferred orphan pass + notified.json marking
    expect(firstNotify).toHaveBeenCalledTimes(1);
    ctx.ui = { notify: secondNotify };
    fireSessionStart(makePi(), ctx);
    await nextTick(); // second deferred orphan pass
    expect(secondNotify).not.toHaveBeenCalled();
    // The marker recorded the notified runId.
    const notifiedPath = join(
      tmp,
      ".little-coder",
      "delegations",
      "notified.json",
    );
    expect(JSON.parse(fs.readFileSync(notifiedPath, "utf-8"))).toContain(
      "r-stale",
    );
  });

  it("an in-branch interrupted run notifies exactly once across launches", async () => {
    const firstNotify = vi.fn();
    const secondNotify = vi.fn();
    let notify: ReturnType<typeof vi.fn> = firstNotify;
    const ctx = {
      hasUI: true,
      get ui() {
        return { notify };
      },
      sessionManager: {
        getBranch: () => [
          runStateEntry("r1", "start", "running"),
          runStateEntry("r1", "RESEARCH", "ok"),
        ],
      },
    };
    fireSessionStart(makePi(), ctx);
    await nextTick(); // first pass must mark r1 before the next "launch"
    notify = secondNotify;
    fireSessionStart(makePi(), ctx);
    await nextTick();
    expect(firstNotify).toHaveBeenCalledTimes(1);
    expect(secondNotify).not.toHaveBeenCalled();
  });

  it("a runId already in notified.json (a previous launch) suppresses both scans", async () => {
    writeOrphanMarker("s1", "r-known", ORPHAN_RUNNING_MAX_AGE_MS + 60_000);
    const notifiedPath = join(
      tmp,
      ".little-coder",
      "delegations",
      "notified.json",
    );
    fs.mkdirSync(join(tmp, ".little-coder", "delegations"), {
      recursive: true,
    });
    fs.writeFileSync(notifiedPath, JSON.stringify(["r-known", "r1"]));
    const pi = makePi();
    const notify = vi.fn();
    fireSessionStart(pi, {
      hasUI: true,
      cwd: PROJ_A,
      ui: { notify },
      sessionManager: {
        getBranch: () => [
          runStateEntry("r1", "start", "running"),
          runStateEntry("r1", "COMPOSE", "ok"),
        ],
      },
    });
    // The deferred orphan pass must run too and stay suppressed by the
    // notified set.
    await nextTick();
    expect(notify).not.toHaveBeenCalled();
  });

  it("the scan is skipped entirely in subagent child processes", () => {
    vi.stubEnv("LITTLE_CODER_SUBAGENT", "1");
    const pi = makePi();
    const notify = vi.fn();
    fireSessionStart(pi, {
      hasUI: true,
      ui: { notify },
      sessionManager: {
        getBranch: () => [runStateEntry("r1", "start", "running")],
      },
    });
    expect(notify).not.toHaveBeenCalled();
  });

  it("a missing sessionManager (headless ctx) never throws", () => {
    const pi = makePi();
    expect(() => fireSessionStart(pi, { hasUI: false })).not.toThrow();
  });
});
