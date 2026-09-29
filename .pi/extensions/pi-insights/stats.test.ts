// SPDX-FileCopyrightText: 2026 Hari Srinivasan <harisrini21@gmail.com>
// SPDX-License-Identifier: AGPL-3.0-only
//
// Vendored AGPL code — tests for the @observal/pi-insights vendor copy.

import { describe, expect, it } from "vitest";

import {
  aggregateData,
  detectMultiClauding,
  displayLabel,
  median,
  mergeRecord,
  modeStr,
  top8,
} from "./stats.ts";
import type { SessionFacets, SessionMeta } from "./types.ts";

function meta(over: Partial<SessionMeta> = {}): SessionMeta {
  return {
    session_id: "sess-000",
    session_path: "/s/sess-000.jsonl",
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
    uses_subagent: true,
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
    ...over,
  };
}

function facets(over: Partial<SessionFacets> = {}): SessionFacets {
  return {
    session_id: "sess-000",
    underlying_goal: "Fix a bug",
    goal_categories: { debugging: 1 },
    outcome: "success",
    user_satisfaction_counts: { satisfied: 1 },
    assistant_helpfulness: "very_helpful",
    session_type: "debugging",
    friction_counts: {},
    friction_detail: "The test suite kept failing",
    primary_success: "Bug fixed",
    brief_summary: "Fixed a login bug.",
    ...over,
  };
}

describe("median", () => {
  it("returns 0 for an empty array", () => {
    expect(median([])).toBe(0);
  });

  it("returns the middle element for odd lengths", () => {
    expect(median([3, 1, 2])).toBe(2);
  });

  it("averages the two middle elements for even lengths", () => {
    expect(median([4, 1, 3, 2])).toBe(2.5);
  });
});

describe("modeStr", () => {
  it("returns the most common non-empty value", () => {
    expect(modeStr(["a", "b", "a"])).toBe("a");
  });

  it("returns '' for empty input", () => {
    expect(modeStr([])).toBe("");
  });
});

describe("mergeRecord", () => {
  it("adds source counts into the target", () => {
    const target: Record<string, number> = {};
    mergeRecord(target, { a: 1 });
    mergeRecord(target, { a: 2, b: 3 });
    expect(target).toEqual({ a: 3, b: 3 });
  });
});

describe("top8", () => {
  it("sorts descending and keeps at most 8 entries", () => {
    expect(
      top8({ a: 1, b: 5, c: 3, d: 9, e: 2, f: 7, g: 8, h: 4, i: 6 }),
    ).toEqual([
      ["d", 9],
      ["g", 8],
      ["f", 7],
      ["i", 6],
      ["b", 5],
      ["h", 4],
      ["c", 3],
      ["e", 2],
    ]);
  });
});

describe("displayLabel", () => {
  it("maps known keys to their labels", () => {
    expect(displayLabel("fix_bug")).toBe("Fix Bug");
    expect(displayLabel("write_docs")).toBe("Write Docs");
  });

  it("title-cases unknown keys", () => {
    expect(displayLabel("some_unknown_thing")).toBe("Some Unknown Thing");
  });
});

describe("detectMultiClauding", () => {
  it("reports no overlap when sessions do not interleave", () => {
    const r = detectMultiClauding([
      { session_id: "a", user_message_timestamps: ["2026-05-01T10:00:00Z"] },
      { session_id: "b", user_message_timestamps: ["2026-05-01T10:05:00Z"] },
    ]);
    expect(r).toEqual({
      overlap_events: 0,
      sessions_involved: 0,
      user_messages_during: 0,
    });
  });

  it("detects interleaved sessions inside the 30-minute window", () => {
    const r = detectMultiClauding([
      {
        session_id: "a",
        user_message_timestamps: [
          "2026-05-01T10:00:00Z",
          "2026-05-01T10:20:00Z",
        ],
      },
      { session_id: "b", user_message_timestamps: ["2026-05-01T10:10:00Z"] },
    ]);
    expect(r.overlap_events).toBe(1);
    expect(r.sessions_involved).toBe(2);
    expect(r.user_messages_during).toBe(3);
  });
});

