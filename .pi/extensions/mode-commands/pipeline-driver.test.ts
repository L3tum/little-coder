import * as fs from "node:fs";
import * as os from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __resetSettingsCache } from "../_shared/delegation/settings.js";
import {
  childPipelineController,
  createPipelineController,
  listActivePipelines,
  releaseChildPipelineController,
  releasePipelineController,
  runDeepPlanPipeline,
  runDeslopPipeline,
  runQuickReviewPipeline,
  runReadmePipeline,
  stopActivePipelines,
  type PipelineResumeState,
} from "./pipeline.ts";

vi.mock("@plannotator/pi-extension/plannotator-events", () => ({
  PLANNOTATOR_REQUEST_CHANNEL: "plannotator:request",
  PLANNOTATOR_TIMEOUT_MS: 5000,
}));

// Only the child process boundary is mocked. The pipeline's real ledger,
// controller registry, progress panel, delivery, and plannotator handshake
// remain under test.
const runnerState = vi.hoisted(() => ({
  output: {} as Record<string, string>,
  reset() {
    this.output = {};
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
      const agent = opts.agents?.[0] ?? {};
      const base = {
        agent: agentName,
        agentSource: agent.source ?? ("user" as const),
        task: opts.task,
        messages: [] as unknown[],
        stderr: "",
        usage: zeroUsage,
      };
      const text = runnerState.output[agentName] ?? `OUTPUT-${agentName}`;
      return {
        ...base,
        exitCode: 0,
        ...(opts.transcriptPath ? { transcriptPath: opts.transcriptPath } : {}),
        messages: [
          {
            role: "assistant",
            content: [
              ...Array.from({ length: 5 }, (_, i) => ({
                type: "toolCall",
                id: `call-${agentName}-${i}`,
                name: "read",
                arguments: { path: `src/file-${i}.ts` },
              })),
              { type: "text", text },
            ],
          },
        ],
      };
    }),
  };
});

const tempDirs: string[] = [];

type RunEntry = {
  phase?: string;
  status?: string;
  error?: string;
  runId?: string;
};

function makeHarness() {
  const cwd = fs.mkdtempSync(join(os.tmpdir(), "lc-pipeline-driver-"));
  tempDirs.push(cwd);
  const delegationDir = join(cwd, "delegations");
  const entries: RunEntry[] = [];
  const notifications: Array<{ text: string; level?: string }> = [];
  const planModes: string[] = [];
  const widgetCalls: Array<{ key: string; content: unknown }> = [];
  const events: string[] = [];

  const pi: any = {
    appendEntry: vi.fn((_type: string, data: RunEntry) => {
      entries.push(data);
      if (data.phase === "end") events.push("ledger:end");
    }),
    setSessionName: vi.fn(),
    registerEntryRenderer: vi.fn(),
    getFlag: vi.fn(() => undefined),
    sendUserMessage: vi.fn(),
    events: {
      emit: vi.fn(
        (
          _channel: string,
          payload: {
            action?: string;
            payload?: { mode?: string };
            respond?: (response: unknown) => void;
          },
        ) => {
          if (payload.action === "plan-mode") {
            const mode = payload.payload?.mode ?? "unknown";
            planModes.push(mode);
            payload.respond?.({});
          }
        },
      ),
    },
  };
  const ctx: any = {
    cwd,
    delegationDir,
    ui: {
      notify: (text: string, level?: string) => {
        notifications.push({ text, level });
        events.push(`notify:${level ?? "info"}`);
      },
      setWidget: (key: string, content: unknown) => {
        widgetCalls.push({ key, content });
      },
      setWorkingMessage: vi.fn(),
    },
  };
  return {
    pi,
    ctx,
    cwd,
    entries,
    notifications,
    planModes,
    widgetCalls,
    events,
  };
}

function activeFor(label: string): boolean {
  return listActivePipelines().some((pipeline) => pipeline.label === label);
}

