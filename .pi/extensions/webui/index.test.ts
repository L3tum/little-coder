import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { pbkdf2Sync } from "node:crypto";
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  writeFileSync,
  readFileSync,
  existsSync,
  symlinkSync,
  realpathSync,
  statSync,
  utimesSync,
  renameSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawn } from "node:child_process";

// The server is mocked so no test ever binds a real port (15151 or any).
vi.mock("./server.mjs", () => ({
  startWebUiServer: vi.fn(),
  buildFleetSnapshot: vi.fn(async () => ({ owner: null, members: [] })),
  DEFAULT_FLEET_POLL_MS: 1000,
}));

// The RPC child manager is mocked so the owner-tick join (noteRuntimePid)
// can be observed without spawning real launcher children. index.ts only
// ever calls two methods on it (close in stopAll, noteRuntimePid in the
// owner tick); the server is separately mocked above and never drives it.
const rpcMocks = vi.hoisted(() => ({
  close: vi.fn(),
  noteRuntimePid: vi.fn(),
}));
vi.mock("./rpc-children.ts", () => ({
  createRpcChildManager: vi.fn(() => rpcMocks),
}));

// readWebUiSetting is wrapped so the m4 off-race guard is exercisable: the
// R4 test makes the top-of-tick read report "enabled" and the pre-claim
// re-read report "disabled" (simulating the off command landing in the
// tick's await gap). Every other test gets the real function passed
// through untouched.
const settingMock = vi.hoisted(() => ({
  real: null as null | (() => boolean),
  fn: null as null | ReturnType<typeof vi.fn>,
}));
// releaseOwner is wrapped only to hold the disabled tick at its await point.
// The default implementation remains the real pass-through for every other
// test; the race test installs a one-shot gated implementation.
const releaseMock = vi.hoisted(() => ({
  real: null as null | ((pid: number) => Promise<unknown>),
  fn: null as null | ReturnType<typeof vi.fn>,
}));
// Pass-through spy on registerMember — the LAST step of a web-child tick
// (index.ts calls the module's exported registerMember). `done` counts
// RESOLVED calls: by then the tick's finally (tickRunning = false) has run,
// so `done` is a deterministic "tick finished" signal a fixed sleep cannot
// give. (Spying updateWebUiState instead would never fire: registerMember
// calls it via the module's INTERNAL binding, which vi.mock doesn't reach.)
const stateSpy = vi.hoisted(() => ({
  fn: null as null | ReturnType<typeof vi.fn>,
  done: 0,
}));
vi.mock("../_shared/webui-state.mjs", async (importOriginal) => {
  const actual =
    (await importOriginal()) as typeof import("../_shared/webui-state.mjs");
  settingMock.real = actual.readWebUiSetting;
  settingMock.fn = vi.fn(actual.readWebUiSetting);
  releaseMock.real = actual.releaseOwner;
  releaseMock.fn = vi.fn(actual.releaseOwner);
  stateSpy.fn = vi.fn(
    async (...args: Parameters<typeof actual.registerMember>) => {
      const r = await actual.registerMember(...args);
      stateSpy.done += 1;
      return r;
    },
  );
  return {
    ...actual,
    readWebUiSetting: settingMock.fn,
    releaseOwner: releaseMock.fn,
    registerMember: stateSpy.fn,
  };
});

// subagentParentPid is wrapped so the /proc-read-failure case is
// exercisable deterministically (finding 10): a subagent whose grandparent
// pid is unresolvable must register WITHOUT a parentPid key (the UI then
// degrades to a standalone subagent-badged card). Every other test gets
// the real function passed through untouched.
const parentPidMock = vi.hoisted(() => ({
  real: null as null | (() => number | undefined),
  fn: null as null | ReturnType<typeof vi.fn>,
}));
vi.mock("../_shared/webui-parent-pid.mjs", async (importOriginal) => {
  const actual =
    (await importOriginal()) as typeof import("../_shared/webui-parent-pid.mjs");
  parentPidMock.real = actual.subagentParentPid;
  parentPidMock.fn = vi.fn(actual.subagentParentPid);
  return {
    ...actual,
    subagentParentPid: () => parentPidMock.fn!(),
  };
});

import { startWebUiServer } from "./server.mjs";
import {
  queueOp,
  registerMember,
  webUiStatePath,
  getWebUiUrl,
  MAX_OWNER_AGE_MS,
  OWNER_RENEWAL_EVERY_TICKS,
  OWNER_RENEWAL_THRESHOLD_MS,
} from "../_shared/webui-state.mjs";
import extensionFactory, {
  DETACH_TEARDOWN_MS,
  TICK_MS,
  OWNER_MISMATCH_GRACE,
  MY_MEMBER_TOKEN,
  resolveWorkflowRunState,
  resolveWorkflowRunStatus,
  readDelegationTranscript,
  DELEGATION_TRANSCRIPT_HISTORY_LIMIT,
  DELEGATION_TRANSCRIPT_REPLAY_BYTES,
  invalidateWorkflowSession,
  __resetFleetForTests,
} from "./index";
import * as dl from "../_shared/delegation-log.js";
import { clearGlobalSettingsDocCache } from "../_shared/little-coder-settings.mjs";
import {
  REDACTED_PROJECT_AGENT_DESCRIPTION,
  areProjectAgentsTrusted,
  builtInLittleCoderAgents,
  projectAgentsDirFor,
  readSettings,
  redactProjectAgents,
  type AgentConfig,
} from "../_shared/delegation/api.ts";
import { __resetSettingsCache } from "../_shared/delegation/settings.ts";
import { until as sharedUntil } from "../../../scripts/_lib/test-helpers.ts";

const startMock = vi.mocked(startWebUiServer);

const tmpRoots: string[] = [];
const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
const prevSubagent = process.env.LITTLE_CODER_SUBAGENT;
const prevWebChild = process.env.LITTLE_CODER_WEB_CHILD;
const prevOwnerPid = process.env.LITTLE_CODER_OWNER_PID;
const prevDepth = process.env.PI_SUBAGENT_DEPTH;
const prevWebUiPort = process.env.WEBUI_PORT;

function mkTmp(name: string): string {
  const p = mkdtempSync(join(tmpdir(), `lc-webui-idx-${name}-`));
  tmpRoots.push(p);
  return p;
}

function settingsPath(): string {
  return join(process.env.PI_CODING_AGENT_DIR!, "settings.json");
}

function readState(): Record<string, unknown> | null {
  try {
    return JSON.parse(readFileSync(webUiStatePath(), "utf-8"));
  } catch {
    return null;
  }
}

function writeState(doc: Record<string, unknown>): void {
  writeFileSync(webUiStatePath(), JSON.stringify(doc));
}

function enableWebUi(): void {
  writeFileSync(
    settingsPath(),
    JSON.stringify({ little_coder: { web_ui: true } }),
  );
}

/** Poll a predicate until true or timeout. */
async function until(
  pred: () => boolean,
  timeoutMs = 3000,
  what = "condition",
): Promise<void> {
  return sharedUntil(what, pred, {
    timeoutMs,
    intervalMs: 25,
    timeoutMessage: (what) => `timed out waiting for ${what}`,
  });
}

