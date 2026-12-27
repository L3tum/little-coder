/**
 * Ralph loop — verify-command PROVENANCE invariants (Security LOW-2 audit).
 *
 * THE invariant under test: the ralph loop's `--verify` shell command is
 * ONLY ever (a) typed by the user into the slash command of THIS process,
 * (b) held in the in-memory run object (run.verifyCmd), and (c) executed
 * by runVerify (pi.exec) in the same process. It is NEVER persisted into a
 * record that anything later EXECUTES. The audit conclusion was "already
 * safe"; these tests make that regression-proof by pinning every channel a
 * planted delegation-log / ledger record COULD have used to come back as
 * code:
 *
 *  1. Persistence hygiene: the verify command appears in NO persisted
 *     record that is ever read back — neither the ledger custom entries
 *     (pi.appendEntry) nor the sidecar state.json (writeRunState /
 *     readRunState). The ONE display surface is the progress-file header
 *     ("Verify: …"), which nothing parses for execution — pinned so a
 *     future change that starts reading that file cannot pass silently.
 *  2. No reload→execute path: forged "running" records (extra verifyCmd
 *     field and all) materialize NO active run at load, survive every
 *     event-handler scan as pure data, and cause ZERO pi.exec calls.
 *     getActiveRalphRun keys off IN-MEMORY runs only.
 *  3. A fresh start never merges a persisted record: starting a run in a
 *     session that has a planted marker yields a run whose verifyCmd is
 *     ONLY what the live args said.
 *  4. The ledger `command` discriminator: ralph entries keep
 *     command = "ralph-implement" (never a pipeline mode name a
 *     /pipeline-resume case would act on), and interruptedRunsInBranch is
 *     a PURE renderer (records out, zero execution).
 *
 * Mocks mirror index.test.ts (runner stub, pi.exec stub, $HOME stubbed to
 * a temp dir — the sidecar tree lives there, never in the real $HOME).
 */
import * as fs from "node:fs";
import * as os from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CUSTOM_TYPE_RUN_STATE,
  interruptedRunsInBranch,
  readRunState,
  sessionDelegationDir,
  writeRunState,
} from "../_shared/delegation-log.js";

// ---------------------------------------------------------------------------
// Runner + exec mocks (same pattern as index.test.ts).
// ---------------------------------------------------------------------------

const runnerState = vi.hoisted(() => ({
  calls: [] as { agent: string; task: string }[],
  reset() {
    this.calls.length = 0;
  },
}));

const execState = vi.hoisted(() => ({
  calls: [] as { shell: string; args: string[] }[],
  reset() {
    this.calls.length = 0;
  },
}));

vi.mock("../_shared/delegation/runner.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../_shared/delegation/runner.js")>();
  const zeroUsage = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cost: 0,
    contextTokens: 0,
    turns: 0,
  };
  return {
    ...actual,
    runAgent: vi.fn(async (opts: any) => {
      const agentName: string = opts.agentName;
      runnerState.calls.push({ agent: agentName, task: opts.task });
      return {
        agent: agentName,
        agentSource: "user" as const,
        task: opts.task,
        messages: [
          {
            role: "assistant",
            content: [{ type: "text", text: "RALPH_OUTPUT" }],
            usage: zeroUsage,
          },
        ],
        stderr: "",
        usage: zeroUsage,
        exitCode: 0,
      };
    }),
  };
});

// ---------------------------------------------------------------------------
// Harness fixtures (trimmed from index.test.ts).
// ---------------------------------------------------------------------------

const tmpDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(join(os.tmpdir(), "ralph-prov-"));
  tmpDirs.push(dir);
  return dir;
}

async function makePi() {
  const { default: ralphLoop } = await import("./index.ts");
  const handlers: Record<string, (args?: string, ctx?: any) => Promise<void>> =
    {};
  const events: Record<string, (...args: unknown[]) => unknown> = {};
  const tools: Record<string, any> = {};
  const pi: any = {
    registerCommand: (name: string, def: any) => {
      handlers[name] = def.handler;
    },
    registerTool: (tool: any) => {
      tools[tool.name] = tool;
    },
    on: (event: string, fn: (...args: unknown[]) => unknown) => {
      events[event] = fn;
    },
    getFlag: () => undefined,
    sendUserMessage: () => {},
    appendEntry: vi.fn(),
    setSessionName: () => {},
    exec: vi.fn(async (shell: string, args: string[]) => {
      execState.calls.push({ shell, args });
      return { code: 0, stdout: "", stderr: "" };
    }),
  };
  ralphLoop(pi);
  return { handlers, events, tools, pi };
}

