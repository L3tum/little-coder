// SPDX-FileCopyrightText: 2026 Hari Srinivasan <harisrini21@gmail.com>
// SPDX-License-Identifier: AGPL-3.0-only
//
// Vendored AGPL code — tests for the @observal/pi-insights vendor copy.

import { describe, expect, it } from "vitest";

import { aggregateData } from "./stats.ts";
import { computeTemporalData } from "./temporal.ts";
import { generateHTML } from "./report-html.ts";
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
  underlying_goal: "Fix a <login> bug",
  goal_categories: { debugging: 1 },
  outcome: "success",
  user_satisfaction_counts: { satisfied: 1 },
  assistant_helpfulness: "very_helpful",
  session_type: "debugging",
  friction_counts: { flaky_tests: 2 },
  friction_detail: "The <test> suite kept failing",
  primary_success: "Bug fixed",
  brief_summary: "Fixed a login bug.",
};

const sections = {
  project_areas: {
    areas: [
      {
        name: "Auth",
        session_count: 2,
        description: "Login & session handling",
      },
    ],
  },
  interaction_style: {
    narrative: "The user is <terse> & direct.",
    key_pattern: "Short commands",
  },
  what_works: {
    intro: "Strong patterns found.",
    impressive_workflows: [
      { title: "TDD loop", description: "Red-green-refactor" },
    ],
  },
  friction_analysis: {
    intro: "Some friction observed.",
    categories: [
      {
        category: "Flaky tests",
        description: "Tests fail <intermittently>",
        examples: ["Timeout in ci.sh"],
      },
    ],
    resolved: [],
    ongoing: [],
  },
  suggestions: {
    usage_patterns: ["Batch <edits> where safe"],
  },
  on_the_horizon: {
    opportunities: [{ title: "Plugin system", description: "Expose hooks" }],
  },
  model_efficiency: {
    notes: "Sonnet dominates.",
    anomalies: [],
  },
};

const synthesis = {
  whats_working: "Clear <goal> statements",
  whats_hindering: "Flaky `tests`",
  quick_wins: "Stabilize the suite",
  ambitious_workflows: "",
};

describe("generateHTML", () => {
  const agg = aggregateData([metaA], new Map([["sess-aaa-1", facetsA]]));
  const temporal = computeTemporalData(
    [metaA],
    new Map([["sess-aaa-1", facetsA]]),
  );

  it("renders a complete, escaped HTML document", () => {
    const html = generateHTML(agg, sections, synthesis, temporal);
    expect(html.startsWith("<!DOCTYPE html>")).toBe(true);
    expect(html).toContain("</html>");
    expect(html).toContain("Pi Insights");
    expect(html).toContain("--bg: #0d0f12");
    expect(html).toContain("2026-05-01");
  });

  it("escaps user-provided text in the rendered report", () => {
    const html = generateHTML(agg, sections, synthesis, temporal);
    expect(html).toContain("&lt;terse&gt;");
    expect(html).toContain("&lt;goal&gt;");
    expect(html).not.toContain("is <terse> & direct");
  });

  it("is deterministic for identical inputs", () => {
    expect(generateHTML(agg, sections, synthesis, temporal)).toBe(
      generateHTML(agg, sections, synthesis, temporal),
    );
  });

  it("handles empty aggregates and sections without crashing", () => {
    const html = generateHTML(
      aggregateData([], new Map()),
      {},
      {},
      computeTemporalData([], new Map()),
    );
    expect(html.startsWith("<!DOCTYPE html>")).toBe(true);
    expect(html).toContain("</html>");
  });
});
