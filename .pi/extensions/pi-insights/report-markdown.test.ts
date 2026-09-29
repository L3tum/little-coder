// SPDX-FileCopyrightText: 2026 Hari Srinivasan <harisrini21@gmail.com>
// SPDX-License-Identifier: AGPL-3.0-only
//
// Vendored AGPL code — tests for the @observal/pi-insights vendor copy.

import { describe, expect, it } from "vitest";

import { aggregateData } from "./stats.ts";
import { computeTemporalData } from "./temporal.ts";
import { generateMarkdown } from "./report-markdown.ts";
import type { SessionFacets, SessionMeta } from "./types.ts";

const metaA: SessionMeta = {
  session_id: "sess-aaa-1",
  session_path: "/s/sess-aaa-1.jsonl",
  project_path: "/home/u/repo",
  start_time: "2026-05-01T10:00:00.000Z",
  duration_minutes: 40,
  user_message_count: 2,
  assistant_message_count: 2,
  tool_counts: { bash: 1 },
  languages: { TypeScript: 1 },
  git_commits: 1,
  git_pushes: 0,
  input_tokens: 300,
  output_tokens: 130,
  total_cost: 0.0103,
  first_prompt: "Fix the login bug",
  user_interruptions: 0,
  user_response_times: [12.5, 30.25],
  tool_errors: 0,
  tool_error_categories: {},
  uses_subagent: false,
  uses_mcp: false,
  lines_added: 120,
  lines_removed: 30,
  files_modified: 3,
  message_hours: [10],
  user_message_timestamps: ["2026-05-01T10:00:00.000Z"],
  model_usage: {
    "claude-sonnet-4-5": {
      input_tokens: 300,
      output_tokens: 130,
      cost: 0.0103,
      message_count: 2,
    },
  },
};

const facetsA: SessionFacets = {
  session_id: "sess-aaa-1",
  underlying_goal: "Fix a bug",
  goal_categories: { debugging: 1 },
  outcome: "success",
  user_satisfaction_counts: { satisfied: 1 },
  assistant_helpfulness: "very_helpful",
  session_type: "debugging",
  friction_counts: {},
  friction_detail: "",
  primary_success: "Bug fixed",
  brief_summary: "Fixed a login bug.",
};

const sections = {
  project_areas: {
    areas: [{ name: "Auth", session_count: 2, description: "Login handling" }],
  },
  what_works: {
    intro: "Strong patterns.",
    impressive_workflows: [
      { title: "TDD loop", description: "Red-green-refactor" },
    ],
  },
};

const synthesis = {
  whats_working: "Clear goals",
  whats_hindering: "Flaky tests",
  quick_wins: "Stabilize the suite",
};

describe("generateMarkdown", () => {
  it("renders a complete markdown report with key sections", () => {
    const agg = aggregateData([metaA], new Map([["sess-aaa-1", facetsA]]));
    const temporal = computeTemporalData(
      [metaA],
      new Map([["sess-aaa-1", facetsA]]),
    );
    const md = generateMarkdown(agg, sections, synthesis, temporal);
    expect(md.startsWith("# Pi Insights")).toBe(true);
    expect(md).toContain("2026-05-01");
    expect(md).toContain("1 sessions");
    expect(md).toContain("## ⚡ Summary");
    expect(md).toContain("By the Numbers");
    expect(md).toContain("Where You Worked");
    expect(md).toContain("Auth");
  });

  it("omits the weekly-diff section when there are no headlines", () => {
    const agg = aggregateData([], new Map());
    const md = generateMarkdown(
      agg,
      {},
      {},
      computeTemporalData([], new Map()),
    );
    expect(md).toContain("# Pi Insights");
    expect(md).not.toContain("What Changed This Week");
  });

  it("is deterministic for identical inputs", () => {
    const agg = aggregateData([metaA], new Map([["sess-aaa-1", facetsA]]));
    const temporal = computeTemporalData(
      [metaA],
      new Map([["sess-aaa-1", facetsA]]),
    );
    expect(generateMarkdown(agg, sections, synthesis, temporal)).toBe(
      generateMarkdown(agg, sections, synthesis, temporal),
    );
  });
});
