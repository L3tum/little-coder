import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  createReadToolDefinition,
  createWriteToolDefinition,
} from "@earendil-works/pi-coding-agent";

vi.mock("@earendil-works/pi-coding-agent", () => ({
  createReadToolDefinition: vi.fn(),
  createWriteToolDefinition: vi.fn(),
}));

import { createMockPi } from "../_shared/test-mock.ts";
import compatibility from "./index.ts";

const pathSchema = {
  type: "object",
  properties: { path: { type: "string" } },
};
const writeSchema = {
  type: "object",
  properties: {
    path: { type: "string" },
    content: { type: "string" },
  },
};

function makeTool(name: string, parameters: any = pathSchema) {
  return { name, parameters };
}

function setup() {
  const mock = createMockPi();
  const tools: any[] = [];
  (mock.pi as any).registerTool = vi.fn((tool: any) => {
    tools.push(tool);
    return tool;
  });
  (mock.pi as any).getAllTools = vi.fn(() => tools);

  vi.mocked(createReadToolDefinition).mockImplementation(
    () => makeTool("read") as any,
  );
  vi.mocked(createWriteToolDefinition).mockImplementation(
    () => makeTool("write", writeSchema) as any,
  );

  compatibility(mock.pi as any);
  const sessionStart = mock.handlers.session_start?.[0] as (
    event?: any,
    ctx?: any,
  ) => Promise<void>;
  const toolCall = mock.handlers.tool_call?.[0] as (
    event: any,
    ctx?: any,
  ) => Promise<void>;
  const turnEnd = mock.handlers.turn_end?.[0] as (
    event: any,
    ctx?: any,
  ) => Promise<void>;
  expect(sessionStart).toBeTypeOf("function");
  expect(toolCall).toBeTypeOf("function");
  expect(turnEnd).toBeTypeOf("function");

  return { ...mock, tools, sessionStart, toolCall, turnEnd };
}

function commandHandler(pi: any, name: string) {
  const call = pi.registerCommand.mock.calls.find(
    (args: any[]) => args[0] === name,
  );
  expect(call, `/${name} command should be registered`).toBeTruthy();
  return call[1].handler as (args: string, ctx: any) => Promise<void>;
}

function statsContext() {
  return { hasUI: true, ui: { notify: vi.fn() } };
}

async function startSession(mock: ReturnType<typeof setup>): Promise<void> {
  await mock.sessionStart({});
}

