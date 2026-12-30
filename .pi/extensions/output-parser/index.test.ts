import { describe, expect, it, vi } from "vitest";

import { createMockPi } from "../_shared/test-mock.ts";
import outputParser from "./index.ts";

type TurnEndHandler = (event: any, ctx: any) => Promise<void>;

function setup() {
  const mock = createMockPi();
  outputParser(mock.pi as any);
  const turnEnd = mock.handlers.turn_end?.[0] as TurnEndHandler;
  expect(turnEnd).toBeTypeOf("function");
  const ctx = { ui: { notify: vi.fn() } };
  return { ...mock, turnEnd, ctx };
}

const fencedRead = (path: string) =>
  `Here is the call:\n\`\`\`tool\n{"name":"Read","input":{"file_path":"${path}"}}\n\`\`\``;

describe("output-parser turn_end wiring", () => {
  it("suppresses text repair when Pi already emitted a native tool call", async () => {
    const { pi, turnEnd, ctx } = setup();
    await turnEnd(
      {
        message: {
          role: "assistant",
          content: [
            { type: "toolCall", name: "Read", arguments: { path: "/native" } },
            { type: "text", text: fencedRead("/text") },
          ],
        },
      },
      ctx,
    );

    expect(pi.sendUserMessage).not.toHaveBeenCalled();
    expect(ctx.ui.notify).not.toHaveBeenCalled();
  });

  it("nudges string assistant content back to native tool calling", async () => {
    const { pi, turnEnd, ctx } = setup();
    await turnEnd({ message: { content: fencedRead("/tmp/a.ts") } }, ctx);

    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("1 tool call(s) as text [Read]"),
      "info",
    );
    expect(pi.sendUserMessage).toHaveBeenCalledTimes(1);
    const [message, options] = vi.mocked(pi.sendUserMessage!).mock.calls[0];
    expect(message).toContain("NATIVE tool calls");
    expect(message).toContain("Read");
    expect(message).toContain("/tmp/a.ts");
    expect(options).toEqual({ deliverAs: "followUp" });
  });

  it("joins text blocks and reports every extracted call", async () => {
    const { pi, turnEnd, ctx } = setup();
    await turnEnd(
      {
        message: {
          content: [
            { type: "thinking", text: "ignore this" },
            { type: "text", text: fencedRead("/a") },
            {
              type: "text",
              text: '<tool_call>{"name":"Bash","input":{"command":"pwd"}}</tool_call>',
            },
          ],
        },
      },
      ctx,
    );

    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("2 tool call(s) as text [Read, Bash]"),
      "info",
    );
    const [message] = vi.mocked(pi.sendUserMessage!).mock.calls[0];
    expect(message).toContain("Read");
    expect(message).toContain("Bash");
    expect(message).toContain("pwd");
  });

  it("ignores missing messages, non-text content, and ordinary prose", async () => {
    const { pi, turnEnd, ctx } = setup();
    await turnEnd({ message: null }, ctx);
    await turnEnd(
      { message: { content: [{ type: "thinking", text: "x" }] } },
      ctx,
    );
    await turnEnd({ message: { content: { unexpected: true } } }, ctx);
    await turnEnd({ message: { content: "just a normal answer" } }, ctx);

    expect(pi.sendUserMessage).not.toHaveBeenCalled();
    expect(ctx.ui.notify).not.toHaveBeenCalled();
  });
});
