// SPDX-FileCopyrightText: 2026 Hari Srinivasan <harisrini21@gmail.com>
// SPDX-License-Identifier: AGPL-3.0-only
//
// Vendored AGPL code — part of the @observal/pi-insights vendor copy in this
// directory (see ./LICENSE and the repo-root NOTICE). Split out of the
// original single-file module; behavior preserved verbatim.

import type { AggregatedData, SessionFacets, SessionMeta } from "./types.ts";

export const OVERLAP_WINDOW_MS = 30 * 60_000;

export const LABEL_MAP: Record<string, string> = {
  debug_investigate: "Debug / Investigate",
  implement_feature: "Implement Feature",
  fix_bug: "Fix Bug",
  write_script_tool: "Write Script / Tool",
  refactor_code: "Refactor Code",
  configure_system: "Configure System",
  create_pr_commit: "Create PR / Commit",
  analyze_data: "Analyze Data",
  understand_codebase: "Understand Codebase",
  write_tests: "Write Tests",
  write_docs: "Write Docs",
  deploy_infra: "Deploy / Infra",
  warmup_minimal: "Cache Warmup",
  fast_accurate_search: "Fast / Accurate Search",
  correct_code_edits: "Correct Code Edits",
  good_explanations: "Good Explanations",
  proactive_help: "Proactive Help",
  multi_file_changes: "Multi-file Changes",
  handled_complexity: "Multi-file Changes",
  good_debugging: "Good Debugging",
  misunderstood_request: "Misunderstood Request",
  wrong_approach: "Wrong Approach",
  buggy_code: "Buggy Code",
  user_rejected_action: "User Rejected Action",
  assistant_got_blocked: "Assistant Got Blocked",
  user_stopped_early: "User Stopped Early",
  wrong_file_or_location: "Wrong File / Location",
  excessive_changes: "Excessive Changes",
  slow_or_verbose: "Slow / Verbose",
  tool_failed: "Tool Failed",
  user_unclear: "User Unclear",
  external_issue: "External Issue",
  frustrated: "Frustrated",
  dissatisfied: "Dissatisfied",
  likely_satisfied: "Likely Satisfied",
  satisfied: "Satisfied",
  happy: "Happy",
  unsure: "Unsure",
  neutral: "Neutral",
  delighted: "Delighted",
  single_task: "Single Task",
  multi_task: "Multi Task",
  iterative_refinement: "Iterative Refinement",
  exploration: "Exploration",
  quick_question: "Quick Question",
  fully_achieved: "Fully Achieved",
  mostly_achieved: "Mostly Achieved",
  partially_achieved: "Partially Achieved",
  not_achieved: "Not Achieved",
  unclear_from_transcript: "Unclear",
  unhelpful: "Unhelpful",
  slightly_helpful: "Slightly Helpful",
  moderately_helpful: "Moderately Helpful",
  very_helpful: "Very Helpful",
  essential: "Essential",
};

export const SATISFACTION_ORDER = [
  "frustrated",
  "dissatisfied",
  "likely_satisfied",
  "satisfied",
  "happy",
  "unsure",
  "neutral",
  "delighted",
];

export const OUTCOME_ORDER = [
  "not_achieved",
  "partially_achieved",
  "mostly_achieved",
  "fully_achieved",
  "unclear_from_transcript",
];

export function displayLabel(key: string): string {
  return (
    LABEL_MAP[key] ??
    key.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase())
  );
}

export function modeStr(arr: string[]): string {
  const counts: Record<string, number> = {};
  for (const v of arr) if (v) counts[v] = (counts[v] || 0) + 1;
  return Object.entries(counts).sort((a, b) => b[1] - a[1])[0]?.[0] || "";
}

export function median(arr: number[]): number {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

export function mergeRecord(
  target: Record<string, number>,
  source: Record<string, number>,
) {
  for (const [k, v] of Object.entries(source)) {
    target[k] = (target[k] ?? 0) + v;
  }
}

export function top8(rec: Record<string, number>): [string, number][] {
  return Object.entries(rec)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8);
}

