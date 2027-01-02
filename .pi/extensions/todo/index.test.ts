import { afterEach, beforeEach, describe, expect, it } from "vitest";
import todoExtension from "./index.ts";

type AnyFn = (...args: any[]) => any;

const savedEnv = {
  littleCoderTodo: process.env.LITTLE_CODER_TODO,
  todoModels: process.env.LITTLE_CODER_TODO_MODELS,
  upstream: process.env.PI_NEMOCHONK_TOOLS,
};

beforeEach(() => {
  process.env.LITTLE_CODER_TODO = "auto";
  process.env.LITTLE_CODER_TODO_MODELS = "nemochonk,mistral-5-nano,m5n";
  delete process.env.PI_NEMOCHONK_TOOLS;
});

afterEach(() => {
  for (const [key, value] of Object.entries({
    LITTLE_CODER_TODO: savedEnv.littleCoderTodo,
    LITTLE_CODER_TODO_MODELS: savedEnv.todoModels,
    PI_NEMOCHONK_TOOLS: savedEnv.upstream,
  })) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function makeHarness(initialActive: string[] = ["read", "bash"]) {
  const handlers = new Map<string, AnyFn[]>();
  const tools: any[] = [];
  const commands: any[] = [];
  let active = [...initialActive];
  const pi = {
    on(event: string, handler: AnyFn) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
    registerTool(definition: any) {
      tools.push(definition);
    },
    registerCommand(name: string, options: any) {
      commands.push({ name, ...options });
    },
    getActiveTools() {
      return [...active];
    },
    getAllTools() {
      return tools.map((tool) => ({ name: tool.name }));
    },
    setActiveTools(names: string[]) {
      active = [...names];
    },
  };
  todoExtension(pi as any);
  const fire = async (event: string, payload: any, ctx: any) => {
    const results = [];
    for (const handler of handlers.get(event) ?? []) {
      results.push(await handler(payload, ctx));
    }
    return results;
  };
  return {
    pi,
    tools,
    commands,
    fire,
    getActive: () => [...active],
    setActive: (names: string[]) => {
      active = [...names];
    },
  };
}

const NEMO = { provider: "qengine", id: "nemochonk-spellbreak-dual" };
const MISTRAL = { provider: "llamacpp", id: "Mistral-5-Nano" };
const OTHER = { provider: "openai", id: "gpt-4o-mini" };
const FOUR = [
  {
    id: "inspect",
    content: "Inspect app.py",
    status: "in_progress",
    priority: "high",
  },
  { id: "impl", content: "Add config", status: "pending", priority: "high" },
  { id: "test", content: "Add test", status: "pending", priority: "medium" },
  { id: "verify", content: "Run tests", status: "pending", priority: "medium" },
];

function ctxWith(model: any, branch: any[] = []) {
  return {
    model,
    cwd: "/tmp/todo-test",
    sessionManager: { getBranch: () => branch },
  };
}

const toolResultEntry = (
  todos: any[],
  opts: { isError?: boolean; verb?: string } = {},
) => ({
  type: "message",
  message: {
    role: "toolResult",
    toolName: "todo",
    isError: opts.isError ?? false,
    details: {
      verb: opts.verb ?? "Updated",
      todos,
      total_count: todos.length,
    },
  },
});

const plannotatorEntry = (phase: string) => ({
  type: "custom",
  customType: "plannotator",
  data: { phase },
});

const run = (tool: any, params: any) =>
  tool.execute("call-id", params, undefined, undefined, {});
const textOf = (result: any) =>
  result.content.map((part: any) => part.text).join("\n");
const getTool = (harness: ReturnType<typeof makeHarness>) =>
  harness.tools.find((tool) => tool.name === "todo");

describe("todo extension registration and activation", () => {
  it("registers the tool and command with sequential execution", () => {
    const harness = makeHarness();
    const tool = getTool(harness);
    expect(tool).toBeDefined();
    expect(tool.defaultActive).toBeUndefined();
    expect(tool.executionMode).toBe("sequential");
    expect(tool.promptSnippet).toContain("todo");
    expect(tool.promptGuidelines.length).toBeGreaterThan(0);
    expect(harness.commands.some((command) => command.name === "todo")).toBe(
      true,
    );
  });

  it("activates for NemoChonk and Mistral-5-Nano aliases", async () => {
    for (const model of [NEMO, MISTRAL]) {
      const harness = makeHarness();
      await harness.fire("session_start", {}, ctxWith(model));
      expect(harness.getActive()).toContain("todo");
      expect(harness.getActive()).toContain("read");
      expect(harness.getActive()).toContain("bash");
    }
  });

  it("stays inactive for other models and follows model switches", async () => {
    const harness = makeHarness(["read", "todo"]);
    await harness.fire("session_start", {}, ctxWith(OTHER));
    expect(harness.getActive()).not.toContain("todo");
    await harness.fire("model_select", { model: NEMO }, ctxWith(NEMO));
    expect(harness.getActive()).toContain("todo");
    await harness.fire("model_select", { model: OTHER }, ctxWith(OTHER));
    expect(harness.getActive()).not.toContain("todo");
  });

  it("removes an already-active tool when the kill switch is set", async () => {
    process.env.PI_NEMOCHONK_TOOLS = "0";
    const harness = makeHarness(["read", "todo"]);
    await harness.fire("session_start", {}, ctxWith(NEMO));
    expect(harness.getActive()).toEqual(["read"]);
    await harness.fire("model_select", { model: NEMO }, ctxWith(NEMO));
    expect(harness.getActive()).toEqual(["read"]);
  });

  it("re-evaluates activation before a turn", async () => {
    const harness = makeHarness(["read"]);
    await harness.fire("session_start", {}, ctxWith(OTHER));
    process.env.LITTLE_CODER_TODO = "on";
    await harness.fire(
      "before_agent_start",
      { systemPrompt: "base prompt" },
      ctxWith(OTHER),
    );
    expect(harness.getActive()).toContain("todo");
    process.env.LITTLE_CODER_TODO = "off";
    await harness.fire(
      "before_agent_start",
      { systemPrompt: "base prompt" },
      ctxWith(OTHER),
    );
    expect(harness.getActive()).not.toContain("todo");
  });

  it("yields to plannotator planning and resumes during execution", async () => {
    const harness = makeHarness(["read", "todo", "plannotator_submit_plan"]);
    await harness.fire(
      "session_start",
      {},
      ctxWith(MISTRAL, [plannotatorEntry("planning")]),
    );
    expect(harness.getActive()).not.toContain("todo");
    harness.setActive(["read", "plannotator_mark_done"]);
    await harness.fire(
      "before_agent_start",
      { systemPrompt: "base prompt" },
      ctxWith(MISTRAL),
    );
    expect(harness.getActive()).toContain("todo");
  });

  it("does not mistake plannotator's idle pre-active tools for planning", async () => {
    const harness = makeHarness(["read", "plannotator_submit_plan"]);
    await harness.fire("session_start", {}, ctxWith(MISTRAL));
    expect(harness.getActive()).toContain("todo");
  });

  it("uses branch planning state when the submit tool is filtered out", async () => {
    const harness = makeHarness(["read"]);
    const branch = [plannotatorEntry("planning")];
    await harness.fire("session_start", {}, ctxWith(MISTRAL, branch));
    await harness.fire(
      "before_agent_start",
      { systemPrompt: "base prompt" },
      ctxWith(MISTRAL, branch),
    );
    await harness.fire(
      "model_select",
      { model: MISTRAL },
      ctxWith(MISTRAL, branch),
    );
    expect(harness.getActive()).not.toContain("todo");
  });

  it("keeps todo active on idle turn hooks with pre-active planner tools", async () => {
    const harness = makeHarness(["read", "plannotator_submit_plan"]);
    await harness.fire("session_start", {}, ctxWith(MISTRAL));
    await harness.fire(
      "before_agent_start",
      { systemPrompt: "base prompt" },
      ctxWith(MISTRAL),
    );
    await harness.fire("model_select", { model: MISTRAL }, ctxWith(MISTRAL));
    expect(harness.getActive()).toContain("todo");
  });

  it("adds and removes todo guidance with the active tool set", async () => {
    const harness = makeHarness(["read"]);
    const [added] = await harness.fire(
      "before_agent_start",
      { systemPrompt: "base prompt" },
      ctxWith(MISTRAL),
    );
    expect(added.systemPrompt).toContain("## Todo tracking");
    const [unchanged] = await harness.fire(
      "before_agent_start",
      { systemPrompt: added.systemPrompt },
      ctxWith(MISTRAL),
    );
    expect(unchanged).toBeUndefined();
    process.env.LITTLE_CODER_TODO = "off";
    const [removed] = await harness.fire(
      "before_agent_start",
      { systemPrompt: added.systemPrompt },
      ctxWith(MISTRAL),
    );
    expect(removed.systemPrompt).not.toContain("## Todo tracking");
  });
});

describe("todo state and execution", () => {
  it("writes and reads a complete list", async () => {
    const harness = makeHarness();
    const tool = getTool(harness);
    const write = await run(tool, { action: "write", todos: FOUR });
    expect(write.details.verb).toBe("Updated");
    expect(write.details.total_count).toBe(4);
    const read = await run(tool, { action: "read" });
    expect(textOf(read)).toContain("[in_progress] inspect: Inspect app.py");
    expect(textOf(read)).toContain("[pending] verify: Run tests");
  });

  it("reads an empty list and rejects invalid writes", async () => {
    const harness = makeHarness();
    const tool = getTool(harness);
    expect(textOf(await run(tool, { action: "read" }))).toBe("(no todos)");
    await expect(
      run(tool, {
        action: "write",
        todos: [
          { id: "a", content: "one" },
          { id: "a", content: "two" },
        ],
      }),
    ).rejects.toThrow(/IDs must be unique/);
    await expect(
      run(tool, {
        action: "write",
        todos: [
          { id: "a", content: "one", status: "in_progress" },
          { id: "b", content: "two", status: "in_progress" },
        ],
      }),
    ).rejects.toThrow(/only one task may be in_progress/);
    await expect(run(tool, { action: "write" })).rejects.toThrow(
      /todos` is required/,
    );
  });

  it("reconstructs the last successful list from the active branch", async () => {
    const harness = makeHarness();
    const later = [
      { id: "only", content: "Only task", status: "pending", priority: "low" },
    ];
    await harness.fire(
      "session_start",
      {},
      ctxWith(NEMO, [
        toolResultEntry(FOUR),
        toolResultEntry(FOUR, { isError: true }),
        toolResultEntry(later),
      ]),
    );
    const read = await run(getTool(harness), { action: "read" });
    expect(read.details.total_count).toBe(1);
    expect(textOf(read)).toContain("only: Only task");
  });

  it("skips corrupt persisted lists without losing the last valid state", async () => {
    const harness = makeHarness();
    const duplicate = [
      { id: "a", content: "one" },
      { id: "a", content: "two" },
    ];
    const tooMany = Array.from({ length: 101 }, (_, index) => ({
      id: String(index),
      content: `task ${index}`,
    }));
    const twoActive = [
      { id: "a", content: "one", status: "in_progress" },
      { id: "b", content: "two", status: "in_progress" },
    ];
    await harness.fire(
      "session_start",
      {},
      ctxWith(NEMO, [
        toolResultEntry(FOUR),
        toolResultEntry(duplicate),
        toolResultEntry(tooMany),
        toolResultEntry(twoActive),
      ]),
    );
    const read = await run(getTool(harness), { action: "read" });
    expect(read.details.total_count).toBe(4);
    expect(textOf(read)).toContain("inspect: Inspect app.py");
  });

  it("rebuilds state on session tree changes", async () => {
    const harness = makeHarness();
    await harness.fire("session_start", {}, ctxWith(NEMO));
    await run(getTool(harness), { action: "write", todos: FOUR });
    const other = [
      { id: "a", content: "Alpha", status: "pending", priority: "low" },
    ];
    await harness.fire(
      "session_tree",
      {},
      ctxWith(NEMO, [toolResultEntry(other)]),
    );
    const read = await run(getTool(harness), { action: "read" });
    expect(read.details.total_count).toBe(1);
    expect(textOf(read)).toContain("a: Alpha");
  });

  it("parses JSON-string arguments and passes objects through", () => {
    const harness = makeHarness();
    const tool = getTool(harness);
    expect(tool.prepareArguments('{"action":"read"}')).toEqual({
      action: "read",
    });
    const object = { action: "read" };
    expect(tool.prepareArguments(object)).toBe(object);
    expect(tool.prepareArguments("not json")).toBe("not json");
  });
});

describe("todo rendering and command", () => {
  const theme = {
    fg: (_color: string, text: string) => text,
    bold: (text: string) => text,
  } as any;

  it("renders calls and collapsed/expanded results", async () => {
    const harness = makeHarness();
    const tool = getTool(harness);
    const call = tool
      .renderCall({ action: "write", todos: FOUR }, theme)
      .render(200)
      .join("\n");
    expect(call).toContain("todo write (4 items)");
    const result = {
      details: { verb: "Updated", todos: FOUR, total_count: FOUR.length },
    };
    const collapsed = tool
      .renderResult(result, { expanded: false }, theme)
      .render(200)
      .join("\n");
    expect(collapsed).toContain("✓ Updated 4 todos");
    expect(collapsed).toContain("inspect");
    const many = Array.from({ length: 8 }, (_, index) => ({
      id: String(index),
      content: `task ${index}`,
      status: "pending",
      priority: "medium",
    }));
    const collapsedMany = tool
      .renderResult(
        { details: { verb: "Updated", todos: many, total_count: 8 } },
        { expanded: false },
        theme,
      )
      .render(200)
      .join("\n");
    expect(collapsedMany).toContain("+2 more");
    const expandedMany = tool
      .renderResult(
        { details: { verb: "Updated", todos: many, total_count: 8 } },
        { expanded: true },
        theme,
      )
      .render(200)
      .join("\n");
    expect(expandedMany).not.toContain("more");
  });

  it("does not throw for malformed persisted result details", () => {
    const harness = makeHarness();
    const tool = getTool(harness);
    expect(() =>
      tool
        .renderResult(
          { details: { verb: "Updated" }, content: [] },
          { expanded: false },
          theme,
        )
        .render(200),
    ).not.toThrow();
  });

  it("renders Pi error results as errors instead of successful updates", () => {
    const harness = makeHarness();
    const tool = getTool(harness);
    const output = tool
      .renderResult(
        {
          isError: true,
          details: { verb: "Updated", todos: [], total_count: 0 },
          content: [{ type: "text", text: "duplicate todo IDs" }],
        },
        { expanded: false },
        theme,
      )
      .render(200)
      .join("\n");
    expect(output).toContain("duplicate todo IDs");
    expect(output).not.toContain("✓ Updated");
  });

  it("prints the list through /todo", async () => {
    const harness = makeHarness();
    const command = harness.commands.find((entry) => entry.name === "todo");
    const notices: string[] = [];
    const ctx = { ui: { notify: (message: string) => notices.push(message) } };
    await command.handler("", ctx);
    expect(notices[0]).toBe("todo: (no todos)");
    await run(getTool(harness), { action: "write", todos: FOUR });
    await command.handler("", ctx);
    expect(notices[1]).toContain("▶ inspect: Inspect app.py");
  });
});
