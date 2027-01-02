import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_TODO_MODEL_PATTERNS,
  parseTodoConfig,
  readTodoConfig,
  shouldActivateTodo,
  todoModelMatches,
} from "./config.ts";

const originalEnv = {
  littleCoderTodo: process.env.LITTLE_CODER_TODO,
  todoModels: process.env.LITTLE_CODER_TODO_MODELS,
  upstream: process.env.PI_NEMOCHONK_TOOLS,
};

afterEach(() => {
  if (originalEnv.littleCoderTodo === undefined) {
    delete process.env.LITTLE_CODER_TODO;
  } else {
    process.env.LITTLE_CODER_TODO = originalEnv.littleCoderTodo;
  }
  if (originalEnv.todoModels === undefined) {
    delete process.env.LITTLE_CODER_TODO_MODELS;
  } else {
    process.env.LITTLE_CODER_TODO_MODELS = originalEnv.todoModels;
  }
  if (originalEnv.upstream === undefined) {
    delete process.env.PI_NEMOCHONK_TOOLS;
  } else {
    process.env.PI_NEMOCHONK_TOOLS = originalEnv.upstream;
  }
});

describe("todo configuration", () => {
  it("defaults to auto activation for NemoChonk and Mistral 5 Nano aliases", () => {
    const config = parseTodoConfig(undefined);
    expect(config.mode).toBe("auto");
    expect(config.patterns).toEqual(DEFAULT_TODO_MODEL_PATTERNS);
    expect(
      todoModelMatches(
        { provider: "llamacpp", id: "Mistral-5-Nano" },
        config.patterns,
      ),
    ).toBe(true);
    expect(
      todoModelMatches(
        { provider: "qengine", id: "nemochonk-spellbreak-dual" },
        config.patterns,
      ),
    ).toBe(true);
    expect(
      todoModelMatches(
        { provider: "openai", id: "gpt-4o-mini" },
        config.patterns,
      ),
    ).toBe(false);
  });

  it("accepts boolean, string, and object settings", () => {
    expect(parseTodoConfig(true).mode).toBe("on");
    expect(parseTodoConfig(false).mode).toBe("off");
    expect(parseTodoConfig("auto").mode).toBe("auto");
    expect(
      parseTodoConfig({ enabled: true, models: ["One", "two", "one"] }),
    ).toEqual({ mode: "on", patterns: ["one", "two"] });
    expect(parseTodoConfig({ patterns: "custom, other" }).patterns).toEqual([
      "custom",
      "other",
    ]);
  });

  it("supports wildcard and explicit model patterns", () => {
    expect(todoModelMatches({ id: "anything" }, ["*"])).toBe(true);
    expect(todoModelMatches({ id: "Custom-Model" }, ["custom"])).toBe(true);
    expect(todoModelMatches(undefined, ["*"])).toBe(false);
  });

  it("yields to plannotator plan approval and honors off mode", () => {
    const model = { id: "Mistral-5-Nano" };
    const auto = parseTodoConfig(undefined);
    expect(shouldActivateTodo(model, auto, ["read"])).toBe(true);
    expect(
      shouldActivateTodo(model, auto, ["read", "plannotator_submit_plan"]),
    ).toBe(false);
    expect(
      shouldActivateTodo(model, { mode: "off", patterns: ["*"] }, []),
    ).toBe(false);
    expect(
      shouldActivateTodo({ id: "other" }, { mode: "on", patterns: [] }, []),
    ).toBe(true);
  });

  it("honors little-coder env overrides and the upstream kill switch", () => {
    process.env.LITTLE_CODER_TODO = "off";
    process.env.LITTLE_CODER_TODO_MODELS = "Custom, other";
    expect(readTodoConfig(process.cwd())).toEqual({
      mode: "off",
      patterns: ["custom", "other"],
    });

    delete process.env.LITTLE_CODER_TODO;
    process.env.PI_NEMOCHONK_TOOLS = "0";
    expect(readTodoConfig(process.cwd()).mode).toBe("off");
  });
});
