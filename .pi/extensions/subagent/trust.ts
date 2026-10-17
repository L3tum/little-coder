/**
 * Project-agent trust store.
 *
 * Project-scope agents (.pi/agents/**) are repository-controlled: the repo
 * writes the prompt, so an untrusted repository's project agents must not
 * run (or even reveal their descriptions) without an explicit, persisted
 * user decision. The decision is a settings entry per RESOLVED agents dir
 * (`little_coder.trusted_project_agent_dirs`), granted by the subagent
 * tool/command confirmation and shared by every consumer of the trust
 * flow — including the workflow runner, whose catalog widens to project
 * agents and gates runs that reference one on this same store.
 *
 * Leaf module: no TUI, no tool schemas, no side effects at import (the
 * single write goes through the shared locked writer via
 * mutateLittleCoderSettings, and trustProjectAgents seeds its set from the
 * LOCKED document that writer hands back — never from the shared
 * freshness-cached settings reader).
 */

import * as path from "node:path";
import { mutateLittleCoderSettings, type PiSettings } from "./settings.js";
import type { AgentConfig } from "./agents.js";

function trustedProjectAgentsKey(projectAgentsDir: string): string {
  return path.resolve(projectAgentsDir);
}

export function getTrustedProjectAgentDirs(settings: PiSettings): string[] {
  const raw = settings?.little_coder?.trusted_project_agent_dirs;
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (value): value is string =>
      typeof value === "string" && value.trim().length > 0,
  );
}

export function areProjectAgentsTrusted(
  settings: PiSettings,
  projectAgentsDir: string | null,
): boolean {
  if (!projectAgentsDir) return false;
  return getTrustedProjectAgentDirs(settings).includes(
    trustedProjectAgentsKey(projectAgentsDir),
  );
}

export async function trustProjectAgents(
  projectAgentsDir: string,
): Promise<void> {
  // Same shared locked writer as the /subagent-* commands: trust entries are
  // just another little_coder field, so they take the same lost-update
  // protection. No command ctx here to report into — a failed write is
  // logged (the session still works for this run; trust just isn't
  // persisted).
  const r = await mutateLittleCoderSettings((lc) => {
    // Invariant: seed the set from the LOCKED document — `lc` is the
    // little_coder namespace of the settings doc the locked writer just
    // re-read from disk under the lock — NEVER from the freshness-cached
    // reader. Two concurrent grants (the realistic pairing: the
    // subagent-tool trust prompt + a workflow-run trust prompt in the same
    // session) can each still hold the other's pre-grant stale cache; a
    // reader-seeded set would then drop the other's entry (lost update),
    // while the locked-doc seed always contains every grant on disk.
    // `{ little_coder: lc }` reuses getTrustedProjectAgentDirs' exact
    // normalization (its string filter on trusted_project_agent_dirs).
    const trusted = new Set(getTrustedProjectAgentDirs({ little_coder: lc }));
    trusted.add(trustedProjectAgentsKey(projectAgentsDir));
    lc.trusted_project_agent_dirs = Array.from(trusted).sort();
  });
  if (!r.ok)
    console.warn(`[pi-subagent] Could not persist agent trust: ${r.error}`);
}

/**
 * The project agents directory a catalog was discovered from: the resolved
 * dirname of the first `source === "project"` agent's filePath, or null
 * when the catalog has no project agents.
 *
 * Equality contract: discovery loads every project agent file from the
 * single `findNearestProjectAgentsDir(cwd)` result (`loadAgentsFromDir`
 * joins each entry name onto it), so this is exactly `path.resolve` of the
 * discovery-derived `projectAgentsDir` the subagent tool's trust flow
 * compares against — trust granted through the tool satisfies any consumer
 * of this function, and vice versa.
 */
export function projectAgentsDirFor(agents: AgentConfig[]): string | null {
  const first = agents.find((a) => a.source === "project");
  return first ? path.resolve(path.dirname(first.filePath)) : null;
}