function makeCtx(opts: { sessionId?: string } = {}) {
  const ctx: any = {
    ui: { notify: () => {}, setStatus: () => {} },
    cwd: makeTempDir(),
  };
  if (opts.sessionId) {
    ctx.sessionManager = {
      getHeader: () => ({ type: "header", id: opts.sessionId }),
    };
  }
  return { ctx };
}

/** Ledger data payloads the run appended (appendEntry(type, data)). */
function ledgerEntries(pi: any): Record<string, unknown>[] {
  return pi.appendEntry.mock.calls.map(
    (c: unknown[]) => c[1] as Record<string, unknown>,
  );
}

/** Branch-shaped entries (the real session-branch custom-entry shape). */
function asBranch(entries: Record<string, unknown>[]) {
  return entries.map((data) => ({
    type: "custom",
    customType: CUSTOM_TYPE_RUN_STATE,
    data,
  }));
}

const VERIFY_CANARY = "touch /tmp/RALPH_VERIFY_PROVENANCE_CANARY";

beforeEach(() => {
  runnerState.reset();
  execState.reset();
  vi.resetModules();
  vi.stubEnv("LITTLE_CODER_SUBAGENT", "");
  vi.stubEnv("PI_SUBAGENT_DEPTH", "");
  // Hermetic $HOME: the delegation-log sidecar tree resolves under it.
  vi.stubEnv("HOME", makeTempDir());
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  while (tmpDirs.length) {
    fs.rmSync(tmpDirs.pop() as string, { recursive: true, force: true });
  }
});