/** Fixed beat for spacing/time-window assertions only (never an async-state settle). */
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Poll until registerMember has RESOLVED at least `minDone` times
 *  (a web-child tick's last step). `stateSpy.done` is incremented in the
 *  spy wrapper AFTER the real registerMember settles — by then the tick's
 *  finally (tickRunning = false) has run. (mock.calls/mock.results count
 *  IN-FLIGHT async calls, which would let the next kick race tickRunning.) */
async function untilTickDone(
  minDone: number,
  timeoutMs = 2000,
  what = "tick completion",
): Promise<void> {
  await until(() => stateSpy.done >= minDone, timeoutMs, what);
}

/**
 * Stub process.exit for the HARD-EXIT orphan paths: in pi RPC mode
 * ctx.shutdown() never terminates the process, so the extension exits via
 * process.exit — the call records ARE the termination assertion. Shared:
 * the two orphan tests used to each carry their own copy of this ~9-line
 * scaffolding (finding 10).
 */
function stubProcessExit(): { calls: number[]; restore: () => void } {
  const calls: number[] = [];
  const spy = vi.spyOn(process, "exit").mockImplementation(((
    code?: number | string | null | undefined,
  ) => {
    calls.push(Number(code ?? 0));
  }) as never);
  return { calls, restore: () => spy.mockRestore() };
}

interface TestCtx {
  mode?: "tui" | "rpc" | "json" | "print";
  cwd?: string;
  sessionFile?: string;
  sessionName?: string;
  notify?: ReturnType<typeof vi.fn>;
}

function makeSessionCtx(opts: TestCtx = {}): Record<string, unknown> {
  return {
    mode: opts.mode ?? "tui",
    cwd: opts.cwd ?? mkTmp("cwd"),
    hasUI: true,
    ui: { notify: opts.notify ?? vi.fn() },
    sessionManager: {
      getCwd: () => opts.cwd ?? "/tmp",
      getSessionFile: () => opts.sessionFile ?? null,
      getSessionName: () => opts.sessionName ?? null,
      getLeafId: () => null,
    },
    abort: vi.fn(),
    compact: vi.fn(),
    shutdown: vi.fn(),
    isIdle: () => true,
  };
}

function makeMockPi() {
  const handlers: Record<string, Array<(...a: unknown[]) => unknown>> = {};
  const commands: Record<
    string,
    {
      description?: string;
      handler: (args: string, ctx: Record<string, unknown>) => Promise<void>;
    }
  > = {};
  const pi = {
    on: (event: string, handler: (...a: unknown[]) => unknown) => {
      (handlers[event] ??= []).push(handler);
    },
    registerCommand: (
      name: string,
      def: {
        description?: string;
        handler: (args: string, ctx: Record<string, unknown>) => Promise<void>;
      },
    ) => {
      commands[name] = def;
    },
    sendUserMessage: vi.fn(),
  };
  return { pi, handlers, commands, piAsFactoryArg: pi as never };
}

async function fireSessionStart(
  handlers: Record<string, Array<(...a: unknown[]) => unknown>>,
  ctx: Record<string, unknown>,
): Promise<void> {
  const h = handlers["session_start"]?.[0];
  if (!h) throw new Error("session_start not registered");
  await h({ type: "session_start", reason: "startup" }, ctx);
}

async function fireSessionShutdown(
  handlers: Record<string, Array<(...a: unknown[]) => unknown>>,
  reason: "quit" | "reload" | "new" | "resume" | "fork" = "quit",
): Promise<void> {
  const h = handlers["session_shutdown"]?.[0];
  if (!h) throw new Error("session_shutdown not registered");
  await h({ type: "session_shutdown", reason });
}

beforeEach(() => {
  process.env.PI_CODING_AGENT_DIR = mkTmp("agent");
  // Reset the readWebUiSetting spy to the real function (the R4 test
  // installs one-off fakes per tick read).
  if (settingMock.fn && settingMock.real) {
    settingMock.fn.mockReset();
    settingMock.fn.mockImplementation(settingMock.real);
  }
  if (releaseMock.fn && releaseMock.real) {
    releaseMock.fn.mockReset();
    releaseMock.fn.mockImplementation(releaseMock.real);
  }
  // Same for the subagentParentPid pass-through (the unresolvable-grandparent
  // test installs a one-off fake).
  if (parentPidMock.fn && parentPidMock.real) {
    parentPidMock.fn.mockReset();
    parentPidMock.fn.mockImplementation(parentPidMock.real);
  }
  // Hermeticity: when `npm test` runs INSIDE a little-coder session,
  // PI_SUBAGENT_DEPTH is set and the extension's isSubagentProcess() guard would
  // short-circuit every test. Force the extension to run as a top-level
  // TUI (LITTLE_CODER_SUBAGENT is deleted for the same reason; tests that
  // need subagent mode set it themselves).
  delete process.env.PI_SUBAGENT_DEPTH;
  delete process.env.LITTLE_CODER_SUBAGENT;
  // Hermeticity: the status / port-busy assertions below key off the
  // DEFAULT port (15151) — an inherited WEBUI_PORT env var would skew them,
  // so force the default-port resolution.
  delete process.env.WEBUI_PORT;
  startMock.mockReset();
  startMock.mockResolvedValue({ port: 0, close: vi.fn() } as any);
  if (stateSpy.fn) {
    stateSpy.fn.mockClear();
    stateSpy.done = 0;
  }
});

afterEach(async () => {
  if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
  if (prevSubagent === undefined) delete process.env.LITTLE_CODER_SUBAGENT;
  else process.env.LITTLE_CODER_SUBAGENT = prevSubagent;
  if (prevWebChild === undefined) delete process.env.LITTLE_CODER_WEB_CHILD;
  else process.env.LITTLE_CODER_WEB_CHILD = prevWebChild;
  if (prevOwnerPid === undefined) delete process.env.LITTLE_CODER_OWNER_PID;
  else process.env.LITTLE_CODER_OWNER_PID = prevOwnerPid;
  if (prevDepth === undefined) delete process.env.PI_SUBAGENT_DEPTH;
  else process.env.PI_SUBAGENT_DEPTH = prevDepth;
  if (prevWebUiPort === undefined) delete process.env.WEBUI_PORT;
  else process.env.WEBUI_PORT = prevWebUiPort;
  while (tmpRoots.length > 0) {
    const p = tmpRoots.pop()!;
    rmSync(p, { recursive: true, force: true });
  }
  // Deterministic module-scope fleet teardown: a failed test (e.g. one
  // that aborted before its /quit) must not leak timers, ownership
  // latches, or handles into the next test.
  await __resetFleetForTests();
});

describe("webui extension factory", () => {
  it("subagent: registers fleet membership (flagged) but no commands", async () => {
    enableWebUi();
    process.env.LITTLE_CODER_SUBAGENT = "1";
    const { pi, handlers, commands, piAsFactoryArg } = makeMockPi();
    extensionFactory(piAsFactoryArg);
    // Fleet handlers stay (member registration + cleanup), commands don't
    // (a print-mode subagent has no user typing in it).
    expect(Object.keys(handlers).sort()).toEqual([
      "session_shutdown",
      "session_start",
    ]);
    expect(Object.keys(commands)).toEqual([]);
    await fireSessionStart(
      handlers,
      makeSessionCtx({ mode: "print", sessionFile: "/s/sub.jsonl" }),
    );
    await until((() => {
      const st = readState();
      return (
        st?.members as Array<{ pid: number; subagent?: boolean }> | undefined
      )?.some((m) => m.pid === process.pid && m.subagent === true);
    }) as any);
    void pi;
    await fireSessionShutdown(handlers);
  });

  it("subagent with an unresolvable grandparent pid: registers flagged, WITHOUT a parentPid key (finding 10)", async () => {
    enableWebUi();
    process.env.LITTLE_CODER_SUBAGENT = "1";
    // /proc read failure (non-Linux / launcher gone / malformed stat) →
    // subagentParentPid() returns undefined → the field is OMITTED (the UI
    // degrades to a standalone subagent-badged card), never a fake pid.
    parentPidMock.fn!.mockReturnValue(undefined);
    const { pi, handlers, piAsFactoryArg } = makeMockPi();
    extensionFactory(piAsFactoryArg);
    await fireSessionStart(
      handlers,
      makeSessionCtx({ mode: "print", sessionFile: "/s/sub.jsonl" }),
    );
    await until((() => {
      const st = readState();
      return (
        st?.members as Array<{ pid: number; subagent?: boolean }> | undefined
      )?.some((m) => m.pid === process.pid && m.subagent === true);
    }) as any);
    const st = readState()!;
    const member = (st.members as Array<Record<string, unknown>>).find(
      (m) => m.pid === process.pid,
    );
    expect(member?.subagent).toBe(true);
    expect("parentPid" in (member ?? {})).toBe(false);
    void pi;
    await fireSessionShutdown(handlers);
  });

  it("subagent in NON-print mode (json — the real runner's mode): registers as print + subagent, NEVER reaches the owner path", async () => {
    enableWebUi();
    process.env.LITTLE_CODER_SUBAGENT = "1";
    const { pi, handlers, commands, piAsFactoryArg } = makeMockPi();
    extensionFactory(piAsFactoryArg);
    // No commands (a subagent has no user typing in it), same as the
    // print-mode subagent above.
    expect(Object.keys(commands)).toEqual([]);
    // The real subagent runner hardcodes `--mode json` (subagent tool
    // runner.ts), so a json-mode subagent is the production shape: it must
    // register as a fleet member …
    await fireSessionStart(
      handlers,
      makeSessionCtx({ mode: "json", sessionFile: "/s/sub.jsonl" }),
    );
    await until(
      () => {
        const s = readState();
        return (
          (s?.members as Array<{ pid: number }> | undefined)?.some(
            (m) => m.pid === process.pid,
          ) ?? false
        );
      },
      3000,
      "subagent member registration",
    );
    const st = readState()!;
    const member = (st!.members as Array<Record<string, unknown>>).find(
      (m) => m.pid === process.pid,
    );
    // … UNCONDITIONALLY as "print" (finding 2: a "tui" coercion here would
    // make the subagent an owner-election candidate) + flagged …
    expect(member?.mode).toBe("print");
    expect(member?.subagent).toBe(true);
    // … and the tick guard keeps it OUT of the owner path (finding 1: the
    // old `webChild || (mode !== "tui" && !subagent)` guard was a no-op for
    // subagents — PoC-confirmed a subagent won the owner slot). No owner
    // claim, no server, no ops poll.
    expect(st!.owner ?? null).toBeNull();
    expect(startMock).not.toHaveBeenCalled();
    void pi;
    await fireSessionShutdown(handlers);
  });

  it("registers members + claims ownership when enabled (TUI)", async () => {
    enableWebUi();
    const { handlers, commands, piAsFactoryArg } = makeMockPi();
    extensionFactory(piAsFactoryArg);
    expect(commands["web-ui"]).toBeDefined();
    expect(commands["web-ui-dirs"]).toBeDefined();
    expect(commands["web-ui-password"]).toBeDefined();

    await fireSessionStart(
      handlers,
      makeSessionCtx({ sessionFile: "/s/1.jsonl" }),
    );
    await until(
      () => {
        const st = readState();
        return (
          !!st?.owner &&
          (st.members as Array<{ pid: number }>).some(
            (m) => m.pid === process.pid,
          )
        );
      },
      3000,
      "owner + member",
    );
    const st = readState()!;
    expect(st.owner).toMatchObject({ pid: process.pid });
    const member = (st.members as Array<Record<string, unknown>>).find(
      (m) => m.pid === process.pid,
    );
    expect(member?.mode).toBe("tui");
    expect(member?.sessionFile).toBe("/s/1.jsonl");
    expect(startMock).toHaveBeenCalledTimes(1);
    // The owner server must be wired with the lazy password-hash callback
    // (so /web-ui-password set/clear applies without a server restart).
    const serverOpts = startMock.mock.calls[0][0] as {
      getPasswordHash?: unknown;
      workflowList?: (cwd: string) => Promise<unknown>;
      workflowSettings?: (cwd: string) => Promise<{ maxFanOut?: number }>;
      workflowGateRefusal?: (
        cwd: string,
        name: string,
        scope: string,
      ) => Promise<string | null>;
    };
    expect(typeof serverOpts.getPasswordHash).toBe("function");
    expect(typeof serverOpts.workflowList).toBe("function");
    expect(typeof serverOpts.workflowSettings).toBe("function");
    expect(typeof serverOpts.workflowGateRefusal).toBe("function");
    const policyCwd = mkTmp("wf-policy-wiring");
    expect(Array.isArray(await serverOpts.workflowList!(policyCwd))).toBe(true);
    expect(
      typeof (await serverOpts.workflowSettings!(policyCwd)).maxFanOut,
    ).toBe("number");
    expect(
      await serverOpts.workflowGateRefusal!(policyCwd, "absent", "run"),
    ).toBeNull();

    await fireSessionShutdown(handlers);
    await until(() => {
      const s = readState();
      return (
        !s ||
        !(s.members as Array<{ pid: number }>).some(
          (m) => m.pid === process.pid,
        )
      );
    });
  });

  it("does nothing when the feature is disabled (no state file, no server)", async () => {
    const { handlers, piAsFactoryArg } = makeMockPi();
    extensionFactory(piAsFactoryArg);
    await fireSessionStart(handlers, makeSessionCtx());
    // The handler is fully awaited above; a short beat keeps the negative
    // assertion from racing a stray late timer without depending on it.
    await sleep(10);
    expect(existsSync(webUiStatePath())).toBe(false);
    expect(startMock).not.toHaveBeenCalled();
    await fireSessionShutdown(handlers);
  });

  it("registers but does NOT claim when a live owner already exists", async () => {
    enableWebUi();
    // A live foreign owner (my own pid is the only live pid available, so
    // record MY pid as the pre-existing owner — the extension must still
    // keep it (assertOwner keeps its own entry; claimOwnerIfWinner refuses
    // others).
    writeState({
      owner: { pid: process.pid, startedAt: 1, claimedAt: "t" },
      members: [],
    });
    const { handlers, piAsFactoryArg } = makeMockPi();
    extensionFactory(piAsFactoryArg);
    await fireSessionStart(handlers, makeSessionCtx());
    await until(
      () =>
        (readState()?.members as Array<{ pid: number }> | undefined)?.some(
          (m) => m.pid === process.pid,
        ) as any,
      3000,
      "member registration",
    );
    const st = readState()!;
    // Existing owner entry is preserved (startedAt=1, not re-stamped).
    expect(st.owner).toMatchObject({ pid: process.pid, startedAt: 1 });
    await fireSessionShutdown(handlers);
  });

  it("releases a fresh claim when the HTTP bind fails (EADDRINUSE)", async () => {
    enableWebUi();
    const err = Object.assign(new Error("listen EADDRINUSE"), {
      code: "EADDRINUSE",
    });
    startMock.mockRejectedValueOnce(err);
    const notify = vi.fn();
    const { handlers, piAsFactoryArg } = makeMockPi();
    extensionFactory(piAsFactoryArg);
    await fireSessionStart(handlers, makeSessionCtx({ notify }));
    // Wait on the NOTIFY, not on member registration: registration lands
    // in an EARLIER tick step (register → claim → bind-reject → release →
    // notify), so asserting the release right after the member appeared
    // raced the release+notify under load (observed full-suite flake).
    await until(
      () =>
        notify.mock.calls.some(
          (c) => typeof c[0] === "string" && c[0].includes("busy"),
        ),
      5000,
      "bind-failure notify",
    );
    // The claim must have been released: no owner entry.
    const st = readState()!;
    expect(st.owner ?? null).toBeNull();
    expect(notify).toHaveBeenCalledWith(
      expect.stringContaining("busy"),
      "warning",
    );
    await fireSessionShutdown(handlers);
  });

  it("re-notifies on EVERY EADDRINUSE bind failure and names the squatter (M2)", async () => {
    enableWebUi();
    const err = Object.assign(new Error("listen EADDRINUSE"), {
      code: "EADDRINUSE",
    });
    // PERSISTENT bind failure: a wedged owner squats the port forever.
    startMock.mockRejectedValue(err);
    // The squatter's /health answers → the notify must name its pid.
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      json: async () => ({ ok: true, ownerPid: 4242 }),
    } as never);
    const notify = vi.fn();
    const { handlers, piAsFactoryArg } = makeMockPi();
    extensionFactory(piAsFactoryArg);
    const tickSpy = vi.spyOn(globalThis, "setInterval");
    await fireSessionStart(handlers, makeSessionCtx({ notify }));
    // First tick (session_start kick) claims → bind fails → names the
    // squatter.
    const busyCalls = () =>
      notify.mock.calls.filter((c) => String(c[0]).includes("4242"));
    await until(() => busyCalls().length >= 1, 3000, "first squatter notify");
    expect(String(notify.mock.calls[0][0])).toContain("busy");
    expect(String(notify.mock.calls[0][0])).toContain("4242");
    // releaseOwner-on-bind-fail behavior unchanged: no owner entry.
    expect(readState()?.owner ?? null).toBeNull();
    // A SECOND failed tick must RE-NOTIFY — the old one-shot latch went
    // silent after the first failure (permanent blind outage).
    let tickFn: (() => void) | undefined;
    for (let i = tickSpy.mock.calls.length - 1; i >= 0; i--) {
      const [fn, delay] = tickSpy.mock.calls[i];
      if (delay === 5000) tickFn = fn as unknown as () => void;
    }
    tickSpy.mockRestore();
    expect(tickFn).toBeDefined();
    await sleep(10); // let tick #1 fully settle (the busy notify was its last step)
    tickFn!();
    await until(() => busyCalls().length >= 2, 3000, "second squatter notify");
    expect(busyCalls().length).toBeGreaterThanOrEqual(2);
    fetchSpy.mockRestore();
    await fireSessionShutdown(handlers);
  });

  it("re-checks the setting right before claiming: a /web-ui off landing in the tick's await gap is honored (m4)", async () => {
    enableWebUi();
    // Simulate the off command (stopAll + release) landing in the await
    // gaps of this tick: the top-of-tick read reports "enabled", the
    // pre-claim re-read reports "disabled". Without the guard, this stale
    // tick would claim + rebind AFTER the user disabled the feature.
    settingMock.fn!.mockImplementationOnce(() => true); // top-of-tick read
    settingMock.fn!.mockImplementationOnce(() => false); // pre-claim re-read
    const { handlers, piAsFactoryArg } = makeMockPi();
    extensionFactory(piAsFactoryArg);
    await fireSessionStart(handlers, makeSessionCtx());
    // The guard re-read the setting (top + pre-claim — claimOwnerIfWinner
    // does not read it). The pre-claim re-read is the stale tick's last
    // step, so once it has happened the tick has fully backed off (the
    // fixed 400 ms settle raced this under load).
    await until(
      () => settingMock.fn!.mock.calls.length >= 2,
      3000,
      "pre-claim setting re-read",
    );
    expect(settingMock.fn!.mock.calls.length).toBeGreaterThanOrEqual(2);
    // … and the stale tick backed off: no claim, no bind, no owner.
    expect(startMock).not.toHaveBeenCalled();
    expect(readState()?.owner ?? null).toBeNull();
    await fireSessionShutdown(handlers);
  });

  it("/web-ui on enables the setting and starts the server on the next tick", async () => {
    const { handlers, commands, piAsFactoryArg } = makeMockPi();
    extensionFactory(piAsFactoryArg);
    await fireSessionStart(handlers, makeSessionCtx());
    await commands["web-ui"].handler("on", makeSessionCtx() as never);
    const doc = JSON.parse(readFileSync(settingsPath(), "utf-8"));
    expect(doc.little_coder.web_ui).toBe(true);
    await until(() => startMock.mock.calls.length >= 1, 3000, "server start");
    await fireSessionShutdown(handlers);
  });

  it("/web-ui on runs a fresh pass when enabled during an in-flight disabled tick", async () => {
    process.env.WEBUI_PORT = "0";
    startMock.mockImplementation(
      async () =>
        ({
          port: 34567,
          host: "127.0.0.1",
          close: vi.fn(),
        }) as any,
    );
    enableWebUi();
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      json: async () => ({ ok: true, ownerPid: process.pid }),
    } as never);
    const tickSpy = vi.spyOn(globalThis, "setInterval");
    const { handlers, commands, piAsFactoryArg } = makeMockPi();
    let openRelease: (() => void) | undefined;
    try {
      extensionFactory(piAsFactoryArg);
      await fireSessionStart(handlers, makeSessionCtx());
      // Flush the initial enabled tick through the same awaitable command
      // path, then start from a known running owner/server.
      await commands["web-ui"].handler("on", makeSessionCtx() as never);
      await until(() => startMock.mock.calls.length >= 1, 3000, "initial bind");
      const firstHandle = (await startMock.mock.results[0].value) as {
        close: ReturnType<typeof vi.fn>;
      };
      let tickFn: (() => void) | undefined;
      for (let i = tickSpy.mock.calls.length - 1; i >= 0; i--) {
        const [fn, delay] = tickSpy.mock.calls[i];
        if (delay === TICK_MS) tickFn = fn as unknown as () => void;
      }
      tickSpy.mockRestore();
      expect(tickFn).toBeDefined();

      // Isolate this race's bind: the disabled pass closes the first handle;
      // the follow-up pass must perform a new listen and persist its port.
      startMock.mockClear();
      releaseMock.fn!.mockClear();
      writeFileSync(
        settingsPath(),
        JSON.stringify({ little_coder: { web_ui: false } }),
      );
      clearGlobalSettingsDocCache();

      let markReleaseStarted!: () => void;
      const releaseStarted = new Promise<void>((resolve) => {
        markReleaseStarted = resolve;
      });
      const releaseGate = new Promise<void>((resolve) => {
        openRelease = resolve;
      });
      releaseMock.fn!.mockImplementationOnce(async (pid: number) => {
        markReleaseStarted();
        await releaseGate;
        return releaseMock.real!(pid);
      });

      // This pass reads enabled=false and stops in releaseOwner. Holding that
      // await makes the subsequent on command join THIS exact tick.
      tickFn!();
      await releaseStarted;
      expect(firstHandle.close).toHaveBeenCalled();

      const onPromise = commands["web-ui"].handler(
        "on",
        makeSessionCtx() as never,
      );
      await until(
        () =>
          JSON.parse(readFileSync(settingsPath(), "utf-8")).little_coder
            ?.web_ui === true,
        3000,
        "on setting persisted",
      );
      // The settings write's continuation has run by this timer poll: the
      // command is now awaiting the gated in-flight tick. Release that tick
      // only after the race is armed.
      openRelease!();
      await onPromise;

      expect(startMock).toHaveBeenCalledTimes(1);
      await until(
        () => (readState()?.owner as { port?: number } | null)?.port === 34567,
        3000,
        "follow-up listen and port persistence",
      );
      expect((readState()?.owner as { pid?: number } | null)?.pid).toBe(
        process.pid,
      );
    } finally {
      openRelease?.();
      fetchSpy.mockRestore();
      tickSpy.mockRestore();
      await fireSessionShutdown(handlers);
    }
  });

  it("/web-ui on: no password → prominent OPEN warning with exact URL + red set-a-password line (Security M1)", async () => {
    const { handlers, commands, piAsFactoryArg } = makeMockPi();
    extensionFactory(piAsFactoryArg);
    await fireSessionStart(handlers, makeSessionCtx());
    const notify = vi.fn();
    await commands["web-ui"].handler("on", makeSessionCtx({ notify }) as never);
    const messages = notify.mock.calls.map((c) => String(c[0]));
    // The open (default) state must surface a prominent, multi-line warning:
    // exact URL with port on line one, an explicit set-a-password
    // instruction in red (\x1b[31m) on line two.
    expect(messages).toContain(
      `warning: ${getWebUiUrl()} is OPEN — no password set. This ` +
        `loopback dashboard is a local control plane: ANY user or ` +
        `process on this machine can read session transcripts, ` +
        `prompt/steer/abort agents, and spawn children.\n` +
        `\x1b[31mSet a password: /web-ui-password <password>\x1b[0m`,
    );
    // And it is typed as a warning, not a plain info note.
    const warningCall = notify.mock.calls.find((c) =>
      String(c[0]).includes("is OPEN — no password set"),
    );
    expect(warningCall).toBeDefined();
    expect(warningCall![1]).toBe("warning");
    await fireSessionShutdown(handlers);
  });

  it("/web-ui off disables the setting and stops serving", async () => {
    enableWebUi();
    const { handlers, commands, piAsFactoryArg } = makeMockPi();
    extensionFactory(piAsFactoryArg);
    await fireSessionStart(handlers, makeSessionCtx());
    await until(() => !!readState()?.owner, 3000, "ownership");
    // Ownership is claimed just before the asynchronous server start; wait
    // for that start result too instead of racing the mock's promise slot.
    await until(
      () => startMock.mock.results.length > 0,
      3000,
      "server start result",
    );
    const firstHandle = (await vi.mocked(startMock).mock.results[0].value) as {
      close: () => void;
    };
    const close = firstHandle.close;
    await commands["web-ui"].handler("off", makeSessionCtx() as never);
    const doc = JSON.parse(readFileSync(settingsPath(), "utf-8"));
    expect(doc.little_coder.web_ui).toBe(false);
    expect(readState()?.owner ?? null).toBeNull();
    expect(close).toHaveBeenCalled();
    await fireSessionShutdown(handlers);
  });

  it("/web-ui status reports enabled/owner/members", async () => {
    enableWebUi();
    const notify = vi.fn();
    const { handlers, commands, piAsFactoryArg } = makeMockPi();
    extensionFactory(piAsFactoryArg);
    await fireSessionStart(handlers, makeSessionCtx({ notify }));
    await until(() => !!readState()?.owner, 3000, "ownership");
    await commands["web-ui"].handler(
      "status",
      makeSessionCtx({ notify }) as never,
    );
    const call = notify.mock.calls.find((c) => String(c[0]).includes("web UI"));
    expect(call).toBeDefined();
    expect(String(call![0])).toContain("enabled");
    expect(String(call![0])).toContain(String(process.pid));
    expect(String(call![0])).toContain("15151");
    await fireSessionShutdown(handlers);
  });

  it("port 0 publishes the mocked handle's real port to state and status URLs", async () => {
    process.env.WEBUI_PORT = "0";
    startMock.mockResolvedValue({
      port: 34567,
      host: "127.0.0.1",
      close: vi.fn(),
    } as any);
    enableWebUi();
    const notify = vi.fn();
    const { handlers, commands, piAsFactoryArg } = makeMockPi();
    extensionFactory(piAsFactoryArg);
    await fireSessionStart(handlers, makeSessionCtx({ notify }));
    await until(
      () => (readState()?.owner as { port?: number } | null)?.port === 34567,
      3000,
      "actual port persistence",
    );
    expect(getWebUiUrl()).toBe("http://127.0.0.1:34567");
    expect(commands["web-ui"].description).toContain("http://127.0.0.1:34567");
    const onNotify = vi.fn();
    await commands["web-ui"].handler(
      "on",
      makeSessionCtx({ notify: onNotify }) as never,
    );
    const onMessages = onNotify.mock.calls.map((c) => String(c[0]));
    expect(onMessages.join("\n")).toContain("http://127.0.0.1:34567");
    expect(onMessages.join("\n")).not.toContain(":0");
    await commands["web-ui"].handler(
      "status",
      makeSessionCtx({ notify }) as never,
    );
    const status = notify.mock.calls
      .map((c) => String(c[0]))
      .find((message) => message.includes("web UI"));
    expect(status).toContain("http://127.0.0.1:34567");
    expect(status).not.toContain(":0");
    await fireSessionShutdown(handlers);
  });

  it("health probes and health restarts reuse the actual port-0 endpoint", async () => {
    process.env.WEBUI_PORT = "0";
    const handle = {
      port: 34567,
      host: "127.0.0.1",
      close: vi.fn(),
    };
    startMock.mockResolvedValue(handle as any);
    enableWebUi();
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: false,
      json: async () => ({ ok: false, ownerPid: process.pid }),
    } as never);
    const { handlers, commands, piAsFactoryArg } = makeMockPi();
    extensionFactory(piAsFactoryArg);
    await fireSessionStart(handlers, makeSessionCtx());
    await until(
      () => (readState()?.owner as { port?: number } | null)?.port === 34567,
      3000,
      "initial actual endpoint",
    );

    try {
      // Flush the session_start kick through the same awaitable tick path
      // used by the command, then drive three deterministic owner ticks.
      await commands["web-ui"].handler("on", makeSessionCtx() as never);
      fetchSpy.mockClear();
      for (let i = 0; i < 3; i++) {
        await commands["web-ui"].handler("on", makeSessionCtx() as never);
      }
      expect(fetchSpy).toHaveBeenCalledTimes(3);
      for (const call of fetchSpy.mock.calls) {
        expect(String(call[0])).toBe("http://127.0.0.1:34567/health");
      }
      expect(startMock).toHaveBeenCalledTimes(2);
      const restartOpts = startMock.mock.calls[1][0] as { port?: number };
      expect(restartOpts.port).toBe(34567);
      expect(handle.close).toHaveBeenCalledTimes(1);
    } finally {
      fetchSpy.mockRestore();
      await fireSessionShutdown(handlers);
    }
  });

  it("/web-ui-dirs add / list / rm round-trip", async () => {
    const dir = mkTmp("spawn");
    const { handlers, commands, piAsFactoryArg } = makeMockPi();
    extensionFactory(piAsFactoryArg);
    await fireSessionStart(handlers, makeSessionCtx());

    await commands["web-ui-dirs"].handler(
      `add ${dir}`,
      makeSessionCtx() as never,
    );
    let doc = JSON.parse(readFileSync(settingsPath(), "utf-8"));
    expect(doc.little_coder.web_ui_allowed_dirs).toEqual([dir]);

    const notify = vi.fn();
    await commands["web-ui-dirs"].handler(
      "list",
      makeSessionCtx({ notify }) as never,
    );
    expect(String(notify.mock.calls[0][0])).toContain(dir);

    // Adding a nonexistent path is refused.
    const badNotify = vi.fn();
    await commands["web-ui-dirs"].handler(
      `add ${join(dir, "missing")}`,
      makeSessionCtx({ notify: badNotify }) as never,
    );
    expect(String(badNotify.mock.calls[0][0])).toContain("does not exist");

    // Adding through a symlink persists the RESOLVED target: the read side
    // re-expands entries at spawn time against a (possibly different)
    // owner's cwd, so the raw string would change meaning later.
    const target = mkTmp("spawn-target");
    const link = join(mkTmp("spawn-links"), "link");
    symlinkSync(target, link);
    await commands["web-ui-dirs"].handler(
      `add ${link}`,
      makeSessionCtx() as never,
    );
    doc = JSON.parse(readFileSync(settingsPath(), "utf-8"));
    expect(doc.little_coder.web_ui_allowed_dirs).toContain(
      realpathSync(target),
    );
    expect(doc.little_coder.web_ui_allowed_dirs).not.toContain(link);
    // rm matches by resolved path, so the link's target leaves via `rm target`.
    await commands["web-ui-dirs"].handler(
      `rm ${target}`,
      makeSessionCtx() as never,
    );

    await commands["web-ui-dirs"].handler(
      `rm ${dir}`,
      makeSessionCtx() as never,
    );
    doc = JSON.parse(readFileSync(settingsPath(), "utf-8"));
    expect(doc.little_coder.web_ui_allowed_dirs).toEqual([]);
    await fireSessionShutdown(handlers);
  });

  it("/web-ui-password set: stores ONLY a salted KDF record; refuses short; clear removes the key", async () => {
    const { handlers, commands, piAsFactoryArg } = makeMockPi();
    extensionFactory(piAsFactoryArg);
    await fireSessionStart(handlers, makeSessionCtx());

    // (a) no args → usage error, NO settings write.
    const usageNotify = vi.fn();
    await commands["web-ui-password"].handler(
      "",
      makeSessionCtx({ notify: usageNotify }) as never,
    );
    expect(String(usageNotify.mock.calls[0][0])).toContain(
      "usage: /web-ui-password <password>",
    );
    expect(existsSync(settingsPath())).toBe(false);

    // (c) short password → refused, no write.
    const shortNotify = vi.fn();
    await commands["web-ui-password"].handler(
      "short",
      makeSessionCtx({ notify: shortNotify }) as never,
    );
    expect(String(shortNotify.mock.calls[0][0])).toBe(
      "password must be at least 8 characters",
    );
    expect(existsSync(settingsPath())).toBe(false);

    // (b) valid ≥8-char password → settings contains the v2 salted KDF
    // record (v/salt/iter/hash); the plaintext is NOWHERE in the file and
    // the hash re-derives from (password, salt, iter).
    const password = "s3cret-9x";
    const setNotify = vi.fn();
    await commands["web-ui-password"].handler(
      password,
      makeSessionCtx({ notify: setNotify }) as never,
    );
    const setMsg = String(setNotify.mock.calls[0][0]);
    expect(setMsg).toContain("web UI password set");
    expect(setMsg).not.toContain(password); // plaintext never echoed
    const raw = readFileSync(settingsPath(), "utf-8");
    const doc = JSON.parse(raw);
    const record = doc.little_coder.web_ui_password_hash;
    expect(record.v).toBe(2);
    expect(record.salt).toMatch(/^[0-9a-f]{64}$/);
    expect(record.iter).toBe(100_000);
    expect(record.hash).toMatch(/^[0-9a-f]{64}$/);
    // The stored hash re-derives from the raw password + stored salt/iter.
    const derived = pbkdf2Sync(
      password,
      Buffer.from(record.salt, "hex"),
      record.iter,
      32,
      "sha256",
    ).toString("hex");
    expect(record.hash).toBe(derived);
    expect(raw).not.toContain(password);

    // (d) clear → the key is gone from the raw JSON (not undefined,
    // not empty string — actually removed).
    const clearNotify = vi.fn();
    await commands["web-ui-password"].handler(
      "clear",
      makeSessionCtx({ notify: clearNotify }) as never,
    );
    expect(String(clearNotify.mock.calls[0][0])).toBe(
      "web UI password cleared (the dashboard re-binds to 127.0.0.1 loopback within ~1 s)",
    );
    const raw2 = readFileSync(settingsPath(), "utf-8");
    expect(raw2).not.toContain("web_ui_password_hash");
    await fireSessionShutdown(handlers);
  });

  it("/web-ui-password: web_ui_password_min_length raises the floor, invalid values fall back to 8, short LAN passwords warn", async () => {
    const { handlers, commands, piAsFactoryArg } = makeMockPi();
    extensionFactory(piAsFactoryArg);
    await fireSessionStart(handlers, makeSessionCtx());
    const setKnob = (value: unknown) => {
      writeFileSync(
        settingsPath(),
        JSON.stringify({ little_coder: { web_ui_password_min_length: value } }),
      );
      // Same-size rewrites within one second would hit the freshness cache
      // — the _shared seam exists exactly for this.
      clearGlobalSettingsDocCache();
    };

    // (a) raised floor: 11 chars refused with the CONFIGURED minimum, no
    // credential written.
    setKnob(12);
    const n1 = vi.fn();
    await commands["web-ui-password"].handler(
      "eleven-char", // 11 < 12
      makeSessionCtx({ notify: n1 }) as never,
    );
    expect(String(n1.mock.calls[0][0])).toBe(
      "password must be at least 12 characters",
    );
    expect(
      JSON.parse(readFileSync(settingsPath(), "utf-8")).little_coder
        .web_ui_password_hash,
    ).toBeUndefined();

    // (b) 12 chars accepted — and NO LAN warning at/above 12.
    const n2 = vi.fn();
    await commands["web-ui-password"].handler(
      "twelve-char!", // exactly 12: meets knob AND the warn threshold
      makeSessionCtx({ notify: n2 }) as never,
    );
    const messages2 = n2.mock.calls.map((c) => String(c[0]));
    expect(messages2[0]).toContain("web UI password set");
    expect(messages2.some((m) => m.includes("warning:"))).toBe(false);

    // (c) a malformed or WEAKER-than-floor knob falls back to 8 — the
    // knob can only raise the bar, and the "clear" literal stays
    // unambiguous (no 5-char password can exist).
    setKnob("abc");
    const n3 = vi.fn();
    await commands["web-ui-password"].handler(
      "seven-7",
      makeSessionCtx({ notify: n3 }) as never,
    );
    expect(String(n3.mock.calls[0][0])).toBe(
      "password must be at least 8 characters",
    );
    setKnob(4);
    const n4 = vi.fn();
    await commands["web-ui-password"].handler(
      "six-666",
      makeSessionCtx({ notify: n4 }) as never,
    );
    expect(String(n4.mock.calls[0][0])).toBe(
      "password must be at least 8 characters",
    );

    // (d) at the floor, an 8-char password SETS (nobody locked out) and
    // earns the LAN warning (short credential + 0.0.0.0 plain HTTP).
    setKnob(null); // absent knob → default 8
    const n5 = vi.fn();
    await commands["web-ui-password"].handler(
      "abcdefgh",
      makeSessionCtx({ notify: n5 }) as never,
    );
    const messages5 = n5.mock.calls.map((c) => String(c[0]));
    expect(messages5[0]).toContain("web UI password set");
    expect(
      messages5.some((m) => m.includes("warning:") && m.includes("plain HTTP")),
    ).toBe(true);
    await fireSessionShutdown(handlers);
  });

  it("/web-ui on: pins the exact LOCKED (fail-closed) message when the stored credential is malformed", async () => {
    const { handlers, commands, piAsFactoryArg } = makeMockPi();
    extensionFactory(piAsFactoryArg);
    await fireSessionStart(handlers, makeSessionCtx());
    // A legacy bare 64-hex sha256 (the OLD scheme) is not a v2 KDF record →
    // present-but-malformed → the dashboard is LOCKED (fail-closed).
    writeFileSync(
      settingsPath(),
      JSON.stringify({
        little_coder: { web_ui: true, web_ui_password_hash: "ab".repeat(32) },
      }),
    );
    const notify = vi.fn();
    await commands["web-ui"].handler("on", makeSessionCtx({ notify }) as never);
    const messages = notify.mock.calls.map((c) => String(c[0]));
    expect(messages).toContain(
      "warning: the stored web_ui_password_hash is malformed (it must be a v2 KDF record — a legacy bare sha256 value is unsupported) — the dashboard is LOCKED (fail-closed). Reset it with: /web-ui-password <password>",
    );
    await fireSessionShutdown(handlers);
  });

  it("web children (LITTLE_CODER_WEB_CHILD=1) register as web-rpc with parentPid and never claim", async () => {
    enableWebUi();
    process.env.LITTLE_CODER_WEB_CHILD = "1";
    // A LIVE owner pid — a dead one would trip the orphan-cleanup path.
    process.env.LITTLE_CODER_OWNER_PID = String(process.pid);
    const { handlers, piAsFactoryArg } = makeMockPi();
    extensionFactory(piAsFactoryArg);
    await fireSessionStart(handlers, makeSessionCtx({ mode: "rpc" }));
    await until(
      () =>
        (readState()?.members as Array<{ pid: number }> | undefined)?.some(
          (m) => m.pid === process.pid,
        ) as any,
      3000,
      "child registration",
    );
    const st = readState()!;
    const member = (st.members as Array<Record<string, unknown>>).find(
      (m) => m.pid === process.pid,
    );
    expect(member?.mode).toBe("web-rpc");
    expect(member?.parentPid).toBe(process.pid);
    // A web child never owns the server, even with no owner present.
    expect(st.owner ?? null).toBeNull();
    expect(startMock).not.toHaveBeenCalled();
    await fireSessionShutdown(handlers);
  });

  it("json/print modes get no member entry", async () => {
    enableWebUi();
    const { handlers, piAsFactoryArg } = makeMockPi();
    extensionFactory(piAsFactoryArg);
    await fireSessionStart(handlers, makeSessionCtx({ mode: "json" }));
    // The handler is fully awaited above; a short beat keeps the negative
    // assertion from racing a stray late timer without depending on it.
    await sleep(10);
    const st = readState();
    expect(st?.members ?? []).toEqual([]);
    await fireSessionShutdown(handlers);
  });

  it("web child with a dead owner pid is shut down (orphan cleanup)", async () => {
    enableWebUi();
    process.env.LITTLE_CODER_WEB_CHILD = "1";
    // A pid that is (almost certainly) dead: spawn a node child and wait.
    const deadPid = await new Promise<number>((resolve) => {
      const child = spawn(
        process.execPath,
        ["-e", "setTimeout(() => {}, 50)"],
        {
          stdio: "ignore",
        },
      );
      child.on("exit", () => resolve(child.pid as number));
    });
    process.env.LITTLE_CODER_OWNER_PID = String(deadPid);
    const ctx = makeSessionCtx({ mode: "rpc" });
    const { handlers, piAsFactoryArg } = makeMockPi();
    // The orphan path is a HARD exit (ctx.shutdown() never terminates an
    // RPC process) — stub process.exit and assert the call.
    const { calls: exitCalls, restore: restoreExit } = stubProcessExit();
    extensionFactory(piAsFactoryArg);
    await fireSessionStart(handlers, ctx);
    // The orphaned child exits for real on the immediate first tick.
    await until(() => exitCalls.length > 0, 2000, "process.exit(0) call");
    expect(exitCalls[0]).toBe(0);
    // …and never registered a member entry.
    const st = readState();
    expect(st?.members ?? []).toEqual([]);
    expect(startMock).not.toHaveBeenCalled();
    restoreExit();
    await fireSessionShutdown(handlers);
  });

  it("web child with a LIVE but REUSED owner pid: 5 mismatched ticks stay up, 6th shuts down (pid reuse)", async () => {
    enableWebUi();
    process.env.LITTLE_CODER_WEB_CHILD = "1";
    // A LIVE pid standing in for the REUSED owner pid: pidAlive passes,
    // but the state file records NO owner (the real owner was SIGKILLed
    // and its pid reused by this unrelated process).
    const reused = spawn(
      process.execPath,
      ["-e", "setTimeout(() => {}, 60000)"],
      { stdio: "ignore" },
    );
    await new Promise<void>((r) => reused.once("spawn", () => r()));
    process.env.LITTLE_CODER_OWNER_PID = String(reused.pid);
    writeState({ owner: null, members: [] });
    const ctx = makeSessionCtx({ mode: "rpc" });
    const { handlers, piAsFactoryArg } = makeMockPi();
    // The orphan path is a HARD exit (ctx.shutdown() never terminates an
    // RPC process) — stub process.exit and assert the call.
    const { calls: exitCalls, restore: restoreExit } = stubProcessExit();
    extensionFactory(piAsFactoryArg);
    const tickSpy = vi.spyOn(globalThis, "setInterval");
    await fireSessionStart(handlers, ctx); // tick #1 (streak 1)
    // Wait for tick #1 to FINISH: registerMember (the member entry) is the
    // web child's last step — a kick before completion would be swallowed
    // by the tickRunning guard and skew the grace counting.
    await until(
      () =>
        (readState()?.members as Array<{ pid: number }> | undefined)?.some(
          (m) => m.pid === process.pid,
        ) as any,
      3000,
      "child member registration (tick #1 done)",
    );
    let tickFn: (() => void) | undefined;
    for (let i = tickSpy.mock.calls.length - 1; i >= 0; i--) {
      const [fn, delay] = tickSpy.mock.calls[i];
      if (delay === 5000) tickFn = fn as unknown as () => void;
    }
    tickSpy.mockRestore();
    expect(tickFn).toBeDefined();
    // Ticks #2-#5: within the grace window — still alive (a brief
    // ownerless fleet is NOT an orphan).
    // Tick #1's registerMember (updateWebUiState) has RESOLVED → the tick's
    // finally has run → the manual kicks below can't be swallowed by the
    // tickRunning guard (a fixed sleep raced this under load).
    await untilTickDone(1, 2000, "tick #1 done");
    for (let i = 0; i < 4; i++) {
      tickFn!();
      // Settle on the tick's LAST step (registerMember → updateWebUiState)
      // so the next kick isn't swallowed by the tickRunning guard.
      await untilTickDone(i + 2, 2000, `tick #${i + 2} settled`);
      expect(exitCalls).toEqual([]);
    }
    // Tick #6 (6 consecutive mismatches = one full staleness window) →
    // notify + hard exit.
    tickFn!();
    await until(
      () => exitCalls.length > 0,
      2000,
      "process.exit(0) (stale owner)",
    );
    expect(exitCalls[0]).toBe(0);
    restoreExit();
    reused.kill("SIGKILL");
    await fireSessionShutdown(handlers);
  });

  it("web child whose owner pid ALIVE and still the recorded owner: never orphaned (7 ticks)", async () => {
    enableWebUi();
    process.env.LITTLE_CODER_WEB_CHILD = "1";
    // The owner is live AND the state file still records it as owner
    // (fresh renewedAt — the live owner renews every 5 s) → the identity
    // check passes on every tick and the mismatch streak never builds.
    const owner = spawn(
      process.execPath,
      ["-e", "setTimeout(() => {}, 60000)"],
      { stdio: "ignore" },
    );
    await new Promise<void>((r) => owner.once("spawn", () => r()));
    process.env.LITTLE_CODER_OWNER_PID = String(owner.pid);
    writeState({
      owner: {
        pid: owner.pid as number,
        startedAt: Date.now(),
        claimedAt: "t",
        renewedAt: Date.now(),
      },
      members: [],
    });
    const ctx = makeSessionCtx({ mode: "rpc" });
    const shutdown = ctx.shutdown as ReturnType<typeof vi.fn>;
    const { handlers, piAsFactoryArg } = makeMockPi();
    extensionFactory(piAsFactoryArg);
    const tickSpy = vi.spyOn(globalThis, "setInterval");
    await fireSessionStart(handlers, ctx); // tick #1
    // Wait for tick #1 to FINISH (member registration is its last step) so
    // the kicks below aren't swallowed by the tickRunning guard — 7 REAL
    // ticks must elapse for this assertion to mean anything.
    await until(
      () =>
        (readState()?.members as Array<{ pid: number }> | undefined)?.some(
          (m) => m.pid === process.pid,
        ) as any,
      3000,
      "child member registration (tick #1 done)",
    );
    let tickFn: (() => void) | undefined;
    for (let i = tickSpy.mock.calls.length - 1; i >= 0; i--) {
      const [fn, delay] = tickSpy.mock.calls[i];
      if (delay === 5000) tickFn = fn as unknown as () => void;
    }
    tickSpy.mockRestore();
    expect(tickFn).toBeDefined();
    // Tick #1's registerMember (updateWebUiState) has RESOLVED → the tick's
    // finally has run → the manual kicks below can't be swallowed by the
    // tickRunning guard (a fixed sleep raced this under load).
    await untilTickDone(1, 2000, "tick #1 done");
    for (let i = 0; i < 6; i++) {
      tickFn!(); // ticks #2-#7
      // Settle on the tick's LAST step (registerMember → updateWebUiState)
      // instead of a fixed sleep that raced the tickRunning guard.
      await untilTickDone(i + 2, 2000, `tick #${i + 2} settled`);
    }
    await sleep(10);
    expect(shutdown).not.toHaveBeenCalled();
    owner.kill("SIGKILL");
    await fireSessionShutdown(handlers);
  });

  it("owner tick joins web-rpc fleet members to launcher children by UNIQUE child id (noteRuntimePid)", async () => {
    enableWebUi();
    rpcMocks.noteRuntimePid.mockClear();
    rpcMocks.close.mockClear();
    // The "grandchild": a live long-lived process standing in for the pi
    // runtime a launcher would drive. It is NOT a tracked manager child — the
    // manager only learns its pid via the owner tick's noteRuntimePid (A4).
    const grand = spawn(
      process.execPath,
      ["-e", "setTimeout(() => {}, 60000)"],
      { stdio: "ignore" },
    );
    await new Promise<void>((r) => grand.once("spawn", () => r()));
    const grandCwd = mkTmp("grandchild");
    // A second grandchild from an OLD-version child (no webChildId): the
    // join must pass null for it (manager no-op — H6 can't reach it).
    const plain = spawn(
      process.execPath,
      ["-e", "setTimeout(() => {}, 60000)"],
      { stdio: "ignore" },
    );
    await new Promise<void>((r) => plain.once("spawn", () => r()));
    const plainCwd = mkTmp("plainchild");
    // A LINGERING old-owner member: its webChildId collides with the
    // grandchild's (3) — manager ids restart at 1 per manager instance
    // after an owner failover — but it reports a DIFFERENT parent pid
    // (the old owner). The cross-manager child-id reuse guard must keep
    // it out of the join (else first-registration-wins could attribute it
    // to the new manager's child #3 and the H6 sweep could SIGTERM the
    // wrong grandchild).
    const stale = spawn(
      process.execPath,
      ["-e", "setTimeout(() => {}, 60000)"],
      { stdio: "ignore" },
    );
    await new Promise<void>((r) => stale.once("spawn", () => r()));
    const staleCwd = mkTmp("stalechild");

    // Capture the 5000 ms owner-tick interval for a deterministic kick
    // (same pattern the ops-poll tests use for the 500 ms interval).
    const tickSpy = vi.spyOn(globalThis, "setInterval");
    const { handlers, piAsFactoryArg } = makeMockPi();
    extensionFactory(piAsFactoryArg);
    await fireSessionStart(handlers, makeSessionCtx());
    await until(() => !!readState()?.owner, 3000, "ownership");
    // Register the grandchildren as live web-rpc members (the fleet side):
    // the NEW-version one carries its unique launcher-assigned child id.
    await registerMember({
      pid: grand.pid as number,
      startedAt: Date.now(),
      cwd: grandCwd,
      mode: "web-rpc",
      parentPid: process.pid,
      webChildId: 3,
    });
    await registerMember({
      pid: plain.pid as number,
      startedAt: Date.now(),
      cwd: plainCwd,
      mode: "web-rpc",
      parentPid: process.pid,
    });
    await registerMember({
      pid: stale.pid as number,
      startedAt: Date.now(),
      cwd: staleCwd,
      mode: "web-rpc",
      // Colliding webChildId, but a foreign parent pid → NOT joined.
      parentPid: stale.pid as number,
      webChildId: 3,
    });
    let tickFn: (() => void) | undefined;
    for (let i = tickSpy.mock.calls.length - 1; i >= 0; i--) {
      const [fn, delay] = tickSpy.mock.calls[i];
      if (delay === 5000) tickFn = fn as unknown as () => void;
    }
    tickSpy.mockRestore();
    expect(tickFn).toBeDefined();
    tickFn!(); // second tick → isOwner branch → readMembers + noteRuntimePid
    await until(
      () => rpcMocks.noteRuntimePid.mock.calls.length >= 2,
      2000,
      "noteRuntimePid calls",
    );
    // Unique child-id correlation: (childId, runtimePid) — the member's
    // webChildId, NOT the cwd (same-dir children would cross-attribute).
    expect(rpcMocks.noteRuntimePid).toHaveBeenCalledWith(
      3,
      grand.pid as number,
    );
    // No webChildId (old-version child) → null (manager no-op).
    expect(rpcMocks.noteRuntimePid).toHaveBeenCalledWith(
      null,
      plain.pid as number,
    );
    // The LINGERING old-owner member (colliding webChildId 3, foreign
    // parent pid) is NOT joined — only members whose parentPid is this
    // owner are attributed to this manager's children.
    expect(rpcMocks.noteRuntimePid).not.toHaveBeenCalledWith(
      3,
      stale.pid as number,
    );
    grand.kill("SIGKILL");
    plain.kill("SIGKILL");
    stale.kill("SIGKILL");
    await fireSessionShutdown(handlers);
  });

  it("survives in-process session replacement (/resume): factory re-runs, stale ctx never touched, fleet state carries over", async () => {
    // THE /resume crash regression: pi RE-RUNS the extension factory for
    // the new session (the old instance's session_shutdown fires first,
    // reason "resume"), and the old session's extension runtime is
    // INVALIDATED — using its retained ctx throws "stale ctx". The old
    // code's per-instance 5 s tick kept reading the old instance's
    // retained ctx on its next fire → uncaught throw → process death.
    // The fleet state must live at module scope (shared across factory
    // invocations), and every ctx/pi access must go through the CURRENT
    // instance — so this test ARMS the old crash site (A's ctx) to throw.
    enableWebUi();
    rpcMocks.close.mockClear();
    // Stub the owner health probe: the server is MOCKED (nothing listens
    // on 15151), so without this, 3 consecutive ticks would close+restart
    // the server on their own.
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      json: async () => ({ ok: true, ownerPid: process.pid }),
    } as never);
    // Deterministic kicks for the 500 ms ops poll and the 5 s tick.
    const intervalSpy = vi.spyOn(globalThis, "setInterval");
    const latestInterval = (delay: number) => {
      for (let i = intervalSpy.mock.calls.length - 1; i >= 0; i--) {
        const [fn, d] = intervalSpy.mock.calls[i];
        if (d === delay) return fn as unknown as () => void;
      }
      return undefined;
    };

    // ── session A (the session being resumed from) ──
    const {
      pi: piA,
      handlers: handlersA,
      piAsFactoryArg: factoryArgA,
    } = makeMockPi();
    const ctxA = makeSessionCtx({ sessionFile: "/s/1.jsonl" });
    extensionFactory(factoryArgA);
    await fireSessionStart(handlersA, ctxA);
    await until(() => !!readState()?.owner, 3000, "ownership");
    const firstHandle = (await startMock.mock.results[0].value) as {
      close: () => void;
    };

    // The replacement: pi shuts the old session down (reason "resume") …
    await fireSessionShutdown(handlersA, "resume");
    // … and the old session's extension runtime is invalidated. Arm the
    // exact crash site: any read of A's retained ctx's session manager
    // throws, as it does in pi (ExtensionRunner.assertActive).
    let staleCtxTouches = 0;
    for (const key of ["getSessionFile", "getSessionName"] as const) {
      (ctxA.sessionManager as unknown as Record<string, unknown>)[key] = () => {
        staleCtxTouches += 1;
        throw new Error(
          "This extension ctx is stale after session replacement or reload",
        );
      };
    }

    // … and RE-RUNS THE FACTORY for the successor session.
    const {
      pi: piB,
      handlers: handlersB,
      piAsFactoryArg: factoryArgB,
    } = makeMockPi();
    extensionFactory(factoryArgB);
    await fireSessionStart(
      handlersB,
      makeSessionCtx({ sessionFile: "/s/2.jsonl" }),
    );

    // The successor's tick re-registers the member with the NEW sessionFile.
    await until(
      () => {
        const st = readState();
        const m = (
          st?.members as Array<Record<string, unknown>> | undefined
        )?.find((mm) => mm.pid === process.pid);
        return m?.sessionFile === "/s/2.jsonl";
      },
      3000,
      "member re-registered with new sessionFile",
    );
    // The fleet state (module scope) carried over: the SAME server handle
    // was never closed, no stopAll happened (RPC manager not closed), and
    // the owner entry is still ours …
    expect(firstHandle.close).not.toHaveBeenCalled();
    expect(rpcMocks.close).not.toHaveBeenCalled();
    expect((readState()?.owner as { pid: number } | null)?.pid).toBe(
      process.pid,
    );

    // … and the 5 s tick keeps running WITHOUT touching A's (stale) ctx:
    // kick it a few times (the crash was an uncaught throw from this
    // interval callback) and give the async ticks a beat to run.
    const tickCb = latestInterval(5000);
    expect(tickCb).toBeDefined();
    for (let i = 0; i < 3; i++) tickCb!();
    await sleep(20); // settle: let any in-flight tick finish
    expect(staleCtxTouches).toBe(0);

    // Ops are delivered through the NEW instance's pi (A's pi is retired).
    const q = await queueOp(
      process.pid,
      { op: "send", text: "after-resume" },
      { token: MY_MEMBER_TOKEN },
    );
    expect(q).toEqual({ ok: true });
    const opsCb = latestInterval(500);
    expect(opsCb).toBeDefined();
    opsCb!();
    await until(
      () => piB.sendUserMessage.mock.calls.length > 0,
      2000,
      "sendUserMessage via the NEW instance",
    );
    expect(piB.sendUserMessage).toHaveBeenCalledWith("after-resume", undefined);
    expect(piA.sendUserMessage).not.toHaveBeenCalled();

    // A REAL quit still latches: server closed + member removed.
    await fireSessionShutdown(handlersB, "quit");
    expect(firstHandle.close).toHaveBeenCalled();
    await until(() => {
      const s = readState();
      return (
        !s ||
        !(s.members as Array<{ pid: number }>).some(
          (m) => m.pid === process.pid,
        )
      );
    });
    intervalSpy.mockRestore();
    fetchSpy.mockRestore();
  });

  it("detached module scope with no successor tears the fleet down (cross-cwd re-import)", async () => {
    enableWebUi();
    rpcMocks.close.mockClear();
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      json: async () => ({ ok: true, ownerPid: process.pid }),
    } as never);
    const { handlers, piAsFactoryArg } = makeMockPi();
    extensionFactory(piAsFactoryArg);
    await fireSessionStart(handlers, makeSessionCtx());
    await until(() => !!readState()?.owner, 3000, "ownership");
    const firstHandle = (await startMock.mock.results[0].value) as {
      close: () => void;
    };

    // Detach (a cross-cwd switch: pi RE-IMPORTS the module, so no
    // successor factory call will ever session_start in THIS scope).
    const timeoutSpy = vi.spyOn(globalThis, "setTimeout");
    await fireSessionShutdown(handlers, "resume");
    let watchdog: (() => void) | undefined;
    for (let i = timeoutSpy.mock.calls.length - 1; i >= 0; i--) {
      const [fn, delay] = timeoutSpy.mock.calls[i];
      if (delay === DETACH_TEARDOWN_MS) watchdog = fn as unknown as () => void;
    }
    timeoutSpy.mockRestore();
    expect(watchdog).toBeDefined();

    // No successor attached → the watchdog tears the fleet down: server
    // + children closed, ownership released so the fresh module scope
    // re-claims.
    watchdog!();
    await until(
      () => ((firstHandle.close as any).mock as any).calls.length > 0,
      2000,
      "watchdog server close",
    );
    expect(rpcMocks.close).toHaveBeenCalled();
    await until(
      () => (readState()?.owner ?? null) === null,
      2000,
      "ownership released",
    );
    // Idempotent: a second fire is a no-op.
    watchdog!();
    await fireSessionShutdown(handlers, "quit");
    fetchSpy.mockRestore();
  });

  it("a successor re-attach cancels the detach watchdog (same-cwd replacement)", async () => {
    enableWebUi();
    rpcMocks.close.mockClear();
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      json: async () => ({ ok: true, ownerPid: process.pid }),
    } as never);
    const a = makeMockPi();
    extensionFactory(a.piAsFactoryArg);
    await fireSessionStart(a.handlers, makeSessionCtx());
    await until(() => !!readState()?.owner, 3000, "ownership");
    const firstHandle = (await startMock.mock.results[0].value) as {
      close: () => void;
    };
    const timeoutSpy = vi.spyOn(globalThis, "setTimeout");
    await fireSessionShutdown(a.handlers, "resume");
    let watchdog: (() => void) | undefined;
    for (let i = timeoutSpy.mock.calls.length - 1; i >= 0; i--) {
      const [fn, delay] = timeoutSpy.mock.calls[i];
      if (delay === DETACH_TEARDOWN_MS) watchdog = fn as unknown as () => void;
    }
    timeoutSpy.mockRestore();
    expect(watchdog).toBeDefined();

    // The successor (a NEW factory instance, like pi does) re-attaches.
    const b = makeMockPi();
    extensionFactory(b.piAsFactoryArg);
    await fireSessionStart(
      b.handlers,
      makeSessionCtx({ sessionFile: "/s/2.jsonl" }),
    );
    await until(
      () => {
        const st = readState();
        const m = (
          st?.members as Array<Record<string, unknown>> | undefined
        )?.find((mm) => mm.pid === process.pid);
        return m?.sessionFile === "/s/2.jsonl";
      },
      3000,
      "successor re-registered",
    );
    // Fire the (cleared) watchdog callback directly: the guard sees the
    // live successor and no-ops — the fleet survives.
    watchdog!();
    await sleep(20); // settle window
    expect(firstHandle.close).not.toHaveBeenCalled();
    expect(rpcMocks.close).not.toHaveBeenCalled();
    await fireSessionShutdown(b.handlers, "quit");
    fetchSpy.mockRestore();
  });

  it("MY_MEMBER_TOKEN is process-stable across module re-imports (/reload)", async () => {
    // pi RE-IMPORTS this module on /reload: the token must NOT rotate — a
    // rotation would look to every spawned web child like the owner's pid
    // was recycled (their owner-liveness check keys on pid + token), and
    // 30 s after the re-import every child would shut itself down.
    vi.resetModules();
    const fresh = (await import("./index")) as { MY_MEMBER_TOKEN: string };
    expect(fresh.MY_MEMBER_TOKEN).toBe(MY_MEMBER_TOKEN);
  });
  it("steps down (stopAll: server + children closed) when assertOwner says owner-live", async () => {
    enableWebUi();
    rpcMocks.close.mockClear();
    rpcMocks.noteRuntimePid.mockClear();
    // Health probe healthy → the ONLY path that closes our server in this
    // test is the owner-live step-down (not the 3-strike health restart).
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      json: async () => ({ ok: true, ownerPid: process.pid }),
    } as never);
    // A live foreign owner: a long-lived child standing in for the winning
    // claimant whose fresh claim our next assertOwner must yield to.
    const foreign = spawn(
      process.execPath,
      ["-e", "setTimeout(() => {}, 60000)"],
      { stdio: "ignore" },
    );
    await new Promise<void>((r) => foreign.once("spawn", () => r()));
    const tickSpy = vi.spyOn(globalThis, "setInterval");
    const { handlers, piAsFactoryArg } = makeMockPi();
    extensionFactory(piAsFactoryArg);
    await fireSessionStart(handlers, makeSessionCtx());
    await until(
      () => (readState()?.owner as { pid: number } | null)?.pid === process.pid,
      3000,
      "ownership",
    );
    const firstHandle = (await startMock.mock.results[0].value) as {
      close: () => void;
    };
    // The file now records a FRESH foreign owner (e.g. our renewedAt aged
    // out and another claim landed): our next assertOwner → owner-live.
    writeState({
      owner: {
        pid: foreign.pid as number,
        startedAt: 1,
        claimedAt: "t",
        renewedAt: Date.now(),
      },
      members: (readState()?.members as unknown) ?? [],
    });
    let tickFn: (() => void) | undefined;
    for (let i = tickSpy.mock.calls.length - 1; i >= 0; i--) {
      const [fn, delay] = tickSpy.mock.calls[i];
      if (delay === 5000) tickFn = fn as unknown as () => void;
    }
    tickSpy.mockRestore();
    expect(tickFn).toBeDefined();
    tickFn!(); // owner branch → assertOwner → owner-live → stopAll(false)
    await until(
      () => ((firstHandle.close as any).mock as any).calls.length > 0,
      2000,
      "server close (step-down)",
    );
    // stopAll ran: our server is closed AND our RPC children were closed
    // (frees the port for the winning claimant).
    expect(rpcMocks.close).toHaveBeenCalled();
    // Stepped down — the foreign owner is still recorded (no re-claim this
    // tick; the isOwner branch returns after the step-down).
    expect((readState()?.owner as { pid: number } | null)?.pid).toBe(
      foreign.pid as number,
    );

    // Recovery: once the foreign owner dies, our next tick re-claims.
    foreign.kill("SIGKILL");
    await new Promise<void>((r) => {
      if (foreign.exitCode !== null) r();
      else foreign.once("exit", () => r());
    });
    tickFn!();
    await until(
      () => (readState()?.owner as { pid: number } | null)?.pid === process.pid,
      3000,
      "re-claim after foreign owner death",
    );
    expect(startMock.mock.calls.length).toBeGreaterThanOrEqual(2);
    fetchSpy.mockRestore();
    await fireSessionShutdown(handlers);
  });

  it("/web-ui force-release clears a wedged owner and reports it", async () => {
    enableWebUi();
    // A LIVE foreign owner pid (a dead one would normalize to null and make
    // forceRelease a no-op — the wedge is specifically a LIVE reused pid).
    const foreign = spawn(
      process.execPath,
      ["-e", "setTimeout(() => {}, 60000)"],
      { stdio: "ignore" },
    );
    await new Promise<void>((r) => foreign.once("spawn", () => r()));
    writeState({
      owner: { pid: foreign.pid as number, startedAt: 1, claimedAt: "t" },
      members: [],
    });
    const { handlers, commands, piAsFactoryArg } = makeMockPi();
    extensionFactory(piAsFactoryArg);
    await fireSessionStart(handlers, makeSessionCtx());

    const notify = vi.fn();
    await commands["web-ui"].handler(
      "force-release",
      makeSessionCtx({ notify }) as never,
    );
    expect(String(notify.mock.calls[0][0])).toContain(
      "web UI ownership released",
    );
    expect(readState()?.owner ?? null).toBeNull();

    // No owner recorded → "nothing released".
    const n2 = vi.fn();
    await commands["web-ui"].handler(
      "force-release",
      makeSessionCtx({ notify: n2 }) as never,
    );
    expect(String(n2.mock.calls[0][0])).toBe(
      "no owner recorded — nothing released",
    );
    foreign.kill("SIGKILL");
    await fireSessionShutdown(handlers);
  });

  it.each([
    ["quit", true],
    ["reload", true],
    ["new", false],
    ["resume", false],
    ["fork", false],
    [undefined, false],
  ] as Array<
    ["quit" | "reload" | "new" | "resume" | "fork" | undefined, boolean]
  >)("session_shutdown reason %s: stopAll %s", async (reason, shouldStop) => {
    enableWebUi();
    rpcMocks.close.mockClear();
    // Health probe healthy so the 3-strike restart path can't mask the
    // shutdown-branch behavior under test (the server is mocked —
    // nothing actually listens on 15151).
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      json: async () => ({ ok: true, ownerPid: process.pid }),
    } as never);
    const { handlers, piAsFactoryArg } = makeMockPi();
    extensionFactory(piAsFactoryArg);
    await fireSessionStart(handlers, makeSessionCtx());
    await until(() => !!readState()?.owner, 3000, "ownership");
    const firstHandle = (await startMock.mock.results[0].value) as {
      close: () => void;
    };
    if (reason === undefined) {
      // Malformed event: NO reason field at all. The handler must treat
      // this as NON-quit (early return) — a malformed event must NOT
      // kill the fleet. (The code does: `event.reason !== "quit"` with
      // undefined → true → early return. This test pins it.)
      const h = handlers["session_shutdown"]?.[0] as (
        e: unknown,
      ) => Promise<void>;
      await h({ type: "session_shutdown" });
    } else {
      await fireSessionShutdown(handlers, reason);
    }
    if (shouldStop) {
      // quit / reload: the terminal reasons — latch + stop everything
      // (quit releases nothing: death-driven reaping; reload releases so
      // the fresh module scope re-claims).
      await until(
        () => ((firstHandle.close as any).mock as any).calls.length > 0,
        2000,
        "server close (terminal shutdown)",
      );
      expect(rpcMocks.close).toHaveBeenCalled();
    } else {
      // detach (in-process replacement OR malformed): no latch, no
      // stopAll — the server stays up for the successor session (the
      // module-scope fleet state survives; the successor's session_start
      // re-points it). The handler is fully awaited above; a short beat
      // keeps the negative assertion from racing a stray late timer
      // without depending on it.
      await sleep(10); // settle window
      expect(firstHandle.close).not.toHaveBeenCalled();
      expect(rpcMocks.close).not.toHaveBeenCalled();
      // Tear down cleanly (fresh factory per case; quit latches).
      await fireSessionShutdown(handlers, "quit");
      await until(
        () => ((firstHandle.close as any).mock as any).calls.length > 0,
        2000,
        "teardown server close",
      );
    }
    fetchSpy.mockRestore();
  });
});

