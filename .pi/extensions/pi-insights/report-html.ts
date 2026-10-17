// SPDX-FileCopyrightText: 2026 Hari Srinivasan <harisrini21@gmail.com>
// SPDX-License-Identifier: AGPL-3.0-only
//
// Vendored AGPL code — part of the @observal/pi-insights vendor copy in this
// directory (see ./LICENSE and the repo-root NOTICE). Split out of the
// original single-file module; behavior preserved verbatim.

import type { AggregatedData, TemporalData } from "./types.ts";
import { OUTCOME_ORDER, SATISFACTION_ORDER, top8 } from "./stats.ts";
import {
  barChart,
  esc,
  fmtCost,
  fmtHours,
  fmtTokens,
  renderMarkdown,
  REPORT_STYLE,
  responseTimeChart,
  statCard,
  timeOfDayChart,
  wrapP,
} from "./report-format.ts";

export function generateHTML(
  agg: AggregatedData,
  sections: Record<string, unknown>,
  synthesis: Record<string, string>,
  temporal: TemporalData,
): string {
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
  const iStyle = sections.interaction_style as
    { narrative?: string; key_pattern?: string } | undefined;
  const whatWorks = sections.what_works as
    | {
        intro?: string;
        impressive_workflows?: Array<{ title: string; description: string }>;
      }
    | undefined;
  const frictionSec = sections.friction_analysis as
    | {
        intro?: string;
        categories?: Array<{
          category: string;
          description: string;
          examples: string[];
          severity?: string;
        }>;
        resolved?: Array<{ category: string; note: string }>;
        ongoing?: Array<{
          category: string;
          description: string;
          examples: string[];
          severity?: string;
        }>;
      }
    | undefined;
  const suggSec = sections.suggestions as
    | {
        config_additions?: Array<{
          addition: string;
          why: string;
          where: string;
        }>;
        features_to_try?: Array<{
          feature: string;
          one_liner: string;
          why_for_you: string;
          example: string;
        }>;
        usage_patterns?: Array<{
          title: string;
          suggestion: string;
          detail: string;
          copyable_prompt: string;
        }>;
        stop_doing?: Array<{ what: string; why: string; alternative: string }>;
      }
    | undefined;
  const horizonSec = sections.on_the_horizon as
    | {
        intro?: string;
        opportunities?: Array<{
          title: string;
          whats_possible: string;
          how_to_try: string;
          copyable_prompt: string;
        }>;
      }
    | undefined;
  const funSec = sections.fun_ending as
    { headline?: string; detail?: string } | undefined;
  const modelEffSec = sections.model_efficiency as
    | {
        summary?: string;
        overspend_pattern?: string;
        underspend_pattern?: string;
        recommendation?: string;
        potential_savings_note?: string;
      }
    | undefined;

  const topTools = top8(agg.tool_counts);
  void topTools;
  const topGoals = top8(agg.goal_categories);
  void topGoals;

  const configAdditions = suggSec?.config_additions ?? [];
  const featuresToTry = suggSec?.features_to_try ?? [];
  const usagePatterns = suggSec?.usage_patterns ?? [];

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Pi Insights — ${esc(agg.date_range.start)} to ${esc(agg.date_range.end)}</title>
<style>
${REPORT_STYLE}
</style>
</head>
<body>
<div class="container">

<header>
  <h1>🔍 Pi Insights</h1>
  <div class="subtitle">
    ${esc(agg.date_range.start)} – ${esc(agg.date_range.end)}
    &nbsp;·&nbsp;
    ${agg.total_sessions} sessions
    &nbsp;·&nbsp;
    Generated ${new Date().toLocaleDateString()}
  </div>
</header>

<nav>
  <a href="#at-a-glance">Summary</a>
  <a href="#stats">Numbers</a>
  <a href="#projects">Where You Worked</a>
  <a href="#style">How You Work</a>
  <a href="#what-works">Wins</a>
  <a href="#friction">Friction</a>
  <a href="#suggestions">Next Steps</a>
  <a href="#horizon">Future</a>
  <a href="#model-efficiency">Model Spend</a>
</nav>

${
  temporal.diff_headlines.length
    ? `
<div style="background:linear-gradient(135deg,#1a2332,#1e2a3a);border:1px solid var(--border2);border-radius:var(--radius);padding:24px 28px;margin-bottom:32px">
  <h3 style="color:var(--accent2);font-size:13px;text-transform:uppercase;letter-spacing:0.5px;margin-bottom:14px">\u{1F4C8} What Changed This Week</h3>
  <div style="display:flex;flex-wrap:wrap;gap:10px">
    ${temporal.diff_headlines.map((h) => `<div style="background:var(--bg3);border:1px solid var(--border);border-radius:var(--radius-sm);padding:8px 14px;font-size:14px;color:var(--text)">${esc(h)}</div>`).join("\n    ")}
  </div>
  ${temporal.major_transition ? `<div style="margin-top:14px;padding:10px 14px;background:var(--bg);border-radius:var(--radius-sm);border-left:3px solid var(--purple);font-size:13px;color:var(--dim)"><strong style="color:var(--purple)">Major shift (${esc(temporal.major_transition.when)}):</strong> ${esc(temporal.major_transition.what)}. Impact: ${esc(temporal.major_transition.impact)}</div>` : ""}
</div>`
    : ""
}

<!-- ── At a Glance ── -->
<section id="at-a-glance">
  <h2><span class="emoji">⚡</span> Summary</h2>
  <div class="at-a-glance">
    <div class="at-a-glance-part">
      <h3>What's Working</h3>
      ${wrapP(synthesis.whats_working ?? "")}
    </div>
    <div class="at-a-glance-part">
      <h3>What's Hindering You</h3>
      ${wrapP(synthesis.whats_hindering ?? "")}
    </div>
    <div class="at-a-glance-part">
      <h3>Quick Wins to Try</h3>
      ${wrapP(synthesis.quick_wins ?? "")}
    </div>
    <div class="at-a-glance-part">
      <h3>Ambitious Workflows</h3>
      ${wrapP(synthesis.ambitious_workflows ?? "")}
    </div>
  </div>
</section>

<!-- ── Stats ── -->
<section id="stats">
  <h2><span class="emoji">📊</span> By the Numbers</h2>
  <div class="stat-grid">
    ${statCard("Sessions", String(agg.total_sessions), `${agg.days_active} active days`)}
    ${statCard("Messages", String(agg.total_messages), `${(agg.total_messages / Math.max(agg.total_sessions, 1)).toFixed(1)} per session`)}
    ${statCard("Active Time", fmtHours(agg.total_duration_hours), `${(agg.total_duration_hours / Math.max(agg.days_active, 1)).toFixed(1)}h/day`)}
    ${statCard("Tokens In", fmtTokens(agg.total_input_tokens), "")}
    ${statCard("Tokens Out", fmtTokens(agg.total_output_tokens), "")}
    ${statCard("Total Cost", fmtCost(agg.total_cost), "")}
    ${statCard("Lines Added", fmtTokens(agg.total_lines_added), "")}
    ${statCard("Lines Removed", fmtTokens(agg.total_lines_removed), "")}
    ${statCard("Git Commits", String(agg.git_commits), `${agg.git_pushes} pushes`)}
    ${statCard("Files Modified", fmtTokens(agg.total_files_modified), "")}
    ${statCard("Tool Errors", String(agg.total_tool_errors), "")}
    ${statCard("Interruptions", String(agg.total_interruptions), "")}
    ${agg.sessions_using_subagent ? statCard("Subagent Sessions", String(agg.sessions_using_subagent), "") : ""}
    ${agg.sessions_using_mcp ? statCard("MCP Sessions", String(agg.sessions_using_mcp), "") : ""}
    ${agg.multi_clauding.overlap_events ? statCard("Parallel Sessions", String(agg.multi_clauding.overlap_events), "overlap events") : ""}
  </div>

  <div class="charts-grid">
    <div class="chart-box">
      <h3>Goal Categories</h3>
      ${barChart(agg.goal_categories, { limit: 10 })}
    </div>
    <div class="chart-box">
      <h3>Outcomes</h3>
      ${barChart(agg.outcomes, { order: OUTCOME_ORDER })}
    </div>
    <div class="chart-box">
      <h3>Satisfaction</h3>
      ${barChart(agg.satisfaction, { order: SATISFACTION_ORDER })}
    </div>
    <div class="chart-box">
      <h3>Top Tools</h3>
      ${barChart(agg.tool_counts, { limit: 10 })}
    </div>
    <div class="chart-box">
      <h3>Languages</h3>
      ${barChart(agg.languages, { limit: 10 })}
    </div>
    <div class="chart-box">
      <h3>Friction Types</h3>
      ${barChart(agg.friction, { limit: 10 })}
    </div>
    <div class="chart-box">
      <h3>Tool Errors</h3>
      ${barChart(agg.tool_error_categories)}
    </div>
    <div class="chart-box">
      <h3>Response Times</h3>
      ${responseTimeChart(agg.user_response_times)}
    </div>
    <div class="chart-box">
      <h3>Time of Day</h3>
      ${timeOfDayChart(agg.message_hours)}
    </div>
  </div>
</section>

<!-- ── Project Areas ── -->
<section id="projects">
  <h2><span class="emoji">🗂️</span> Where You Worked</h2>
  <div class="card-grid ${areas.length > 2 ? "cols2" : ""}">
    ${areas
      .map(
        (a) => `<div class="area-card">
      <h3>${esc(a.name)}<span class="count">${a.session_count} sessions</span></h3>
      <p>${esc(a.description)}</p>
    </div>`,
      )
      .join("\n")}
  </div>
</section>

<!-- ── Interaction Style ── -->
<section id="style">
  <h2><span class="emoji">🎯</span> How You Work</h2>
  <div class="card">
    ${iStyle?.narrative ? `<div style="line-height:1.8">${renderMarkdown(esc(iStyle.narrative))}</div>` : "<p class='muted'>No data</p>"}
    ${iStyle?.key_pattern ? `<div style="margin-top:16px;padding:14px 16px;background:var(--bg3);border-radius:var(--radius-sm);border:1px solid var(--border2);color:var(--accent2);font-size:14px;font-style:italic">"${esc(iStyle.key_pattern)}"</div>` : ""}
  </div>
</section>

<!-- ── What's Working ── -->
<section id="what-works">
  <h2><span class="emoji">✨</span> Wins</h2>
  ${whatWorks?.intro ? `<p style="color:var(--dim);margin-bottom:16px">${esc(whatWorks.intro)}</p>` : ""}
  <div class="card-grid ${(whatWorks?.impressive_workflows?.length ?? 0) > 1 ? "cols2" : ""}">
    ${(whatWorks?.impressive_workflows ?? [])
      .map(
        (w) => `<div class="workflow-card">
      <h3>${esc(w.title)}</h3>
      <p>${esc(w.description)}</p>
    </div>`,
      )
      .join("\n")}
  </div>
</section>

<!-- ── Friction ── -->
<section id="friction">
  <h2><span class="emoji">⚠️</span> Where Things Broke</h2>
  ${frictionSec?.intro ? `<p style="color:var(--dim);margin-bottom:16px">${esc(frictionSec.intro)}</p>` : ""}
  ${
    frictionSec?.resolved?.length
      ? `<div style="margin-bottom:20px">
    <h3 style="color:var(--green);font-size:14px;margin-bottom:10px">\u2705 Resolved</h3>
    ${frictionSec.resolved.map((r) => `<div style="padding:6px 14px;color:var(--dim);font-size:13px;border-left:2px solid var(--green);margin-bottom:6px"><strong>${esc(r.category)}</strong> \u2014 ${esc(r.note)}</div>`).join("\n")}
  </div>`
      : ""
  }
  <div class="card-grid ${((frictionSec?.ongoing ?? frictionSec?.categories)?.length ?? 0) > 1 ? "cols2" : ""}">
    ${(frictionSec?.ongoing ?? frictionSec?.categories ?? [])
      .map(
        (cat) => `<div class="friction-card">
      <h3>${esc(cat.category)}${cat.severity === "high" || cat.severity === "medium" || cat.severity === "low" ? ` <span class="badge ${cat.severity === "high" ? "red" : cat.severity === "medium" ? "yellow" : "green"}">${esc(cat.severity)}</span>` : ""}</h3>
      <p>${esc(cat.description)}</p>
      <div class="examples">
        ${(cat.examples ?? []).map((ex) => `<div class="example">${esc(ex)}</div>`).join("")}
      </div>
    </div>`,
      )
      .join("\n")}
  </div>
</section>

<!-- ── Suggestions ── -->
<section id="suggestions">
  <h2><span class="emoji">💡</span> Next Steps</h2>

  ${
    configAdditions.length
      ? `<h3 style="margin-bottom:12px">Config Additions</h3>
  <p style="color:var(--muted);font-size:13px;margin-bottom:16px">Select the ones you want, then copy them all at once.</p>
  <div id="config-list">
    ${configAdditions
      .map(
        (
          c,
          i,
        ) => `<div class="sugg-card" id="cfg-${i}" style="margin-bottom:10px">
      <label>
        <input type="checkbox" class="cfg-check" checked data-addition="${esc(c.addition)}" data-where="${esc(c.where)}">
        <div>
          <div class="tag">${esc(c.where)}</div>
          <h3>${esc(c.addition)}</h3>
          <p class="why">Why: ${esc(c.why)}</p>
        </div>
      </label>
    </div>`,
      )
      .join("\n")}
  </div>
  <button class="copy-all-btn" onclick="copyAllConfig()">Copy Selected as AGENTS.md Block</button>
  <div id="copy-all-output" style="display:none;margin-top:10px">
    <div class="copy-box" id="copy-all-text"></div>
    <button class="copy-btn" onclick="copyText('copy-all-text')">📋 Copy</button>
  </div>`
      : ""
  }

  ${
    featuresToTry.length
      ? `<h3 style="margin:24px 0 12px">Features to Try</h3>
  <div class="card-grid ${featuresToTry.length > 1 ? "cols2" : ""}">
    ${featuresToTry
      .map(
        (f) => `<div class="sugg-card">
      <div class="tag">${esc(f.feature)}</div>
      <h3>${esc(f.one_liner)}</h3>
      <p>${esc(f.why_for_you)}</p>
      <div class="copy-box">${esc(f.example)}</div>
      <button class="copy-btn" onclick="copyFromBox(this)">📋 Copy</button>
    </div>`,
      )
      .join("\n")}
  </div>`
      : ""
  }

  ${
    usagePatterns.length
      ? `<h3 style="margin:24px 0 12px">Usage Patterns</h3>
  <div style="display:flex;flex-direction:column;gap:12px">
    ${usagePatterns
      .map(
        (p) => `<div class="sugg-card">
      <h3>${esc(p.title)}</h3>
      <p>${esc(p.suggestion)}</p>
      <p style="margin-top:8px;font-size:13px;color:var(--muted)">${esc(p.detail)}</p>
      <div class="copy-box">${esc(p.copyable_prompt)}</div>
      <button class="copy-btn" onclick="copyFromBox(this)">📋 Copy</button>
    </div>`,
      )
      .join("\n")}
  </div>`
      : ""
  }

  ${
    suggSec?.stop_doing?.length
      ? `<h3 style="margin:24px 0 12px;color:var(--red)">\u{1F6D1} Consider Stopping</h3>
  <div style="display:flex;flex-direction:column;gap:12px">
    ${suggSec.stop_doing
      .map(
        (s) => `<div class="card" style="border-left:3px solid var(--red)">
      <h3 style="color:var(--red);font-size:14px">${esc(s.what)}</h3>
      <p style="color:var(--dim);margin-top:6px;font-size:13px">${esc(s.why)}</p>
      <p style="color:var(--green);margin-top:6px;font-size:13px"><strong>Instead:</strong> ${esc(s.alternative)}</p>
    </div>`,
      )
      .join("\n")}
  </div>`
      : ""
  }
</section>

<!-- ── On the Horizon ── -->
<section id="horizon">
  <h2><span class="emoji">🚀</span> Future Workflows</h2>
  ${horizonSec?.intro ? `<p style="color:var(--dim);margin-bottom:16px">${esc(horizonSec.intro)}</p>` : ""}
  <div style="display:flex;flex-direction:column;gap:12px">
    ${(horizonSec?.opportunities ?? [])
      .map(
        (o) => `<div class="horizon-card">
      <h3>${esc(o.title)}</h3>
      <p>${esc(o.whats_possible)}</p>
      <p class="how">${esc(o.how_to_try)}</p>
      <div class="copy-box">${esc(o.copyable_prompt)}</div>
      <button class="copy-btn" onclick="copyFromBox(this)">📋 Copy</button>
    </div>`,
      )
      .join("\n")}
  </div>
</section>

<!-- ── Model Efficiency ── -->
<section id="model-efficiency">
  <h2><span class="emoji">💸</span> Model Spend</h2>
  ${modelEffSec?.summary ? `<p style="color:var(--dim);margin-bottom:16px">${esc(modelEffSec.summary)}</p>` : ""}

  <div class="stat-grid">
    ${statCard("Estimated Waste", fmtCost(agg.estimated_waste), "from model mismatch")}
    ${statCard("Efficiency Flags", String(agg.model_efficiency.length), `${agg.model_efficiency.filter((e) => e.flag === "overspend").length} overspend, ${agg.model_efficiency.filter((e) => e.flag === "underspend").length} underspend`)}
    ${statCard("Models Used", String(Object.keys(agg.model_usage).length), "")}
  </div>

  <div class="charts-grid">
    <div class="chart-box">
      <h3>Cost by Model</h3>
      ${barChart(Object.fromEntries(Object.entries(agg.model_usage).map(([k, v]) => [k, Math.round(v.cost * 100)])), { limit: 8 })}
      <p class="muted" style="margin-top:8px;font-size:11px">Values in cents</p>
    </div>
    <div class="chart-box">
      <h3>Messages by Model</h3>
      ${barChart(Object.fromEntries(Object.entries(agg.model_usage).map(([k, v]) => [k, v.message_count])), { limit: 8 })}
    </div>
  </div>

  ${
    modelEffSec?.overspend_pattern
      ? `<div class="card" style="margin-top:16px;border-left:3px solid var(--yellow)">
    <h3 style="color:var(--yellow);font-size:14px">Overspend Pattern</h3>
    <p style="color:var(--dim);margin-top:8px">${esc(modelEffSec.overspend_pattern)}</p>
  </div>`
      : ""
  }

  ${
    modelEffSec?.underspend_pattern
      ? `<div class="card" style="margin-top:12px;border-left:3px solid var(--red)">
    <h3 style="color:var(--red);font-size:14px">Underspend Pattern</h3>
    <p style="color:var(--dim);margin-top:8px">${esc(modelEffSec.underspend_pattern)}</p>
  </div>`
      : ""
  }

  ${
    modelEffSec?.recommendation
      ? `<div class="card" style="margin-top:12px;border-left:3px solid var(--green)">
    <h3 style="color:var(--green);font-size:14px">Recommendation</h3>
    <p style="color:var(--dim);margin-top:8px">${esc(modelEffSec.recommendation)}</p>
    ${modelEffSec.potential_savings_note ? `<p style="color:var(--muted);margin-top:6px;font-size:12px;font-style:italic">${esc(modelEffSec.potential_savings_note)}</p>` : ""}
  </div>`
      : ""
  }

  ${
    agg.model_efficiency.length
      ? `<h3 style="margin-top:24px;margin-bottom:12px">Flagged Sessions</h3>
  <div style="display:flex;flex-direction:column;gap:8px">
    ${agg.model_efficiency
      .slice(0, 10)
      .map(
        (e) => `<div class="card" style="padding:14px 18px">
      <div style="display:flex;justify-content:space-between;align-items:center">
        <div>
          <span class="badge ${e.flag === "overspend" ? "yellow" : "red"}">${esc(e.flag)}</span>
          <span style="color:var(--dim);font-size:13px;margin-left:8px">${esc(e.date)} · ${esc(e.model)}</span>
        </div>
        <span style="color:var(--accent);font-weight:600;font-size:14px">${fmtCost(e.cost)}</span>
      </div>
      <p style="color:var(--dim);font-size:13px;margin-top:6px">${esc(e.reason)}</p>
      <p style="color:var(--muted);font-size:12px;margin-top:4px">${esc(e.goal)}</p>
    </div>`,
      )
      .join("\n")}
  </div>`
      : ""
  }
</section>

<!-- ── Fun Ending ── -->
${
  funSec?.headline
    ? `<section>
  <div class="fun-box">
    <div class="headline">${esc(funSec.headline)}</div>
    ${funSec.detail ? `<div class="detail">${esc(funSec.detail)}</div>` : ""}
  </div>
</section>`
    : ""
}

</div>
<script>
function copyText(id) {
  const el = document.getElementById(id);
  if (!el) return;
  navigator.clipboard.writeText(el.textContent).then(() => {
    const btn = el.nextElementSibling;
    if (btn) { btn.textContent = '✅ Copied'; setTimeout(() => { btn.textContent = '📋 Copy'; }, 2000); }
  });
}
function copyFromBox(btn) {
  const box = btn.previousElementSibling;
  if (!box) return;
  navigator.clipboard.writeText(box.textContent).then(() => {
    btn.textContent = '✅ Copied';
    setTimeout(() => { btn.textContent = '📋 Copy'; }, 2000);
  });
}
function copyAllConfig() {
  const checks = document.querySelectorAll('.cfg-check:checked');
  const lines = ['# Pi AGENTS.md additions (generated by /insights)', ''];
  for (const ch of checks) {
    const where = ch.dataset.where || '';
    const addition = ch.dataset.addition || '';
    lines.push('# ' + where);
    lines.push(addition);
    lines.push('');
  }
  const text = lines.join('\\n');
  const out = document.getElementById('copy-all-output');
  const textEl = document.getElementById('copy-all-text');
  if (out && textEl) { textEl.textContent = text; out.style.display = 'block'; }
  navigator.clipboard.writeText(text);
}
</script>
</body>
</html>`;
}
