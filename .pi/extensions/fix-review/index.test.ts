import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CUSTOM_TYPE_RUN_STATE,
  CUSTOM_TYPE_WORKFLOW_RUN_STATE,
} from "../_shared/delegation-log.js";
import setupFixReview, { FIX_REVIEW_INSTRUCTION } from "./index.ts";

const NO_REPORT_WARNING =
  "No completed review report found in this session — run /review, /review-quick, or /review-project first.";
const SUBAGENT_WARNING =
  "/fix-review is interactive-only and is disabled in subagent mode.";

/** A run-ledger entry (the same shape the pipelines record in-session). */
function ledgerEntry(
  runId: string,
  command: string,
  phase: string,
  status?: string,
  customType: string = CUSTOM_TYPE_RUN_STATE,
  extra: Record<string, unknown> = {},
) {
  return {
    type: "custom",
    customType,
    data: { runId, command, phase, ...(status ? { status } : {}), ...extra },
  };
}

/** A completed (end ok) run of `command` — exactly one delivered report. */
function completedRun(command: string, runId = "r1") {
  return [
    ledgerEntry(runId, command, "start", "running"),
    ledgerEntry(runId, command, "end", "ok"),
  ];
}

function withBranch(entries: unknown[]) {
  return { sessionManager: { getBranch: () => entries } };
}

/** A ctx with a notice recorder (plus any extra fields already present). */
function notices(
  recorder: { notices: [string, string][] },
  extra: Record<string, unknown> = {},
) {
  return {
    ui: {
      notify: (message: string, level?: "info" | "warning" | "error") => {
        recorder.notices.push([message, level ?? "info"]);
      },
    },
    ...extra,
  };
}