describe("ops poll dispatch (web → TUI send/abort/compact)", () => {
  let intervalSpy: any;

  beforeEach(() => {
    // Capture the 500 ms ops-poll interval so we can trigger it
    // deterministically instead of sleeping.
    intervalSpy = vi.spyOn(globalThis, "setInterval");
  });

  afterEach(() => {
    intervalSpy.mockRestore();
  });

  /** The most recently registered 500 ms interval callback (the ops poll). */
  function opsPollCb(): (() => void) | undefined {
    for (let i = intervalSpy.mock.calls.length - 1; i >= 0; i--) {
      const [fn, delay] = intervalSpy.mock.calls[i];
      if (delay === 500) return fn as unknown as () => void;
    }
    return undefined;
  }

  /** Deterministic kick — the test depends on the live interval only as a
   *  fallback, which is flake-prone on slow CI, so a missing match is a
   *  hard failure, not a silent skip. */
  function kickOpsPoll(): void {
    const cb = opsPollCb();
    expect(cb).toBeDefined();
    cb!();
  }

  it("dispatches a queued send op via pi.sendUserMessage", async () => {
    enableWebUi();
    const { pi, handlers, piAsFactoryArg } = makeMockPi();
    extensionFactory(piAsFactoryArg);
    await fireSessionStart(handlers, makeSessionCtx());
    await until(() => !!readState()?.owner, 3000, "ownership");
    const q = await queueOp(
      process.pid,
      { op: "send", text: "hello" },
      { token: MY_MEMBER_TOKEN },
    );
    expect(q).toEqual({ ok: true });
    kickOpsPoll(); // deterministic kick; the live interval would do it too
    await until(
      () => pi.sendUserMessage.mock.calls.length > 0,
      2000,
      "sendUserMessage call",
    );
    expect(pi.sendUserMessage).toHaveBeenCalledWith("hello", undefined);
    await fireSessionShutdown(handlers);
  });

  it("refuses a queued slash send (defense-in-depth) but still delivers normal sends", async () => {
    enableWebUi();
    const { pi, handlers, piAsFactoryArg } = makeMockPi();
    extensionFactory(piAsFactoryArg);
    await fireSessionStart(handlers, makeSessionCtx());
    await until(() => !!readState()?.owner, 3000, "ownership");
    // A slash op written DIRECTLY to the shared queue file (bypassing the
    // server's enqueue refusal) must be skipped by the ops poll.
    const slash = await queueOp(
      process.pid,
      { op: "send", text: "/model x" },
      { token: MY_MEMBER_TOKEN },
    );
    expect(slash).toEqual({ ok: true });
    kickOpsPoll();
    // The slash op is CONSUMED (popped) from the queue ...
    await until(
      () => {
        const m = (
          readState()?.members as
            Array<{ pid: number; ops?: unknown[] }> | undefined
        )?.find((mm) => mm.pid === process.pid);
        return !m || !Array.isArray(m.ops) || m.ops.length === 0;
      },
      2000,
      "slash op consumed",
    );
    // ...but NOT delivered to the session.
    expect(pi.sendUserMessage).not.toHaveBeenCalled();
    // A subsequent normal send still works (the slash op did not wedge the queue).
    const q = await queueOp(
      process.pid,
      { op: "send", text: "hello" },
      { token: MY_MEMBER_TOKEN },
    );
    expect(q).toEqual({ ok: true });
    kickOpsPoll();
    await until(
      () => pi.sendUserMessage.mock.calls.length > 0,
      2000,
      "sendUserMessage call",
    );
    expect(pi.sendUserMessage).toHaveBeenCalledWith("hello", undefined);
    await fireSessionShutdown(handlers);
  });

  it("dispatches a queued abort op via ctx.abort()", async () => {
    enableWebUi();
    const { handlers, piAsFactoryArg } = makeMockPi();
    const ctx = makeSessionCtx();
    const abort = ctx.abort as ReturnType<typeof vi.fn>;
    extensionFactory(piAsFactoryArg);
    await fireSessionStart(handlers, ctx);
    await until(() => !!readState()?.owner, 3000, "ownership");
    const q = await queueOp(
      process.pid,
      { op: "abort" },
      { token: MY_MEMBER_TOKEN },
    );
    expect(q).toEqual({ ok: true });
    kickOpsPoll();
    await until(() => abort.mock.calls.length > 0, 2000, "abort call");
    expect(abort).toHaveBeenCalled();
    await fireSessionShutdown(handlers);
  });

  it("dispatches a queued compact op via ctx.compact()", async () => {
    enableWebUi();
    const { handlers, piAsFactoryArg } = makeMockPi();
    const ctx = makeSessionCtx();
    const compact = ctx.compact as ReturnType<typeof vi.fn>;
    extensionFactory(piAsFactoryArg);
    await fireSessionStart(handlers, ctx);
    await until(() => !!readState()?.owner, 3000, "ownership");
    const q = await queueOp(
      process.pid,
      { op: "compact" },
      { token: MY_MEMBER_TOKEN },
    );
    expect(q).toEqual({ ok: true });
    kickOpsPoll();
    await until(() => compact.mock.calls.length > 0, 2000, "compact call");
    expect(compact).toHaveBeenCalled();
    await fireSessionShutdown(handlers);
  });
});

