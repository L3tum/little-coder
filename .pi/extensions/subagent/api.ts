/**
 * Curated PUBLIC API of the subagent extension, for cross-extension
 * consumers (today: the mode-commands programmatic pipelines in
 * ./../mode-commands/pipeline.js, the workflow-runner's run-level
 * project-agent trust gate, and the advisor extension's read-only tool
 * allowlist).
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
  // The runner's definition of a TRANSIENT remote failure (pi-ai's own
  // retryable/overflow classifiers + the bare-400 rule). Re-exported so the
  // pipelines' phase re-spawn means "transient" EXACTLY as the runner's own
  // child retry does — one classifier for both retry layers.
  isTransientRemoteFailure,
  TASK_INLINE_MAX_BYTES,
  MAX_SUBAGENT_PARALLEL_TASKS,
  DEFAULT_SUBAGENT_CONCURRENCY,
  type RunAgentOptions,
} from "./runner.js";

// Agent catalog for pipelines + the workflow builder. `builtInLittleCoderAgents`
// is what resolvePipelineAgents uses (built-ins ONLY — project/user agents
// normally go through the subagent tool's trust flow).
// `discoverAgentCatalog` additionally surfaces discovered user/project agents:
// workflows are user-authored and user-initiated, so spawning them via
// runAgent is a deliberate, documented widening (docs/workflows.md).
// `READ_ONLY_TOOLS` is the allowlist those read-only built-ins run with, and
// the advisor extension (../advisor/consult.ts) derives its one-shot child's
// `--tools` from it — that consumer is why the list is API rather than an
// agents.ts local (a hand-copied mirror there drifted in review).
export {
  builtInLittleCoderAgents,
  discoverAgentCatalog,
  redactProjectAgents,
  READ_ONLY_TOOLS,
  REDACTED_PROJECT_AGENT_DESCRIPTION,
  type AgentConfig,
} from "./agents.js";

// Project-agent trust (the workflow runner gates a run that references a
// project-scope agent on this store — the SAME trust the subagent tool's
// prompt flow grants, keyed by the resolved agents dir):
//   - areProjectAgentsTrusted / getTrustedProjectAgentDirs — read the
//     `little_coder.trusted_project_agent_dirs` settings entry
//   - trustProjectAgents — persist a grant through the shared locked writer
//   - projectAgentsDirFor — derive that dir from a catalog (equals the
//     discovery-derived dir the tool's flow trusts, so a grant via the tool
//     satisfies the runner's gate and vice versa)
// readSettings is re-exported because the runner reads the settings doc
// once per gate check (the trust helpers take the already-read doc).
export {
  areProjectAgentsTrusted,
  trustProjectAgents,
  getTrustedProjectAgentDirs,
  projectAgentsDirFor,
} from "./trust.js";

export { readSettings } from "./settings.js";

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

// Phase outcome classification (single source of "did this phase succeed?")
// plus the work evidence that verdict cannot provide for itself: a phase that
// exits 0 with a clean report looks identical whether it scanned anything or
// not, so consumers that act on a self-reported count ("Findings: 0") need
// countToolCalls to tell the two apart.
export {
  toPhaseOutcome,
  countToolCalls,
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
