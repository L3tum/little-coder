// SPDX-FileCopyrightText: 2026 Hari Srinivasan <harisrini21@gmail.com>
// SPDX-License-Identifier: AGPL-3.0-only
//
// Vendored AGPL code — this directory vendors @observal/pi-insights (see
// ./LICENSE for the full AGPL-3.0-only license text and the repo-root NOTICE
// for attribution). Do not edit in place; re-sync from upstream when
// updating. Split into submodules (stats, temporal, sessions, prompts,
// report-html, report-markdown, report-format, server, cache); this entry
// file is the thin orchestrator.

/**
 * /insights — Pi Usage Insights
 *
 * Scans all Pi session logs, extracts deterministic stats, runs LLM
 * facet extraction per session (cached), fires 7 parallel insight prompts
 * + 1 synthesis, and writes a self-contained HTML report.
 *
 * Usage:
 *   /insights             — run with caches (fast on re-runs)
 *   /insights --refresh   — invalidate all LLM facet caches, re-extract
 *   /insights --no-open   — don't open the report in the browser
 *
 * Data dir: ~/.pi/agent/usage-data/
 *   session-meta/<id>.json   deterministic stats, cached permanently
 *   facets/<id>.json         LLM-extracted facets, cached permanently
 *   report.html              last generated report
 */

import { complete } from "@earendil-works/pi-ai/compat";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { execFile as execFileCb } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { platform } from "node:os";
import { promisify } from "node:util";

import {
  deleteCachedFacets,
  ensureDirs,
  gatherUserContext,
  loadCachedFacets,
  loadCachedMeta,
  REPORT_MD_PATH,
  REPORT_PATH,
  saveFacets,
  saveMeta,
} from "./cache.ts";
import {
  CHUNK_SUMMARIZE_PROMPT,
  buildSectionPrompts,
  buildSharedDataBlock,
  buildSynthesisPrompt,
  FACET_EXTRACT_PROMPT,
  parseJsonFromResponse,
} from "./prompts.ts";
import { generateHTML } from "./report-html.ts";
import { generateMarkdown } from "./report-markdown.ts";
import { startReportServer } from "./server.ts";
import {
  buildSessionMeta,
  formatTranscript,
  isMetaSession,
} from "./sessions.ts";
import { aggregateData } from "./stats.ts";
import { computeTemporalData } from "./temporal.ts";
import type { AnyEntry, SessionFacets, SessionMeta } from "./types.ts";

const execFile = promisify(execFileCb);

const MAX_SESSIONS_TO_LOAD = 200;
const MAX_FACET_EXTRACTIONS = 50;
const FACET_CONCURRENCY = 50;
const META_BATCH_SIZE = 50;
const LOAD_BATCH_SIZE = 10;

async function callModel(
  ctx: ExtensionCommandContext,
  prompt: string,
  _maxTokens?: number,
): Promise<string> {
  const model = ctx.model;
  if (!model) throw new Error("No active model");
  const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model as never);
  if (!auth.ok) throw new Error(auth.error);
  const apiKey = auth.apiKey ?? "";
  const headers = auth.headers;

  const response = await complete(
    model as never,
    {
      messages: [
        {
          role: "user",
          content: [{ type: "text", text: prompt }],
          timestamp: Date.now(),
        },
      ],
    },
    { apiKey, headers },
  );

  return response.content
    .filter(
      (c: { type: string }): c is { type: "text"; text: string } =>
        c.type === "text",
    )
    .map((c: { text: string }) => c.text)
    .join("");
}

