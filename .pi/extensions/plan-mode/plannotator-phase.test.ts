import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import plannotator from "../../../vendor/plannotator/index.ts";
import { createPlannotatorPlanPhase } from "../_shared/pipeline-actions.js";

const tempDirs: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeHarness(initialTools = ["read"]) {
  const cwd = mkdtempSync(join(tmpdir(), "lc-plannotator-phase-"));
  tempDirs.push(cwd);
  vi.stubEnv("HOME", cwd);
  vi.stubEnv("PI_CODING_AGENT_DIR", "");

  const eventHandlers = new Map<string, Array<(...args: any[]) => unknown>>();
  const requestHandlers = new Map<string, Array<(payload: any) => unknown>>();
  const tools = new Map<string, { execute: (...args: any[]) => any }>();
  const sessionEntries: any[] = [];
  let activeTools = [...initialTools];
  let excludedTools = new Set<string>();
  let failNextSetActiveTools = false;

  const pi: any = {
    on(event: string, handler: (...args: any[]) => unknown) {
      const handlers = eventHandlers.get(event) ?? [];
      handlers.push(handler);
      eventHandlers.set(event, handlers);
    },
    events: {
      on(channel: string, handler: (payload: any) => unknown) {
        const handlers = requestHandlers.get(channel) ?? [];
        handlers.push(handler);
        requestHandlers.set(channel, handlers);
      },
      emit(channel: string, payload: any) {
        return Promise.all(
          (requestHandlers.get(channel) ?? []).map((handler) =>
            handler(payload),
          ),
        );
      },
    },
    registerFlag: vi.fn(),
    registerCommand: vi.fn(),
    registerShortcut: vi.fn(),
    registerTool(definition: {
      name: string;
      execute: (...args: any[]) => any;
    }) {
      tools.set(definition.name, definition);
    },
    getActiveTools: () => [...activeTools],
    setActiveTools: (next: string[]) => {
      if (failNextSetActiveTools) {
        failNextSetActiveTools = false;
        throw new Error("simulated tool activation failure");
      }
      activeTools = next.filter((tool) => !excludedTools.has(tool));
    },
    getFlag: () => false,
    getThinkingLevel: () => "medium",
    setThinkingLevel: vi.fn(),
    setModel: vi.fn(async () => true),
    appendEntry: vi.fn((customType: string, data: unknown) => {
      if (customType === "plannotator") {
        sessionEntries.push({ type: "custom", customType, data });
      }
    }),
    sendUserMessage: vi.fn(),
    sendMessage: vi.fn(),
  };

  plannotator(pi);

  const ctx: any = {
    cwd,
    hasUI: false,
    isProjectTrusted: () => true,
    isIdle: () => true,
    modelRegistry: { find: () => undefined },
    sessionManager: {
      getBranch: () => sessionEntries,
      getSessionId: () => "plannotator-phase-test",
      getSessionFile: () => join(cwd, "session.jsonl"),
      getSessionName: () => "plannotator-phase-test",
    },
    ui: {
      notify: vi.fn(),
      setStatus: vi.fn(),
      setWidget: vi.fn(),
      theme: { fg: (_color: string, text: string) => text },
    },
  };

  return {
    pi,
    ctx,
    tools,
    activeTools: () => activeTools,
    setActiveTools: (next: string[]) => pi.setActiveTools(next),
    failNextSetActiveTools: () => {
      failNextSetActiveTools = true;
    },
    excludeTools: (names: string[]) => {
      excludedTools = new Set(names);
      activeTools = activeTools.filter((tool) => !excludedTools.has(tool));
    },
    async startSession() {
      for (const handler of eventHandlers.get("session_start") ?? []) {
        await handler({}, ctx);
      }
    },
  };
}

