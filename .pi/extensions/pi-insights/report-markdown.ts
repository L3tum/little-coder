// SPDX-FileCopyrightText: 2026 Hari Srinivasan <harisrini21@gmail.com>
// SPDX-License-Identifier: AGPL-3.0-only
//
// Vendored AGPL code — part of the @observal/pi-insights vendor copy in this
// directory (see ./LICENSE and the repo-root NOTICE). Split out of the
// original single-file module; behavior preserved verbatim.

import type { AggregatedData, TemporalData } from "./types.ts";
import { fmtTokens } from "./report-format.ts";

export function generateMarkdown(
  agg: AggregatedData,
  sections: Record<string, unknown>,
  synthesis: Record<string, string>,
  temporal: TemporalData,
): string {
  const lines: string[] = [];
  lines.push("# Pi Insights");
  lines.push(
    `> ${agg.date_range.start} to ${agg.date_range.end} | ${agg.total_sessions} sessions | Generated ${new Date().toLocaleDateString()}`,
  );
  lines.push("");

  if (temporal.diff_headlines.length) {
    lines.push("## \u{1F4C8} What Changed This Week");
    for (const h of temporal.diff_headlines) lines.push(`- ${h}`);
    if (temporal.major_transition)
      lines.push(
        `- **Major shift (${temporal.major_transition.when}):** ${temporal.major_transition.what}. ${temporal.major_transition.impact}`,
      );
    lines.push("");
  }

  lines.push("## \u26A1 Summary");
  if (synthesis.whats_working)
    lines.push(`**What's working:** ${synthesis.whats_working}`);
  if (synthesis.whats_hindering)
    lines.push(`\n**What's hindering you:** ${synthesis.whats_hindering}`);
  if (synthesis.quick_wins)
    lines.push(`\n**Quick wins:** ${synthesis.quick_wins}`);
  if (synthesis.ambitious_workflows)
    lines.push(`\n**Ambitious workflows:** ${synthesis.ambitious_workflows}`);
  lines.push("");

  lines.push("## \u{1F4CA} By the Numbers");
  lines.push(`| Metric | Value |`);
  lines.push(`|--------|-------|`);
  lines.push(
    `| Sessions | ${agg.total_sessions} (${agg.days_active} active days) |`,
  );
  lines.push(`| Messages | ${agg.total_messages} |`);
  lines.push(`| Total Cost | $${agg.total_cost.toFixed(2)} |`);
  lines.push(`| Tokens In | ${fmtTokens(agg.total_input_tokens)} |`);
  lines.push(`| Tokens Out | ${fmtTokens(agg.total_output_tokens)} |`);
  lines.push(`| Lines Added | ${agg.total_lines_added} |`);
  lines.push(`| Git Commits | ${agg.git_commits} |`);
  lines.push(`| Tool Errors | ${agg.total_tool_errors} |`);
  lines.push("");

  const areas =
    (
      sections.project_areas as {
        areas?: Array<{
          name: string;
          session_count: number;
          description: string;
        }>;
      }
    )?.areas ?? [];
  if (areas.length) {
    lines.push("## \u{1F5C2}\uFE0F Where You Worked");
    for (const a of areas)
      lines.push(
        `- **${a.name}** (${a.session_count} sessions): ${a.description}`,
      );
    lines.push("");
  }

  const iStyle = sections.interaction_style as
    { narrative?: string; key_pattern?: string } | undefined;
  if (iStyle?.narrative) {
    lines.push("## \u{1F3AF} How You Work");
    lines.push(iStyle.narrative);
    if (iStyle.key_pattern) lines.push(`\n> ${iStyle.key_pattern}`);
    lines.push("");
  }

  const whatWorks = sections.what_works as
    | { impressive_workflows?: Array<{ title: string; description: string }> }
    | undefined;
  if (whatWorks?.impressive_workflows?.length) {
    lines.push("## \u2728 Wins");
    for (const w of whatWorks.impressive_workflows)
      lines.push(`- **${w.title}**: ${w.description}`);
    lines.push("");
  }

  const frictionSec = sections.friction_analysis as
    | {
        intro?: string;
        resolved?: Array<{ category: string; note: string }>;
        ongoing?: Array<{
          category: string;
          description: string;
          examples: string[];
        }>;
        categories?: Array<{
          category: string;
          description: string;
          examples: string[];
        }>;
      }
    | undefined;
  if (frictionSec) {
    lines.push("## \u26A0\uFE0F Where Things Broke");
    if (frictionSec.intro) lines.push(frictionSec.intro);
    if (frictionSec.resolved?.length) {
      lines.push("\n**Resolved:**");
      for (const r of frictionSec.resolved)
        lines.push(`- \u2705 ${r.category}: ${r.note}`);
    }
    const ongoing = frictionSec.ongoing ?? frictionSec.categories ?? [];
    if (ongoing.length) {
      lines.push("\n**Ongoing:**");
      for (const o of ongoing) {
        lines.push(`- **${o.category}**: ${o.description}`);
        for (const ex of o.examples ?? []) lines.push(`  - ${ex}`);
      }
    }
    lines.push("");
  }

  const suggSec = sections.suggestions as
    | {
        config_additions?: Array<{
          addition: string;
          why: string;
          where: string;
        }>;
        features_to_try?: Array<{
          feature: string;
          why_for_you: string;
          example: string;
        }>;
        usage_patterns?: Array<{
          title: string;
          detail: string;
          copyable_prompt: string;
        }>;
        stop_doing?: Array<{ what: string; why: string; alternative: string }>;
      }
    | undefined;
  if (suggSec) {
    lines.push("## \u{1F4A1} Next Steps");
    if (suggSec.config_additions?.length) {
      lines.push("**Config additions:**");
      for (const c of suggSec.config_additions)
        lines.push(`- \`${c.where}\`: ${c.addition} (${c.why})`);
    }
    if (suggSec.features_to_try?.length) {
      lines.push("\n**Features to try:**");
      for (const f of suggSec.features_to_try)
        lines.push(
          `- **${f.feature}**: ${f.why_for_you}\n  \`\`\`\n  ${f.example}\n  \`\`\``,
        );
    }
    if (suggSec.usage_patterns?.length) {
      lines.push("\n**Usage patterns:**");
      for (const p of suggSec.usage_patterns)
        lines.push(
          `- **${p.title}**: ${p.detail}\n  \`\`\`\n  ${p.copyable_prompt}\n  \`\`\``,
        );
    }
    if (suggSec.stop_doing?.length) {
      lines.push("\n**\u{1F6D1} Stop doing:**");
      for (const s of suggSec.stop_doing)
        lines.push(`- **${s.what}**: ${s.why}. Instead: ${s.alternative}`);
    }
    lines.push("");
  }

  const horizonSec = sections.on_the_horizon as
    | {
        opportunities?: Array<{
          title: string;
          whats_possible: string;
          copyable_prompt: string;
        }>;
      }
    | undefined;
  if (horizonSec?.opportunities?.length) {
    lines.push("## \u{1F680} Future Workflows");
    for (const o of horizonSec.opportunities)
      lines.push(
        `- **${o.title}**: ${o.whats_possible}\n  \`\`\`\n  ${o.copyable_prompt}\n  \`\`\``,
      );
    lines.push("");
  }

  lines.push("## \u{1F4B8} Model Spend");
  lines.push(`| Model | Cost | Messages |`);
  lines.push(`|-------|------|----------|`);
  for (const [model, usage] of Object.entries(agg.model_usage)
    .sort((a, b) => b[1].cost - a[1].cost)
    .slice(0, 8)) {
    lines.push(
      `| ${model.replace(/.*\./, "")} | $${usage.cost.toFixed(2)} | ${usage.message_count} |`,
    );
  }
  if (agg.estimated_waste > 0)
    lines.push(
      `\n**Estimated waste from model mismatch:** $${agg.estimated_waste.toFixed(2)}`,
    );
  lines.push("");

  return lines.join("\n");
}