describe("compatibility extension composition root", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("wraps read/write prepareArguments before schema validation", async () => {
    const mock = setup();
    await startSession(mock);

    expect((mock.pi as any).registerTool).toHaveBeenCalledTimes(2);
    const read = mock.tools.find((tool) => tool.name === "read");
    const write = mock.tools.find((tool) => tool.name === "write");
    expect(read.prepareArguments({ file_path: "/tmp/a.ts" })).toEqual({
      path: "/tmp/a.ts",
    });
    expect(
      write.prepareArguments({ file_path: "/tmp/a.ts", content: "x" }),
    ).toEqual({ path: "/tmp/a.ts", content: "x" });

    const alreadyValid = { path: "/tmp/a.ts" };
    expect(read.prepareArguments(alreadyValid)).toBe(alreadyValid);
    expect(read.prepareArguments(null)).toBeNull();
    const array = [{ file_path: "/tmp/a.ts" }];
    expect(read.prepareArguments(array)).toBe(array);
    expect(read.prepareArguments("not-an-object")).toBe("not-an-object");
  });

  it("rewrites tool_call input in place and renders compatibility stats", async () => {
    const mock = setup();
    await startSession(mock);
    const event = { toolName: "read", input: { file_path: "/tmp/a.ts" } };
    const originalInput = event.input;

    await mock.toolCall(event, {});
    expect(event.input).toBe(originalInput);
    expect(event.input).toEqual({ path: "/tmp/a.ts" });

    // A second tool makes the per-tool ordering and counts observable.
    await mock.toolCall(
      { toolName: "write", input: { file_path: "/tmp/b.ts", content: "b" } },
      {},
    );
    await mock.toolCall(
      { toolName: "read", input: { file_path: "/tmp/c.ts" } },
      {},
    );

    const ctx = statsContext();
    await commandHandler(mock.pi, "compat-stats")("", ctx);
    const text = ctx.ui.notify.mock.calls[0][0];
    expect(text).toContain("toolCallsSeen: 3");
    expect(text).toContain("mutatedCalls: 3");
    expect(text).toContain("renamedKeys: 3");
    expect(text).toContain("read: 2");
    expect(text).toContain("write: 1");
    expect(text).toContain("file_path→path");
    expect(ctx.ui.notify.mock.calls[0][1]).toBe("info");
  });

  it("records array-wrap rewrites in compatibility stats", async () => {
    const mock = setup();
    await startSession(mock);
    mock.tools.push(
      makeTool("edit", {
        type: "object",
        properties: {
          edits: {
            type: "array",
            items: {
              type: "object",
              properties: {
                old_string: { type: "string" },
                new_string: { type: "string" },
              },
            },
          },
        },
      }),
    );

    await mock.toolCall({ toolName: "edit", input: { edits: undefined } }, {});
    const ctx = statsContext();
    await commandHandler(mock.pi, "compat-stats")("", ctx);
    const text = ctx.ui.notify.mock.calls[0][0];
    expect(text).toContain("arrayWraps: 1");
    expect(text).toContain("wrapped arrays: edits");
  });

  it("ignores malformed, unknown, and already-valid tool inputs", async () => {
    const mock = setup();
    await startSession(mock);

    await mock.toolCall({ toolName: "read", input: null }, {});
    await mock.toolCall({ toolName: "read", input: [] }, {});
    await mock.toolCall(
      { toolName: "not-registered", input: { file_path: "/tmp/a" } },
      {},
    );
    await mock.toolCall({ toolName: "read", input: { path: "/tmp/a" } }, {});

    const ctx = statsContext();
    await commandHandler(mock.pi, "compat-stats")("", ctx);
    const text = ctx.ui.notify.mock.calls[0][0];
    expect(text).toContain("toolCallsSeen: 4");
    expect(text).toContain("mutatedCalls: 0");
  });

  it("corrects an unknown native tool call with a steer message", async () => {
    const mock = setup();
    await startSession(mock);
    const ctx = { ui: { notify: vi.fn() } };
    await mock.turnEnd(
      {
        message: {
          stopReason: "error",
          errorMessage: "model failed",
          content: [
            {
              type: "toolCall",
              name: "Read",
              arguments: { file_path: "/tmp/a.ts" },
            },
          ],
        },
      },
      ctx,
    );

    expect(mock.pi.sendUserMessage).toHaveBeenCalledTimes(1);
    const [message, options] = vi.mocked(mock.pi.sendUserMessage!).mock
      .calls[0];
    expect(message).toContain("tool 'Read' should be 'read'");
    expect(message).toContain('"name":"read"');
    expect(options).toEqual({ deliverAs: "steer" });
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      "compatibility: corrected tool 'Read' → 'read'",
      "warning",
    );
  });

  it("corrects an unknown tool named in assistant text", async () => {
    const mock = setup();
    await startSession(mock);
    const ctx = { ui: { notify: vi.fn() } };
    await mock.turnEnd(
      {
        message: {
          stopReason: "error",
          errorMessage: "unknown tool",
          content: [
            { type: "text", text: "Unknown tool: Read." },
            { type: "text", text: "Please retry." },
          ],
        },
      },
      ctx,
    );

    expect(mock.pi.sendUserMessage).toHaveBeenCalledWith(
      expect.stringContaining("tool 'Read' should be 'read'"),
      { deliverAs: "steer" },
    );
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      "compatibility: corrected tool 'Read' → 'read'",
      "warning",
    );
  });

  it("suppresses steering for token-limit errors and non-error turns", async () => {
    const mock = setup();
    await startSession(mock);
    const ctx = { ui: { notify: vi.fn() } };
    const nativeCall = {
      type: "toolCall",
      name: "Read",
      arguments: { file_path: "/tmp/a.ts" },
    };

    await mock.turnEnd(
      {
        message: {
          stopReason: "error",
          errorMessage: "maximum output token limit reached",
          content: [nativeCall],
        },
      },
      ctx,
    );
    await mock.turnEnd(
      {
        message: {
          stopReason: "error",
          errorMessage: "other failure",
          content: [{ type: "text", text: "max_tokens exceeded" }],
        },
      },
      ctx,
    );
    await mock.turnEnd(
      {
        message: {
          stopReason: "stop",
          content: [nativeCall],
        },
      },
      ctx,
    );
    await mock.turnEnd(
      { message: { stopReason: "error", content: "plain text" } },
      ctx,
    );

    expect(mock.pi.sendUserMessage).not.toHaveBeenCalled();
    expect(ctx.ui.notify).not.toHaveBeenCalled();
  });

  it("keeps only the twelve most recent rewrite notes", async () => {
    const mock = setup();
    await startSession(mock);
    for (let i = 0; i < 13; i++)
      await mock.toolCall(
        { toolName: "read", input: { file_path: `/tmp/${i}` } },
        {},
      );

    const ctx = statsContext();
    await commandHandler(mock.pi, "compat-stats")("", ctx);
    const text = ctx.ui.notify.mock.calls[0][0];
    expect(text.match(/read: file_path→path/g)).toHaveLength(12);

    const silentCtx = { hasUI: false, ui: { notify: vi.fn() } };
    await commandHandler(mock.pi, "compat-stats")("", silentCtx);
    expect(silentCtx.ui.notify).not.toHaveBeenCalled();
  });
});
