// SPDX-FileCopyrightText: 2026 Hari Srinivasan <harisrini21@gmail.com>
// SPDX-License-Identifier: AGPL-3.0-only
//
// Vendored AGPL code — part of the @observal/pi-insights vendor copy in this
// directory (see ./LICENSE and the repo-root NOTICE). Split out of the
// original single-file module; behavior preserved verbatim.

import type { AggregatedData, TemporalData, UserContext } from "./types.ts";
import { displayLabel, top8 } from "./stats.ts";

export function parseJsonFromResponse(text: string): unknown {
  const match = text.match(/\{[\s\S]*\}/);
  if (!match) return null;
  try {
    return JSON.parse(match[0]);
  } catch {
    return null;
  }
}

export const CHUNK_SUMMARIZE_PROMPT = `Summarize this portion of a session transcript. Focus on:
1. What the user asked for
2. What the assistant did (tools used, files modified)
3. Any friction or issues
4. The outcome

Keep it concise - 3-5 sentences. Preserve specific details like file names, error messages, and user feedback.

TRANSCRIPT CHUNK:
`;

export const FACET_EXTRACT_PROMPT = `Analyze this session and extract structured facets.

CRITICAL GUIDELINES:

1. goal_categories: Count ONLY what the USER explicitly asked for.
   - DO NOT count autonomous exploration the assistant decided to do
   - ONLY count when user says "can you...", "please...", "I need...", "let's..."

2. user_satisfaction_counts: Base ONLY on explicit user signals.
   - "Yay!", "great!", "perfect!" → happy
   - "thanks", "looks good", "that works" → satisfied
   - "ok, now let's..." (continuing without complaint) → likely_satisfied
   - "that's not right", "try again" → dissatisfied
   - "this is broken", "I give up" → frustrated

3. friction_counts: Be specific about what went wrong.
   - misunderstood_request: assistant interpreted the request incorrectly
   - wrong_approach: right goal, wrong solution method
   - buggy_code: code didn't work correctly
   - user_rejected_action: user said no/stop to a proposed action
   - excessive_changes: over-engineered or changed too much

4. user_instructions_to_assistant: direct instructions the user gave, e.g. "always show diffs before editing". Include only reusable instructions (not one-off requests).

5. If very short or just a warmup, use warmup_minimal for goal_category

SESSION:
`;

export function buildSharedDataBlock(
  agg: AggregatedData,
  temporal: TemporalData,
  userCtx: UserContext,
): string {
  return (
    JSON.stringify(
      {
        sessions: agg.total_sessions,
        analyzed: agg.sessions_with_facets,
        date_range: agg.date_range,
        messages: agg.total_messages,
        hours: Math.round(agg.total_duration_hours),
        commits: agg.git_commits,
        cost_usd: agg.total_cost.toFixed(2),
        top_tools: top8(agg.tool_counts),
        top_goals: top8(agg.goal_categories),
        outcomes: agg.outcomes,
        satisfaction: agg.satisfaction,
        friction: agg.friction,
        success: agg.success,
        languages: agg.languages,
        lines_added: agg.total_lines_added,
        lines_removed: agg.total_lines_removed,
        files_modified: agg.total_files_modified,
        multi_clauding: agg.multi_clauding,
        subagent_sessions: agg.sessions_using_subagent,
        mcp_sessions: agg.sessions_using_mcp,
        model_usage: agg.model_usage,
        model_efficiency_flags: agg.model_efficiency.length,
        estimated_waste_usd: agg.estimated_waste.toFixed(2),
      },
      null,
      2,
    ) +
    `

SESSION SUMMARIES:
${agg.session_summaries.map((s) => `- ${s.summary} (${s.outcome}, ${s.helpfulness})`).join("\n")}

FRICTION DETAILS:
${agg.friction_details.map((d) => `- ${d}`).join("\n")}

USER INSTRUCTIONS TO ASSISTANT:
${agg.user_instructions.map((i) => `- ${i}`).join("\n")}` +
    `\n\nTEMPORAL CONTEXT:\n${temporal.diff_headlines.length ? "What changed this week: " + temporal.diff_headlines.join("; ") : "No significant weekly changes."}\nTrajectory: ${temporal.trajectory.note}\n${temporal.major_transition ? "Major transition on " + temporal.major_transition.when + ": " + temporal.major_transition.what + " (" + temporal.major_transition.impact + ")" : ""}\n${temporal.anomalies.length ? "Notable outlier sessions: " + temporal.anomalies.map((a) => a.date + " " + a.cost + " - " + a.reason).join("; ") : ""}\nResolved friction (DO NOT suggest fixes): ${temporal.resolved_friction.map((f) => displayLabel(f)).join(", ") || "none"}\nOngoing friction (FOCUS here): ${temporal.ongoing_friction.map((f) => displayLabel(f.type) + " (" + f.recent_count + " in last 14d)").join(", ") || "none"}\n\nUSER EXISTING SETUP (DO NOT suggest what's already present):\nDefault model: ${userCtx.default_model || "not set"}\nPackages: ${userCtx.installed_packages.join(", ") || "none"}\nSkills: ${userCtx.installed_skills.join(", ") || "none"}\nExtensions: ${userCtx.installed_extensions.join(", ") || "none"}\nExisting AGENTS.md rules: ${userCtx.existing_agents_md_rules.slice(0, 10).join(" | ") || "none"}`
  );
}

