/**
 * Wiring tests for the dangerous-scope footer BADGE (hooks.ts).
 *
 * dangerous-tracker.test.ts covers the PURE tracker (applyDangerousRecord /
 * refreshDangerousActivity with an injected fake reader), so until now
 * NOTHING executed the real subscriptions: the tool_execution_start/end
 * pair, the isDangerousBadgeTool name list (including the "Bash" alias), the
 * DEFAULT sharedDangerousReader (the shared store), the delayed re-read, or
 * the session-reset paths.
 *
 * These tests therefore build the hooks exactly like index.ts does
 * (createEventHooks(deps).register(pi)) against a recording fake `pi`, and
 * seed a REAL store record in a temp PI_CODING_AGENT_DIR — the env is
 * captured/restored per test, and no fake reader is injected anywhere, so
 * the default store-reading path is what runs. Still hermetic: a temp dir,
 * no UI, no network, no child processes.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { recordDangerousCall } from "../_shared/dangerous-calls.mjs";
import { createDangerousActivity } from "./dangerous-tracker.ts";
import { DANGEROUS_BADGE_REREAD_MS, createEventHooks } from "./hooks.ts";
import { createSubagentActivity } from "./subagent-tracker.ts";
import type { EventHooksDeps } from "./hooks.ts";
import type { PowerlineCtx, PowerlineState } from "./state.ts";

type Handler = (event: never, ctx: never) => Promise<unknown> | unknown;

/** Slack past the re-read window, so a pending timer is provably expired. */
const REREAD_SLACK_MS = 150;

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

let agentDir = "";
const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
// session_start runs the real settings/shortcut resolution, which legitimately
// logs console.debug conflict notes against a bare temp agent dir. Keep the
// test output readable (the assertions are about the badge, not the logs).
const debugLog = vi.spyOn(console, "debug").mockImplementation(() => undefined);

beforeEach(() => {
  agentDir = mkdtempSync(join(tmpdir(), "powerline-dangerous-hooks-"));
  process.env.PI_CODING_AGENT_DIR = agentDir;
});

afterEach(() => {
  if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
  rmSync(agentDir, { recursive: true, force: true });
});

afterAll(() => debugLog.mockRestore());

/** The minimal state the badge paths touch (index.ts builds the full one). */
function makeState(): PowerlineState {
  return {
    enabled: true,
    sessionGeneration: 0,
    sessionStartTime: Date.now(),
    currentCtx: null,
    bashSession: null,
    subagentActivity: createSubagentActivity(),
    dangerousActivity: createDangerousActivity(),
    lastUserPrompt: "",
    isStreaming: false,
    liveAssistantUsage: null,
    subagentUsage: null,
    currentThinkingLevel: null,
    getThinkingLevelFn: null,
    stashedEditorText: null,
    stashedPromptHistory: [],
    welcomeHeaderActive: false,
    welcomeOverlayShouldDismiss: false,
    dismissWelcomeOverlay: null,
    restoreFooterStatusRepaintHook: null,
    stashShortcutInputUnsubscribe: null,
    footerDataRef: null,
    tuiRef: null,
    currentEditor: null,
    openaiUsageTimer: undefined,
  } as unknown as PowerlineState;
}

interface Harness {
  state: PowerlineState;
  deps: EventHooksDeps;
  renderCalls: () => number;
  fire(event: string, event_?: unknown, ctx?: unknown): Promise<void>;
}

