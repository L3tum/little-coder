// Source: https://github.com/prateekmedia/pi-hooks/tree/main/lsp
// Integrated for little-coder; keep this source marker for future updates.
/**
 * LSP Tool Extension for pi-coding-agent
 *
 * Provides Language Server Protocol tool for:
 * - definitions, references, hover, signature help
 * - document symbols, diagnostics, workspace diagnostics
 * - rename, code actions
 *
 * Supported languages:
 *   - Dart/Flutter (dart language-server)
 *   - TypeScript/JavaScript (typescript-language-server)
 *   - Vue (vue-language-server)
 *   - Svelte (svelteserver)
 *   - Python (pyright-langserver)
 *   - Go (gopls)
 *   - Kotlin (kotlin-ls)
 *   - Swift (sourcekit-lsp)
 *   - Rust (rust-analyzer)
 *
 * Usage:
 *   pi --extension ./lsp-tool.ts
 *
 * Or use the combined lsp.ts extension for both hook and tool functionality.
 */

import * as path from "node:path";
import {
  StringEnum,
  Type,
  type Static,
  type TextContent,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type {
  DocumentSymbol,
  SignatureHelp,
} from "vscode-languageserver-protocol";
import { Text } from "@earendil-works/pi-tui";
import {
  getOrCreateManager,
  formatDiagnostic,
  filterDiagnosticsBySeverity,
  uriToPath,
  resolvePosition,
  collectSymbols,
  type SeverityFilter,
} from "./lsp-core.js";
import {
  authorizeLspCall,
  clearLspCallApproval,
  consumeLspCallApproval,
  markLspCallApproved,
  type LspAuthorizationContext,
} from "./lsp-authorization.js";

const PREVIEW_LINES = 10;
export const MAX_SYMBOL_LINES = 100;

/**
 * Keep large symbol trees out of the model-facing result and session
 * transcript. The text preview is bounded separately from `details`, since
 * pi persists details even though it does not include them in the prompt.
 */
export function formatSymbolLines(lines: string[], query?: string): string {
  const visible = lines.slice(0, MAX_SYMBOL_LINES);
  let text = visible.length
    ? visible.join("\n")
    : query
      ? `No symbols matching "${query}".`
      : "No symbols found.";
  const omitted = lines.length - visible.length;
  if (omitted > 0)
    text += `\n... (${omitted} more symbols; use query to narrow the result)`;
  return text;
}

export function compactSymbolDetails(
  symbols: DocumentSymbol[],
): DocumentSymbol[] {
  return symbols.slice(0, MAX_SYMBOL_LINES).map((symbol) => ({
    ...symbol,
    children: [],
  }));
}

const DIAGNOSTICS_WAIT_MS_DEFAULT = 3000;

function diagnosticsWaitMsForFile(filePath: string): number {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".kt" || ext === ".kts") return 30000;
  if (ext === ".swift") return 20000;
  if (ext === ".rs") return 20000;
  return DIAGNOSTICS_WAIT_MS_DEFAULT;
}

const ACTIONS = [
  "definition",
  "references",
  "hover",
  "symbols",
  "diagnostics",
  "workspace-diagnostics",
  "signature",
  "rename",
  "codeAction",
] as const;
const SEVERITY_FILTERS = ["all", "error", "warning", "info", "hint"] as const;

const LspParams = Type.Object({
  action: StringEnum(ACTIONS),
  file: Type.Optional(
    Type.String({ description: "File path (required for most actions)" }),
  ),
  files: Type.Optional(
    Type.Array(Type.String(), {
      description: "File paths for workspace-diagnostics",
    }),
  ),
  line: Type.Optional(
    Type.Number({
      description:
        "Line (1-indexed). Required for position-based actions unless query provided.",
    }),
  ),
  column: Type.Optional(
    Type.Number({
      description:
        "Column (1-indexed). Required for position-based actions unless query provided.",
    }),
  ),
  endLine: Type.Optional(
    Type.Number({
      description: "End line for range-based actions (codeAction)",
    }),
  ),
  endColumn: Type.Optional(
    Type.Number({
      description: "End column for range-based actions (codeAction)",
    }),
  ),
  query: Type.Optional(
    Type.String({
      description:
        "Symbol name filter (for symbols) or to resolve position (for definition/references/hover/signature)",
    }),
  ),
  newName: Type.Optional(
    Type.String({ description: "New name for rename action" }),
  ),
  severity: Type.Optional(
    StringEnum(SEVERITY_FILTERS, {
      description: 'Filter diagnostics: "all"|"error"|"warning"|"info"|"hint"',
    }),
  ),
});

