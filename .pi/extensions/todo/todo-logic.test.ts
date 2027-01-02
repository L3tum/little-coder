import { describe, expect, it } from "vitest";
import {
  MAX_TODOS,
  normalize,
  renderTodoLine,
  renderTodoList,
  validateWrite,
} from "./todo-logic.ts";

describe("todo normalization", () => {
  it("fills defaults for missing status and priority", () => {
    expect(
      normalize([
        { id: "inspect", content: "Read app.py", status: "in_progress" },
        { id: "test", content: "Add a test" },
      ]),
    ).toEqual([
      {
        id: "inspect",
        content: "Read app.py",
        status: "in_progress",
        priority: "medium",
      },
      {
        id: "test",
        content: "Add a test",
        status: "pending",
        priority: "medium",
      },
    ]);
  });

  it("drops malformed items and ignores unknown enum values", () => {
    expect(
      normalize([
        { id: "ok", content: "fine" },
        { id: "no-content" },
        { content: "no-id" },
        null,
        42,
        { id: "bad", content: "x", status: "weird", priority: "urgent" },
      ]),
    ).toEqual([
      { id: "ok", content: "fine", status: "pending", priority: "medium" },
      { id: "bad", content: "x", status: "pending", priority: "medium" },
    ]);
  });

  it("returns an empty list for non-arrays", () => {
    expect(normalize(undefined)).toEqual([]);
    expect(normalize("nope")).toEqual([]);
    expect(normalize({})).toEqual([]);
  });
});

describe("todo write validation", () => {
  it("requires a list and string id/content on every item", () => {
    expect(() => validateWrite(undefined)).toThrow(/todos` is required/);
    expect(() => validateWrite([{ id: "a" }])).toThrow(
      /every item needs a string/,
    );
  });

  it("rejects duplicate ids", () => {
    expect(() =>
      validateWrite([
        { id: "a", content: "one" },
        { id: "a", content: "two" },
      ]),
    ).toThrow(/IDs must be unique/);
  });

  it("allows at most one in-progress item", () => {
    expect(() =>
      validateWrite([
        { id: "a", content: "one", status: "in_progress" },
        { id: "b", content: "two", status: "in_progress" },
      ]),
    ).toThrow(/only one task may be in_progress/);
    expect(
      validateWrite([
        { id: "a", content: "one", status: "in_progress" },
        { id: "b", content: "two" },
      ]),
    ).toHaveLength(2);
  });

  it("enforces the item cap", () => {
    const many = Array.from({ length: MAX_TODOS + 1 }, (_, index) => ({
      id: String(index),
      content: `task ${index}`,
    }));
    expect(() => validateWrite(many)).toThrow(/cannot store more than/);
  });
});

describe("todo rendering", () => {
  it("renders model-facing status, id, content, and priority", () => {
    expect(
      renderTodoList([
        {
          id: "a",
          content: "one",
          status: "in_progress",
          priority: "high",
        },
      ]),
    ).toBe("- [in_progress] a: one (priority high)");
    expect(renderTodoList([])).toBe("(no todos)");
  });

  it("renders every status marker", () => {
    const base = { id: "a", content: "x", priority: "medium" as const };
    expect(renderTodoLine({ ...base, status: "completed" })).toMatch(/^✔ /);
    expect(renderTodoLine({ ...base, status: "in_progress" })).toMatch(/^▶ /);
    expect(renderTodoLine({ ...base, status: "cancelled" })).toMatch(/^✖ /);
    expect(renderTodoLine({ ...base, status: "pending" })).toMatch(/^· /);
  });
});