/** Build the hooks the way index.ts does and capture every pi.on handler. */
function makeHarness(): Harness {
  const handlers = new Map<string, Handler[]>();
  const pi = {
    on: (event: string, handler: Handler) => {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
  } as unknown as ExtensionAPI;

  const state = makeState();
  const requestStatusRender = vi.fn();
  const deps: EventHooksDeps = {
    state,
    openai: {
      refresh: vi.fn(async () => {}),
      startTimer: vi.fn(),
      stop: vi.fn(),
    } as unknown as EventHooksDeps["openai"],
    editorSetup: {
      setup: vi.fn(),
    } as unknown as EventHooksDeps["editorSetup"],
    welcome: {
      setupHeader: vi.fn(),
      setupOverlay: vi.fn(),
      dismiss: vi.fn(),
    } as unknown as EventHooksDeps["welcome"],
    fixedEditorTeardown: vi.fn(),
    statusRenderScheduler: {
      cancel: vi.fn(),
    } as unknown as EventHooksDeps["statusRenderScheduler"],
    welcomeDismissScheduler: {
      cancel: vi.fn(),
    } as unknown as EventHooksDeps["welcomeDismissScheduler"],
    requestStatusRender,
    requestImmediateStatusRender: vi.fn(),
    resetLayoutCache: vi.fn(),
  };

  createEventHooks(deps).register(pi);

  return {
    state,
    deps,
    renderCalls: () => requestStatusRender.mock.calls.length,
    async fire(event, event_ = {}, ctx = makeCtx("session-wiring")) {
      for (const handler of handlers.get(event) ?? []) {
        await (handler as (e: unknown, c: unknown) => unknown)(event_, ctx);
      }
    },
  };
}

/** A ctx with just what the badge plumbing reads (hasUI false → no editor). */
function makeCtx(sessionId: string, cwd = agentDir): PowerlineCtx {
  return {
    cwd,
    hasUI: false,
    sessionManager: { getSessionId: () => sessionId },
  } as unknown as PowerlineCtx;
}

async function mark(
  sessionId: string,
  command: string,
  decision: string,
): Promise<void> {
  await recordDangerousCall({ sessionId, command, decision });
}

describe("dangerous badge wiring (hooks.ts)", () => {
  it("session_start folds THIS session's store record through the default reader", async () => {
    await mark("session-a", "rm -rf /", "denied");
    await mark("session-a", "dd if=/dev/zero of=/dev/sda", "approved");
    // A different session's record must NOT show up here.
    await mark("session-b", "shutdown now", "approved");

    const h = makeHarness();
    await h.fire("session_start", { reason: "new" }, makeCtx("session-a"));

    expect(h.state.dangerousActivity).toEqual({
      count: 2,
      lastDecision: "approved",
    });
    // The snapshot changed from empty → flagged, so a re-render was requested.
    expect(h.renderCalls()).toBe(1);
  });

  it("only bash / Bash / dangerous_tool refresh the badge — other tools do not", async () => {
    const h = makeHarness();
    await h.fire("session_start", { reason: "new" }, makeCtx("session-a"));
    expect(h.state.dangerousActivity.count).toBe(0);

    // The gate writes fire-and-forget AFTER the event, so the record below
    // only becomes visible to the NEXT refresh.
    await mark("session-a", "rm -rf /", "denied");

    // Non-badge tools: no read, no fold, no render.
    const before = h.renderCalls();
    for (const toolName of ["read", "grep", "write", "Bash_ish", ""]) {
      await h.fire("tool_execution_end", { toolName }, makeCtx("session-a"));
      await h.fire("tool_execution_start", { toolName }, makeCtx("session-a"));
    }
    expect(h.state.dangerousActivity.count).toBe(0);
    expect(h.renderCalls()).toBe(before);

    // The badge names pick it up — including the capitalized alias and the
    // gate's own tool, on BOTH the start and the end subscription.
    await h.fire(
      "tool_execution_start",
      { toolName: "bash" },
      makeCtx("session-a"),
    );
    expect(h.state.dangerousActivity).toEqual({
      count: 1,
      lastDecision: "denied",
    });
    expect(h.renderCalls()).toBe(before + 1);

    await mark("session-a", "rm -rf /", "denied");
    await h.fire(
      "tool_execution_end",
      { toolName: "Bash" },
      makeCtx("session-a"),
    );
    expect(h.state.dangerousActivity.count).toBe(2);

    await mark("session-a", "shutdown now", "auto-allowed");
    await h.fire(
      "tool_execution_end",
      { toolName: "dangerous_tool" },
      makeCtx("session-a"),
    );
    expect(h.state.dangerousActivity).toEqual({
      count: 3,
      lastDecision: "auto-allowed",
    });
  });

  it("the delayed re-read catches a mark that lands AFTER the tool event", async () => {
    const h = makeHarness();
    await h.fire("session_start", { reason: "new" }, makeCtx("session-a"));

    // Event first, mark second — exactly the production order, where the
    // gate's fire-and-forget write lands a few ms after tool_execution_end.
    await h.fire(
      "tool_execution_end",
      { toolName: "bash" },
      makeCtx("session-a"),
    );
    expect(h.state.dangerousActivity.count).toBe(0);
    await mark("session-a", "rm -rf /", "approved");

    await wait(DANGEROUS_BADGE_REREAD_MS + REREAD_SLACK_MS);
    expect(h.state.dangerousActivity).toEqual({
      count: 1,
      lastDecision: "approved",
    });
    expect(h.renderCalls()).toBe(1);
  });

  it("session_start inside the re-read window clears state AND the pending timer", async () => {
    await mark("session-a", "rm -rf /", "approved");
    const h = makeHarness();
    await h.fire("session_start", { reason: "new" }, makeCtx("session-a"));
    expect(h.state.dangerousActivity.count).toBe(1);

    // Schedule the delayed re-read for session A…
    await h.fire(
      "tool_execution_end",
      { toolName: "bash" },
      makeCtx("session-a"),
    );
    // …then restart into a CLEAN session while it is still pending.
    const before = h.renderCalls();
    await h.fire("session_start", { reason: "new" }, makeCtx("session-b"));
    expect(h.state.dangerousActivity).toEqual({ count: 0, lastDecision: null });

    // Past the window: the cancelled callback must NOT re-apply session A's
    // record to session B's footer (the stale-bleed bug).
    await wait(DANGEROUS_BADGE_REREAD_MS + REREAD_SLACK_MS);
    expect(h.state.dangerousActivity).toEqual({ count: 0, lastDecision: null });
    expect(h.renderCalls()).toBe(before);

    // The same guard holds for a stale ctx arriving AFTER the restart (a
    // tool event that lands from the previous session): no bleed either way.
    await h.fire(
      "tool_execution_end",
      { toolName: "bash" },
      makeCtx("session-a"),
    );
    expect(h.state.dangerousActivity).toEqual({ count: 0, lastDecision: null });
    expect(h.renderCalls()).toBe(before);

    // …and the NEW session's own flags still work.
    await mark("session-b", "shutdown now", "denied");
    await h.fire(
      "tool_execution_end",
      { toolName: "bash" },
      makeCtx("session-b"),
    );
    expect(h.state.dangerousActivity).toEqual({
      count: 1,
      lastDecision: "denied",
    });
  });

  it("session_tree and session_shutdown also clear a pending re-read", async () => {
    await mark("session-a", "rm -rf /", "approved");
    const h = makeHarness();
    await h.fire("session_start", { reason: "new" }, makeCtx("session-a"));
    await h.fire(
      "tool_execution_end",
      { toolName: "bash" },
      makeCtx("session-a"),
    );

    // Branching resets the branch-scoped snapshot (session_tree keeps the
    // generation, so this proves the CANCEL belt, not the generation check).
    await h.fire("session_tree", {}, makeCtx("session-a-branch"));
    expect(h.state.dangerousActivity.count).toBe(0);
    await wait(DANGEROUS_BADGE_REREAD_MS + REREAD_SLACK_MS);
    expect(h.state.dangerousActivity.count).toBe(0);

    // Shutdown likewise leaves nothing behind.
    await h.fire("session_start", { reason: "new" }, makeCtx("session-a"));
    expect(h.state.dangerousActivity.count).toBe(1);
    await h.fire(
      "tool_execution_end",
      { toolName: "bash" },
      makeCtx("session-a"),
    );
    await h.fire("session_shutdown", {});
    expect(h.state.dangerousActivity.count).toBe(0);
    await wait(DANGEROUS_BADGE_REREAD_MS + REREAD_SLACK_MS);
    expect(h.state.dangerousActivity.count).toBe(0);
  });
});
