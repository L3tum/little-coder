/**
 * Shared workflow run/settings plumbing — extracted from index.ts so the
 * TUI editor (workflow-editor.ts) can import it without creating an
 * index.ts ⇄ workflow-editor.ts import cycle: the editor calls these at
 * run/open time, and index.ts only needs them to wire commands. Also
 * hosts the untrusted-project trust POLICY LAYER (visibleWorkflows /
 * assertWorkflowActionable) — the single home for the fail-closed rules.
 *
 * The final import graph (no cycle):
 *   index.ts            → workflow-editor.js + workflow-gates.js
 *   workflow-editor.ts  → workflow-gates.js + runner.js + model
 *   workflow-gates.ts   → runner.js + _shared only
 */

import {
  type ExtensionAPI,
  type ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { sessionDelegationDir } from "../_shared/delegation-log.js";
import {
  DEFAULT_CODE_NODE_TIMEOUT_MS,
  DEFAULT_MAX_FAN_OUT,
  DEFAULT_MAX_SUBAGENTS_PER_RUN,
  listWorkflows,
  loadWorkflowWithScope,
  parseWorkflowArgs,
  workflowScope,
  workflowsDirs,
} from "../_shared/workflow-def.mjs";
import {
  resolveKey,
  resolveLittleCoderSettings,
} from "../_shared/little-coder-settings.mjs";
import { isProjectTrustedFailClosed } from "../_shared/project-trust.mjs";
import {
  executeWorkflow,
  type ExecuteWorkflowOptions,
  type WorkflowRunCtx,
  type WorkflowRunResult,
  type WorkflowRunSettings,
} from "./runner.js";

/** Coerce a settings value to a positive int, falling back when invalid. */
function asPositiveInt(v: unknown, fallback: number): number {
  if (typeof v === "number" && Number.isFinite(v) && v >= 1)
    return Math.trunc(v);
  if (typeof v === "string") {
    const n = Number.parseInt(v, 10);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return fallback;
}

/**
 * Read the `little_coder.workflows.*` caps with the shared trust-gated
 * precedence (an untrusted repo cannot raise the fan-out/subagent caps).
 * Falls back to the workflow-def defaults on any read failure.
 */
export function resolveWorkflowSettings(cwd: string): WorkflowRunSettings {
  const fallback: WorkflowRunSettings = {
    maxFanOut: DEFAULT_MAX_FAN_OUT,
    maxSubagentsPerRun: DEFAULT_MAX_SUBAGENTS_PER_RUN,
    codeNodeTimeoutMs: DEFAULT_CODE_NODE_TIMEOUT_MS,
  };
  try {
    const r = resolveLittleCoderSettings(cwd);
    const trusted = isProjectTrustedFailClosed(cwd, r.defaultProjectTrust);
    const workflows = (resolveKey(r, "workflows", trusted) ?? {}) as Record<
      string,
      unknown
    >;
    return {
      maxFanOut: asPositiveInt(workflows.maxFanOut, fallback.maxFanOut),
      maxSubagentsPerRun: asPositiveInt(
        workflows.maxSubagentsPerRun,
        fallback.maxSubagentsPerRun,
      ),
      codeNodeTimeoutMs: asPositiveInt(
        workflows.codeNodeTimeoutMs,
        fallback.codeNodeTimeoutMs,
      ),
    };
  } catch {
    return fallback;
  }
}

/**
 * Fail-closed project trust decision for project-scope workflows: a
 * project's workflow defs run code the repo wrote, so an UNTRUSTED
 * project's project workflows never run. The stored trust.json decision
 * comes first (pi-exact), then the global defaultProjectTrust (see
 * isProjectTrustedFailClosed). Any read failure fails closed.
 */
export function projectWorkflowsTrusted(cwd: string): boolean {
  try {
    const { defaultProjectTrust } = resolveLittleCoderSettings(cwd);
    return isProjectTrustedFailClosed(cwd, defaultProjectTrust);
  } catch {
    return false; // fail closed
  }
}

// ===========================================================================
// Untrusted-project trust policy — the single layer
// ===========================================================================
//
// The fail-closed policy for what an UNTRUSTED project may do with
// workflows. Every surface — the /workflows listing, /workflow-edit
// completions and named open, the TUI editor (pick list, save, duplicate,
// delete, run), /workflow, /workflow-resume, the workflow-as-tool execute,
// load-time binding registration — consults these functions instead of
// re-deriving trust itself.
//
// Rules (all fail-closed; the trust decision comes from
// projectWorkflowsTrusted, whose read failures fail closed):
//
//   VISIBLE / OPEN           global + bundled: always · project: only when trusted
//   DELETE                   global + bundled: trust-allowed; bundled storage
//                            is read-only and returns not-found
//   RUN                      use the RESOLVED scope (project → global → bundled,
//                            with malformed-file fallthrough); project/null is
//                            refused when the project is untrusted
//   SAVE / DUPLICATE         never — an untrusted project writes no defs
//                            (the editor saves to project scope even for
//                            an opened global)
//
// DELETE of a user-GLOBAL workflow is intentionally NOT gated by project
// trust (two explicit keystrokes — selection + confirmation — and it only
// touches the user's own global scope; see docs/workflows.md, Security
// model).

export type WorkflowScope = "project" | "global" | "bundled";
export type WorkflowAction = "open" | "run" | "save" | "duplicate" | "delete";

/** A workflow listing entry (name + storage scope). */
export interface WorkflowListingEntry {
  name: string;
  scope: WorkflowScope;
}

/** Thrown when the trust policy refuses an action. `message` is the
 *  user-facing refusal (one wording per action); the surfacing call site
 *  already knows how to display it (notify / editor status line / tool
 *  error). */
export class WorkflowTrustError extends Error {
  constructor(workflow: string, action: WorkflowAction) {
    super(workflowTrustRefusal(workflow, action));
    this.name = "WorkflowTrustError";
  }
}

/**
 * The single trust-policy decision for one action on one workflow. Fails
 * closed: an untrusted project passes only the rules in the section
 * header.
 *
 * The rule itself lives in canWorkflowActionCore (the single home for the
 * fail-closed rules). Run accepts either the resolved scope (preferred by
 * callers that already loaded the document) or the legacy three-argument
 * form, which resolves the scope here. The fallback disk check is only for
 * an unloadable name: it distinguishes an absent workflow (still a clean
 * not-found path) from a malformed project-only file (fail closed).
 */
function canWorkflowActionCore(
  cwd: string,
  name: string,
  scope: WorkflowScope | "run",
  action?: WorkflowAction,
): boolean {
  const isRun = scope === "run" || action === "run";
  const resolvedScope = scope === "run" ? undefined : scope;
  const effectiveAction = isRun ? "run" : action;
  const trusted = projectWorkflowsTrusted(cwd);
  if (trusted) return true;
  if (isRun) {
    // Resolution, not project-file presence, is authoritative whenever a
    // loadable project/global/bundled document exists. A malformed project
    // file therefore falls through to a valid global/bundled file just as
    // loadWorkflow does.
    // Keep the legacy disk-error seam even when resolution later finds a
    // fallback document; unexpected I/O errors must not become a refusal.
    const dirs = resolvedScope ? null : workflowsDirs(cwd);
    const scope = resolvedScope ?? workflowScope(cwd, name);
    if (scope !== null) return scope === "global" || scope === "bundled";
    // No loadable document: preserve the historical missing-name behavior,
    // but fail closed for a malformed project-only file.
    return !existsSync(join(dirs!.project, `${name}.json`));
  }
  if (effectiveAction === "open" || effectiveAction === "delete") {
    return isWorkflowVisible(trusted, resolvedScope as WorkflowScope);
  }
  // "save" / "duplicate" — and, unreachable through the overloads, a
  // missing action — are refused by an untrusted project: fail-closed.
  return false;
}

export function canWorkflowAction(
  cwd: string,
  name: string,
  scope: WorkflowScope,
  action: Exclude<WorkflowAction, "run">,
): boolean;
export function canWorkflowAction(
  cwd: string,
  name: string,
  scope: WorkflowScope,
  action: "run",
): boolean;
export function canWorkflowAction(
  cwd: string,
  name: string,
  action: "run",
): boolean;
export function canWorkflowAction(
  cwd: string,
  name: string,
  scopeOrAction: WorkflowScope | "run",
  action?: WorkflowAction,
): boolean {
  return canWorkflowActionCore(cwd, name, scopeOrAction, action);
}

/**
 * Enforce the trust policy for `action` on `name` in `cwd`. Throws
 * WorkflowTrustError (the user-facing refusal as `message`) when the
 * policy refuses. The single enforcement point for
 * open/save/duplicate/delete/run — call sites surface `e.message`
 * through their existing channel and nothing else.
 */
export function assertWorkflowActionable(
  cwd: string,
  name: string,
  scope: WorkflowScope,
  action: Exclude<WorkflowAction, "run">,
): void;
export function assertWorkflowActionable(
  cwd: string,
  name: string,
  scope: WorkflowScope,
  action: "run",
): void;
export function assertWorkflowActionable(
  cwd: string,
  name: string,
  action: "run",
): void;
export function assertWorkflowActionable(
  cwd: string,
  name: string,
  scopeOrAction: WorkflowScope | "run",
  action?: WorkflowAction,
): void {
  if (!canWorkflowActionCore(cwd, name, scopeOrAction, action)) {
    const isRun = scopeOrAction === "run" || action === "run";
    throw new WorkflowTrustError(
      name,
      isRun ? "run" : (action as Exclude<WorkflowAction, "run">),
    );
  }
}

/**
 * The trust gate for one action, surfaced as a message: null when the
 * action is allowed, the user-facing refusal string when the policy
 * refuses it. Non-trust errors (unexpected — e.g. a throwing disk
 * check) are rethrown, never swallowed. Call sites keep their own
 * surfacing channel (notify / editor status line / tool error result).
 * Overload shape mirrors canWorkflowAction: run accepts either an already
 * resolved scope or the legacy three-argument form.
 */
export function workflowGateRefusal(
  cwd: string,
  name: string,
  scope: WorkflowScope,
  action: Exclude<WorkflowAction, "run">,
): string | null;
export function workflowGateRefusal(
  cwd: string,
  name: string,
  scope: WorkflowScope,
  action: "run",
): string | null;
export function workflowGateRefusal(
  cwd: string,
  name: string,
  action: "run",
): string | null;
export function workflowGateRefusal(
  cwd: string,
  name: string,
  scopeOrAction: WorkflowScope | "run",
  action?: WorkflowAction,
): string | null {
  try {
    // Narrow before dispatching so each overload is called with its own
    // exact shape (the union argument would match neither).
    if (scopeOrAction === "run") {
      assertWorkflowActionable(cwd, name, "run");
    } else if (action === "run") {
      assertWorkflowActionable(cwd, name, scopeOrAction, "run");
    } else {
      assertWorkflowActionable(
        cwd,
        name,
        scopeOrAction,
        action as Exclude<WorkflowAction, "run">,
      );
    }
    return null;
  } catch (e) {
    if (e instanceof WorkflowTrustError) return e.message;
    throw e;
  }
}

/** Pure visibility rule (no disk read): is a workflow of `scope`
 *  visible/listable when the project's trust state is `trusted`? Surfaces
 *  that already hold the trust decision (the TUI editor memoizes it per
 *  frame) use this with their memoized value; one-shot surfaces use
 *  visibleWorkflows. */
export function isWorkflowVisible(
  trusted: boolean,
  scope: WorkflowScope,
): boolean {
  // Global user files and package-bundled files are trusted independently
  // of the current project. Only project-authored definitions are gated.
  return scope === "global" || scope === "bundled" || trusted;
}

/** The trust-filtered view of the workflow listing in `cwd`. */
export interface VisibleWorkflows {
  /** The workflows visible/listable in `cwd` under the trust policy
   *  (global + bundled always, project-scope only when trusted). */
  visible: WorkflowListingEntry[];
  /** How many project-scope entries the policy hid (0 when trusted) —
   *  feeds the "/trust to enable" note. */
  hiddenProjectCount: number;
}

/**
 * The single source of truth for "which workflows are visible/listable in
 * this cwd given the trust policy": listWorkflows filtered through the
 * visibility rule. Used by the /workflows listing, /workflow-edit
 * completions, and load-time binding registration.
 */
export function visibleWorkflows(cwd: string): VisibleWorkflows {
  const trusted = projectWorkflowsTrusted(cwd);
  const all = listWorkflows(cwd);
  const visible = all.filter((w) => isWorkflowVisible(trusted, w.scope));
  return { visible, hiddenProjectCount: all.length - visible.length };
}

/** The user-facing refusal for a policy-refused action — one table, one
 *  wording per action (call sites must not invent their own). */
function workflowTrustRefusal(name: string, action: WorkflowAction): string {
  switch (action) {
    case "open":
      return `Workflow "${name}" is project-scoped and this project is not trusted — trust the project (/trust) to open project workflows.`;
    case "run":
      return untrustedProjectWorkflowMessage(name);
    case "save":
    case "duplicate":
      return "cannot save — this project is not trusted (project workflows are fail-closed)";
    case "delete":
      return "cannot delete — this project is not trusted (project workflows are fail-closed)";
    default: {
      // Exhaustiveness guard: a new WorkflowAction without a case here is a
      // type error (never is unassignable), not a silent `undefined` refusal.
      const exhaustive: never = action;
      throw new Error(
        `workflowTrustRefusal: unhandled action ${String(exhaustive)}`,
      );
    }
  }
}

/** The active-run registry key for this session (session id, or "default"). */
export function workflowRunKey(ctx: {
  sessionManager?: { getHeader?: () => unknown } | null;
}): string {
  try {
    const header = ctx.sessionManager?.getHeader?.();
    const id = (header as { id?: unknown } | null)?.id;
    if (typeof id === "string" && id) return id;
  } catch {
    /* fall through */
  }
  return "default";
}

/** The user-facing refusal for running a project-scoped workflow from an
 *  untrusted project (one message; surfaced via WorkflowTrustError for
 *  the "run" action by every run surface). */
function untrustedProjectWorkflowMessage(name: string): string {
  return `Workflow "${name}" is project-scoped and this project is not trusted — trust the project (/trust) to run project workflows.`;
}

/** An outer entry failure which must still produce a durable failed run. */
export class WorkflowPreflightError extends Error {
  readonly level: "info" | "warning" | "error";
  readonly errorMessage: string;

  constructor(
    message: string,
    level: "info" | "warning" | "error" = "error",
    errorMessage = message,
  ) {
    super(message);
    this.name = "WorkflowPreflightError";
    this.level = level;
    this.errorMessage = errorMessage;
  }
}

interface PreparedWorkflowRun {
  doc: unknown;
  args: Record<string, string>;
}

export interface WorkflowPreflightFailure {
  message: string;
  level: "info" | "warning" | "error";
  error: string;
  runId?: string;
}

function preflightFailure(
  cause: unknown,
): Omit<WorkflowPreflightFailure, "runId"> {
  if (cause instanceof WorkflowPreflightError) {
    return {
      message: cause.message,
      level: cause.level,
      error: cause.errorMessage,
    };
  }
  if (cause instanceof WorkflowTrustError) {
    return { message: cause.message, level: "warning", error: cause.message };
  }
  const message = cause instanceof Error ? cause.message : String(cause);
  return { message, level: "error", error: message };
}

/**
 * ValidateWorkflow reads a document after executeWorkflow has emitted its
 * durable start. A proxy which throws the outer error from every document
 * trap therefore reuses the runner's normal start/end/failed-marker path,
 * without executing any nodes or adding a second ledger pair.
 */
function outerFailureDocument(cause: unknown): unknown {
  const throwFailure = (): never => {
    throw cause;
  };
  return new Proxy(
    {},
    {
      get: throwFailure,
      ownKeys: throwFailure,
      getOwnPropertyDescriptor: throwFailure,
      has: throwFailure,
    },
  );
}

/**
 * Run the outer command/binding/tool preflight inside the runner's durable
 * lifecycle. Successful preparation goes straight to executeWorkflow (one
 * normal ledger). An outer failure is thrown by a document proxy during the
 * runner's validation phase, so executeWorkflow still owns the single
 * start/end pair and failed state.json. The runner notification is suppressed
 * only on this path; `onFailure` preserves each surface's existing warning /
 * error / tool-result channel.
 */
export async function executeWorkflowWithPreflight(
  opts: ExecuteWorkflowOptions,
  preflight: () => PreparedWorkflowRun,
  onFailure: (failure: WorkflowPreflightFailure) => void = () => {},
): Promise<WorkflowRunResult> {
  let prepared: PreparedWorkflowRun;
  try {
    prepared = preflight();
  } catch (cause) {
    const failure = preflightFailure(cause);
    let result: WorkflowRunResult | undefined;
    try {
      result = await executeWorkflow({
        ...opts,
        doc: outerFailureDocument(cause),
        args: {},
        ctx: {
          ...opts.ctx,
          ui: opts.ctx.ui ? { ...opts.ctx.ui, notify: () => {} } : undefined,
        },
      });
    } catch {
      // executeWorkflow's public contract is NEVER rejects. Keep the outer
      // failure surfaced even if a host/test double violates that contract.
    }
    const durableFailure = { ...failure, runId: result?.runId };
    try {
      onFailure(durableFailure);
    } catch {
      // Notifications remain best-effort, as they are in the runner.
    }
    return {
      ok: false,
      status: "failed",
      runId: result?.runId ?? "",
      error: failure.error,
    };
  }
  return executeWorkflow({
    ...opts,
    doc: prepared.doc,
    args: prepared.args,
  });
}

/** Internal web-server prompt envelope. The plain-ESM server cannot import
 * this TS module, so server.mjs uses the identical literal prefix. */
export const WORKFLOW_WEB_PREFLIGHT_PREFIX = "\u001fwebui-preflight:";

/** Decode a validation failure which the web server could not reject before
 * spawning its child. Valid command arguments never use this envelope. */
function webPreflightError(rawRest: string): WorkflowPreflightError | null {
  const raw = rawRest.trimStart();
  if (!raw.startsWith(WORKFLOW_WEB_PREFLIGHT_PREFIX)) return null;
  let payload: unknown;
  try {
    payload = JSON.parse(raw.slice(WORKFLOW_WEB_PREFLIGHT_PREFIX.length));
  } catch {
    return new WorkflowPreflightError(
      "invalid web workflow preflight payload",
      "error",
    );
  }
  if (
    !payload ||
    typeof payload !== "object" ||
    typeof (payload as { error?: unknown }).error !== "string" ||
    !(payload as { error: string }).error
  ) {
    return new WorkflowPreflightError(
      "invalid web workflow preflight payload",
      "error",
    );
  }
  const level = (payload as { level?: unknown }).level;
  return new WorkflowPreflightError(
    (payload as { error: string }).error,
    level === "warning" || level === "info" ? level : "error",
  );
}

/**
 * Shared run path for /workflow and the registered command bindings: load
 * the workflow by name, parse the raw trailing arguments (single-arg
 * shorthand or JSON — parseWorkflowArgs), resolve settings, and run
 * in-process. The web run path builds the child prompt as
 * `/workflow <name> <json>`, so it inherits the same behavior automatically.
 */
export async function runWorkflowByName(
  pi: ExtensionAPI,
  name: string,
  rawRest: string,
  ctx: ExtensionCommandContext,
  options: { interactiveOnlyMessage?: string } = {},
): Promise<void> {
  const cwd = ctx.cwd ?? process.cwd();
  const runCtx: WorkflowRunCtx = {
    cwd,
    signal: ctx.signal,
    delegationDir: sessionDelegationDir(ctx.sessionManager),
    sessionManager: ctx.sessionManager,
    ui: {
      notify: ctx.ui?.notify,
      setWorkingMessage: ctx.ui?.setWorkingMessage,
      setWidget: ctx.ui?.setWidget,
      select: ctx.ui?.select,
      confirm: ctx.ui?.confirm,
    },
  };
  await executeWorkflowWithPreflight(
    {
      pi,
      ctx: runCtx,
      name,
      doc: null,
      args: {},
      settings: resolveWorkflowSettings(cwd),
      runKey: workflowRunKey(ctx),
    },
    () => {
      if (options.interactiveOnlyMessage)
        throw new WorkflowPreflightError(
          options.interactiveOnlyMessage,
          "warning",
        );
      // The web server has already validated the request. If it found an
      // outer error, it still spawned this child so the runner can durably
      // record that failed attempt instead of losing the run before spawn.
      const webFailure = webPreflightError(rawRest);
      if (webFailure) throw webFailure;

      const resolved = loadWorkflowWithScope(cwd, name);
      if (!resolved) {
        // A malformed project-only file is a trust refusal, not a missing
        // workflow. With no project file at all, retain the normal not-found
        // response (the run gate's absent-name fallback allows the lookup).
        const refusal = workflowGateRefusal(cwd, name, "run");
        if (refusal) throw new WorkflowPreflightError(refusal, "warning");
        throw new WorkflowPreflightError(
          `Workflow "${name}" not found. See /workflows.`,
          "error",
        );
      }
      // Fail-closed trust gate: use the scope that actually supplied the doc.
      // A malformed project file has already fallen through to global/bundled
      // by loadWorkflowWithScope, so it cannot incorrectly block that run.
      assertWorkflowActionable(cwd, name, resolved.scope, "run");
      const declaredArgs = (resolved.doc.args ?? {}) as Record<string, unknown>;
      const parsedArgs = parseWorkflowArgs(rawRest, Object.keys(declaredArgs));
      if (parsedArgs.error) {
        throw new WorkflowPreflightError(
          `/workflow ${name}: ${parsedArgs.error}`,
          "error",
          parsedArgs.error,
        );
      }
      return { doc: resolved.doc, args: parsedArgs.args };
    },
    (failure) => {
      ctx.ui?.notify?.(failure.message, failure.level);
    },
  );
}
