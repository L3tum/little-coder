import { afterEach, describe, expect, it, vi } from "vitest";

import { createMockPi } from "../_shared/test-mock.ts";
import finalizeWarn from "./index.ts";

type Handler = (event?: any, ctx?: any) => Promise<void>;

function setup() {
  const mock = createMockPi();
  finalizeWarn(mock.pi as any);
  const beforeAgentStart = mock.handlers.before_agent_start?.[0] as Handler;
  const turnStart = mock.handlers.turn_start?.[0] as Handler;
  expect(beforeAgentStart).toBeTypeOf("function");
  expect(turnStart).toBeTypeOf("function");
  const ctx = { ui: { notify: vi.fn() } };
  return { ...mock, beforeAgentStart, turnStart, ctx };
}

async function startRun(
  beforeAgentStart: Handler,
  maxTurns?: number,
): Promise<void> {
  await beforeAgentStart({
    systemPromptOptions:
      maxTurns === undefined ? {} : { littleCoder: { maxTurns } },
  });
}

const originalMaxTurns = process.env.LITTLE_CODER_MAX_TURNS;

afterEach(() => {
  if (originalMaxTurns === undefined) delete process.env.LITTLE_CODER_MAX_TURNS;
  else process.env.LITTLE_CODER_MAX_TURNS = originalMaxTurns;
  vi.restoreAllMocks();
});

describe("finalize-warn turn wiring", () => {
  it("queues one final-answer follow-up at the five-turn boundary and resets per run", async () => {
    const { pi, beforeAgentStart, turnStart, ctx } = setup();
    await startRun(beforeAgentStart, 10);

    for (let turn = 1; turn <= 5; turn++) await turnStart({}, ctx);
    expect(pi.sendUserMessage).not.toHaveBeenCalled();

    await turnStart({}, ctx);
    expect(pi.sendUserMessage).toHaveBeenCalledTimes(1);
    const [message, options] = vi.mocked(pi.sendUserMessage!).mock.calls[0];
    expect(message).toContain("You have 5 turns left");
    expect(message).toContain("Answer: <value>");
    expect(options).toEqual({ deliverAs: "followUp" });
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("5 turns left"),
      "info",
    );

    await turnStart({}, ctx);
    expect(pi.sendUserMessage).toHaveBeenCalledTimes(1);

    // A new agent run gets a fresh warning budget.
    await startRun(beforeAgentStart, 10);
    for (let turn = 1; turn <= 6; turn++) await turnStart({}, ctx);
    expect(pi.sendUserMessage).toHaveBeenCalledTimes(2);
  });

  it("does nothing when the cap is disabled or too small to give headroom", async () => {
    const { pi, beforeAgentStart, turnStart, ctx } = setup();

    await startRun(beforeAgentStart, 5);
    for (let turn = 0; turn < 8; turn++) await turnStart({}, ctx);
    expect(pi.sendUserMessage).not.toHaveBeenCalled();

    await startRun(beforeAgentStart, 0);
    for (let turn = 0; turn < 8; turn++) await turnStart({}, ctx);
    expect(pi.sendUserMessage).not.toHaveBeenCalled();
    expect(ctx.ui.notify).not.toHaveBeenCalled();
  });

  it("uses the environment cap when options are absent or invalid", async () => {
    process.env.LITTLE_CODER_MAX_TURNS = "8";
    const { pi, beforeAgentStart, turnStart, ctx } = setup();
    await startRun(beforeAgentStart);
    for (let turn = 0; turn < 4; turn++) await turnStart({}, ctx);
    expect(pi.sendUserMessage).toHaveBeenCalledTimes(1);

    process.env.LITTLE_CODER_MAX_TURNS = "not-a-number";
    await startRun(beforeAgentStart, Number.NaN);
    for (let turn = 0; turn < 8; turn++) await turnStart({}, ctx);
    expect(pi.sendUserMessage).toHaveBeenCalledTimes(1);
  });

  it("treats a missing or throwing sendUserMessage as a harmless SDK difference", async () => {
    const missing = setup();
    missing.pi.sendUserMessage = undefined;
    await startRun(missing.beforeAgentStart, 6);
    await missing.turnStart({}, missing.ctx);
    await missing.turnStart({}, missing.ctx);
    expect(missing.ctx.ui.notify).toHaveBeenCalledTimes(1);

    const throwing = setup();
    throwing.pi.sendUserMessage = vi.fn(() => {
      throw new Error("SDK does not support follow-ups");
    });
    await startRun(throwing.beforeAgentStart, 6);
    await throwing.turnStart({}, throwing.ctx);
    await expect(throwing.turnStart({}, throwing.ctx)).resolves.toBeUndefined();
    expect(throwing.ctx.ui.notify).toHaveBeenCalledTimes(1);
  });
});