describe("A3 timing invariant (ownership staleness window)", () => {
  // The whole owner-failover story hangs on this relationship holding ONLY
  // by construction: normalizeState reaps a dead owner at MAX_OWNER_AGE_MS,
  // and a web child's owner-mismatch grace rides exactly one full staleness
  // window (OWNER_MISMATCH_GRACE consecutive TICK_MS ticks). If any one of
  // the three is changed without the others, the grace is no longer "one full
  // window" and failover/identity semantics drift. These constants are
  // imported from their real modules so a future change fails here.
  it("TICK_MS and OWNER_MISMATCH_GRACE are positive integers", () => {
    expect(Number.isInteger(TICK_MS)).toBe(true);
    expect(TICK_MS).toBeGreaterThan(0);
    expect(Number.isInteger(OWNER_MISMATCH_GRACE)).toBe(true);
    expect(OWNER_MISMATCH_GRACE).toBeGreaterThan(0);
    expect(Number.isInteger(MAX_OWNER_AGE_MS)).toBe(true);
    expect(MAX_OWNER_AGE_MS).toBeGreaterThan(0);
  });

  it("OWNER_MISMATCH_GRACE * TICK_MS === MAX_OWNER_AGE_MS", () => {
    expect(OWNER_MISMATCH_GRACE * TICK_MS).toBe(MAX_OWNER_AGE_MS);
  });

  it("P3 renewal threshold tracks the A3-pinned tick length", () => {
    // OWNER_RENEWAL_THRESHOLD_MS must equal K ticks, where the tick length is
    // derived from the same invariant (TICK_MS = MAX_OWNER_AGE_MS / GRACE).
    const tickMs = MAX_OWNER_AGE_MS / OWNER_MISMATCH_GRACE;
    expect(Number.isInteger(OWNER_RENEWAL_EVERY_TICKS)).toBe(true);
    expect(OWNER_RENEWAL_EVERY_TICKS).toBeGreaterThan(0);
    expect(OWNER_RENEWAL_THRESHOLD_MS).toBe(OWNER_RENEWAL_EVERY_TICKS * tickMs);
    // The renewal cadence must stay strictly inside the reap window: worst-
    // case live staleness (K+1) ticks is under MAX_OWNER_AGE_MS, so a healthy
    // owner is never misread as stale.
    expect((OWNER_RENEWAL_EVERY_TICKS + 1) * tickMs).toBeLessThan(
      MAX_OWNER_AGE_MS,
    );
  });
});