describe("aggregateData", () => {
  it("aggregates totals, facets, and per-model usage", () => {
    const mA = meta({
      session_id: "sess-aaa-1",
      user_message_timestamps: ["2026-05-01T10:00:00.000Z"],
    });
    const mB = meta({
      session_id: "sess-bbb-2",
      user_message_count: 1,
      assistant_message_count: 1,
      duration_minutes: 10,
      tool_counts: {},
      languages: {},
      git_commits: 0,
      input_tokens: 10,
      output_tokens: 20,
      total_cost: 0.0003,
      user_response_times: [],
      uses_subagent: false,
      lines_added: 0,
      lines_removed: 0,
      files_modified: 0,
      model_usage: {
        "gpt-5.4": {
          input_tokens: 10,
          output_tokens: 20,
          cost: 0.0003,
          message_count: 1,
        },
      },
    });
    const fA = facets({
      session_id: "sess-aaa-1",
      brief_summary: "Fixed a login bug.",
    });
    const fB = facets({
      session_id: "sess-bbb-2",
      outcome: "partial",
      user_satisfaction_counts: {},
      friction_detail: "",
      primary_success: "none",
      brief_summary: "A short greeting.",
    });

    const agg = aggregateData(
      [mA, mB],
      new Map([
        ["sess-aaa-1", fA],
        ["sess-bbb-2", fB],
      ]),
    );

    expect(agg.total_sessions).toBe(2);
    expect(agg.sessions_with_facets).toBe(2);
    expect(agg.total_messages).toBe(3);
    expect(agg.total_duration_hours).toBeCloseTo(50 / 60, 10);
    expect(agg.total_input_tokens).toBe(310);
    expect(agg.total_output_tokens).toBe(150);
    expect(agg.total_cost).toBeCloseTo(0.0106, 10);
    expect(agg.tool_counts).toEqual({ bash: 1 });
    expect(agg.languages).toEqual({ TypeScript: 1 });
    expect(agg.git_commits).toBe(1);
    expect(agg.outcomes).toEqual({ success: 1, partial: 1 });
    expect(agg.satisfaction).toEqual({ satisfied: 1 });
    expect(agg.helpfulness).toEqual({ very_helpful: 2 });
    expect(agg.session_types).toEqual({ debugging: 2 });
    expect(agg.date_range).toEqual({ start: "2026-05-01", end: "2026-05-01" });
    expect(agg.days_active).toBe(1);
    expect(agg.median_response_time).toBe(21.375);
    expect(agg.avg_response_time).toBe(21.375);
    expect(agg.sessions_using_subagent).toBe(1);
    expect(agg.sessions_using_mcp).toBe(0);
    expect(agg.total_lines_added).toBe(120);
    expect(agg.total_lines_removed).toBe(30);
    expect(agg.total_files_modified).toBe(3);
    expect(agg.model_usage["claude-sonnet-4-5"]).toEqual({
      input_tokens: 300,
      output_tokens: 130,
      cost: 0.0103,
      message_count: 2,
      sessions: 1,
    });
    expect(agg.model_usage["gpt-5.4"]).toEqual({
      input_tokens: 10,
      output_tokens: 20,
      cost: 0.0003,
      message_count: 1,
      sessions: 1,
    });
    expect(agg.session_summaries).toEqual([
      {
        id: "sess-aaa",
        date: "2026-05-01",
        summary: "Fixed a login bug.",
        outcome: "success",
        helpfulness: "very_helpful",
      },
      {
        id: "sess-bbb",
        date: "2026-05-01",
        summary: "A short greeting.",
        outcome: "partial",
        helpfulness: "very_helpful",
      },
    ]);
    expect(agg.friction_details).toEqual(["The test suite kept failing"]);
    expect(agg.user_instructions).toEqual([]);
    expect(agg.model_efficiency).toEqual([]);
    expect(agg.estimated_waste).toBe(0);
  });

  it("flags overspend when an expensive model handles a simple, successful task", () => {
    const m = meta({
      session_id: "sess-opus",
      user_message_count: 2,
      duration_minutes: 3,
      model_usage: {
        "claude-opus-4": {
          input_tokens: 1000,
          output_tokens: 100,
          cost: 0.5,
          message_count: 2,
        },
      },
    });
    const f = facets({
      session_id: "sess-opus",
      session_type: "quick_question",
      outcome: "fully_achieved",
    });
    const agg = aggregateData([m], new Map([["sess-opus", f]]));
    expect(agg.model_efficiency).toHaveLength(1);
    expect(agg.model_efficiency[0]).toMatchObject({
      model: "claude-opus-4",
      flag: "overspend",
      cost: 0.5,
    });
    expect(agg.estimated_waste).toBeCloseTo(0.4, 10);
  });

  it("flags underspend when a cheap model struggles with a complex task", () => {
    const m = meta({
      session_id: "sess-haiku",
      files_modified: 6,
      model_usage: {
        "claude-haiku-4": {
          input_tokens: 100,
          output_tokens: 50,
          cost: 0.02,
          message_count: 3,
        },
      },
    });
    const f = facets({
      session_id: "sess-haiku",
      session_type: "iterative_refinement",
      outcome: "partially_achieved",
    });
    const agg = aggregateData([m], new Map([["sess-haiku", f]]));
    expect(agg.model_efficiency).toHaveLength(1);
    expect(agg.model_efficiency[0]).toMatchObject({
      model: "claude-haiku-4",
      flag: "underspend",
    });
    expect(agg.estimated_waste).toBeCloseTo(0.02, 10);
  });
});
