/**
 * Workflow command surface — registers /workflows, /workflow,
 * /workflow-edit, /workflow-resume, /workflow-stop, and the
 * workflow-as-command / workflow-as-tool binding commands.
 *
 *   /workflows                                list available workflows (project + global)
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
import { readFileSync } from "node:fs";
import {
  newestWorkflowRunMarker,
  readPhaseOutput,
  readRunState,
  resumableWorkflowRunsInBranch,
  sessionDelegationDir,
} from "../_shared/delegation-log.js";
import { isSubagentProcess } from "../_shared/subagent-process.js";
import {
  WORKFLOW_BINDING_NAME_RE,
  isValidWorkflowName,
  listWorkflowsWithDocs,
  loadWorkflow,
  saveWorkflow,
  validateWorkflow,
  workflowScope,
} from "../_shared/workflow-def.mjs";
import {
  executeWorkflow,
  stopWorkflowRun,
  type WorkflowRunCtx,
} from "./runner.js";
import {
  resolveWorkflowSettings,
  runWorkflowByName,
  visibleWorkflows,
  workflowGateRefusal,
  type VisibleWorkflows,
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
function loadWorkflowForBinding(
  cwd: string,
  name: string,
  notify: BindingNotify,
): Record<string, unknown> | null {
  const doc = loadWorkflow(cwd, name);
  if (!doc) {
    notify(`Workflow "${name}" not found. See /workflows.`, "error");
    return null;
  }
  const v = validateWorkflow(doc);
  if (!v.ok) {
    notify(
      `Workflow "${name}" is invalid and cannot be bound: ${v.errors[0]}`,
      "error",
    );
    return null;
  }
  return doc;
}

/**
 * A command-name conflict check against pi.getCommands() (ANY source —
 * built-in, prompt, skill, or another extension). Returns a human-readable
 * reason, or null when the name is free. A binding never shadows an
 * existing command.
 */
function commandConflict(pi: ExtensionAPI, command: string): string | null {
  try {
    const existing = pi.getCommands().find((c) => c.name === command);
    if (existing)
      return `"/${command}" is already taken (source: ${existing.source})`;
  } catch {
    /* no command registry available — nothing can conflict */
  }
  return null;
}

/** A tool-name conflict check against pi.getAllTools() (any source). */
function toolConflict(pi: ExtensionAPI, tool: string): string | null {
  try {
    const existing = pi.getAllTools().find((t) => t.name === tool);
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
      if (isSubagentProcess()) {
        ctx.ui?.notify?.(
          `/${command} is interactive-only and is disabled in subagent mode.`,
          "warning",
        );
        return;
      }
      await runWorkflowByName(pi, name, String(rawArgs ?? ""), ctx);
    },
  });
}

/**
 * Derive the TypeBox parameters schema from a workflow's declared args:
 * each arg → Type.String() (carrying its per-arg description when present),
 * wrapped in Type.Optional(...) when the arg is not `required`.
 */
