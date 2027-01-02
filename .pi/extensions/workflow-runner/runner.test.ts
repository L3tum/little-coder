import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  makeFailureResult,
  type AgentConfig,
  type RunAgentOptions,
  type SingleResult,
} from "../_shared/delegation/api.js";
import { __resetSettingsCache } from "../_shared/delegation/settings.js";
import { acquireSettingsLock } from "../_shared/settings-write.mjs";
import {
  executeWorkflow,
  getActiveRun,
  stopWorkflowRun,
  type WorkflowRunCtx,
  type WorkflowRunSettings,
} from "./runner.js";
import { readPhaseOutput, readRunState } from "../_shared/delegation-log.js";
import { until } from "../../../scripts/_lib/test-helpers.ts";
import { resetAwayState, setAwayMode } from "../_shared/away-state.mjs";

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

const AGENT: AgentConfig = {
  name: "fake-agent",
  description: "fake agent",
  systemPrompt: "You are a fake agent.",
  source: "user",
  filePath: "/tmp/fake-agent.md",
};

const DEPTH = {
  currentDepth: 0,
  maxDepth: 5,
  canUseSubagentTool: true,
  ancestorAgentStack: [],
  preventCycles: true,
};

function fakeUsage() {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cost: 0,
    contextTokens: 0,
    turns: 1,
  };
}

function fakeResult(text: string, agent = "fake-agent"): SingleResult {
  return {
    agent,
    agentSource: "user",
    task: "task",
    exitCode: 0,
    stopReason: "stop",
    messages: [
      { role: "assistant", content: [{ type: "text", text }] },
    ] as never,
    stderr: "",
    usage: fakeUsage(),
  } as unknown as SingleResult;
}

/** Extract the fenced {{item}} value out of a rendered task. The fence
 * content is `<preamble>\n<item>`, so the item is the last line. */
function itemFromTask(task: string): string {
  const m = task.match(/<item nonce="[^"]+">([\s\S]*?)<\/item nonce="[^"]+">/);
  if (!m) return "";
  const lines = m[1].trim().split("\n");
  return lines[lines.length - 1].trim();
}

interface LedgerEntry {
  type: string;
  data: Record<string, unknown> | undefined;
}

// The plannotator plan-mode handshake (_shared/pipeline-actions.ts) imports
// @plannotator/pi-extension/plannotator-events dynamically; mocked so the
// import resolves synchronously and the handshake's fallback timeout is
// deterministic. TIMEOUT is 50 ms (mode-commands uses the real 5 s): a test
// of the NO-LISTENER path must not sit on the fallback for five seconds.
vi.mock("@plannotator/pi-extension/plannotator-events", () => ({
  PLANNOTATOR_REQUEST_CHANNEL: "plannotator:request",
  PLANNOTATOR_TIMEOUT_MS: 50,
}));

function makePi(opts: { respondPlannotator?: boolean } = {}) {
  const entries: LedgerEntry[] = [];
  // Delegation-timing signals (see _shared/delegation-timing.ts): the
  // runner emits start after preflight and end on every terminal path —
  // recorded here so tests can assert the lifecycle.
  const timingEvents: Array<Record<string, unknown>> = [];
  // The plannotator plan-mode requests this run emitted ("enter"/"exit"), so
  // a test can assert a `plan_phase` node drives the handshake AND that the
  // run always leaves the phase it entered.
  const planModeRequests: string[] = [];
  const pi = {
    getFlag: () => undefined,
    appendEntry: (type: string, data?: unknown) => {
      entries.push({ type, data: data as Record<string, unknown> | undefined });
    },
    events: {
      emit: (_channel: string, data: unknown) => {
        const d = data as Record<string, unknown> | undefined;
        if (d && typeof d === "object" && "kind" in d) {
          timingEvents.push(d);
        }
        const payload = d?.payload as { mode?: string } | undefined;
        if (d?.action === "plan-mode") {
          planModeRequests.push(payload?.mode ?? "");
          // Answer the handshake so the 5 s fallback timer never decides how
          // long the test takes (respondPlannotator: false simulates
          // plannotator being absent — the timeout path).
          if (opts.respondPlannotator !== false)
            (d.respond as ((r: unknown) => void) | undefined)?.({});
        }
      },
    },
  };
  return {
    pi: pi as unknown as ExtensionAPI,
    entries,
    timingEvents,
    planModeRequests,
  };
}

// ---------------------------------------------------------------------------
// Workflow documents
// ---------------------------------------------------------------------------

const splitJoinDoc = {
  name: "split-join",
  nodes: {
    src: { type: "code", code: "(ctx) => 'one,two,three'" },
    sp: { type: "split", input: "src", delimiter: "," },
    j: { type: "join", input: "sp", delimiter: " | " },
  },
  edges: [
    { from: "src", to: "sp" },
    { from: "sp", to: "j" },
  ],
};

const mapLimitDoc = {
  name: "map-limit",
  nodes: {
    source: { type: "code", code: "(ctx) => ['a','b','c','d','e','f']" },
    worker: {
      type: "subagent",
      agent: "fake-agent",
      task: "Process {{item}} ({{index}}/{{count}})",
    },
  },
  edges: [{ from: "source", to: "worker", kind: "map", limit: 3 }],
};

const gateDoc = {
  name: "gate-doc",
  nodes: {
    src: { type: "code", code: "(ctx) => 'secret plan'" },
    approve: { type: "gate", prompt: "Approve this?" },
    done: { type: "code", code: "(ctx) => 'done: ' + ctx.inputs.approve" },
  },
  edges: [
    { from: "src", to: "approve" },
    { from: "approve", to: "done" },
  ],
};

/** A SECOND gate workflow (distinct name/nodes) for same-runKey tests. */
const gateDoc2 = {
  name: "gate-doc-2",
  nodes: {
    first: { type: "code", code: "(ctx) => 'second plan'" },
    confirm: { type: "gate", prompt: "Confirm?" },
    last: { type: "code", code: "(ctx) => 'last: ' + ctx.inputs.confirm" },
  },
  edges: [
    { from: "first", to: "confirm" },
    { from: "confirm", to: "last" },
  ],
};

/** Switch-routed doc where the gate lives ONLY on the unchosen branch. */
const prunedGateDoc = {
  name: "pruned-gate",
  nodes: {
    src: { type: "code", code: "(ctx) => 'other'" },
    route: {
      type: "switch",
      input: "{{src}}",
      cases: [
        { label: "bug", equals: "bug" },
        { label: "other", default: true },
      ],
    },
    bugBranch: { type: "code", code: "(ctx) => 'bug: ' + ctx.inputs.route" },
    gate: { type: "gate", prompt: "Approve the bug fix?" },
    otherBranch: {
      type: "code",
      code: "(ctx) => 'other: ' + ctx.inputs.route",
    },
    sink: {
      type: "code",
      code: "(ctx) => 'sink: ' + (ctx.inputs.gate ?? ctx.inputs.otherBranch)",
    },
  },
  edges: [
    { from: "src", to: "route" },
    { from: "route", to: "bugBranch", label: "bug" },
    { from: "route", to: "otherBranch", label: "other" },
    { from: "bugBranch", to: "gate" },
    { from: "gate", to: "sink" },
    { from: "otherBranch", to: "sink" },
  ],
};

const budgetDoc = {
  name: "budget",
  nodes: {
    a: { type: "subagent", agent: "fake-agent", task: "step A" },
    b: { type: "subagent", agent: "fake-agent", task: "step B: {{a}}" },
  },
  edges: [{ from: "a", to: "b" }],
};

const switchDoc = {
  name: "switch-doc",
  nodes: {
    src: { type: "code", code: "(ctx) => 'bug'" },
    route: {
      type: "switch",
      input: "{{src}}",
      cases: [
        { label: "bug", equals: "bug" },
        { label: "other", default: true },
      ],
    },
    bug: {
      type: "code",
      code: "(ctx) => 'bug handled: ' + ctx.inputs.route",
    },
    other: { type: "subagent", agent: "fake-agent", task: "Other: {{route}}" },
  },
  edges: [
    { from: "src", to: "route" },
    { from: "route", to: "bug", label: "bug" },
    { from: "route", to: "other", label: "other" },
  ],
};

const switchDefaultDoc = {
  ...switchDoc,
  nodes: {
    ...switchDoc.nodes,
    src: { type: "code", code: "(ctx) => 'weird'" },
  },
};

const switchNoMatchDoc = {
  name: "switch-nomatch",
  nodes: {
    src: { type: "code", code: "(ctx) => 'x'" },
    route: {
      type: "switch",
      input: "{{src}}",
      cases: [
        { label: "a", equals: "a" },
        { label: "b", equals: "b" },
      ],
    },
    outA: { type: "code", code: "(ctx) => 'A'" },
    outB: { type: "code", code: "(ctx) => 'B'" },
  },
  edges: [
    { from: "src", to: "route" },
    { from: "route", to: "outA", label: "a" },
    { from: "route", to: "outB", label: "b" },
  ],
};

/**
 * Switch-routed doc where a DOWNSTREAM subagent (`merge`) references BOTH
 * branches: `branchA` and `branchB` each feed `merge`. The switch chooses
 * one branch from the `src` value, so the other branch node is pruned
 * (never spawns); its ref in `merge`'s task must render as an EMPTY string
 * (OPTION B: a green-validated doc is runnable on every branch), not an
 * unknown-ref error.
 */
const prunedRefDoc = {
  name: "pruned-ref",
  nodes: {
    src: { type: "code", code: "(ctx) => 'A'" },
    route: {
      type: "switch",
      input: "{{src}}",
      cases: [
        { label: "a", equals: "A" },
        { label: "b", equals: "B" },
      ],
    },
    branchA: { type: "subagent", agent: "fake-agent", task: "Do A" },
    branchB: { type: "subagent", agent: "fake-agent", task: "Do B" },
    merge: {
      type: "subagent",
      agent: "fake-agent",
      task: "A says {{branchA}} and B says {{branchB}}",
    },
  },
  edges: [
    { from: "src", to: "route" },
    { from: "route", to: "branchA", label: "a" },
    { from: "route", to: "branchB", label: "b" },
    { from: "branchA", to: "merge" },
    { from: "branchB", to: "merge" },
  ],
};

/** The same doc routed the OTHER way (the switch value is "B"). */
const prunedRefDocB = {
  ...prunedRefDoc,
  name: "pruned-ref-b",
  nodes: {
    ...prunedRefDoc.nodes,
    src: { type: "code", code: "(ctx) => 'B'" },
  },
};

/**
 * The same doc whose downstream task names a node that is NOT in the doc —
 * a typo. OPTION B must not swallow it: the run still fails with the
 * unknown-reference error (the shared validator rejects the doc before any
 * node runs).
 */
const prunedRefTypoDoc = {
  name: "pruned-ref-typo",
  nodes: {
    ...prunedRefDoc.nodes,
    merge: {
      type: "subagent",
      agent: "fake-agent",
      task: "A says {{branchA}} and Z says {{nonexistent}}",
    },
  },
};

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "wf-runner-"));
});
afterEach(() => {
  resetAwayState();
  rmSync(tmp, { recursive: true, force: true });
});

function makeCtx(
  opts: {
    select?: (title: string, options: string[]) => Promise<string | undefined>;
    confirm?: (
      title: string,
      message: string,
      opts?: { signal?: AbortSignal; timeout?: number },
    ) => Promise<boolean>;
    notify?: (message: string, level?: "info" | "warning" | "error") => void;
  } = {},
): WorkflowRunCtx {
  return {
    cwd: tmp,
    delegationDir: join(tmp, "delegations"),
    ui: {
      notify: opts.notify ?? (() => {}),
      setWorkingMessage: () => {},
      setWidget: () => {},
      select: opts.select,
      confirm: opts.confirm,
    },
  };
}

const baseSettings: WorkflowRunSettings = {
  maxFanOut: 64,
  maxSubagentsPerRun: 100,
  codeNodeTimeoutMs: 5000,
};

function readResult(resultPath?: string): string {
  return resultPath ? readFileSync(resultPath, "utf8") : "";
}

/** Every terminal run, including preflight failures, must leave the same
 * durable start/end pair and a failed state.json marker. */
function expectFailedSidecars(
  res: Awaited<ReturnType<typeof executeWorkflow>>,
  entries: LedgerEntry[],
): void {
  const marker = readRunState(join(tmp, "delegations"), res.runId);
  expect(marker?.status).toBe("failed");
  expect(marker?.error).toBe(res.error);
  const starts = entries.filter(
    (e) => e.data?.runId === res.runId && e.data?.phase === "start",
  );
  const ends = entries.filter(
    (e) => e.data?.runId === res.runId && e.data?.phase === "end",
  );
  expect(starts).toHaveLength(1);
  expect(starts[0].data?.status).toBe("running");
  expect(ends).toHaveLength(1);
  expect(ends[0].data?.status).toBe("failed");
  expect(ends[0].data?.error).toBe(res.error);
}

/**
 * A select fake that parks on the prompt until the run's abort signal fires
 * (it rejects on abort, like a cancelled UI prompt). `state.resolve` lets a
 * test answer the prompt manually (e.g. "Approve").
 */
function deferredSelect() {
  const state: {
    calls: number;
    resolve: ((v?: string) => void) | undefined;
  } = { calls: 0, resolve: undefined };
  const select = (
    _title: string,
    _options: string[],
    opts?: { signal?: AbortSignal },
  ): Promise<string | undefined> =>
    new Promise((resolve, reject) => {
      state.calls += 1;
      state.resolve = resolve;
      const sig = opts?.signal;
      if (sig?.aborted) {
        reject(new Error("aborted"));
        return;
      }
      sig?.addEventListener("abort", () => reject(new Error("aborted")), {
        once: true,
      });
    });
  return { select, state };
}

/** Poll (macrotask ticks) until `cond()` is true, or reject via the shared
 *  until() with a message naming `what` once the budget passes (kept under
 *  vitest's 5 s default so the named failure beats an anonymous one). */
