import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  applySubagentEnd,
  applySubagentStart,
  applySubagentUpdate,
  createSubagentActivity,
  subagentActivityCounts,
  subagentRunningFromPartial,
  subagentTaskCountFromArgs,
  type SubagentActivity,
} from "./subagent-tracker.ts";
import { SEGMENTS } from "./segments.ts";
import type { SegmentContext } from "./types.ts";

function row(exitCode: number, stopReason?: string): unknown {
  return stopReason ? { exitCode, stopReason } : { exitCode };
}

function partial(...rows: unknown[]): unknown {
  return { content: [], details: { results: rows } };
}

describe("subagentTaskCountFromArgs", () => {
  it("single mode and malformed args count as one task", () => {
    expect(subagentTaskCountFromArgs({ agent: "EXECUTION", task: "x" })).toBe(
      1,
    );
    expect(subagentTaskCountFromArgs({ tasks: [] })).toBe(1);
    expect(subagentTaskCountFromArgs(undefined)).toBe(1);
    expect(subagentTaskCountFromArgs("nope")).toBe(1);
  });

  it("parallel mode counts its tasks", () => {
    expect(
      subagentTaskCountFromArgs({
        tasks: [
          { agent: "A", task: "1" },
          { agent: "B", task: "2" },
        ],
      }),
    ).toBe(2);
  });
});

describe("subagentRunningFromPartial", () => {
  it("counts still-running (exitCode -1) rows", () => {
    expect(subagentRunningFromPartial(partial(row(-1), row(0), row(-1)))).toBe(
      2,
    );
  });

  it("returns null (count unknown) for the empty queued-notice shape and malformed payloads", () => {
    // makeDetails([]) — the tool's queued/degraded update — must NEVER
    // read as "0 running".
    expect(subagentRunningFromPartial(partial())).toBeNull();
    expect(subagentRunningFromPartial(undefined)).toBeNull();
    expect(subagentRunningFromPartial({ content: [] })).toBeNull();
    expect(
      subagentRunningFromPartial({ details: { results: "x" } }),
    ).toBeNull();
  });
});

describe("subagent activity lifecycle", () => {
  function started(): SubagentActivity {
    const a = createSubagentActivity();
    applySubagentStart(a, "call1", { agent: "EXECUTION", task: "x" });
    return a;
  }

  it("start registers the expected task count", () => {
    const a = createSubagentActivity();
    applySubagentStart(a, "c1", {
      tasks: [
        { agent: "A", task: "1" },
        { agent: "B", task: "2" },
      ],
    });
    expect(subagentActivityCounts(a)).toEqual({
      running: 2,
      done: 0,
      failed: 0,
    });
  });

  it("update refines the running count only on real change, and only for tracked calls", () => {
    const a = started();
    expect(applySubagentUpdate(a, "call1", partial(row(-1)))).toBe(false); // still 1
    expect(applySubagentUpdate(a, "call1", partial(row(0)))).toBe(true); // finished task
    expect(subagentActivityCounts(a).running).toBe(0);
    expect(applySubagentUpdate(a, "unknown", partial(row(-1)))).toBe(false);
    expect(subagentActivityCounts(a).running).toBe(0);
    // queued-notice partial keeps the previous count
    applySubagentUpdate(a, "call1", partial(row(-1)));
    expect(applySubagentUpdate(a, "call1", partial())).toBe(false);
    expect(subagentActivityCounts(a).running).toBe(1);
  });

  it("end settles per-task outcomes and clears the live entry", () => {
    const a = createSubagentActivity();
    applySubagentStart(a, "c1", {
      tasks: [
        { agent: "A", task: "1" },
        { agent: "B", task: "2" },
        { agent: "C", task: "3" },
      ],
    });
    expect(
      applySubagentEnd(
        a,
        "c1",
        partial(row(0), row(1), row(0, "aborted")),
        true,
      ),
    ).toBe(true);
    expect(subagentActivityCounts(a)).toEqual({
      running: 0,
      done: 1,
      failed: 2,
    });
  });

  it("a row that is neither a shape we know nor exit 0 counts as failed", () => {
    const a = started();
    applySubagentEnd(a, "call1", partial(row(0), { weird: true }), true);
    expect(subagentActivityCounts(a)).toEqual({
      running: 0,
      done: 1,
      failed: 1,
    });
  });

  it("end without task rows (gate-blocked, unknown agent) settles as one task", () => {
    const a = started();
    expect(applySubagentEnd(a, "call1", { content: [] }, true)).toBe(true);
    expect(subagentActivityCounts(a)).toEqual({
      running: 0,
      done: 0,
      failed: 1,
    });

    const b = started();
    expect(applySubagentEnd(b, "call1", { content: [] }, false)).toBe(true);
    expect(subagentActivityCounts(b).done).toBe(1);
  });

  it("an untracked end still settles tasks but reports false", () => {
    const a = createSubagentActivity();
    expect(applySubagentEnd(a, "late", partial(row(0), row(-1)), false)).toBe(
      false,
    );
    // exitCode -1 at END is a settled row that never reported completion —
    // not failed by the mirror rule (exitCode -1 = ran-without-verdict),
    // so it lands in done; running stays 0 either way.
    expect(subagentActivityCounts(a)).toEqual({
      running: 0,
      done: 2,
      failed: 0,
    });
  });

  it("running sums across concurrent calls", () => {
    const a = createSubagentActivity();
    applySubagentStart(a, "c1", { agent: "A", task: "1" });
    applySubagentStart(a, "c2", {
      tasks: [
        { agent: "B", task: "2" },
        { agent: "C", task: "3" },
      ],
    });
    expect(subagentActivityCounts(a).running).toBe(3);
    applySubagentEnd(a, "c2", partial(row(0), row(0)), false);
    expect(subagentActivityCounts(a)).toEqual({
      running: 1,
      done: 2,
      failed: 0,
    });
  });
});

