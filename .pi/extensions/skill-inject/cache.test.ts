import { beforeEach, describe, expect, it, vi } from "vitest";

const estimateTokensMock = vi.hoisted(() =>
  vi.fn((chars: number) => Math.ceil(chars / 3.5)),
);

vi.mock("../_shared/token-estimate.ts", () => ({
  estimateTokens: estimateTokensMock,
}));

import skillInject from "./index.ts";

function makePi() {
  const commands = new Map<
    string,
    { handler: (args?: string, ctx?: any) => Promise<void> }
  >();
  const events = new Map<string, (...args: any[]) => any>();
  const pi: any = {
    registerCommand: (name: string, definition: any) =>
      commands.set(name, definition),
    registerTool: () => {},
    on: (event: string, handler: (...args: any[]) => any) =>
      events.set(event, handler),
    sendUserMessage: vi.fn(),
  };
  return { pi, commands, events };
}

const ctx = () => ({
  hasUI: false,
  ui: { notify: vi.fn() },
});

beforeEach(() => {
  estimateTokensMock.mockClear();
});

describe("skill-inject metadata and token-cost caching", () => {
  it("reuses explicit prompts and estimates the base prompt once per turn", async () => {
    const { pi, commands, events } = makePi();
    skillInject(pi);

    // A second extension initialization must not parse/re-estimate the catalog.
    const catalogEstimates = estimateTokensMock.mock.calls.length;
    skillInject(makePi().pi);
    expect(estimateTokensMock.mock.calls.length).toBe(catalogEstimates);

    estimateTokensMock.mockClear();
    const explicit = commands.get("skill:read-guidance")!;
    await explicit.handler("", ctx());
    await explicit.handler("", ctx());
    expect(pi.sendUserMessage).toHaveBeenCalledTimes(2);
    expect(estimateTokensMock).toHaveBeenCalledTimes(1);

    estimateTokensMock.mockClear();
    const beforeAgentStart = events.get("before_agent_start")!;
    const event = {
      systemPrompt: "base prompt",
      prompt: "hello",
      systemPromptOptions: {
        littleCoder: {
          contextLimit: 100_000,
          knowledgeTokenBudget: 0,
          skillTokenBudget: 0,
        },
      },
    };
    await beforeAgentStart(event, ctx());
    await beforeAgentStart(event, ctx());
    expect(estimateTokensMock).toHaveBeenCalledTimes(2);
  });
});