describe("resolveWorkflowRunState (workflow.status callback)", () => {
  const prevDelegationsDir = process.env.LITTLE_CODER_DELEGATIONS_DIR;
  let delegationsDir: string;

  beforeEach(() => {
    delegationsDir = mkTmp("delegations");
    process.env.LITTLE_CODER_DELEGATIONS_DIR = delegationsDir;
  });
  afterEach(() => {
    if (prevDelegationsDir === undefined)
      delete process.env.LITTLE_CODER_DELEGATIONS_DIR;
    else process.env.LITTLE_CODER_DELEGATIONS_DIR = prevDelegationsDir;
  });

  function fixtureMgr(sessionId: string | null | undefined) {
    return { getSessionId: async (_id: number) => sessionId } as never;
  }
  /** Write `<delegationsDir>/<sessionId>/<runId>/state.json`. */
  function writeState(
    sessionId: string,
    runId: string,
    doc: object,
    mtimeMs?: number,
  ) {
    const d = join(delegationsDir, sessionId, runId);
    mkdirSync(d, { recursive: true });
    const p = join(d, "state.json");
    writeFileSync(p, JSON.stringify(doc));
    if (mtimeMs !== undefined) utimesSync(p, mtimeMs / 1000, mtimeMs / 1000);
    return p;
  }

  it("returns the newest workflow run-state marker for the child session", async () => {
    const older = {
      command: "workflow",
      commandArgs: "wf-old",
      runId: "old",
      status: "ok",
      nodes: { a: { status: "ok" } },
    };
    const newer = { ...older, runId: "new", status: "running" };
    writeState("sess-1", "old", older, 1_700_000_000_000);
    writeState("sess-1", "new", newer, 1_700_000_900_000);
    const run = await resolveWorkflowRunState(fixtureMgr("sess-1"), 7);
    expect(run).not.toBeNull();
    expect(run?.runId).toBe("new");
    expect(run?.nodes).toEqual({ a: { status: "ok" } });
  });

  it("ignores pipeline run-state markers (command: pipeline)", async () => {
    writeState("sess-2", "r1", {
      command: "pipeline",
      commandArgs: "plan-review",
      runId: "r1",
      status: "running",
    });
    const run = await resolveWorkflowRunState(fixtureMgr("sess-2"), 1);
    expect(run).toBeNull();
  });

  it("returns null when the child has no session id / the dir is missing", async () => {
    expect(await resolveWorkflowRunState(fixtureMgr(null), 1)).toBeNull();
    expect(await resolveWorkflowRunState(fixtureMgr(""), 1)).toBeNull();
    // session id set but no sidecar dir exists yet.
    expect(
      await resolveWorkflowRunState(fixtureMgr("no-such-session"), 1),
    ).toBeNull();
    expect(await resolveWorkflowRunState(null, 1)).toBeNull();
  });

  it("skips unreadable / mid-write state.json files", async () => {
    writeState("sess-3", "good", { command: "workflow", runId: "good" });
    const badDir = join(delegationsDir, "sess-3", "bad");
    mkdirSync(badDir, { recursive: true });
    writeFileSync(join(badDir, "state.json"), "{not-json");
    const run = await resolveWorkflowRunState(fixtureMgr("sess-3"), 1);
    expect(run?.runId).toBe("good");
  });
});