describe("subagents segment rendering", () => {
  // Deterministic ASCII icons regardless of the test host's terminal env.
  // Per-test, NOT in the describe body: a describe body runs at COLLECTION
  // time, so the set+restore there completed before any test executed and
  // the tests ran under the host's own env — on a nerd-font terminal
  // (TERM_PROGRAM=iTerm.app, POWERLINE_NERD_FONTS unset) the segment renders
  // the glyph icon and the ASCII-icon assertions below go red.
  let savedNerd: string | undefined;
  beforeEach(() => {
    savedNerd = process.env.POWERLINE_NERD_FONTS;
    // hasNerdFonts() reads the env per render call (icons.ts), so pinning it
    // per test is enough to make the glyph choice deterministic.
    process.env.POWERLINE_NERD_FONTS = "0";
  });
  afterEach(() => {
    if (savedNerd === undefined) delete process.env.POWERLINE_NERD_FONTS;
    else process.env.POWERLINE_NERD_FONTS = savedNerd;
  });

  function segCtx(subagents: {
    running: number;
    done: number;
    failed: number;
  }): SegmentContext {
    return {
      subagents,
      theme: { fg: (color: string, text: string) => `[${color}]${text}` },
      options: {},
    } as unknown as SegmentContext;
  }

  const render = (subagents: {
    running: number;
    done: number;
    failed: number;
  }) => SEGMENTS.subagents.render(segCtx(subagents));

  it("hidden while nothing has run and nothing runs", () => {
    expect(render({ running: 0, done: 0, failed: 0 })).toEqual({
      content: "",
      visible: false,
    });
  });

  it("shows only the active parts, labeled by the agents icon", () => {
    const r = render({ running: 2, done: 0, failed: 0 });
    expect(r.visible).toBe(true);
    expect(r.content).toContain("AG"); // ASCII agents icon
    expect(r.content).toContain("[warning]⏳2");
    expect(r.content).not.toContain("✓");
    expect(r.content).not.toContain("✗");
  });

  it("running + settled counts render together", () => {
    const r = render({ running: 1, done: 5, failed: 1 });
    expect(r.content).toContain("[warning]⏳1");
    expect(r.content).toContain("[success]✓5");
    expect(r.content).toContain("[error]✗1");
  });
});