beforeEach(() => {
  runnerState.reset();
  const home = fs.mkdtempSync(join(os.tmpdir(), "lc-pipeline-home-"));
  tempDirs.push(home);
  vi.stubEnv("HOME", home);
  vi.stubEnv("PI_CODING_AGENT_DIR", "");
  vi.stubEnv("LITTLE_CODER_SUBAGENT", "");
  vi.stubEnv("PI_SUBAGENT_DEPTH", "");
  __resetSettingsCache();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("shared pipeline driver lifecycle backstop", () => {
  it("quick review finalizes a throw from the mode switch and cleans up", async () => {
    const h = makeHarness();
    await expect(
      runQuickReviewPipeline(h.pi, h.ctx, async () => {
        throw new Error("quick switch boom");
      }),
    ).resolves.toBeUndefined();

    expect(h.entries.map((entry) => entry.phase)).toEqual([
      "start",
      "REVIEW",
      "end",
    ]);
    expect(h.entries.at(-1)).toMatchObject({
      status: "failed",
      error: expect.stringContaining("quick switch boom"),
    });
    expect(
      h.notifications.some(
        (notice) =>
          notice.level === "error" && notice.text.includes("quick switch boom"),
      ),
    ).toBe(true);
    // Themed/quick/readme preserve ledger -> error-notify ordering.
    expect(h.events.indexOf("ledger:end")).toBeLessThan(
      h.events.findIndex((event) => event === "notify:error"),
    );
    expect(activeFor("quick code review")).toBe(false);
    expect(h.widgetCalls.at(-1)?.content).toBeUndefined();
  });

  it("registers quick review before an immediate stop", async () => {
    const h = makeHarness();
    const settlement = runQuickReviewPipeline(h.pi, h.ctx, async () => {});

    // Stop in the same turn as launch, before awaiting the driver.
    const stopped = stopActivePipelines("quick code review");
    await settlement;

    expect(stopped).toHaveLength(1);
    expect(stopped[0]?.controller.signal.aborted).toBe(true);
    expect(h.entries.at(-1)).toMatchObject({
      phase: "end",
      status: "failed",
      error: expect.stringContaining("pipeline stopped"),
    });
    expect(activeFor("quick code review")).toBe(false);
  });

  it("a throwing panel disposal does not reject or strand the controller", async () => {
    const h = makeHarness();
    h.ctx.ui.setWidget = (key: string, content: unknown) => {
      h.widgetCalls.push({ key, content });
      if (content === undefined) throw new Error("dispose boom");
    };

    await expect(
      runQuickReviewPipeline(h.pi, h.ctx, async () => {}),
    ).resolves.toBeUndefined();

    expect(h.entries.at(-1)).toMatchObject({ phase: "end", status: "ok" });
    expect(activeFor("quick code review")).toBe(false);
  });

  it("README covers controller creation when the progress widget throws", async () => {
    const h = makeHarness();
    fs.writeFileSync(join(h.cwd, "README.md"), "# Existing readme\n");
    h.ctx.ui.setWidget = () => {
      throw new Error("readme widget boom");
    };

    await expect(runReadmePipeline(h.pi, h.ctx)).resolves.toBeUndefined();

    expect(h.entries.map((entry) => entry.phase)).toEqual(["start", "end"]);
    expect(h.entries.at(-1)).toMatchObject({
      status: "failed",
      error: expect.stringContaining("readme widget boom"),
    });
    expect(activeFor("readme review")).toBe(false);
    expect(
      h.notifications.some(
        (notice) =>
          notice.level === "error" &&
          notice.text.includes("readme widget boom"),
      ),
    ).toBe(true);
  });

  it("deep plan exits plannotator and finalizes when panel setup throws", async () => {
    const h = makeHarness();
    h.ctx.ui.setWidget = () => {
      throw new Error("deep widget boom");
    };

    await expect(
      runDeepPlanPipeline(h.pi, h.ctx, "implement the feature", {
        modePrompt: "deep mode",
        handoffRule: "submit the plan",
        switchMode: async () => {},
      }),
    ).resolves.toBeUndefined();

    expect(h.planModes).toEqual(["enter", "exit"]);
    expect(h.entries.map((entry) => entry.phase)).toEqual(["start", "end"]);
    expect(h.entries.at(-1)).toMatchObject({ status: "failed" });
    // Deep plan/deslop preserve error-notify -> ledger-end ordering.
    expect(
      h.events.findIndex((event) => event === "notify:error"),
    ).toBeLessThan(h.events.indexOf("ledger:end"));
    expect(activeFor("implement the feature")).toBe(false);
  });

  it("deslop's clean early exit leaves plan mode and releases cleanup", async () => {
    const h = makeHarness();
    runnerState.output["REVIEW-SLOP"] =
      "## Slop Report\n\n### Findings\n- none\n\nFindings: 0";

    await expect(
      runDeslopPipeline(h.pi, h.ctx, "changes", {
        modePrompt: "deslop mode",
        handoffRule: "submit the plan",
        switchMode: async () => {},
      }),
    ).resolves.toBeUndefined();

    expect(h.planModes).toEqual(["enter", "exit"]);
    expect(h.entries.at(-1)).toMatchObject({ phase: "end", status: "ok" });
    expect(h.entries.some((entry) => entry.phase === "PLAN")).toBe(false);
    expect(activeFor("changes")).toBe(false);
  });

  it("README resume redelivers the saved writer output on the same run", async () => {
    const h = makeHarness();
    const resume: PipelineResumeState = {
      runId: "readme-resume-run",
      label: "readme review",
      commandArgs: "",
      saved: new Map([["README-WRITER", "PRESERVED-WRITER-REPORT"]]),
    };

    await expect(
      runReadmePipeline(h.pi, h.ctx, resume),
    ).resolves.toBeUndefined();

    expect(h.entries.map((entry) => entry.phase)).toEqual(["resume", "end"]);
    expect(h.entries.every((entry) => entry.runId === resume.runId)).toBe(true);
    expect(h.entries.at(-1)).toMatchObject({ status: "ok" });
    expect(h.pi.sendUserMessage).toHaveBeenCalledTimes(1);
    expect(h.pi.sendUserMessage.mock.calls[0][0]).toContain(
      "PRESERVED-WRITER-REPORT",
    );
    expect(activeFor("readme review")).toBe(false);
  });

  it("gate denial does not inspect resume labels or create a ledger", async () => {
    vi.stubEnv("PI_SUBAGENT_DEPTH", "1");
    vi.stubEnv("PI_SUBAGENT_MAX_DEPTH", "0");
    const h = makeHarness();
    const resume = {
      runId: "gate-denied-run",
      get label(): string {
        throw new Error("resume label must not be read");
      },
      get commandArgs(): string {
        throw new Error("resume commandArgs must not be read");
      },
      get saved(): Map<string, string> {
        throw new Error("resume saved must not be read");
      },
    } as PipelineResumeState;

    await expect(
      runQuickReviewPipeline(h.pi, h.ctx, async () => {}, undefined, resume),
    ).resolves.toBeUndefined();

    expect(h.entries).toEqual([]);
    expect(
      h.notifications.some(
        (notice) =>
          notice.level === "error" &&
          notice.text.includes("delegation depth limit reached"),
      ),
    ).toBe(true);
  });
});

describe("pipeline session ownership and listener cleanup", () => {
  it("lists and stops only controllers owned by the requested session", () => {
    const a = createPipelineController(
      { sessionId: "session-a" } as any,
      "session-a-run",
    );
    const b = createPipelineController(
      { sessionId: "session-b" } as any,
      "session-b-run",
    );
    try {
      expect(
        listActivePipelines("session-a").map((pipeline) => pipeline.label),
      ).toEqual(["session-a-run"]);
      expect(stopActivePipelines(undefined, "session-a")).toHaveLength(1);
      expect(a.signal.aborted).toBe(true);
      expect(b.signal.aborted).toBe(false);
      expect(listActivePipelines("session-b")).toHaveLength(1);
    } finally {
      releasePipelineController(a);
      releasePipelineController(b);
    }
  });

  it("removes a completed child controller's parent abort listener", () => {
    const parent = new AbortController();
    const child = childPipelineController(parent);
    const remove = vi.spyOn(parent.signal, "removeEventListener");
    releaseChildPipelineController(child);
    expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
    parent.abort();
    expect(child.signal.aborted).toBe(false);
  });

  it("removes a released controller's host abort listener", () => {
    const host = new AbortController();
    const controller = createPipelineController(
      { signal: host.signal, sessionId: "listener-session" } as any,
      "listener-run",
    );
    const remove = vi.spyOn(host.signal, "removeEventListener");
    releasePipelineController(controller);
    expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
    host.abort();
    expect(controller.signal.aborted).toBe(false);
  });
});