type LspParamsType = Static<typeof LspParams>;

function abortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(new Error("aborted"));

  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      cleanup();
      reject(new Error("aborted"));
    };

    const cleanup = () => {
      signal.removeEventListener("abort", onAbort);
    };

    signal.addEventListener("abort", onAbort, { once: true });

    promise.then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (err) => {
        cleanup();
        reject(err);
      },
    );
  });
}

function isAbortedError(e: unknown): boolean {
  return e instanceof Error && e.message === "aborted";
}

function cancelledToolResult() {
  return {
    content: [{ type: "text" as const, text: "Cancelled" }],
    details: { cancelled: true },
  };
}

type ExecuteArgs = {
  signal: AbortSignal | undefined;
  onUpdate:
    | ((update: {
        content: Array<{ type: "text"; text: string }>;
        details?: Record<string, unknown>;
      }) => void)
    | undefined;
  ctx: { cwd: string };
};

function isAbortSignalLike(value: unknown): value is AbortSignal {
  if (!value || typeof value !== "object") return false;
  const signal = value as {
    aborted?: unknown;
    addEventListener?: unknown;
  };
  return (
    typeof signal.aborted === "boolean" &&
    typeof signal.addEventListener === "function"
  );
}

function isContextLike(value: unknown): value is { cwd: string } {
  return (
    !!value &&
    typeof value === "object" &&
    typeof (value as { cwd?: unknown }).cwd === "string"
  );
}

function normalizeExecuteArgs(
  onUpdateArg: unknown,
  ctxArg: unknown,
  signalArg: unknown,
): ExecuteArgs {
  // Runtime >= 0.51: (signal, onUpdate, ctx)
  if (isContextLike(signalArg)) {
    return {
      signal: isAbortSignalLike(onUpdateArg) ? onUpdateArg : undefined,
      onUpdate:
        typeof ctxArg === "function"
          ? (ctxArg as ExecuteArgs["onUpdate"])
          : undefined,
      ctx: signalArg,
    };
  }

  // Runtime <= 0.50: (onUpdate, ctx, signal)
  if (isContextLike(ctxArg)) {
    return {
      signal: isAbortSignalLike(signalArg) ? signalArg : undefined,
      onUpdate:
        typeof onUpdateArg === "function"
          ? (onUpdateArg as ExecuteArgs["onUpdate"])
          : undefined,
      ctx: ctxArg,
    };
  }

  throw new Error("Invalid tool execution context");
}

function formatLocation(
  loc: { uri: string; range?: { start?: { line: number; character: number } } },
  cwd?: string,
): string {
  const abs = uriToPath(loc.uri);
  const display = cwd && path.isAbsolute(abs) ? path.relative(cwd, abs) : abs;
  const { line, character: col } = loc.range?.start ?? {};
  return typeof line === "number" && typeof col === "number"
    ? `${display}:${line + 1}:${col + 1}`
    : display;
}

function formatHover(contents: unknown): string {
  if (typeof contents === "string") return contents;
  if (Array.isArray(contents))
    return contents
      .map((c: unknown) =>
        typeof c === "string" ? c : ((c as { value?: unknown })?.value ?? ""),
      )
      .filter(Boolean)
      .join("\n\n");
  if (contents && typeof contents === "object" && "value" in contents)
    return String(contents.value);
  return "";
}

function formatSignature(help: SignatureHelp | null | undefined): string {
  if (!help?.signatures?.length) return "No signature help available.";
  const sig = help.signatures[help.activeSignature ?? 0] ?? help.signatures[0];
  let text = sig.label ?? "Signature";
  if (sig.documentation)
    text += `\n${typeof sig.documentation === "string" ? sig.documentation : (sig.documentation?.value ?? "")}`;
  if (sig.parameters?.length) {
    const params = sig.parameters
      .map((p) =>
        typeof p.label === "string"
          ? p.label
          : Array.isArray(p.label)
            ? p.label.join("-")
            : "",
      )
      .filter(Boolean);
    if (params.length) text += `\nParameters: ${params.join(", ")}`;
  }
  return text;
}

/** Minimal structural view of a single WorkspaceEdit text edit. */
type WorkspaceEditTextEdit = {
  range: { start: { line: number; character: number } };
  newText: string;
};

