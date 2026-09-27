// `/costs` — session cost history report.
//
// Wires up the (previously caller-less) `summarizeCosts()` from
// _shared/cost-history.ts: it scans every session outline (the lstat-freshness
// cache in session-history.ts makes repeat runs cheap) and renders a compact
// markdown summary — totals, per provider/model/project, top tools, recent
// days, and the most expensive sessions.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { summarizeCosts, type CostSummary } from "../_shared/cost-history.ts";

const TOP_N = 5;

/** `$12.34` for normal magnitudes, 4 decimals under a cent, `$0.00` for zero. */
export function formatCost(n: number): string {
  if (!Number.isFinite(n) || n === 0) return "$0.00";
  if (Math.abs(n) < 0.01) return `$${n.toFixed(4)}`;
  return `$${n.toFixed(2)}`;
}

function topRows<T>(
  map: Record<string, T>,
  n: number,
  key: (v: T) => number,
): Array<[string, T]> {
  return Object.entries(map)
    .sort((a, b) => key(b[1]) - key(a[1]))
    .slice(0, n);
}

/** Render a CostSummary as a compact markdown report (pure — unit-testable). */
export function renderCostReport(s: CostSummary): string {
  const lines: string[] = [];
  lines.push(
    `## Cost history — ${s.sessions} session(s), ${s.messages} message(s)`,
  );
  lines.push(`**Total: ${formatCost(s.totalCost)}**`);

  const providers = topRows(s.providers, TOP_N, (v) => v.cost);
  if (providers.length) {
    lines.push("");
    lines.push("**By provider**");
    for (const [name, v] of providers)
      lines.push(`- ${name} — ${formatCost(v.cost)} (${v.messages} msgs)`);
  }

  const models = topRows(s.models, TOP_N, (v) => v.cost);
  if (models.length) {
    lines.push("");
    lines.push("**By model**");
    for (const [name, v] of models)
      lines.push(`- ${name} — ${formatCost(v.cost)} (${v.messages} msgs)`);
  }

  const projects = topRows(s.projects, TOP_N, (v) => v.cost);
  if (projects.length) {
    lines.push("");
    lines.push("**By project**");
    for (const [name, v] of projects)
      lines.push(`- ${name} — ${formatCost(v.cost)} (${v.sessions} sessions)`);
  }

  const tools = topRows(s.tools, TOP_N, (v) => v.calls);
  if (tools.length) {
    lines.push("");
    lines.push("**Top tools**");
    for (const [name, v] of tools) lines.push(`- ${name} — ${v.calls} calls`);
  }

  const recent = s.daily.slice(-7);
  if (recent.length) {
    lines.push("");
    lines.push("**Last days**");
    for (const d of recent)
      lines.push(`- ${d.date} — ${formatCost(d.cost)} (${d.messages} msgs)`);
  }

  if (s.topSessions.length) {
    lines.push("");
    lines.push("**Top sessions**");
    // The id is relative to the agent dir; the leading "sessions/" segment
    // adds no information in a report, so strip it.
    for (const t of s.topSessions.slice(0, TOP_N))
      lines.push(
        `- ${t.id.replace(/^sessions\//, "")} — ${formatCost(t.cost)}`,
      );
  }

  return lines.join("\n");
}

export default function (pi: ExtensionAPI) {
  pi.registerCommand("costs", {
    description:
      "Summarize token costs across all session logs (totals, providers, models, projects, top sessions)",
    handler: async (_args, ctx) => {
      ctx.ui?.notify?.(
        "Compiling cost history (scanning session logs)…",
        "info",
      );
      // Let the TUI paint the "working" line before the (potentially
      // multi-second) synchronous scan blocks the event loop.
      await new Promise((r) => setTimeout(r, 50));
      const summary = summarizeCosts();
      if (summary.sessions === 0) {
        ctx.ui?.notify?.("No sessions found to summarize.", "info");
        return;
      }
      ctx.ui?.notify?.(renderCostReport(summary), "info");
    },
  });
}