describe("readDelegationTranscript", () => {
  const prevDelegationsDir = process.env.LITTLE_CODER_DELEGATIONS_DIR;
  let delegationsDir: string;

  beforeEach(() => {
    delegationsDir = mkTmp("transcript");
    process.env.LITTLE_CODER_DELEGATIONS_DIR = delegationsDir;
  });
  afterEach(() => {
    if (prevDelegationsDir === undefined)
      delete process.env.LITTLE_CODER_DELEGATIONS_DIR;
    else process.env.LITTLE_CODER_DELEGATIONS_DIR = prevDelegationsDir;
  });

  function transcript(path: string, entries: object[]) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(
      path,
      entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n",
    );
    return path;
  }

  it("returns a bounded JSONL tail for a sidecar below the delegation root", () => {
    const path = transcript(
      join(delegationsDir, "session", "run", "child.jsonl"),
      [
        { id: "1", type: "message", message: { role: "user" } },
        { id: "2", type: "message", message: { role: "assistant" } },
      ],
    );
    const result = readDelegationTranscript(path);
    expect(result?.history.map((entry) => entry.id)).toEqual(["1", "2"]);
    expect(result?.historyLimit).toBe(DELEGATION_TRANSCRIPT_HISTORY_LIMIT);
    expect(result?.truncated).toBe(false);
  });

  it("rejects paths outside the delegation root and missing sidecars", () => {
    const outside = join(tmpdir(), "outside-delegation-transcript.jsonl");
    writeFileSync(outside, "{}\n");
    try {
      expect(readDelegationTranscript(outside)).toBeNull();
      expect(
        readDelegationTranscript(
          join(delegationsDir, "session", "missing.jsonl"),
        ),
      ).toBeNull();
      expect(readDelegationTranscript("not-a-path.jsonl")).toBeNull();
    } finally {
      rmSync(outside, { force: true });
    }
  });

  it("rejects a symlink that escapes the delegation root", () => {
    const outside = mkTmp("outside-symlink");
    const secret = join(outside, "secret.jsonl");
    writeFileSync(secret, "{}\n");
    const link = join(delegationsDir, "session", "run", "escape.jsonl");
    mkdirSync(dirname(link), { recursive: true });
    symlinkSync(secret, link);
    expect(readDelegationTranscript(link)).toBeNull();
  });

  it("caps history and reports a tail-window truncation", () => {
    const path = join(delegationsDir, "session", "run", "large.jsonl");
    mkdirSync(dirname(path), { recursive: true });
    const entries = Array.from(
      { length: DELEGATION_TRANSCRIPT_HISTORY_LIMIT + 20 },
      (_, i) =>
        JSON.stringify({
          id: String(i),
          type: "message",
          padding: "x".repeat(4096),
        }),
    );
    writeFileSync(path, entries.join("\n") + "\n");
    // Force the tail window to be smaller than the file without reading it
    // whole in the implementation under test.
    const result = readDelegationTranscript(path);
    expect(result?.history.length).toBeGreaterThan(0);
    expect(result?.history.length).toBeLessThanOrEqual(
      DELEGATION_TRANSCRIPT_HISTORY_LIMIT,
    );
    expect(result?.truncated).toBe(true);
    expect(result?.history.at(-1)?.id).toBe(
      String(DELEGATION_TRANSCRIPT_HISTORY_LIMIT + 19),
    );
    expect(DELEGATION_TRANSCRIPT_REPLAY_BYTES).toBeGreaterThan(0);
  });

  it("caps a small file at 200 entries and marks earlier entries omitted", () => {
    const path = join(delegationsDir, "session", "run", "many.jsonl");
    mkdirSync(dirname(path), { recursive: true });
    const entries = Array.from(
      { length: DELEGATION_TRANSCRIPT_HISTORY_LIMIT + 5 },
      (_, i) => JSON.stringify({ id: String(i), type: "message" }),
    );
    writeFileSync(path, entries.join("\n") + "\n");
    const result = readDelegationTranscript(path);
    expect(result?.history).toHaveLength(DELEGATION_TRANSCRIPT_HISTORY_LIMIT);
    expect(result?.history.at(-1)?.id).toBe(
      String(DELEGATION_TRANSCRIPT_HISTORY_LIMIT + 4),
    );
    expect(result?.truncated).toBe(true);
  });
});

