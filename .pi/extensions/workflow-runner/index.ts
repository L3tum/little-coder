/**
 * Workflow command surface — registers /workflows, /workflow,
 * /workflow-edit, /workflow-resume, /workflow-stop, and the
 * workflow-as-command / workflow-as-tool binding commands.
 *
 *   /workflows                                list available workflows (project + global + bundled)
 *   /workflow <name> [json-args | raw-arg]    run a named workflow (interactive-only)
 *   /workflow-edit [name]                     open the TUI workflow editor (no name: pick / new)
 *   /workflow-resume [runId]                  resume a stopped run
 *   /workflow-stop                            abort the in-flight run (user-stop)
 *   /register-workflow-command <wf> <cmd>     bind a workflow to a slash command
 *   /unregister-workflow-command <wf>         remove a command binding
 *   /register-workflow-tool <wf> <tool> <description>
 *                                            bind a workflow as an LLM-callable tool
 *   /unregister-workflow-tool <wf>            remove a tool binding
 *
 * Bindings are PERSISTED in the workflow def (the `command` / `tool` /
 * `toolDescription` fields) and re-registered at every extension load (see
 * registerWorkflowBindings), so they survive restarts. pi has no
 * command/tool unregister API: /unregister-* removes the persisted field,
 * and the current session keeps the binding until the next restart.
 *
 * The runner (./runner.js) does the execution; this file only parses the
 * command line, resolves the workflow doc + settings, and wires the host
 * command ctx into the runner. It guards subagent processes (interactive-only)
 * and is otherwise thin — all DAG/fan-out/gate logic lives in the runner.
 */

import {
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Type, type TSchema } from "@sinclair/typebox";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  newestWorkflowRunMarker,
  readPhaseOutput,
  readRunStateByRunId,
  resumableWorkflowRunsInBranch,
  sessionDelegationDir,
} from "../_shared/delegation-log.js";
import {
  prepareWriteParent,
  pinnedWriteOptions,
  writeAtomicText,
} from "../_shared/delegation-log-layout.ts";
import { untrustedDataFresh } from "../_shared/threading.js";
import { isSubagentProcess } from "../_shared/subagent-process.js";
import {
  WORKFLOW_BINDING_NAME_RE,
  deleteWorkflow,
  isValidWorkflowName,
  listWorkflowsWithDocs,
  loadWorkflowWithScope,
  saveWorkflow,
  validateWorkflow,
  workflowsDirs,
} from "../_shared/workflow-def.mjs";
import { stopWorkflowRun, type WorkflowRunCtx } from "./runner.js";
import {
  executeWorkflowWithPreflight,
  isWorkflowVisible,
  projectWorkflowsTrusted,
  resolveWorkflowSettings,
  runWorkflowByName,
  visibleWorkflows,
  WorkflowPreflightError,
  workflowGateRefusal,
  type WorkflowScope,
  workflowRunKey,
} from "./workflow-gates.js";
import { showWorkflowEditor } from "./workflow-editor.js";

/** TTL memo for workflow-edit arg completions — listWorkflows re-reads
 *  every workflow file, and completions fire per keystroke. The trust
 *  decision is deliberately NOT part of the memo: the cold pass re-checks
 *  it, and the 2s TTL bounds how stale that decision can get. */
let workflowEditCompletionMemo: {
  at: number;
  cwd: string;
  names: string[];
} | null = null;
const WORKFLOW_EDIT_COMPLETION_TTL_MS = 2000;

/** Test seam: drop the workflow-edit completion memo. */
export function _clearWorkflowEditCompletionMemoForTests(): void {
  workflowEditCompletionMemo = null;
}

interface WorkflowDocumentEntry {
  name: string;
  scope: WorkflowScope;
  doc: Record<string, unknown> | null;
}

/**
 * Resolve and trust-filter workflow documents in ONE storage pass. The
 * shared listWorkflowsWithDocs walk already performs first-hit resolution;
 * using its docs here avoids the old visibleWorkflows + per-name load
 * double-read during listing and binding registration.
 */
function visibleWorkflowDocuments(cwd: string): {
  all: WorkflowDocumentEntry[];
  visible: WorkflowDocumentEntry[];
  hiddenProjectCount: number;
} {
  const trusted = projectWorkflowsTrusted(cwd);
  const all = listWorkflowsWithDocs(cwd) as WorkflowDocumentEntry[];
  const visible = all.filter((w) => isWorkflowVisible(trusted, w.scope));
  return {
    all,
    visible,
    hiddenProjectCount: all.length - visible.length,
  };
}

// ---------------------------------------------------------------------------
// Workflow-as-command / workflow-as-tool bindings
// ---------------------------------------------------------------------------