export function detectMultiClauding(
  sessions: Array<{ session_id: string; user_message_timestamps: string[] }>,
) {
  const all: Array<{ ts: number; sid: string }> = [];
  for (const s of sessions) {
    for (const iso of s.user_message_timestamps) {
      const ts = new Date(iso).getTime();
      if (!isNaN(ts)) all.push({ ts, sid: s.session_id });
    }
  }
  all.sort((a, b) => a.ts - b.ts);

  const pairs = new Set<string>();
  const duringMsgs = new Set<string>();
  let windowStart = 0;
  const sessionLastIdx = new Map<string, number>();

  for (let i = 0; i < all.length; i++) {
    const msg = all[i]!;
    while (
      windowStart < i &&
      msg.ts - all[windowStart]!.ts > OVERLAP_WINDOW_MS
    ) {
      const exp = all[windowStart]!;
      if (sessionLastIdx.get(exp.sid) === windowStart)
        sessionLastIdx.delete(exp.sid);
      windowStart++;
    }
    const prevIdx = sessionLastIdx.get(msg.sid);
    if (prevIdx !== undefined) {
      for (let j = prevIdx + 1; j < i; j++) {
        const between = all[j]!;
        if (between.sid !== msg.sid) {
          const pair = [msg.sid, between.sid].sort().join(":");
          pairs.add(pair);
          duringMsgs.add(`${all[prevIdx]!.ts}:${msg.sid}`);
          duringMsgs.add(`${between.ts}:${between.sid}`);
          duringMsgs.add(`${msg.ts}:${msg.sid}`);
          break;
        }
      }
    }
    sessionLastIdx.set(msg.sid, i);
  }

  const involvedSessions = new Set<string>();
  for (const pair of pairs) {
    const [a, b] = pair.split(":");
    if (a) involvedSessions.add(a);
    if (b) involvedSessions.add(b);
  }

  return {
    overlap_events: pairs.size,
    sessions_involved: involvedSessions.size,
    user_messages_during: duringMsgs.size,
  };
}

