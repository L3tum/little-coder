import { StringEnum, Type, type Static } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { readTodoConfig, shouldActivateTodo, type ModelRef } from "./config.ts";
import {
  normalize,
  renderTodoLine,
  renderTodoList,
  validateWrite,
  type Todo,
  type TodoDetails,
  type TodoPriority,
  type TodoStatus,
} from "./todo-logic.ts";
import { TODO_PROMPT_GUIDELINES, withTodoGuidance } from "./prompt.ts";

const TOOL_NAME = "todo";

const TodoItemSchema = Type.Object({
  id: Type.String({
    description: "Stable unique identifier for the task, reused across updates",
  }),
  content: Type.String({ description: "Brief description of the task" }),
  status: Type.Optional(
    StringEnum(["pending", "in_progress", "completed", "cancelled"] as const, {
      description:
        "Current status: pending, in_progress, completed, or cancelled",
    }),
  ),
  priority: Type.Optional(
    StringEnum(["high", "medium", "low"] as const, {
      description: "Priority level: high, medium, or low",
    }),
  ),
});

const todoParameters = Type.Object({
  action: StringEnum(["read", "write"] as const, {
    description: "Required on every call: read the list or replace it",
  }),
  todos: Type.Optional(
    Type.Array(TodoItemSchema, {
      description:
        "Required when action='write': the complete replacement todo list",
    }),
  ),
});

type TodoInputItem = {
  id: string;
  content: string;
  status?: TodoStatus;
  priority?: TodoPriority;
};

type TodoInput = {
  action: "read" | "write";
  todos?: TodoInputItem[];
};

type TodoParams = Static<typeof todoParameters>;

