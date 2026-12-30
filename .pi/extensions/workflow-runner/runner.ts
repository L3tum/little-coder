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
import { join } from "node:path";
import {
  CUSTOM_TYPE_WORKFLOW_RUN_STATE,
  ensureDelegationDir,
  makeRunId,
  readRunState,
  resolveRunDirectoryByRunId,
  writePhaseOutput,
  writeRunState,
  type RunState,
  type RunStateEntryData,
  type WorkflowNodeRunState,
} from "../_shared/delegation-log.js";
import { writeDelegationRunText } from "../_shared/delegation-log-layout.ts";
import {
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
  getSubagentLevel,
  projectAgentsDirFor,
  readSettings,
  resolveDelegationDepthConfig,
  runAgent,
  trustProjectAgents,
  type AgentConfig,
  type DelegationDepthConfig,
  type RunAgentOptions,
  type SingleResult,
  type SubagentLevel,
} from "../_shared/delegation/api.js";
import { validateWorkflow } from "../_shared/workflow-def.mjs";
// Timing signals for the time-tracking extension (invoiceninja): a workflow
// run works in subagent children while the parent sits in its command
// handler — no agent run fires there, so the parent's task timer is driven
// by these events instead (see _shared/delegation-timing.ts).
import {
  emitDelegationEnd,
  emitDelegationStart,
} from "../_shared/delegation-timing.ts";
import { addActiveRun, removeActiveRun } from "./runner-active.js";
export { getActiveRun, stopWorkflowRun } from "./runner-active.js";
export type { ActiveRun } from "./runner-active.js";
import { buildIncoming, buildOutgoing, topoOrder } from "./runner-graph.js";
import {
  chooseSwitchBranch,
  executeMappedNode,
  runNodeOnce,
} from "./runner-nodes.js";
import type {
  ArgDecl,
  Exec,
  NodeExecResult,
  WorkflowDoc,
  WorkflowRunCtx,
  WorkflowRunSettings,
} from "./runner-types.js";
export { resolveWorkflowFilePath } from "./runner-actions.js";
import {
  errMessage,
  hasOwn,
  ownValue,
  readProperty,
  renderValue,
  safeString,
  type NodeValue,
} from "./runner-utils.js";
import {
  awayDangerousNote,
  getAwayModeForContext,
} from "../_shared/away-state.mjs";

// ---------------------------------------------------------------------------
// Public option / result types
// ---------------------------------------------------------------------------

export type { WorkflowRunCtx, WorkflowRunSettings } from "./runner-types.js";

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
  addActiveRun(runKey, runId, name, rootController);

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
    removeActiveRun(runKey, runId);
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
