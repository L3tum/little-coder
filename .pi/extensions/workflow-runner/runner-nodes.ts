/** Workflow DAG node executors: subagent, code, pure, gate, switch, and map fan-out. */

import { join } from "node:path";
import { phaseFilePart, safeFilePart } from "../_shared/delegation-log.js";
import {
  getMaxPipelineConcurrency,
  makeFailureResult,
  mapConcurrent,
  toPhaseOutcome,
  type AgentConfig,
} from "../_shared/delegation/api.js";
import { emitDelegationWait } from "../_shared/delegation-timing.ts";
import { activityLine } from "../_shared/pipeline-progress.js";
import {
  truncateForThreading,
  untrustedDataFresh,
} from "../_shared/threading.js";
import {
  joinValue,
  renderTemplate,
  splitValue,
} from "../_shared/workflow-def.mjs";
import { execAction } from "./runner-actions.js";
import { execCode } from "./runner-code-node.js";
import { renderFencedTask } from "./runner-fencing.js";
import type { Edge } from "./runner-graph.js";
import type { Exec, NodeDef, NodeExecResult } from "./runner-types.js";
import {
  errMessage,
  hasOwn,
  joinNodeValue,
  ownValue,
  renderValue,
  safeString,
  type NodeValue,
} from "./runner-utils.js";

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
export function chooseSwitchBranch(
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

/**
 * Execute ONE invocation of a node (single, or one map item). `inputs` are
 * the node's NORMAL wired inputs (keyed by source node id); `map` carries the
 * map refs when this is a fan-out item.
 */
export async function runNodeOnce(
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
export async function executeMappedNode(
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