function waitUntil(
  cond: () => boolean,
  timeoutMs = 3000,
  what = "workflow runner condition",
): Promise<void> {
  return until(what, cond, { timeoutMs, intervalMs: 5 });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("executeWorkflow — split/join (pure nodes, no subagents)", () => {
  it("splits a code output, joins it, and writes result.md", async () => {
    const { pi, entries } = makePi();
    const res = await executeWorkflow({
      pi,
      ctx: makeCtx(),
      name: "split-join",
      doc: splitJoinDoc,
      args: {},
      settings: baseSettings,
      depthOverride: DEPTH,
      subagentLevelOverride: "high",
      agentCatalogOverride: [AGENT],
      runKey: "t-split-join",
    });
    expect(res.ok).toBe(true);
    expect(res.status).toBe("ok");
    expect(readResult(res.resultPath)).toContain("one | two | three");
    // Ledger has a start and an ok end.
    const end = entries.find((e) => e.data?.phase === "end");
    expect(end?.data?.status).toBe("ok");
  });
});

describe("executeWorkflow — async code nodes", () => {
  it("fails cleanly on a Promise result instead of passing {} downstream", async () => {
    const { pi, entries } = makePi();
    const doc = {
      name: "async-code-node",
      nodes: {
        asyncValue: {
          type: "code",
          code: "(async () => 'eventual')",
        },
        sink: {
          type: "code",
          code: "(ctx) => ctx.inputs.asyncValue",
        },
      },
      edges: [{ from: "asyncValue", to: "sink" }],
    };
    const res = await executeWorkflow({
      pi,
      ctx: makeCtx(),
      name: doc.name,
      doc,
      args: {},
      settings: baseSettings,
      depthOverride: DEPTH,
      subagentLevelOverride: "high",
      agentCatalogOverride: [AGENT],
      runKey: "t-async-code-value",
    });
    expect(res.ok).toBe(false);
    expect(res.status).toBe("failed");
    expect(res.error).toMatch(/Promise|async/i);
    expect(
      readPhaseOutput(join(tmp, "delegations"), res.runId, "asyncValue"),
    ).toBeUndefined();
    expect(entries.some((e) => e.data?.phase === "sink")).toBe(false);
    expectFailedSidecars(res, entries);
  });

  it("does not wedge when a code node loops after an await", async () => {
    const { pi } = makePi();
    const doc = {
      name: "async-code-loop",
      nodes: {
        loop: {
          type: "code",
          code: "(async () => { await Promise.resolve(); while (true) {} })",
        },
      },
      edges: [],
    };
    const res = await executeWorkflow({
      pi,
      ctx: makeCtx(),
      name: doc.name,
      doc,
      args: {},
      settings: { ...baseSettings, codeNodeTimeoutMs: 50 },
      depthOverride: DEPTH,
      subagentLevelOverride: "high",
      agentCatalogOverride: [AGENT],
      runKey: "t-async-code-loop",
    });
    expect(res.ok).toBe(false);
    expect(res.status).toBe("failed");
    expect(res.error).toMatch(/timed out|Promise|async/i);
  }, 5000);
});

describe("executeWorkflow — map fan-out with limit clamping", () => {
  it("clamps the fan-out to the edge limit and collects in item order", async () => {
    const { pi } = makePi();
    let calls = 0;
    const runAgentFn = async (opts: RunAgentOptions): Promise<SingleResult> => {
      calls += 1;
      const item = itemFromTask(opts.task);
      return fakeResult(`processed:${item}`);
    };
    const res = await executeWorkflow({
      pi,
      ctx: makeCtx(),
      name: "map-limit",
      doc: mapLimitDoc,
      args: {},
      settings: baseSettings,
      depthOverride: DEPTH,
      subagentLevelOverride: "high",
      agentCatalogOverride: [AGENT],
      runAgentFn,
      runKey: "t-map",
    });
    expect(res.ok).toBe(true);
    expect(calls).toBe(3); // clamped from 6 items to limit 3
    const md = readResult(res.resultPath);
    expect(md).toContain("processed:a");
    expect(md).toContain("processed:b");
    expect(md).toContain("processed:c");
    expect(md).not.toContain("processed:d");
  });

  it("mints a fresh nonce for every map-item wrapping operation", async () => {
    const { pi } = makePi();
    const tasks: string[] = [];
    const res = await executeWorkflow({
      pi,
      ctx: makeCtx(),
      name: "map-limit",
      doc: mapLimitDoc,
      args: {},
      settings: baseSettings,
      depthOverride: DEPTH,
      subagentLevelOverride: "high",
      agentCatalogOverride: [AGENT],
      runAgentFn: async (opts): Promise<SingleResult> => {
        tasks.push(opts.task);
        return fakeResult("processed");
      },
      runKey: "t-map-fresh-nonces",
    });
    expect(res.ok).toBe(true);
    expect(tasks).toHaveLength(3);
    const nonces = tasks.map(
      (task) => task.match(/<item nonce="([0-9a-f]{12})">/)?.[1],
    );
    expect(nonces.every((nonce) => nonce !== undefined)).toBe(true);
    expect(new Set(nonces).size).toBe(3);
  });
});

describe("executeWorkflow — gate rejection", () => {
  it("ends the run as terminal `rejected` and records it in the ledger", async () => {
    const { pi, entries } = makePi();
    const select = async (): Promise<string | undefined> => "Reject";
    const res = await executeWorkflow({
      pi,
      ctx: makeCtx({ select }),
      name: "gate-doc",
      doc: gateDoc,
      args: {},
      settings: baseSettings,
      depthOverride: DEPTH,
      subagentLevelOverride: "high",
      agentCatalogOverride: [AGENT],
      runKey: "t-gate",
    });
    expect(res.ok).toBe(false);
    expect(res.status).toBe("rejected");
    // The downstream `done` node never ran.
    expect(entries.some((e) => e.data?.phase === "done")).toBe(false);
    const end = entries.find((e) => e.data?.phase === "end");
    expect(end?.data?.status).toBe("rejected");
  });

  it("passes the value through when approved", async () => {
    const { pi } = makePi();
    const select = async (): Promise<string | undefined> => "Approve";
    const res = await executeWorkflow({
      pi,
      ctx: makeCtx({ select }),
      name: "gate-doc",
      doc: gateDoc,
      args: {},
      settings: baseSettings,
      depthOverride: DEPTH,
      subagentLevelOverride: "high",
      agentCatalogOverride: [AGENT],
      runKey: "t-gate-ok",
    });
    expect(res.ok).toBe(true);
    expect(res.status).toBe("ok");
    expect(readResult(res.resultPath)).toContain("done: secret plan");
  });
});

describe("executeWorkflow — delegation-timing signals", () => {
  it("emits start after preflight and end on a successful run", async () => {
    const { pi, timingEvents } = makePi();
    const res = await executeWorkflow({
      pi,
      ctx: makeCtx(),
      name: "split-join",
      doc: splitJoinDoc,
      args: {},
      settings: baseSettings,
      depthOverride: DEPTH,
      subagentLevelOverride: "high",
      agentCatalogOverride: [AGENT],
      runKey: "t-timing-ok",
    });
    expect(res.ok).toBe(true);
    // Exactly one start (after preflight) and one end (terminal state),
    // for the same run id — the contract the time-tracking extension
    // (invoiceninja) relies on to bill the run's subagent wall time.
    expect(timingEvents).toHaveLength(2);
    expect(timingEvents[0]).toMatchObject({
      kind: "start",
      source: "workflow",
      command: "workflow",
      label: "split-join",
      runId: expect.any(String),
    });
    expect(timingEvents[1]).toMatchObject({
      kind: "end",
      source: "workflow",
      runId: timingEvents[0].runId,
    });
  });

  it("emits wait on/off around a gate prompt and end after approval", async () => {
    const { pi, timingEvents } = makePi();
    let resolveChoice: ((c: string) => void) | undefined;
    const choice = new Promise<string>((r) => {
      resolveChoice = r;
    });
    const select = async (): Promise<string | undefined> => choice;
    const runPromise = executeWorkflow({
      pi,
      ctx: makeCtx({ select }),
      name: "gate-doc",
      doc: gateDoc,
      args: {},
      settings: baseSettings,
      depthOverride: DEPTH,
      subagentLevelOverride: "high",
      agentCatalogOverride: [AGENT],
      runKey: "t-timing-gate",
    });
    // The run reaches the gate: it must signal wait ON while the prompt
    // is open (the human, not the subagents, is the bottleneck now).
    await waitUntil(
      () => timingEvents.some((e) => e.kind === "wait" && e.on === true),
      3000,
      "the gate to signal timing wait ON",
    );
    // The user approves → the run works again (wait OFF) and finishes
    // (end).
    resolveChoice!("Approve");
    const res = await runPromise;
    expect(res.ok).toBe(true);
    const waits = timingEvents.filter((e) => e.kind === "wait");
    expect(waits.map((e) => e.on)).toEqual([true, false]);
    expect(timingEvents.at(-1)).toMatchObject({ kind: "end" });
    // The start came first, for the same run id as the waits and end.
    expect(timingEvents[0]).toMatchObject({ kind: "start" });
    expect(timingEvents.every((e) => e.runId === timingEvents[0].runId)).toBe(
      true,
    );
  });

  it("emits end on gate rejection (a terminal path too)", async () => {
    const { pi, timingEvents } = makePi();
    const select = async (): Promise<string | undefined> => "Reject";
    const res = await executeWorkflow({
      pi,
      ctx: makeCtx({ select }),
      name: "gate-doc",
      doc: gateDoc,
      args: {},
      settings: baseSettings,
      depthOverride: DEPTH,
      subagentLevelOverride: "high",
      agentCatalogOverride: [AGENT],
      runKey: "t-timing-reject",
    });
    expect(res.ok).toBe(false);
    expect(res.status).toBe("rejected");
    const kinds = timingEvents.map((e) => e.kind);
    expect(kinds[0]).toBe("start");
    expect(kinds).toContain("wait");
    expect(kinds.at(-1)).toBe("end");
    // Wait was turned on AND off around the rejected prompt.
    const waits = timingEvents.filter((e) => e.kind === "wait");
    expect(waits.map((e) => e.on)).toEqual([true, false]);
  });
});

describe("executeWorkflow — subagent execution budget", () => {
  it("fails when the subagent execution budget is exceeded", async () => {
    const { pi, entries } = makePi();
    let calls = 0;
    const runAgentFn = async (): Promise<SingleResult> => {
      calls += 1;
      return fakeResult(`out-${calls}`);
    };
    const res = await executeWorkflow({
      pi,
      ctx: makeCtx(),
      name: "budget",
      doc: budgetDoc,
      args: {},
      settings: { ...baseSettings, maxSubagentsPerRun: 1 },
      depthOverride: DEPTH,
      subagentLevelOverride: "high",
      agentCatalogOverride: [AGENT],
      runAgentFn,
      runKey: "t-budget",
    });
    expect(res.ok).toBe(false);
    expect(res.status).toBe("failed");
    expect(res.error).toMatch(/budget/i);
    // Node `a` ran once; `b` tripped the budget.
    expect(calls).toBe(1);
    const end = entries.find((e) => e.data?.phase === "end");
    expect(end?.data?.status).toBe("failed");
  });
});

describe("executeWorkflow — invalid doc", () => {
  it("fails fast with the validation errors (no subagents spawned)", async () => {
    const { pi, entries, timingEvents } = makePi();
    let calls = 0;
    const runAgentFn = async (): Promise<SingleResult> => {
      calls += 1;
      return fakeResult("x");
    };
    // A cycle: a -> b -> a.
    const cyclicDoc = {
      name: "cyclic",
      nodes: {
        a: { type: "code", code: "(ctx) => 'a'" },
        b: { type: "code", code: "(ctx) => 'b'" },
      },
      edges: [
        { from: "a", to: "b" },
        { from: "b", to: "a" },
      ],
    };
    const res = await executeWorkflow({
      pi,
      ctx: makeCtx(),
      name: "cyclic",
      doc: cyclicDoc,
      args: {},
      settings: baseSettings,
      depthOverride: DEPTH,
      subagentLevelOverride: "high",
      agentCatalogOverride: [AGENT],
      runAgentFn,
      runKey: "t-invalid",
    });
    expect(res.ok).toBe(false);
    expect(res.status).toBe("failed");
    expect(calls).toBe(0);
    expectFailedSidecars(res, entries);
    // Preflight never emitted delegation start, so there is no matching end
    // (and no unmatched timer release) on this terminal path.
    expect(timingEvents.map((event) => event.kind)).toEqual([]);
  });
});

describe("executeWorkflow — switch nodes", () => {
  it("routes to the matching case and prunes the unchosen branch", async () => {
    const { pi } = makePi();
    let calls = 0;
    const runAgentFn = async (): Promise<SingleResult> => {
      calls += 1;
      return fakeResult(`out-${calls}`);
    };
    const res = await executeWorkflow({
      pi,
      ctx: makeCtx(),
      name: "switch-doc",
      doc: switchDoc,
      args: {},
      settings: baseSettings,
      depthOverride: DEPTH,
      subagentLevelOverride: "high",
      agentCatalogOverride: [AGENT],
      runAgentFn,
      runKey: "t-switch",
    });
    expect(res.ok).toBe(true);
    expect(res.status).toBe("ok");
    // The unchosen branch is a subagent node — it must never spawn.
    expect(calls).toBe(0);
    const md = readResult(res.resultPath);
    expect(md).toContain("bug handled: bug");
    expect(md).not.toContain("out-1");
  });

  it("falls back to the default case when no operator case matches", async () => {
    const { pi } = makePi();
    let calls = 0;
    const runAgentFn = async (): Promise<SingleResult> => {
      calls += 1;
      return fakeResult(`out-${calls}`);
    };
    const res = await executeWorkflow({
      pi,
      ctx: makeCtx(),
      name: "switch-default",
      doc: switchDefaultDoc,
      args: {},
      settings: baseSettings,
      depthOverride: DEPTH,
      subagentLevelOverride: "high",
      agentCatalogOverride: [AGENT],
      runAgentFn,
      runKey: "t-switch-default",
    });
    expect(res.ok).toBe(true);
    expect(res.status).toBe("ok");
    expect(calls).toBe(1);
    expect(readResult(res.resultPath)).toContain("out-1");
  });

  it("fails the run when no case matches", async () => {
    const { pi } = makePi();
    const res = await executeWorkflow({
      pi,
      ctx: makeCtx(),
      name: "switch-nomatch",
      doc: switchNoMatchDoc,
      args: {},
      settings: baseSettings,
      depthOverride: DEPTH,
      subagentLevelOverride: "high",
      agentCatalogOverride: [AGENT],
      runKey: "t-switch-nomatch",
    });
    expect(res.ok).toBe(false);
    expect(res.status).toBe("failed");
    expect(res.error ?? "").toContain("no case matched");
  });

  it.each([
    ["notEquals", { label: "hit", notEquals: "nope" }, "yes"],
    ["contains", { label: "hit", contains: "iddle" }, "middle"],
    ["matches", { label: "hit", matches: "^m.*le$" }, "middle"],
  ])("routes with the %s operator", async (_op, caseSpec, value) => {
    const doc = {
      name: "switch-op",
      nodes: {
        src: { type: "code", code: `(ctx) => ${JSON.stringify(value)}` },
        route: {
          type: "switch",
          input: "{{src}}",
          cases: [
            caseSpec as { label: string },
            { label: "miss", default: true },
          ],
        },
        hit: {
          type: "code",
          code: "(ctx) => 'hit:' + ctx.inputs.route",
        },
        miss: {
          type: "subagent",
          agent: "fake-agent",
          task: "Miss: {{route}}",
        },
      },
      edges: [
        { from: "src", to: "route" },
        { from: "route", to: "hit", label: "hit" },
        { from: "route", to: "miss", label: "miss" },
      ],
    };
    const { pi } = makePi();
    let calls = 0;
    const runAgentFn = async (): Promise<SingleResult> => {
      calls += 1;
      return fakeResult(`out-${calls}`);
    };
    const res = await executeWorkflow({
      pi,
      ctx: makeCtx(),
      name: "switch-op",
      doc,
      args: {},
      settings: baseSettings,
      depthOverride: DEPTH,
      subagentLevelOverride: "high",
      agentCatalogOverride: [AGENT],
      runAgentFn,
      runKey: `t-switch-${_op}`,
    });
    expect(res.ok).toBe(true);
    // The operator case wins — the default subagent never spawns.
    expect(calls).toBe(0);
    expect(readResult(res.resultPath)).toContain(`hit:${value}`);
  });

  it("re-derives the branch from a seeded switch value on resume", async () => {
    const { pi } = makePi();
    let calls = 0;
    const runAgentFn = async (): Promise<SingleResult> => {
      calls += 1;
      return fakeResult(`out-${calls}`);
    };
    const res = await executeWorkflow({
      pi,
      ctx: makeCtx(),
      name: "switch-doc",
      doc: switchDoc,
      args: {},
      settings: baseSettings,
      depthOverride: DEPTH,
      subagentLevelOverride: "high",
      agentCatalogOverride: [AGENT],
      runAgentFn,
      runKey: "t-switch-resume",
      resume: {
        fromRunId: "wf-orig",
        seedValues: new Map<string, string | string[]>([
          ["src", "bug"],
          ["route", "bug"],
        ]),
      },
    });
    expect(res.ok).toBe(true);
    // The seeded switch value re-derives the "bug" branch — the unchosen
    // subagent never spawns, and the seeded `bug` code node still runs.
    expect(calls).toBe(0);
    expect(readResult(res.resultPath)).toContain("bug handled: bug");
  });
});

describe("executeWorkflow — pruned branch refs render empty (option B)", () => {
  /** Fake runner that answers per branch (identified by its task text) and
   * records every task it was invoked with. */
  function branchingRunner(): {
    tasks: string[];
    fn: (opts: RunAgentOptions) => Promise<SingleResult>;
  } {
    const tasks: string[] = [];
    const fn = async (opts: RunAgentOptions): Promise<SingleResult> => {
      tasks.push(opts.task);
      if (opts.task.startsWith("Do B")) return fakeResult("OUT-B");
      if (opts.task.startsWith("A says")) return fakeResult("OUT-MERGE");
      return fakeResult("OUT-A");
    };
    return { tasks, fn };
  }

  it("renders a pruned branch ref as empty in the downstream task (branch A chosen)", async () => {
    const { pi } = makePi();
    const { tasks, fn } = branchingRunner();
    const res = await executeWorkflow({
      pi,
      ctx: makeCtx(),
      name: "pruned-ref",
      doc: prunedRefDoc,
      args: {},
      settings: baseSettings,
      depthOverride: DEPTH,
      subagentLevelOverride: "high",
      agentCatalogOverride: [AGENT],
      runAgentFn: fn,
      runKey: "t-pruned-ref-a",
    });
    expect(res.ok).toBe(true);
    expect(res.status).toBe("ok");
    // branchA spawned; the pruned branchB never spawned; merge ran last.
    expect(tasks).toHaveLength(2);
    const mergeTask = tasks[1];
    // The pruned ref rendered as an empty string — before the fix this run
    // failed with `unknown input reference {{branchB}}`.
    expect(mergeTask).not.toContain("{{branchB}}");
    expect(mergeTask).not.toContain("<branchB nonce=");
    // branchA's output IS present (fenced, but the value survives).
    expect(mergeTask).toContain("<branchA nonce=");
    expect(mergeTask).toContain("OUT-A");
    // branchB's (absent) output must not leak in.
    expect(mergeTask).not.toContain("OUT-B");
  });

  it("renders the pruned branch ref as empty when the OTHER branch is chosen", async () => {
    const { pi } = makePi();
    const { tasks, fn } = branchingRunner();
    const res = await executeWorkflow({
      pi,
      ctx: makeCtx(),
      name: "pruned-ref-b",
      doc: prunedRefDocB,
      args: {},
      settings: baseSettings,
      depthOverride: DEPTH,
      subagentLevelOverride: "high",
      agentCatalogOverride: [AGENT],
      runAgentFn: fn,
      runKey: "t-pruned-ref-b",
    });
    expect(res.ok).toBe(true);
    expect(res.status).toBe("ok");
    // branchB spawned; the pruned branchA never spawned; merge ran last.
    expect(tasks).toHaveLength(2);
    const mergeTask = tasks[1];
    expect(mergeTask).not.toContain("{{branchA}}");
    expect(mergeTask).not.toContain("<branchA nonce=");
    expect(mergeTask).toContain("<branchB nonce=");
    expect(mergeTask).toContain("OUT-B");
    // branchA's (absent) output must not leak in.
    expect(mergeTask).not.toContain("OUT-A");
  });

  it("still fails the run when a downstream ref names no node in the doc (typos are not swallowed)", async () => {
    const { pi } = makePi();
    let calls = 0;
    const runAgentFn = async (): Promise<SingleResult> => {
      calls += 1;
      return fakeResult("OUT-A");
    };
    const res = await executeWorkflow({
      pi,
      ctx: makeCtx(),
      name: "pruned-ref-typo",
      doc: prunedRefTypoDoc,
      args: {},
      settings: baseSettings,
      depthOverride: DEPTH,
      subagentLevelOverride: "high",
      agentCatalogOverride: [AGENT],
      runAgentFn,
      runKey: "t-pruned-ref-typo",
    });
    expect(res.ok).toBe(false);
    expect(res.status).toBe("failed");
    expect(res.error ?? "").toMatch(
      /unknown template reference.*\{\{nonexistent\}\}/,
    );
    // The doc is rejected before any node runs — no subagent spawned.
    expect(calls).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// New behaviors (wave G regressions)
// ---------------------------------------------------------------------------

describe("executeWorkflow — pruned gate (never prompts on an unchosen branch)", () => {
  it("skips the gate on the unchosen branch: no prompt, no rejection, run ok", async () => {
    const { pi, entries } = makePi();
    let selectCalls = 0;
    const select = async (): Promise<string | undefined> => {
      selectCalls += 1;
      return "Approve";
    };
    const res = await executeWorkflow({
      pi,
      ctx: makeCtx({ select }),
      name: "pruned-gate",
      doc: prunedGateDoc,
      args: {},
      settings: baseSettings,
      depthOverride: DEPTH,
      subagentLevelOverride: "high",
      agentCatalogOverride: [AGENT],
      runKey: "t-pruned-gate",
    });
    expect(res.ok).toBe(true);
    expect(res.status).toBe("ok");
    // The skipped gate NEVER prompted (regression: a pruned in-edge used to
    // still evaluate the gate node).
    expect(selectCalls).toBe(0);
    expect(res.status).not.toBe("rejected");
    // The pruned branch left no node ledger entries at all.
    expect(entries.some((e) => e.data?.phase === "gate")).toBe(false);
    expect(entries.some((e) => e.data?.phase === "bugBranch")).toBe(false);
    expect(readResult(res.resultPath)).toContain("sink: other: other");
  });
});

describe("executeWorkflow — stop while a gate prompt is open", () => {
  it("ends the run `failed` (not `rejected`) with the abort message", async () => {
    const { pi, entries } = makePi();
    const { select, state } = deferredSelect();
    const p = executeWorkflow({
      pi,
      ctx: makeCtx({ select }),
      name: "gate-doc",
      doc: gateDoc,
      args: {},
      settings: baseSettings,
      depthOverride: DEPTH,
      subagentLevelOverride: "high",
      agentCatalogOverride: [AGENT],
      runKey: "t-stop-gate",
    });
    // Parked on the gate prompt (the first node, `src`, already completed).
    await waitUntil(
      () => state.calls === 1,
      3000,
      "the src node to park on the gate prompt",
    );
    expect(stopWorkflowRun("t-stop-gate")).toBe(1);
    const res = await p;
    expect(res.ok).toBe(false);
    // A stop is a FAILURE — not a gate rejection.
    expect(res.status).toBe("failed");
    expect(res.error).toMatch(/aborted \(workflow stopped\)/);
    // The on-disk marker and the ledger agree.
    const marker = readRunState(join(tmp, "delegations"), res.runId);
    expect(marker?.status).toBe("failed");
    expect(marker?.error).toMatch(/aborted \(workflow stopped\)/);
    // The open gate is not a completed seed: it must be re-prompted on resume.
    expect(marker?.nodes?.approve?.status).toBe("failed");
    expect(
      readPhaseOutput(join(tmp, "delegations"), res.runId, "approve"),
    ).toBe(undefined);
    expect(
      entries.some(
        (e) => e.data?.phase === "approve" && e.data?.status === "ok",
      ),
    ).toBe(false);
    const end = entries.find((e) => e.data?.phase === "end");
    expect(end?.data?.status).toBe("failed");
  });
});

describe("executeWorkflow — resume of a stopped run (seed persistence)", () => {
  it("re-persists seeded node outputs so a second-level resume can reuse them", async () => {
    const { pi } = makePi();
    const delegDir = join(tmp, "delegations");

    // Run 1: `src` completes, the run parks on the gate, and is stopped.
    const { select: stopSelect, state } = deferredSelect();
    const p1 = executeWorkflow({
      pi,
      ctx: makeCtx({ select: stopSelect }),
      name: "gate-doc",
      doc: gateDoc,
      args: {},
      settings: baseSettings,
      depthOverride: DEPTH,
      subagentLevelOverride: "high",
      agentCatalogOverride: [AGENT],
      runKey: "t-resume-1",
    });
    await waitUntil(
      () => state.calls === 1,
      3000,
      "run 1 to park on its gate prompt",
    );
    expect(stopWorkflowRun("t-resume-1")).toBe(1);
    const res1 = await p1;
    expect(res1.status).toBe("failed");
    expect(res1.error).toMatch(/aborted \(workflow stopped\)/);

    // Rebuild the resume seed exactly as the marker/phase-sidecar contract
    // does. On the buggy path the open gate was incorrectly marked ok and
    // persisted, which would incorrectly seed it here.
    const seedValues = new Map<string, string | string[]>();
    const marker1 = readRunState(delegDir, res1.runId);
    for (const [nodeId, nodeState] of Object.entries(marker1?.nodes ?? {})) {
      if (nodeState.status !== "ok") continue;
      const raw = readPhaseOutput(delegDir, res1.runId, nodeId);
      if (raw === undefined) continue;
      const parsed = JSON.parse(raw) as string | string[];
      seedValues.set(nodeId, parsed);
    }
    expect(seedValues.has("src")).toBe(true);
    expect(seedValues.has("approve")).toBe(false);
    expect(readPhaseOutput(delegDir, res1.runId, "approve")).toBeUndefined();

    // Run 2: resume from run 1 with only completed nodes seeded. The gate is
    // approved this time, so the run completes — but only after prompting.
    let resumeGateCalls = 0;
    const res2 = await executeWorkflow({
      pi,
      ctx: makeCtx({
        select: async () => {
          resumeGateCalls += 1;
          return "Approve" as string;
        },
      }),
      name: "gate-doc",
      doc: gateDoc,
      args: {},
      settings: baseSettings,
      depthOverride: DEPTH,
      subagentLevelOverride: "high",
      agentCatalogOverride: [AGENT],
      runKey: "t-resume-2",
      resume: {
        fromRunId: res1.runId,
        seedValues,
      },
    });
    expect(res2.ok).toBe(true);
    expect(res2.status).toBe("ok");
    expect(resumeGateCalls).toBe(1);
    expect(readResult(res2.resultPath)).toContain("done: secret plan");

    // The FLAGSHIP regression: the seeded node's output is RE-PERSISTED under
    // the fresh runId — the input a third run (resume-of-resume) would read.
    const seedPath = join(delegDir, res2.runId, "phases", "src.txt");
    expect(existsSync(seedPath)).toBe(true);
    expect(readFileSync(seedPath, "utf8")).toBe(JSON.stringify("secret plan"));
    expect(readRunState(delegDir, res2.runId)?.resumedFrom).toBe(res1.runId);
  });
});

describe("executeWorkflow — concurrent runs sharing a runKey", () => {
  it("finishing one run does not orphan the other for /workflow-stop", async () => {
    const { pi } = makePi();
    const runKey = "t-shared-runkey";

    // run1: parks on its gate prompt.
    const s1 = deferredSelect();
    const p1 = executeWorkflow({
      pi,
      ctx: makeCtx({ select: s1.select }),
      name: "gate-doc",
      doc: gateDoc,
      args: {},
      settings: baseSettings,
      depthOverride: DEPTH,
      subagentLevelOverride: "high",
      agentCatalogOverride: [AGENT],
      runKey,
    });
    await waitUntil(
      () => s1.state.calls === 1,
      3000,
      "run 1 to park on its gate",
    );

    // run2: a DIFFERENT doc, the SAME runKey — it takes over the slot.
    const s2 = deferredSelect();
    const p2 = executeWorkflow({
      pi,
      ctx: makeCtx({ select: s2.select }),
      name: "gate-doc-2",
      doc: gateDoc2,
      args: {},
      settings: baseSettings,
      depthOverride: DEPTH,
      subagentLevelOverride: "high",
      agentCatalogOverride: [AGENT],
      runKey,
    });
    await waitUntil(
      () => s2.state.calls === 1,
      3000,
      "run 2 to take over and park on its gate",
    );

    const active = getActiveRun(runKey);
    expect(active).toBeTruthy();

    // run1 answers its gate and FINISHES while run2 is still live.
    s1.state.resolve?.("Approve");
    const res1 = await p1;
    expect(res1.status).toBe("ok");

    // The shared slot still belongs to the live run2 — run1's cleanup must
    // not have deleted it (before the identity check it unconditionally did).
    expect(getActiveRun(runKey)?.runId).toBe(active!.runId);
    // Stopping aborts every in-flight run for the runKey; run1 already
    // ended, so exactly one (run2) remains.
    expect(stopWorkflowRun(runKey)).toBe(1);
    const res2 = await p2;
    expect(res2.runId).toBe(active!.runId);
    expect(res2.ok).toBe(false);
    expect(res2.status).toBe("failed");
    expect(res2.error).toMatch(/aborted \(workflow stopped\)/);
  });
});

describe("executeWorkflow — run args (resolveArgs)", () => {
  const echoDoc = {
    name: "args-echo",
    args: { q: { type: "string", required: true } },
    nodes: { echo: { type: "code", code: "(ctx) => ctx.args.q" } },
    edges: [],
  };

  it("treats an explicitly-provided empty string for a required arg as absent (same as undefined/missing)", async () => {
    const { pi, entries } = makePi();
    const res = await executeWorkflow({
      pi,
      ctx: makeCtx(),
      name: "args-echo",
      doc: echoDoc,
      args: { q: "" },
      settings: baseSettings,
      depthOverride: DEPTH,
      subagentLevelOverride: "high",
      agentCatalogOverride: [AGENT],
      runKey: "t-args-empty",
    });
    expect(res.ok).toBe(false);
    expect(res.status).toBe("failed");
    expect(res.error).toMatch(/missing required argument: q/);
    expectFailedSidecars(res, entries);
  });

  it("still fails when a required arg is absent (no key at all)", async () => {
    const { pi, entries } = makePi();
    const res = await executeWorkflow({
      pi,
      ctx: makeCtx(),
      name: "args-echo",
      doc: echoDoc,
      args: {},
      settings: baseSettings,
      depthOverride: DEPTH,
      subagentLevelOverride: "high",
      agentCatalogOverride: [AGENT],
      runKey: "t-args-missing",
    });
    expect(res.ok).toBe(false);
    expect(res.status).toBe("failed");
    expect(res.error).toMatch(/missing required argument: q/);
    expectFailedSidecars(res, entries);
  });

  it("accepts null-prototype args and guards malformed supplied values", async () => {
    const { pi } = makePi();
    const provided = Object.assign(Object.create(null), {
      q: "from-null-prototype",
    });
    const res = await executeWorkflow({
      pi,
      ctx: makeCtx(),
      name: "args-echo",
      doc: echoDoc,
      args: provided as never,
      settings: baseSettings,
      depthOverride: DEPTH,
      subagentLevelOverride: "high",
      agentCatalogOverride: [AGENT],
      runKey: "t-args-null-prototype",
    });
    expect(res.ok).toBe(true);
    expect(readResult(res.resultPath)).toContain("from-null-prototype");

    const fallbackDoc = {
      ...echoDoc,
      args: { q: { type: "string", required: true, default: "fallback" } },
    };
    const malformed = Object.create(null);
    malformed.q = Object.create(null);
    const fallback = await executeWorkflow({
      pi,
      ctx: makeCtx(),
      name: "args-echo",
      doc: fallbackDoc,
      args: malformed as never,
      settings: baseSettings,
      depthOverride: DEPTH,
      subagentLevelOverride: "high",
      agentCatalogOverride: [AGENT],
      runKey: "t-args-malformed-value",
    });
    expect(fallback.ok).toBe(true);
    expect(readResult(fallback.resultPath)).toContain("fallback");
  });

  it("preserves __proto__/constructor args and never rejects on hostile getters", async () => {
    const { pi } = makePi();
    const doc = JSON.parse(`{
      "name":"args-special",
      "args":{
        "__proto__":{"type":"string","required":true},
        "constructor":{"type":"string","required":true}
      },
      "nodes":{"echo":{"type":"code","code":"(ctx) => ctx.args['__proto__'] + ':' + ctx.args.constructor"}},
      "edges":[]
    }`);
    const provided = Object.assign(
      Object.create(null),
      JSON.parse('{"__proto__":"proto","constructor":"ctor"}'),
    );
    const res = await executeWorkflow({
      pi,
      ctx: makeCtx(),
      name: "args-special",
      doc,
      args: provided as never,
      settings: baseSettings,
      depthOverride: DEPTH,
      subagentLevelOverride: "high",
      agentCatalogOverride: [AGENT],
      runKey: "t-args-special-keys",
    });
    expect(res.ok).toBe(true);
    expect(readResult(res.resultPath)).toContain("proto:ctor");

    const hostile = Object.create(null);
    Object.defineProperty(hostile, "q", {
      enumerable: true,
      get() {
        throw new Error("hostile getter");
      },
    });
    const failed = await executeWorkflow({
      pi,
      ctx: makeCtx(),
      name: "args-echo",
      doc: echoDoc,
      args: hostile as never,
      settings: baseSettings,
      depthOverride: DEPTH,
      subagentLevelOverride: "high",
      agentCatalogOverride: [AGENT],
      runKey: "t-args-hostile-getter",
    });
    expect(failed.status).toBe("failed");
    expect(failed.error).toMatch(/missing required argument: q/);
  });
});

// ---------------------------------------------------------------------------
// Project-agent trust gate (settings-isolated, like the subagent trust tests)
// ---------------------------------------------------------------------------

describe("executeWorkflow — project-agent trust gate", () => {
  let agentDir: string;
  let prevAgentDir: string | undefined;

  const settingsFile = () => join(agentDir, "settings.json");

  beforeEach(() => {
    // Isolate the little-coder settings file the same way the subagent
    // extension's settings/trust tests do: PI_CODING_AGENT_DIR points at a
    // throwaway agent dir, so readSettings() (the gate's trust read) and
    // trustProjectAgents() (the grant write) touch ONLY this file.
    agentDir = mkdtempSync(join(tmpdir(), "wf-trust-settings-"));
    prevAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    __resetSettingsCache();
  });
  afterEach(() => {
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    __resetSettingsCache();
    rmSync(agentDir, { recursive: true, force: true });
  });

  /** A project-scope agent living in <tmp>/proj-<suffix>/.pi/agents/. */
  function projectAgent(name: string, suffix: string): AgentConfig {
    return {
      name,
      description: `project agent ${name}`,
      systemPrompt: "You are a project agent.",
      source: "project",
      filePath: join(tmp, `proj-${suffix}`, ".pi", "agents", `${name}.md`),
    };
  }

  /** The resolved project agents dir the trust store is keyed by. */
  const agentDirOf = (a: AgentConfig): string => resolve(dirname(a.filePath));

  const agentDoc = (agent: string) => ({
    name: `trust-wf-${agent}`,
    nodes: { step: { type: "subagent", agent, task: "do the job" } },
    edges: [],
  });

  it("untrusted project agent + no confirm UI → failed before any node", async () => {
    const proj = projectAgent("proj-agent-a", "a");
    const { pi } = makePi();
    let calls = 0;
    const runAgentFn = async (): Promise<SingleResult> => {
      calls += 1;
      return fakeResult("done");
    };
    const res = await executeWorkflow({
      pi,
      ctx: makeCtx(), // headless: no ui.confirm
      name: agentDoc("proj-agent-a").name,
      doc: agentDoc("proj-agent-a"),
      args: {},
      settings: baseSettings,
      depthOverride: DEPTH,
      subagentLevelOverride: "high",
      agentCatalogOverride: [proj],
      runAgentFn,
      runKey: "t-trust-a",
    });
    expect(res.ok).toBe(false);
    expect(res.status).toBe("failed");
    expect(res.runId).toBeTruthy();
    // The error names the agent, says not trusted, and names the source dir.
    expect(res.error).toContain("proj-agent-a");
    expect(res.error).toContain("not trusted");
    expect(res.error).toContain(agentDirOf(proj));
    expect(calls).toBe(0);
    // A headless run never persists a grant.
    expect(existsSync(settingsFile())).toBe(false);
  });

  it("untrusted + confirmed → proceeds once and persists the trust grant", async () => {
    const proj = projectAgent("proj-agent-b", "b");
    const { pi } = makePi();
    let calls = 0;
    const runAgentFn = async (): Promise<SingleResult> => {
      calls += 1;
      return fakeResult("done");
    };
    const confirms: { title: string; message: string }[] = [];
    const confirm = async (
      title: string,
      message: string,
    ): Promise<boolean> => {
      confirms.push({ title, message });
      return true;
    };
    const res = await executeWorkflow({
      pi,
      ctx: makeCtx({ confirm }),
      name: agentDoc("proj-agent-b").name,
      doc: agentDoc("proj-agent-b"),
      args: {},
      settings: baseSettings,
      depthOverride: DEPTH,
      subagentLevelOverride: "high",
      agentCatalogOverride: [proj],
      runAgentFn,
      runKey: "t-trust-b",
    });
    expect(res.ok).toBe(true);
    expect(res.status).toBe("ok");
    expect(calls).toBe(1);
    // ONE confirm per run, with the standard title + agent + source dir.
    expect(confirms).toHaveLength(1);
    expect(confirms[0].title).toBe("Trust project-local agents?");
    expect(confirms[0].message).toContain("proj-agent-b");
    expect(confirms[0].message).toContain(agentDirOf(proj));
    // The grant is persisted to the isolated settings file.
    expect(existsSync(settingsFile())).toBe(true);
    const saved = JSON.parse(readFileSync(settingsFile(), "utf8")) as {
      little_coder?: { trusted_project_agent_dirs?: unknown };
    };
    expect(saved.little_coder?.trusted_project_agent_dirs).toContain(
      agentDirOf(proj),
    );
  });

  it("away mode suppresses the project-agent trust prompt and fails closed", async () => {
    const proj = projectAgent("proj-agent-away", "away");
    const { pi } = makePi();
    let calls = 0;
    let confirms = 0;
    const runAgentFn = async (): Promise<SingleResult> => {
      calls += 1;
      return fakeResult("done");
    };
    const ctx = makeCtx({
      confirm: async () => {
        confirms += 1;
        return true;
      },
    }) as any;
    ctx.sessionManager = { getSessionId: () => "workflow-away-session" };
    setAwayMode("workflow-away-session", "pass");
    const res = await executeWorkflow({
      pi,
      ctx,
      name: agentDoc(proj.name).name,
      doc: agentDoc(proj.name),
      args: {},
      settings: baseSettings,
      depthOverride: DEPTH,
      subagentLevelOverride: "high",
      agentCatalogOverride: [proj],
      runAgentFn,
      runKey: "t-trust-away",
    });
    expect(res.ok).toBe(false);
    expect(res.error).toContain("/away");
    expect(confirms).toBe(0);
    expect(calls).toBe(0);
  });

  it("untrusted + declined → failed, no node executed, settings unchanged", async () => {
    const proj = projectAgent("proj-agent-c", "c");
    const { pi } = makePi();
    let calls = 0;
    const runAgentFn = async (): Promise<SingleResult> => {
      calls += 1;
      return fakeResult("done");
    };
    const res = await executeWorkflow({
      pi,
      ctx: makeCtx({ confirm: async () => false }),
      name: agentDoc("proj-agent-c").name,
      doc: agentDoc("proj-agent-c"),
      args: {},
      settings: baseSettings,
      depthOverride: DEPTH,
      subagentLevelOverride: "high",
      agentCatalogOverride: [proj],
      runAgentFn,
      runKey: "t-trust-c",
    });
    expect(res.ok).toBe(false);
    expect(res.status).toBe("failed");
    expect(res.error).toContain("proj-agent-c");
    expect(res.error).toContain("not trusted");
    expect(res.error).toContain(agentDirOf(proj));
    expect(calls).toBe(0);
    expect(existsSync(settingsFile())).toBe(false);
  });

  it("pre-trusted dir → proceeds without any confirm", async () => {
    const proj = projectAgent("proj-agent-d", "d");
    writeFileSync(
      settingsFile(),
      JSON.stringify({
        little_coder: { trusted_project_agent_dirs: [agentDirOf(proj)] },
      }),
    );
    __resetSettingsCache();
    const { pi } = makePi();
    let calls = 0;
    const runAgentFn = async (): Promise<SingleResult> => {
      calls += 1;
      return fakeResult("done");
    };
    const confirms: string[] = [];
    const confirm = async (title: string): Promise<boolean> => {
      confirms.push(title);
      return true;
    };
    const res = await executeWorkflow({
      pi,
      ctx: makeCtx({ confirm }),
      name: agentDoc("proj-agent-d").name,
      doc: agentDoc("proj-agent-d"),
      args: {},
      settings: baseSettings,
      depthOverride: DEPTH,
      subagentLevelOverride: "high",
      agentCatalogOverride: [proj],
      runAgentFn,
      runKey: "t-trust-d",
    });
    expect(res.ok).toBe(true);
    expect(res.status).toBe("ok");
    expect(calls).toBe(1);
    expect(confirms).toEqual([]);
  });

  it("a run referencing only non-project agents never consults trust", async () => {
    const { pi } = makePi();
    let calls = 0;
    const runAgentFn = async (): Promise<SingleResult> => {
      calls += 1;
      return fakeResult("done");
    };
    const confirms: string[] = [];
    const confirm = async (title: string): Promise<boolean> => {
      confirms.push(title);
      return true;
    };
    const res = await executeWorkflow({
      pi,
      ctx: makeCtx({ confirm }),
      name: "trust-wf-fake-agent",
      doc: {
        name: "trust-wf-fake-agent",
        nodes: { step: { type: "subagent", agent: "fake-agent", task: "x" } },
        edges: [],
      },
      args: {},
      settings: baseSettings,
      depthOverride: DEPTH,
      subagentLevelOverride: "high",
      agentCatalogOverride: [AGENT], // source "user" — no project agents
      runAgentFn,
      runKey: "t-trust-e",
    });
    expect(res.ok).toBe(true);
    expect(res.status).toBe("ok");
    expect(calls).toBe(1);
    // Empty settings (no file in the isolated agent dir), no confirm.
    expect(confirms).toEqual([]);
    expect(existsSync(settingsFile())).toBe(false);
  });

  it("a throwing trust confirmation resolves as a failed, ledgered run", async () => {
    const proj = projectAgent("proj-agent-throw", "throw");
    const { pi, entries } = makePi();
    const res = await executeWorkflow({
      pi,
      ctx: makeCtx({
        confirm: async () => {
          throw new Error("confirm exploded");
        },
      }),
      name: agentDoc(proj.name).name,
      doc: agentDoc(proj.name),
      args: {},
      settings: baseSettings,
      depthOverride: DEPTH,
      subagentLevelOverride: "high",
      agentCatalogOverride: [proj],
      runKey: "t-trust-throw",
    });
    expect(res.ok).toBe(false);
    expect(res.status).toBe("failed");
    expect(res.error).toBe("confirm exploded");
    expectFailedSidecars(res, entries);
  });

  it("stopWorkflowRun aborts a pending trust confirmation", async () => {
    const proj = projectAgent("proj-agent-stop", "stop");
    const { pi, entries } = makePi();
    const runKey = "t-trust-stop";
    let confirmCalls = 0;
    let confirmSignal: AbortSignal | undefined;
    let resolveConfirm: ((approved: boolean) => void) | undefined;
    const confirm = (
      _title: string,
      _message: string,
      opts?: { signal?: AbortSignal },
    ): Promise<boolean> => {
      confirmCalls += 1;
      confirmSignal = opts?.signal;
      return new Promise<boolean>((resolve) => {
        resolveConfirm = resolve;
      });
    };
    const pending = executeWorkflow({
      pi,
      ctx: makeCtx({ confirm }),
      name: agentDoc(proj.name).name,
      doc: agentDoc(proj.name),
      args: {},
      settings: baseSettings,
      depthOverride: DEPTH,
      subagentLevelOverride: "high",
      agentCatalogOverride: [proj],
      runKey,
    });
    await waitUntil(
      () => confirmCalls === 1,
      3000,
      "the project-agent trust confirmation to open",
    );
    expect(getActiveRun(runKey)).toBeTruthy();
    expect(stopWorkflowRun(runKey)).toBe(1);
    expect(confirmSignal?.aborted).toBe(true);
    const res = await pending;
    expect(res.ok).toBe(false);
    expect(res.status).toBe("failed");
    expect(res.error).toBe("aborted (workflow stopped)");
    expectFailedSidecars(res, entries);
    expect(getActiveRun(runKey)).toBeUndefined();
    resolveConfirm?.(true);
  });
});

// ---------------------------------------------------------------------------
// Preflight / execution failure branches
// ---------------------------------------------------------------------------

describe("executeWorkflow — preflight / execution failure branches", () => {
  const singleAgentDoc = (agent: string, name: string) => ({
    name,
    nodes: { step: { type: "subagent", agent, task: "x" } },
    edges: [],
  });

  it("unknown agent pre-check fails the run before any node", async () => {
    const { pi, entries } = makePi();
    let calls = 0;
    const runAgentFn = async (): Promise<SingleResult> => {
      calls += 1;
      return fakeResult("x");
    };
    const res = await executeWorkflow({
      pi,
      ctx: makeCtx(),
      name: "one-ghost-agent",
      doc: singleAgentDoc("ghost-agent", "one-ghost-agent"),
      args: {},
      settings: baseSettings,
      depthOverride: DEPTH,
      subagentLevelOverride: "high",
      agentCatalogOverride: [AGENT], // no "ghost-agent" in the catalog
      runAgentFn,
      runKey: "t-unknown-agent",
    });
    expect(res.ok).toBe(false);
    expect(res.status).toBe("failed");
    expect(res.error).toBe("unknown agent(s): ghost-agent");
    expect(calls).toBe(0);
    expectFailedSidecars(res, entries);
  });

  it("a throwing agent catalog discovery failure is terminal and ledgered", async () => {
    const { pi, entries } = makePi();
    const catalog = {
      map: () => {
        throw new Error("catalog exploded");
      },
    } as unknown as AgentConfig[];
    const res = await executeWorkflow({
      pi,
      ctx: makeCtx(),
      name: "discovery-throw",
      doc: singleAgentDoc("fake-agent", "discovery-throw"),
      args: {},
      settings: baseSettings,
      depthOverride: DEPTH,
      subagentLevelOverride: "high",
      agentCatalogOverride: catalog,
      runKey: "t-discovery-throw",
    });
    expect(res.ok).toBe(false);
    expect(res.status).toBe("failed");
    expect(res.error).toBe("catalog exploded");
    expectFailedSidecars(res, entries);
  });

  it("a rejecting runAgentFn fails the run and surfaces the thrown error", async () => {
    const { pi } = makePi();
    const runAgentFn = async (): Promise<SingleResult> => {
      throw new Error("spawn exploded");
    };
    const res = await executeWorkflow({
      pi,
      ctx: makeCtx(),
      name: "throwing-wf",
      doc: singleAgentDoc("fake-agent", "throwing-wf"),
      args: {},
      settings: baseSettings,
      depthOverride: DEPTH,
      subagentLevelOverride: "high",
      agentCatalogOverride: [AGENT],
      runAgentFn,
      runKey: "t-throwing-agent",
    });
    expect(res.ok).toBe(false);
    expect(res.status).toBe("failed");
    expect(res.error).toBe("spawn exploded");
    // The on-disk marker carries the same error.
    const marker = readRunState(join(tmp, "delegations"), res.runId);
    expect(marker?.status).toBe("failed");
    expect(marker?.error).toBe("spawn exploded");
  });

  it("a subagent failure result fails the node with its error message", async () => {
    const { pi } = makePi();
    const notifications: string[] = [];
    const runAgentFn = async (opts: RunAgentOptions): Promise<SingleResult> =>
      makeFailureResult("fake-agent", "user", opts.task, "boom from agent");
    const res = await executeWorkflow({
      pi,
      ctx: makeCtx({ notify: (m) => notifications.push(m) }),
      name: "failing-wf",
      doc: singleAgentDoc("fake-agent", "failing-wf"),
      args: {},
      settings: baseSettings,
      depthOverride: DEPTH,
      subagentLevelOverride: "high",
      agentCatalogOverride: [AGENT],
      runAgentFn,
      runKey: "t-failing-agent",
    });
    expect(res.ok).toBe(false);
    expect(res.status).toBe("failed");
    expect(res.error).toBe("boom from agent");
    // Node + run markers record the failure.
    const marker = readRunState(join(tmp, "delegations"), res.runId);
    expect(marker?.status).toBe("failed");
    expect(marker?.error).toBe("boom from agent");
    expect(marker?.nodes?.step?.status).toBe("failed");
    expect(marker?.nodes?.step?.error).toBe("boom from agent");
    // The user-visible summary names the node and the failure text.
    expect(notifications.at(-1)).toBe(
      `Workflow "failing-wf" failed at step: boom from agent (run ${res.runId}).`,
    );
  });

  it("canUseSubagentTool === false fails with 'delegation disabled' before any node", async () => {
    const { pi, entries } = makePi();
    let calls = 0;
    const runAgentFn = async (): Promise<SingleResult> => {
      calls += 1;
      return fakeResult("x");
    };
    const res = await executeWorkflow({
      pi,
      ctx: makeCtx(),
      name: "delegation-off-wf",
      doc: singleAgentDoc("fake-agent", "delegation-off-wf"),
      args: {},
      settings: baseSettings,
      depthOverride: { ...DEPTH, canUseSubagentTool: false },
      subagentLevelOverride: "high",
      agentCatalogOverride: [AGENT],
      runAgentFn,
      runKey: "t-delegation-off",
    });
    expect(res.ok).toBe(false);
    expect(res.status).toBe("failed");
    expect(res.error).toBe("delegation disabled");
    expect(calls).toBe(0);
    expectFailedSidecars(res, entries);
  });

  it("subagent level 'off' fails with 'subagents off' before any node", async () => {
    const { pi, entries } = makePi();
    let calls = 0;
    const runAgentFn = async (): Promise<SingleResult> => {
      calls += 1;
      return fakeResult("x");
    };
    const res = await executeWorkflow({
      pi,
      ctx: makeCtx(),
      name: "subagents-off-wf",
      doc: singleAgentDoc("fake-agent", "subagents-off-wf"),
      args: {},
      settings: baseSettings,
      depthOverride: DEPTH,
      subagentLevelOverride: "off",
      agentCatalogOverride: [AGENT],
      runAgentFn,
      runKey: "t-subagents-off",
    });
    expect(res.ok).toBe(false);
    expect(res.status).toBe("failed");
    expect(res.error).toBe("subagents off");
    expect(calls).toBe(0);
    expectFailedSidecars(res, entries);
  });

  it("a gate with no select UI ends the run 'rejected' (headless, no hang)", async () => {
    const { pi, entries } = makePi();
    const res = await executeWorkflow({
      pi,
      ctx: makeCtx(), // no ui.select — headless
      name: "gate-doc",
      doc: gateDoc,
      args: {},
      settings: baseSettings,
      depthOverride: DEPTH,
      subagentLevelOverride: "high",
      agentCatalogOverride: [AGENT],
      runKey: "t-headless-gate",
    });
    expect(res.ok).toBe(false);
    expect(res.status).toBe("rejected");
    // The downstream node never ran.
    expect(entries.some((e) => e.data?.phase === "done")).toBe(false);
    // The gate node and the run itself end as "rejected" in the marker.
    const marker = readRunState(join(tmp, "delegations"), res.runId);
    expect(marker?.status).toBe("rejected");
    expect(marker?.nodes?.approve?.status).toBe("rejected");
  });
});

// ---------------------------------------------------------------------------
// resolveArgs — explicit "" / absent, observed through a subagent echo node
// ---------------------------------------------------------------------------

describe("executeWorkflow — resolveArgs through a subagent echo node", () => {
  const echoDoc = (args: Record<string, unknown>) => ({
    name: "args-echo-subagent",
    args,
    nodes: {
      echo: { type: "subagent", agent: "fake-agent", task: "{{args.x}}" },
    },
    edges: [],
  });

  async function runEcho(
    argsDecl: Record<string, unknown>,
    provided: Record<string, string>,
    runKey: string,
  ) {
    const { pi } = makePi();
    const tasks: string[] = [];
    const runAgentFn = async (opts: RunAgentOptions): Promise<SingleResult> => {
      tasks.push(opts.task);
      return fakeResult(`echo:<${opts.task}>`);
    };
    const res = await executeWorkflow({
      pi,
      ctx: makeCtx(),
      name: "args-echo-subagent",
      doc: echoDoc(argsDecl),
      args: provided,
      settings: baseSettings,
      depthOverride: DEPTH,
      subagentLevelOverride: "high",
      agentCatalogOverride: [AGENT],
      runAgentFn,
      runKey,
    });
    return { res, tasks };
  }

  it("applies the declared default when a required arg is explicitly ''", async () => {
    const { res, tasks } = await runEcho(
      { x: { type: "string", required: true, default: "dv" } },
      { x: "" },
      "t-args-echo-default",
    );
    expect(res.ok).toBe(true);
    expect(res.status).toBe("ok");
    // The fake's task template is exactly {{args.x}} → it received the default.
    expect(tasks).toEqual(["dv"]);
    expect(readResult(res.resultPath)).toContain("echo:<dv>");
  });

  it("resolves an optional absent arg to '' (the fake receives the empty string)", async () => {
    const { res, tasks } = await runEcho(
      { x: { type: "string" } },
      {},
      "t-args-echo-optional",
    );
    expect(res.ok).toBe(true);
    expect(res.status).toBe("ok");
    expect(tasks).toEqual([""]);
    expect(readResult(res.resultPath)).toContain("echo:<>");
  });
});

// ---------------------------------------------------------------------------
// /workflow-stop reaching every concurrent run for one runKey
// ---------------------------------------------------------------------------

describe("executeWorkflow — /workflow-stop reaches every concurrent run", () => {
  it("stops BOTH overlapping runs for one runKey and returns 2", async () => {
    const { pi } = makePi();
    const runKey = "t-concurrent-stop";

    // run1: parks on its gate prompt.
    const s1 = deferredSelect();
    const p1 = executeWorkflow({
      pi,
      ctx: makeCtx({ select: s1.select }),
      name: "gate-doc",
      doc: gateDoc,
      args: {},
      settings: baseSettings,
      depthOverride: DEPTH,
      subagentLevelOverride: "high",
      agentCatalogOverride: [AGENT],
      runKey,
    });
    await waitUntil(
      () => s1.state.calls === 1,
      3000,
      "run 1 to park on its gate",
    );

    // run2: a DIFFERENT doc, the SAME runKey — also parks on its gate.
    const s2 = deferredSelect();
    const p2 = executeWorkflow({
      pi,
      ctx: makeCtx({ select: s2.select }),
      name: "gate-doc-2",
      doc: gateDoc2,
      args: {},
      settings: baseSettings,
      depthOverride: DEPTH,
      subagentLevelOverride: "high",
      agentCatalogOverride: [AGENT],
      runKey,
    });
    await waitUntil(
      () => s2.state.calls === 1,
      3000,
      "run 2 to park on its gate too",
    );

    // Two in-flight runs share the runKey — the stop reaches both.
    expect(getActiveRun(runKey)).toBeTruthy();
    expect(stopWorkflowRun(runKey)).toBe(2);

    const [res1, res2] = await Promise.all([p1, p2]);
    for (const res of [res1, res2]) {
      expect(res.ok).toBe(false);
      expect(res.status).toBe("failed");
      expect(res.error).toMatch(/aborted \(workflow stopped\)/);
    }
    // Both registry entries cleaned up after termination.
    expect(getActiveRun(runKey)).toBeUndefined();
    expect(stopWorkflowRun(runKey)).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Map fan-out: failing item + empty source
// ---------------------------------------------------------------------------

describe("executeWorkflow — map fan-out: failing item and empty source", () => {
  it("a failing map item fails the run with the item-indexed error", async () => {
    const { pi } = makePi();
    const notifications: string[] = [];
    const doc = {
      name: "map-fail",
      nodes: {
        source: { type: "code", code: "(ctx) => ['a','b','c']" },
        worker: {
          type: "subagent",
          agent: "fake-agent",
          task: "Process {{item}} ({{index}}/{{count}})",
        },
      },
      edges: [{ from: "source", to: "worker", kind: "map" }],
    };
    const runAgentFn = async (opts: RunAgentOptions): Promise<SingleResult> => {
      const item = itemFromTask(opts.task);
      if (item === "b")
        return makeFailureResult("fake-agent", "user", opts.task, "boom-b");
      return fakeResult(`processed:${item}`);
    };
    const res = await executeWorkflow({
      pi,
      ctx: makeCtx({ notify: (m) => notifications.push(m) }),
      name: "map-fail",
      doc,
      args: {},
      settings: baseSettings,
      depthOverride: DEPTH,
      subagentLevelOverride: "high",
      agentCatalogOverride: [AGENT],
      runAgentFn,
      runKey: "t-map-fail",
    });
    expect(res.ok).toBe(false);
    expect(res.status).toBe("failed");
    // The fan-out names the node + the failing item's index.
    expect(res.error).toBe("worker[1]: boom-b");
    // Marker: run + node both record the same error.
    const marker = readRunState(join(tmp, "delegations"), res.runId);
    expect(marker?.status).toBe("failed");
    expect(marker?.error).toBe("worker[1]: boom-b");
    expect(marker?.nodes?.worker?.status).toBe("failed");
    expect(marker?.nodes?.worker?.error).toBe("worker[1]: boom-b");
    // The summary names the node + failure text, and — because the source
    // node completed — offers a resume that reuses it.
    expect(notifications.at(-1)).toBe(
      `Workflow "map-fail" failed at worker: worker[1]: boom-b (run ${res.runId}). ` +
        `Resume where it left off: /workflow-resume ${res.runId} (reuses the 1 completed node).`,
    );
  });

  it("an empty map source runs the target 0 times and joins to ''", async () => {
    const { pi } = makePi();
    const doc = {
      name: "map-empty",
      nodes: {
        source: { type: "code", code: "(ctx) => ''" },
        sp: { type: "split", input: "source", delimiter: ",", dropEmpty: true },
        worker: {
          type: "subagent",
          agent: "fake-agent",
          task: "Process {{item}}",
        },
        out: { type: "join", input: "worker", delimiter: " | " },
      },
      edges: [
        { from: "source", to: "sp" },
        { from: "sp", to: "worker", kind: "map" },
        { from: "worker", to: "out" },
      ],
    };
    let calls = 0;
    const runAgentFn = async (): Promise<SingleResult> => {
      calls += 1;
      return fakeResult("should-not-run");
    };
    const res = await executeWorkflow({
      pi,
      ctx: makeCtx(),
      name: "map-empty",
      doc,
      args: {},
      settings: baseSettings,
      depthOverride: DEPTH,
      subagentLevelOverride: "high",
      agentCatalogOverride: [AGENT],
      runAgentFn,
      runKey: "t-map-empty",
    });
    expect(res.ok).toBe(true);
    expect(res.status).toBe("ok");
    // The split of '' (dropEmpty) yields [] → the map target never runs.
    expect(calls).toBe(0);
    // The downstream join saw [] — join of an empty array is ''.
    expect(readPhaseOutput(join(tmp, "delegations"), res.runId, "out")).toBe(
      JSON.stringify(""),
    );
    expect(readResult(res.resultPath)).toContain("## out");
    expect(readResult(res.resultPath)).not.toContain("should-not-run");
  });
});

// ---------------------------------------------------------------------------
// Resume seed edges
// ---------------------------------------------------------------------------

describe("executeWorkflow — resume seed edges", () => {
  it("re-runs a switch node whose seeded value no longer matches any case", async () => {
    const doc = {
      name: "switch-resume",
      nodes: {
        src: { type: "code", code: "(ctx) => 'a'" },
        route: {
          type: "switch",
          input: "{{src}}",
          cases: [
            { label: "a", equals: "a" },
            { label: "b", equals: "b" },
          ],
        },
        outA: { type: "code", code: "(ctx) => 'A branch ran'" },
        outB: { type: "subagent", agent: "fake-agent", task: "B: {{route}}" },
      },
      edges: [
        { from: "src", to: "route" },
        { from: "route", to: "outA", label: "a" },
        { from: "route", to: "outB", label: "b" },
      ],
    };
    const { pi } = makePi();
    let calls = 0;
    const runAgentFn = async (): Promise<SingleResult> => {
      calls += 1;
      return fakeResult(`out-${calls}`);
    };
    const res = await executeWorkflow({
      pi,
      ctx: makeCtx(),
      name: "switch-resume",
      doc,
      args: {},
      settings: baseSettings,
      depthOverride: DEPTH,
      subagentLevelOverride: "high",
      agentCatalogOverride: [AGENT],
      runAgentFn,
      runKey: "t-switch-resume-mismatch",
      resume: {
        fromRunId: "wf-orig",
        seedValues: new Map<string, string | string[]>([["route", "zzz"]]),
      },
    });
    expect(res.ok).toBe(true);
    expect(res.status).toBe("ok");
    // The stale seed ("zzz" matches no case) was DROPPED: the switch re-ran
    // against the live value ('a') → branch "a" — so the pruned subagent
    // never spawned and branch "a"'s code node ran fresh.
    expect(calls).toBe(0);
    expect(readResult(res.resultPath)).toContain("A branch ran");
    expect(readRunState(join(tmp, "delegations"), res.runId)?.resumedFrom).toBe(
      "wf-orig",
    );
  });

  it("treats seed values as opaque (never JSON-parsed, never throws)", async () => {
    // The file-level malformed-JSON drop happens in /workflow-resume (see
    // index.test.ts, the n3 "not valid json {" case); at the runner level a
    // seed is an opaque value — a garbage-looking string is used as-is.
    const doc = {
      name: "resume-opaque",
      nodes: {
        up: { type: "code", code: "(ctx) => 'original'" },
        down: { type: "code", code: "(ctx) => 'down:' + ctx.inputs.up" },
      },
      edges: [{ from: "up", to: "down" }],
    };
    const { pi } = makePi();
    const res = await executeWorkflow({
      pi,
      ctx: makeCtx(),
      name: "resume-opaque",
      doc,
      args: {},
      settings: baseSettings,
      depthOverride: DEPTH,
      subagentLevelOverride: "high",
      agentCatalogOverride: [AGENT],
      runKey: "t-resume-opaque",
      resume: {
        fromRunId: "wf-orig",
        seedValues: new Map<string, string | string[]>([
          ["up", "not valid json {"],
        ]),
      },
    });
    expect(res.ok).toBe(true);
    expect(res.status).toBe("ok");
    // The seeded value is used as-is downstream (no throw, no parse).
    expect(readResult(res.resultPath)).toContain("down:not valid json {");
  });
});

// ---------------------------------------------------------------------------
// Run-state marker node statuses
// ---------------------------------------------------------------------------

describe("executeWorkflow — run-state marker node statuses", () => {
  it("records pruned-branch nodes as 'skipped' in the state.json marker", async () => {
    const { pi } = makePi();
    const res = await executeWorkflow({
      pi,
      ctx: makeCtx({ select: async () => "Approve" as string }),
      name: "pruned-gate",
      doc: prunedGateDoc,
      args: {},
      settings: baseSettings,
      depthOverride: DEPTH,
      subagentLevelOverride: "high",
      agentCatalogOverride: [AGENT],
      runKey: "t-marker-skipped",
    });
    expect(res.ok).toBe(true);
    expect(res.status).toBe("ok");
    const marker = readRunState(join(tmp, "delegations"), res.runId);
    expect(marker?.status).toBe("ok");
    expect(marker?.nodes?.src?.status).toBe("ok");
    expect(marker?.nodes?.route?.status).toBe("ok");
    // The pruned branch (unmatched switch case) is recorded as 'skipped'.
    expect(marker?.nodes?.bugBranch?.status).toBe("skipped");
    expect(marker?.nodes?.gate?.status).toBe("skipped");
    expect(marker?.nodes?.otherBranch?.status).toBe("ok");
    expect(marker?.nodes?.sink?.status).toBe("ok");
  });
});

// ---------------------------------------------------------------------------
// if nodes (authoring sugar) + action nodes (the side-effect primitive)
// ---------------------------------------------------------------------------

/** `flag` decides which branch runs; both branches end in a code node. */
function ifRoutingDoc(flag: string) {
  return {
    name: "if-routing",
    nodes: {
      flag: { type: "code", code: `(ctx) => ${JSON.stringify(flag)}` },
      check: { type: "if", input: "{{flag}}", equals: "go" },
      yes: { type: "code", code: "(ctx) => 'YES'" },
      no: { type: "subagent", agent: "fake-agent", task: "NO branch" },
      sink: {
        type: "code",
        code: "(ctx) => 'sink:' + (ctx.inputs.yes || '') + (ctx.inputs.no || '')",
      },
    },
    edges: [
      { from: "flag", to: "check" },
      { from: "check", to: "yes", label: "true" },
      { from: "check", to: "no", label: "false" },
      { from: "yes", to: "sink" },
      { from: "no", to: "sink" },
    ],
  };
}

describe("executeWorkflow — if nodes", () => {
  async function run(flag: string, runKey: string) {
    const { pi } = makePi();
    const tasks: string[] = [];
    const res = await executeWorkflow({
      pi,
      ctx: makeCtx(),
      name: "if-routing",
      doc: ifRoutingDoc(flag),
      args: {},
      settings: baseSettings,
      depthOverride: DEPTH,
      subagentLevelOverride: "high",
      agentCatalogOverride: [AGENT],
      runAgentFn: async (o: RunAgentOptions) => {
        tasks.push(o.task);
        return fakeResult("spawned");
      },
      runKey,
    });
    return { res, tasks };
  }

  it("routes the true branch (predicate matches) without a subagent spawn", async () => {
    const { res, tasks } = await run("go", "t-if-true");
    expect(res.ok).toBe(true);
    expect(tasks).toEqual([]);
    expect(readResult(res.resultPath)).toContain("sink:YES");
  });

  it("routes the false branch and prunes the true one", async () => {
    const { res, tasks } = await run("stop", "t-if-false");
    expect(res.ok).toBe(true);
    expect(tasks).toEqual(["NO branch"]);
    expect(readResult(res.resultPath)).toContain("sink:spawned");
  });

  it("an empty-value if takes the false branch (truthiness sugar)", async () => {
    const { pi } = makePi();
    const doc = {
      name: "if-truthy",
      nodes: {
        empty: { type: "code", code: "(ctx) => ''" },
        check: { type: "if", input: "{{empty}}" },
        yes: { type: "code", code: "(ctx) => 'YES'" },
        no: { type: "code", code: "(ctx) => 'NO'" },
      },
      edges: [
        { from: "empty", to: "check" },
        { from: "check", to: "yes", label: "true" },
        { from: "check", to: "no", label: "false" },
      ],
    };
    const res = await executeWorkflow({
      pi,
      ctx: makeCtx(),
      name: "if-truthy",
      doc,
      args: {},
      settings: baseSettings,
      depthOverride: DEPTH,
      subagentLevelOverride: "high",
      agentCatalogOverride: [AGENT],
      runKey: "t-if-truthy",
    });
    expect(res.ok).toBe(true);
    expect(readResult(res.resultPath)).toContain("NO");
  });
});

describe("executeWorkflow — action nodes", () => {
  function notifyDoc(message: string) {
    return {
      name: "act-notify",
      nodes: {
        src: { type: "code", code: "(ctx) => 'hi'" },
        ping: { type: "action", action: "notify", message },
      },
      edges: [{ from: "src", to: "ping" }],
    };
  }

  async function runNotify(
    doc: unknown,
    runKey: string,
    opts: {
      signal?: AbortSignal;
      notify?: (m: string, l?: "info" | "warning" | "error") => void;
    } = {},
  ) {
    const { pi } = makePi();
    const res = await executeWorkflow({
      pi,
      ctx: { ...makeCtx({ notify: opts.notify }), signal: opts.signal },
      name: "act-notify",
      doc: doc as never,
      args: {},
      settings: baseSettings,
      depthOverride: DEPTH,
      subagentLevelOverride: "high",
      agentCatalogOverride: [AGENT],
      runKey,
    });
    return res;
  }

  it("notify fires ctx.ui.notify with the rendered message", async () => {
    const seen: string[] = [];
    const res = await runNotify(notifyDoc("done: {{src}}"), "t-act-notify", {
      notify: (m) => seen.push(m),
    });
    expect(res.ok).toBe(true);
    // The node's own notify + the run's terminal summary notify.
    expect(seen).toContain("done: hi");
    expect(seen.some((m) => m.includes('Workflow "act-notify" finished'))).toBe(
      true,
    );
  });

  it("falls back to the pi events channel when the ctx has no ui", async () => {
    const { pi } = makePi();
    const emitted: unknown[] = [];
    (
      pi as never as { events: { emit: (c: string, d: unknown) => void } }
    ).events.emit = (channel: string, data: unknown) => {
      if (channel === "notify") emitted.push(data);
    };
    const res = await executeWorkflow({
      pi,
      ctx: { cwd: tmp, delegationDir: join(tmp, "delegations") },
      name: "act-notify",
      doc: notifyDoc("headless {{src}}") as never,
      args: {},
      settings: baseSettings,
      depthOverride: DEPTH,
      subagentLevelOverride: "high",
      agentCatalogOverride: [AGENT],
      runKey: "t-act-notify-headless",
    });
    expect(res.ok).toBe(true);
    expect(emitted).toEqual([{ message: "headless hi", type: "info" }]);
  });

  it("an abort before the notify node means the notify never fires", async () => {
    const seen: string[] = [];
    const ac = new AbortController();
    ac.abort();
    const res = await runNotify(notifyDoc("should not fire"), "t-act-abort", {
      signal: ac.signal,
      notify: (m) => seen.push(m),
    });
    expect(res.ok).toBe(false);
    expect(seen.some((m) => m === "should not fire")).toBe(false);
  });

  it("write_file writes the rendered content under the cwd (default file mode)", async () => {
    const { pi } = makePi();
    const res = await executeWorkflow({
      pi,
      ctx: makeCtx(),
      name: "act-write",
      doc: {
        name: "act-write",
        nodes: {
          src: { type: "code", code: "(ctx) => 'BODY'" },
          w: {
            type: "action",
            action: "write_file",
            path: "out/spec.md",
            content: "# T\n\n{{src}}\n",
          },
        },
        edges: [{ from: "src", to: "w" }],
      } as never,
      args: {},
      settings: baseSettings,
      depthOverride: DEPTH,
      subagentLevelOverride: "high",
      agentCatalogOverride: [AGENT],
      runKey: "t-act-write",
    });
    expect(res.ok).toBe(true);
    const file = join(tmp, "out", "spec.md");
    expect(existsSync(file)).toBe(true);
    expect(readFileSync(file, "utf8")).toBe("# T\n\nBODY\n");
    // New artifacts use the explicit 0644 policy, not the temp file's 0600.
    expect(statSync(file).mode & 0o777).toBe(0o644);
    // The node's value is the RESOLVED path, so a downstream ref can name the
    // file unambiguously whatever the author wrote.
    expect(readResult(res.resultPath)).toContain(join(tmp, "out", "spec.md"));
  });

  it("write_file uses an explicit mode independent of umask and preserves existing modes", async () => {
    const previousUmask = process.umask(0o077);
    const runWrite = (path: string, runKey: string) => {
      const { pi } = makePi();
      return executeWorkflow({
        pi,
        ctx: makeCtx(),
        name: runKey,
        doc: {
          name: runKey,
          nodes: {
            w: {
              type: "action",
              action: "write_file",
              path,
              content: "replacement",
            },
          },
          edges: [],
        } as never,
        args: {},
        settings: baseSettings,
        depthOverride: DEPTH,
        subagentLevelOverride: "high",
        agentCatalogOverride: [AGENT],
        runKey,
      });
    };
    try {
      const created = await runWrite("mode-created.md", "t-act-mode-created");
      expect(created.ok).toBe(true);
      expect(statSync(join(tmp, "mode-created.md")).mode & 0o777).toBe(0o644);

      const existing = join(tmp, "mode-existing.md");
      writeFileSync(existing, "old", { mode: 0o600 });
      const updated = await runWrite("mode-existing.md", "t-act-mode-existing");
      expect(updated.ok).toBe(true);
      expect(readFileSync(existing, "utf8")).toBe("replacement");
      expect(statSync(existing).mode & 0o777).toBe(0o600);
    } finally {
      process.umask(previousUmask);
    }
  });

  it("write_file rejects final symlinks and hard-linked inodes", async () => {
    const { pi } = makePi();
    const outside = mkdtempSync(join(tmpdir(), "wf-write-outside-"));
    const outsideFile = join(outside, "secret.md");
    writeFileSync(outsideFile, "outside-precious");
    const runWrite = (path: string, runKey: string) =>
      executeWorkflow({
        pi,
        ctx: makeCtx(),
        name: runKey,
        doc: {
          name: runKey,
          nodes: {
            w: { type: "action", action: "write_file", path, content: "new" },
          },
          edges: [],
        } as never,
        args: {},
        settings: baseSettings,
        depthOverride: DEPTH,
        subagentLevelOverride: "high",
        agentCatalogOverride: [AGENT],
        runKey,
      });
    try {
      symlinkSync(outsideFile, join(tmp, "linked.md"));
      const linked = await runWrite("linked.md", "t-act-final-link");
      expect(linked.ok).toBe(false);
      expect(readFileSync(outsideFile, "utf8")).toBe("outside-precious");
      expect(lstatSync(join(tmp, "linked.md")).isSymbolicLink()).toBe(true);

      const missing = join(tmp, "missing-target");
      symlinkSync(missing, join(tmp, "dangling.md"));
      const dangling = await runWrite("dangling.md", "t-act-dangling-link");
      expect(dangling.ok).toBe(false);
      expect(existsSync(missing)).toBe(false);
      expect(lstatSync(join(tmp, "dangling.md")).isSymbolicLink()).toBe(true);

      linkSync(outsideFile, join(tmp, "hard.md"));
      const hard = await runWrite("hard.md", "t-act-hard-link");
      expect(hard.ok).toBe(false);
      expect(readFileSync(outsideFile, "utf8")).toBe("outside-precious");
      expect(statSync(join(tmp, "hard.md")).nlink).toBe(2);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("a path escaping the cwd fails the node and writes nothing", async () => {
    const { pi } = makePi();
    const escape = join(dirname(tmp), "escaped-lc-test.md");
    if (existsSync(escape)) rmSync(escape);
    const res = await executeWorkflow({
      pi,
      ctx: makeCtx(),
      name: "act-escape",
      doc: {
        name: "act-escape",
        nodes: {
          w: {
            type: "action",
            action: "write_file",
            path: escape,
            content: "nope",
          },
        },
        edges: [],
      } as never,
      args: {},
      settings: baseSettings,
      depthOverride: DEPTH,
      subagentLevelOverride: "high",
      agentCatalogOverride: [AGENT],
      runKey: "t-act-escape",
    });
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/stay inside the working directory/);
    expect(existsSync(escape)).toBe(false);
  });

  it("an empty path fails the node with a clear message (validator allows it)", async () => {
    const { pi } = makePi();
    const res = await executeWorkflow({
      pi,
      ctx: makeCtx(),
      name: "act-empty-path",
      doc: {
        name: "act-empty-path",
        nodes: {
          w: { type: "action", action: "write_file", path: "", content: "x" },
        },
        edges: [],
      } as never,
      args: {},
      settings: baseSettings,
      depthOverride: DEPTH,
      subagentLevelOverride: "high",
      agentCatalogOverride: [AGENT],
      runKey: "t-act-empty-path",
    });
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/must be non-empty/);
  });

  it("plan_phase enter/exit drives the plannotator handshake", async () => {
    const { pi, planModeRequests } = makePi();
    const res = await executeWorkflow({
      pi,
      ctx: makeCtx(),
      name: "act-plan",
      doc: {
        name: "act-plan",
        nodes: {
          in: { type: "action", action: "plan_phase", op: "enter" },
          work: { type: "code", code: "(ctx) => 'w'" },
          out: { type: "action", action: "plan_phase", op: "exit" },
        },
        edges: [
          { from: "in", to: "work" },
          { from: "work", to: "out" },
        ],
      } as never,
      args: {},
      settings: baseSettings,
      depthOverride: DEPTH,
      subagentLevelOverride: "high",
      agentCatalogOverride: [AGENT],
      runKey: "t-act-plan",
    });
    expect(res.ok).toBe(true);
    expect(planModeRequests).toEqual(["enter", "exit"]);
  });

  it("a run that entered the phase always leaves it, even when it fails after", async () => {
    const { pi, planModeRequests } = makePi();
    const res = await executeWorkflow({
      pi,
      ctx: makeCtx(),
      name: "act-plan-leak",
      doc: {
        name: "act-plan-leak",
        nodes: {
          in: { type: "action", action: "plan_phase", op: "enter" },
          boom: { type: "code", code: "(ctx) => { throw new Error('boom'); }" },
        },
        edges: [{ from: "in", to: "boom" }],
      } as never,
      args: {},
      settings: baseSettings,
      depthOverride: DEPTH,
      subagentLevelOverride: "high",
      agentCatalogOverride: [AGENT],
      runKey: "t-act-plan-leak",
    });
    expect(res.ok).toBe(false);
    // enter from the node + the finally's release valve — no leaked phase.
    expect(planModeRequests).toEqual(["enter", "exit"]);
  });

  it("with plannotator absent (no responder) the run is unaffected", async () => {
    const { pi, planModeRequests } = makePi({ respondPlannotator: false });
    const res = await executeWorkflow({
      pi,
      ctx: makeCtx(),
      name: "act-plan-absent",
      doc: {
        name: "act-plan-absent",
        nodes: { n: { type: "action", action: "plan_phase", op: "enter" } },
        edges: [],
      } as never,
      args: {},
      settings: {
        ...baseSettings,
        codeNodeTimeoutMs: baseSettings.codeNodeTimeoutMs,
      },
      depthOverride: DEPTH,
      subagentLevelOverride: "high",
      agentCatalogOverride: [AGENT],
      runKey: "t-act-plan-absent",
    });
    expect(res.ok).toBe(true);
    // Unanswered enter is retried once (bounded) by the shared handshake —
    // still no exit, since nothing ever entered the planning phase.
    expect(planModeRequests).toEqual(["enter", "enter"]);
  });
});

describe("executeWorkflow — approved-audit correctness regressions", () => {
  it("nonce-fences and truncates upstream gate substitutions without changing literal prompt text", async () => {
    const { pi } = makePi();
    let title = "";
    const doc = {
      name: "gate-fenced-prompt",
      nodes: {
        src: { type: "code", code: "(ctx) => 'x'.repeat(70 * 1024)" },
        approve: {
          type: "gate",
          prompt: "Literal approval instructions: {{src}}",
        },
        done: { type: "code", code: "(ctx) => 'done'" },
      },
      edges: [
        { from: "src", to: "approve" },
        { from: "approve", to: "done" },
      ],
    };
    const res = await executeWorkflow({
      pi,
      ctx: makeCtx({
        select: async (prompt) => {
          title = prompt;
          return "Reject";
        },
      }),
      name: doc.name,
      doc,
      args: {},
      settings: baseSettings,
      depthOverride: DEPTH,
      subagentLevelOverride: "high",
      agentCatalogOverride: [AGENT],
      runKey: "t-gate-fenced-prompt",
    });
    expect(res.status).toBe("rejected");
    expect(title.startsWith("Literal approval instructions: ")).toBe(true);
    expect(title).toMatch(/<src nonce="[0-9a-f]{12}">/);
    expect(title).toContain("[TRUNCATED");
    expect(title).toContain("<gated-value nonce=");
  });

  it("rejects a scalar map source instead of treating it as one item", async () => {
    const { pi, entries } = makePi();
    let calls = 0;
    const doc = {
      name: "map-scalar-source",
      nodes: {
        source: { type: "code", code: "(ctx) => 'scalar'" },
        worker: {
          type: "subagent",
          agent: "fake-agent",
          task: "Process {{item}}",
        },
      },
      edges: [{ from: "source", to: "worker", kind: "map" }],
    };
    const res = await executeWorkflow({
      pi,
      ctx: makeCtx(),
      name: doc.name,
      doc,
      args: {},
      settings: baseSettings,
      depthOverride: DEPTH,
      subagentLevelOverride: "high",
      agentCatalogOverride: [AGENT],
      runAgentFn: async (): Promise<SingleResult> => {
        calls += 1;
        return fakeResult("should-not-run");
      },
      runKey: "t-map-scalar-source",
    });
    expect(res.ok).toBe(false);
    expect(res.status).toBe("failed");
    expect(res.error).toMatch(/map source must be an array/);
    expect(calls).toBe(0);
    expectFailedSidecars(res, entries);
  });

  it("stops map-fanned actions through the root controller without ctx.signal", async () => {
    const { pi } = makePi();
    const runKey = "t-action-root-stop";
    const actionMessages: string[] = [];
    let stopCount = 0;
    const ctx = makeCtx({
      notify: (message) => {
        if (!message.startsWith("map-action ")) return;
        actionMessages.push(message);
        if (stopCount === 0) stopCount = stopWorkflowRun(runKey);
      },
    });
    const doc = {
      name: "map-action-root-stop",
      nodes: {
        source: { type: "code", code: "(ctx) => ['a','b','c']" },
        act: {
          type: "action",
          action: "notify",
          message: "map-action {{item}}",
        },
      },
      edges: [{ from: "source", to: "act", kind: "map" }],
    };
    const res = await executeWorkflow({
      pi,
      ctx,
      name: doc.name,
      doc,
      args: {},
      settings: baseSettings,
      depthOverride: DEPTH,
      subagentLevelOverride: "high",
      agentCatalogOverride: [AGENT],
      runKey,
    });
    expect(stopCount).toBe(1);
    expect(res.ok).toBe(false);
    expect(res.status).toBe("failed");
    expect(res.error).toBe("aborted (workflow stopped)");
    expect(actionMessages).toEqual(["map-action a"]);
  });
});

describe("executeWorkflow — storage alias and dictionary regressions", () => {
  it("result.md refuses a hard-linked destination without changing its alias", async () => {
    const { pi } = makePi();
    const outside = mkdtempSync(join(tmpdir(), "wf-result-outside-"));
    const outsideFile = join(outside, "result.md");
    writeFileSync(outsideFile, "result-precious");
    let resultAlias = "";
    try {
      const res = await executeWorkflow({
        pi,
        ctx: makeCtx(),
        name: "result-hardlink",
        doc: {
          name: "result-hardlink",
          nodes: {
            work: { type: "subagent", agent: "fake-agent", task: "work" },
          },
          edges: [],
        } as never,
        args: {},
        settings: baseSettings,
        depthOverride: DEPTH,
        subagentLevelOverride: "high",
        agentCatalogOverride: [AGENT],
        runAgentFn: async (): Promise<SingleResult> => {
          const runName = readdirSync(join(tmp, "delegations")).find((name) =>
            existsSync(join(tmp, "delegations", name, "state.json")),
          );
          if (!runName) throw new Error("run directory was not created");
          resultAlias = join(tmp, "delegations", runName, "result.md");
          linkSync(outsideFile, resultAlias);
          return fakeResult("done");
        },
        runKey: "t-result-hardlink",
      });
      expect(res.ok).toBe(true);
      expect(resultAlias).not.toBe("");
      expect(readFileSync(outsideFile, "utf8")).toBe("result-precious");
      expect(statSync(resultAlias).nlink).toBe(2);
      expect(res.resultPath).toBeUndefined();
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("preserves own __proto__ args and node-state entries during execution", async () => {
    const { pi } = makePi();
    const doc = JSON.parse(`{
      "name": "proto-exec",
      "args": { "__proto__": { "type": "string", "required": true } },
      "nodes": {
        "__proto__": { "type": "code", "code": "(ctx) => ctx.args['__proto__']" },
        "sink": { "type": "code", "code": "(ctx) => ctx.inputs['__proto__'] + ':' + ctx.args['__proto__']" }
      },
      "edges": [{ "from": "__proto__", "to": "sink" }]
    }`);
    const res = await executeWorkflow({
      pi,
      ctx: makeCtx(),
      name: "proto-exec",
      doc,
      args: JSON.parse('{"__proto__":"arg-value"}'),
      settings: baseSettings,
      depthOverride: DEPTH,
      subagentLevelOverride: "high",
      agentCatalogOverride: [AGENT],
      runKey: "t-proto-exec",
    });
    expect(res.ok).toBe(true);
    const marker = readRunState(join(tmp, "delegations"), res.runId);
    expect(
      Object.prototype.hasOwnProperty.call(marker?.workflowArgs, "__proto__"),
    ).toBe(true);
    expect(marker?.workflowArgs?.__proto__).toBe("arg-value");
    expect(
      Object.prototype.hasOwnProperty.call(marker?.nodes, "__proto__"),
    ).toBe(true);
    expect(marker?.nodes?.__proto__?.status).toBe("ok");
    expect(readResult(res.resultPath)).toContain("arg-value:arg-value");
  });
});

describe("executeWorkflow — global agent-control write protection", () => {
  let home: string;
  let agentDir: string;
  let previousHome: string | undefined;
  let previousAgentDir: string | undefined;

  beforeEach(() => {
    home = join(tmp, "home");
    agentDir = join(home, ".pi", "agent");
    mkdirSync(agentDir, { recursive: true });
    previousHome = process.env.HOME;
    previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.HOME = home;
    // Exercise the default ~/.pi/agent convention unless a test opts into
    // the PI_CODING_AGENT_DIR convention below.
    delete process.env.PI_CODING_AGENT_DIR;
    __resetSettingsCache();
  });

  afterEach(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    __resetSettingsCache();
  });

  function seedControls(dir = agentDir): {
    trust: string;
    settings: string;
  } {
    // The explicit false decision and defaultProjectTrust="never" make the
    // run cwd untrusted while keeping both control files valid JSON.
    const trust = `${JSON.stringify({ [tmp]: false }, null, 2)}\n`;
    const settings = `${JSON.stringify(
      {
        defaultProjectTrust: "never",
        little_coder: { workflows: { maxFanOut: 1 } },
      },
      null,
      2,
    )}\n`;
    writeFileSync(join(dir, "trust.json"), trust);
    writeFileSync(join(dir, "settings.json"), settings);
    __resetSettingsCache();
    return { trust, settings };
  }

  function expectControlsUnchanged(
    dir: string,
    original: { trust: string; settings: string },
  ): void {
    expect(readFileSync(join(dir, "trust.json"), "utf8")).toBe(original.trust);
    expect(readFileSync(join(dir, "settings.json"), "utf8")).toBe(
      original.settings,
    );
  }

  async function runWrite(
    path: string,
    runKey: string,
    name = "control-write",
  ) {
    const { pi, entries } = makePi();
    const res = await executeWorkflow({
      pi,
      ctx: makeCtx(),
      name,
      doc: {
        name,
        nodes: {
          w: {
            type: "action",
            action: "write_file",
            path,
            content: "replacement",
          },
        },
        edges: [],
      } as never,
      args: {},
      settings: baseSettings,
      depthOverride: DEPTH,
      subagentLevelOverride: "high",
      agentCatalogOverride: [AGENT],
      runKey,
    });
    return { res, entries };
  }

  it.each(["trust.json", "settings.json"])(
    "rejects canonical ~/.pi/agent/%s without changing either control file",
    async (file) => {
      const original = seedControls();
      const { res, entries } = await runWrite(
        `~/.pi/agent/${file}`,
        `t-control-${file}`,
      );
      expect(res.ok).toBe(false);
      expect(res.status).toBe("failed");
      expect(res.error).toMatch(/global agent-control/);
      expect(res.resultPath).toBeUndefined();
      expectControlsUnchanged(agentDir, original);
      expectFailedSidecars(res, entries);
      expect(readdirSync(agentDir).some((name) => name.includes(".tmp-"))).toBe(
        false,
      );
    },
  );

  it("keeps settings lock release and reacquisition intact when a workflow targets its sidecar", async () => {
    const original = seedControls();
    const settingsPath = join(agentDir, "settings.json");
    const lockPath = `${settingsPath}.lock`;
    const release = await acquireSettingsLock(settingsPath);
    expect(existsSync(lockPath)).toBe(true);
    const writes: Array<Awaited<ReturnType<typeof runWrite>>> = [];
    let releaseError: unknown;

    try {
      writes.push(
        await runWrite(
          "~/.pi/agent/settings.json.lock/workflow-write.txt",
          "t-control-lock-release",
        ),
      );
    } finally {
      try {
        await release();
      } catch (err) {
        releaseError = err;
      }
    }

    // On the buggy path the workflow child makes release's rmdir fail, and
    // this acquisition then observes the stranded sidecar as ELOCKED. On the
    // fixed path both operations succeed and the sidecar is removed.
    let reacquireError: unknown;
    let reacquireRelease: (() => void) | undefined;
    try {
      reacquireRelease = await acquireSettingsLock(settingsPath, {
        maxRetries: 1,
        retryDelayMs: 0,
      });
    } catch (err) {
      reacquireError = err;
    }
    if (reacquireRelease) await reacquireRelease();

    const { res, entries } = writes[0]!;
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/global agent-control/);
    expect(res.error).toContain(lockPath);
    expect(releaseError).toBeUndefined();
    expect(reacquireError).toBeUndefined();
    expect(existsSync(lockPath)).toBe(false);
    expect(existsSync(join(lockPath, "workflow-write.txt"))).toBe(false);
    expectControlsUnchanged(agentDir, original);
    expectFailedSidecars(res, entries);
  });

  it("honors a tilde PI_CODING_AGENT_DIR for both control files", async () => {
    const customAgentDir = join(home, "custom-agent");
    mkdirSync(customAgentDir, { recursive: true });
    process.env.PI_CODING_AGENT_DIR = "~/custom-agent";
    const original = seedControls(customAgentDir);
    for (const file of ["trust.json", "settings.json"]) {
      const { res, entries } = await runWrite(
        `~/custom-agent/${file}`,
        `t-control-custom-${file}`,
      );
      expect(res.ok).toBe(false);
      expect(res.status).toBe("failed");
      expect(res.error).toMatch(/global agent-control/);
      expectFailedSidecars(res, entries);
      expectControlsUnchanged(customAgentDir, original);
    }
  });

  it("rejects symlinked agent-dir and filename aliases without mutation", async () => {
    const original = seedControls();
    const agentAlias = join(home, "agent-alias");
    symlinkSync(agentDir, agentAlias, "dir");
    for (const file of ["trust.json", "settings.json"]) {
      const { res, entries } = await runWrite(
        `~/agent-alias/${file}`,
        `t-control-alias-${file}`,
      );
      expect(res.ok).toBe(false);
      expect(res.error).toMatch(/global agent-control/);
      expectFailedSidecars(res, entries);
      expectControlsUnchanged(agentDir, original);
    }

    const fileAlias = join(home, "settings-alias.json");
    symlinkSync(join(agentDir, "settings.json"), fileAlias);
    const { res, entries } = await runWrite(
      "~/settings-alias.json",
      "t-control-file-alias",
    );
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/global agent-control/);
    expectFailedSidecars(res, entries);
    expectControlsUnchanged(agentDir, original);
    expect(lstatSync(agentAlias).isSymbolicLink()).toBe(true);
    expect(lstatSync(fileAlias).isSymbolicLink()).toBe(true);
  });

  it("protects project, global, and bundled workflows in an untrusted project", async () => {
    const original = seedControls();
    for (const scope of ["project", "global", "bundled"]) {
      const { res, entries } = await runWrite(
        "~/.pi/agent/settings.json",
        `t-control-scope-${scope}`,
        `control-${scope}`,
      );
      expect(res.ok).toBe(false);
      expect(res.status).toBe("failed");
      expect(res.error).toMatch(/global agent-control/);
      expectFailedSidecars(res, entries);
      expectControlsUnchanged(agentDir, original);
    }
  });

  it("allows legitimate same-named writes elsewhere under home", async () => {
    const original = seedControls();
    for (const file of ["trust.json", "settings.json"]) {
      const { res } = await runWrite(
        `~/notes/${file}`,
        `t-control-safe-${file}`,
      );
      expect(res.ok).toBe(true);
      expect(res.status).toBe("ok");
      expect(readFileSync(join(home, "notes", file), "utf8")).toBe(
        "replacement",
      );
    }
    expectControlsUnchanged(agentDir, original);
  });

  it.each(["trust.json", "settings.json"])(
    "resolveWorkflowFilePath rejects %s.lock and all descendants without blocking lookalikes",
    async (file) => {
      const { resolveWorkflowFilePath } = await import("./runner.js");
      const lock = join(agentDir, `${file}.lock`);
      mkdirSync(join(lock, "nested"), { recursive: true });
      const rawLock = `~/.pi/agent/${file}.lock`;

      expect(resolveWorkflowFilePath(tmp, rawLock)).toBeUndefined();
      expect(
        resolveWorkflowFilePath(tmp, `${rawLock}/workflow-write.txt`),
      ).toBeUndefined();
      expect(
        resolveWorkflowFilePath(
          tmp,
          `${rawLock}/nested/deeper/workflow-write.txt`,
        ),
      ).toBeUndefined();
      // A string-prefix match is not a directory descendant.
      expect(
        resolveWorkflowFilePath(
          tmp,
          `~/.pi/agent/${file}.lock-backup/allowed.txt`,
        ),
      ).toBe(join(agentDir, `${file}.lock-backup`, "allowed.txt"));
      // The same sidecar name is ordinary data outside the agent dir.
      expect(
        resolveWorkflowFilePath(tmp, `~/notes/${file}.lock/allowed.txt`),
      ).toBe(join(home, "notes", `${file}.lock`, "allowed.txt"));
    },
  );

  it("resolveWorkflowFilePath rejects canonical and symlinked lock-sidecar aliases", async () => {
    const { resolveWorkflowFilePath } = await import("./runner.js");
    const lock = join(agentDir, "settings.json.lock");
    mkdirSync(join(lock, "nested"), { recursive: true });
    writeFileSync(join(lock, "nested", "existing.txt"), "lock-owned");

    const agentAlias = join(home, "agent-alias");
    const lockAlias = join(home, "settings-lock-alias");
    const fileAlias = join(home, "settings-lock-file-alias");
    symlinkSync(agentDir, agentAlias, "dir");
    symlinkSync(lock, lockAlias, "dir");
    symlinkSync(join(lock, "nested", "existing.txt"), fileAlias);

    const rejected = [
      join(lock, "nested", "canonical-write.txt"),
      "~/.pi/agent/settings.json.lock",
      "~/agent-alias/settings.json.lock/nested/agent-alias-write.txt",
      "~/settings-lock-alias/lock-alias-write.txt",
      "~/settings-lock-alias/nested/deep-write.txt",
      "~/settings-lock-file-alias",
    ];
    for (const path of rejected) {
      expect(resolveWorkflowFilePath(tmp, path)).toBeUndefined();
    }
  });
});

describe("resolveWorkflowFilePath", () => {
  it("resolves relative and absolute paths inside the cwd", async () => {
    const { resolveWorkflowFilePath } = await import("./runner.js");
    const root = resolve(tmp);
    expect(resolveWorkflowFilePath(tmp, "a.md")).toBe(join(root, "a.md"));
    expect(resolveWorkflowFilePath(tmp, "deep/inner/b.md")).toBe(
      join(root, "deep", "inner", "b.md"),
    );
    expect(resolveWorkflowFilePath(tmp, join(root, "x.md"))).toBe(
      join(root, "x.md"),
    );
  });

  it("expands ~ to the home directory (allowed to sit outside the cwd)", async () => {
    const { resolveWorkflowFilePath } = await import("./runner.js");
    const home = resolve(homedir());
    const p = resolveWorkflowFilePath(tmp, "~/notes/x.md");
    expect(p).toBe(join(home, "notes", "x.md"));
  });

  it("refuses empty paths, cwd itself, escapes, and ~ paths outside home", async () => {
    const { resolveWorkflowFilePath } = await import("./runner.js");
    expect(resolveWorkflowFilePath(tmp, "")).toBeUndefined();
    expect(resolveWorkflowFilePath(tmp, "   ")).toBeUndefined();
    expect(resolveWorkflowFilePath(tmp, ".")).toBeUndefined();
    expect(resolveWorkflowFilePath(tmp, "../out.md")).toBeUndefined();
    expect(resolveWorkflowFilePath(tmp, "/etc/hosts")).toBeUndefined();
    expect(resolveWorkflowFilePath(tmp, "~/../outside.md")).toBeUndefined();
  });

  it("follows a symlinked ancestor and refuses the escape it hides", async () => {
    const { resolveWorkflowFilePath } = await import("./runner.js");
    const outside = mkdtempSync(join(tmpdir(), "lc-wf-link-"));
    try {
      const link = join(tmp, "link");
      // tmp/link -> outside: a path THROUGH it must resolve to the real
      // target and fail the boundary check.
      symlinkSync(outside, link, "dir");
      expect(resolveWorkflowFilePath(tmp, "link/secret.md")).toBeUndefined();
      // The real path outside cwd is refused too.
      expect(
        resolveWorkflowFilePath(tmp, join(outside, "secret.md")),
      ).toBeUndefined();
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe("executeWorkflow — subagent transcript sidecars", () => {
  it("assigns a distinct sidecar to every map execution and persists the pointers", async () => {
    const { pi, entries } = makePi();
    const paths: Array<string | undefined> = [];
    const res = await executeWorkflow({
      pi,
      ctx: makeCtx(),
      name: "map-limit",
      doc: mapLimitDoc,
      args: {},
      settings: baseSettings,
      depthOverride: DEPTH,
      subagentLevelOverride: "high",
      agentCatalogOverride: [AGENT],
      runAgentFn: async (opts: RunAgentOptions): Promise<SingleResult> => {
        paths.push(opts.transcriptPath);
        return fakeResult("mapped output");
      },
      runKey: "t-subagent-transcript-paths",
    });
    expect(res.ok).toBe(true);
    expect(paths.length).toBeGreaterThan(1);
    expect(new Set(paths).size).toBe(paths.length);
    expect(
      paths.every(
        (path) => typeof path === "string" && path.endsWith(".jsonl"),
      ),
    ).toBe(true);

    const marker = readRunState(join(tmp, "delegations"), res.runId);
    const markerPaths = marker?.nodes?.worker?.transcriptPaths ?? [];
    expect(markerPaths).toHaveLength(paths.length);
    expect(new Set(markerPaths)).toEqual(new Set(paths));
    expect(marker?.nodes?.worker?.transcriptPath).toBe(markerPaths.at(-1));

    const nodeEntry = entries.find(
      (entry) => entry.data?.phase === "worker" && entry.data?.status === "ok",
    );
    expect(nodeEntry?.data?.transcriptPaths).toEqual(
      expect.arrayContaining(paths),
    );
  });
});