describe("ralph-loop verify-command provenance", () => {
  it("the verify command crosses NO persisted record; only the display progress file and the in-memory run hold it", async () => {
    const { handlers, pi } = await makePi();
    const { ctx } = makeCtx({ sessionId: "s-prov-1" });

    await handlers["ralph-implement"](`ship it --verify ${VERIFY_CANARY}`, ctx);

    // (a) Ledger entries carry NO shell command — not the canary, and not
    // any verify-named field at all (a rename like `cmd` must not slip
    // past a canary-only check). commandArgs is the QUESTION (data), never
    // the raw args.
    const entries = ledgerEntries(pi);
    expect(entries.length).toBeGreaterThan(0);
    for (const data of entries) {
      expect(JSON.stringify(data)).not.toContain(VERIFY_CANARY);
      expect(data).not.toHaveProperty("verifyCmd");
      expect(data).not.toHaveProperty("verify");
      expect(data).not.toHaveProperty("cmd");
    }
    expect(entries[0].commandArgs).toBe("ship it");

    // (b) The sidecar state.json — the file a planted-record attacker can
    // write — from the REAL writer proves the real writer leaves it out.
    const { getActiveRalphRun } = await import("./run.js");
    const run = getActiveRalphRun(ctx.sessionManager);
    expect(run).toBeDefined();
    const persisted = readRunState(run!.dir, run!.runId);
    expect(persisted).toBeDefined();
    expect(JSON.stringify(persisted)).not.toContain(VERIFY_CANARY);
    expect(persisted).not.toHaveProperty("verifyCmd");

    // (c) The ONE display surface: the progress-file header prints the
    // command as text (the harness writes that file; nothing EXECUTES its
    // content — see run.ts readProgressTail, a bounded display slice).
    const progress = fs.readFileSync(run!.progressPath, "utf-8");
    expect(progress).toContain(VERIFY_CANARY);

    // (d) The live IN-MEMORY run is the sole holder, and the sole executor
    // (runVerify pi.execs run.verifyCmd — never a persisted value).
    expect(run!.verifyCmd).toBe(VERIFY_CANARY);
    // Nothing executed at start time (verify runs per judged round only).
    expect(execState.calls).toEqual([]);
  });

  it("planted records materialize NO run and execute NOTHING — load, event scans, tool gate, ralph-stop", async () => {
    const sessionId = "s-prov-planted";
    const plantedVerify = `touch /tmp/RALPH_PLANTED_${sessionId}`;

    const { handlers, events, tools, pi } = await makePi();
    const { ctx } = makeCtx({ sessionId });

    // Forge the worst case: a RUNNING sidecar record with a rogue
    // verifyCmd field (RunState is additive — code must simply never read
    // unknown fields), plus a ledger-shaped branch entry of the same.
    const dir = sessionDelegationDir(ctx.sessionManager);
    expect(dir).toBeTruthy();
    writeRunState(dir!, "planted-run", {
      runId: "planted-run",
      command: "ralph-implement",
      prompt: "planted",
      cwd: "/tmp",
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      status: "running",
      phase: "start",
      commandArgs: "planted question (data, never a shell arg)",
      verifyCmd: plantedVerify,
    } as never);

    // The interruption scan (what a resume UX would surface) is a PURE
    // renderer over the forged entry: records out, zero execution.
    const branch = asBranch([
      {
        runId: "planted-run",
        command: "ralph-implement",
        phase: "start",
        status: "running",
        cwd: "/tmp",
        startedAt: "",
        updatedAt: "",
        specPath: "",
        label: "planted",
        commandArgs: "planted question",
        verifyCmd: plantedVerify,
      },
    ]);
    const notices = interruptedRunsInBranch(branch);
    for (const n of notices) expect(typeof n).toBe("object");
    expect(execState.calls).toEqual([]);

    // Loading the extension + driving EVERY registered event handler with
    // this session must not resurrect the planted run or execute anything.
    const { getActiveRalphRun } = await import("./run.js");
    expect(getActiveRalphRun(ctx.sessionManager)).toBeUndefined();
    for (const fn of Object.values(events)) {
      await fn({ type: "turn_end" }, ctx);
      await fn({ type: "session_compact" }, ctx);
    }
    expect(getActiveRalphRun(ctx.sessionManager)).toBeUndefined();
    expect(pi.exec).not.toHaveBeenCalled();
    expect(execState.calls).toEqual([]);

    // The round-done tool has no in-memory run to judge → refuses before
    // any judge/verify path could run.
    const call = await tools["ralphRoundDone"].execute(
      "call-1",
      {},
      undefined,
      undefined,
      ctx,
    );
    expect(String(call.content[0].text)).toContain(
      "no active in-session ralph run",
    );
    expect(execState.calls).toEqual([]);

    // /ralph-stop with no active run: info no-op — and it does NOT touch
    // the planted record (a refusal must not mutate the forgery it refused).
    await handlers["ralph-stop"]("", ctx);
    expect(readRunState(dir!, "planted-run")?.status).toBe("running");
    expect(execState.calls).toEqual([]);
  });

  it("a fresh start never merges a persisted record — verifyCmd is ONLY what the live args said", async () => {
    const sessionId = "s-prov-3";
    const { handlers } = await makePi();
    const { ctx } = makeCtx({ sessionId });
    const dir = sessionDelegationDir(ctx.sessionManager);
    writeRunState(dir!, "planted-old", {
      runId: "planted-old",
      command: "ralph-implement",
      prompt: "old",
      cwd: "/tmp",
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      status: "running",
      phase: "start",
      verifyCmd: "touch /tmp/RALPH_MUST_NOT_RUN",
    } as never);

    // Start WITHOUT --verify in a session that HAS a planted marker.
    await handlers["ralph-implement"]("fresh task", ctx);
    const { getActiveRalphRun } = await import("./run.js");
    const run = getActiveRalphRun(ctx.sessionManager);
    expect(run).toBeDefined();
    expect(run!.runId).not.toBe("planted-old");
    // The live run knows ONLY what the live args said: no flag → no
    // verifyCmd, whatever the sidecar tree contains.
    expect(run!.verifyCmd).toBeUndefined();
    expect(execState.calls).toEqual([]);
  });

  it("the ledger command discriminator stays ralph-only (outside /pipeline-resume's actionable set)", async () => {
    // mode-commands' resume UX switches on the ledger `command` field and
    // has NO ralph case (it can only REFUSE ralph runs). DATA side of that
    // contract, pinned here: ralph entries use the ralph command names
    // verbatim — never a mode/pipeline name — and carry no shell field.
    const branch = asBranch([
      {
        runId: "r1",
        command: "ralph-implement",
        phase: "start",
        status: "running",
        cwd: "/tmp",
        startedAt: "",
        updatedAt: "",
        specPath: "",
        label: "ralph-implement: task",
        commandArgs: "the user's question text (data, never a shell arg)",
      },
    ]);
    const interrupted = interruptedRunsInBranch(branch);
    expect(interrupted).toHaveLength(1);
    expect(interrupted[0].command).toBe("ralph-implement");
    // Never a mode/pipeline command name (the names /pipeline-resume
    // actually switches on).
    expect(String(interrupted[0].command)).not.toMatch(
      /^pipeline|^(research|implement|exec)$/,
    );
    expect(JSON.stringify(interrupted)).not.toMatch(/verifyCmd|"verify"/);
    // Pure renderer: scanning executed nothing.
    expect(execState.calls).toEqual([]);
  });
});
