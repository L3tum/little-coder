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
  loadWorkflow,
  parseWorkflowArgs,
  workflowsDirs,
} from "../_shared/workflow-def.mjs";
import {
  resolveKey,
  resolveLittleCoderSettings,
} from "../_shared/little-coder-settings.mjs";
import { isProjectTrustedFailClosed } from "../_shared/project-trust.mjs";
import {
  executeWorkflow,
  type WorkflowRunCtx,
  type WorkflowRunSettings,
} from "./runner.js";

/** Coerce a settings value to a positive int, falling back when invalid. */
function asPositiveInt(v: unknown, fallback: number): number {
  if (typeof v === "number" && Number.isFinite(v) && v > 0)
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
//   VISIBLE / OPEN / DELETE  global: always · project: only when trusted
//   RUN                      refused while a project file for the name
//                            EXISTS on disk — disk presence, not the
//                            effective scope: a broken project file that
//                            shadows a loadable same-named global still
//                            blocks the run
//   SAVE / DUPLICATE         never — an untrusted project writes no defs
//                            (the editor saves to project scope even for
//                            an opened global)
//
// DELETE of a user-GLOBAL workflow is intentionally NOT gated by project
// trust (two explicit keystrokes — selection + confirmation — and it only
// touches the user's own global scope; see docs/workflows.md, Security
// model).

export type WorkflowScope = "project" | "global";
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
 * Self-documenting signature: the "run" overload takes NO `scope`
 * argument — the run rule does not consult the storage scope at all (it
 * keys off the project file's disk presence), so the uniform 4-arg shape
 * was renamed into two contracts the type system enforces:
 * scope-dependent actions take the caller-resolved scope; run takes none.
 * The rule itself lives in canWorkflowActionCore (the single home for the
 * fail-closed rules); the overloads below are the typed public surface.
 */
function canWorkflowActionCore(
  cwd: string,
  name: string,
  scope: WorkflowScope | "run",
  action?: Exclude<WorkflowAction, "run">,
): boolean {
  const trusted = projectWorkflowsTrusted(cwd);
  if (trusted) return true;
  if (scope === "run") {
    // Do not "simplify" run to use a scope: the run gate keys off the
    // project file's disk presence (a broken project file must not
    // shadow a loadable same-named global into runnability).
    return !existsSync(join(workflowsDirs(cwd).project, `${name}.json`));
  }
  if (action === "open" || action === "delete") {
    return isWorkflowVisible(trusted, scope);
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
  action: "run",
): boolean;
export function canWorkflowAction(
  cwd: string,
  name: string,
  scopeOrAction: WorkflowScope | "run",
  action?: Exclude<WorkflowAction, "run">,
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
  action: "run",
): void;
export function assertWorkflowActionable(
  cwd: string,
  name: string,
  scopeOrAction: WorkflowScope | "run",
  action?: Exclude<WorkflowAction, "run">,
): void {
  if (!canWorkflowActionCore(cwd, name, scopeOrAction, action)) {
    throw new WorkflowTrustError(
      name,
      scopeOrAction === "run"
        ? "run"
        : (action as Exclude<WorkflowAction, "run">),
    );
  }
}

/**
 * The trust gate for one action, surfaced as a message: null when the
 * action is allowed, the user-facing refusal string when the policy
 * refuses it. Non-trust errors (unexpected — e.g. a throwing disk
 * check) are rethrown, never swallowed. Call sites keep their own
 * surfacing channel (notify / editor status line / tool error result).
 * Overload shape mirrors canWorkflowAction (run takes no scope).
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
  action: "run",
): string | null;
export function workflowGateRefusal(
  cwd: string,
  name: string,
  scopeOrAction: WorkflowScope | "run",
  action?: Exclude<WorkflowAction, "run">,
): string | null {
  try {
    // Narrow before dispatching so each overload is called with its own
    // exact shape (the union argument would match neither).
    if (scopeOrAction === "run") {
      assertWorkflowActionable(cwd, name, "run");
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
  return scope === "global" || trusted;
}

/** The trust-filtered view of the workflow listing in `cwd`. */
export interface VisibleWorkflows {
  /** The workflows visible/listable in `cwd` under the trust policy
   *  (global always, project-scope only when trusted). */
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
): Promise<void> {
  const cwd = ctx.cwd ?? process.cwd();
  const doc = loadWorkflow(cwd, name);
  if (!doc) {
    ctx.ui?.notify?.(`Workflow "${name}" not found. See /workflows.`, "error");
    return;
  }
  // Fail-closed trust gate: a PROJECT-scoped def runs code the repo wrote,
  // so an untrusted project's project workflows never run (the "run" rule
  // keys off the project file's disk presence — scope not in the contract).
  try {
    assertWorkflowActionable(cwd, name, "run");
  } catch (e) {
    if (e instanceof WorkflowTrustError) {
      ctx.ui?.notify?.(e.message, "warning");
      return;
    }
    throw e;
  }
  const declaredArgs = (doc.args ?? {}) as Record<string, unknown>;
  const parsedArgs = parseWorkflowArgs(rawRest, Object.keys(declaredArgs));
  if (parsedArgs.error) {
    ctx.ui?.notify?.(`/workflow ${name}: ${parsedArgs.error}`, "error");
    return;
  }
  const settings = resolveWorkflowSettings(cwd);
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
  await executeWorkflow({
    pi,
    ctx: runCtx,
    name,
    doc,
    args: parsedArgs.args,
    settings,
    runKey: workflowRunKey(ctx),
  });
}
