// SPDX-FileCopyrightText: 2026 Hari Srinivasan <harisrini21@gmail.com>
// SPDX-License-Identifier: AGPL-3.0-only
//
// Vendored AGPL code — part of the @observal/pi-insights vendor copy in this
// directory (see ./LICENSE and the repo-root NOTICE). Split out of the
// original single-file module; behavior preserved verbatim.

import { displayLabel } from "./stats.ts";

export function esc(s: unknown): string {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function renderMarkdown(text: string): string {
  return text
    .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
    .replace(/\n\n/g, "</p><p>")
    .replace(/\n/g, "<br>")
    .replace(/^- /gm, "• ");
}

export function wrapP(text: string): string {
  return `<p>${renderMarkdown(esc(text))}</p>`;
}

export function barChart(
  data: Record<string, number>,
  opts: { order?: string[]; limit?: number } = {},
): string {
  let entries: [string, number][];
  if (opts.order) {
    entries = opts.order
      .filter((k) => k in data && data[k]! > 0)
      .map((k) => [k, data[k]!]);
  } else {
    entries = Object.entries(data).sort((a, b) => b[1] - a[1]);
    if (opts.limit) entries = entries.slice(0, opts.limit);
  }
  if (!entries.length) return "<p class='muted'>No data</p>";
  const max = Math.max(...entries.map(([, v]) => v));
  return entries
    .map(([key, val]) => {
      const pct = max > 0 ? (val / max) * 100 : 0;
      return `<div class="bar-row">
  <div class="bar-label">${esc(displayLabel(key))}</div>
  <div class="bar-track"><div class="bar-fill" style="width:${pct.toFixed(1)}%"></div></div>
  <div class="bar-count">${Math.round(val)}</div>
</div>`;
    })
    .join("\n");
}

export function timeOfDayChart(hours: number[]): string {
  const buckets: Record<string, number> = {};
  for (let h = 0; h < 24; h++) buckets[String(h).padStart(2, "0") + ":00"] = 0;
  for (const h of hours) {
    const key = String(h).padStart(2, "0") + ":00";
    buckets[key] = (buckets[key] ?? 0) + 1;
  }
  const max = Math.max(...Object.values(buckets));
  return Object.entries(buckets)
    .map(([label, val]) => {
      const pct = max > 0 ? (val / max) * 100 : 0;
      return `<div class="bar-row compact">
  <div class="bar-label">${esc(label)}</div>
  <div class="bar-track"><div class="bar-fill" style="width:${pct.toFixed(1)}%"></div></div>
  <div class="bar-count">${val || ""}</div>
</div>`;
    })
    .join("\n");
}

export function responseTimeChart(times: number[]): string {
  const buckets: Record<string, number> = {
    "2–10s": 0,
    "10–30s": 0,
    "30s–1m": 0,
    "1–2m": 0,
    "2–5m": 0,
    "5–15m": 0,
    ">15m": 0,
  };
  for (const t of times) {
    if (t < 10) buckets["2–10s"]!++;
    else if (t < 30) buckets["10–30s"]!++;
    else if (t < 60) buckets["30s–1m"]!++;
    else if (t < 120) buckets["1–2m"]!++;
    else if (t < 300) buckets["2–5m"]!++;
    else if (t < 900) buckets["5–15m"]!++;
    else buckets[">15m"]!++;
  }
  const max = Math.max(...Object.values(buckets));
  return Object.entries(buckets)
    .map(([label, val]) => {
      const pct = max > 0 ? (val / max) * 100 : 0;
      return `<div class="bar-row">
  <div class="bar-label">${esc(label)}</div>
  <div class="bar-track"><div class="bar-fill" style="width:${pct.toFixed(1)}%"></div></div>
  <div class="bar-count">${val || ""}</div>
</div>`;
    })
    .join("\n");
}

export function statCard(label: string, value: string, sub?: string): string {
  return `<div class="stat-card">
  <div class="stat-value">${esc(value)}</div>
  <div class="stat-label">${esc(label)}</div>
  ${sub ? `<div class="stat-sub">${esc(sub)}</div>` : ""}
</div>`;
}

export function fmtHours(h: number): string {
  if (h < 1) return `${Math.round(h * 60)}m`;
  return `${h.toFixed(1)}h`;
}

export function fmtTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${Math.round(n / 1_000)}k`;
  return String(n);
}

export function fmtCost(n: number): string {
  if (n < 0.01) return `<$0.01`;
  return `$${n.toFixed(2)}`;
}

export const REPORT_STYLE = `  :root {
    --bg: #0d0f12; --bg2: #161a1f; --bg3: #1e2329;
    --border: #2a2f38; --border2: #343b47;
    --text: #e4e8ef; --dim: #8892a0; --muted: #4e5866;
    --accent: #4f9cf9; --accent2: #38bdf8;
    --green: #4ade80; --yellow: #fbbf24; --red: #f87171;
    --purple: #c084fc; --teal: #2dd4bf;
    --radius: 10px; --radius-sm: 6px;
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { background: var(--bg); color: var(--text); font-family: -apple-system, 'Segoe UI', sans-serif; font-size: 16px; line-height: 1.7; }
  a { color: var(--accent); text-decoration: none; }
  a:hover { text-decoration: underline; }
  strong { font-weight: 600; }

  .container { max-width: 1040px; margin: 0 auto; padding: 40px 24px 80px; }
  header { text-align: center; padding: 48px 0 40px; border-bottom: 1px solid var(--border); margin-bottom: 40px; }
  header h1 { font-size: 38px; font-weight: 700; color: var(--text); letter-spacing: -0.5px; }
  header .subtitle { color: var(--dim); margin-top: 8px; font-size: 14px; }

  nav { display: flex; flex-wrap: wrap; gap: 8px; justify-content: center; margin-bottom: 40px; }
  nav a { background: var(--bg3); border: 1px solid var(--border); padding: 6px 14px; border-radius: 20px; color: var(--dim); font-size: 13px; transition: all 0.15s; }
  nav a:hover { color: var(--text); border-color: var(--border2); text-decoration: none; background: var(--bg2); }

  section { margin-bottom: 48px; }
  h2 { font-size: 24px; font-weight: 700; color: var(--text); margin-bottom: 24px; padding-bottom: 12px; border-bottom: 1px solid var(--border); display: flex; align-items: center; gap: 10px; }
  h2 .emoji { font-size: 18px; }
  h3 { font-size: 16px; font-weight: 600; color: var(--text); margin-bottom: 10px; }

  .card { background: var(--bg2); border: 1px solid var(--border); border-radius: var(--radius); padding: 20px 24px; }
  .card + .card { margin-top: 12px; }
  .card-grid { display: grid; gap: 12px; }
  .card-grid.cols2 { grid-template-columns: repeat(2, 1fr); }
  .card-grid.cols3 { grid-template-columns: repeat(3, 1fr); }

  .stat-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(140px, 1fr)); gap: 12px; margin-bottom: 24px; }
  .stat-card { background: var(--bg2); border: 1px solid var(--border); border-radius: var(--radius); padding: 16px 18px; text-align: center; }
  .stat-value { font-size: 26px; font-weight: 700; color: var(--accent); }
  .stat-label { font-size: 12px; color: var(--dim); margin-top: 4px; text-transform: uppercase; letter-spacing: 0.5px; }
  .stat-sub { font-size: 11px; color: var(--muted); margin-top: 2px; }

  .bar-row { display: flex; align-items: center; gap: 12px; margin-bottom: 8px; font-size: 14px; }
  .bar-row.compact { margin-bottom: 2px; }
  .bar-label { width: 140px; flex-shrink: 0; color: var(--dim); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .bar-track { flex: 1; height: 10px; background: var(--bg3); border-radius: 5px; overflow: hidden; }
  .bar-fill { height: 100%; background: linear-gradient(90deg, var(--accent), var(--accent2)); border-radius: 5px; transition: width 0.4s ease; }
  .bar-count { width: 40px; text-align: right; color: var(--muted); flex-shrink: 0; }

  .charts-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(320px, 1fr)); gap: 20px; }
  .chart-box { background: var(--bg2); border: 1px solid var(--border); border-radius: var(--radius); padding: 18px 20px; }
  .chart-box h3 { font-size: 13px; font-weight: 600; color: var(--dim); text-transform: uppercase; letter-spacing: 0.5px; margin-bottom: 14px; }

  .at-a-glance { background: var(--bg2); border: 1px solid var(--border2); border-radius: var(--radius); overflow: hidden; }
  .at-a-glance-part { padding: 20px 24px; border-bottom: 1px solid var(--border); }
  .at-a-glance-part:last-child { border-bottom: none; }
  .at-a-glance-part h3 { font-size: 12px; text-transform: uppercase; letter-spacing: 0.8px; color: var(--accent); margin-bottom: 10px; }
  .at-a-glance-part p { color: var(--text); line-height: 1.7; }

  .area-card { background: var(--bg2); border: 1px solid var(--border); border-radius: var(--radius); padding: 18px 20px; }
  .area-card h3 { color: var(--accent2); font-size: 17px; }
  .area-card .count { color: var(--muted); font-size: 12px; margin-left: 8px; }
  .area-card p { color: var(--dim); margin-top: 8px; font-size: 14px; }

  .workflow-card { background: var(--bg2); border: 1px solid var(--border); border-radius: var(--radius); padding: 18px 20px; }
  .workflow-card h3 { color: var(--green); font-size: 17px; }
  .workflow-card p { color: var(--dim); margin-top: 8px; font-size: 14px; }

  .friction-card { background: var(--bg2); border: 1px solid var(--border); border-radius: var(--radius); padding: 18px 20px; }
  .friction-card h3 { color: var(--yellow); font-size: 17px; }
  .friction-card p { color: var(--dim); margin-top: 8px; font-size: 14px; }
  .friction-card .examples { margin-top: 10px; }
  .friction-card .example { font-size: 13px; color: var(--muted); padding: 4px 0 4px 14px; border-left: 2px solid var(--border2); margin-top: 6px; }

  .sugg-card { background: var(--bg2); border: 1px solid var(--border); border-radius: var(--radius); padding: 18px 20px; }
  .sugg-card .tag { display: inline-block; font-size: 11px; padding: 2px 8px; border-radius: 4px; font-weight: 600; margin-bottom: 8px; background: var(--bg3); color: var(--dim); border: 1px solid var(--border2); }
  .sugg-card h3 { font-size: 14px; color: var(--text); }
  .sugg-card p { color: var(--dim); font-size: 13px; margin-top: 6px; }
  .sugg-card .why { color: var(--muted); font-size: 12px; margin-top: 6px; font-style: italic; }
  .sugg-card label { display: flex; align-items: flex-start; gap: 10px; cursor: pointer; }
  .sugg-card input[type=checkbox] { margin-top: 3px; accent-color: var(--accent); width: 15px; height: 15px; flex-shrink: 0; }

  .copy-box { background: var(--bg3); border: 1px solid var(--border); border-radius: var(--radius-sm); padding: 12px 14px; font-family: 'SF Mono', 'Fira Code', monospace; font-size: 12px; color: var(--teal); white-space: pre-wrap; word-break: break-all; margin-top: 10px; }
  .copy-btn { display: inline-flex; align-items: center; gap: 6px; background: var(--bg3); border: 1px solid var(--border2); color: var(--dim); font-size: 12px; padding: 5px 12px; border-radius: var(--radius-sm); cursor: pointer; margin-top: 8px; transition: all 0.15s; }
  .copy-btn:hover { color: var(--text); border-color: var(--accent); background: var(--bg2); }
  .copy-all-btn { background: var(--accent); color: #fff; font-weight: 600; border: none; padding: 8px 18px; border-radius: var(--radius-sm); cursor: pointer; font-size: 13px; margin-top: 16px; transition: opacity 0.15s; }
  .copy-all-btn:hover { opacity: 0.85; }

  .horizon-card { background: var(--bg2); border: 1px solid var(--border); border-radius: var(--radius); padding: 20px 24px; }
  .horizon-card h3 { color: var(--purple); font-size: 15px; }
  .horizon-card p { color: var(--dim); margin-top: 8px; font-size: 14px; }
  .horizon-card .how { color: var(--muted); font-size: 13px; margin-top: 8px; }

  .fun-box { background: linear-gradient(135deg, #1a1f2e, #1e2329); border: 1px solid var(--border2); border-radius: var(--radius); padding: 28px 32px; text-align: center; }
  .fun-box .headline { font-size: 18px; font-weight: 600; color: var(--text); line-height: 1.5; }
  .fun-box .detail { color: var(--dim); font-size: 14px; margin-top: 10px; }

  .muted { color: var(--muted); font-size: 14px; }
  .badge { display: inline-block; font-size: 11px; padding: 2px 8px; border-radius: 4px; font-weight: 600; }
  .badge.green { background: rgba(74,222,128,0.15); color: var(--green); }
  .badge.yellow { background: rgba(251,191,36,0.15); color: var(--yellow); }
  .badge.red { background: rgba(248,113,113,0.15); color: var(--red); }

  @media (max-width: 700px) {
    .card-grid.cols2, .card-grid.cols3 { grid-template-columns: 1fr; }
    .stat-grid { grid-template-columns: repeat(2, 1fr); }
    .charts-grid { grid-template-columns: 1fr; }
  }`;
