// SPDX-FileCopyrightText: 2026 Hari Srinivasan <harisrini21@gmail.com>
// SPDX-License-Identifier: AGPL-3.0-only
//
// Vendored AGPL code — part of the @observal/pi-insights vendor copy in this
// directory (see ./LICENSE and the repo-root NOTICE). Split out of the
// original single-file module; behavior preserved verbatim.

import { mkdir, readFile, readdir, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { SessionFacets, SessionMeta, UserContext } from "./types.ts";

export const DATA_DIR = join(homedir(), ".pi", "agent", "usage-data");

export const FACETS_DIR = join(DATA_DIR, "facets");

export const META_DIR = join(DATA_DIR, "session-meta");

export const REPORT_PATH = join(DATA_DIR, "report.html");

export const REPORT_MD_PATH = join(DATA_DIR, "report.md");

/** Bound the amount of ambient context sent to the insight prompts. */
export const MAX_CONTEXT_LIST_ITEMS = 100;

export async function ensureDirs(): Promise<void> {
  await mkdir(META_DIR, { recursive: true });
  await mkdir(FACETS_DIR, { recursive: true });
}

export async function loadCachedMeta(
  sessionId: string,
): Promise<SessionMeta | null> {
  try {
    const raw = await readFile(join(META_DIR, `${sessionId}.json`), "utf-8");
    return JSON.parse(raw) as SessionMeta;
  } catch {
    return null;
  }
}

export async function saveMeta(meta: SessionMeta): Promise<void> {
  await writeFile(
    join(META_DIR, `${meta.session_id}.json`),
    JSON.stringify(meta, null, 2),
    { encoding: "utf-8", mode: 0o600 },
  );
}

export async function loadCachedFacets(
  sessionId: string,
): Promise<SessionFacets | null> {
  try {
    const raw = await readFile(join(FACETS_DIR, `${sessionId}.json`), "utf-8");
    const parsed = JSON.parse(raw) as SessionFacets;
    // Basic schema check
    if (!parsed.session_id || !parsed.brief_summary || !parsed.outcome)
      return null;
    return parsed;
  } catch {
    return null;
  }
}

export async function saveFacets(facets: SessionFacets): Promise<void> {
  await writeFile(
    join(FACETS_DIR, `${facets.session_id}.json`),
    JSON.stringify(facets, null, 2),
    { encoding: "utf-8", mode: 0o600 },
  );
}

export async function deleteCachedFacets(sessionId: string): Promise<void> {
  try {
    await unlink(join(FACETS_DIR, `${sessionId}.json`));
  } catch {
    /* ok */
  }
}

export async function gatherUserContext(): Promise<UserContext> {
  const agentDir = join(homedir(), ".pi", "agent");
  const ctx: UserContext = {
    existing_agents_md_rules: [],
    installed_skills: [],
    installed_extensions: [],
    installed_packages: [],
    default_model: "",
  };

  try {
    const agentsMd = await readFile(join(agentDir, "AGENTS.md"), "utf-8");
    for (const line of agentsMd.split("\n")) {
      const t = line.trim();
      if (
        t.length > 20 &&
        t.length < 200 &&
        /\b(always|never|do not|don't|must|require|forbid)\b/i.test(t)
      ) {
        ctx.existing_agents_md_rules.push(t.slice(0, 150));
      }
    }
    ctx.existing_agents_md_rules = ctx.existing_agents_md_rules.slice(0, 20);
  } catch {}

  try {
    const settings = JSON.parse(
      await readFile(join(agentDir, "settings.json"), "utf-8"),
    );
    ctx.default_model = settings.defaultModel || "";
    ctx.installed_packages = (settings.packages || [])
      .map((p: string) => p.replace(/.*\//, ""))
      .slice(0, MAX_CONTEXT_LIST_ITEMS);
  } catch {}

  try {
    const entries = await readdir(join(agentDir, "skills"), {
      withFileTypes: true,
    });
    ctx.installed_skills = entries
      .filter((e: { isDirectory(): boolean; name: string }) => e.isDirectory())
      .map((e: { name: string }) => e.name)
      .slice(0, MAX_CONTEXT_LIST_ITEMS);
  } catch {}

  try {
    const entries = await readdir(join(agentDir, "extensions"));
    ctx.installed_extensions = entries
      .filter((f: string) => f.endsWith(".ts") || f.endsWith(".js"))
      .map((f: string) => f.replace(/\.[^.]+$/, ""))
      .slice(0, MAX_CONTEXT_LIST_ITEMS);
  } catch {}

  return ctx;
}