/** Flatten to one line (a tool promptSnippet must be single-line). */
function oneLine(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

type BindingNotify = (
  message: string,
  level?: "info" | "warning" | "error",
) => void;

/**
 * Load + validate a workflow for a binding mutation. Notifies (and returns
 * null) when the workflow is missing or fails validation — a broken def is
 * never mutated.
 */
interface WorkflowBindingTarget {
  /** Filename alias used for every save and rollback path. */
  name: string;
  doc: Record<string, unknown>;
  scope: WorkflowScope;
  /** Resolved once for the whole mutation transaction. */
  maxFanOut: number;
  /** Exact prior bytes for a bundled override or an alias-mismatched
   *  writable source, so rollback restores the same path and content. */
  projectSnapshot?: { existed: boolean; raw: Buffer | null };
}

type BindingField = "command" | "tool" | "toolDescription";

/** Validate with the same trust-gated cap the runner will use. */
function bindingValidationError(
  cwd: string,
  doc: Record<string, unknown>,
  maxFanOut?: number,
): string | null {
  const v = validateWorkflow(doc, {
    maxFanOut: maxFanOut ?? resolveWorkflowSettings(cwd).maxFanOut,
  });
  return v.ok ? null : (v.errors[0] ?? "invalid workflow");
}

/** Load, validate, and authorize a binding mutation before any write. */
function loadWorkflowForBinding(
  cwd: string,
  name: string,
  notify: BindingNotify,
): WorkflowBindingTarget | null {
  const resolved = loadWorkflowWithScope(cwd, name);
  if (!resolved) {
    notify(`Workflow "${name}" not found. See /workflows.`, "error");
    return null;
  }
  const maxFanOut = resolveWorkflowSettings(cwd).maxFanOut;
  // The filename alias is authoritative for persistence. A document may have
  // been hand-written with a different internal `name`; normalize the mutable
  // candidate so saveWorkflow and every rollback target the loaded file.
  const candidateDoc = { ...resolved.doc, name };
  const invalid = bindingValidationError(cwd, candidateDoc, maxFanOut);
  if (invalid) {
    notify(
      `Workflow "${name}" is invalid and cannot be bound: ${invalid}`,
      "error",
    );
    return null;
  }
  // Binding commands persist a save. In particular, an untrusted project
  // cannot bind even a visible global/bundled workflow by writing an
  // override or changing its live registry.
  const refusal = workflowGateRefusal(cwd, name, resolved.scope, "save");
  if (refusal) {
    notify(refusal, "warning");
    return null;
  }
  // Snapshot the exact file that saveWorkflow will replace. For a bundled
  // workflow this is the project override (if any); for project/global it is
  // the resolved source itself. Raw-byte restoration also preserves a
  // hand-written internal name when a live registration rolls back.
  const dirs = workflowsDirs(cwd);
  const snapshotDir =
    resolved.scope === "bundled" ? dirs.project : dirs[resolved.scope];
  const snapshotPath = join(snapshotDir, `${name}.json`);
  let projectSnapshot: WorkflowBindingTarget["projectSnapshot"];
  // Bundled overrides always need byte restoration. For writable scopes,
  // only an alias/internal-name mismatch needs a raw snapshot; ordinary
  // rollbacks can keep the existing saveWorkflow(previous) path and avoid
  // an extra read on every binding mutation.
  if (resolved.scope === "bundled" || resolved.doc.name !== name) {
    if (existsSync(snapshotPath)) {
      try {
        projectSnapshot = {
          existed: true,
          raw: readFileSync(snapshotPath),
        };
      } catch {
        // Preserve the existing save error path (notably when the override
        // path is a directory). raw:null tells rollback not to discard an
        // unreadable original.
        projectSnapshot = { existed: true, raw: null };
      }
    } else {
      projectSnapshot = { existed: false, raw: null };
    }
  }
  return {
    name,
    doc: resolved.doc,
    scope: resolved.scope,
    maxFanOut,
    projectSnapshot,
  };
}

/** Restore field presence as well as values (absent fields must stay absent). */
function restoreBindingFields(
  target: Record<string, unknown>,
  previous: Record<string, unknown>,
  fields: readonly BindingField[],
): void {
  for (const field of fields) {
    if (Object.prototype.hasOwnProperty.call(previous, field)) {
      target[field] = previous[field];
    } else {
      delete target[field];
    }
  }
}

/** Roll back a successfully saved candidate after live registration fails. */
function rollbackBindingSave(
  cwd: string,
  scope: WorkflowScope,
  name: string,
  previous: Record<string, unknown>,
  projectSnapshot?: WorkflowBindingTarget["projectSnapshot"],
): string | null {
  const dirs = workflowsDirs(cwd);
  const snapshotDir = scope === "bundled" ? dirs.project : dirs[scope];
  if (projectSnapshot?.existed) {
    // Restore the exact prior bytes at the SAME alias path. This covers
    // bundled overrides and project/global sources, including a malformed
    // or differently-named internal document. Buffer input is intentional:
    // UTF-8 decoding/re-encoding a snapshot would not be byte-preserving.
    if (projectSnapshot.raw === null)
      return "could not restore the previous project override";
    try {
      const boundary = dirs.override
        ? dirs.project
        : scope === "global"
          ? homedir()
          : resolve(cwd);
      const rejectRootSymlink = Boolean(dirs.override);
      const parent = prepareWriteParent(
        snapshotDir,
        boundary,
        rejectRootSymlink,
      );
      if (!parent)
        return "workflow storage root is outside its boundary or unsafe";
      const destination = join(parent.path, `${name}.json`);
      writeAtomicText(
        destination,
        projectSnapshot.raw,
        pinnedWriteOptions(parent, boundary, rejectRootSymlink),
      );
      return null;
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  }
  if (scope === "bundled") {
    // saveWorkflow("bundled") created a PROJECT override. Remove that
    // override on failure rather than leaving a second copy behind.
    const removed = deleteWorkflow(cwd, name, "project");
    return removed.ok || removed.error === "not found" ? null : removed.error;
  }
  // Defensive fallback for an ordinary writable rollback (or a source that
  // disappeared before its alias-mismatch snapshot could be taken).
  const rolledBack = saveWorkflow(cwd, { ...previous, name }, scope);
  return rolledBack.ok ? null : rolledBack.error;
}

/**
 * A command-name conflict check against pi.getCommands() (ANY source —
 * built-in, prompt, skill, or another extension). Returns a human-readable
 * reason, or null when the name is free. A binding never shadows an
 * existing command.
 */
function commandConflict(
  pi: ExtensionAPI,
  command: string,
  commands?: readonly { name: string; source?: string }[],
): string | null {
  try {
    const existing = (commands ?? pi.getCommands()).find(
      (c) => c.name === command,
    );
    if (existing)
      return `"/${command}" is already taken (source: ${existing.source})`;
  } catch {
    /* no command registry available — nothing can conflict */
  }
  return null;
}

/** A tool-name conflict check against pi.getAllTools() (any source). */
function toolConflict(
  pi: ExtensionAPI,
  tool: string,
  tools?: readonly { name: string }[],
): string | null {
  try {
    const existing = (tools ?? pi.getAllTools()).find((t) => t.name === tool);
    if (existing) return `tool "${tool}" is already registered`;
  } catch {
    /* no tool registry available — nothing can conflict */
  }
  return null;
}

/**
 * Register a workflow's command binding LIVE (immediately usable in this
 * session). The handler is the same run path as /workflow with the name
 * fixed; the subagent-mode guard applies here too.
 */
function registerCommandBindingLive(
  pi: ExtensionAPI,
  name: string,
  command: string,
): void {
  pi.registerCommand(command, {
    description: `Run workflow "${name}" (registered command binding)`,
    handler: async (rawArgs, ctx) => {
      await runWorkflowByName(
        pi,
        name,
        String(rawArgs ?? ""),
        ctx,
        isSubagentProcess()
          ? {
              interactiveOnlyMessage: `/${command} is interactive-only and is disabled in subagent mode.`,
            }
          : {},
      );
    },
  });
}

/** Make an author-supplied argument name safe for a fence tag. */
function workflowToolArgLabel(argName: string): string {
  // Node/arg names are author-controlled, but keep the fence tag safe even
  // for a hand-written argument with punctuation or whitespace.
  return argName.replace(/[^A-Za-z0-9_.-]/g, "_") || "arg";
}

/**
 * Derive the TypeBox parameters schema from a workflow's declared args:
 * each arg → Type.String() (carrying its per-arg description when present),
 * wrapped in Type.Optional(...) when the arg is not `required`.
 */
function workflowToolParameters(
  args: Record<string, { required?: unknown; description?: unknown }>,
): TSchema {
  const props = Object.create(null) as Record<string, TSchema>;
  const required: string[] = [];
  for (const [argName, decl] of Object.entries(args)) {
    const description =
      decl && typeof decl.description === "string" && decl.description !== ""
        ? decl.description
        : undefined;
    const base: TSchema = description
      ? Type.String({ description })
      : Type.String();
    const property = decl?.required === true ? base : Type.Optional(base);
    Object.defineProperty(props, argName, {
      value: property,
      enumerable: true,
      configurable: true,
      writable: true,
    });
    if (decl?.required === true) required.push(argName);
  }
  return required.length > 0
    ? Type.Object(props, { required })
    : Type.Object(props);
}

/**
 * Build the tool definition for a workflow's `tool` binding: execute runs
 * executeWorkflow in-process (the SAME settings/agent catalog as the
 * command path) with the tool arguments, and returns the terminal node
 * output (the result.md body) as the tool result text.
 *
 * Failure semantics: a subagent-mode invocation is rejected cleanly (the
 * same guard as /workflow), and a gate inside the workflow REJECTS instead
 * of hanging when there is no UI to prompt through (the runner's existing
 * no-UI behavior) — the tool call ends with a terminal "rejected" result.
 */
function buildWorkflowToolDefinition(
  name: string,
  doc: Record<string, unknown>,
  pi: ExtensionAPI,
): ToolDefinition {
  const toolName = String(doc.tool ?? "");
  const toolDescription = String(doc.toolDescription ?? "");
  const declaredArgs = (doc.args ?? {}) as Record<
    string,
    { required?: unknown; description?: unknown }
  >;
  return {
    name: toolName,
    label: `Workflow: ${name}`,
    description: oneLine(toolDescription),
    promptSnippet: oneLine(`Run the "${name}" workflow: ${toolDescription}`),
    parameters: workflowToolParameters(declaredArgs),
    async execute(toolCallId, params, signal, _onUpdate, tctx) {
      const cwd = tctx.cwd ?? process.cwd();
      const result = await executeWorkflowWithPreflight(
        {
          pi,
          ctx: {
            cwd,
            signal,
            delegationDir: sessionDelegationDir(tctx.sessionManager),
            sessionManager:
              tctx.sessionManager as WorkflowRunCtx["sessionManager"],
            ui: {
              notify: tctx.ui?.notify,
              setWorkingMessage: tctx.ui?.setWorkingMessage,
              setWidget: tctx.ui?.setWidget,
              select: tctx.ui?.select,
              confirm: tctx.ui?.confirm,
            },
          },
          name,
          doc: null,
          args: {},
          settings: resolveWorkflowSettings(cwd),
          runKey: workflowRunKey(tctx),
        },
        () => {
          if (isSubagentProcess())
            throw new WorkflowPreflightError(
              `Workflow "${name}" is interactive-only and is rejected in subagent mode.`,
              "warning",
            );
          // Re-load: the def may have changed (or been deleted) since load
          // time. Keep this work inside the durable outer preflight wrapper.
          const fresh = loadWorkflowWithScope(cwd, name);
          if (!fresh) {
            const missingRefusal = workflowGateRefusal(cwd, name, "run");
            throw new WorkflowPreflightError(
              missingRefusal ??
                `Workflow "${name}" not found (deleted or renamed?).`,
              missingRefusal ? "warning" : "error",
            );
          }
          // Same fail-closed trust gate as the command path, using the scope
          // that actually resolved the fresh document.
          const refusal = workflowGateRefusal(cwd, name, fresh.scope, "run");
          if (refusal) throw new WorkflowPreflightError(refusal, "warning");
          // Tool parameters come from the LLM, unlike the operator-supplied
          // command-line args. Fence every string at this boundary before the
          // runner treats {{args.*}} substitutions as trusted raw input.
          const args = Object.create(null) as Record<string, string>;
          for (const [k, v] of Object.entries(params ?? {})) {
            if (typeof v === "string") {
              // Keep the runner's empty-string "absent" sentinel intact so
              // declared defaults and required-argument errors still work.
              Object.defineProperty(args, k, {
                value:
                  v === ""
                    ? ""
                    : untrustedDataFresh(workflowToolArgLabel(k), v),
                enumerable: true,
                configurable: true,
                writable: true,
              });
            }
          }
          return { doc: fresh.doc, args };
        },
      );
      if (!result.ok) {
        return {
          content: [
            {
              type: "text",
              text: `Workflow "${name}" ${result.status} (run ${result.runId}): ${
                result.error ?? "unknown error"
              }`,
            },
          ],
          details: { runId: result.runId, status: result.status },
          isError: true,
        };
      }
      // The terminal node output is persisted by the runner as result.md
      // (one section per sink node) — that body IS the tool result.
      let body = "";
      if (result.resultPath) {
        try {
          body = readFileSync(result.resultPath, "utf8");
        } catch {
          body = "";
        }
      }
      return {
        content: [
          {
            type: "text",
            text:
              body ||
              `Workflow "${name}" finished (run ${result.runId}); no result file was written (in-memory session).`,
          },
        ],
        details: {
          runId: result.runId,
          status: result.status,
          resultPath: result.resultPath ?? null,
        },
      };
    },
  };
}

/**
 * Load-time re-registration of persisted command/tool bindings (so existing
 * bindings survive a session restart — pi registers nothing on its own).
 * Scans the visible workflows in listWorkflows order (PROJECT
 * first-hit-wins over global) and registers each declared binding live,
 * with the same first-hit-wins dedup: the first workflow to claim a
 * binding name keeps it; later duplicates — and names already taken by
 * any other source — are skipped with a notice. One bad workflow never
 * breaks extension load (per-workflow try/catch + skip).
 *
 * `notify` is console.warn by default: at load time there is no command
 * ctx yet, and these lines are load diagnostics.
 */
function registerWorkflowBindings(
  pi: ExtensionAPI,
  cwd: string,
  notify: BindingNotify = (m, l) => {
    console.warn(`[workflow-runner] (${l ?? "info"}) ${m}`);
  },
): void {
  let list: WorkflowDocumentEntry[];
  let maxFanOut: number | undefined;
  let commands: readonly { name: string; source?: string }[] = [];
  let tools: readonly { name: string }[] = [];
  try {
    // One document pass supplies both visibility and the binding docs. The
    // trust filter is the run gate here: untrusted projects hide project
    // entries, while global/bundled entries remain runnable.
    list = visibleWorkflowDocuments(cwd).visible;
    if (list.length === 0) return;
    // Snapshot the host registries once instead of querying them for every
    // binding. claimedCommands/claimedTools below handle registrations made
    // during this same load pass.
    try {
      commands = pi.getCommands();
    } catch {
      /* no command registry available — nothing can conflict */
    }
    try {
      tools = pi.getAllTools();
    } catch {
      /* no tool registry available — nothing can conflict */
    }
  } catch {
    return;
  }
  const claimedCommands = new Set<string>();
  const claimedTools = new Set<string>();
  for (const { name, scope, doc: rawDoc } of list) {
    try {
      if (!rawDoc) continue; // malformed files are already filtered
      const doc: Record<string, unknown> = { ...rawDoc, name };
      maxFanOut ??= resolveWorkflowSettings(cwd).maxFanOut;
      const invalid = bindingValidationError(cwd, doc, maxFanOut);
      if (invalid) {
        notify(
          `workflow "${name}" (${scope}): skipping command/tool bindings — invalid workflow: ${invalid}`,
          "warning",
        );
        continue;
      }
      const command = typeof doc.command === "string" ? doc.command : undefined;
      const tool = typeof doc.tool === "string" ? doc.tool : undefined;
      const toolDescription =
        typeof doc.toolDescription === "string"
          ? doc.toolDescription
          : undefined;

      if (command) {
        if (claimedCommands.has(command)) {
          notify(
            `workflow "${name}" (${scope}): command "/${command}" already claimed by an earlier workflow — skipping (first hit wins)`,
            "warning",
          );
        } else {
          const conflict = commandConflict(pi, command, commands);
          if (conflict) {
            notify(
              `workflow "${name}" (${scope}): ${conflict} — skipping (first hit wins)`,
              "warning",
            );
          } else {
            claimedCommands.add(command);
            try {
              registerCommandBindingLive(pi, name, command);
              notify(
                `registered /${command} → workflow "${name}" (${scope})`,
                "info",
              );
            } catch (err) {
              claimedCommands.delete(command);
              notify(
                `workflow "${name}" (${scope}): failed to register command "/${command}": ${
                  err instanceof Error ? err.message : String(err)
                }`,
                "warning",
              );
            }
          }
        }
      }

      if (tool) {
        if (!toolDescription) {
          notify(
            `workflow "${name}" (${scope}): tool "${tool}" has no toolDescription — skipping (the validator rejects this shape)`,
            "warning",
          );
        } else if (claimedTools.has(tool)) {
          notify(
            `workflow "${name}" (${scope}): tool "${tool}" already claimed by an earlier workflow — skipping (first hit wins)`,
            "warning",
          );
        } else {
          const conflict = toolConflict(pi, tool, tools);
          if (conflict) {
            notify(
              `workflow "${name}" (${scope}): ${conflict} — skipping (first hit wins)`,
              "warning",
            );
          } else {
            claimedTools.add(tool);
            try {
              pi.registerTool(buildWorkflowToolDefinition(name, doc, pi));
              notify(
                `registered tool ${tool} → workflow "${name}" (${scope})`,
                "info",
              );
            } catch (err) {
              claimedTools.delete(tool);
              notify(
                `workflow "${name}" (${scope}): failed to register tool "${tool}": ${
                  err instanceof Error ? err.message : String(err)
                }`,
                "warning",
              );
            }
          }
        }
      }
    } catch (err) {
      notify(
        `workflow "${name}" (${scope}): binding registration failed — skipping: ${
          err instanceof Error ? err.message : String(err)
        }`,
        "warning",
      );
    }
  }
}

/**
 * /register-workflow-command <workflow> <command> — persists `command` in
 * the workflow def (in the scope where the workflow was found) and
 * registers the binding live. Refuses on a name conflict (any source).
 */
function applyWorkflowCommandBinding(
  pi: ExtensionAPI,
  name: string,
  command: string,
  ctx: ExtensionCommandContext,
): void {
  const notify: BindingNotify = (m, l) => ctx.ui?.notify?.(m, l);
  if (!WORKFLOW_BINDING_NAME_RE.test(command)) {
    notify(
      `Command name must match ${WORKFLOW_BINDING_NAME_RE.source} (got "${command}").`,
      "error",
    );
    return;
  }
  const cwd = ctx.cwd ?? process.cwd();
  const target = loadWorkflowForBinding(cwd, name, notify);
  if (!target) return;
  const { doc, scope } = target;
  const conflict = commandConflict(pi, command);
  if (conflict) {
    notify(`Refusing to register: ${conflict}.`, "error");
    return;
  }
  const previous = { ...doc };
  const candidate: Record<string, unknown> = { ...doc, name, command };
  const invalid = bindingValidationError(cwd, candidate, target.maxFanOut);
  if (invalid) {
    restoreBindingFields(candidate, previous, ["command"]);
    notify(
      `Workflow "${name}" is invalid and cannot be bound: ${invalid}`,
      "error",
    );
    return;
  }
  const saved = saveWorkflow(cwd, candidate, scope);
  if (!saved.ok) {
    restoreBindingFields(candidate, previous, ["command"]);
    notify(`Failed to persist the binding: ${saved.error}`, "error");
    return;
  }
  try {
    registerCommandBindingLive(pi, name, command);
  } catch (err) {
    restoreBindingFields(candidate, previous, ["command"]);
    const rollbackError = rollbackBindingSave(
      cwd,
      scope,
      name,
      previous,
      target.projectSnapshot,
    );
    notify(
      `Persisted the command binding, but live registration failed: ${
        err instanceof Error ? err.message : String(err)
      }${rollbackError ? `; rollback failed: ${rollbackError}` : "; previous binding restored"}`,
      "warning",
    );
    return;
  }
  notify(
    `Registered /${command} → workflow "${name}" (persisted in ${scope} scope; live in this session).`,
    "info",
  );
}

/**
 * /unregister-workflow-command <workflow> — removes the `command` field +
 * persists. pi has no command-unregister API, so the current session keeps
 * the command until restart; the persisted removal takes effect at the next
 * extension load.
 */
function applyWorkflowCommandUnbinding(
  name: string,
  ctx: ExtensionCommandContext,
): void {
  const notify: BindingNotify = (m, l) => ctx.ui?.notify?.(m, l);
  const cwd = ctx.cwd ?? process.cwd();
  const target = loadWorkflowForBinding(cwd, name, notify);
  if (!target) return;
  const { doc, scope } = target;
  if (typeof doc.command !== "string" || doc.command.length === 0) {
    notify(`Workflow "${name}" has no command binding.`, "error");
    return;
  }
  const removed = doc.command;
  const previous = { ...doc };
  const candidate: Record<string, unknown> = { ...doc, name };
  delete candidate.command;
  const invalid = bindingValidationError(cwd, candidate, target.maxFanOut);
  if (invalid) {
    restoreBindingFields(candidate, previous, ["command"]);
    notify(
      `Workflow "${name}" is invalid and cannot be unbound: ${invalid}`,
      "error",
    );
    return;
  }
  const saved = saveWorkflow(cwd, candidate, scope);
  if (!saved.ok) {
    restoreBindingFields(candidate, previous, ["command"]);
    notify(`Failed to persist the change: ${saved.error}`, "error");
    return;
  }
  notify(
    `Removed the command binding from workflow "${name}". Note: the current session keeps /${removed} until restart (pi has no command-unregister API).`,
    "info",
  );
}

/**
 * /register-workflow-tool <workflow> <tool> <description> — persists
 * `tool` + `toolDescription` in the workflow def and registers the tool
 * live (parameters derived from the declared args; description is what the
 * LLM sees, so it must be non-empty).
 */
function applyWorkflowToolBinding(
  pi: ExtensionAPI,
  name: string,
  tool: string,
  description: string,
  ctx: ExtensionCommandContext,
): void {
  const notify: BindingNotify = (m, l) => ctx.ui?.notify?.(m, l);
  if (!WORKFLOW_BINDING_NAME_RE.test(tool)) {
    notify(
      `Tool name must match ${WORKFLOW_BINDING_NAME_RE.source} (got "${tool}").`,
      "error",
    );
    return;
  }
  if (description.length === 0) {
    notify(
      "A non-empty <description> is required (the LLM needs it to know when to use the tool).",
      "error",
    );
    return;
  }
  const cwd = ctx.cwd ?? process.cwd();
  const target = loadWorkflowForBinding(cwd, name, notify);
  if (!target) return;
  const { doc, scope } = target;
  const conflict = toolConflict(pi, tool);
  if (conflict) {
    notify(`Refusing to register: ${conflict}.`, "error");
    return;
  }
  const previous = { ...doc };
  const candidate: Record<string, unknown> = {
    ...doc,
    name,
    tool,
    toolDescription: description,
  };
  const invalid = bindingValidationError(cwd, candidate, target.maxFanOut);
  if (invalid) {
    restoreBindingFields(candidate, previous, ["tool", "toolDescription"]);
    notify(
      `Workflow "${name}" is invalid and cannot be bound: ${invalid}`,
      "error",
    );
    return;
  }
  const saved = saveWorkflow(cwd, candidate, scope);
  if (!saved.ok) {
    restoreBindingFields(candidate, previous, ["tool", "toolDescription"]);
    notify(`Failed to persist the binding: ${saved.error}`, "error");
    return;
  }
  try {
    pi.registerTool(buildWorkflowToolDefinition(name, candidate, pi));
  } catch (err) {
    restoreBindingFields(candidate, previous, ["tool", "toolDescription"]);
    const rollbackError = rollbackBindingSave(
      cwd,
      scope,
      name,
      previous,
      target.projectSnapshot,
    );
    notify(
      `Persisted the tool binding, but live registration failed: ${
        err instanceof Error ? err.message : String(err)
      }${rollbackError ? `; rollback failed: ${rollbackError}` : "; previous binding restored"}`,
      "warning",
    );
    return;
  }
  notify(
    `Registered tool ${tool} → workflow "${name}" (persisted in ${scope} scope; live in this session).`,
    "info",
  );
}

/**
 * /unregister-workflow-tool <workflow> — removes the `tool` +
 * `toolDescription` fields + persists. pi has no tool-unregister API, so
 * the current session keeps the tool until restart.
 */
function applyWorkflowToolUnbinding(
  name: string,
  ctx: ExtensionCommandContext,
): void {
  const notify: BindingNotify = (m, l) => ctx.ui?.notify?.(m, l);
  const cwd = ctx.cwd ?? process.cwd();
  const target = loadWorkflowForBinding(cwd, name, notify);
  if (!target) return;
  const { doc, scope } = target;
  if (typeof doc.tool !== "string" || doc.tool.length === 0) {
    notify(`Workflow "${name}" has no tool binding.`, "error");
    return;
  }
  const removed = doc.tool;
  const previous = { ...doc };
  const candidate: Record<string, unknown> = { ...doc, name };
  delete candidate.tool;
  delete candidate.toolDescription;
  const invalid = bindingValidationError(cwd, candidate, target.maxFanOut);
  if (invalid) {
    restoreBindingFields(candidate, previous, ["tool", "toolDescription"]);
    notify(
      `Workflow "${name}" is invalid and cannot be unbound: ${invalid}`,
      "error",
    );
    return;
  }
  const saved = saveWorkflow(cwd, candidate, scope);
  if (!saved.ok) {
    restoreBindingFields(candidate, previous, ["tool", "toolDescription"]);
    notify(`Failed to persist the change: ${saved.error}`, "error");
    return;
  }
  notify(
    `Removed the tool binding from workflow "${name}". Note: the current session keeps the ${removed} tool until restart (pi has no tool-unregister API).`,
    "info",
  );
}

/**
 * Best-effort: the most recent workflow run in THIS session's delegation
 * sidecar dir — delegates to the shared two-phase helper
 * newestWorkflowRunMarker (stat every `<runId>/state.json` first, then
 * read + parse the newest mtime). Returns null when there is no
 * delegation dir or no workflow runs yet.
 */
function latestWorkflowRun(ctx: {
  sessionManager?: { getHeader?: () => unknown } | null;
}): { name: string; status: string; when: string } | null {
  try {
    const dir = sessionDelegationDir(ctx.sessionManager);
    if (!dir) return null;
    const data = newestWorkflowRunMarker(dir);
    if (!data) return null;
    return {
      name: typeof data.commandArgs === "string" ? data.commandArgs : "?",
      status: typeof data.status === "string" ? data.status : "?",
      when:
        typeof data.updatedAt === "string"
          ? data.updatedAt
          : typeof data.startedAt === "string"
            ? data.startedAt
            : "",
    };
  } catch {
    return null;
  }
}

const extension = (pi: ExtensionAPI): void => {
  pi.registerCommand("workflows", {
    description:
      "List available workflows (project + global + bundled) with their node count",
    handler: async (_args, ctx) => {
      const cwd = ctx.cwd ?? process.cwd();
      // Fail-closed trust gate (policy layer): an untrusted project's
      // project-scope workflows are hidden from the listing (they cannot
      // run until trust — /trust).
      let listing: ReturnType<typeof visibleWorkflowDocuments>;
      try {
        listing = visibleWorkflowDocuments(cwd);
      } catch {
        ctx.ui?.notify?.("Could not list workflows.", "error");
        return;
      }
      const list = listing.visible;
      const hiddenProjectCount = listing.hiddenProjectCount;
      if (list.length === 0 && hiddenProjectCount === 0) {
        ctx.ui?.notify?.(
          "No workflows found. Add one under .little-coder/workflows/ (project), ~/.little-coder/workflows/ (global), or the package's bundled workflows dir.",
          "info",
        );
        return;
      }
      // The visibility pass above already returned the parsed docs, so the
      // per-row counts and bindings never trigger a second storage walk. A
      // row's doc is null when its governing file is not loadable.
      const docs = new Map(listing.all.map((w) => [w.name, w.doc] as const));
      const lines = list.map((w) => {
        let count = 0;
        const bindings: string[] = [];
        try {
          const doc = docs.get(w.name) ?? null;
          if (doc && typeof doc === "object") {
            const nodes = (doc as { nodes?: unknown }).nodes;
            if (nodes && typeof nodes === "object")
              count = Object.keys(nodes).length;
            if (typeof doc.command === "string" && doc.command)
              bindings.push(`/${doc.command}`);
            if (typeof doc.tool === "string" && doc.tool)
              bindings.push(`tool:${doc.tool}`);
          }
        } catch {
          /* node count / bindings are cosmetic */
        }
        const bindingSuffix = bindings.length
          ? `  [${bindings.join(", ")}]`
          : "";
        return `  ${w.name}  (${w.scope}) — ${count} node(s)${bindingSuffix}`;
      });
      const latest = latestWorkflowRun(ctx);
      const latestLine = latest
        ? `\n\nLast run: ${latest.name} — ${latest.status}${
            latest.when ? ` (${latest.when})` : ""
          }`
        : "";
      const hiddenLine =
        hiddenProjectCount > 0
          ? `\n${hiddenProjectCount} project-scoped workflow(s) hidden (project not trusted — /trust to enable).`
          : "";
      ctx.ui?.notify?.(
        `Workflows:\n${lines.join("\n")}${latestLine}${hiddenLine}\n\nRun one with: /workflow <name> [json-args | raw-arg] (a single-arg workflow accepts the raw value)`,
        "info",
      );
    },
  });

  pi.registerCommand("workflow", {
    description: "Run a named workflow: /workflow <name> [json-args | raw-arg]",
    handler: async (args, ctx) => {
      // First non-space token = the workflow name; the REST OF THE LINE
      // is rawRest with only leading/trailing whitespace trimmed (internal
      // whitespace runs preserved — "hello -  world" stays "hello -  world"
      // for single-arg workflows).
      const line = String(args ?? "").trim();
      const m = /^(\S+)\s*([\s\S]*)$/.exec(line);
      const name = m ? m[1] : undefined;
      const rawRest = (m?.[2] ?? "").trim();
      if (!name) {
        ctx.ui?.notify?.(
          isSubagentProcess()
            ? "/workflow is interactive-only and is disabled in subagent mode."
            : "Usage: /workflow <name> [json-args | raw-arg]   (see /workflows for the list)",
          isSubagentProcess() ? "warning" : "info",
        );
        return;
      }
      await runWorkflowByName(pi, name, rawRest, ctx, {
        interactiveOnlyMessage: isSubagentProcess()
          ? "/workflow is interactive-only and is disabled in subagent mode."
          : undefined,
      });
    },
  });

  pi.registerCommand("workflow-edit", {
    description:
      "Open the TUI workflow editor (no name: pick / new; with a name: edit that def)",
    getArgumentCompletions: (prefix) => {
      // (1) Compute the prefix; empty / whitespace-only → null.
      const v = prefix.trim();
      if (!v || /\s/.test(v)) return null;
      // SEAM (ctx.cwd vs process.cwd()): the host's completion API is
      // prefix-only — RegisteredCommand.getArgumentCompletions receives
      // just the argumentPrefix string, no command ctx (so no ctx.cwd
      // either) — while the handler/editor below key off ctx.cwd.
      // process.cwd() is the only cwd the completer can see; it equals
      // the session project dir for interactive sessions (the process
      // starts in it — the same assumption registerWorkflowBindings
      // makes at load time). If the host ever gains a ctx-aware
      // completion signature, key off ctx.cwd here instead (the memo
      // already includes cwd in its key).
      let cwd: string;
      try {
        cwd = process.cwd();
      } catch {
        return null;
      }
      // (2) Memo hit on (cwd, within TTL) → serve the filtered memo. The
      // trust check is deliberately NOT on this hot path (it reads
      // settings + trust.json from disk per keystroke); the TTL bounds
      // staleness — a /trust from another surface shows within 2s.
      const memo = workflowEditCompletionMemo;
      if (
        memo &&
        memo.cwd === cwd &&
        Date.now() - memo.at < WORKFLOW_EDIT_COMPLETION_TTL_MS
      ) {
        return memo.names
          .filter((n) => n.startsWith(v))
          .map((n) => ({ value: n, label: n }));
      }
      // (3) Miss → cold path: trust check + disk listing (policy layer:
      // project-scope names only when trusted).
      let names: string[];
      try {
        names = visibleWorkflows(cwd).visible.map((w) => w.name);
      } catch {
        return null;
      }
      workflowEditCompletionMemo = { at: Date.now(), cwd, names };
      return names
        .filter((n) => n.startsWith(v))
        .map((n) => ({ value: n, label: n }));
    },
    handler: async (args, ctx) => {
      if (isSubagentProcess()) {
        ctx.ui?.notify?.(
          "/workflow-edit is interactive-only and is disabled in subagent mode.",
          "warning",
        );
        return;
      }
      const name = String(args ?? "").trim() || null;
      if (name !== null && !isValidWorkflowName(name)) {
        ctx.ui?.notify?.(
          `Usage: /workflow-edit [name]  (name: [a-z0-9][a-z0-9_-]*) — got "${name}"`,
          "error",
        );
        return;
      }
      await showWorkflowEditor(pi, name, ctx);
    },
  });

  pi.registerCommand("workflow-resume", {
    description:
      "Resume a stopped workflow run, reusing its completed nodes (no args: list resumable runs in this session)",
    handler: async (args, ctx) => {
      if (isSubagentProcess()) {
        ctx.ui?.notify?.(
          "/workflow-resume is interactive-only and is disabled in subagent mode.",
          "warning",
        );
        return;
      }
      const dir = sessionDelegationDir(ctx.sessionManager);
      const branch =
        (
          ctx.sessionManager as
            { getBranch?: () => unknown[] } | null | undefined
        )?.getBranch?.() ?? [];
      const resumable = dir ? resumableWorkflowRunsInBranch(branch, dir) : [];

      const arg = args?.trim();
      if (!arg) {
        if (resumable.length === 0) {
          ctx.ui?.notify?.(
            "No resumable workflow runs in this session (stopped runs with at least one persisted node output).",
            "info",
          );
          return;
        }
        const lines = resumable.map((r) => {
          const name = r.name ? ` “${r.name}”` : "";
          return `${r.runId} — workflow${name}, ${r.outcome}, last node: ${r.lastPhase}, completed: ${r.completedNodes.join(", ")}`;
        });
        ctx.ui?.notify?.(
          `Resumable workflow runs:\n${lines.join("\n")}\nUse /workflow-resume <runId> to continue one (completed nodes are reused, the rest is re-run).`,
          "info",
        );
        return;
      }

      const run = resumable.find((r) => r.runId === arg);
      if (!run) {
        ctx.ui?.notify?.(
          `No resumable workflow run with id “${arg}” in this session. Use /workflow-resume (no args) to list resumable runs, or open the session that ran the workflow.`,
          "warning",
        );
        return;
      }

      const marker = readRunStateByRunId(dir, run.runId);
      const name = run.name || marker?.commandArgs || marker?.prompt;
      if (!name) {
        ctx.ui?.notify?.(
          `Run ${run.runId} has no recorded workflow name — restart it by name with /workflow <name> instead.`,
          "warning",
        );
        return;
      }
      // Effective run args: the ORIGINAL run's (declared defaults applied),
      // persisted in the marker — so {{args.*}} refs render identically on
      // resume. Pre-resume runs lack workflowArgs: {} (the runner re-applies
      // declared defaults, same as a fresh run would).
      let resumeArgs: Record<string, string> = {};
      const markerArgs = marker?.workflowArgs;
      if (markerArgs && typeof markerArgs === "object") {
        resumeArgs = Object.fromEntries(
          Object.entries(markerArgs).filter(([, v]) => typeof v === "string"),
        );
      }
      // Seed values: each completed node's persisted output (JSON string |
      // string[]). A file that vanished or is malformed simply drops that
      // seed — the node re-runs (degradation, never a crash).
      const seedValues = new Map<string, string | string[]>();
      for (const nodeId of run.completedNodes) {
        const saved = readPhaseOutput(dir, run.runId, nodeId);
        if (saved === undefined) continue;
        try {
          const parsed: unknown = JSON.parse(saved);
          if (typeof parsed === "string") seedValues.set(nodeId, parsed);
          else if (
            Array.isArray(parsed) &&
            parsed.every((v) => typeof v === "string")
          )
            seedValues.set(nodeId, parsed);
        } catch {
          /* not JSON — the node re-runs */
        }
      }

      const cwd = ctx.cwd ?? process.cwd();
      const runCtx: WorkflowRunCtx = {
        cwd,
        signal: ctx.signal,
        delegationDir: dir,
        sessionManager: ctx.sessionManager,
        ui: {
          notify: ctx.ui?.notify,
          setWorkingMessage: ctx.ui?.setWorkingMessage,
          setWidget: ctx.ui?.setWidget,
          select: ctx.ui?.select,
        },
      };
      await executeWorkflowWithPreflight(
        {
          pi,
          ctx: runCtx,
          name,
          doc: null,
          args: resumeArgs,
          settings: resolveWorkflowSettings(cwd),
          runKey: workflowRunKey(ctx),
          resume: { fromRunId: run.runId, seedValues },
        },
        () => {
          const resolved = loadWorkflowWithScope(cwd, name);
          if (!resolved) {
            const refusal = workflowGateRefusal(cwd, name, "run");
            throw new WorkflowPreflightError(
              refusal ??
                `Workflow "${name}" not found (deleted or renamed?). Re-run it by name: /workflow ${name}`,
              refusal ? "warning" : "error",
            );
          }
          // Same fail-closed trust gate as the run path: resuming cannot
          // bypass it, and malformed project files fall through to the
          // resolved global/bundled document exactly like loadWorkflow.
          const refusal = workflowGateRefusal(cwd, name, resolved.scope, "run");
          if (refusal) throw new WorkflowPreflightError(refusal, "warning");
          if (seedValues.size > 0) {
            ctx.ui?.notify?.(
              `Resuming workflow ${run.runId}: reusing ${seedValues.size} completed node${seedValues.size === 1 ? "" : "s"}, re-running the rest (new run).`,
              "info",
            );
          }
          return { doc: resolved.doc, args: resumeArgs };
        },
        (failure) => {
          ctx.ui?.notify?.(failure.message, failure.level);
        },
      );
    },
  });

  pi.registerCommand("workflow-stop", {
    description:
      "Stop the in-flight workflow run(s) (abort all their subagents)",
    handler: async (_args, ctx) => {
      // Every active run for this session's runKey is aborted (concurrent
      // runs from the same session share the key — stopping only the
      // newest would orphan the rest).
      const stopped = stopWorkflowRun(workflowRunKey(ctx));
      ctx.ui?.notify?.(
        stopped > 1
          ? `Workflow stop requested — aborting ${stopped} in-flight runs.`
          : stopped === 1
            ? "Workflow stop requested — aborting the in-flight run."
            : "No in-flight workflow to stop.",
        stopped > 0 ? "info" : "warning",
      );
    },
  });

  pi.registerCommand("register-workflow-command", {
    description:
      "Bind a workflow to a slash command: /register-workflow-command <workflow> <command>",
    handler: async (args, ctx) => {
      if (isSubagentProcess()) {
        ctx.ui?.notify?.(
          "/register-workflow-command is interactive-only and is disabled in subagent mode.",
          "warning",
        );
        return;
      }
      const tokens = String(args ?? "")
        .trim()
        .split(/\s+/)
        .filter(Boolean);
      if (tokens.length !== 2) {
        ctx.ui?.notify?.(
          "Usage: /register-workflow-command <workflow> <command>",
          "info",
        );
        return;
      }
      applyWorkflowCommandBinding(pi, tokens[0], tokens[1], ctx);
    },
  });

  pi.registerCommand("unregister-workflow-command", {
    description:
      "Remove a workflow's command binding: /unregister-workflow-command <workflow>",
    handler: async (args, ctx) => {
      if (isSubagentProcess()) {
        ctx.ui?.notify?.(
          "/unregister-workflow-command is interactive-only and is disabled in subagent mode.",
          "warning",
        );
        return;
      }
      const tokens = String(args ?? "")
        .trim()
        .split(/\s+/)
        .filter(Boolean);
      if (tokens.length !== 1) {
        ctx.ui?.notify?.(
          "Usage: /unregister-workflow-command <workflow>",
          "info",
        );
        return;
      }
      applyWorkflowCommandUnbinding(tokens[0], ctx);
    },
  });

  pi.registerCommand("register-workflow-tool", {
    description:
      "Bind a workflow as an LLM-callable tool: /register-workflow-tool <workflow> <tool> <description>",
    handler: async (args, ctx) => {
      if (isSubagentProcess()) {
        ctx.ui?.notify?.(
          "/register-workflow-tool is interactive-only and is disabled in subagent mode.",
          "warning",
        );
        return;
      }
      const raw = String(args ?? "").trim();
      const tokens = raw.split(/\s+/).filter(Boolean);
      if (tokens.length < 3) {
        ctx.ui?.notify?.(
          "Usage: /register-workflow-tool <workflow> <tool> <description>",
          "info",
        );
        return;
      }
      // The description is everything after <tool> (whitespace-normalized).
      const description = raw.split(/\s+/).slice(2).join(" ");
      applyWorkflowToolBinding(pi, tokens[0], tokens[1], description, ctx);
    },
  });

  pi.registerCommand("unregister-workflow-tool", {
    description:
      "Remove a workflow's tool binding: /unregister-workflow-tool <workflow>",
    handler: async (args, ctx) => {
      if (isSubagentProcess()) {
        ctx.ui?.notify?.(
          "/unregister-workflow-tool is interactive-only and is disabled in subagent mode.",
          "warning",
        );
        return;
      }
      const tokens = String(args ?? "")
        .trim()
        .split(/\s+/)
        .filter(Boolean);
      if (tokens.length !== 1) {
        ctx.ui?.notify?.("Usage: /unregister-workflow-tool <workflow>", "info");
        return;
      }
      applyWorkflowToolUnbinding(tokens[0], ctx);
    },
  });

  // Load-time re-registration of persisted command/tool bindings (see
  // registerWorkflowBindings). At extension load the session's project dir
  // is the process cwd (the command path uses ctx.cwd for the same reason).
  registerWorkflowBindings(pi, process.cwd());
};

export default extension;
