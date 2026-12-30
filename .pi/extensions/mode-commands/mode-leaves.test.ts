import { describe, expect, it, vi } from "vitest";
import * as modeCommands from "./index.js";
import * as modeState from "./mode-state.js";
import {
  hasPipelineRunPending,
  launchPipeline,
  waitForPipelineRuns,
} from "./pipeline-runtime.js";

describe("mode-commands leaf boundaries", () => {
  it("preserves the public mode constants and pipeline runtime barrel exports", () => {
    expect(modeCommands.waitForPipelineRuns).toBe(waitForPipelineRuns);
    expect(modeCommands.hasPipelineRunPending).toBe(hasPipelineRunPending);
    expect(modeCommands.DEEP_PLAN_HANDOFF_RULE).toBe(
      modeState.DEEP_PLAN_HANDOFF_RULE,
    );
    expect(modeCommands.DESLOP_HANDOFF_RULE).toBe(
      modeState.DESLOP_HANDOFF_RULE,
    );
    expect(modeCommands.DEEP_PLAN_APPROVAL_TRIGGERS).toBe(
      modeState.DEEP_PLAN_APPROVAL_TRIGGERS,
    );
  });

  it("settles detached launch bookkeeping when a driver rejects", async () => {
    const notify = vi.fn();
    launchPipeline({ ui: { notify } } as never, "/leaf-test", async () => {
      throw new Error("leaf driver failed");
    });
    expect(hasPipelineRunPending()).toBe(true);
    await expect(waitForPipelineRuns()).resolves.toBeUndefined();
    expect(hasPipelineRunPending()).toBe(false);
    expect(notify).toHaveBeenCalledWith(
      "Pipeline /leaf-test ended abnormally: leaf driver failed",
      "error",
    );
  });
});