export const PI_FEATURES_REFERENCE = `## PI FEATURES REFERENCE:
1. Extensions — TypeScript modules in ~/.pi/agent/extensions/ that register custom tools, commands, shortcuts, and react to lifecycle events
   - Good for: automating repetitive actions, gating dangerous operations, custom UI, external integrations

2. Skills — Markdown prompt templates in ~/.pi/agent/skills/ invoked with /skill:name
   - Good for: repeatable workflows like code review, commit message generation, debugging guides

3. Subagents (via pi-subagents extension) — spawn focused agents for parallel/exploratory work
   - Good for: large codebase exploration, parallel tasks, multi-step investigations

4. Lifecycle hooks (via extensions) — react to tool_call, tool_result, before_agent_start events
   - Good for: auto-formatting, type checks, permission gates, auto-commit checkpoints

5. AGENTS.md / SYSTEM.md — project-specific context files loaded automatically
   - Good for: team conventions, architecture notes, coding standards the assistant always follows

6. Settings (settings.json) — default model, packages, custom providers
   - Good for: standardizing across projects, pinning a model, enabling packages`;

export function buildSectionPrompts(
  data: string,
  temporal: TemporalData,
  userCtx: UserContext,
) {
  return {
    project_areas: `Analyze this usage data and identify project areas.

RESPOND WITH ONLY A VALID JSON OBJECT:
{
  "areas": [
    {
      "name": "area name",
      "session_count": N,
      "description": "2-3 sentences about what was worked on and how Pi was used"
    }
  ]
}

Include 4-5 areas. Skip internal tooling sessions.

DATA:
${data}`,

    interaction_style: `Analyze this usage data and describe the user's interaction style with Pi.

RESPOND WITH ONLY A VALID JSON OBJECT:
{
  "narrative": "2-3 paragraphs analyzing HOW the user interacts. Use second person 'you'. Describe patterns: do they iterate quickly or write detailed specs upfront? Do they interrupt often or let it run? Include specific examples. Use **bold** for key insights.",
  "key_pattern": "one sentence summary of the most distinctive interaction style"
}

DATA:
${data}`,

    what_works: `Analyze this usage data and identify what's working well for this user with Pi.
Use second person ("you").

RESPOND WITH ONLY A VALID JSON OBJECT:
{
  "intro": "1 sentence of context",
  "impressive_workflows": [
    {
      "title": "short title (3-6 words)",
      "description": "2-3 sentences describing the workflow. Use 'you' not 'the user'."
    }
  ]
}

Include 3 impressive workflows.

DATA:
${data}`,

    friction_analysis: `Analyze this usage data and identify friction points for this user.
Use second person ("you").

TEMPORAL CONTEXT:
- Resolved friction (no longer occurring): ${temporal.resolved_friction.map((f) => displayLabel(f)).join(", ") || "none detected"}
- Ongoing friction (still happening): ${temporal.ongoing_friction.map((f) => displayLabel(f.type) + " (" + f.recent_count + " in last 14 days)").join(", ") || "none detected"}

Focus on ONGOING friction. Mention resolved items briefly as wins.

RESPOND WITH ONLY A VALID JSON OBJECT:
{
  "intro": "1 sentence summarizing friction trajectory (improving/worsening/stable)",
  "resolved": [
    {
      "category": "friction that stopped",
      "note": "brief note on resolution"
    }
  ],
  "ongoing": [
    {
      "category": "concrete category name",
      "description": "1-2 sentences. Use 'you' not 'the user'.",
      "examples": ["specific example with consequence", "another example"],
      "severity": "high|medium|low"
    }
  ]
}

Max 2 resolved, 3 ongoing.

DATA:
${data}`,

    suggestions: `Analyze this usage data and suggest improvements for working with Pi.

${PI_FEATURES_REFERENCE}

CRITICAL: The user's existing setup is in the data below. DO NOT suggest:
- Rules already in their AGENTS.md
- Skills/extensions/packages they already have installed
- Fixes for "resolved friction" (listed in TEMPORAL CONTEXT)
FOCUS on ongoing friction. Include at least one NEGATIVE suggestion (something to stop/remove).
Tailor copyable prompts to their actual model (${userCtx.default_model || "unknown"}) and projects.

RESPOND WITH ONLY A VALID JSON OBJECT:
{
  "config_additions": [
    {
      "addition": "a specific rule NOT already in their AGENTS.md",
      "why": "1 sentence referencing actual ongoing friction",
      "where": "AGENTS.md | settings.json | ~/.pi/agent/extensions/ | ~/.pi/agent/skills/"
    }
  ],
  "features_to_try": [
    {
      "feature": "feature name from PI FEATURES REFERENCE",
      "one_liner": "what it does",
      "why_for_you": "why this helps YOUR ongoing friction patterns",
      "example": "actual command or config referencing their real projects"
    }
  ],
  "usage_patterns": [
    {
      "title": "short title",
      "suggestion": "1-2 sentence summary",
      "detail": "3-4 sentences referencing actual projects and patterns",
      "copyable_prompt": "specific prompt using their model, projects, tools"
    }
  ],
  "stop_doing": [
    {
      "what": "something to stop or remove",
      "why": "evidence from sessions",
      "alternative": "what to do instead"
    }
  ]
}

DATA:
${data}`,

    on_the_horizon: `Analyze this usage data and identify future opportunities as models become more capable.

RESPOND WITH ONLY A VALID JSON OBJECT:
{
  "intro": "1 sentence about the trajectory of AI-assisted development",
  "opportunities": [
    {
      "title": "short title (4-8 words)",
      "whats_possible": "2-3 ambitious sentences about autonomous Pi workflows",
      "how_to_try": "1-2 sentences on how to start experimenting with this",
      "copyable_prompt": "detailed prompt to try right now"
    }
  ]
}

Include 3 opportunities. Think ambitiously — autonomous workflows, parallel subagents, self-correcting pipelines, iterating against test suites.

DATA:
${data}`,

    fun_ending: `Analyze this usage data and find one memorable moment from the sessions.

RESPOND WITH ONLY A VALID JSON OBJECT:
{
  "headline": "a memorable QUALITATIVE moment from the transcripts — not a statistic. something human, funny, or genuinely surprising.",
  "detail": "brief context about when or where this happened"
}

Find something interesting or amusing. Avoid generic observations.

DATA:
${data}`,

    model_efficiency: `Analyze this model usage data and identify efficiency issues.

Model tiers:
- HIGH cost: Opus, o1, o3 (best quality, most expensive)
- MID cost: Sonnet, GPT-4o, Gemini Pro (good balance)
- LOW cost: Haiku, Flash, Mini (cheap, less capable)

RESPOND WITH ONLY A VALID JSON OBJECT:
{
  "summary": "2-3 sentences summarizing model usage efficiency. Use 'you'. Be direct about waste.",
  "overspend_pattern": "1-2 sentences about when expensive models are used unnecessarily, or empty string if none",
  "underspend_pattern": "1-2 sentences about when cheap models fail on complex tasks, or empty string if none",
  "recommendation": "1-2 sentences with a specific model selection strategy for this user",
  "potential_savings_note": "1 sentence about how much could be saved with better model selection"
}

DATA:
${data}`,
  };
}

