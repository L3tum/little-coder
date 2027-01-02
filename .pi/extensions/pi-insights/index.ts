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
import { ConcurrencyLimiter, mapWithConcurrency } from "./concurrency.ts";
import {
  buildSessionMeta,
  formatTranscript,
  isMetaSession,
  MAX_SESSION_ENTRIES,
  readSessionEntriesBounded,
} from "./sessions.ts";
import { aggregateData } from "./stats.ts";
import { computeTemporalData } from "./temporal.ts";
import { transcriptChunks } from "./transcript.ts";
import type { AnyEntry, SessionFacets, SessionMeta } from "./types.ts";

const execFile = promisify(execFileCb);

/** Total session metadata/materialization budget for one report. */
export const MAX_SESSIONS_TO_LOAD = 200;
export const MAX_FACET_EXTRACTIONS = 50;
export const FACET_CONCURRENCY = 4;
export const LOAD_CONCURRENCY = 4;
export const CACHE_CONCURRENCY = 10;
export const INSIGHT_CONCURRENCY = 4;
export const TRANSCRIPT_CHUNK_CONCURRENCY = 2;
export const MAX_INSIGHT_SECTIONS = 16;

const transcriptRequestLimiter = new ConcurrencyLimiter(
  TRANSCRIPT_CHUNK_CONCURRENCY,
);

interface SessionInfoLike {
  id: string;
  path: string;
  cwd: string;
  created: Date;
  modified: Date;
}

/** Select recent, unique sessions before reading any cache or session file. */
export function selectSessionInfos<T extends SessionInfoLike>(
  infos: readonly T[],
  currentSessionId: string,
  sinceDays = 0,
  limit = MAX_SESSIONS_TO_LOAD,
): T[] {
  const seen = new Set<string>();
  const cutoff = sinceDays > 0 ? Date.now() - sinceDays * 86400000 : 0;
  return infos
    .filter((info) => {
      if (!info || seen.has(info.id) || info.id === currentSessionId)
        return false;
      if (cutoff && new Date(info.created).getTime() < cutoff) return false;
      seen.add(info.id);
      return true;
    })
    .sort(
      (a, b) => new Date(b.modified).getTime() - new Date(a.modified).getTime(),
    )
    .slice(0, Math.max(0, Math.floor(limit)));
}

/** Prefer the bounded JSONL reader; retain SessionManager as a compatibility
 * fallback for mocked or non-file session managers. */
async function readSessionEntriesAt(sessionPath: string): Promise<AnyEntry[]> {
  try {
    return await readSessionEntriesBounded(sessionPath);
  } catch {
    const sm = await SessionManager.open(sessionPath);
    // The fallback is only for non-file/mock session managers. Keep the
    // same materialization bound as the JSONL reader and favor recent entries.
    return (sm.getEntries() as unknown as AnyEntry[]).slice(
      -MAX_SESSION_ENTRIES,
    );
  }
}

async function readSessionEntries(info: SessionInfoLike): Promise<AnyEntry[]> {
  return readSessionEntriesAt(info.path);
}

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

  const listedInfos = await SessionManager.listAll();
  // listAll() is only a metadata index. Never let its full result drive an
  // unbounded cache/materialization phase: select the recent unique window
  // before reading caches or opening session files.
  const allInfos = selectSessionInfos(listedInfos, currentSessionId, sinceDays);

  ctx.ui.setWidget("insights", [
    "",
    "  📊 Pi Insights",
    "  ─────────────────────────────────",
    `  Phase 1/5 done — found ${listedInfos.length} sessions (using ${allInfos.length})`,
    "  Phase 2/5: Extracting session stats...",
  ]);

  // ── Phase 2: Session Metadata ────────────────────────────────────────────────
  const metas: SessionMeta[] = [];
  const cachedMetaIds = new Set<string>();
  const cachedMetas = await mapWithConcurrency(
    allInfos,
    CACHE_CONCURRENCY,
    (info) => loadCachedMeta(info.id),
  );
  for (let i = 0; i < allInfos.length; i++) {
    const cached = cachedMetas[i];
    if (cached) {
      cachedMetaIds.add(allInfos[i]!.id);
      metas.push(cached);
    }
  }

  const toLoad = allInfos.filter((info) => !cachedMetaIds.has(info.id));
  let loadedCount = 0;
  const loadedMetas = await mapWithConcurrency(
    toLoad,
    LOAD_CONCURRENCY,
    async (info) => {
      try {
        const entries = await readSessionEntries(info);
        if (isMetaSession(entries)) return null;
        const meta = buildSessionMeta(info, entries);
        await saveMeta(meta);
        return meta;
      } catch {
        return null; // Skip sessions that fail to load.
      } finally {
        loadedCount++;
        ctx.ui.setWidget("insights", [
          "",
          "  📊 Pi Insights",
          "  ─────────────────────────────────",
          `  Phase 2/5: Loaded ${cachedMetaIds.size} cached, ${loadedCount}/${toLoad.length} new`,
        ]);
      }
    },
  );
  for (const meta of loadedMetas) if (meta) metas.push(meta);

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

  // Load cached facets through the same bounded worker pool as other I/O.
  await mapWithConcurrency(substantive, CACHE_CONCURRENCY, async (meta) => {
    if (refresh) {
      await deleteCachedFacets(meta.session_id);
    } else {
      const cached = await loadCachedFacets(meta.session_id);
      if (cached) facetsMap.set(meta.session_id, cached);
    }
  });

  // Extract new facets
  const needsFacets = substantive
    .filter((m) => !facetsMap.has(m.session_id))
    .slice(0, MAX_FACET_EXTRACTIONS);

  if (needsFacets.length > 0) {
    let facetsDone = 0;
    await mapWithConcurrency(needsFacets, FACET_CONCURRENCY, async (meta) => {
      try {
        const entries = await readSessionEntriesAt(meta.session_path);
        let transcript = formatTranscript(entries, meta);

        // Summarize long transcripts
        if (transcript.length > 30_000) {
          const chunks = transcriptChunks(transcript);
          const summaries = await mapWithConcurrency(
            chunks,
            TRANSCRIPT_CHUNK_CONCURRENCY,
            (ch) =>
              transcriptRequestLimiter.run(() =>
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
    });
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

  const sectionKeys = (
    Object.keys(sectionPrompts) as Array<keyof typeof sectionPrompts>
  ).slice(0, MAX_INSIGHT_SECTIONS);
  const sectionResults: Record<string, unknown> = {};
  let sectionsDone = 0;

  await mapWithConcurrency(sectionKeys, INSIGHT_CONCURRENCY, async (key) => {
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
  });

  // Synthesis (At a Glance)
  ctx.ui.setWidget("insights", [
    "",
    "  📊 Pi Insights",
    "  ─────────────────────────────────",
    "  Phase 4/5: Synthesis...",
  ]);

  let synthesis: Record<string, string>;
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
    ctx.ui.notify(`✅ Markdown report saved: ${REPORT_MD_PATH}`, "info");
    return;
  }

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
        ctx.ui.notify(`Insights failed: ${(err as Error).message}`, "error");
      } finally {
        // Every exit path (including a missing model or a rendering failure)
        // releases the command's transient status and widget.
        ctx.ui.setStatus("insights", "");
        ctx.ui.setWidget("insights", undefined);
      }
    },
  });
}
