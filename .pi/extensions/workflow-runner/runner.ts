/**
 * Workflow runner — executes a validated workflow definition as a DAG of
 * nodes, reusing the verified pipeline machinery (subagent spawning,
 * fan-out, fencing, threading, run ledger, progress panel).
 *
 * This is the RUNNER half of the user-defined workflow feature (the
 * definition core lives in _shared/workflow-def, the threading primitives in
 * _shared/threading, and the crash-visibility ledger in
 * _shared/delegation-log). The runner deliberately imports the subagent
 * extension ONLY through its curated public barrel (../_shared/delegation/api.js) and
 * the _shared leaf modules — it has NO deep import into mode-commands, so
 * the cross-extension boundary stays one reviewable list.
 *
 * Contract: `executeWorkflow` NEVER rejects. Every failure path (invalid
 * doc, unknown agent, untrusted project agent, node failure, gate
 * rejection, abort) is a notify + a terminal ledger entry + a `state.json`
 * marker rewrite + a bounded carrier message, with the progress panel
 * `dispose()`d in `finally`. A hard crash (process death) leaves the last
 * entry and marker at "running" — the interruption signature the
 * delegation-log extension surfaces on the next session start.
 *
 * Project-agent trust gate: the agent catalog deliberately INCLUDES
 * project-scope agents (a documented widening), so before a run starts the
 * runner checks every referenced agent's source. When one is `project` and
 * the catalog's agents dir is not in the subagent extension's trust store
 * (`little_coder.trusted_project_agent_dirs` — the SAME trust the subagent
 * tool grants), an interactive run asks ONE confirmation per run (the same
 * title/body as the subagent tool) and persists the grant on approve;
 * headless (no `ui.confirm`) and declined runs fail preflight with the
 * agent names + source dir.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { chmodSync, lstatSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import {
  CUSTOM_TYPE_WORKFLOW_RUN_STATE,
  ensureDelegationDir,
  makeRunId,
  phaseFilePart,
  readRunState,
  resolveRunDirectoryByRunId,
  safeFilePart,
  writePhaseOutput,
  writeRunState,
  type RunState,
  type RunStateEntryData,
  type WorkflowNodeRunState,
} from "../_shared/delegation-log.js";
import {
  canonicalWriteParent,
  prepareWriteParent,
  pinnedWriteOptions,
  writeAtomicText,
  writeDelegationRunText,
} from "../_shared/delegation-log-layout.ts";
import { canonicalizePath, isPathWithin } from "../_shared/atomic-write.mjs";
import { getAgentDir } from "../_shared/little-coder-settings.mjs";
import {
  truncateForThreading,
  untrustedDataFresh,
} from "../_shared/threading.js";
import {
  activityLine,
  createPipelineProgress,
  type PipelineProgress,
} from "../_shared/pipeline-progress.js";
// The plannotator plan-mode handshake, from the _shared leaf that BOTH the
// mode-commands pipelines and this runner import (no cross-extension edge —
// see _shared/pipeline-actions.ts). A workflow's `plan_phase` action node
// drives the SAME enter/exit the /deep-plan pipeline drives.
import { createPlannotatorPlanPhase } from "../_shared/pipeline-actions.js";
import {
  applySubagentOverrides,
  areProjectAgentsTrusted,
  discoverAgentCatalog,
  getMaxPipelineConcurrency,
  getSubagentLevel,
  mapConcurrent,
  makeFailureResult,
  projectAgentsDirFor,
  readSettings,
  resolveDelegationDepthConfig,
  runAgent,
  toPhaseOutcome,
  trustProjectAgents,
  type AgentConfig,
  type DelegationDepthConfig,
  type RunAgentOptions,
  type SingleResult,
  type SubagentLevel,
} from "../_shared/delegation/api.js";
import {
  joinValue,
  renderTemplate,
  splitValue,
  validateWorkflow,
} from "../_shared/workflow-def.mjs";
// Timing signals for the time-tracking extension (invoiceninja): a workflow
// run works in subagent children while the parent sits in its command
// handler — no agent run fires there, so the parent's task timer is driven
// by these events instead (see _shared/delegation-timing.ts).
import {
  emitDelegationEnd,
  emitDelegationStart,
  emitDelegationWait,
} from "../_shared/delegation-timing.ts";
import { runCodeNode, type CodeNodeCtx } from "./code-sandbox.js";
import {
  awayDangerousNote,
  getAwayModeForContext,
} from "../_shared/away-state.mjs";

// ---------------------------------------------------------------------------
// Document / node / edge types (the validated workflow's typed view)
// ---------------------------------------------------------------------------

interface ArgDecl {
  type?: string;
  required?: boolean;
  default?: string;
  /** Per-arg description (validator + web run-args form label; optional). */
  description?: string;
}

interface NodeDef {
  type: string;
  agent?: string;
  task?: string;
  model?: string;
  thinking?: string;
  code?: string;
  input?: string;
  delimiter?: string | null;
  trim?: boolean;
  dropEmpty?: boolean;
  prompt?: string;
  /** switch node: the ordered case list (validated by the shared validator). */
  cases?: unknown;
  /** action node: which of the three side-effecting variants this is. */
  action?: string;
  /** action "notify": the message template. */
  message?: string;
  /** action "write_file": literal path (deliberately NOT a template field). */
  path?: string;
  /** action "write_file": content template. */
  content?: string;
  /** action "plan_phase": "enter" | "exit". */
  op?: string;
}

interface Edge {
  from: string;
  to: string;
  kind: "normal" | "map";
  limit?: number;
  /** switch / if outputs only: the case label ("true"/"false" for an if). */
  label?: string;
}

interface WorkflowDoc {
  name: string;
  description?: string;
  version?: number;
  args?: Record<string, ArgDecl>;
  nodes: Record<string, NodeDef>;
  edges: Edge[];
}

/** A node's output: a single string, or a string[] (split/code/map targets). */
type NodeValue = string | string[];

// ---------------------------------------------------------------------------
// Public option / result types
// ---------------------------------------------------------------------------

/** The command-context surface the runner touches (spread from the host). */
export interface WorkflowRunCtx {
  cwd?: string;
  signal?: AbortSignal;
  /** Session sidecar dir (delegationDir(header id)); undefined when in-memory. */
  delegationDir?: string;
  sessionManager?: { getHeader?: () => unknown } | null;
  ui?: {
    notify?: (message: string, level?: "info" | "warning" | "error") => void;
    setWorkingMessage?: (message?: string) => void;
    setWidget?(
      key: string,
      content: string[] | undefined | unknown,
      options?: { placement?: "aboveEditor" | "belowEditor" },
    ): void;
    select?(
      title: string,
      options: string[],
      opts?: { signal?: AbortSignal; timeout?: number },
    ): Promise<string | undefined>;
    /** One-shot trust confirmation (project agents). Absent = headless. */
    confirm?: (
      title: string,
      message: string,
      opts?: { signal?: AbortSignal; timeout?: number },
    ) => Promise<boolean>;
  };
}

/** The `little_coder.workflows.*` settings (defaults from workflow-def). */
export interface WorkflowRunSettings {
  maxFanOut: number;
  maxSubagentsPerRun: number;
  codeNodeTimeoutMs: number;
}

export interface ExecuteWorkflowOptions {
  pi: ExtensionAPI;
  ctx: WorkflowRunCtx;
  /** The workflow name (used as the label and the restart argument). */
  name: string;
  /** The raw parsed workflow document (validated inside). */
  doc: unknown;
  /** User-supplied argument values (name → value). */
  args: Record<string, string>;
  settings: WorkflowRunSettings;
  /**
   * Resume a previous run of this SAME workflow: nodes listed in
   * `seedValues` (completed in the original run with a persisted output)
   * are reused as-is — gates included, an approved gate is never
   * re-prompted. The resumed run gets a FRESH runId and records
   * `resumedFrom` in its state.json marker.
   */
  resume?: { fromRunId: string; seedValues: Map<string, NodeValue> };
  /** Key for the active-run registry (session id, or "default"). */
  runKey?: string;

  // ---- Test seams (optional; production uses the real machinery) -------
  /** Injectable agent runner (tests substitute a fake). Defaults to runAgent. */
  runAgentFn?: (opts: RunAgentOptions) => Promise<SingleResult>;
  /** Skip resolveDelegationDepthConfig(pi) and use this config directly. */
  depthOverride?: DelegationDepthConfig;
  /** Skip getSubagentLevel() and use this level directly. */
  subagentLevelOverride?: SubagentLevel;
  /** Skip builtInLittleCoderAgents() and use this catalog directly. */
  agentCatalogOverride?: AgentConfig[];
}

export interface WorkflowRunResult {
  ok: boolean;
  status: "ok" | "failed" | "rejected";
  runId: string;
  resultPath?: string;
  error?: string;
}

// ---------------------------------------------------------------------------
// Active-run registry (lets /workflow-stop abort the in-flight runs)
// ---------------------------------------------------------------------------
//
// ALL active runs per runKey are tracked (not just the newest): two runs
// from the same session share a runKey, and /workflow-stop must reach
// every one of them.