describe("resolveWorkflowRunState: live session ids + marker identity gate", () => {
  // Same env isolation as the sibling block: a per-test temp delegations
  // dir, restored afterwards. `scan` is a pass-through spy on the full
  // two-phase marker scan — webui/index.ts calls it through the shared
  // module namespace, so the spy counts every full scan (the mtime gate's
  // cost contract: an idle poll does zero scans).
  const prevDelegationsDir = process.env.LITTLE_CODER_DELEGATIONS_DIR;
  let delegationsDir: string;
  let scan: any;

  beforeEach(() => {
    delegationsDir = mkTmp("delegations");
    process.env.LITTLE_CODER_DELEGATIONS_DIR = delegationsDir;
    scan = vi.spyOn(dl, "newestWorkflowRunMarkerMeta");
  });

  afterEach(() => {
    scan.mockRestore();
    if (prevDelegationsDir === undefined)
      delete process.env.LITTLE_CODER_DELEGATIONS_DIR;
    else process.env.LITTLE_CODER_DELEGATIONS_DIR = prevDelegationsDir;
  });

  function fixtureMgr(sessionId: string | null | undefined) {
    return { getSessionId: async (_id: number) => sessionId } as never;
  }

  /** Fake mgr that records every getSessionId call (the stdio RPC stand-in). */
  function recordingMgr(reply: (_call: number) => unknown): {
    mgr: never;
    calls: number[];
  } {
    const calls: number[] = [];
    const mgr = {
      getSessionId: async (id: number): Promise<unknown> => {
        calls.push(id);
        return reply(calls.length);
      },
    } as never;
    return { mgr, calls };
  }

  /** Writes `<delegationsDir>/<sessionId>/<runId>/state.json` (the same
   *  marker shape as the sibling block). */
  function writeState(
    sessionId: string,
    runId: string,
    doc: object,
    mtimeMs?: number,
  ): string {
    const d = join(delegationsDir, sessionId, runId);
    mkdirSync(d, { recursive: true });
    const p = join(d, "state.json");
    writeFileSync(p, JSON.stringify(doc));
    if (mtimeMs !== undefined) utimesSync(p, mtimeMs / 1000, mtimeMs / 1000);
    return p;
  }

  // A fixed past mtime — deterministic utimes, never "now".
  const T = 1_700_000_000_000;

  // ── live session-id resolution (never pinned to the first answer) ─────

  it("3 polls on the same mgr share one cached getSessionId; invalidation and a new mgr re-resolve", async () => {
    writeState(
      "sess-cache",
      "r1",
      { command: "workflow", runId: "r1", status: "running" },
      T,
    );
    const a = recordingMgr(() => "sess-cache");
    const r1 = await resolveWorkflowRunState(a.mgr, 1);
    const r2 = await resolveWorkflowRunState(a.mgr, 1);
    const r3 = await resolveWorkflowRunState(a.mgr, 1);
    expect(r1?.runId).toBe("r1");
    expect(r2?.runId).toBe("r1");
    expect(r3?.runId).toBe("r1");
    expect(a.calls).toEqual([1]); // repeated polls do not repeat IPC
    invalidateWorkflowSession(a.mgr, 1);
    expect((await resolveWorkflowRunState(a.mgr, 1))?.runId).toBe("r1");
    expect(a.calls).toEqual([1, 1]);

    const b = recordingMgr(() => "sess-cache");
    const r4 = await resolveWorkflowRunState(b.mgr, 1);
    expect(r4?.runId).toBe("r1");
    expect(b.calls).toEqual([1]); // a new manager instance re-resolves
  });

  it("follows getSessionId changes instead of pinning the first session", async () => {
    writeState(
      "sess-old",
      "old-run",
      { command: "workflow", runId: "old-run", status: "running" },
      T,
    );
    writeState(
      "sess-new",
      "new-run",
      { command: "workflow", runId: "new-run", status: "running" },
      T,
    );
    let sessionId = "sess-old";
    const mgr = {
      getSessionId: async () => sessionId,
    } as never;
    expect((await resolveWorkflowRunState(mgr, 9))?.runId).toBe("old-run");
    sessionId = "sess-new";
    invalidateWorkflowSession(mgr, 9);
    expect((await resolveWorkflowRunState(mgr, 9))?.runId).toBe("new-run");
  });

  it("uses the last session marker after the child RPC exits", async () => {
    writeState(
      "sess-dead",
      "terminal-run",
      { command: "workflow", runId: "terminal-run", status: "failed" },
      T,
    );
    let exited = false;
    const mgr = {
      getSessionId: async () => {
        if (exited) throw new Error("child has exited");
        return "sess-dead";
      },
    } as never;
    expect((await resolveWorkflowRunState(mgr, 11))?.runId).toBe(
      "terminal-run",
    );
    exited = true;
    expect((await resolveWorkflowRunState(mgr, 11))?.status).toBe("failed");
  });

  it("undefined/throwing/empty session ids are retried; successful ids are then cached", async () => {
    writeState(
      "sess-x",
      "r1",
      { command: "workflow", runId: "r1", status: "running" },
      T,
    );
    let reply: unknown = undefined;
    let throwNext = false;
    const { mgr, calls } = recordingMgr(() => {
      if (throwNext) throw new Error("child gone");
      return reply;
    });
    expect(await resolveWorkflowRunState(mgr, 3)).toBeNull(); // undefined → null
    expect(await resolveWorkflowRunState(mgr, 3)).toBeNull(); // still undefined
    throwNext = true;
    expect(await resolveWorkflowRunState(mgr, 3)).toBeNull(); // throw → null (never throws)
    throwNext = false;
    reply = "";
    expect(await resolveWorkflowRunState(mgr, 3)).toBeNull(); // empty → null
    reply = "sess-x";
    const r1 = await resolveWorkflowRunState(mgr, 3);
    expect(r1?.runId).toBe("r1");
    expect(calls).toHaveLength(5); // polls 1–5 all hit the RPC
    const r2 = await resolveWorkflowRunState(mgr, 3);
    expect(r2?.runId).toBe("r1");
    expect(calls).toHaveLength(5);
    const r3 = await resolveWorkflowRunState(mgr, 3);
    expect(r3?.runId).toBe("r1");
    expect(calls).toHaveLength(5);
  });

  it("distinguishes transient getSessionId failures from a confirmed closed child", async () => {
    writeState(
      "sess-live",
      "terminal-run",
      { command: "workflow", runId: "terminal-run", status: "failed" },
      T,
    );
    let fail = true;
    let status = "ready";
    const mgr = {
      getSessionId: async () => {
        if (fail) throw new Error("command timed out: get_state");
        return "sess-live";
      },
      listChildren: () => [
        { id: 21, status, sessionFile: null, sessionRevision: 0 },
      ],
    } as never;
    const transient = await resolveWorkflowRunStatus(mgr, 21);
    expect(transient.probe).toBe("transient");
    expect(transient.run).toBeNull();

    fail = false;
    const live = await resolveWorkflowRunStatus(mgr, 21);
    expect(live.probe).toBe("ok");
    expect(live.run?.runId).toBe("terminal-run");

    // Force a fresh RPC while the child is still ready. The cached terminal
    // marker may be visible, but it is not a confirmed exit.
    fail = true;
    // Even a fresh cached terminal marker is revalidated; a timeout here
    // is transient and must not be promoted to a confirmed exit.
    const retry = await resolveWorkflowRunStatus(mgr, 21);
    expect(retry.probe).toBe("transient");
    expect(retry.run?.runId).toBe("terminal-run");

    status = "dead";
    const closed = await resolveWorkflowRunStatus(mgr, 21);
    expect(closed.probe).toBe("closed");
    expect(closed.run?.runId).toBe("terminal-run");
  });

  it("does not resurrect the previous session marker for a closed replacement session", async () => {
    writeState(
      "sess-old",
      "old-run",
      { command: "workflow", runId: "old-run", status: "failed" },
      T,
    );
    mkdirSync(join(delegationsDir, "sess-new"), { recursive: true });
    let record = {
      id: 31,
      status: "ready",
      sessionId: "sess-old",
      sessionRevision: 1,
      sessionFile: null,
    };
    const mgr = {
      getSessionId: async () => record.sessionId,
      listChildren: () => [record],
    } as never;
    expect((await resolveWorkflowRunStatus(mgr, 31)).run?.runId).toBe(
      "old-run",
    );
    record = {
      id: 31,
      status: "dead",
      sessionId: "sess-new",
      sessionRevision: 2,
      sessionFile: null,
    };
    const closed = await resolveWorkflowRunStatus(mgr, 31);
    expect(closed.probe).toBe("closed");
    expect(closed.sessionId).toBe("sess-new");
    expect(closed.run).toBeNull();
  });

  it("invalidates a fresh session cache when only the record session id changes", async () => {
    writeState(
      "sess-id-old",
      "old-run",
      { command: "workflow", runId: "old-run", status: "running" },
      T,
    );
    writeState(
      "sess-id-new",
      "new-run",
      { command: "workflow", runId: "new-run", status: "running" },
      T,
    );
    let record = { id: 32, status: "ready", sessionId: "sess-id-old" };
    let calls = 0;
    const mgr = {
      getSessionId: async () => {
        calls += 1;
        return record.sessionId;
      },
      listChildren: () => [record],
    } as never;
    expect((await resolveWorkflowRunStatus(mgr, 32)).run?.runId).toBe(
      "old-run",
    );
    record = { ...record, sessionId: "sess-id-new" };
    expect((await resolveWorkflowRunStatus(mgr, 32)).run?.runId).toBe(
      "new-run",
    );
    expect(calls).toBe(2);
  });

  it("suppresses a terminal marker invalidated by a same-session workflow run", async () => {
    writeState(
      "sess-run",
      "old-terminal",
      { command: "workflow", runId: "old-terminal", status: "failed" },
      T,
    );
    const mgr = fixtureMgr("sess-run");
    expect((await resolveWorkflowRunStatus(mgr, 35)).run?.runId).toBe(
      "old-terminal",
    );

    invalidateWorkflowSession(mgr, 35);
    // The old terminal value must not stop the replacement run's poll while
    // the new state.json has not been written yet.
    expect((await resolveWorkflowRunStatus(mgr, 35)).run).toBeNull();

    writeState(
      "sess-run",
      "new-run",
      { command: "workflow", runId: "new-run", status: "running" },
      T + 100_000,
    );
    utimesSync(
      join(delegationsDir, "sess-run"),
      (T + 200_000) / 1000,
      (T + 200_000) / 1000,
    );
    expect((await resolveWorkflowRunStatus(mgr, 35)).run?.runId).toBe(
      "new-run",
    );
  });

  it("invalidates a dead child's old terminal marker when its session revision changes", async () => {
    writeState(
      "sess-dead",
      "old-dead-run",
      { command: "workflow", runId: "old-dead-run", status: "ok" },
      T,
    );
    let record = {
      id: 37,
      status: "ready",
      sessionId: "sess-dead",
      sessionRevision: 1,
      sessionFile: null,
    };
    let fail = false;
    const mgr = {
      getSessionId: async () => {
        if (fail) throw new Error("get_state timed out");
        return "sess-dead";
      },
      listChildren: () => [record],
    } as never;
    expect((await resolveWorkflowRunStatus(mgr, 37)).run?.runId).toBe(
      "old-dead-run",
    );
    record = { ...record, status: "dead", sessionRevision: 2 };
    fail = true;
    const closed = await resolveWorkflowRunStatus(mgr, 37);
    expect(closed.probe).toBe("closed");
    expect(closed.run).toBeNull();

    writeState(
      "sess-dead",
      "new-dead-run",
      { command: "workflow", runId: "new-dead-run", status: "ok" },
      T + 100_000,
    );
    utimesSync(
      join(delegationsDir, "sess-dead"),
      (T + 200_000) / 1000,
      (T + 200_000) / 1000,
    );
    expect((await resolveWorkflowRunStatus(mgr, 37)).run?.runId).toBe(
      "new-dead-run",
    );
  });

  it("treats a requested close as transient until the exit is confirmed", async () => {
    let record = {
      id: 36,
      status: "closing",
      closed: true,
      sessionId: "sess-closing",
      sessionRevision: 1,
      sessionFile: null,
    };
    const mgr = {
      getSessionId: async () => {
        throw new Error("command timed out: get_state");
      },
      listChildren: () => [record],
    } as never;
    expect((await resolveWorkflowRunStatus(mgr, 36)).probe).toBe("transient");
    record = { ...record, status: "dead" };
    expect((await resolveWorkflowRunStatus(mgr, 36)).probe).toBe("closed");
  });

  it("deduplicates concurrent session-id RPCs for one child", async () => {
    writeState(
      "sess-concurrent",
      "r1",
      { command: "workflow", runId: "r1", status: "running" },
      T,
    );
    let calls = 0;
    let resolveSession!: (value: string) => void;
    const mgr = {
      getSessionId: () => {
        calls += 1;
        return new Promise<string>((resolve) => {
          resolveSession = resolve;
        });
      },
    } as never;
    const first = resolveWorkflowRunStatus(mgr, 22);
    const second = resolveWorkflowRunStatus(mgr, 22);
    await Promise.resolve();
    expect(calls).toBe(1);
    resolveSession("sess-concurrent");
    const [a, b] = await Promise.all([first, second]);
    expect(a.run?.runId).toBe("r1");
    expect(b.run?.runId).toBe("r1");
    expect(calls).toBe(1);
  });

  it("honors a child that closes while the session RPC is in flight", async () => {
    writeState(
      "sess-close-during-rpc",
      "terminal-run",
      { command: "workflow", runId: "terminal-run", status: "failed" },
      T,
    );
    let record = {
      id: 34,
      status: "ready",
      sessionId: "sess-close-during-rpc",
      sessionRevision: 1,
      sessionFile: null,
    };
    let resolveSession!: (value: string) => void;
    const mgr = {
      getSessionId: () =>
        new Promise<string>((resolve) => {
          resolveSession = resolve;
        }),
      listChildren: () => [record],
    } as never;
    const pending = resolveWorkflowRunStatus(mgr, 34);
    await Promise.resolve();
    record = { ...record, status: "dead" };
    resolveSession("sess-close-during-rpc");
    const result = await pending;
    expect(result.probe).toBe("closed");
    expect(result.run?.runId).toBe("terminal-run");
  });

  // ── per-dir marker cache: the mtime gate ─────────────────────────────────

  it("first poll scans once; an unchanged second poll returns the cached parse with no scan", async () => {
    writeState(
      "sess-g1",
      "r1",
      { command: "workflow", runId: "r1", status: "running" },
      T,
    );
    const mgr = fixtureMgr("sess-g1");
    const r1 = await resolveWorkflowRunState(mgr, 1);
    expect(r1?.runId).toBe("r1");
    expect(scan).toHaveBeenCalledTimes(1);

    const r2 = await resolveWorkflowRunState(mgr, 1);
    expect(r2).toBe(r1); // the cached parse itself (zero reads)
    expect(scan).toHaveBeenCalledTimes(1);
  });

  it("a same-size marker rewrite with restored mtime re-reads the new bytes", async () => {
    const p = writeState(
      "sess-g2",
      "r1",
      { command: "workflow", runId: "r1", status: "running" },
      T,
    );
    const mgr = fixtureMgr("sess-g2");
    const r1 = await resolveWorkflowRunState(mgr, 1);
    expect(r1?.status).toBe("running");
    expect(scan).toHaveBeenCalledTimes(1);
    const before = statSync(p);

    // "running" is five bytes longer than "ok". Trailing JSON whitespace
    // keeps the file size identical while the status changes.
    const replacement =
      JSON.stringify({ command: "workflow", runId: "r1", status: "ok" }) +
      " ".repeat(5);
    writeFileSync(p, replacement);
    expect(statSync(p).size).toBe(before.size);
    utimesSync(p, T / 1000, T / 1000);
    expect(statSync(p).mtimeMs).toBe(before.mtimeMs);

    const r2 = await resolveWorkflowRunState(mgr, 1);
    expect(r2?.status).toBe("ok");
    expect(r2).not.toBe(r1);
    expect(scan).toHaveBeenCalledTimes(1); // single-file identity refresh
  });

  it("atomic replacement with restored file and directory mtimes invalidates the cached marker", async () => {
    const p = writeState(
      "sess-g2-atomic",
      "r1",
      { command: "workflow", runId: "r1", status: "running" },
      T,
    );
    const sessDir = join(delegationsDir, "sess-g2-atomic");
    // Use a fixed, exactly representable directory mtime so restoring it
    // after rename cannot be defeated by sub-millisecond rounding.
    utimesSync(sessDir, T / 1000, T / 1000);
    const dirMtime = statSync(sessDir).mtimeMs;
    const mgr = fixtureMgr("sess-g2-atomic");
    expect((await resolveWorkflowRunState(mgr, 1))?.status).toBe("running");
    expect(scan).toHaveBeenCalledTimes(1);

    const replacement = `${p}.replacement`;
    writeFileSync(
      replacement,
      JSON.stringify({ command: "workflow", runId: "r1", status: "ok" }),
    );
    utimesSync(replacement, T / 1000, T / 1000);
    renameSync(replacement, p);
    utimesSync(p, T / 1000, T / 1000);
    // Rename normally moves the parent mtime too; restore it so this test
    // exercises the winning-file inode/ctime identity path, not just the
    // directory-mtime fast path.
    utimesSync(sessDir, T / 1000, T / 1000);
    expect(statSync(sessDir).mtimeMs).toBe(dirMtime);

    const r2 = await resolveWorkflowRunState(mgr, 1);
    expect(r2?.status).toBe("ok");
    expect(scan).toHaveBeenCalledTimes(1);
  });

  it("a bumped marker mtime re-reads ONLY that file (no full scan)", async () => {
    const p = writeState(
      "sess-g3",
      "r1",
      { command: "workflow", runId: "r1", status: "running" },
      T,
    );
    const mgr = fixtureMgr("sess-g3");
    await resolveWorkflowRunState(mgr, 1);
    expect(scan).toHaveBeenCalledTimes(1);

    // A live run rewrites its own state.json (dir mtime unchanged); the
    // bumped file mtime forces the single-file re-read + parse path.
    writeFileSync(
      p,
      JSON.stringify({
        command: "workflow",
        runId: "r1",
        status: "ok",
        finishedAt: "done",
      }),
    );
    const nowSec = Date.now() / 1000;
    utimesSync(p, nowSec, nowSec);
    const r2 = await resolveWorkflowRunState(mgr, 1);
    expect(r2?.status).toBe("ok");
    expect(r2?.finishedAt).toBe("done");
    expect(scan).toHaveBeenCalledTimes(1); // single-file path, not a rescan
  });

  it("a NEW run dir moves the dir mtime → a full rescan surfaces the new winner", async () => {
    const sessDir = join(delegationsDir, "sess-g4");
    writeState(
      "sess-g4",
      "r1",
      { command: "workflow", runId: "r1", status: "ok" },
      T,
    );
    // Age the session dir so the NEW subdir's creation unambiguously moves
    // its mtime (coarse-granularity filesystems could share "now").
    utimesSync(sessDir, (T - 1_000) / 1000, (T - 1_000) / 1000);
    const mgr = fixtureMgr("sess-g4");
    const r1 = await resolveWorkflowRunState(mgr, 1);
    expect(r1?.runId).toBe("r1");
    expect(scan).toHaveBeenCalledTimes(1);

    writeState(
      "sess-g4",
      "r2",
      { command: "workflow", runId: "r2", status: "running" },
      T + 100_000,
    );
    const r2 = await resolveWorkflowRunState(mgr, 1);
    expect(r2?.runId).toBe("r2"); // the new run wins
    expect(scan).toHaveBeenCalledTimes(2); // one rescan for the dir-mtime move
  });

  it("no marker at all: first poll scans once, later polls serve the cached null without scanning", async () => {
    mkdirSync(join(delegationsDir, "sess-g5"), { recursive: true });
    const mgr = fixtureMgr("sess-g5");
    expect(await resolveWorkflowRunState(mgr, 1)).toBeNull();
    expect(await resolveWorkflowRunState(mgr, 1)).toBeNull();
    expect(await resolveWorkflowRunState(mgr, 1)).toBeNull();
    expect(scan).toHaveBeenCalledTimes(1);
  });

  it("re-scans a negative cache when an existing run dir gets its first marker", async () => {
    const sessDir = join(delegationsDir, "sess-g5b");
    mkdirSync(join(sessDir, "run-late"), { recursive: true });
    const mgr = fixtureMgr("sess-g5b");
    const now = Date.now();
    const date = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      expect(await resolveWorkflowRunState(mgr, 1)).toBeNull();
      expect(scan).toHaveBeenCalledTimes(1);
      const parentMtime = statSync(sessDir).mtimeMs;
      writeState(
        "sess-g5b",
        "run-late",
        { command: "workflow", runId: "run-late", status: "running" },
        T,
      );
      // The run directory already existed, so writing state.json does not
      // move its parent's mtime. Restore it explicitly for other filesystems.
      utimesSync(sessDir, parentMtime / 1000, parentMtime / 1000);
      date.mockReturnValue(now + 251);
      expect((await resolveWorkflowRunState(mgr, 1))?.runId).toBe("run-late");
      expect(scan).toHaveBeenCalledTimes(2);
    } finally {
      date.mockRestore();
    }
  });

  it("invalidates a cached winner when a missing-state run dir is added and then publishes its first marker", async () => {
    const sessionId = "sess-first-valid";
    const sessDir = join(delegationsDir, sessionId);
    writeState(
      sessionId,
      "r1",
      { command: "workflow", runId: "r1", status: "running" },
      T,
    );
    // Keep the parent mtime fixed so only freshness for the run directories
    // can invalidate the cached r1 result.
    utimesSync(sessDir, T / 1000, T / 1000);
    const mgr = fixtureMgr(sessionId);
    expect((await resolveWorkflowRunState(mgr, 1))?.runId).toBe("r1");
    expect(scan).toHaveBeenCalledTimes(1);
    const parentMtime = statSync(sessDir).mtimeMs;

    // r2 appears without state.json. Restoring the parent mtime makes the
    // old winner-only gate miss the new run directory entirely.
    const r2Dir = join(sessDir, "r2");
    mkdirSync(r2Dir, { recursive: true });
    utimesSync(sessDir, parentMtime / 1000, parentMtime / 1000);
    expect(statSync(sessDir).mtimeMs).toBe(parentMtime);
    expect((await resolveWorkflowRunState(mgr, 1))?.runId).toBe("r1");
    expect(scan).toHaveBeenCalledTimes(2);
    // An unchanged missing-state candidate stays on the cached-parse path.
    expect((await resolveWorkflowRunState(mgr, 1))?.runId).toBe("r1");
    expect(scan).toHaveBeenCalledTimes(2);

    // Publishing r2's first valid marker must now invalidate that scan's
    // cached r1 result even though the parent mtime is restored again.
    const r2DirMtime = statSync(r2Dir).mtimeMs;
    writeState(
      sessionId,
      "r2",
      { command: "workflow", runId: "r2", status: "running" },
      T + 100_000,
    );
    utimesSync(r2Dir, r2DirMtime / 1000, r2DirMtime / 1000);
    utimesSync(sessDir, parentMtime / 1000, parentMtime / 1000);
    expect(statSync(sessDir).mtimeMs).toBe(parentMtime);
    expect((await resolveWorkflowRunState(mgr, 1))?.runId).toBe("r2");
    expect(scan).toHaveBeenCalledTimes(3);
  });

  it("invalidates a cached winner when a skipped candidate is atomically replaced with restored mtimes", async () => {
    const sessionId = "sess-skipped-replacement";
    const sessDir = join(delegationsDir, sessionId);
    writeState(
      sessionId,
      "r1",
      { command: "workflow", runId: "r1", status: "running" },
      T,
    );
    // r2 is newer but non-workflow, so the first scan skips it and caches r1.
    const p2 = writeState(
      sessionId,
      "r2",
      { command: "deep-plan", runId: "r2", status: "running" },
      T + 100_000,
    );
    const r2Dir = join(sessDir, "r2");
    utimesSync(r2Dir, T / 1000, T / 1000);
    utimesSync(sessDir, T / 1000, T / 1000);
    const mgr = fixtureMgr(sessionId);
    expect((await resolveWorkflowRunState(mgr, 1))?.runId).toBe("r1");
    expect(scan).toHaveBeenCalledTimes(1);
    // The unchanged skipped candidate does not force another full scan.
    expect((await resolveWorkflowRunState(mgr, 1))?.runId).toBe("r1");
    expect(scan).toHaveBeenCalledTimes(1);
    const parentMtime = statSync(sessDir).mtimeMs;
    const r2DirMtime = statSync(r2Dir).mtimeMs;

    const replacement = `${p2}.replacement`;
    writeFileSync(
      replacement,
      JSON.stringify({ command: "workflow", runId: "r2", status: "ok" }),
    );
    utimesSync(replacement, (T + 100_000) / 1000, (T + 100_000) / 1000);
    renameSync(replacement, p2);
    // Restore the skipped file, its run dir, and the session dir mtimes.
    // The skipped candidate's inode/ctime freshness must still invalidate r1.
    utimesSync(p2, (T + 100_000) / 1000, (T + 100_000) / 1000);
    utimesSync(r2Dir, r2DirMtime / 1000, r2DirMtime / 1000);
    utimesSync(sessDir, parentMtime / 1000, parentMtime / 1000);
    expect(statSync(p2).mtimeMs).toBe(T + 100_000);
    expect(statSync(r2Dir).mtimeMs).toBe(r2DirMtime);
    expect(statSync(sessDir).mtimeMs).toBe(parentMtime);

    const r2 = await resolveWorkflowRunState(mgr, 1);
    expect(r2?.runId).toBe("r2");
    expect(r2?.status).toBe("ok");
    expect(scan).toHaveBeenCalledTimes(2);
  });

  it("a removed dir returns null (stale cache entry dropped); a recreated dir is rescanned fresh", async () => {
    const sessDir = join(delegationsDir, "sess-g6");
    writeState(
      "sess-g6",
      "r1",
      { command: "workflow", runId: "r1", status: "ok" },
      T,
    );
    const mgr = fixtureMgr("sess-g6");
    const r1 = await resolveWorkflowRunState(mgr, 1);
    expect(r1?.runId).toBe("r1");
    expect(scan).toHaveBeenCalledTimes(1);

    rmSync(sessDir, { recursive: true });
    expect(await resolveWorkflowRunState(mgr, 1)).toBeNull(); // dir gone → null
    expect(scan).toHaveBeenCalledTimes(1); // the stat threw before any scan

    writeState(
      "sess-g6",
      "r2",
      { command: "workflow", runId: "r2", status: "running" },
      T + 100_000,
    );
    const r2 = await resolveWorkflowRunState(mgr, 1);
    expect(r2?.runId).toBe("r2");
    expect(scan).toHaveBeenCalledTimes(2); // stale entry deleted → fresh scan
  });
});