/**
 * Minimal structural view of a WorkspaceEdit for display. The LSP
 * `documentChanges` union also includes create/rename/delete entries,
 * which the `textDocument?.uri` guard below skips.
 */
type WorkspaceEditLike = {
  documentChanges?: Array<{
    kind?: string;
    textDocument?: { uri?: string };
    edits?: WorkspaceEditTextEdit[];
  }>;
  changes?: { [uri: string]: WorkspaceEditTextEdit[] };
};

function formatWorkspaceEdit(edit: WorkspaceEditLike, cwd?: string): string {
  const lines: string[] = [];

  if (edit.documentChanges?.length) {
    for (const change of edit.documentChanges) {
      if (change.textDocument?.uri) {
        const fp = uriToPath(change.textDocument.uri);
        const display =
          cwd && path.isAbsolute(fp) ? path.relative(cwd, fp) : fp;
        lines.push(`${display}:`);
        for (const e of change.edits || []) {
          const loc = `${e.range.start.line + 1}:${e.range.start.character + 1}`;
          lines.push(`  [${loc}] → "${e.newText}"`);
        }
      }
    }
  }

  if (edit.changes) {
    for (const [uri, edits] of Object.entries(edit.changes)) {
      const fp = uriToPath(uri);
      const display = cwd && path.isAbsolute(fp) ? path.relative(cwd, fp) : fp;
      lines.push(`${display}:`);
      for (const e of edits) {
        const loc = `${e.range.start.line + 1}:${e.range.start.character + 1}`;
        lines.push(`  [${loc}] → "${e.newText}"`);
      }
    }
  }

  return lines.length ? lines.join("\n") : "No edits.";
}

/** Minimal structural view of a CodeAction or Command for display. */
type CodeActionLike = {
  title: string;
  kind?: string;
  isPreferred?: boolean;
  command?: unknown;
};

function formatCodeActions(actions: CodeActionLike[]): string[] {
  return actions.map((a, i) => {
    const command = a.command;
    const commandTitle =
      typeof command === "object" && command !== null
        ? (command as { title?: string }).title
        : undefined;
    const title = a.title || commandTitle || "Untitled action";
    const kind = a.kind ? ` (${a.kind})` : "";
    const isPreferred = a.isPreferred ? " ★" : "";
    return `${i + 1}. ${title}${kind}${isPreferred}`;
  });
}

