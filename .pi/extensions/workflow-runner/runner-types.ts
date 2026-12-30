/** Shared internal types for the workflow runner's composition root and leaves. */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type {
  AgentConfig,
  DelegationDepthConfig,
  RunAgentOptions,
  SingleResult,
} from "../_shared/delegation/api.js";
import type { PipelineProgress } from "../_shared/pipeline-progress.js";
import type { Edge } from "./runner-graph.js";
import type { NodeValue } from "./runner-utils.js";

export interface ArgDecl {
  type?: string;
  required?: boolean;
  default?: string;
  /** Per-arg description (validator + web run-args form label; optional). */
  description?: string;
}

export interface NodeDef {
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

export interface WorkflowDoc {
  name: string;
  description?: string;
  version?: number;
  args?: Record<string, ArgDecl>;
  nodes: Record<string, NodeDef>;
  edges: Edge[];
}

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

/** Per-run execution state shared by the runner and node/action leaves. */
export interface Exec {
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
   * renders as an empty string. Every prompt render reads this set.
   */
  prunedNodes: Set<string>;
  incoming: Map<string, Edge[]>;
  subagentExecutions: number;
  progress: PipelineProgress;
  runAgentFn: (opts: RunAgentOptions) => Promise<SingleResult>;
  /** The run's shared plannotator plan-mode handle. */
  planPhase: {
    enter: () => Promise<void>;
    exit: () => Promise<void>;
    entered: () => boolean;
    markFailed: () => void;
  };
  /** True while the run holds plannotator's planning phase. */
  planPhaseHeld: boolean;
}

export interface NodeExecResult {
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
