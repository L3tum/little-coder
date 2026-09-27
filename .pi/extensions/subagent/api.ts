/**
 * Curated PUBLIC API of the subagent extension, for cross-extension
 * consumers (today: the mode-commands programmatic pipelines in
 * ./../mode-commands/pipeline.js).
 *
 * The two extensions are otherwise kept independent; the mode-commands side
 * imports subagent logic ONLY through this barrel, so the boundary is one
 * reviewable list instead of scattered deep imports. The subagent side has
 * NO import edge into mode-commands: the shared prompt text lives in the
 * _shared leaf (../_shared/mode-prompts.js, imported by BOTH extensions),
 * which is what keeps the dependency graph acyclic at package level.
 *
 * Adding a name here is a deliberate API decision — it means the subagent
 * extension's internal surface now has to stay stable for a second consumer.
 */

// Process spawning + fan-out (pipeline.ts runs each phase as runAgent).
export {
  runAgent,
  mapConcurrent,
  makeFailureResult,
  TASK_INLINE_MAX_BYTES,
  MAX_SUBAGENT_PARALLEL_TASKS,
  DEFAULT_SUBAGENT_CONCURRENCY,
  type RunAgentOptions,
} from "./runner.js";

// Built-in agent catalog (resolvePipelineAgents resolves from these only —
// project/user agents must go through the subagent tool's trust flow).
export { builtInLittleCoderAgents, type AgentConfig } from "./agents.js";

// User settings: per-agent model/thinking overrides + the subagent_level gate
// + the pipeline fan-out cap (getMaxPipelineConcurrency — read by
// mode-commands/pipeline.ts at the start of each parallel phase group).
export {
  applySubagentOverrides,
  getSubagentLevel,
  getMaxPipelineConcurrency,
  DEFAULT_PIPELINE_CONCURRENCY,
  type SubagentLevel,
} from "./settings.js";

// Delegation depth config (the SAME gate the subagent tool applies).
export {
  resolveDelegationDepthConfig,
  parseNonNegativeInt,
  type DelegationDepthConfig,
} from "./depth.js";

// Phase outcome classification (single source of "did this phase succeed?").
export {
  toPhaseOutcome,
  type PhaseOutcome,
  type SingleResult,
} from "./types.js";

// Output extraction (the pipeline's live-progress panel derives its
// "currently doing" line from a phase's streaming messages).
// getLastDisplayItem is the O(1) backward scan the panel uses on every
// child event; getDisplayItems is the full list for the one-shot render
// paths. DisplayItem is re-exported because it is the return type of
// getLastDisplayItem (consumers of that function need the type).
export {
  getFinalOutput,
  getDisplayItems,
  getLastDisplayItem,
  type DisplayItem,
} from "./types.js";