export default function (pi: ExtensionAPI) {
  // Register the gate in the tool module itself, not only in the combined
  // index extension. This keeps standalone `pi --extension ./lsp-tool.ts`
  // usage subject to the same authorization and workspace-boundary checks.
  pi.on?.("tool_call", async (event, ctx) => {
    if (event.toolName !== "lsp") return undefined;
    const manager = getOrCreateManager(ctx.cwd);
    const rawEvent = event as typeof event & {
      args?: Record<string, unknown>;
    };
    const result = await authorizeLspCall(
      manager,
      (rawEvent.input ?? rawEvent.args ?? {}) as Record<string, unknown>,
      ctx as LspAuthorizationContext,
      event.toolCallId,
    );
    if (event.toolCallId) {
      if (result) clearLspCallApproval(event.toolCallId);
      else markLspCallApproved(event.toolCallId);
    }
    return result;
  });

  pi.registerTool({
    name: "lsp",
    label: "LSP",
    description: `Query language server for definitions, references, types, symbols, diagnostics, rename, and code actions.

Actions: definition, references, hover, signature, rename (require file + line/column or query), symbols (file, optional query), diagnostics (file), workspace-diagnostics (files array), codeAction (file + position).
Use bash to find files: find src -name "*.ts" -type f`,
    parameters: LspParams,

    async execute(toolCallId, params, signalArg, onUpdateArg, ctxArg) {
      const {
        signal,
        onUpdate: _onUpdate,
        ctx,
      } = normalizeExecuteArgs(signalArg, onUpdateArg, ctxArg);
      if (signal?.aborted) return cancelledToolResult();
      const manager = getOrCreateManager(ctx.cwd);
      // Normally the tool_call hook above has already approved this exact
      // call. Keep an execution-time fail-closed fallback for direct tool
      // invocation and for embedders that invoke registered tools directly.
      const hookApproved =
        typeof toolCallId === "string" && consumeLspCallApproval(toolCallId);
      if (!hookApproved) {
        const denied = await authorizeLspCall(
          manager,
          params as Record<string, unknown>,
          ctx as LspAuthorizationContext,
          toolCallId,
        );
        if (denied) throw new Error(denied.reason);
      }
      const {
        action,
        file,
        files,
        line,
        column,
        endLine,
        endColumn,
        query,
        newName,
        severity,
      } = params as LspParamsType;
      const sevFilter: SeverityFilter = severity || "all";
      const needsFile = action !== "workspace-diagnostics";
      const needsPos = [
        "definition",
        "references",
        "hover",
        "signature",
        "rename",
        "codeAction",
      ].includes(action);

      try {
        if (needsFile && !file)
          throw new Error(`Action "${action}" requires a file path.`);

        let rLine = line,
          rCol = column,
          fromQuery = false;
        if (
          needsPos &&
          (rLine === undefined || rCol === undefined) &&
          query &&
          file
        ) {
          const resolved = await abortable(
            resolvePosition(manager, file, query),
            signal,
          );
          if (resolved) {
            rLine = resolved.line;
            rCol = resolved.column;
            fromQuery = true;
          }
        }
        if (needsPos && (rLine === undefined || rCol === undefined)) {
          throw new Error(
            `Action "${action}" requires line/column or a query matching a symbol.`,
          );
        }

        const qLine = query ? `query: ${query}\n` : "";
        const sevLine = sevFilter !== "all" ? `severity: ${sevFilter}\n` : "";
        const posLine =
          fromQuery && rLine && rCol
            ? `resolvedPosition: ${rLine}:${rCol}\n`
            : "";

        switch (action) {
          case "definition": {
            const results = await abortable(
              manager.getDefinition(file!, rLine!, rCol!),
              signal,
            );
            const locs = results.map((l) => formatLocation(l, ctx?.cwd));
            const payload = locs.length
              ? locs.join("\n")
              : fromQuery
                ? `${file}:${rLine}:${rCol}`
                : "No definitions found.";
            return {
              content: [
                {
                  type: "text",
                  text: `action: definition\n${qLine}${posLine}${payload}`,
                },
              ],
              details: results,
            };
          }
          case "references": {
            const results = await abortable(
              manager.getReferences(file!, rLine!, rCol!),
              signal,
            );
            const locs = results.map((l) => formatLocation(l, ctx?.cwd));
            return {
              content: [
                {
                  type: "text",
                  text: `action: references\n${qLine}${posLine}${locs.length ? locs.join("\n") : "No references found."}`,
                },
              ],
              details: results,
            };
          }
          case "hover": {
            const result = await abortable(
              manager.getHover(file!, rLine!, rCol!),
              signal,
            );
            const payload = result
              ? formatHover(result.contents) || "No hover information."
              : "No hover information.";
            return {
              content: [
                {
                  type: "text",
                  text: `action: hover\n${qLine}${posLine}${payload}`,
                },
              ],
              details: result ?? null,
            };
          }
          case "symbols": {
            const symbols = await abortable(
              manager.getDocumentSymbols(file!),
              signal,
            );
            const lines = collectSymbols(symbols, 0, [], query);
            const payload = formatSymbolLines(lines, query);
            return {
              content: [
                { type: "text", text: `action: symbols\n${qLine}${payload}` },
              ],
              details: compactSymbolDetails(symbols),
            };
          }
          case "diagnostics": {
            const result = await abortable(
              manager.touchFileAndWait(file!, diagnosticsWaitMsForFile(file!)),
              signal,
            );
            const filtered = filterDiagnosticsBySeverity(
              result.diagnostics,
              sevFilter,
            );
            const payload = result.unsupported
              ? `Unsupported: ${result.error || "No LSP for this file."}`
              : !result.receivedResponse
                ? "Timeout: LSP server did not respond. Try again."
                : filtered.length
                  ? filtered.map(formatDiagnostic).join("\n")
                  : "No diagnostics.";
            return {
              content: [
                {
                  type: "text",
                  text: `action: diagnostics\n${sevLine}${payload}`,
                },
              ],
              details: { ...result, diagnostics: filtered },
            };
          }
          case "workspace-diagnostics": {
            if (!files?.length)
              throw new Error(
                'Action "workspace-diagnostics" requires a "files" array.',
              );
            const waitMs = Math.max(...files.map(diagnosticsWaitMsForFile));
            const result = await abortable(
              manager.getDiagnosticsForFiles(files, waitMs),
              signal,
            );
            const out: string[] = [];
            let errors = 0,
              warnings = 0,
              filesWithIssues = 0;

            for (const item of result.items) {
              const display =
                ctx?.cwd && path.isAbsolute(item.file)
                  ? path.relative(ctx.cwd, item.file)
                  : item.file;
              if (item.status !== "ok") {
                out.push(`${display}: ${item.error || item.status}`);
                continue;
              }
              const filtered = filterDiagnosticsBySeverity(
                item.diagnostics,
                sevFilter,
              );
              if (filtered.length) {
                filesWithIssues++;
                out.push(`${display}:`);
                for (const d of filtered) {
                  if (d.severity === 1) errors++;
                  else if (d.severity === 2) warnings++;
                  out.push(`  ${formatDiagnostic(d)}`);
                }
              }
            }

            const summary = `Analyzed ${result.items.length} file(s): ${errors} error(s), ${warnings} warning(s) in ${filesWithIssues} file(s)`;
            return {
              content: [
                {
                  type: "text",
                  text: `action: workspace-diagnostics\n${sevLine}${summary}\n\n${out.length ? out.join("\n") : "No diagnostics."}`,
                },
              ],
              details: result,
            };
          }
          case "signature": {
            const result = await abortable(
              manager.getSignatureHelp(file!, rLine!, rCol!),
              signal,
            );
            return {
              content: [
                {
                  type: "text",
                  text: `action: signature\n${qLine}${posLine}${formatSignature(result)}`,
                },
              ],
              details: result ?? null,
            };
          }
          case "rename": {
            if (!newName)
              throw new Error(
                'Action "rename" requires a "newName" parameter.',
              );
            const result = await abortable(
              manager.rename(file!, rLine!, rCol!, newName),
              signal,
            );
            if (!result)
              return {
                content: [
                  {
                    type: "text",
                    text: `action: rename\n${qLine}${posLine}No rename available at this position.`,
                  },
                ],
                details: null,
              };
            const edits = formatWorkspaceEdit(result, ctx?.cwd);
            return {
              content: [
                {
                  type: "text",
                  text: `action: rename\n${qLine}${posLine}newName: ${newName}\n\n${edits}`,
                },
              ],
              details: result,
            };
          }
          case "codeAction": {
            const result = await abortable(
              manager.getCodeActions(file!, rLine!, rCol!, endLine, endColumn),
              signal,
            );
            const actions = formatCodeActions(result);
            return {
              content: [
                {
                  type: "text",
                  text: `action: codeAction\n${qLine}${posLine}${actions.length ? actions.join("\n") : "No code actions available."}`,
                },
              ],
              details: result,
            };
          }
        }
      } catch (e) {
        if (signal?.aborted || isAbortedError(e)) return cancelledToolResult();
        throw e;
      }
    },

    renderCall(args, theme) {
      const params = args as LspParamsType;
      let text =
        theme.fg("toolTitle", theme.bold("lsp ")) +
        theme.fg("accent", params.action || "...");
      if (params.file) text += " " + theme.fg("muted", params.file);
      else if (params.files?.length)
        text += " " + theme.fg("muted", `${params.files.length} file(s)`);
      if (params.query)
        text += " " + theme.fg("dim", `query="${params.query}"`);
      else if (params.line !== undefined && params.column !== undefined)
        text += theme.fg("warning", `:${params.line}:${params.column}`);
      if (params.severity && params.severity !== "all")
        text += " " + theme.fg("dim", `[${params.severity}]`);
      return new Text(text, 0, 0);
    },

    renderResult(result, options, theme) {
      if (options.isPartial) return new Text("", 0, 0);

      const textContent =
        result.content?.find((c): c is TextContent => c.type === "text")
          ?.text || "";
      const lines = textContent.split("\n");

      let headerEnd = 0;
      for (let i = 0; i < lines.length; i++) {
        if (/^(action|query|severity|resolvedPosition):/.test(lines[i]))
          headerEnd = i + 1;
        else break;
      }

      const header = lines.slice(0, headerEnd);
      const content = lines.slice(headerEnd);
      const maxLines = options.expanded ? content.length : PREVIEW_LINES;
      const display = content.slice(0, maxLines);
      const remaining = content.length - maxLines;

      let out = header.map((l: string) => theme.fg("muted", l)).join("\n");
      if (display.length) {
        if (out) out += "\n";
        out += display.map((l: string) => theme.fg("toolOutput", l)).join("\n");
      }
      if (remaining > 0)
        out += theme.fg("dim", `\n... (${remaining} more lines)`);

      return new Text(out, 0, 0);
    },
  });
}
