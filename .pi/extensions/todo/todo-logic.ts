/**
 * Pure todo-list logic for the generic `todo` tool.
 *
 * Derived from pi-nemochonk-todo (MIT, Copyright 2026 sgt-vad3r) and the
 * Mistral Vibe todo tool (Apache-2.0, Copyright 2025 Mistral AI). See
 * THIRD_PARTY_NOTICES.md for the source and license details.
 *
 * This module deliberately has no Pi imports so it can be tested without the
 * Pi runtime.
 */

export const MAX_TODOS = 100;

export const STATUSES = [
  "pending",
  "in_progress",
  "completed",
  "cancelled",
] as const;
export const PRIORITIES = ["high", "medium", "low"] as const;

export type TodoStatus = (typeof STATUSES)[number];
export type TodoPriority = (typeof PRIORITIES)[number];

export interface Todo {
  id: string;
  content: string;
  status: TodoStatus;
  priority: TodoPriority;
}

export interface TodoDetails {
  verb: string;
  todos: Todo[];
  total_count: number;
}

/** Coerce model input into well-formed todos, filling optional fields. */
export function normalize(items: unknown): Todo[] {
  if (!Array.isArray(items)) return [];
  const out: Todo[] = [];
  for (const raw of items) {
    if (raw === null || typeof raw !== "object") continue;
    const item = raw as Record<string, unknown>;
    if (typeof item.id !== "string" || typeof item.content !== "string") {
      continue;
    }
    const status = STATUSES.includes(item.status as TodoStatus)
      ? (item.status as TodoStatus)
      : "pending";
    const priority = PRIORITIES.includes(item.priority as TodoPriority)
      ? (item.priority as TodoPriority)
      : "medium";
    out.push({ id: item.id, content: item.content, status, priority });
  }
  return out;
}

/** Validate a complete replacement list. */
export function validateWrite(todos: unknown): Todo[] {
  if (!Array.isArray(todos)) {
    throw new Error("todo: `todos` is required when action='write'");
  }
  const list = normalize(todos);
  if (list.length !== todos.length) {
    throw new Error(
      "todo: every item needs a string `id` and a string `content`",
    );
  }
  if (list.length > MAX_TODOS) {
    throw new Error(`todo: cannot store more than ${MAX_TODOS} todos`);
  }
  const ids = new Set(list.map((todo) => todo.id));
  if (ids.size !== list.length) {
    throw new Error("todo: todo IDs must be unique");
  }
  const inProgress = list.filter(
    (todo) => todo.status === "in_progress",
  ).length;
  if (inProgress > 1) {
    throw new Error(
      "todo: only one task may be in_progress at a time; mark the others pending",
    );
  }
  return list;
}

/** One line for the TUI and `/todo`. */
export function renderTodoLine(todo: Todo): string {
  const mark =
    todo.status === "completed"
      ? "✔"
      : todo.status === "in_progress"
        ? "▶"
        : todo.status === "cancelled"
          ? "✖"
          : "·";
  return `${mark} ${todo.id}: ${todo.content}`;
}

/** The list as returned to the model by `action: "read"`. */
export function renderTodoList(todos: Todo[]): string {
  if (todos.length === 0) return "(no todos)";
  return todos
    .map(
      (todo) =>
        `- [${todo.status}] ${todo.id}: ${todo.content} (priority ${todo.priority})`,
    )
    .join("\n");
}
