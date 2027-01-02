export const TODO_PROMPT_GUIDELINES = [
  "Use todo for multi-step work with 3 or more distinct steps; skip it for simple answers or localized edits.",
  "Write the complete list to todo as soon as the steps are known; each item needs a unique id and content.",
  "Keep at most one todo in_progress while work is active; after each step, mark it completed and the next one in_progress.",
  "Only mark a todo completed when the work is fully done and verified.",
  "After an interjection, re-read the todo list and resume remaining items. During plannotator planning, use plannotator_submit_plan for approval.",
] as const;

const START = "<!-- little-coder:todo:start -->";
const END = "<!-- little-coder:todo:end -->";
const BLOCK_RE =
  /\n?<!-- little-coder:todo:start -->[\s\S]*?<!-- little-coder:todo:end -->/g;

function guidanceBlock(): string {
  return [
    START,
    "## Todo tracking",
    ...TODO_PROMPT_GUIDELINES.map((guideline) => `- ${guideline}`),
    END,
  ].join("\n");
}

/**
 * Add or remove the todo guidance block without disturbing other extensions'
 * prompt edits. Returns undefined when the prompt is already correct.
 */
export function withTodoGuidance(
  prompt: string,
  active: boolean,
): string | undefined {
  const without = prompt.replace(BLOCK_RE, "").replace(/\s+$/, "");
  const updated = active ? `${without}\n\n${guidanceBlock()}` : without;
  return updated === prompt ? undefined : updated;
}