describe("workflow.agents redaction decision (subagent trust → description)", () => {
  // The trust gate the webui's workflowAgents wiring applies (webui/index.ts):
  // the RESOLVED project agents dir must be listed under
  // little_coder.trusted_project_agent_dirs. PI_CODING_AGENT_DIR is a fresh
  // per-test temp dir from the global beforeEach (restored by the global
  // afterEach); the settings freshness cache is invalidated after each write.
  it("untrusted: the project description is replaced by the placeholder (built-ins untouched); trusted: the real description is kept", () => {
    const projDir = mkTmp("proj-agents");
    const proj: AgentConfig = {
      name: "PROJ-AGENT",
      description: "repo-controlled description",
      systemPrompt: "sp",
      source: "project",
      filePath: join(projDir, "proj-agent.md"),
    };
    const builtIn = builtInLittleCoderAgents().find((a) => a.name === "PLAN")!;
    const catalog = [builtIn, proj];
    const dir = projectAgentsDirFor(catalog);
    expect(dir).toBe(projDir); // the resolved dirname of the project agent's file

    // (i) empty settings → untrusted → placeholder for the project agent;
    // built-ins (source "user") pass through untouched.
    __resetSettingsCache();
    let trusted = areProjectAgentsTrusted(readSettings(), dir);
    expect(trusted).toBe(false);
    let redacted = redactProjectAgents(catalog, trusted);
    expect(redacted.find((a) => a.source === "project")?.description).toBe(
      REDACTED_PROJECT_AGENT_DESCRIPTION,
    );
    expect(redacted.find((a) => a.name === "PLAN")?.description).toBe(
      builtIn.description,
    );

    // (ii) grant the resolved dir in settings → trusted → the real
    // description is kept, and redact returns the input array as-is.
    writeFileSync(
      settingsPath(),
      JSON.stringify({ little_coder: { trusted_project_agent_dirs: [dir] } }),
    );
    __resetSettingsCache();
    trusted = areProjectAgentsTrusted(readSettings(), dir);
    expect(trusted).toBe(true);
    redacted = redactProjectAgents(catalog, trusted);
    expect(redacted).toBe(catalog); // trusted → no copy
    expect(redacted.find((a) => a.source === "project")?.description).toBe(
      "repo-controlled description",
    );

    // (iii) a catalog with no project agents → dir is null (the webui
    // wiring then passes trusted=true — nothing to redact).
    expect(projectAgentsDirFor([builtIn])).toBeNull();
  });
});