export function buildSynthesisPrompt(
  data: string,
  sections: Record<string, unknown>,
): string {
  return `You're writing an "At a Glance" section for a Pi usage insights report. The goal is to help the user understand their patterns and improve how they work with AI assistance.

Use this 4-part structure:

1. What's working
   What is the user's distinctive style and what impactful things have they done? Keep it high level. Don't be flattering or fluffy. Don't focus on which tools they use.

2. What's hindering you
   Split into two parts:
   (a) assistant-side failures — misunderstandings, wrong approaches, buggy output
   (b) user-side friction — insufficient context, environment issues, setup problems
   Be honest and constructive. Aim for patterns, not one-off incidents.

3. Quick wins to try
   Specific Pi features or workflow changes they could adopt immediately. Avoid generic advice — suggest concrete things.

4. Ambitious workflows
   As models become significantly more capable, what workflows that feel out of reach today will become practical?

Keep each part to 2-3 sentences. Coaching tone, not report tone. Don't cite specific numbers or raw category names.

RESPOND WITH ONLY A VALID JSON OBJECT:
{
  "whats_working": "...",
  "whats_hindering": "...",
  "quick_wins": "...",
  "ambitious_workflows": "..."
}

DATA:
${data}

## Project Areas
${JSON.stringify((sections.project_areas as { areas?: unknown })?.areas ?? [], null, 2)}

## Impressive Workflows
${JSON.stringify((sections.what_works as { impressive_workflows?: unknown })?.impressive_workflows ?? [], null, 2)}

## Friction Categories
${JSON.stringify((sections.friction_analysis as { categories?: unknown })?.categories ?? [], null, 2)}

## Features to Try
${JSON.stringify((sections.suggestions as { features_to_try?: unknown })?.features_to_try ?? [], null, 2)}

## Usage Patterns
${JSON.stringify((sections.suggestions as { usage_patterns?: unknown })?.usage_patterns ?? [], null, 2)}

## On the Horizon
${JSON.stringify((sections.on_the_horizon as { opportunities?: unknown })?.opportunities ?? [], null, 2)}`;
}