async function runInsights(
  args: string,
  ctx: ExtensionCommandContext,
): Promise<void> {
  const refresh = args.includes("--refresh") || args.includes("-r");
  const noOpen = args.includes("--no-open");
  const formatMd = args.includes("--format md") || args.includes("--md");

  // Parse --since flag (e.g. --since 7d, --since 14d, --since 30d)
  const sinceMatch = args.match(/--since\s+(\d+)d/);
  const sinceDays = sinceMatch ? parseInt(sinceMatch[1]!, 10) : 0;

  if (!ctx.model) {
    ctx.ui.notify("No active model — set a model first (/model)", "error");
    return;
  }

  await ensureDirs();

  const currentSessionId = ctx.sessionManager.getSessionId() ?? "";

  // ── Phase 1: Scan ────────────────────────────────────────────────────────────
  ctx.ui.setStatus("insights", "🔍 Scanning sessions...");
  ctx.ui.setWidget("insights", [
    "",
    "  📊 Pi Insights",
    "  ─────────────────────────────────",
    "  Phase 1/5: Scanning session files...",
  ]);

  let allInfos = await SessionManager.listAll();

  // Filter current session and meta-sessions by ID
  allInfos = allInfos.filter((info) => info.id !== currentSessionId);

  ctx.ui.setWidget("insights", [
    "",
    "  📊 Pi Insights",
    "  ─────────────────────────────────",
    `  Phase 1/5 done — found ${allInfos.length} sessions`,
    "  Phase 2/5: Extracting session stats...",
  ]);

  // ── Phase 2: Session Metadata ────────────────────────────────────────────────
  const metas: SessionMeta[] = [];

  // Load cached metas first (batch)
  const cachedMetaIds = new Set<string>();
  for (let i = 0; i < allInfos.length; i += META_BATCH_SIZE) {
    const batch = allInfos.slice(i, i + META_BATCH_SIZE);
    const results = await Promise.all(
      batch.map((info) => loadCachedMeta(info.id)),
    );
    for (let j = 0; j < batch.length; j++) {
      const cached = results[j];
      if (cached) {
        cachedMetaIds.add(batch[j]!.id);
        metas.push(cached);
      }
    }
  }

  // Parse uncached sessions (up to MAX_SESSIONS_TO_LOAD)
  const uncached = allInfos.filter((info) => !cachedMetaIds.has(info.id));
  const toLoad = uncached.slice(0, MAX_SESSIONS_TO_LOAD);

  let loadedCount = 0;
  for (let i = 0; i < toLoad.length; i += LOAD_BATCH_SIZE) {
    const batch = toLoad.slice(i, i + LOAD_BATCH_SIZE);
    await Promise.all(
      batch.map(async (info) => {
        try {
          const sm = await SessionManager.open(info.path);
          const entries = sm.getEntries() as unknown as AnyEntry[];

          if (isMetaSession(entries)) return;

          const meta = buildSessionMeta(
            {
              id: info.id,
              path: info.path,
              cwd: info.cwd,
              created: info.created,
              modified: info.modified,
            },
            entries,
          );
          await saveMeta(meta);
          metas.push(meta);
        } catch {
          // Skip sessions that fail to load
        }
        loadedCount++;
      }),
    );
    ctx.ui.setWidget("insights", [
      "",
      "  📊 Pi Insights",
      "  ─────────────────────────────────",
      `  Phase 2/5: Loaded ${cachedMetaIds.size} cached, ${loadedCount}/${toLoad.length} new`,
    ]);
  }

  // Filter substantive sessions (≥2 user messages, ≥1 min)
  const substantive = metas
    .filter((m) => m.user_message_count >= 2 && m.duration_minutes >= 1)
    .filter((m) => {
      if (!sinceDays) return true;
      const age = Date.now() - new Date(m.start_time).getTime();
      return age < sinceDays * 86400000;
    });

  ctx.ui.setWidget("insights", [
    "",
    "  📊 Pi Insights",
    "  ─────────────────────────────────",
    `  Phase 2/5 done — ${substantive.length} substantive sessions`,
    "  Phase 3/5: LLM facet extraction...",
  ]);

  // ── Phase 3: Facet Extraction ─────────────────────────────────────────────────
  const facetsMap = new Map<string, SessionFacets>();

  // Load cached facets
  for (const meta of substantive) {
    if (refresh) {
      await deleteCachedFacets(meta.session_id);
    } else {
      const cached = await loadCachedFacets(meta.session_id);
      if (cached) facetsMap.set(meta.session_id, cached);
    }
  }

  // Extract new facets
  const needsFacets = substantive
    .filter((m) => !facetsMap.has(m.session_id))
    .slice(0, MAX_FACET_EXTRACTIONS);

  if (needsFacets.length > 0) {
    let facetsDone = 0;
    for (let i = 0; i < needsFacets.length; i += FACET_CONCURRENCY) {
      const batch = needsFacets.slice(i, i + FACET_CONCURRENCY);
      await Promise.all(
        batch.map(async (meta) => {
          try {
            const sm = await SessionManager.open(meta.session_path);
            const entries = sm.getEntries() as unknown as AnyEntry[];
            let transcript = formatTranscript(entries, meta);

            // Summarize long transcripts
            if (transcript.length > 30_000) {
              const CHUNK = 25_000;
              const chunks: string[] = [];
              for (let ci = 0; ci < transcript.length; ci += CHUNK)
                chunks.push(transcript.slice(ci, ci + CHUNK));
              const summaries = await Promise.all(
                chunks.map((ch) =>
                  callModel(ctx, CHUNK_SUMMARIZE_PROMPT + ch, 500).catch(() =>
                    ch.slice(0, 2000),
                  ),
                ),
              );
              transcript = `Session: ${meta.session_id.slice(0, 8)}\nDate: ${meta.start_time}\nProject: ${meta.project_path}\n[Long session - summarized]\n\n${summaries.join("\n\n---\n\n")}`;
            }

            const prompt = `${FACET_EXTRACT_PROMPT}${transcript}

RESPOND WITH ONLY A VALID JSON OBJECT:
{
  "underlying_goal": "...",
  "goal_categories": {"category_name": count},
  "outcome": "fully_achieved|mostly_achieved|partially_achieved|not_achieved|unclear_from_transcript",
  "user_satisfaction_counts": {"level": count},
  "assistant_helpfulness": "unhelpful|slightly_helpful|moderately_helpful|very_helpful|essential",
  "session_type": "single_task|multi_task|iterative_refinement|exploration|quick_question",
  "friction_counts": {"friction_type": count},
  "friction_detail": "one sentence or empty string",
  "primary_success": "none|fast_accurate_search|correct_code_edits|good_explanations|proactive_help|multi_file_changes|good_debugging",
  "brief_summary": "one sentence: what user wanted and whether they got it",
  "user_instructions_to_assistant": ["instruction1", "instruction2"]
}`;

            const text = await callModel(ctx, prompt, 4096);
            const parsed = parseJsonFromResponse(text) as SessionFacets | null;
            if (parsed?.brief_summary) {
              const facets: SessionFacets = {
                ...parsed,
                session_id: meta.session_id,
              };
              await saveFacets(facets);
              facetsMap.set(meta.session_id, facets);
            }
          } catch {
            // Skip failed extractions
          }
          facetsDone++;
          ctx.ui.setWidget("insights", [
            "",
            "  📊 Pi Insights",
            "  ─────────────────────────────────",
            `  Phase 3/5: Facets ${facetsDone}/${needsFacets.length}...`,
          ]);
        }),
      );
    }
  }

  // Post-facet filter: remove sessions where only goal is warmup_minimal
  const kept = substantive.filter((m) => {
    const facets = facetsMap.get(m.session_id);
    if (!facets) return true; // keep if no facets
    const cats = Object.keys(facets.goal_categories).filter(
      (k) => (facets.goal_categories[k] ?? 0) > 0,
    );
    return !(cats.length === 1 && cats[0] === "warmup_minimal");
  });

  ctx.ui.setWidget("insights", [
    "",
    "  📊 Pi Insights",
    "  ─────────────────────────────────",
    `  Phase 3/5 done — ${facetsMap.size} facets extracted`,
    "  Phase 4/5: Generating insights...",
  ]);

  // ── Phase 4: Aggregate + Insight Prompts ─────────────────────────────────────
  const agg = aggregateData(kept, facetsMap);
  const temporal = computeTemporalData(kept, facetsMap);
  const userCtx = await gatherUserContext();
  const dataBlock = buildSharedDataBlock(agg, temporal, userCtx);
  const sectionPrompts = buildSectionPrompts(dataBlock, temporal, userCtx);

  const sectionKeys = Object.keys(sectionPrompts) as Array<
    keyof typeof sectionPrompts
  >;
  const sectionResults: Record<string, unknown> = {};
  let sectionsDone = 0;

  await Promise.all(
    sectionKeys.map(async (key) => {
      try {
        const text = await callModel(ctx, sectionPrompts[key], 8192);
        const parsed = parseJsonFromResponse(text);
        if (parsed) sectionResults[key] = parsed;
      } catch {
        // Section failed — continue without it
      }
      sectionsDone++;
      ctx.ui.setWidget("insights", [
        "",
        "  📊 Pi Insights",
        "  ─────────────────────────────────",
        `  Phase 4/5: Insights ${sectionsDone}/${sectionKeys.length}...`,
      ]);
    }),
  );

  // Synthesis (At a Glance)
  ctx.ui.setWidget("insights", [
    "",
    "  📊 Pi Insights",
    "  ─────────────────────────────────",
    "  Phase 4/5: Synthesis...",
  ]);

  let synthesis: Record<string, string> = {};
  try {
    const synthText = await callModel(
      ctx,
      buildSynthesisPrompt(dataBlock, sectionResults),
      8192,
    );
    synthesis =
      (parseJsonFromResponse(synthText) as Record<string, string>) ?? {};
  } catch {
    synthesis = {
      whats_working:
        "Analysis complete — see sections below for detailed breakdown.",
      whats_hindering: "See Friction Analysis section.",
      quick_wins: "See Suggestions section.",
      ambitious_workflows: "See On the Horizon section.",
    };
  }

  // ── Phase 5: Render HTML ──────────────────────────────────────────────────────
  ctx.ui.setWidget("insights", [
    "",
    "  📊 Pi Insights",
    "  ─────────────────────────────────",
    "  Phase 5/5: Rendering report...",
  ]);

  const html = generateHTML(agg, sectionResults, synthesis, temporal);
  await writeFile(REPORT_PATH, html, { encoding: "utf-8" });

  if (formatMd) {
    const md = generateMarkdown(agg, sectionResults, synthesis, temporal);
    await writeFile(REPORT_MD_PATH, md, { encoding: "utf-8" });
    ctx.ui.setStatus("insights", "");
    ctx.ui.setWidget("insights", undefined);
    ctx.ui.notify(`✅ Markdown report saved: ${REPORT_MD_PATH}`, "info");
    return;
  }

  ctx.ui.setStatus("insights", "");
  ctx.ui.setWidget("insights", undefined);

  const reportUrl = await startReportServer();
  ctx.ui.notify(`✅ Report saved: ${REPORT_PATH}`, "info");
  ctx.ui.notify(`Pi Insights report URL: ${reportUrl}`, "info");

  if (!noOpen) {
    const opener = platform() === "darwin" ? "open" : "xdg-open";
    execFile(opener, [reportUrl]).catch(() => {
      ctx.ui.notify(`Open manually: ${reportUrl}`, "info");
    });
  }
}

export default function (pi: ExtensionAPI) {
  pi.registerCommand("insights", {
    description:
      "Generate a personal usage insights report from your Pi session history",
    handler: async (args, ctx) => {
      try {
        await runInsights(args ?? "", ctx);
      } catch (err) {
        ctx.ui.setStatus("insights", "");
        ctx.ui.setWidget("insights", undefined);
        ctx.ui.notify(`Insights failed: ${(err as Error).message}`, "error");
      }
    },
  });
}