describe("plannotator plan-phase re-entry", () => {
  it("enters planning again after a previous plan reaches executing", async () => {
    const h = makeHarness();
    await h.startSession();

    const phase = createPlannotatorPlanPhase(h.pi, "deep-plan-test");
    await phase.enter();
    expect(phase.armed()).toBe(true);
    expect(h.activeTools()).toContain("plannotator_submit_plan");

    writeFileSync(join(h.ctx.cwd, "plan.md"), "# Plan\n\n- [ ] Implement it\n");
    const submit = h.tools.get("plannotator_submit_plan")!;
    const approval = await submit.execute(
      "approve-plan",
      { filePath: "plan.md" },
      undefined,
      undefined,
      h.ctx,
    );
    expect(approval.details.approved).toBe(true);
    expect(h.activeTools()).toContain("plannotator_mark_done");
    expect(h.activeTools()).not.toContain("plannotator_submit_plan");

    // This is the deep-plan re-entry path: the previous plan is executing,
    // but the new pipeline must still arm a fresh planning phase.
    await phase.enter();
    expect(phase.armed()).toBe(true);
    expect(h.activeTools()).toContain("plannotator_submit_plan");
    expect(h.activeTools()).not.toContain("plannotator_mark_done");
  });

  it("reapplies planning tools when the first enter is interrupted", async () => {
    const h = makeHarness();
    await h.startSession();
    const phase = createPlannotatorPlanPhase(h.pi, "deep-plan-retry-test");

    h.failNextSetActiveTools();
    await phase.enter();

    expect(phase.armed()).toBe(true);
    expect(h.activeTools()).toContain("plannotator_submit_plan");
    expect(h.activeTools()).not.toContain("plannotator_mark_done");

    // The retry must have persisted planning, not just repaired the live
    // tool set. A resume resync must retain the armed submit tool.
    await h.startSession();
    expect(phase.armed()).toBe(true);
    expect(h.activeTools()).toContain("plannotator_submit_plan");
  });

  it("strips pre-active planning tools when leaving execution", async () => {
    const h = makeHarness();
    await h.startSession();
    const phase = createPlannotatorPlanPhase(h.pi, "deep-plan-cleanup-test");
    await phase.enter();
    writeFileSync(join(h.ctx.cwd, "plan.md"), "# Plan\n\n- [ ] Implement it\n");
    const submit = h.tools.get("plannotator_submit_plan")!;
    await submit.execute(
      "approve-plan",
      { filePath: "plan.md" },
      undefined,
      undefined,
      h.ctx,
    );

    // Simulate a resumed execution whose phase tool additions were not
    // recorded in plannotator's in-memory phaseAddedTools list.
    h.setActiveTools([
      "read",
      "plannotator_submit_plan",
      "plannotator_mark_done",
    ]);
    await phase.exit();
    expect(h.activeTools()).toEqual(["read"]);
  });

  it("retains execution additions when idle cleanup fails before retry", async () => {
    const h = makeHarness();
    mkdirSync(join(h.ctx.cwd, ".pi"), { recursive: true });
    writeFileSync(
      join(h.ctx.cwd, ".pi", "plannotator.json"),
      JSON.stringify({ phases: { executing: { activeTools: ["bash"] } } }),
    );
    await h.startSession();
    const phase = createPlannotatorPlanPhase(h.pi, "deep-plan-cleanup-retry");
    await phase.enter();
    writeFileSync(join(h.ctx.cwd, "plan.md"), "# Plan\n\n- [ ] Implement it\n");
    const submit = h.tools.get("plannotator_submit_plan")!;
    await submit.execute(
      "approve-plan",
      { filePath: "plan.md" },
      undefined,
      undefined,
      h.ctx,
    );
    expect(h.activeTools()).toContain("bash");

    h.failNextSetActiveTools();
    await phase.enter();

    expect(phase.armed()).toBe(true);
    expect(h.activeTools()).toContain("plannotator_submit_plan");
    expect(h.activeTools()).not.toContain("plannotator_mark_done");
    expect(h.activeTools()).not.toContain("bash");
  });

  it("preserves prior phase additions when executing activation fails", async () => {
    const h = makeHarness();
    mkdirSync(join(h.ctx.cwd, ".pi"), { recursive: true });
    writeFileSync(
      join(h.ctx.cwd, ".pi", "plannotator.json"),
      JSON.stringify({
        phases: { planning: { activeTools: ["grep", "find", "ls"] } },
      }),
    );
    await h.startSession();
    const phase = createPlannotatorPlanPhase(
      h.pi,
      "deep-plan-activation-retry",
    );
    await phase.enter();
    writeFileSync(join(h.ctx.cwd, "plan.md"), "# Plan\n\n- [ ] Implement it\n");
    const submit = h.tools.get("plannotator_submit_plan")!;

    h.failNextSetActiveTools();
    await expect(
      submit.execute(
        "approve-plan",
        { filePath: "plan.md" },
        undefined,
        undefined,
        h.ctx,
      ),
    ).rejects.toThrow("simulated tool activation failure");

    await phase.enter();
    await phase.exit();
    expect(h.activeTools()).toEqual(["read"]);
  });

  it("retries idle cleanup when a later exit arrives", async () => {
    const h = makeHarness();
    mkdirSync(join(h.ctx.cwd, ".pi"), { recursive: true });
    writeFileSync(
      join(h.ctx.cwd, ".pi", "plannotator.json"),
      JSON.stringify({ phases: { executing: { activeTools: ["bash"] } } }),
    );
    await h.startSession();
    const phase = createPlannotatorPlanPhase(h.pi, "deep-plan-exit-retry");
    await phase.enter();
    writeFileSync(join(h.ctx.cwd, "plan.md"), "# Plan\n\n- [ ] Implement it\n");
    const submit = h.tools.get("plannotator_submit_plan")!;
    await submit.execute(
      "approve-plan",
      { filePath: "plan.md" },
      undefined,
      undefined,
      h.ctx,
    );

    h.failNextSetActiveTools();
    await phase.exit();
    expect(h.activeTools()).toContain("bash");
    await phase.exit();
    expect(h.activeTools()).toEqual(["read"]);
  });

  it("stays unarmed and cleans configured tools when submit is excluded", async () => {
    const h = makeHarness(["read", "bash", "edit", "write"]);
    mkdirSync(join(h.ctx.cwd, ".pi"), { recursive: true });
    writeFileSync(
      join(h.ctx.cwd, ".pi", "plannotator.json"),
      JSON.stringify({ phases: { planning: { activeTools: ["grep"] } } }),
    );
    await h.startSession();
    h.excludeTools(["plannotator_submit_plan"]);
    const phase = createPlannotatorPlanPhase(h.pi, "deep-plan-excluded-submit");

    await phase.enter();
    await phase.enter();

    expect(phase.armed()).toBe(false);
    expect(h.activeTools()).not.toContain("plannotator_submit_plan");
    await phase.exit();
    expect(h.activeTools()).toEqual(["read", "bash", "edit", "write"]);
  });
});
