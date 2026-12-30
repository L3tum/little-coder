import {
  awayDangerousNote,
  getAwayModeForContext,
} from "../_shared/away-state.mjs";
import { beginHumanWait, endHumanWait } from "../_shared/human-wait.mjs";
import {
  effectivePrefixPolicyForSources,
  loadSecurityViews,
  type SecurityPolicy,
} from "../_shared/security-policy.mjs";
import {
  canonicalLspPath,
  isLspPathWithin,
  type LSPManager,
} from "./lsp-core.js";

export type LspAuthorizationContext = {
  cwd: string;
  hasUI?: boolean;
  ui?: {
    confirm?: (title: string, message: string) => Promise<boolean>;
  };
  sessionManager?: { getSessionId?: () => unknown };
};

export type LspAuthorizationBlock = { block: true; reason: string };

// The tool_call hook and execute() are separate pi callbacks. Carry a
// bounded, short-lived approval marker between them so a confirmation is not
// shown twice for the same call. Direct execute() callers still get the gate.
const approvedCalls = new Map<string, number>();
const MAX_APPROVED_CALLS = 100;

export function markLspCallApproved(toolCallId: string): void {
  if (!toolCallId) return;
  approvedCalls.set(toolCallId, Date.now());
  while (approvedCalls.size > MAX_APPROVED_CALLS) {
    const oldest = approvedCalls.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    approvedCalls.delete(oldest);
  }
}

export function consumeLspCallApproval(toolCallId: string): boolean {
  if (!toolCallId || !approvedCalls.has(toolCallId)) return false;
  approvedCalls.delete(toolCallId);
  return true;
}

export function clearLspCallApproval(toolCallId: string): void {
  if (toolCallId) approvedCalls.delete(toolCallId);
}

/** Extract both the LSP schema's file/files fields and the common file_path alias. */
export function extractLspFiles(input: Record<string, unknown>): string[] {
  const files: string[] = [];
  if (typeof input.file === "string") files.push(input.file);
  if (typeof input.file_path === "string") files.push(input.file_path);
  if (Array.isArray(input.files)) {
    for (const item of input.files) {
      if (typeof item === "string") files.push(item);
    }
  }
  return files;
}

function sessionId(ctx: LspAuthorizationContext): string | null {
  try {
    const id = ctx.sessionManager?.getSessionId?.();
    return typeof id === "string" && id.length > 0 ? id : null;
  } catch {
    return null;
  }
}

/**
 * Authorize the execution and source-disclosure side effects of an LSP call.
 *
 * The same prefix-policy resolver as permission-gate is used, with `lsp` as
 * the command segment. No policy means ask; a missing UI therefore fails
 * closed. Approval is root-scoped because server initialization happens
 * before the first didOpen notification. The LSP extension registers this as
 * a tool_call hook, so it also works when lsp-tool.ts is loaded on its own.
 */
export async function authorizeLspCall(
  manager: LSPManager,
  input: Record<string, unknown>,
  ctx: LspAuthorizationContext,
  toolCallId?: string,
): Promise<LspAuthorizationBlock | undefined> {
  const files = extractLspFiles(input);
  const outside = files.filter(
    // Preserve the raw relative spelling. path.resolve() would collapse
    // `link/..` before the component-wise realpath check can see the link.
    (file) => !isLspPathWithin(ctx.cwd, file),
  );
  if (outside.length > 0) {
    return {
      block: true,
      reason: `LSP file is outside the workspace: ${outside[0]}`,
    };
  }

  const workspace = canonicalLspPath(process.cwd(), ctx.cwd);
  if (!workspace) {
    return {
      block: true,
      reason: "LSP workspace path cannot be canonicalized",
    };
  }

  let policy: SecurityPolicy = "ask";
  try {
    const views = loadSecurityViews(workspace, sessionId(ctx));
    // Broad `lsp` rules still match, while action-specific rules such as
    // `lsp symbols` can refine the default authorization decision.
    const action =
      typeof input.action === "string" && input.action.length > 0
        ? ` ${input.action}`
        : "";
    policy =
      effectivePrefixPolicyForSources(`lsp${action}`, views.prefixSources)
        .policy ?? "ask";
  } catch {
    // A broken policy store must not turn into automatic execution.
    policy = "ask";
  }

  if (process.env.LITTLE_CODER_PERMISSION_MODE === "manual") {
    if (policy !== "allow") {
      return {
        block: true,
        reason: "manual permission mode: LSP execution is not pre-approved",
      };
    }
  } else if (policy === "deny") {
    return {
      block: true,
      reason: "LSP execution is denied by the security prefix policy",
    };
  }

  // Away mode never opens an autonomous confirmation. An explicit prefix
  // allow remains a pre-approval; ask/deny LSP execution is refused just as
  // the permission gate refuses dangerous bash work while the user is away.
  const awayMode = getAwayModeForContext(ctx);
  if (awayMode !== null && policy !== "allow") {
    return {
      block: true,
      reason: awayDangerousNote({ mode: awayMode }),
    };
  }

  const approve = () => {
    for (const file of files) manager.authorizeFile(file);
  };

  if (policy === "allow") {
    approve();
    return undefined;
  }
  if (!ctx.hasUI || typeof ctx.ui?.confirm !== "function") {
    return {
      block: true,
      reason:
        "LSP execution requires authorization (policy=ask but no UI available)",
    };
  }

  let approved = false;
  const waitId =
    typeof toolCallId === "string" && toolCallId.length > 0
      ? toolCallId
      : `lsp-gate-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  beginHumanWait(waitId);
  try {
    approved = await ctx.ui.confirm(
      "Allow LSP execution?",
      [
        "Start the language server and send the requested source text to it?",
        "",
        files.length > 0 ? `Files: ${files.join(", ")}` : "No file supplied.",
        `Workspace: ${ctx.cwd}`,
      ].join("\n"),
    );
  } catch {
    approved = false;
  } finally {
    endHumanWait(waitId);
  }
  if (!approved) {
    return { block: true, reason: "user denied LSP execution" };
  }
  approve();
  return undefined;
}
