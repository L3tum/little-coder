import { afterEach, describe, expect, it } from "vitest";
import { isSubagentProcess } from "./subagent-process.ts";

describe("isSubagentProcess", () => {
  afterEach(() => {
    delete process.env.LITTLE_CODER_SUBAGENT;
    delete process.env.PI_SUBAGENT_DEPTH;
  });

  it("is true when only LITTLE_CODER_SUBAGENT is set", () => {
    process.env.LITTLE_CODER_SUBAGENT = "1";
    expect(isSubagentProcess()).toBe(true);
  });

  it("is true when only PI_SUBAGENT_DEPTH is set", () => {
    process.env.PI_SUBAGENT_DEPTH = "1";
    expect(isSubagentProcess()).toBe(true);
  });

  it("is true when both markers are set", () => {
    process.env.LITTLE_CODER_SUBAGENT = "1";
    process.env.PI_SUBAGENT_DEPTH = "1";
    expect(isSubagentProcess()).toBe(true);
  });

  it("is false when neither marker is set", () => {
    expect(isSubagentProcess()).toBe(false);
  });

  it("is false when both markers are set to empty strings", () => {
    process.env.LITTLE_CODER_SUBAGENT = "";
    process.env.PI_SUBAGENT_DEPTH = "";
    expect(isSubagentProcess()).toBe(false);
  });
});
