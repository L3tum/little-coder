import { describe, expect, it } from "vitest";
import {
  hasPlannotatorExtension,
  includePlanModeTools,
  withPlanModeToolsArgv,
} from "./plannotator-tools.mjs";

describe("plannotator tool allowlist policy", () => {
  it("adds both phase tools without duplicates", () => {
    expect(includePlanModeTools(["read", "plannotator_submit_plan"])).toEqual([
      "read",
      "plannotator_submit_plan",
      "plannotator_mark_done",
    ]);
  });

  it("recognizes vendored and package extension paths", () => {
    expect(
      hasPlannotatorExtension([
        "--extension",
        "/repo/vendor/plannotator/index.ts",
      ]),
    ).toBe(true);
    expect(
      hasPlannotatorExtension([
        "--extension",
        "/repo/node_modules/@plannotator/pi-extension/index.ts",
      ]),
    ).toBe(true);
    expect(
      hasPlannotatorExtension(["--extension", "/repo/other/index.ts"]),
    ).toBe(false);
  });

  it("merges space-separated and inline tool allowlists", () => {
    expect(withPlanModeToolsArgv(["--tools", "read,bash", "--print"])).toEqual([
      "--tools",
      "read,bash,plannotator_submit_plan,plannotator_mark_done",
      "--print",
    ]);
    expect(withPlanModeToolsArgv(["--tools=read"])).toEqual([
      "--tools",
      "read,plannotator_submit_plan,plannotator_mark_done",
    ]);
    expect(withPlanModeToolsArgv(["-t", "read"])).toEqual([
      "-t",
      "read,plannotator_submit_plan,plannotator_mark_done",
    ]);
    expect(withPlanModeToolsArgv(["-t=read", "-t", "bash"])).toEqual([
      "--tools",
      "read",
      "-t",
      "bash,plannotator_submit_plan,plannotator_mark_done",
    ]);
    expect(
      withPlanModeToolsArgv([
        "--tools=read",
        "--exclude-tools=bash",
        "-xt=write",
      ]),
    ).toEqual([
      "--tools",
      "read,plannotator_submit_plan,plannotator_mark_done",
      "--exclude-tools",
      "bash",
      "--exclude-tools",
      "write",
    ]);
  });

  it("uses the last allowlist, retains planner tools under --no-tools, and preserves prompt text", () => {
    expect(
      withPlanModeToolsArgv(["--tools", "read", "--tools=bash", "--print"]),
    ).toEqual([
      "--tools",
      "read",
      "--tools",
      "bash,plannotator_submit_plan,plannotator_mark_done",
      "--print",
    ]);
    expect(withPlanModeToolsArgv(["--tools", "read", "--no-tools"])).toEqual([
      "--tools",
      "read,plannotator_submit_plan,plannotator_mark_done",
      "--no-tools",
    ]);
    expect(withPlanModeToolsArgv(["-t", "read", "-nt"])).toEqual([
      "-t",
      "read,plannotator_submit_plan,plannotator_mark_done",
      "-nt",
    ]);
    expect(withPlanModeToolsArgv(["-t=read", "--no-tools"])).toEqual([
      "--tools",
      "read,plannotator_submit_plan,plannotator_mark_done",
      "--no-tools",
    ]);
    expect(withPlanModeToolsArgv(["--no-tools"])).toEqual([
      "--tools",
      "plannotator_submit_plan,plannotator_mark_done",
    ]);
    expect(withPlanModeToolsArgv(["-nt"])).toEqual([
      "--tools",
      "plannotator_submit_plan,plannotator_mark_done",
    ]);
    expect(withPlanModeToolsArgv(["--", "--tools", "read"])).toEqual([
      "--",
      "--tools",
      "read",
    ]);
  });
});