export function aggregateData(
  metas: SessionMeta[],
  facetsMap: Map<string, SessionFacets>,
): AggregatedData {
  const agg: AggregatedData = {
    total_sessions: metas.length,
    sessions_with_facets: 0,
    date_range: { start: "", end: "" },
    total_messages: 0,
    total_duration_hours: 0,
    total_input_tokens: 0,
    total_output_tokens: 0,
    total_cost: 0,
    tool_counts: {},
    languages: {},
    git_commits: 0,
    git_pushes: 0,
    projects: {},
    goal_categories: {},
    outcomes: {},
    satisfaction: {},
    helpfulness: {},
    session_types: {},
    friction: {},
    success: {},
    session_summaries: [],
    friction_details: [],
    user_instructions: [],
    total_interruptions: 0,
    total_tool_errors: 0,
    tool_error_categories: {},
    user_response_times: [],
    median_response_time: 0,
    avg_response_time: 0,
    sessions_using_subagent: 0,
    sessions_using_mcp: 0,
    total_lines_added: 0,
    total_lines_removed: 0,
    total_files_modified: 0,
    days_active: 0,
    message_hours: [],
    multi_clauding: {
      overlap_events: 0,
      sessions_involved: 0,
      user_messages_during: 0,
    },
    model_usage: {},
    model_efficiency: [],
    estimated_waste: 0,
  };

  const dates: string[] = [];
  const activeDays = new Set<string>();

  // Decay weighting: half-life of 10 days for facet-derived charts
  const latestTs = metas.reduce((max, m) => {
    const t = new Date(m.start_time).getTime();
    return t > max ? t : max;
  }, 0);
  const HALF_LIFE_MS = 10 * 86400000;
  const LAMBDA = Math.log(2) / HALF_LIFE_MS;

  function decayWeight(meta: SessionMeta): number {
    const age = latestTs - new Date(meta.start_time).getTime();
    return Math.exp(-LAMBDA * age);
  }

  function mergeWeighted(
    target: Record<string, number>,
    source: Record<string, number>,
    weight: number,
  ) {
    for (const [k, v] of Object.entries(source)) {
      target[k] = (target[k] ?? 0) + v * weight;
    }
  }

  for (const meta of metas) {
    agg.total_messages += meta.user_message_count;
    agg.total_duration_hours += meta.duration_minutes / 60;
    agg.total_input_tokens += meta.input_tokens;
    agg.total_output_tokens += meta.output_tokens;
    agg.total_cost += meta.total_cost;
    mergeRecord(agg.tool_counts, meta.tool_counts);
    mergeRecord(agg.languages, meta.languages);
    mergeRecord(agg.tool_error_categories, meta.tool_error_categories);
    agg.git_commits += meta.git_commits;
    agg.git_pushes += meta.git_pushes;
    agg.total_interruptions += meta.user_interruptions;
    agg.total_tool_errors += meta.tool_errors;
    agg.total_lines_added += meta.lines_added;
    agg.total_lines_removed += meta.lines_removed;
    agg.total_files_modified += meta.files_modified;
    agg.user_response_times.push(...meta.user_response_times);
    agg.message_hours.push(...meta.message_hours);
    if (meta.uses_subagent) agg.sessions_using_subagent++;
    if (meta.uses_mcp) agg.sessions_using_mcp++;

    // Aggregate per-model usage
    for (const [model, usage] of Object.entries(meta.model_usage ?? {})) {
      if (!agg.model_usage[model])
        agg.model_usage[model] = {
          input_tokens: 0,
          output_tokens: 0,
          cost: 0,
          message_count: 0,
          sessions: 0,
        };
      agg.model_usage[model]!.input_tokens += usage.input_tokens;
      agg.model_usage[model]!.output_tokens += usage.output_tokens;
      agg.model_usage[model]!.cost += usage.cost;
      agg.model_usage[model]!.message_count += usage.message_count;
      agg.model_usage[model]!.sessions++;
    }

    if (meta.start_time) {
      dates.push(meta.start_time);
      activeDays.add(meta.start_time.slice(0, 10));
    }

    if (meta.project_path) {
      const proj = meta.project_path.replace(/.*\//, "") || meta.project_path;
      agg.projects[proj] = (agg.projects[proj] ?? 0) + 1;
    }

    const facets = facetsMap.get(meta.session_id);
    if (facets) {
      agg.sessions_with_facets++;
      const w = decayWeight(meta);
      mergeWeighted(agg.goal_categories, facets.goal_categories, w);
      if (facets.outcome)
        agg.outcomes[facets.outcome] = (agg.outcomes[facets.outcome] ?? 0) + w;
      mergeWeighted(agg.satisfaction, facets.user_satisfaction_counts, w);
      if (facets.assistant_helpfulness)
        agg.helpfulness[facets.assistant_helpfulness] =
          (agg.helpfulness[facets.assistant_helpfulness] ?? 0) + w;
      if (facets.session_type)
        agg.session_types[facets.session_type] =
          (agg.session_types[facets.session_type] ?? 0) + w;
      mergeWeighted(agg.friction, facets.friction_counts, w);
      if (facets.primary_success && facets.primary_success !== "none") {
        agg.success[facets.primary_success] =
          (agg.success[facets.primary_success] ?? 0) + w;
      }
      agg.session_summaries.push({
        id: meta.session_id.slice(0, 8),
        date: meta.start_time.slice(0, 10),
        summary: facets.brief_summary,
        outcome: facets.outcome,
        helpfulness: facets.assistant_helpfulness,
      });
      if (facets.friction_detail?.trim())
        agg.friction_details.push(facets.friction_detail.trim());
      if (facets.user_instructions_to_assistant) {
        agg.user_instructions.push(...facets.user_instructions_to_assistant);
      }
    }
  }

  dates.sort();
  agg.date_range = {
    start: dates[0]?.slice(0, 10) ?? "",
    end: dates[dates.length - 1]?.slice(0, 10) ?? "",
  };
  agg.days_active = activeDays.size;
  agg.median_response_time = median(agg.user_response_times);
  agg.avg_response_time = agg.user_response_times.length
    ? agg.user_response_times.reduce((a, b) => a + b, 0) /
      agg.user_response_times.length
    : 0;

  // Trim to caps
  agg.session_summaries = agg.session_summaries.slice(-50);
  agg.friction_details = agg.friction_details.slice(0, 20);
  agg.user_instructions = agg.user_instructions.slice(0, 15);

  agg.multi_clauding = detectMultiClauding(
    metas.map((m) => ({
      session_id: m.session_id,
      user_message_timestamps: m.user_message_timestamps,
    })),
  );

  // Model efficiency analysis
  const MODEL_TIERS: Record<string, "high" | "mid" | "low"> = {};
  const classifyModel = (name: string): "high" | "mid" | "low" => {
    if (MODEL_TIERS[name]) return MODEL_TIERS[name]!;
    const n = name.toLowerCase();
    if (n.includes("opus") || n.includes("o1") || n.includes("o3")) {
      MODEL_TIERS[name] = "high";
    } else if (
      n.includes("haiku") ||
      n.includes("flash") ||
      n.includes("mini") ||
      n.includes("gpt-4o-mini")
    ) {
      MODEL_TIERS[name] = "low";
    } else {
      MODEL_TIERS[name] = "mid";
    }
    return MODEL_TIERS[name]!;
  };

  const COMPLEX_TYPES = new Set(["multi_task", "iterative_refinement"]);
  const SIMPLE_TYPES = new Set(["quick_question", "single_task"]);

  let estimatedWaste = 0;

  for (const meta of metas) {
    const facets = facetsMap.get(meta.session_id);
    if (!facets) continue;

    // Determine primary model (highest cost or most messages)
    const models = Object.entries(meta.model_usage ?? {});
    if (!models.length) continue;
    const primaryModel = models.sort((a, b) => b[1].cost - a[1].cost)[0]!;
    const [modelName, modelStats] = primaryModel;
    const tier = classifyModel(modelName);

    const isSimple =
      SIMPLE_TYPES.has(facets.session_type) ||
      (meta.user_message_count <= 3 && meta.duration_minutes < 5);
    const isComplex =
      COMPLEX_TYPES.has(facets.session_type) ||
      meta.user_message_count > 8 ||
      meta.files_modified > 5;
    const poorOutcome =
      facets.outcome === "not_achieved" ||
      facets.outcome === "partially_achieved";
    const goodOutcome =
      facets.outcome === "fully_achieved" ||
      facets.outcome === "mostly_achieved";

    let flag: "overspend" | "underspend" | "ok" = "ok";
    let reason = "";

    // Overspend: expensive model on simple task
    if (tier === "high" && isSimple && goodOutcome) {
      flag = "overspend";
      reason = `Used ${modelName} for a simple ${facets.session_type} that completed successfully. A cheaper model would likely suffice.`;
      estimatedWaste += modelStats.cost * 0.8;
    }
    // Underspend: cheap model on complex task with poor outcome
    else if (tier === "low" && isComplex && poorOutcome) {
      flag = "underspend";
      reason = `Used ${modelName} for a complex ${facets.session_type} that ended with ${facets.outcome}. A stronger model may have succeeded.`;
      estimatedWaste += modelStats.cost;
    }
    // Overspend: expensive model on ANY task with poor outcome (wasted tokens)
    else if (tier === "high" && poorOutcome && modelStats.cost > 0.1) {
      flag = "overspend";
      reason = `Spent $${modelStats.cost.toFixed(2)} on ${modelName} but outcome was ${facets.outcome}. Tokens were burned without reaching the goal.`;
      estimatedWaste += modelStats.cost * 0.5;
    }

    if (flag !== "ok") {
      agg.model_efficiency.push({
        model: modelName,
        session_id: meta.session_id,
        date: meta.start_time.slice(0, 10),
        cost: modelStats.cost,
        outcome: facets.outcome,
        session_type: facets.session_type,
        goal: facets.underlying_goal?.slice(0, 80) ?? "",
        flag,
        reason,
      });
    }
  }

  agg.estimated_waste = estimatedWaste;
  agg.model_efficiency.sort((a, b) => b.cost - a.cost);
  agg.model_efficiency = agg.model_efficiency.slice(0, 20);

  return agg;
}