describe("/fix-review command", () => {
  function register() {
    let reg: { name: string; opts: any } | undefined;
    const sendUserMessage = vi.fn(async () => {});
    const pi = {
      sendUserMessage,
      registerCommand(name: string, opts: any) {
        reg = { name, opts };
      },
    };
    setupFixReview(pi as any);
    if (!reg) throw new Error("no command registered");
    return { reg, pi, sendUserMessage };
  }

  afterEach(() => {
    delete process.env.LITTLE_CODER_SUBAGENT;
    delete process.env.PI_SUBAGENT_DEPTH;
  });

  it("registers a command named 'fix-review' with a description", () => {
    const { reg } = register();
    expect(reg.name).toBe("fix-review");
    expect(typeof reg.opts.description).toBe("string");
    expect(reg.opts.description.length).toBeGreaterThan(0);
    expect(typeof reg.opts.handler).toBe("function");
  });

  it("the instruction carries the core request and the working contract", () => {
    expect(FIX_REVIEW_INSTRUCTION).toContain(
      "Please go through the review and address the issues using subagents where appropriate.",
    );
    expect(FIX_REVIEW_INSTRUCTION).toContain("subagent");
    expect(FIX_REVIEW_INSTRUCTION).toContain("EXECUTION");
    expect(FIX_REVIEW_INSTRUCTION).toContain("highest severity first");
  });

  it("delivers the instruction as a follow-up user message when a /review run completed", async () => {
    const { reg, sendUserMessage } = register();
    await reg.opts.handler("", withBranch(completedRun("review")));
    expect(sendUserMessage).toHaveBeenCalledTimes(1);
    const [text, opts] = sendUserMessage.mock.calls[0] as unknown as [
      string,
      any,
    ];
    expect(text).toBe(FIX_REVIEW_INSTRUCTION);
    expect(opts).toEqual({ deliverAs: "followUp" });
  });

  describe("preflight: a completed review run must be in the session", () => {
    it.each(["review-quick", "review-project"])(
      "counts a completed %s run",
      async (command) => {
        const { reg, sendUserMessage } = register();
        await reg.opts.handler("", withBranch(completedRun(command)));
        expect(sendUserMessage).toHaveBeenCalledTimes(1);
      },
    );

    it("counts a completed LEGACY review-focused run (removed command)", async () => {
      const { reg, sendUserMessage } = register();
      await reg.opts.handler("", withBranch(completedRun("review-focused")));
      expect(sendUserMessage).toHaveBeenCalledTimes(1);
    });

    it("warns and sends nothing with no session history (no sessionManager)", async () => {
      const { reg, sendUserMessage } = register();
      const recorder: { notices: [string, string][] } = { notices: [] };
      await reg.opts.handler("", notices(recorder));
      expect(sendUserMessage).not.toHaveBeenCalled();
      expect(recorder.notices).toEqual([[NO_REPORT_WARNING, "warning"]]);
    });

    it("warns and sends nothing when the branch has no run ledger at all", async () => {
      const { reg, sendUserMessage } = register();
      const recorder: { notices: [string, string][] } = { notices: [] };
      await reg.opts.handler(
        "",
        notices(recorder, {
          sessionManager: {
            getBranch: () => [
              { type: "message", message: { role: "user", content: "hello" } },
            ],
          },
        }),
      );
      expect(sendUserMessage).not.toHaveBeenCalled();
      expect(recorder.notices).toEqual([[NO_REPORT_WARNING, "warning"]]);
    });

    it("warns and sends nothing when the review run FAILED (no report delivered)", async () => {
      const { reg, sendUserMessage } = register();
      const recorder: { notices: [string, string][] } = { notices: [] };
      await reg.opts.handler(
        "",
        notices(recorder, {
          sessionManager: {
            getBranch: () => [
              ledgerEntry("r1", "review", "start", "running"),
              ledgerEntry("r1", "review", "REVIEW-BUGS", "failed"),
              ledgerEntry("r1", "review", "end", "failed"),
            ],
          },
        }),
      );
      expect(sendUserMessage).not.toHaveBeenCalled();
      expect(recorder.notices).toEqual([[NO_REPORT_WARNING, "warning"]]);
    });

    it("warns and sends nothing for an INTERRUPTED review run (crashed before delivery)", async () => {
      const { reg, sendUserMessage } = register();
      const recorder: { notices: [string, string][] } = { notices: [] };
      await reg.opts.handler(
        "",
        notices(recorder, {
          sessionManager: {
            getBranch: () => [
              ledgerEntry("r1", "review", "start", "running"),
              ledgerEntry("r1", "review", "REVIEW-BUGS", "ok"),
              // crash — no end entry
            ],
          },
        }),
      );
      expect(sendUserMessage).not.toHaveBeenCalled();
      expect(recorder.notices).toEqual([[NO_REPORT_WARNING, "warning"]]);
    });

    it("ignores completed NON-review runs (deep-plan, deslop)", async () => {
      for (const command of ["deep-plan", "deslop"]) {
        const { reg, sendUserMessage } = register();
        const recorder: { notices: [string, string][] } = { notices: [] };
        await reg.opts.handler(
          "",
          notices(recorder, {
            sessionManager: { getBranch: () => completedRun(command) },
          }),
        );
        expect(sendUserMessage, command).not.toHaveBeenCalled();
        expect(recorder.notices).toEqual([[NO_REPORT_WARNING, "warning"]]);
      }
    });

    it("does not count a completed WORKFLOW named 'review' (different run family)", async () => {
      const { reg, sendUserMessage } = register();
      const recorder: { notices: [string, string][] } = { notices: [] };
      await reg.opts.handler(
        "",
        notices(recorder, {
          sessionManager: {
            getBranch: () => [
              ledgerEntry(
                "w1",
                "workflow",
                "start",
                "running",
                CUSTOM_TYPE_WORKFLOW_RUN_STATE,
                { commandArgs: "review" },
              ),
              ledgerEntry(
                "w1",
                "workflow",
                "end",
                "ok",
                CUSTOM_TYPE_WORKFLOW_RUN_STATE,
              ),
            ],
          },
        }),
      );
      expect(sendUserMessage).not.toHaveBeenCalled();
      expect(recorder.notices).toEqual([[NO_REPORT_WARNING, "warning"]]);
    });

    it("sends when a completed review run is ANYWHERE in the branch (not just the last entry)", async () => {
      const { reg, sendUserMessage } = register();
      await reg.opts.handler(
        "",
        withBranch([
          ...completedRun("review"),
          // later conversation after the review
          { type: "message", message: { role: "user", content: "thanks" } },
        ]),
      );
      expect(sendUserMessage).toHaveBeenCalledTimes(1);
    });
  });

  describe("subagent-mode guard (both env markers, symmetric)", () => {
    it.each(["PI_SUBAGENT_DEPTH", "LITTLE_CODER_SUBAGENT"])(
      "warns and sends nothing when %s is set (even with a review in the branch)",
      async (marker) => {
        process.env[marker] = "1";
        const { reg, sendUserMessage } = register();
        const recorder: { notices: [string, string][] } = { notices: [] };
        await reg.opts.handler(
          "",
          notices(recorder, {
            sessionManager: { getBranch: () => completedRun("review") },
          }),
        );
        expect(sendUserMessage).not.toHaveBeenCalled();
        expect(recorder.notices).toEqual([[SUBAGENT_WARNING, "warning"]]);
      },
    );
  });
});