function workflowToolParameters(
  args: Record<string, { required?: unknown; description?: unknown }>,
): TSchema {
  const props: Record<string, TSchema> = {};
  const required: string[] = [];
  for (const [argName, decl] of Object.entries(args)) {
    const description =
      decl && typeof decl.description === "string" && decl.description !== ""
        ? decl.description
        : undefined;
    const base: TSchema = description
      ? Type.String({ description })
      : Type.String();
    if (decl && decl.required === true) {
      props[argName] = base;
      required.push(argName);
    } else {
      props[argName] = Type.Optional(base);
    }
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
      if (isSubagentProcess()) {
        return {
          content: [
            {
              type: "text",
              text: `Workflow "${name}" is interactive-only and is rejected in subagent mode.`,
            },
          ],
          details: {},
          isError: true,
        };
      }
      const cwd = tctx.cwd ?? process.cwd();
      // Re-load: the def may have changed (or been deleted) since load time.
      const freshDoc = loadWorkflow(cwd, name);
      if (!freshDoc) {
        return {
          content: [
            {
              type: "text",
              text: `Workflow "${name}" not found (deleted or renamed?).`,
            },
          ],
          details: {},
          isError: true,
        };
      }
      // Same fail-closed trust gate as the command path: an untrusted
      // project's project-scoped workflows are never run (tool or command).
      const refusal = workflowGateRefusal(cwd, name, "project", "run");
      if (refusal) {
        return {
          content: [
            {
              type: "text",
              text: refusal,
            },
          ],
          details: {},
          isError: true,
        };
      }
      const args: Record<string, string> = {};
      for (const [k, v] of Object.entries(params ?? {})) {
        if (typeof v === "string") args[k] = v;
      }
      const result = await executeWorkflow({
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
        doc: freshDoc,
        args,
        settings: resolveWorkflowSettings(cwd),
        runKey: workflowRunKey(tctx),
      });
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
  let list: { name: string; scope: "project" | "global" }[];
  try {
    // Fail-closed trust gate (policy layer): an untrusted project's
    // project-scope bindings are never registered at load (they cannot
    // be run — see projectWorkflowsTrusted).
    list = visibleWorkflows(cwd).visible;
  } catch {
    return;
  }
  const claimedCommands = new Set<string>();
  const claimedTools = new Set<string>();
  for (const { name, scope } of list) {
    try {
      const doc = loadWorkflow(cwd, name);
      if (!doc) continue; // malformed files are already filtered by listWorkflows
      const v = validateWorkflow(doc);
      if (!v.ok) {
        notify(
          `workflow "${name}" (${scope}): skipping command/tool bindings — invalid workflow: ${v.errors[0]}`,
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
          const conflict = commandConflict(pi, command);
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
          const conflict = toolConflict(pi, tool);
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
  const doc = loadWorkflowForBinding(cwd, name, notify);
  if (!doc) return;
  const conflict = commandConflict(pi, command);
  if (conflict) {
    notify(`Refusing to register: ${conflict}.`, "error");
    return;
  }
  doc.command = command;
  const scope = workflowScope(cwd, name) ?? "project";
  const saved = saveWorkflow(cwd, doc, scope);
  if (!saved.ok) {
    delete doc.command;
    notify(`Failed to persist the binding: ${saved.error}`, "error");
    return;
  }
  try {
    registerCommandBindingLive(pi, name, command);
  } catch (err) {
    notify(
      `Persisted the command binding, but live registration failed: ${
        err instanceof Error ? err.message : String(err)
      }`,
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
  const doc = loadWorkflowForBinding(cwd, name, notify);
  if (!doc) return;
  if (typeof doc.command !== "string" || doc.command.length === 0) {
    notify(`Workflow "${name}" has no command binding.`, "error");
    return;
  }
  const removed = doc.command;
  delete doc.command;
  const scope = workflowScope(cwd, name) ?? "project";
  const saved = saveWorkflow(cwd, doc, scope);
  if (!saved.ok) {
    doc.command = removed;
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
  const doc = loadWorkflowForBinding(cwd, name, notify);
  if (!doc) return;
  const conflict = toolConflict(pi, tool);
  if (conflict) {
    notify(`Refusing to register: ${conflict}.`, "error");
    return;
  }
  doc.tool = tool;
  doc.toolDescription = description;
  const scope = workflowScope(cwd, name) ?? "project";
  const saved = saveWorkflow(cwd, doc, scope);
  if (!saved.ok) {
    delete doc.tool;
    delete doc.toolDescription;
    notify(`Failed to persist the binding: ${saved.error}`, "error");
    return;
  }
  try {
    pi.registerTool(buildWorkflowToolDefinition(name, doc, pi));
  } catch (err) {
    notify(
      `Persisted the tool binding, but live registration failed: ${
        err instanceof Error ? err.message : String(err)
      }`,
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
  const doc = loadWorkflowForBinding(cwd, name, notify);
  if (!doc) return;
  if (typeof doc.tool !== "string" || doc.tool.length === 0) {
    notify(`Workflow "${name}" has no tool binding.`, "error");
    return;
  }
  const removed = doc.tool;
  delete doc.tool;
  delete doc.toolDescription;
  const scope = workflowScope(cwd, name) ?? "project";
  const saved = saveWorkflow(cwd, doc, scope);
  if (!saved.ok) {
    doc.tool = removed;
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
      "List available workflows (project + global) with their node count",
    handler: async (_args, ctx) => {
      const cwd = ctx.cwd ?? process.cwd();
      // Fail-closed trust gate (policy layer): an untrusted project's
      // project-scope workflows are hidden from the listing (they cannot
      // run until trust — /trust).
      let listing: VisibleWorkflows;
      try {
        listing = visibleWorkflows(cwd);
      } catch {
        ctx.ui?.notify?.("Could not list workflows.", "error");
        return;
      }
      const list = listing.visible;
      const hiddenProjectCount = listing.hiddenProjectCount;
      if (list.length === 0 && hiddenProjectCount === 0) {
        ctx.ui?.notify?.(
          "No workflows found. Add one under .little-coder/workflows/ (project) or ~/.little-coder/workflows/ (global).",
          "info",
        );
        return;
      }
      // Single pass: every workflow file is read+parsed at most once
      // (listWorkflowsWithDocs), so the per-row node counts and bindings below
      // never re-read a file visibleWorkflows already walked. A row's doc is
      // null when its governing file is not loadable — same fallback as the
      // old per-row loadWorkflow returned nothing.
      let docs: Map<string, Record<string, unknown> | null>;
      try {
        docs = new Map(
          listWorkflowsWithDocs(cwd).map((w) => [w.name, w.doc] as const),
        );
      } catch {
        ctx.ui?.notify?.("Could not list workflows.", "error");
        return;
      }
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
      if (isSubagentProcess()) {
        ctx.ui?.notify?.(
          "/workflow is interactive-only and is disabled in subagent mode.",
          "warning",
        );
        return;
      }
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
          "Usage: /workflow <name> [json-args | raw-arg]   (see /workflows for the list)",
          "info",
        );
        return;
      }
      await runWorkflowByName(pi, name, rawRest, ctx);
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

      const marker = readRunState(dir, run.runId);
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
      const doc = loadWorkflow(cwd, name);
      if (!doc) {
        ctx.ui?.notify?.(
          `Workflow "${name}" not found (deleted or renamed?). Re-run it by name: /workflow ${name}`,
          "error",
        );
        return;
      }
      // Same fail-closed trust gate as the run path: resuming cannot
      // bypass it.
      const refusal = workflowGateRefusal(cwd, name, "project", "run");
      if (refusal) {
        ctx.ui?.notify?.(refusal, "warning");
        return;
      }
      const settings = resolveWorkflowSettings(cwd);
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
      if (seedValues.size > 0) {
        ctx.ui?.notify?.(
          `Resuming workflow ${run.runId}: reusing ${seedValues.size} completed node${seedValues.size === 1 ? "" : "s"}, re-running the rest (new run).`,
          "info",
        );
      }
      await executeWorkflow({
        pi,
        ctx: runCtx,
        name,
        doc,
        args: resumeArgs,
        settings,
        runKey: workflowRunKey(ctx),
        resume: {
          fromRunId: run.runId,
          seedValues,
        },
      });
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
