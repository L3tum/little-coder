// SPDX-FileCopyrightText: 2026 Hari Srinivasan <harisrini21@gmail.com>
// SPDX-License-Identifier: AGPL-3.0-only
//
// Vendored AGPL code — part of the @observal/pi-insights vendor copy in this
// directory (see ./LICENSE and the repo-root NOTICE). Split out of the
// original single-file module; behavior preserved verbatim.

export type SessionMeta = {
  session_id: string;
  session_path: string;
  project_path: string;
  start_time: string;
  duration_minutes: number;
  user_message_count: number;
  assistant_message_count: number;
  tool_counts: Record<string, number>;
  languages: Record<string, number>;
  git_commits: number;
  git_pushes: number;
  input_tokens: number;
  output_tokens: number;
  total_cost: number;
  first_prompt: string;
  user_interruptions: number;
  user_response_times: number[];
  tool_errors: number;
  tool_error_categories: Record<string, number>;
  uses_subagent: boolean;
  uses_mcp: boolean;
  lines_added: number;
  lines_removed: number;
  files_modified: number;
  message_hours: number[];
  user_message_timestamps: string[];
  model_usage: Record<
    string,
    {
      input_tokens: number;
      output_tokens: number;
      cost: number;
      message_count: number;
    }
  >;
};

export type SessionFacets = {
  session_id: string;
  underlying_goal: string;
  goal_categories: Record<string, number>;
  outcome: string;
  user_satisfaction_counts: Record<string, number>;
  assistant_helpfulness: string;
  session_type: string;
  friction_counts: Record<string, number>;
  friction_detail: string;
  primary_success: string;
  brief_summary: string;
  user_instructions_to_assistant?: string[];
};

export type AggregatedData = {
  total_sessions: number;
  sessions_with_facets: number;
  date_range: { start: string; end: string };
  total_messages: number;
  total_duration_hours: number;
  total_input_tokens: number;
  total_output_tokens: number;
  total_cost: number;
  tool_counts: Record<string, number>;
  languages: Record<string, number>;
  git_commits: number;
  git_pushes: number;
  projects: Record<string, number>;
  goal_categories: Record<string, number>;
  outcomes: Record<string, number>;
  satisfaction: Record<string, number>;
  helpfulness: Record<string, number>;
  session_types: Record<string, number>;
  friction: Record<string, number>;
  success: Record<string, number>;
  session_summaries: Array<{
    id: string;
    date: string;
    summary: string;
    outcome: string;
    helpfulness: string;
  }>;
  friction_details: string[];
  user_instructions: string[];
  total_interruptions: number;
  total_tool_errors: number;
  tool_error_categories: Record<string, number>;
  user_response_times: number[];
  median_response_time: number;
  avg_response_time: number;
  sessions_using_subagent: number;
  sessions_using_mcp: number;
  total_lines_added: number;
  total_lines_removed: number;
  total_files_modified: number;
  days_active: number;
  message_hours: number[];
  multi_clauding: {
    overlap_events: number;
    sessions_involved: number;
    user_messages_during: number;
  };
  model_usage: Record<
    string,
    {
      input_tokens: number;
      output_tokens: number;
      cost: number;
      message_count: number;
      sessions: number;
    }
  >;
  model_efficiency: Array<{
    model: string;
    session_id: string;
    date: string;
    cost: number;
    outcome: string;
    session_type: string;
    goal: string;
    flag: "overspend" | "underspend" | "ok";
    reason: string;
  }>;
  estimated_waste: number;
};

export type UserContext = {
  existing_agents_md_rules: string[];
  installed_skills: string[];
  installed_extensions: string[];
  installed_packages: string[];
  default_model: string;
};

export type TemporalData = {
  diff_headlines: string[];
  this_week: {
    sessions: number;
    avg_cost: number;
    errors_per_session: number;
    primary_model: string;
  } | null;
  last_week: {
    sessions: number;
    avg_cost: number;
    errors_per_session: number;
    primary_model: string;
  } | null;
  trajectory: { cost: string; errors: string; note: string };
  anomalies: Array<{
    date: string;
    cost: string;
    errors: number;
    reason: string;
    prompt: string;
  }>;
  major_transition: { when: string; what: string; impact: string } | null;
  resolved_friction: string[];
  ongoing_friction: Array<{
    type: string;
    recent_count: number;
    total_count: number;
  }>;
  staleness_pct: number;
};

export type AnyEntry = Record<string, unknown>;

export type AnyMessage = Record<string, unknown>;

export type ContentBlock = {
  type: string;
  text?: string;
  name?: string;
  arguments?: Record<string, unknown>;
  [k: string]: unknown;
};
