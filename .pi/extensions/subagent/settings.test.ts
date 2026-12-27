import { describe, expect, it } from "vitest";
import {
  applySubagentOverrides,
  subagentModel,
  subagentThinking,
} from "../_shared/delegation/settings.ts";
import type { AgentConfig } from "../_shared/delegation/agents.ts";

// Case-insensitive settings-key matching: keys written by /subagent-*
// commands are canonical agent names (or "all"), but keys written before
// case-insensitive matching landed — or hand-edited — may differ in case.
// A lowercase "research" must still apply to the RESEARCH agent, exact
// keys must win over case variants, and the "all" fallback keeps working.

function makeAgent(
  name: string,
  overrides: Partial<AgentConfig> = {},
): AgentConfig {
  return {
    name,
    description: `desc ${name}`,
    systemPrompt: `prompt ${name}`,
    source: "user",
    filePath: `/tmp/${name}.md`,
    ...overrides,
  };
}

describe("subagentModel key matching", () => {
  it("matches a stored key that differs only in case (ToUpper)", () => {
    expect(subagentModel("RESEARCH", { research: "named-model" })).toBe(
      "named-model",
    );
  });

  it("prefers the exact key when a case variant coexists", () => {
    expect(
      subagentModel("RESEARCH", {
        RESEARCH: "exact-model",
        Research: "variant-model",
      }),
    ).toBe("exact-model");
  });

  it("named override (any case) still wins over the global all key", () => {
    expect(
      subagentModel("RESEARCH", { research: "named-model", all: "all-model" }),
    ).toBe("named-model");
  });

  it("falls back to the global all key (any case)", () => {
    expect(subagentModel("RESEARCH", { All: "all-model" })).toBe("all-model");
    expect(subagentModel("EXECUTION", { all: "all-model" })).toBe("all-model");
  });

  it("returns undefined for a name with no matching key at all", () => {
    expect(
      subagentModel("WRITER", { research: "named-model" }),
    ).toBeUndefined();
  });
});

describe("subagentThinking key matching", () => {
  it("matches a stored key that differs only in case (ToUpper)", () => {
    expect(subagentThinking("EXECUTION", { execution: "high" })).toBe("high");
  });

  it("prefers the exact key and falls back to the global all key", () => {
    expect(
      subagentThinking("PLAN", { PLAN: "medium", plan: "low", All: "minimal" }),
    ).toBe("medium");
    expect(subagentThinking("PLAN", { All: "minimal" })).toBe("minimal");
  });

  it("ignores entries whose value is not a valid level", () => {
    expect(subagentThinking("PLAN", { plan: "bogus" })).toBeUndefined();
  });
});

describe("applySubagentOverrides", () => {
  it("applies legacy lowercase settings keys to canonical agents", () => {
    const settings: any = {
      little_coder: {
        subagent_models: { research: "legacy-model" },
        subagent_thinking: { execution: "high" },
      },
    };
    const out = applySubagentOverrides(
      [makeAgent("RESEARCH", { model: "default-m" }), makeAgent("EXECUTION")],
      settings,
    );
    expect(out[0].model).toBe("legacy-model");
    expect(out[0].thinking).toBeUndefined();
    expect(out[1].thinking).toBe("high");
    expect(out[1].model).toBeUndefined();
  });

  it("leaves agents without any matching key untouched", () => {
    const settings: any = {
      little_coder: { subagent_models: { research: "legacy-model" } },
    };
    const out = applySubagentOverrides(
      [makeAgent("WRITER", { model: "own-model" })],
      settings,
    );
    expect(out[0].model).toBe("own-model");
  });
});
