import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import setupToolTimeout, {
  parseTimeoutMs,
  parseExcludedTools,
  formatDuration,
} from "./index.ts";
// The REAL human-wait marker module (file-backed, per-pid): the re-arm
// decision reads exactly what the permission-gate prompt writes.
import { beginHumanWait, endHumanWait } from "../_shared/human-wait.mjs";

const TIMEOUT_ENV = "LITTLE_CODER_TOOL_TIMEOUT_MINUTES";
const EXCLUDE_ENV = "LITTLE_CODER_TOOL_TIMEOUT_EXCLUDE";
const SUBAGENT_ENV = "LITTLE_CODER_SUBAGENT";
const DEFAULT_MS = 30 * 60 * 1000;

// ── pure helpers ────────────────────────────────────────────────────────────

describe("parseTimeoutMs", () => {
  it("defaults to 30 minutes when unset or blank", () => {
    expect(parseTimeoutMs(undefined)).toBe(DEFAULT_MS);
    expect(parseTimeoutMs("")).toBe(DEFAULT_MS);
    expect(parseTimeoutMs("   ")).toBe(DEFAULT_MS);
  });

  it("parses minute values (decimal ok)", () => {
    expect(parseTimeoutMs("30")).toBe(DEFAULT_MS);
    expect(parseTimeoutMs(" 15 ")).toBe(15 * 60 * 1000);
    expect(parseTimeoutMs("0.5")).toBe(30_000);
  });

  it("treats zero and negative as explicitly disabled", () => {
    expect(parseTimeoutMs("0")).toBe(0);
    expect(parseTimeoutMs("-5")).toBe(0);
  });

  it("falls back to the default on non-numeric input (fail-open, never off)", () => {
    expect(parseTimeoutMs("abc")).toBe(DEFAULT_MS);
    expect(parseTimeoutMs("soon")).toBe(DEFAULT_MS);
  });
});

describe("parseExcludedTools", () => {
  it("returns [] for unset/blank", () => {
    expect(parseExcludedTools(undefined)).toEqual([]);
    expect(parseExcludedTools("")).toEqual([]);
  });

  it("trims, drops empties, dedupes (order-stable)", () => {
    expect(parseExcludedTools(" a , b ,,a , c ")).toEqual(["a", "b", "c"]);
  });
});

describe("formatDuration", () => {
  it("uses whole minutes for minute multiples (hyphenated adjective)", () => {
    expect(formatDuration(60_000)).toBe("1-minute");
    expect(formatDuration(DEFAULT_MS)).toBe("30-minute");
  });

  it("uses one decimal for non-integer minutes", () => {
    expect(formatDuration(90_000)).toBe("1.5-minute");
  });

  it("uses seconds below a minute (one decimal for non-integer)", () => {
    expect(formatDuration(5_000)).toBe("5-second");
    expect(formatDuration(1_000)).toBe("1-second");
    expect(formatDuration(1_200)).toBe("1.2-second");
  });

  it("uses whole milliseconds for sub-second limits (no rounding up to a second)", () => {
    expect(formatDuration(500)).toBe("500-millisecond");
    expect(formatDuration(60)).toBe("60-millisecond");
  });
});

// ── handler behavior (fake timers) ──────────────────────────────────────────

type Handler = (event: unknown, ctx?: unknown) => unknown;

interface Setup {
  start(toolCallId: string, toolName: string, ctx?: unknown): void;
  end(toolCallId: string): void;
  settled(): void;
  sessionStart(): void;
  registered: string[];
}

function setup(): Setup {
  const handlers = new Map<string, Handler>();
  const registered: string[] = [];
  const pi = {
    on(name: string, h: Handler) {
      handlers.set(name, h);
      registered.push(name);
    },
  };
  setupToolTimeout(pi as never);
  return {
    registered,
    start: (toolCallId, toolName, ctx) =>
      handlers.get("tool_execution_start")?.({ toolCallId, toolName }, ctx),
    end: (toolCallId) => handlers.get("tool_execution_end")?.({ toolCallId }),
    settled: () => handlers.get("agent_settled")?.({}),
    sessionStart: () => handlers.get("session_start")?.({}),
  };
}

