// SPDX-FileCopyrightText: 2026 Hari Srinivasan <harisrini21@gmail.com>
// SPDX-License-Identifier: AGPL-3.0-only
//
// Vendored AGPL code — tests for the @observal/pi-insights vendor copy.

import { describe, expect, it } from "vitest";

import { computeTemporalData } from "./temporal.ts";
import type { SessionMeta } from "./types.ts";

function meta(over: Partial<SessionMeta> = {}): SessionMeta {
  return {
    session_id: "sess-000",
    session_path: "/s/sess-000.jsonl",
    project_path: "/home/u/repo",
    start_time: new Date().toISOString(),
    duration_minutes: 10,
    user_message_count: 1,
    assistant_message_count: 1,
    tool_counts: {},
    languages: {},
    git_commits: 0,
    git_pushes: 0,
    input_tokens: 100,
    output_tokens: 50,
    total_cost: 0.01,
    first_prompt: "hello",
    user_interruptions: 0,
    user_response_times: [],
    tool_errors: 0,
    tool_error_categories: {},
    uses_subagent: false,
    uses_mcp: false,
    lines_added: 0,
    lines_removed: 0,
    files_modified: 0,
    message_hours: [],
    user_message_timestamps: [new Date().toISOString()],
    model_usage: {
      "claude-sonnet-4-5": {
        input_tokens: 100,
        output_tokens: 50,
        cost: 0.01,
        message_count: 1,
      },
    },
    ...over,
  };
}

describe("computeTemporalData", () => {
  it("returns an empty shape when there are no sessions", () => {
    expect(computeTemporalData([], new Map())).toEqual({
      diff_headlines: [],
      this_week: null,
      last_week: null,
      trajectory: { cost: "stable", errors: "stable", note: "" },
      anomalies: [],
      major_transition: null,
      resolved_friction: [],
      ongoing_friction: [],
      staleness_pct: 0,
    });
  });

  it("buckets a current session into this week and leaves last week empty", () => {
    const t = computeTemporalData([meta()], new Map());
    expect(t.this_week).not.toBeNull();
    expect(t.this_week!.sessions).toBe(1);
    expect(t.this_week!.primary_model).toBe("claude-sonnet-4-5");
    expect(t.last_week).toBeNull();
  });
});
