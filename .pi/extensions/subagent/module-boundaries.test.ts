import { describe, expect, it } from "vitest";
import * as sharedApi from "../_shared/delegation/api.js";
import * as sharedAgents from "../_shared/delegation/agents.js";
import * as sharedDepth from "../_shared/delegation/depth.js";
import * as sharedRender from "../_shared/delegation/render.js";
import * as sharedRunner from "../_shared/delegation/runner.js";
import * as sharedRunnerCli from "../_shared/delegation/runner-cli.js";
import * as sharedRunnerEvents from "../_shared/delegation/runner-events.js";
import * as sharedSettings from "../_shared/delegation/settings.js";
import * as sharedTrust from "../_shared/delegation/trust.js";
import * as sharedTypes from "../_shared/delegation/types.js";
import * as legacyApi from "./api.js";
import * as legacyAgents from "./agents.js";
import * as legacyDepth from "./depth.js";
import * as legacyRender from "./render.js";
import * as legacyRunner from "./runner.js";
import * as legacyRunnerCli from "./runner-cli.js";
import * as legacyRunnerEvents from "./runner-events.js";
import * as legacySettings from "./settings.js";
import * as legacyTrust from "./trust.js";
import * as legacyTypes from "./types.js";

describe("subagent compatibility boundaries", () => {
  it("keeps the former subagent imports as shared delegation re-exports", () => {
    expect(legacyApi.runAgent).toBe(sharedApi.runAgent);
    expect(legacyAgents.discoverAgents).toBe(sharedAgents.discoverAgents);
    expect(legacyDepth.resolveDelegationDepthConfig).toBe(
      sharedDepth.resolveDelegationDepthConfig,
    );
    expect(legacyRender.renderCall).toBe(sharedRender.renderCall);
    expect(legacyRunner.runAgent).toBe(sharedRunner.runAgent);
    expect(legacyRunnerCli.parseInheritedCliArgs).toBe(
      sharedRunnerCli.parseInheritedCliArgs,
    );
    expect(legacyRunnerEvents.getResultSummaryText).toBe(
      sharedRunnerEvents.getResultSummaryText,
    );
    expect(legacySettings.readSettings).toBe(sharedSettings.readSettings);
    expect(legacyTrust.trustProjectAgents).toBe(sharedTrust.trustProjectAgents);
    expect(legacyTypes.emptyUsage).toBe(sharedTypes.emptyUsage);
  });
});