function makeCtx(overrides: Record<string, unknown> = {}) {
  const notifications: string[] = [];
  const aborts: string[] = [];
  const ctx = {
    isIdle: () => false,
    abort: () => aborts.push("abort"),
    ui: { notify: (m: string) => notifications.push(m) },
    ...overrides,
  };
  return { notifications, aborts, ctx };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("human-wait re-arm (prompt up → the clock stops)", () => {
  let agentDir: string;

  beforeEach(() => {
    // the marker file lives in the (scratch) agent dir
    agentDir = mkdtempSync(join(tmpdir(), "tt-agent-"));
    vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
  });

  afterEach(() => {
    rmSync(agentDir, { recursive: true, force: true });
  });

  it("a timer that fires while a human wait is active re-arms instead of aborting", () => {
    const s = setup();
    const { notifications, aborts, ctx } = makeCtx();

    s.start("call-1", "bash", ctx);
    vi.advanceTimersByTime(DEFAULT_MS - 10);
    expect(aborts).toHaveLength(0);

    // the 'Command not on the allowlist — run it?' prompt goes up just under the cap
    beginHumanWait("call-1");
    vi.advanceTimersByTime(10); // timer fires WHILE the human is being waited on
    expect(aborts).toHaveLength(0);
    expect(notifications).toHaveLength(0);

    // still well into the (re-armed) second limit: no abort
    vi.advanceTimersByTime(DEFAULT_MS - 5);
    expect(aborts).toHaveLength(0);

    // the human answers; the execution after the prompt counts again
    endHumanWait("call-1");
    vi.advanceTimersByTime(5); // re-armed timer fires with no active wait
    expect(aborts).toHaveLength(1);
    expect(notifications[0]).toContain('tool call "bash" exceeded the');
  });

  it("the re-armed limit is a FULL limit from the re-arm (not the remainder)", () => {
    const s = setup();
    const { aborts, ctx } = makeCtx();

    s.start("call-1", "bash", ctx);
    vi.advanceTimersByTime(DEFAULT_MS - 10);
    beginHumanWait("call-1");
    vi.advanceTimersByTime(10); // fires → re-arms for another FULL 30 min

    // the wait lasted "minutes", yet only a sliver of wall time passed:
    // no abort before the full re-armed limit elapses
    vi.advanceTimersByTime(DEFAULT_MS - 1);
    expect(aborts).toHaveLength(0);
    endHumanWait("call-1");
    vi.advanceTimersByTime(1);
    expect(aborts).toHaveLength(1);
  });

  it("a human wait for ANOTHER call does not pause this timer", () => {
    const s = setup();
    const { aborts, ctx } = makeCtx();

    s.start("call-1", "bash", ctx);
    beginHumanWait("call-other"); // e.g. a parallel ask_user-style prompt
    vi.advanceTimersByTime(DEFAULT_MS);
    expect(aborts).toHaveLength(1);
  });
});

describe("tool-timeout extension", () => {
  it("registers the expected handlers only", () => {
    const s = setup();
    expect([...s.registered].sort()).toEqual(
      [
        "tool_execution_start",
        "tool_execution_end",
        "agent_settled",
        "session_start",
        "session_shutdown",
      ].sort(),
    );
  });

  it("aborts with an intervention line when a tracked call outlives the limit", () => {
    const s = setup();
    const { notifications, aborts, ctx } = makeCtx();

    s.start("call-1", "bash", ctx);
    expect(aborts).toHaveLength(0);

    vi.advanceTimersByTime(DEFAULT_MS - 1);
    expect(aborts).toHaveLength(0); // just under the limit: still running

    vi.advanceTimersByTime(1);
    expect(aborts).toHaveLength(1);
    expect(notifications).toHaveLength(1);
    expect(notifications[0]).toBe(
      'harness intervention: tool call "bash" exceeded the 30-minute tool-call timeout — aborting the run.',
    );
  });

  it("clears the timer when tool_execution_end arrives", () => {
    const s = setup();
    const { aborts, ctx } = makeCtx();

    s.start("call-1", "bash", ctx);
    s.end("call-1");
    vi.advanceTimersByTime(DEFAULT_MS * 2);
    expect(aborts).toHaveLength(0);
  });

  it("does not time out the default-excluded tools (human wait + delegation)", () => {
    const s = setup();
    const { aborts, ctx } = makeCtx();

    for (const name of [
      "ask_user",
      "plannotator_submit_plan",
      "subagent",
      "dangerous_tool",
    ]) {
      s.start(`call-${name}`, name, ctx);
    }
    vi.advanceTimersByTime(DEFAULT_MS * 2);
    expect(aborts).toHaveLength(0);
  });

  it("honors the env exclude list (union with the defaults)", () => {
    vi.stubEnv(EXCLUDE_ENV, "my_workflow, other_tool");
    const s = setup();
    const { aborts, ctx } = makeCtx();

    s.start("wf", "my_workflow", ctx);
    s.start("ot", "other_tool", ctx);
    s.start("au", "ask_user", ctx);
    s.start("b", "bash", ctx);
    vi.advanceTimersByTime(DEFAULT_MS * 2);
    // only the unexcluded bash call fires
    expect(aborts).toHaveLength(1);
  });

  it("is fully disabled with a zero limit (no timers armed at all)", () => {
    vi.stubEnv(TIMEOUT_ENV, "0");
    const s = setup();
    const { aborts, ctx } = makeCtx();

    s.start("call-1", "bash", ctx);
    vi.advanceTimersByTime(DEFAULT_MS * 2);
    expect(aborts).toHaveLength(0);
  });

  it("re-reads the limit on every start (live edit applies to the next call)", () => {
    const s = setup();
    const a = makeCtx();
    const b = makeCtx();

    vi.stubEnv(TIMEOUT_ENV, "0"); // first call: disabled
    s.start("call-a", "bash", a.ctx);
    vi.stubEnv(TIMEOUT_ENV, "0.001"); // second call: 60 ms
    s.start("call-b", "bash", b.ctx);

    vi.advanceTimersByTime(59);
    expect(a.aborts).toHaveLength(0);
    expect(b.aborts).toHaveLength(0);
    vi.advanceTimersByTime(1);
    expect(a.aborts).toHaveLength(0);
    expect(b.aborts).toHaveLength(1);
    expect(b.notifications[0]).toContain("60-millisecond");
  });

  it("clears all pending timers on agent_settled (no timer outlives its run)", () => {
    const s = setup();
    const { aborts, ctx } = makeCtx();

    s.start("call-1", "bash", ctx);
    s.settled();
    vi.advanceTimersByTime(DEFAULT_MS * 2);
    expect(aborts).toHaveLength(0);
  });

  it("clears all pending timers on session_start (no stale timer on a new session)", () => {
    const s = setup();
    const { aborts, ctx } = makeCtx();

    s.start("call-1", "bash", ctx);
    s.sessionStart();
    vi.advanceTimersByTime(DEFAULT_MS * 2);
    expect(aborts).toHaveLength(0);
  });

  it("re-arms for a fresh run after a settle", () => {
    const s = setup();
    const first = makeCtx();
    const second = makeCtx();

    s.start("call-1", "bash", first.ctx);
    s.settled();
    s.start("call-2", "bash", second.ctx);
    vi.advanceTimersByTime(DEFAULT_MS);
    expect(first.aborts).toHaveLength(0);
    expect(second.aborts).toHaveLength(1);
  });

  it("times out each of parallel calls independently", () => {
    const s = setup();
    const a = makeCtx();
    const b = makeCtx();

    s.start("call-a", "bash", a.ctx);
    vi.advanceTimersByTime(DEFAULT_MS / 2);
    s.start("call-b", "read", b.ctx);

    vi.advanceTimersByTime(DEFAULT_MS / 2);
    expect(a.aborts).toHaveLength(1); // a hit its own 30 min
    expect(b.aborts).toHaveLength(0); // b is at 15 min

    vi.advanceTimersByTime(DEFAULT_MS / 2);
    expect(a.aborts).toHaveLength(1); // one-shot: never double-fires
    expect(b.aborts).toHaveLength(1); // b now at its own 30 min
  });

  it("is a no-op when the run is already idle at fire time (finished run)", () => {
    const s = setup();
    const { notifications, aborts, ctx } = makeCtx({ isIdle: () => true });

    s.start("call-1", "bash", ctx);
    vi.advanceTimersByTime(DEFAULT_MS);
    expect(aborts).toHaveLength(0);
    expect(notifications).toHaveLength(0);
  });

  it("survives a stale ctx (isIdle throws) without escaping into the loop", () => {
    const s = setup();
    const { notifications, aborts, ctx } = makeCtx({
      isIdle: () => {
        throw new Error("runner no longer active");
      },
    });

    s.start("call-1", "bash", ctx);
    expect(() => vi.advanceTimersByTime(DEFAULT_MS)).not.toThrow();
    expect(aborts).toHaveLength(0);
    expect(notifications).toHaveLength(0);
  });

  it("writes the parent-facing reason line in subagent children, before aborting", () => {
    vi.stubEnv(SUBAGENT_ENV, "1");
    // Pin depth too: the suite may run inside a subagent child (dogfood /
    // pipeline) where PI_SUBAGENT_DEPTH is set ambiently.
    vi.stubEnv("PI_SUBAGENT_DEPTH", "");
    const s = setup();
    const { notifications, aborts, ctx } = makeCtx();
    const writeSpy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation(() => true);

    s.start("call-1", "bash", ctx);
    vi.advanceTimersByTime(DEFAULT_MS);

    expect(writeSpy).toHaveBeenCalledTimes(1);
    const line = writeSpy.mock.calls[0][0] as string;
    const parsed = JSON.parse(line);
    expect(parsed.type).toBe("tool_timeout_abort");
    expect(parsed.reason).toBe(
      'tool call "bash" exceeded the 30-minute tool-call timeout',
    );
    // The line lands BEFORE the abort (and the user-facing intervention).
    expect(aborts).toHaveLength(1);
    expect(notifications).toHaveLength(1);
    writeSpy.mockRestore();
  });

  it("does not write the reason line outside subagent children", () => {
    // Pin BOTH subagent markers (repo convention for this exact case — see
    // mode-commands' beforeEach): running this suite inside a subagent
    // child (dogfood / pipeline) sets them ambiently, which would flip
    // this negative control even though the child-side line-write is the
    // CORRECT shipped behavior there.
    vi.stubEnv(SUBAGENT_ENV, "");
    vi.stubEnv("PI_SUBAGENT_DEPTH", "");
    const s = setup();
    const { aborts, ctx } = makeCtx();
    const writeSpy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation(() => true);

    s.start("call-1", "bash", ctx);
    vi.advanceTimersByTime(DEFAULT_MS);

    expect(writeSpy).not.toHaveBeenCalled();
    expect(aborts).toHaveLength(1);
    writeSpy.mockRestore();
  });

  it("ignores malformed events (missing id/name never arm)", () => {
    const handlers = new Map<string, Handler>();
    setupToolTimeout({
      on: (n: string, h: Handler) => handlers.set(n, h),
    } as never);
    const { aborts, ctx } = makeCtx();

    handlers.get("tool_execution_start")?.({ toolName: "bash" }, ctx); // no id
    handlers.get("tool_execution_start")?.({ toolCallId: "c1" }, ctx); // no name
    handlers.get("tool_execution_end")?.({}); // no id

    vi.advanceTimersByTime(DEFAULT_MS * 2);
    expect(aborts).toHaveLength(0);
  });
});