export interface ActiveRun {
  runId: string;
  name: string;
  controller: AbortController;
}

/** The newest in-flight run for `runKey` (Map insertion order), if any. */
function newestRun(entry: { runs: Map<string, ActiveRun> }): string {
  let id = "";
  for (const runId of entry.runs.keys()) id = runId;
  return id;
}

const activeRuns = new Map<
  string,
  { runs: Map<string, ActiveRun>; latest: string }
>();

/** The newest in-flight run for `runKey`, if any. */
export function getActiveRun(runKey: string): ActiveRun | undefined {
  const entry = activeRuns.get(runKey);
  if (!entry) return undefined;
  return entry.runs.get(entry.latest) ?? entry.runs.get(newestRun(entry));
}

/**
 * Abort ALL in-flight runs for `runKey` via their controllers. Returns how
 * many were aborted (0 when none is active). The runs' own finally-block
 * cleanup removes them from the registry as they terminate.
 */
export function stopWorkflowRun(runKey: string): number {
  const entry = activeRuns.get(runKey);
  if (!entry || entry.runs.size === 0) return 0;
  const aborted = entry.runs.size;
  for (const run of entry.runs.values())
    run.controller.abort(new Error("stopped by /workflow-stop"));
  return aborted;
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function safeString(value: unknown, fallback = ""): string {
  if (typeof value === "string") return value;
  if (value === null || value === undefined) return fallback;
  try {
    return String(value);
  } catch {
    return fallback;
  }
}

function errMessage(err: unknown): string {
  try {
    if (err instanceof Error) return err.message;
  } catch {
    // Fall through to guarded conversion for hostile thrown values.
  }
  try {
    const message = (err as { message?: unknown } | null)?.message;
    if (typeof message === "string") return message;
  } catch {
    // A hostile getter must not escape the never-rejects boundary.
  }
  return safeString(err, "unknown error");
}

function hasOwn(dictionary: unknown, key: string): boolean {
  if (dictionary === null || dictionary === undefined) return false;
  try {
    return Object.prototype.hasOwnProperty.call(dictionary, key);
  } catch {
    return false;
  }
}

function ownValue(dictionary: unknown, key: string): unknown {
  if (!hasOwn(dictionary, key)) return undefined;
  try {
    return (dictionary as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function readProperty(value: unknown, key: string): unknown {
  if (value === null || value === undefined) return undefined;
  try {
    return (value as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function joinNodeValue(value: NodeValue): string {
  try {
    if (!Array.isArray(value)) return safeString(value);
    const joined = Array.prototype.map.call(value, (item: unknown) =>
      item === null || item === undefined ? "" : safeString(item),
    );
    return Array.prototype.join.call(joined, "\n");
  } catch {
    return "";
  }
}

function prunedHas(
  pruned: string[] | Set<string> | null | undefined,
  ref: string,
): boolean {
  if (pruned === null || pruned === undefined) return false;
  try {
    if (Array.isArray(pruned))
      return Array.prototype.includes.call(pruned, ref);
  } catch {
    // Fall through to the Set intrinsic for hostile array proxies.
  }
  try {
    return Set.prototype.has.call(pruned, ref);
  } catch {
    return false;
  }
}

/** New workflow artifacts have a deterministic, non-private-credential mode. */
const WORKFLOW_WRITE_FILE_MODE = 0o644;

/** Root controller derived from an optional external abort signal. */
function createRootController(external?: AbortSignal): AbortController {
  const c = new AbortController();
  if (external) {
    if (external.aborted) c.abort(external.reason);
    else
      external.addEventListener("abort", () => c.abort(external.reason), {
        once: true,
      });
  }
  return c;
}

/** Wait for a trust confirmation without letting a pending UI promise pin
 * the run after /workflow-stop aborts its root controller. */
async function awaitTrustConfirmation(
  confirm: (
    title: string,
    message: string,
    opts?: { signal?: AbortSignal; timeout?: number },
  ) => Promise<boolean>,
  title: string,
  message: string,
  signal: AbortSignal,
): Promise<boolean> {
  if (signal.aborted) throw new Error("aborted (workflow stopped)");
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(new Error("aborted (workflow stopped)"));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    const approved = await Promise.race([
      Promise.resolve().then(() => {
        if (signal.aborted) throw new Error("aborted (workflow stopped)");
        return confirm(title, message, { signal });
      }),
      aborted,
    ]);
    if (signal.aborted) throw new Error("aborted (workflow stopped)");
    return approved;
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

/**
 * Child controller for one node / map item (the childPipelineController
 * pattern): an abort on THIS child takes down only this node, while a root
 * abort (user stop, parent signal) still propagates to every in-flight node.
 */
function childController(parent: AbortController): AbortController {
  const child = new AbortController();
  if (parent.signal.aborted) child.abort(parent.signal.reason);
  else
    parent.signal.addEventListener(
      "abort",
      () => child.abort(parent.signal.reason),
      { once: true },
    );
  return child;
}

/** Kahn topological sort; null when the graph has a cycle (defensive). */
function topoOrder(
  nodeIds: string[],
  outgoing: Map<string, Edge[]>,
): string[] | null {
  const inDeg = new Map<string, number>(nodeIds.map((id) => [id, 0]));
  for (const id of nodeIds)
    for (const e of outgoing.get(id) ?? [])
      inDeg.set(e.to, (inDeg.get(e.to) ?? 0) + 1);
  const queue = nodeIds.filter((id) => inDeg.get(id) === 0);
  const order: string[] = [];
  while (queue.length > 0) {
    const id = queue.shift()!;
    order.push(id);
    for (const e of outgoing.get(id) ?? []) {
      const d = (inDeg.get(e.to) ?? 0) - 1;
      inDeg.set(e.to, d);
      if (d === 0) queue.push(e.to);
    }
  }
  return order.length === nodeIds.length ? order : null;
}

function buildIncoming(edges: Edge[], nodeIds: string[]): Map<string, Edge[]> {
  const m = new Map<string, Edge[]>(nodeIds.map((id) => [id, []]));
  for (const e of edges) m.get(e.to)?.push(e);
  return m;
}
function buildOutgoing(edges: Edge[], nodeIds: string[]): Map<string, Edge[]> {
  const m = new Map<string, Edge[]>(nodeIds.map((id) => [id, []]));
  for (const e of edges) m.get(e.from)?.push(e);
  return m;
}

/** Render a node's string | string[] output for the result file / display. */
function renderValue(v: NodeValue): string {
  return joinNodeValue(v);
}

// ---------------------------------------------------------------------------
// Fenced task rendering (injection-safe substitution into a subagent task)
// ---------------------------------------------------------------------------

interface FencedParams {
  args: Record<string, string>;
  inputs: Record<string, NodeValue>;
  /**
   * Node ids pruned this run (unchosen switch branches). A ref naming a
   * pruned node renders as an EMPTY string (OPTION B: a green-validated doc
   * is runnable on every branch); a ref naming nothing in the doc is still
   * an unknown-ref error (typos are not swallowed).
   */
  pruned?: string[] | Set<string>;
  mapMode: boolean;
  item?: string;
  index?: number;
  count?: number;
}

/**
 * Render a subagent task template, wrapping EVERY upstream value (node
 * outputs and the map `item`) in a nonce-tagged untrusted-data fence and
 * byte-bounding it with truncateForThreading. Every wrapping operation gets
 * a fresh nonce. `args.*` refs are trusted
 * user input and substituted raw; `{{index}}`/`{{count}}` are numeric. A
 * ref naming a pruned node (unchosen switch branch) renders as an empty
 * string. Returns the rendered text or a validation error (unknown ref).
 */
function renderFencedTask(
  template: string,
  p: FencedParams,
): { ok: true; text: string } | { ok: false; error: string } {
  const re = /\{\{\s*([^{}]+?)\s*\}\}/g;
  // Pruned node ids as a Set for O(1) lookup (accepts array or Set; the
  // runner passes its live Set — topological order guarantees every
  // predecessor, ran or pruned, is settled before this render, so it is
  // complete here).
  const pruned = p.pruned;
  let out = "";
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(template)) !== null) {
    out += template.slice(last, m.index);
    const ref = m[1];
    let substituted: string;
    if (ref === "item" || ref === "index" || ref === "count") {
      if (!p.mapMode)
        return {
          ok: false,
          error: `{{${ref}}} is only available on map-fanned nodes`,
        };
      if (ref === "item")
        substituted = untrustedDataFresh(
          "item",
          truncateForThreading(p.item ?? ""),
        );
      else
        substituted = String(ref === "index" ? (p.index ?? 0) : (p.count ?? 0));
    } else if (ref.startsWith("args.")) {
      const aname = ref.slice("args.".length);
      if (!Object.prototype.hasOwnProperty.call(p.args, aname))
        return { ok: false, error: `unknown argument {{args.${aname}}}` };
      substituted = safeString(ownValue(p.args, aname));
    } else {
      if (!Object.prototype.hasOwnProperty.call(p.inputs, ref)) {
        // A ref naming a node pruned by an upstream switch renders as an
        // empty string (the node exists in the doc but has no output this
        // run); a ref naming nothing at all still errors.
        if (prunedHas(pruned, ref)) {
          substituted = "";
        } else {
          return { ok: false, error: `unknown input reference {{${ref}}}` };
        }
      } else {
        const v = ownValue(p.inputs, ref) as NodeValue;
        substituted = untrustedDataFresh(
          ref,
          truncateForThreading(joinNodeValue(v)),
        );
      }
    }
    out += substituted;
    last = m.index + m[0].length;
  }
  out += template.slice(last);
  return { ok: true, text: out };
}

// ---------------------------------------------------------------------------
// Per-run execution state
// ---------------------------------------------------------------------------

interface Exec {
  pi: ExtensionAPI;
  ctx: WorkflowRunCtx;
  cwd: string;
  name: string;
  runId: string;
  /** Session delegation root used for per-execution transcript sidecars. */
  delegationDir?: string;
  /** Append newly-observed transcript paths to the live node marker. */
  recordTranscriptPaths?: (nodeId: string, paths: string[]) => void;
  settings: WorkflowRunSettings;
  args: Record<string, string>;
  depth: DelegationDepthConfig;
  agents: Map<string, AgentConfig>;
  rootController: AbortController;
  values: Map<string, NodeValue>;
  /**
   * Nodes PRUNED this run (on unchosen switch branches) — they never ran,
   * so `values` has no entry for them, but a template ref naming one
   * renders as an empty string (OPTION B). Every prompt render reads this,
   * and topological order guarantees a node's predecessors (ran or pruned)
   * are all settled before the node renders, so the set is complete at
   * every render time. Resume seeds never prune (a seeded node always
   * joins `ranNodes`; a seeded switch re-derives its branch before
   * downstream nodes process), and the main loop's skip point is the only
   * pruning path — so the set is complete on a resumed run as well.
   */
  prunedNodes: Set<string>;
  incoming: Map<string, Edge[]>;
  subagentExecutions: number;
  progress: PipelineProgress;
  runAgentFn: (opts: RunAgentOptions) => Promise<SingleResult>;
  /**
   * The run's ONE plannotator plan-mode handle, shared by every `plan_phase`
   * action node (the handshake's entered/failed flags are per handle, so one
   * per RUN is the unit that makes a late enter response self-heal). Created
   * unconditionally; only a `plan_phase` node ever calls enter().
   */
  planPhase: {
    enter: () => Promise<void>;
    exit: () => Promise<void>;
    entered: () => boolean;
    markFailed: () => void;
  };
  /**
   * True while the run HOLDS plannotator's planning phase: a `plan_phase
   * "enter"` node sets it, the matching `"exit"` node clears it. The run's
   * `finally` leaves the phase while this is still set — so a doc that ends
   * without its exit (failure, abort, or none written) cannot leak the phase,
   * and a doc that exits cleanly is not exited twice.
   */
  planPhaseHeld: boolean;
}

interface NodeExecResult {
  ok: boolean;
  value?: NodeValue;
  error?: string;
  /** Child transcript sidecars produced by this invocation (if any). */
  transcriptPath?: string;
  transcriptPaths?: string[];
  /** Gate was declined (or had no UI): the run ends "rejected". */
  rejected?: boolean;
  /** Switch node: the label of the case that matched (the taken branch). */
  branch?: string;
}

// ---------------------------------------------------------------------------
// Node executors
// ---------------------------------------------------------------------------

async function execSubagent(
  exec: Exec,
  nodeId: string,
  def: NodeDef,
  inputs: Record<string, NodeValue>,
  map: { item: string; index: number; count: number } | undefined,
): Promise<NodeExecResult> {
  const agentName = def.agent ?? "";
  const base = exec.agents.get(agentName);
  if (!base) return { ok: false, error: `unknown agent: ${agentName}` };
  // Per-node model/thinking override on top of the settings overrides.
  const agent: AgentConfig = {
    ...base,
    model: def.model ?? base.model,
    thinking: def.thinking ?? base.thinking,
  };

  const rendered = renderFencedTask(def.task ?? "", {
    args: exec.args,
    inputs,
    // Topological order: all of this node's predecessors (ran or pruned)
    // are settled before it renders, so exec.prunedNodes is complete.
    pruned: exec.prunedNodes,
    mapMode: map !== undefined,
    item: map?.item,
    index: map?.index,
    count: map?.count,
  });
  if (!rendered.ok) return { ok: false, error: rendered.error };

  // Subagent EXECUTION budget (map items count individually).
  exec.subagentExecutions += 1;
  if (exec.subagentExecutions > exec.settings.maxSubagentsPerRun) {
    return {
      ok: false,
      error: `subagent execution budget exceeded (${exec.settings.maxSubagentsPerRun})`,
    };
  }

  // Give every execution its own sidecar. Ordinary nodes use the same
  // run/phase naming as the built-in pipeline ledger; map fan-out adds the
  // execution counter so one node can spawn many children. runAgent's retry
  // logic adds -rN suffixes without resuming a dead attempt.
  const execution = exec.subagentExecutions;
  const transcriptPath = exec.delegationDir
    ? join(
        exec.delegationDir,
        `${safeFilePart(exec.runId)}-${phaseFilePart(nodeId)}${map ? `-${execution}` : ""}.jsonl`,
      )
    : undefined;
  if (transcriptPath) exec.recordTranscriptPaths?.(nodeId, [transcriptPath]);

  const controller = childController(exec.rootController);
  let result;
  try {
    result = await exec.runAgentFn({
      cwd: exec.cwd,
      agents: [agent],
      agentName: agent.name,
      task: rendered.text,
      delegationMode: "spawn",
      ...(transcriptPath ? { transcriptPath } : {}),
      parentDepth: exec.depth.currentDepth,
      parentAgentStack: exec.depth.ancestorAgentStack,
      maxDepth: exec.depth.maxDepth,
      preventCycles: exec.depth.preventCycles,
      signal: controller.signal,
      onUpdate: (partial) => {
        const r = partial?.details?.results?.[0];
        if (r) exec.progress.activity(nodeId, activityLine(r), r.model);
      },
      makeDetails: (results) => ({
        mode: "single",
        delegationMode: "spawn",
        projectAgentsDir: null,
        results,
      }),
    });
  } catch (err) {
    // A throw (spawn failure etc.) is a node failure like any other.
    const fr = makeFailureResult(
      agent.name,
      agent.source,
      rendered.text,
      errMessage(err),
      agent.model,
    );
    const outcome = toPhaseOutcome(fr);
    return {
      ok: outcome.ok,
      value: outcome.text,
      error: outcome.error,
      ...(transcriptPath
        ? { transcriptPath, transcriptPaths: [transcriptPath] }
        : {}),
    };
  }
  const outcome = toPhaseOutcome(result);
  const actualTranscriptPath = result.transcriptPath ?? transcriptPath;
  if (actualTranscriptPath)
    exec.recordTranscriptPaths?.(nodeId, [actualTranscriptPath]);
  return {
    ok: outcome.ok,
    value: outcome.text,
    error: outcome.error,
    ...(actualTranscriptPath
      ? {
          transcriptPath: actualTranscriptPath,
          transcriptPaths: [actualTranscriptPath],
        }
      : {}),
  };
}

function execCode(
  exec: Exec,
  def: NodeDef,
  inputs: Record<string, NodeValue>,
  map: { item: string; index: number; count: number } | undefined,
): NodeExecResult {
  const codeCtx: CodeNodeCtx = {
    inputs: inputs as Record<string, string | string[]>,
    args: exec.args,
  };
  if (map) {
    codeCtx.item = map.item;
    codeCtx.index = map.index;
    codeCtx.count = map.count;
  }
  const r = runCodeNode(
    def.code ?? "",
    codeCtx,
    exec.settings.codeNodeTimeoutMs,
  );
  return r.ok
    ? { ok: true, value: r.value as NodeValue }
    : { ok: false, error: r.error };
}

function execSplit(
  def: NodeDef,
  inputs: Record<string, NodeValue>,
): NodeExecResult {
  const src =
    def.input && hasOwn(inputs, def.input)
      ? (ownValue(inputs, def.input) as NodeValue)
      : undefined;
  const text = joinNodeValue(src ?? "");
  return {
    ok: true,
    value: splitValue(
      text,
      def.delimiter ?? "",
      def.trim ?? false,
      def.dropEmpty ?? false,
    ),
  };
}

function execJoin(
  def: NodeDef,
  inputs: Record<string, NodeValue>,
): NodeExecResult {
  const src =
    def.input && hasOwn(inputs, def.input)
      ? (ownValue(inputs, def.input) as NodeValue)
      : undefined;
  return {
    ok: true,
    value: joinValue(src ?? "", safeString(def.delimiter ?? "")),
  };
}

async function execGate(
  exec: Exec,
  nodeId: string,
  def: NodeDef,
  inputs: Record<string, NodeValue>,
): Promise<NodeExecResult> {
  // The gate's single value: it comes from the gate's active incoming
  // normal edge (the first in-edge whose source is present in `inputs`).
  const inEdges = exec.incoming.get(nodeId) ?? [];
  const activeSrc = inEdges
    .filter((e) => e.kind !== "map")
    .find((e) => hasOwn(inputs, e.from))?.from;
  const src: NodeValue =
    activeSrc !== undefined
      ? ((ownValue(inputs, activeSrc) as NodeValue) ?? "")
      : "";
  const valueText = renderValue(src);

  const select = exec.ctx.ui?.select;
  if (typeof select !== "function") {
    // No interactive UI (headless / test) → the gate cannot be approved.
    return { ok: true, value: src, rejected: true };
  }

  const promptRender = renderFencedTask(def.prompt ?? "", {
    args: exec.args,
    inputs,
    // Topological order guarantees every pruned predecessor is recorded in
    // exec.prunedNodes before this gate renders its prompt.
    pruned: exec.prunedNodes,
    mapMode: false,
  });
  if (!promptRender.ok)
    return { ok: false, error: `gate node ${nodeId}: ${promptRender.error}` };
  const title = `${promptRender.text}\n\n${untrustedDataFresh(
    "gated-value",
    truncateForThreading(valueText),
  )}`;

  let choice: string | undefined;
  // While the gate prompt is open the run blocks on HUMAN input rather than
  // burning subagent time — the time-tracking extension pauses its timer
  // for this run (the matching off comes from the finally below, on every
  // path including an abort while the prompt is open).
  emitDelegationWait(exec.pi, exec.runId, "workflow", true);
  try {
    choice = await select(title, ["Approve", "Reject"], {
      signal: exec.rootController.signal,
    });
  } catch {
    return { ok: true, value: src, rejected: true };
  } finally {
    emitDelegationWait(exec.pi, exec.runId, "workflow", false);
  }
  if (choice === "Approve") return { ok: true, value: src };
  return { ok: true, value: src, rejected: true };
}

/** One validated case of a switch node. */
interface SwitchCase {
  label: string;
  equals?: string;
  notEquals?: string;
  contains?: string;
  /** Regex source (validated at parse time by the shared validator). */
  matches?: string;
  default?: boolean;
}

/**
 * Walk a switch node's cases IN ORDER against the rendered input value;
 * the first case whose operator test passes wins (a `default` case matches
 * anything, so it must sit last to be useful). Pure — shared by the runner
 * and the resume seed path (which re-derives the branch from a seeded
 * value instead of re-rendering the template).
 *
 * @returns the winning case label, or a clear error naming the case labels.
 */
function chooseSwitchBranch(
  nodeId: string,
  def: NodeDef,
  value: string,
): { ok: true; branch: string } | { ok: false; error: string } {
  const cases: SwitchCase[] = Array.isArray(def.cases)
    ? (def.cases as SwitchCase[])
    : [];
  for (const c of cases) {
    if (!c || typeof c !== "object") continue;
    let hit: boolean;
    if (c.default === true) {
      hit = true;
    } else if (typeof c.equals === "string") {
      hit = value === c.equals;
    } else if (typeof c.notEquals === "string") {
      hit = value !== c.notEquals;
    } else if (typeof c.contains === "string") {
      hit = value.includes(c.contains);
    } else if (typeof c.matches === "string") {
      let re: RegExp;
      try {
        re = new RegExp(c.matches);
      } catch {
        return {
          ok: false,
          error: `switch node ${nodeId}: invalid regex in case "${c.label}"`,
        };
      }
      hit = re.test(value);
    } else {
      return {
        ok: false,
        error: `switch node ${nodeId}: case "${c.label}" has no operator`,
      };
    }
    if (hit) return { ok: true, branch: c.label };
  }
  const labels = cases
    .map((c) => c.label)
    .filter((l) => typeof l === "string")
    .join(", ");
  return {
    ok: false,
    error: `switch node ${nodeId}: no case matched (cases: ${labels})`,
  };
}

/**
 * Execute a `switch` node: render its `input` template (like any node
 * input), then branch on the first matching case. The node's VALUE is the
 * rendered input string (downstream nodes see it under the switch's id);
 * `branch` is the taken case label (the runner follows the outgoing edge
 * with that label and prunes the unchosen branches).
 */
function execSwitch(
  exec: Exec,
  nodeId: string,
  def: NodeDef,
  inputs: Record<string, NodeValue>,
): NodeExecResult {
  const rendered = renderTemplate(safeString(def.input ?? ""), {
    args: exec.args,
    inputs,
    // Topological order guarantees every pruned predecessor is recorded in
    // exec.prunedNodes before this switch renders its input.
    pruned: exec.prunedNodes,
  });
  if (!rendered.ok) {
    return { ok: false, error: `switch node ${nodeId}: ${rendered.error}` };
  }
  const choice = chooseSwitchBranch(nodeId, def, rendered.text);
  if (!choice.ok) return { ok: false, error: choice.error };
  return { ok: true, value: rendered.text, branch: choice.branch };
}

interface WorkflowFileTarget {
  /** Canonical destination, with only the parent canonicalized. */
  path: string;
  /** Original parent alias, retained so replacement races can be rejected. */
  parentAlias: string;
  boundary: string;
  /** Global agent-control file or lock sidecar aliased by this destination. */
  agentControl?: string;
}

/**
 * Return the global agent-control path (if any) aliased by `path`.
 *
 * PI's agent dir is resolved by the shared little-coder settings helper:
 * `$PI_CODING_AGENT_DIR` (including `~` expansion) or `~/.pi/agent`.
 * Canonicalize the complete path, not just its parent, so both a symlinked
 * agent-dir alias and a symlinked filename/sidecar alias are protected. The
 * lexical comparisons also cover missing/dangling control files and lock
 * directories. Exact trust.json/settings.json files are protected, as are
 * every `<control>.lock` directory and all of its descendants: proper-lockfile
 * releases a lock with rmdir, so a workflow-created child would strand the
 * sidecar and make the next acquisition fail with ELOCKED. The check is
 * scope-independent: global and bundled workflows can run in an untrusted
 * project and must not bypass pi's persistent trust/settings store.
 */
function globalAgentControlPath(path: string): string | undefined {
  let agentDir: string;
  let candidateAbsolute: string;
  let candidate: { path: string };
  try {
    agentDir = getAgentDir();
    candidateAbsolute = resolve(path);
    candidate = canonicalizePath(path);
  } catch {
    return undefined;
  }
  for (const fileName of ["trust.json", "settings.json"]) {
    const control = join(agentDir, fileName);
    try {
      const controlAbsolute = resolve(control);
      if (candidateAbsolute === controlAbsolute) return control;
      const protectedPath = canonicalizePath(controlAbsolute);
      if (
        candidate.path === protectedPath.path ||
        candidate.path === controlAbsolute
      ) {
        return control;
      }
    } catch {
      // The atomic writer remains the final fail-closed check if a path
      // cannot be canonicalized.
    }

    const lock = `${control}.lock`;
    try {
      const lockAbsolute = resolve(lock);
      if (isPathWithin(lockAbsolute, candidateAbsolute)) return lock;
      const protectedLock = canonicalizePath(lockAbsolute);
      if (
        isPathWithin(protectedLock.path, candidate.path) ||
        isPathWithin(lockAbsolute, candidate.path)
      ) {
        return lock;
      }
    } catch {
      // Keep the lexical check above as the missing-path fallback; the
      // atomic writer remains the final fail-closed check for other errors.
    }
  }
  return undefined;
}

/**
 * Resolve a `write_file` action's literal path against the run's cwd.
 *
 * The final component is deliberately NOT realpath-resolved: a final
 * symlink (including a dangling one) must reach the atomic writer, which
 * rejects it rather than following it. Only the parent is canonicalized for
 * the cwd/$HOME containment check.
 */
function resolveWorkflowFileTarget(
  cwd: string,
  rawPath: string,
): WorkflowFileTarget | undefined {
  const raw = safeString(rawPath ?? "").trim();
  if (!raw) return undefined;
  const home = homedir();
  const tildeExpanded =
    raw === "~" || raw.startsWith("~/") || raw.startsWith("~\\");
  const expanded = tildeExpanded
    ? join(home, raw.slice(1).replace(/^[\\/]/, ""))
    : raw;
  const abs = resolve(isAbsolute(expanded) ? expanded : resolve(cwd, expanded));
  const boundary = tildeExpanded ? home : cwd;
  const parentAlias = dirname(abs);
  const parent = canonicalWriteParent(parentAlias, boundary);
  const realBoundary = canonicalWriteParent(boundary);
  if (!parent || !realBoundary) return undefined;
  const target = join(parent.path, basename(abs));
  // The cwd/home itself is not a file destination.
  if (target === realBoundary.path) return undefined;
  const agentControl = globalAgentControlPath(target);
  return {
    path: target,
    parentAlias,
    boundary,
    ...(agentControl ? { agentControl } : {}),
  };
}

/** Return a safe canonical destination for callers that only need a path. */
export function resolveWorkflowFilePath(
  cwd: string,
  rawPath: string,
): string | undefined {
  const target = resolveWorkflowFileTarget(cwd, rawPath);
  if (!target || target.agentControl) return undefined;
  try {
    const st = lstatSync(target.path);
    if (st.isSymbolicLink() || st.nlink > 1) return undefined;
  } catch {
    // A missing final component is the normal create-file case. The atomic
    // writer repeats this check immediately before and after rename.
  }
  return target.path;
}

/**
 * Execute an `action` node: the graph's SIDE-EFFECT primitive. One node,
 * one effect, one of three variants — `notify` (a notify carrying the
 * rendered `message`), `write_file` (write `content` to the literal `path`),
 * `plan_phase` (enter/exit plannotator's planning phase, the SAME handshake
 * the /deep-plan pipeline drives). Always synchronous work (atomicWriteText /
 * an awaited channel emit), always fire-and-forget-safe, never prompts, and
 * it NEVER throws — a failed effect is a node failure like any other, which
 * the main loop records as `failed` with the run's normal terminal handling.
 *
 * The node's VALUE is a short string (the rendered message / the written
 * path / the op), so a downstream `{{actionId}}` reference stays useful
 * without embedding whole documents in the run ledger.
 */
async function execAction(
  exec: Exec,
  nodeId: string,
  def: NodeDef,
  inputs: Record<string, NodeValue>,
  map: { item: string; index: number; count: number } | undefined,
): Promise<NodeExecResult> {
  const render = (tpl: string) =>
    renderTemplate(tpl, {
      args: exec.args,
      inputs,
      // Same map-var shape execSubagent uses ({{item}}/{{index}}/{{count}}
      // only bind on a map edge).
      mapMode: map !== undefined,
      item: map?.item,
      index: map?.index,
      count: map?.count,
      pruned: exec.prunedNodes,
    });
  // An action is the one node type whose effect is invisible in the run's
  // VALUES — so it must not happen after a stop either. The main loop's
  // top-of-iteration abort check already covers the normal case; this covers
  // an abort that lands while a map fan-out of action nodes is in flight.
  if (exec.rootController.signal.aborted)
    return { ok: false, error: "aborted (workflow stopped)" };
  const kind = def.action;

  if (kind === "notify") {
    const r = render(safeString(def.message ?? ""));
    if (!r.ok) return { ok: false, error: `action node ${nodeId}: ${r.error}` };
    // The run's own notify path: ctx.ui.notify when present, else the pi
    // events channel (same channel _shared/pipeline-progress.ts pushes to —
    // the runner's Exec has no `pi`-level notify helper of its own).
    try {
      if (typeof exec.ctx.ui?.notify === "function")
        exec.ctx.ui.notify(r.text, "info");
      else exec.pi.events.emit("notify", { message: r.text, type: "info" });
    } catch {
      /* a notification is never load-bearing for the run */
    }
    return { ok: true, value: r.text };
  }

  if (kind === "write_file") {
    const content = render(safeString(def.content ?? ""));
    if (!content.ok)
      return { ok: false, error: `action node ${nodeId}: ${content.error}` };
    const target = resolveWorkflowFileTarget(
      exec.cwd,
      safeString(def.path ?? ""),
    );
    if (!target)
      return {
        ok: false,
        error: `action node ${nodeId}: write_file path must be non-empty and stay inside the working directory (got ${JSON.stringify(def.path ?? "")})`,
      };
    if (target.agentControl) {
      return {
        ok: false,
        error: `action node ${nodeId}: write_file cannot write global agent-control path ${target.agentControl} (trust.json and settings.json are protected, including their .lock sidecar directories)`,
      };
    }
    try {
      const parent = prepareWriteParent(target.parentAlias, target.boundary);
      if (!parent) throw new Error("unsafe write_file parent");
      const destination = join(parent.path, basename(target.path));
      if (globalAgentControlPath(destination)) {
        throw new Error(
          "write_file destination is a protected global agent-control file or settings lock sidecar",
        );
      }
      // Never query or mutate the process-wide umask here. New workflow
      // artifacts use an explicit public-but-not-world-writable mode; an
      // existing regular file keeps its current permissions.
      let outputMode = WORKFLOW_WRITE_FILE_MODE;
      try {
        const previous = lstatSync(destination);
        if (
          previous.isFile() &&
          !previous.isSymbolicLink() &&
          previous.nlink === 1
        ) {
          outputMode = previous.mode & 0o777;
        }
      } catch {
        // A missing destination uses the explicit WORKFLOW_WRITE_FILE_MODE
        // policy below, independently of the process umask.
      }
      const options = pinnedWriteOptions(
        parent,
        target.boundary,
        false,
        (paths) => {
          if (
            globalAgentControlPath(paths.destination) ||
            globalAgentControlPath(destination)
          ) {
            throw new Error(
              "write_file destination changed to a protected global agent-control file or settings lock sidecar",
            );
          }
          // atomic-write invokes the guard before and after rename. The temp
          // name disappears only after the latter, when the inode is safe to
          // chmod through the anchored destination path.
          let tempExists = true;
          try {
            lstatSync(paths.tmp);
          } catch {
            tempExists = false;
          }
          if (!tempExists) {
            const written = lstatSync(paths.destination);
            if (
              !written.isFile() ||
              written.isSymbolicLink() ||
              written.nlink !== 1
            ) {
              throw new Error("write_file destination changed after rename");
            }
            // Apply the explicit mode only after the atomic writer has
            // validated the destination; existing files retain their mode.
            chmodSync(paths.destination, outputMode);
          }
          return true;
        },
      );
      writeAtomicText(destination, content.text, options);
      return { ok: true, value: destination };
    } catch (err) {
      return {
        ok: false,
        error: `action node ${nodeId}: write_file ${def.path}: ${errMessage(err)}`,
      };
    }
  }

  if (kind === "plan_phase") {
    const op = def.op === "exit" ? "exit" : "enter";
    try {
      if (op === "enter") {
        await exec.planPhase.enter();
        // Record the side effect before checking the stop signal so the
        // run's finally block still releases a phase that was entered.
        exec.planPhaseHeld = true;
      } else {
        await exec.planPhase.exit();
        exec.planPhaseHeld = false;
      }
    } catch (err) {
      return {
        ok: false,
        error: `action node ${nodeId}: plan_phase ${op}: ${errMessage(err)}`,
      };
    }
    if (exec.rootController.signal.aborted)
      return { ok: false, error: "aborted (workflow stopped)" };
    return { ok: true, value: op };
  }

  return {
    ok: false,
    error: `action node ${nodeId}: unknown action ${JSON.stringify(kind)} (expected notify | write_file | plan_phase)`,
  };
}

/**
 * Execute ONE invocation of a node (single, or one map item). `inputs` are
 * the node's NORMAL wired inputs (keyed by source node id); `map` carries the
 * map refs when this is a fan-out item.
 */
async function runNodeOnce(
  exec: Exec,
  nodeId: string,
  def: NodeDef,
  inputs: Record<string, NodeValue>,
  map: { item: string; index: number; count: number } | undefined,
): Promise<NodeExecResult> {
  switch (def.type) {
    case "subagent":
      return execSubagent(exec, nodeId, def, inputs, map);
    case "code":
      return execCode(exec, def, inputs, map);
    case "split":
      return execSplit(def, inputs);
    case "join":
      return execJoin(def, inputs);
    case "gate":
      return execGate(exec, nodeId, def, inputs);
    case "switch":
      return execSwitch(exec, nodeId, def, inputs);
    case "action":
      return execAction(exec, nodeId, def, inputs, map);
    default:
      return { ok: false, error: `unknown node type: ${def.type}` };
  }
}

/**
 * Run a node that is the TARGET of a map edge: fan the source's string[] out
 * (clamped to min(limit, maxFanOut)) with mapConcurrent, invoking the node
 * once per item and collecting the outputs in item order into a string[].
 */
async function executeMappedNode(
  exec: Exec,
  nodeId: string,
  def: NodeDef,
  mapEdge: Edge,
  normalInputs: Record<string, NodeValue>,
): Promise<NodeExecResult> {
  const sourceVal = exec.values.get(mapEdge.from);
  if (!Array.isArray(sourceVal)) {
    const actual = sourceVal === undefined ? "missing" : typeof sourceVal;
    return {
      ok: false,
      error: `map edge ${mapEdge.from} -> ${nodeId}: map source must be an array (got ${actual})`,
    };
  }
  let items: string[];
  try {
    items = new Array(sourceVal.length);
    for (let i = 0; i < sourceVal.length; i += 1) {
      if (!(i in sourceVal)) continue;
      const x: unknown = sourceVal[i];
      items[i] =
        x === null ? "null" : x === undefined ? "undefined" : safeString(x);
    }
  } catch {
    return {
      ok: false,
      error: `map edge ${mapEdge.from} -> ${nodeId}: map items cannot be converted to strings`,
    };
  }
  const hardCap = exec.settings.maxFanOut;
  const edgeLimit =
    typeof mapEdge.limit === "number" && mapEdge.limit >= 1
      ? mapEdge.limit
      : hardCap;
  const effLimit = Math.max(1, Math.min(edgeLimit, hardCap));
  items = items.slice(0, effLimit);

  if (items.length === 0) return { ok: true, value: [] };

  const count = items.length;
  const concurrency = getMaxPipelineConcurrency();
  const transcriptPaths: string[] = [];
  try {
    const outputs = await mapConcurrent(items, concurrency, async (item, i) => {
      if (exec.rootController.signal.aborted)
        throw new Error("aborted (workflow stopped)");
      const r = await runNodeOnce(exec, nodeId, def, normalInputs, {
        item,
        index: i,
        count,
      });
      if (r.transcriptPaths) transcriptPaths.push(...r.transcriptPaths);
      else if (r.transcriptPath) transcriptPaths.push(r.transcriptPath);
      if (!r.ok) throw new Error(`${nodeId}[${i}]: ${r.error}`);
      return renderValue(r.value ?? "");
    });
    if (exec.rootController.signal.aborted)
      throw new Error("aborted (workflow stopped)");
    return {
      ok: true,
      value: outputs,
      ...(transcriptPaths.length ? { transcriptPaths } : {}),
    };
  } catch (err) {
    return {
      ok: false,
      error: errMessage(err),
      ...(transcriptPaths.length ? { transcriptPaths } : {}),
    };
  }
}

// ---------------------------------------------------------------------------
// Argument resolution
// ---------------------------------------------------------------------------

function setOwnDictionaryEntry<T>(
  dictionary: Record<string, T>,
  key: string,
  value: T,
): void {
  Object.defineProperty(dictionary, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

/** Copy supplied args through a getter-safe, null-prototype dictionary. */
function normalizeProvidedArgs(
  provided: Record<string, string> | null | undefined,
): Record<string, string> {
  const out = Object.create(null) as Record<string, string>;
  if (provided === null || typeof provided !== "object") return out;
  try {
    for (const key of Object.keys(provided)) {
      const value = ownValue(provided, key);
      if (value !== undefined)
        setOwnDictionaryEntry(out, key, safeString(value));
    }
  } catch {
    // A hostile ownKeys hook still produces a usable empty argument map.
  }
  return out;
}

function resolveArgs(
  declared: Record<string, ArgDecl> | undefined,
  provided: Record<string, string>,
): { ok: true; args: Record<string, string> } | { ok: false; error: string } {
  const out = Object.create(null) as Record<string, string>;
  try {
    if (declared && typeof declared === "object") {
      for (const [name, decl] of Object.entries(declared)) {
        const supplied = hasOwn(provided, name)
          ? ownValue(provided, name)
          : undefined;
        // Null-prototype and other non-string values are converted through a
        // guarded boundary. Unconvertible values have the same absent meaning
        // as undefined/empty input instead of throwing during preflight.
        const raw =
          supplied === undefined || supplied === null
            ? undefined
            : safeString(supplied);
        const defaultValue = readProperty(decl, "default");
        const required = readProperty(decl, "required") === true;
        // An empty string is ABSENT (not a value): the declared default
        // applies, and a required arg without one is the missing-required
        // error — identical handling for `""`, `undefined`, and a missing
        // key. Optional args still resolve to "".
        if (raw === undefined || raw === "") {
          if (typeof defaultValue === "string") {
            setOwnDictionaryEntry(out, name, defaultValue);
          } else if (required) {
            return { ok: false, error: `missing required argument: ${name}` };
          } else {
            setOwnDictionaryEntry(out, name, "");
          }
        } else {
          setOwnDictionaryEntry(out, name, raw);
        }
      }
    }
    return { ok: true, args: out };
  } catch (err) {
    return { ok: false, error: errMessage(err) };
  }
}

// ---------------------------------------------------------------------------
// The runner
// ---------------------------------------------------------------------------

/**
 * Execute a workflow. NEVER rejects: all failures are notified + ledgered +
 * surfaced via the return value. See the module doc for the crash contract.
 */
export async function executeWorkflow(
  opts: ExecuteWorkflowOptions,
): Promise<WorkflowRunResult> {
  const { pi, ctx, name, doc, settings } = opts;
  const args = normalizeProvidedArgs(opts.args);
  const cwd = ctx.cwd ?? process.cwd();
  const notify = (m: string, l: "info" | "warning" | "error" = "info") => {
    try {
      ctx.ui?.notify?.(m, l);
    } catch {
      /* notifications are best-effort and must not reject the run */
    }
  };
  const runKey = opts.runKey ?? "default";

  const runId = makeRunId();
  const startedAt = new Date().toISOString();
  const dir = ensureDelegationDir(ctx.delegationDir);

  // The controller and active-run entry must exist before any preflight
  // awaits (notably the project-agent confirmation), so /workflow-stop can
  // abort even a run that has not reached its node graph yet.
  const rootController = createRootController(ctx.signal);
  const initialRunEntry = activeRuns.get(runKey) ?? {
    runs: new Map<string, ActiveRun>(),
    latest: "",
  };
  initialRunEntry.runs.set(runId, { runId, name, controller: rootController });
  initialRunEntry.latest = runId;
  activeRuns.set(runKey, initialRunEntry);

  const append = (data: RunStateEntryData): void => {
    try {
      pi.appendEntry(CUSTOM_TYPE_WORKFLOW_RUN_STATE, data);
    } catch {
      /* best-effort recording */
    }
  };
  const marker: RunState = {
    runId,
    command: "workflow",
    prompt: name,
    cwd,
    status: "running",
    startedAt,
    updatedAt: startedAt,
    commandArgs: name,
    // Until argument resolution succeeds this is the supplied input. The
    // effective (default-resolved) values replace it after preflight.
    workflowArgs: { ...args },
    ...(opts.resume ? { resumedFrom: opts.resume.fromRunId } : {}),
    nodes: {},
  };
  const writeMarker = (patch?: Partial<RunState>): void => {
    try {
      Object.assign(marker, patch, {
        runId,
        command: "workflow",
        prompt: name,
        cwd,
        updatedAt: new Date().toISOString(),
      });
      writeRunState(dir, runId, marker);
    } catch {
      /* marker writes are best-effort */
    }
  };

  let status: "ok" | "failed" | "rejected" = "failed";
  let fatalError: string | undefined;
  let resultPath: string | undefined;
  let lastNode = "start";
  let completedCount = 0;
  let execRef: Exec | undefined;
  let progressRef: PipelineProgress | undefined;
  let preflightMessage: string | undefined;
  let preflightComplete = false;
  let delegationStarted = false;
  const preflightFail = (error: string, message: string): never => {
    preflightMessage = message;
    throw new Error(error);
  };

  // The durable start pair is created before validation. Every subsequent
  // preflight failure goes through the single catch/finally below, which
  // writes the failed marker and terminal ledger entry.
  append({
    runId,
    command: "workflow",
    phase: "start",
    status: "running",
    label: name,
    commandArgs: name,
    cwd,
    startedAt,
  });
  writeMarker();

  try {
    // Shared validator (single source of truth with the editor + server).
    const validation = validateWorkflow(doc, { maxFanOut: settings.maxFanOut });
    if (!validation.ok) {
      const error = validation.errors.join("; ");
      return preflightFail(error, `Workflow "${name}" is invalid: ${error}`);
    }
    const wf = validation.workflow as unknown as WorkflowDoc;
    // NB: `validation.workflow` is the DESUGARED copy — every `if` node is an
    // ordinary two-label `switch` here (see desugarIf in _shared/workflow-def),
    // which is why the switch-specific runner machinery (branch pruning, map
    // suppression, seed re-derivation) needs no `if` branch of its own.

    // Delegation gate (the SAME gate the pipelines apply).
    const depth = opts.depthOverride ?? resolveDelegationDepthConfig(pi);
    if (!depth.canUseSubagentTool) {
      return preflightFail(
        "delegation disabled",
        "Workflow subagents are disabled (delegation depth limit reached).",
      );
    }
    const subagentLevel = opts.subagentLevelOverride ?? getSubagentLevel();
    if (subagentLevel === "off") {
      return preflightFail(
        "subagents off",
        "Subagents are turned off in settings (subagent_level: off).",
      );
    }

    // Resolve the agents referenced by subagent nodes.
    const agentNames = new Set<string>();
    for (const def of Object.values(wf.nodes)) {
      if (def.type === "subagent" && typeof def.agent === "string")
        agentNames.add(def.agent);
    }
    const catalog = opts.agentCatalogOverride ?? discoverAgentCatalog(cwd);
    const byName = new Map(catalog.map((a) => [a.name, a]));
    const missing = [...agentNames].filter((n) => !byName.has(n));
    const agents = applySubagentOverrides(
      [...agentNames]
        .map((n) => byName.get(n))
        .filter((a): a is AgentConfig => a !== undefined),
    );
    if (missing.length > 0) {
      return preflightFail(
        `unknown agent(s): ${missing.join(", ")}`,
        `Workflow "${name}" references unknown agent(s): ${missing.join(", ")}`,
      );
    }

    // Project-agent trust gate (the SAME trust the subagent tool's flow
    // applies): the catalog widens to project-scope agents, so a run that
    // references one must come from a trusted repository. The dir is derived
    // from the catalog (projectAgentsDirFor — identical to the
    // discovery-derived dir the tool's flow trusts), so a grant made through
    // the subagent tool satisfies this gate without re-prompting. One
    // confirm per run; the choice is persisted on approve.
    const projectAgentNames = [...agentNames].filter(
      (n) => byName.get(n)?.source === "project",
    );
    if (projectAgentNames.length > 0) {
      const projectAgentsDir = projectAgentsDirFor(catalog);
      if (projectAgentsDir === null) {
        // Defensive: referenced project agents imply the catalog has one, so
        // its dir is derivable — but a null here is still fail-closed.
        const message = `Project agent(s) ${projectAgentNames.join(", ")} are not trusted (source: (unknown)) — approve the project-agent trust prompt in an interactive session (the choice is saved) and re-run.`;
        return preflightFail(message, message);
      }
      if (!areProjectAgentsTrusted(readSettings(), projectAgentsDir)) {
        const awayMode = getAwayModeForContext(ctx);
        if (awayMode !== null) {
          const message = awayDangerousNote({ mode: awayMode });
          return preflightFail(message, message);
        }
        const confirm = ctx.ui?.confirm;
        const approved =
          typeof confirm === "function"
            ? await awaitTrustConfirmation(
                confirm,
                "Trust project-local agents?",
                `Agents: ${projectAgentNames.join(", ")}\nSource: ${projectAgentsDir}\n\nProject agents are repo-controlled. Only continue for trusted repositories. This choice will be saved.`,
                rootController.signal,
              )
            : false;
        if (rootController.signal.aborted)
          throw new Error("aborted (workflow stopped)");
        if (!approved) {
          const message = `Project agent(s) ${projectAgentNames.join(", ")} are not trusted (source: ${projectAgentsDir}) — approve the project-agent trust prompt in an interactive session (the choice is saved) and re-run.`;
          return preflightFail(message, message);
        }
        await trustProjectAgents(projectAgentsDir);
        if (rootController.signal.aborted)
          throw new Error("aborted (workflow stopped)");
      }
    }

    // Resolve the run arguments.
    const resolvedArgs = resolveArgs(wf.args, args);
    if (!resolvedArgs.ok) {
      return preflightFail(
        resolvedArgs.error,
        `Workflow "${name}": ${resolvedArgs.error}`,
      );
    }

    // Graph structure + topological order.
    const nodeIds = Object.keys(wf.nodes);
    const edges = Array.isArray(wf.edges) ? wf.edges : [];
    const incoming = buildIncoming(edges, nodeIds);
    const outgoing = buildOutgoing(edges, nodeIds);
    const order = topoOrder(nodeIds, outgoing);
    if (!order) {
      return preflightFail(
        "cycle detected",
        `Workflow "${name}" contains a cycle.`,
      );
    }

    // Persist the EFFECTIVE run args (declared defaults applied) for resume.
    writeMarker({ workflowArgs: resolvedArgs.args });
    status = "ok";
    preflightComplete = true;
    // Timing starts only after every preflight gate (including cycle
    // validation) has passed. The finally below emits the matching end on
    // every subsequent terminal path.
    emitDelegationStart(pi, runId, "workflow", "workflow", name);
    delegationStarted = true;

    const progress = createPipelineProgress({ ui: ctx.ui }, name, order);
    progressRef = progress;

    /**
     * Record one node's progress transition in the run-state marker (the
     * web dashboard polls state.json ~1/s and renders the node rows from
     * `nodes`). Status transitions stay one per node; transcript-path
     * observations are additive/idempotent so live links appear without
     * another status transition.
     */
    const nodeStates = Object.create(null) as Record<
      string,
      WorkflowNodeRunState
    >;
    // A resume reuses completed nodes without spawning them again. Carry
    // their old sidecar pointers into the new run marker so those rows remain
    // clickable instead of becoming permanent “transcript unavailable” rows.
    const resumedNodeTranscripts = new Map<string, string[]>();
    if (dir && opts.resume?.fromRunId) {
      try {
        const previous = readRunState(dir, opts.resume.fromRunId);
        for (const [id, node] of Object.entries(previous?.nodes ?? {})) {
          const nodeData = node as WorkflowNodeRunState & {
            transcriptPath?: string;
          };
          const paths =
            nodeData.transcriptPaths ??
            (nodeData.transcriptPath ? [nodeData.transcriptPath] : undefined);
          if (Array.isArray(paths))
            resumedNodeTranscripts.set(
              id,
              paths.filter(
                (path): path is string => typeof path === "string" && !!path,
              ),
            );
        }
      } catch {
        // Resume output reuse remains authoritative even if an old marker is
        // malformed; transcript links are an additive convenience.
      }
    }
    const mergedTranscriptPaths = (
      id: string,
      paths: string[] | undefined,
    ): string[] | undefined => {
      const previous =
        nodeStates[id]?.transcriptPaths ??
        (nodeStates[id]?.transcriptPath ? [nodeStates[id].transcriptPath] : []);
      const merged = [...previous];
      for (const path of paths ?? []) {
        if (typeof path === "string" && path && !merged.includes(path))
          merged.push(path);
      }
      return merged.length ? merged : undefined;
    };
    const bumpNode = (
      id: string,
      status: WorkflowNodeRunState["status"],
      error?: string,
      transcriptPaths?: string[],
    ): void => {
      const previous = nodeStates[id];
      const next: WorkflowNodeRunState = {
        ...previous,
        status,
        at: new Date().toISOString(),
        ...(error ? { error: error.slice(0, 300) } : {}),
      };
      if (!error) delete next.error;
      const paths = mergedTranscriptPaths(id, transcriptPaths);
      if (paths) {
        next.transcriptPaths = paths;
        next.transcriptPath = paths.at(-1);
      } else {
        delete next.transcriptPaths;
        delete next.transcriptPath;
      }
      setOwnDictionaryEntry(nodeStates, id, next);
      writeMarker({ nodes: { ...nodeStates } });
    };
    // execSubagent calls this as soon as it chooses a sidecar, before the
    // child has produced its first entry. The dashboard can therefore open
    // a live transcript while the node is still running; later result paths
    // (including transient retry suffixes) are merged rather than replacing
    // earlier attempts.
    const recordTranscriptPaths = (id: string, paths: string[]): void => {
      const previous = nodeStates[id];
      const merged = mergedTranscriptPaths(id, paths);
      if (!merged) return;
      setOwnDictionaryEntry(nodeStates, id, {
        ...(previous ?? { status: "running" as const }),
        transcriptPaths: merged,
        transcriptPath: merged.at(-1),
      });
      writeMarker({ nodes: { ...nodeStates } });
    };

    const exec: Exec = {
      pi,
      ctx,
      cwd,
      name,
      runId,
      delegationDir: dir,
      recordTranscriptPaths,
      settings,
      args: resolvedArgs.args,
      depth,
      agents: new Map(agents.map((a) => [a.name, a])),
      rootController,
      values: new Map(),
      prunedNodes: new Set(),
      incoming,
      subagentExecutions: 0,
      progress,
      runAgentFn: opts.runAgentFn ?? runAgent,
      planPhase: createPlannotatorPlanPhase(pi, "workflow"),
      planPhaseHeld: false,
    };
    execRef = exec;

    // Branch pruning (switch nodes): an incoming edge is ACTIVE when its
    // source ran (or was seeded) THIS run and — for switch sources — the edge
    // carries the label of the branch the switch chose. A node with no active
    // inputs is pruned (it lives on an unchosen branch) and never runs.
    const chosenBranch = new Map<string, string>();
    const ranNodes = new Set<string>();

    for (const nodeId of order) {
      if (rootController.signal.aborted) {
        status = "failed";
        fatalError = "aborted (workflow stopped)";
        break;
      }
      const def = wf.nodes[nodeId];
      const inEdges = incoming.get(nodeId) ?? [];
      const activeIn = inEdges.filter((e) => {
        if (!ranNodes.has(e.from)) return false;
        const src = wf.nodes[e.from];
        return src?.type !== "switch" || e.label === chosenBranch.get(e.from);
      });
      if (activeIn.length === 0 && inEdges.length > 0) {
        // Pruned by an upstream switch — no spawn, no gate prompt, no node
        // ledger entry (the marker shows the node as "skipped"). Source
        // nodes (no incoming edges) are always active.
        //
        // This skip point is the ONLY place nodes are pruned, so recording
        // it here makes exec.prunedNodes complete for every downstream
        // render — a resumed run included (resume seeds always join
        // ranNodes; a seeded switch re-derives its branch before its
        // downstream nodes are processed, and a seed is never pruned).
        exec.prunedNodes.add(nodeId);
        bumpNode(nodeId, "skipped");
        continue;
      }
      lastNode = nodeId;

      // Resume seed: a node that completed in the ORIGINAL run with a
      // persisted output is reused as-is — subagents are not re-spawned and
      // an approved gate is never re-prompted. A seeded switch re-derives
      // its branch deterministically from the seeded value; when the
      // (edited) doc no longer agrees, the node re-runs instead.
      const seed = opts.resume?.seedValues.get(nodeId);
      if (seed !== undefined) {
        let seedUsable = true;
        if (def.type === "switch") {
          const choice = chooseSwitchBranch(nodeId, def, String(seed));
          if (!choice.ok) {
            seedUsable = false;
          } else {
            chosenBranch.set(nodeId, choice.branch);
          }
        }
        if (seedUsable) {
          exec.values.set(nodeId, seed);
          ranNodes.add(nodeId);
          completedCount += 1;
          progress.start(nodeId);
          progress.finish(nodeId, true);
          const resumedPaths = resumedNodeTranscripts.get(nodeId);
          bumpNode(nodeId, "ok", undefined, resumedPaths);
          // Persist the seeded output (JSON: string or string[]) so a
          // second-level resume can reuse it the same way.
          writePhaseOutput(dir, runId, nodeId, JSON.stringify(seed));
          append({
            runId,
            command: "workflow",
            phase: nodeId,
            status: "ok",
            ...(resumedPaths?.length
              ? {
                  transcriptPath: resumedPaths.at(-1),
                  transcriptPaths: resumedPaths,
                }
              : {}),
            cwd,
            at: new Date().toISOString(),
          });
          continue;
        }
      }

      const mapEdge =
        def.type === "gate" || def.type === "switch"
          ? undefined
          : activeIn.find((e) => e.kind === "map");
      const normalInputs = Object.create(null) as Record<string, NodeValue>;
      for (const e of activeIn)
        if (e.kind !== "map")
          setOwnDictionaryEntry(
            normalInputs,
            e.from,
            exec.values.get(e.from) ?? "",
          );

      progress.start(nodeId);
      bumpNode(nodeId, "running");
      append({
        runId,
        command: "workflow",
        phase: nodeId,
        status: "running",
        cwd,
        at: new Date().toISOString(),
      });

      const result: NodeExecResult = mapEdge
        ? await executeMappedNode(exec, nodeId, def, mapEdge, normalInputs)
        : await runNodeOnce(exec, nodeId, def, normalInputs, undefined);

      // A stop can land while the node is awaiting work (including the last
      // item of a map fan-out). Do not record that node or the run as ok.
      if (rootController.signal.aborted) {
        status = "failed";
        fatalError = "aborted (workflow stopped)";
        progress.finish(nodeId, false, fatalError);
        bumpNode(nodeId, "failed", fatalError, result?.transcriptPaths);
        append({
          runId,
          command: "workflow",
          phase: nodeId,
          status: "failed",
          error: fatalError,
          ...(result?.transcriptPaths?.length
            ? {
                transcriptPath: result.transcriptPaths.at(-1),
                transcriptPaths: result.transcriptPaths,
              }
            : {}),
          cwd,
          at: new Date().toISOString(),
        });
        break;
      }

      if (!result.ok) {
        status = "failed";
        fatalError = result.error;
        progress.finish(nodeId, false, result.error);
        bumpNode(nodeId, "failed", result.error, result.transcriptPaths);
        append({
          runId,
          command: "workflow",
          phase: nodeId,
          status: "failed",
          error: result.error,
          ...(result.transcriptPaths?.length
            ? {
                transcriptPath: result.transcriptPaths.at(-1),
                transcriptPaths: result.transcriptPaths,
              }
            : {}),
          cwd,
          at: new Date().toISOString(),
        });
        break;
      }

      exec.values.set(nodeId, result.value as NodeValue);
      ranNodes.add(nodeId);
      completedCount += 1;
      if (def.type === "switch") {
        chosenBranch.set(nodeId, result.branch ?? "");
      }
      progress.finish(nodeId, true);
      bumpNode(nodeId, "ok", undefined, result.transcriptPaths);
      append({
        runId,
        command: "workflow",
        phase: nodeId,
        status: "ok",
        ...(result.transcriptPaths?.length
          ? {
              transcriptPath: result.transcriptPaths.at(-1),
              transcriptPaths: result.transcriptPaths,
            }
          : {}),
        cwd,
        at: new Date().toISOString(),
      });
      // Persist the node output (JSON: string or string[]) — the input a
      // /workflow-resume reuses instead of re-running this node.
      writePhaseOutput(dir, runId, nodeId, JSON.stringify(result.value));

      // Gate rejection: the node completed (its value is already recorded), but the
      // run terminates here as the terminal `rejected` state.
      if (result.rejected) {
        if (rootController.signal.aborted) {
          // Stopped while the gate prompt was open — report the stop outcome,
          // not a rejection (consistent with the top-of-loop abort check).
          status = "failed";
          fatalError = "aborted (workflow stopped)";
        } else {
          status = "rejected";
          bumpNode(nodeId, "rejected");
        }
        break;
      }
    }

    // On success, persist the result file (all terminal node outputs that
    // actually ran — pruned branches are absent).
    if (status === "ok" && dir) {
      const terminal = nodeIds.filter(
        (id) => (outgoing.get(id) ?? []).length === 0 && ranNodes.has(id),
      );
      const sections = terminal
        .map((id) => `## ${id}\n\n${renderValue(exec.values.get(id) ?? "")}`)
        .join("\n\n");
      const md = [
        `# Workflow result: ${name}`,
        "",
        `run: ${runId}`,
        ...(opts.resume ? [`resumed from: ${opts.resume.fromRunId}`] : []),
        `started: ${startedAt}`,
        "",
        sections,
        "",
      ].join("\n");
      try {
        const runDirectory = resolveRunDirectoryByRunId(dir, runId);
        if (runDirectory) {
          writeDelegationRunText(dir, runDirectory, "result.md", md);
          resultPath = join(runDirectory, "result.md");
        }
      } catch {
        /* best-effort persistence */
      }
    }
  } catch (err) {
    status = "failed";
    const aborted = rootController.signal.aborted;
    fatalError = aborted ? "aborted (workflow stopped)" : errMessage(err);
    if (!preflightComplete) {
      if (aborted) preflightMessage = undefined;
      else if (!preflightMessage)
        preflightMessage = `Workflow "${name}" failed during preflight: ${fatalError}`;
    }
  } finally {
    // Remove ONLY this runId (a concurrent run in the same session shares
    // the runKey and must keep its entry); drop the outer key once the
    // session's last run ends.
    const runEntry = activeRuns.get(runKey);
    if (runEntry) {
      runEntry.runs.delete(runId);
      if (runEntry.latest === runId) runEntry.latest = newestRun(runEntry);
      if (runEntry.runs.size === 0) activeRuns.delete(runKey);
    }
    try {
      progressRef?.dispose();
    } catch {
      /* progress cleanup is best-effort */
    }
    // A `plan_phase` node may have ENTERED plannotator's planning phase and
    // the run may have ended without the matching exit (failure, abort, or a
    // doc that simply never exits it). Same discipline as the pipelines'
    // failure paths; only while the run still HOLDS the phase, so a clean
    // doc is not exited twice. Gated on entered() as well: the fallback-
    // timeout path means plannotator is not active and has nothing to exit.
    try {
      if (execRef?.planPhaseHeld && execRef.planPhase.entered())
        await execRef.planPhase.exit();
    } catch {
      /* best-effort release */
    }
    const finishedAt = new Date().toISOString();
    append({
      runId,
      command: "workflow",
      phase: "end",
      status,
      error: fatalError,
      cwd,
      startedAt,
      finishedAt,
      at: finishedAt,
    });
    writeMarker({
      status,
      error: fatalError,
      finishedAt,
      phase: lastNode,
    });
    // The run reached its terminal state → release the time-tracking
    // extension's timer (the start signal went out after preflight).
    if (delegationStarted) emitDelegationEnd(pi, runId, "workflow");

    const resumeHint =
      status === "failed" && dir && completedCount > 0
        ? ` Resume where it left off: /workflow-resume ${runId} (reuses the ${completedCount} completed node${completedCount === 1 ? "" : "s"}).`
        : "";
    const summary =
      preflightMessage ??
      (status === "ok"
        ? `Workflow "${name}" finished (run ${runId}).${resultPath ? ` Result: ${resultPath}` : ""}`
        : status === "rejected"
          ? `Workflow "${name}" was rejected at a gate (run ${runId}).`
          : `Workflow "${name}" failed at ${lastNode}: ${fatalError ?? "unknown error"} (run ${runId}).${resumeHint}`);
    notify(summary, status === "ok" ? "info" : "error");
  }

  return { ok: status === "ok", status, runId, resultPath, error: fatalError };
}
