import type { ChatJumpDirection, ChatJumpRole } from "./shortcuts-config.ts";
import type { PowerlineCtx, PowerlineState } from "./state.ts";

// ═══════════════════════════════════════════════════════════════════════════
// Chat message jumping
// ═══════════════════════════════════════════════════════════════════════════

export interface ChatJumpController {
  collectChatMessageStartLines(role: ChatJumpRole): number[];
  jumpToChatMessage(
    ctx: PowerlineCtx,
    role: ChatJumpRole,
    direction: ChatJumpDirection,
  ): void;
  jumpChatToBottom(ctx: PowerlineCtx): void;
  followSubmittedEditorToBottom(): void;
}

function isChatMessageComponentForRole(
  component: unknown,
  role: ChatJumpRole,
): boolean {
  const componentName =
    typeof component === "object" && component !== null
      ? (component as { constructor?: { name?: string } }).constructor?.name
      : undefined;
  if (role === "assistant") {
    return componentName === "AssistantMessageComponent";
  }

  return (
    componentName === "UserMessageComponent" ||
    componentName === "SkillInvocationMessageComponent"
  );
}

function renderLineCount(component: unknown, width: number): number {
  if (typeof component !== "object" || component === null) return 0;

  const render = Reflect.get(component, "render");
  if (typeof render !== "function") return 0;

  const lines = (render as (width: number) => unknown).call(component, width);
  return Array.isArray(lines) ? lines.length : 0;
}

function collectMessageStartLines(
  component: unknown,
  width: number,
  role: ChatJumpRole,
  offset: number,
): {
  targets: number[];
  lineCount: number;
} {
  const lineCount = renderLineCount(component, width);
  if (isChatMessageComponentForRole(component, role)) {
    return { targets: [offset], lineCount };
  }

  const children =
    typeof component === "object" && component !== null
      ? Reflect.get(component, "children")
      : null;
  if (!Array.isArray(children) || children.length === 0) {
    return { targets: [], lineCount };
  }

  const targets: number[] = [];
  let childOffset = offset;
  let childrenLineCount = 0;
  for (const child of children) {
    const result = collectMessageStartLines(child, width, role, childOffset);
    targets.push(...result.targets);
    childOffset += result.lineCount;
    childrenLineCount += result.lineCount;
  }

  return { targets, lineCount: Math.max(lineCount, childrenLineCount) };
}

export function createChatJumpController(
  state: PowerlineState,
): ChatJumpController {
  function collectChatMessageStartLines(role: ChatJumpRole): number[] {
    const children = Array.isArray(state.tuiRef?.children)
      ? state.tuiRef.children
      : [];
    const width = Math.max(1, state.tuiRef?.terminal?.columns ?? 80);
    const targets: number[] = [];
    let offset = 0;

    for (const child of children) {
      const result = collectMessageStartLines(child, width, role, offset);
      targets.push(...result.targets);
      offset += result.lineCount;
    }

    return [...new Set(targets)].sort((a, b) => a - b);
  }

  function jumpToChatMessage(
    ctx: PowerlineCtx,
    role: ChatJumpRole,
    direction: ChatJumpDirection,
  ): void {
    if (!state.fixedEditorCompositor) {
      ctx.ui.notify(
        "Chat message jumps require /powerline fixed-editor on",
        "warning",
      );
      return;
    }

    const targets = collectChatMessageStartLines(role);
    const label = role === "assistant" ? "LLM" : "user";
    if (targets.length === 0) {
      ctx.ui.notify(`No ${label} messages found`, "info");
      return;
    }

    const jumped =
      direction === "previous"
        ? state.fixedEditorCompositor.jumpToPreviousRootTarget(targets)
        : state.fixedEditorCompositor.jumpToNextRootTarget(targets);
    if (!jumped) {
      ctx.ui.notify(`No ${direction} ${label} message`, "info");
    }
  }

  function jumpChatToBottom(ctx: PowerlineCtx): void {
    if (!state.fixedEditorCompositor) {
      ctx.ui.notify(
        "Chat bottom jump requires /powerline fixed-editor on",
        "warning",
      );
      return;
    }

    state.fixedEditorCompositor.jumpToRootBottom();
  }

  function followSubmittedEditorToBottom(): void {
    state.fixedEditorCompositor?.jumpToRootBottom();
  }

  return {
    collectChatMessageStartLines,
    jumpToChatMessage,
    jumpChatToBottom,
    followSubmittedEditorToBottom,
  };
}
