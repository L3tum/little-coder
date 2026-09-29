// SPDX-FileCopyrightText: 2026 Hari Srinivasan <harisrini21@gmail.com>
// SPDX-License-Identifier: AGPL-3.0-only
//
// Vendored AGPL code — tests for the @observal/pi-insights vendor copy.

import { describe, expect, it } from "vitest";

import {
  buildSectionPrompts,
  buildSharedDataBlock,
  buildSynthesisPrompt,
  CHUNK_SUMMARIZE_PROMPT,
  FACET_EXTRACT_PROMPT,
  parseJsonFromResponse,
  PI_FEATURES_REFERENCE,
} from "./prompts.ts";
import { aggregateData } from "./stats.ts";
import { computeTemporalData } from "./temporal.ts";
import type { UserContext } from "./types.ts";

const userCtx: UserContext = {
  existing_agents_md_rules: ["Always run the test suite"],
  installed_skills: ["find-skills"],
  installed_extensions: ["pi-insights"],
  installed_packages: [],
  default_model: "claude-sonnet-4-5",
};

describe("parseJsonFromResponse", () => {
  it("extracts JSON from a fenced code block", () => {
    expect(parseJsonFromResponse('```json\n{"a": 1}\n```')).toEqual({ a: 1 });
  });

  it("extracts JSON embedded in prose", () => {
    expect(parseJsonFromResponse('noise {"b": 2} tail')).toEqual({ b: 2 });
  });

  it("returns null when no valid JSON is present", () => {
    expect(parseJsonFromResponse("no json here")).toBeNull();
    expect(parseJsonFromResponse("{bad json")).toBeNull();
  });
});

describe("facet prompt templates", () => {
  it("are stable, non-empty templates", () => {
    expect(
      CHUNK_SUMMARIZE_PROMPT.startsWith(
        "Summarize this portion of a session transcript",
      ),
    ).toBe(true);
    expect(
      FACET_EXTRACT_PROMPT.startsWith(
        "Analyze this session and extract structured facets",
      ),
    ).toBe(true);
    expect(FACET_EXTRACT_PROMPT).toContain("goal_categories");
    expect(FACET_EXTRACT_PROMPT.endsWith("SESSION:\n")).toBe(true);
    expect(PI_FEATURES_REFERENCE.startsWith("## PI FEATURES REFERENCE:")).toBe(
      true,
    );
  });
});

describe("buildSharedDataBlock", () => {
  it("emits a JSON prefix followed by the human-readable sections", () => {
    const agg = aggregateData([], new Map());
    const block = buildSharedDataBlock(
      agg,
      computeTemporalData([], new Map()),
      userCtx,
    );
    const jsonPart = block.slice(0, block.indexOf("\n\nSESSION SUMMARIES:"));
    const parsed = JSON.parse(jsonPart) as Record<string, unknown>;
    expect(parsed.sessions).toBe(0);
    expect(block).toContain("SESSION SUMMARIES:");
    expect(block).toContain("TEMPORAL CONTEXT:");
    expect(block).toContain("USER EXISTING SETUP");
    expect(block).toContain("Default model: claude-sonnet-4-5");
  });
});

describe("buildSectionPrompts", () => {
  it("returns all 8 section prompts, each embedding the data block", () => {
    const agg = aggregateData([], new Map());
    const temporal = computeTemporalData([], new Map());
    const block = buildSharedDataBlock(agg, temporal, userCtx);
    const prompts = buildSectionPrompts(block, temporal, userCtx);
    expect(Object.keys(prompts).sort()).toEqual([
      "friction_analysis",
      "fun_ending",
      "interaction_style",
      "model_efficiency",
      "on_the_horizon",
      "project_areas",
      "suggestions",
      "what_works",
    ]);
    for (const text of Object.values(prompts)) {
      expect(typeof text).toBe("string");
      expect(text).toContain("DATA:");
      expect(text).toContain(block);
    }
  });
});

describe("buildSynthesisPrompt", () => {
  it("embeds the data block and the section results", () => {
    const agg = aggregateData([], new Map());
    const block = buildSharedDataBlock(
      agg,
      computeTemporalData([], new Map()),
      userCtx,
    );
    const s = buildSynthesisPrompt(block, {
      project_areas: { areas: [{ name: "Auth" }] },
    });
    expect(s).toContain("At a Glance");
    expect(s).toContain("Auth");
  });
});