export default function todoExtension(pi: ExtensionAPI) {
  let todos: Todo[] = [];
  let lastCwd = process.cwd();
  let lastModel: ModelRef | undefined;

  const snapshot = (): Todo[] => todos.map((todo) => ({ ...todo }));
  const details = (verb: string): TodoDetails => ({
    verb,
    todos: snapshot(),
    total_count: todos.length,
  });

  // Rebuild only from the active branch. Alternative branches must not leak
  // their todo state into the current one.
  const reconstruct = (ctx: {
    sessionManager: { getBranch(): unknown[] };
  }): void => {
    todos = [];
    for (const entry of ctx.sessionManager.getBranch()) {
      const candidate = entry as {
        type?: string;
        message?: {
          role?: string;
          toolName?: string;
          isError?: boolean;
          details?: unknown;
        };
      };
      if (
        candidate.type !== "message" ||
        candidate.message?.role !== "toolResult" ||
        candidate.message.toolName !== TOOL_NAME ||
        candidate.message.isError === true
      ) {
        continue;
      }
      const saved = candidate.message.details as
        Partial<TodoDetails> | undefined;
      if (saved?.verb && Array.isArray(saved.todos)) {
        try {
          todos = validateWrite(saved.todos);
        } catch {
          // Keep the last valid branch state when a persisted result is bad.
        }
      }
    }
  };

  const isPlannotatorPlanning = (ctx: {
    sessionManager: { getBranch(): unknown[] };
  }): boolean => {
    let phase: unknown;
    for (const entry of ctx.sessionManager.getBranch()) {
      const candidate = entry as {
        type?: string;
        customType?: string;
        data?: { phase?: unknown };
      };
      if (
        candidate.type === "custom" &&
        candidate.customType === "plannotator"
      ) {
        phase = candidate.data?.phase;
      }
    }
    return phase === "planning";
  };

  // Pi 0.85.1 auto-activates extension tools during registration. This sync
  // is therefore the source of truth for the model-specific active set.
  // `plannerPlanning` comes from the session branch during session start and
  // turn hooks; the active-tool fallback covers contexts without a branch.
  const sync = (
    model: ModelRef | undefined,
    cwd: string,
    plannerPlanning?: boolean,
  ): boolean => {
    const active = pi.getActiveTools();
    const decisionTools =
      plannerPlanning === false
        ? active.filter((name) => name !== "plannotator_submit_plan")
        : active;
    const want =
      plannerPlanning === true
        ? false
        : shouldActivateTodo(model, readTodoConfig(cwd), decisionTools);
    const has = active.includes(TOOL_NAME);
    const available = pi.getAllTools().some((tool) => tool.name === TOOL_NAME);
    if (want && !has && available) {
      pi.setActiveTools([...new Set([...active, TOOL_NAME])]);
    } else if (!want && has) {
      pi.setActiveTools(active.filter((name) => name !== TOOL_NAME));
    }
    return pi.getActiveTools().includes(TOOL_NAME);
  };

  pi.registerTool({
    name: TOOL_NAME,
    label: "Todo",
    description:
      "Maintain a task list for the current work. Use 'write' with the complete list " +
      "to record the steps of a multi-step task; 'read' to view the current list.",
    promptSnippet:
      "Track multi-step work in a todo list (action: read | write)",
    promptGuidelines: [...TODO_PROMPT_GUIDELINES],
    parameters: todoParameters,
    prepareArguments(args) {
      if (typeof args === "string") {
        try {
          return JSON.parse(args) as TodoParams;
        } catch {
          // Let Pi's schema validation report malformed JSON unchanged.
          return args as unknown as TodoParams;
        }
      }
      return args as unknown as TodoParams;
    },
    // The list is shared mutable state; serialize calls that mutate it.
    executionMode: "sequential",
    async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
      const input = (params ?? {}) as unknown as TodoInput;
      if (input.action === "read") {
        return {
          content: [{ type: "text" as const, text: renderTodoList(todos) }],
          details: details("Retrieved"),
        };
      }
      const next = validateWrite(input.todos);
      todos = next;
      return {
        content: [
          { type: "text" as const, text: `Updated ${todos.length} todos` },
        ],
        details: details("Updated"),
      };
    },
    renderCall(args, theme) {
      const input = (args ?? {}) as unknown as Partial<TodoInput>;
      const action = typeof input.action === "string" ? input.action : "";
      let line = theme.fg("toolTitle", theme.bold("todo "));
      line += theme.fg("muted", action);
      if (input.action === "write" && Array.isArray(input.todos)) {
        line += theme.fg("dim", ` (${input.todos.length} items)`);
      }
      return new Text(line, 0, 0);
    },
    renderResult(result, { expanded }, theme) {
      const saved = result.details as Partial<TodoDetails> | undefined;
      if ((result as { isError?: boolean }).isError === true || !saved) {
        const first = result.content?.[0];
        const text = first?.type === "text" ? first.text : "Updated todos";
        return new Text(text, 0, 0);
      }
      // Normalize persisted details as well as live input so a malformed
      // session entry cannot break the renderer.
      const items = normalize(Array.isArray(saved.todos) ? saved.todos : []);
      const verb = typeof saved.verb === "string" ? saved.verb : "Updated";
      const lines = [theme.fg("success", `✓ ${verb} ${items.length} todos`)];
      const shown = expanded ? items : items.slice(0, 6);
      for (const todo of shown) {
        lines.push(theme.fg("dim", `  ${renderTodoLine(todo)}`));
      }
      if (shown.length < items.length) {
        lines.push(theme.fg("dim", `  · +${items.length - shown.length} more`));
      }
      return new Text(lines.join("\n"), 0, 0);
    },
  });

  pi.registerCommand("todo", {
    description: "Show the current todo list",
    handler: async (_args, ctx) => {
      ctx.ui.notify(
        todos.length > 0
          ? todos.map(renderTodoLine).join("\n")
          : "todo: (no todos)",
        "info",
      );
    },
  });

  pi.on("session_start", async (_event, ctx) => {
    lastCwd = ctx.cwd;
    lastModel = ctx.model;
    reconstruct(ctx);
    sync(ctx.model, lastCwd, isPlannotatorPlanning(ctx));
  });

  pi.on("session_tree", async (_event, ctx) => {
    lastCwd = ctx.cwd;
    lastModel = ctx.model ?? lastModel;
    reconstruct(ctx);
    sync(lastModel, lastCwd, isPlannotatorPlanning(ctx));
  });

  pi.on("model_select", async (event, ctx) => {
    lastCwd = ctx.cwd ?? lastCwd;
    lastModel = event.model;
    const planning = ctx.sessionManager
      ? isPlannotatorPlanning(ctx)
      : undefined;
    sync(event.model, lastCwd, planning);
  });

  // Plannotator changes the active tool set while entering/leaving its
  // phases. Re-evaluate before each turn so todo never competes with plan
  // approval and settings/env changes take effect without a restart.
  pi.on("before_agent_start", async (event, ctx) => {
    lastCwd = ctx.cwd;
    lastModel = ctx.model ?? lastModel;
    const planning = ctx.sessionManager
      ? isPlannotatorPlanning(ctx)
      : undefined;
    const active = sync(lastModel, lastCwd, planning);
    const systemPrompt = withTodoGuidance(event.systemPrompt, active);
    return systemPrompt === undefined ? undefined : { systemPrompt };
  });
}
