import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  CodeAction,
  Diagnostic,
  DocumentSymbol,
  Location,
  SignatureHelp,
  WorkspaceEdit,
} from "vscode-languageserver-protocol";

const coreMocks = vi.hoisted(() => ({
  getOrCreateManager: vi.fn(),
}));
const authorizationMocks = vi.hoisted(() => ({
  authorizeLspCall: vi.fn(),
}));

vi.mock("./lsp-core.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./lsp-core.ts")>();
  return {
    ...actual,
    getOrCreateManager: coreMocks.getOrCreateManager,
  };
});

vi.mock("./lsp-authorization.ts", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("./lsp-authorization.ts")>();
  return {
    ...actual,
    authorizeLspCall: authorizationMocks.authorizeLspCall,
  };
});

import registerLspTool from "./lsp-tool.ts";
import {
  clearLspCallApproval,
  markLspCallApproved,
} from "./lsp-authorization.ts";

const CWD = "/workspace";
const FILE = "/workspace/src/example.ts";
const OTHER_FILE = "/workspace/src/other.kt";

type Tool = {
  name: string;
  execute: (...args: any[]) => Promise<any>;
  renderCall: (...args: any[]) => any;
  renderResult: (...args: any[]) => any;
};
type Handler = (event: any, ctx: any) => Promise<any>;

function makeManager() {
  return {
    authorizeFile: vi.fn(),
    getDefinition: vi.fn(),
    getReferences: vi.fn(),
    getHover: vi.fn(),
    getDocumentSymbols: vi.fn(),
    touchFileAndWait: vi.fn(),
    getDiagnosticsForFiles: vi.fn(),
    getSignatureHelp: vi.fn(),
    rename: vi.fn(),
    getCodeActions: vi.fn(),
  };
}

function makeContext() {
  return {
    cwd: CWD,
    hasUI: true,
    ui: { confirm: vi.fn() },
    sessionManager: { getSessionId: () => "lsp-execute-test" },
  };
}

function positionParams(
  action: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return { action, file: FILE, line: 4, column: 8, ...extra };
}

function symbol(
  name: string,
  line = 0,
  character = 0,
  children: DocumentSymbol[] = [],
): DocumentSymbol {
  const range = {
    start: { line, character },
    end: { line, character: character + name.length },
  };
  return { name, kind: 13, range, selectionRange: range, children };
}

function diagnostic(
  message: string,
  severity: Diagnostic["severity"] = 1,
): Diagnostic {
  return {
    range: {
      start: { line: 1, character: 2 },
      end: { line: 1, character: 3 },
    },
    severity,
    message,
  };
}

function location(uri: string, line = 2, character = 4): Location {
  return {
    uri,
    range: {
      start: { line, character },
      end: { line, character: character + 1 },
    },
  };
}

function resultText(result: any): string {
  return result.content[0].text;
}

const renderTheme = {
  fg: (_key: string, text: string) => text,
  bold: (text: string) => text,
} as any;

function rendered(component: any): string {
  return component.render(500).join("\n");
}

describe("LSP tool execute dispatcher", () => {
  let manager: ReturnType<typeof makeManager>;
  let tool: Tool;
  let handlers: Record<string, Handler[]>;
  let nextId = 0;
  const approvedIds = new Set<string>();

  function execute(
    params: Record<string, unknown>,
    options: {
      id?: string;
      signal?: AbortSignal;
      onUpdate?: (update: unknown) => void;
      ctx?: ReturnType<typeof makeContext>;
      approved?: boolean;
      convention?: "modern" | "legacy";
    } = {},
  ): Promise<any> {
    const id = options.id ?? `lsp-execute-${++nextId}`;
    if (options.approved !== false) {
      markLspCallApproved(id);
      approvedIds.add(id);
    }
    const signal = options.signal;
    const onUpdate = options.onUpdate;
    const ctx = options.ctx ?? makeContext();
    switch (options.convention) {
      case "legacy":
        // Pi <= 0.50: (onUpdate, ctx, signal).
        return tool.execute(id, params, onUpdate, ctx, signal);
      default:
        // Current Pi: (signal, onUpdate, ctx).
        return tool.execute(id, params, signal, onUpdate, ctx);
    }
  }

  beforeEach(() => {
    vi.clearAllMocks();
    manager = makeManager();
    manager.getDefinition.mockResolvedValue([]);
    manager.getReferences.mockResolvedValue([]);
    manager.getHover.mockResolvedValue(null);
    manager.getDocumentSymbols.mockResolvedValue([]);
    manager.touchFileAndWait.mockResolvedValue({
      diagnostics: [],
      receivedResponse: true,
      unsupported: false,
    });
    manager.getDiagnosticsForFiles.mockResolvedValue({ items: [] });
    manager.getSignatureHelp.mockResolvedValue(null);
    manager.rename.mockResolvedValue(null);
    manager.getCodeActions.mockResolvedValue([]);
    coreMocks.getOrCreateManager.mockReturnValue(manager);
    authorizationMocks.authorizeLspCall.mockResolvedValue(undefined);

    handlers = {};
    const pi = {
      on(event: string, handler: Handler) {
        (handlers[event] ??= []).push(handler);
      },
      registerTool(registered: Tool) {
        tool = registered;
      },
    };
    registerLspTool(pi as any);
    expect(tool.name).toBe("lsp");
  });

  afterEach(() => {
    for (const id of approvedIds) clearLspCallApproval(id);
    approvedIds.clear();
    vi.useRealTimers();
  });

  it("definition returns formatted locations and raw details", async () => {
    const locations = [location("file:///workspace/src/definition.ts")];
    manager.getDefinition.mockResolvedValue(locations);

    const result = await execute(
      positionParams("definition", { query: "target" }),
    );

    expect(manager.getDefinition).toHaveBeenCalledWith(FILE, 4, 8);
    expect(resultText(result)).toContain("action: definition");
    expect(resultText(result)).toContain("query: target");
    expect(resultText(result)).toContain("src/definition.ts:3:5");
    expect(result.details).toEqual(locations);
  });

  it("definition resolves a query to a symbol position", async () => {
    manager.getDocumentSymbols.mockResolvedValue([symbol("target", 4, 6)]);

    const result = await execute({
      action: "definition",
      file: FILE,
      query: "target",
    });

    expect(manager.getDocumentSymbols).toHaveBeenCalledWith(FILE);
    expect(manager.getDefinition).toHaveBeenCalledWith(FILE, 5, 7);
    expect(resultText(result)).toContain("resolvedPosition: 5:7");
    expect(resultText(result)).toContain(`${FILE}:5:7`);
  });

  it("definition reports when no location is available", async () => {
    const result = await execute(positionParams("definition"));
    expect(resultText(result)).toContain("No definitions found.");
    expect(result.details).toEqual([]);
  });

  it("references returns locations or an explicit empty result", async () => {
    const locations = [location("file:///workspace/src/reference.ts", 8, 1)];
    manager.getReferences.mockResolvedValue(locations);
    const found = await execute(positionParams("references"));
    expect(manager.getReferences).toHaveBeenCalledWith(FILE, 4, 8);
    expect(resultText(found)).toContain("src/reference.ts:9:2");
    expect(found.details).toEqual(locations);

    manager.getReferences.mockResolvedValue([]);
    const empty = await execute(positionParams("references"));
    expect(resultText(empty)).toContain("No references found.");
    expect(empty.details).toEqual([]);
  });

  it("hover formats MarkupContent arrays and preserves the result", async () => {
    const hover = {
      contents: [
        "plain documentation",
        { language: "typescript", value: "const value: number" },
      ],
      range: location("file:///workspace/src/example.ts").range,
    };
    manager.getHover.mockResolvedValue(hover);

    const result = await execute(positionParams("hover"));

    expect(manager.getHover).toHaveBeenCalledWith(FILE, 4, 8);
    expect(resultText(result)).toContain(
      "plain documentation\n\nconst value: number",
    );
    expect(result.details).toEqual(hover);
  });

  it("hover handles strings, MarkupContent objects, and missing hover data", async () => {
    manager.getHover.mockResolvedValueOnce({ contents: "plain hover" });
    const plain = await execute(positionParams("hover"));
    expect(resultText(plain)).toContain("plain hover");

    manager.getHover.mockResolvedValueOnce({
      contents: { kind: "markdown", value: "object hover" },
    });
    const object = await execute(positionParams("hover"));
    expect(resultText(object)).toContain("object hover");

    manager.getHover.mockResolvedValueOnce(null);
    const missing = await execute(positionParams("hover"));
    expect(resultText(missing)).toContain("No hover information.");
    expect(missing.details).toBeNull();
  });

  it("symbols filters the tree and persists compact details", async () => {
    const symbols = [
      symbol("Alpha", 0, 1, [symbol("AlphaChild", 2, 3)]),
      symbol("Beta", 5, 2),
    ];
    manager.getDocumentSymbols.mockResolvedValue(symbols);

    const result = await execute({
      action: "symbols",
      file: FILE,
      query: "alpha",
    });

    expect(manager.getDocumentSymbols).toHaveBeenCalledWith(FILE);
    expect(resultText(result)).toContain("Alpha (1:2)");
    expect(resultText(result)).toContain("  AlphaChild (3:4)");
    expect(resultText(result)).not.toContain("Beta");
    expect(result.details).toHaveLength(2);
    expect(result.details[0].children).toEqual([]);
  });

  it("symbols preserves empty-result messages through execute", async () => {
    const empty = await execute({ action: "symbols", file: FILE });
    expect(resultText(empty)).toContain("No symbols found.");

    const noMatch = await execute({
      action: "symbols",
      file: FILE,
      query: "missing",
    });
    expect(resultText(noMatch)).toContain('No symbols matching "missing".');
  });

  it("diagnostics applies severity filtering and the file timeout", async () => {
    const diagnostics = [
      diagnostic("bad", 1),
      diagnostic("careful", 2),
      diagnostic("note", 3),
    ];
    manager.touchFileAndWait.mockResolvedValue({
      diagnostics,
      receivedResponse: true,
      unsupported: false,
    });

    const result = await execute(
      positionParams("diagnostics", { severity: "warning" }),
    );

    expect(manager.touchFileAndWait).toHaveBeenCalledWith(FILE, 3000);
    expect(resultText(result)).toContain("severity: warning");
    expect(resultText(result)).toContain("ERROR [2:3] bad");
    expect(resultText(result)).toContain("WARN [2:3] careful");
    expect(resultText(result)).not.toContain("note");
    expect(result.details.diagnostics).toEqual(diagnostics.slice(0, 2));
  });

  it("diagnostics reports unsupported files and server timeouts", async () => {
    manager.touchFileAndWait.mockResolvedValueOnce({
      diagnostics: [],
      receivedResponse: true,
      unsupported: true,
      error: "No language server",
    });
    const unsupported = await execute(positionParams("diagnostics"));
    expect(resultText(unsupported)).toContain(
      "Unsupported: No language server",
    );

    manager.touchFileAndWait.mockResolvedValueOnce({
      diagnostics: [],
      receivedResponse: false,
      unsupported: false,
    });
    const timeout = await execute(positionParams("diagnostics"));
    expect(resultText(timeout)).toContain(
      "Timeout: LSP server did not respond. Try again.",
    );
  });

  it("diagnostics reports no diagnostics and language-specific waits", async () => {
    const clean = await execute(positionParams("diagnostics"));
    expect(resultText(clean)).toContain("No diagnostics.");

    manager.touchFileAndWait.mockResolvedValue({
      diagnostics: [],
      receivedResponse: true,
      unsupported: true,
    });
    const unsupported = await execute(
      positionParams("diagnostics", { file: "/workspace/src/example.swift" }),
    );
    expect(resultText(unsupported)).toContain(
      "Unsupported: No LSP for this file.",
    );
    expect(manager.touchFileAndWait).toHaveBeenLastCalledWith(
      "/workspace/src/example.swift",
      20000,
    );

    await execute(
      positionParams("diagnostics", { file: "/workspace/src/example.rs" }),
    );
    expect(manager.touchFileAndWait).toHaveBeenLastCalledWith(
      "/workspace/src/example.rs",
      20000,
    );
  });

  it("workspace diagnostics aggregates issues and uses the longest wait", async () => {
    const items = [
      {
        file: FILE,
        status: "ok" as const,
        diagnostics: [
          diagnostic("bad", 1),
          diagnostic("careful", 2),
          diagnostic("note", 3),
        ],
      },
      {
        file: OTHER_FILE,
        status: "error" as const,
        diagnostics: [],
        error: "server failed",
      },
    ];
    manager.getDiagnosticsForFiles.mockResolvedValue({ items });

    const result = await execute({
      action: "workspace-diagnostics",
      files: [FILE, OTHER_FILE],
      severity: "warning",
    });

    expect(manager.getDiagnosticsForFiles).toHaveBeenCalledWith(
      [FILE, OTHER_FILE],
      30000,
    );
    expect(resultText(result)).toContain(
      "Analyzed 2 file(s): 1 error(s), 1 warning(s) in 1 file(s)",
    );
    expect(resultText(result)).toContain("src/example.ts:");
    expect(resultText(result)).toContain("src/other.kt: server failed");
    expect(resultText(result)).not.toContain("note");
    expect(result.details).toEqual({ items });
  });

  it("workspace diagnostics handles clean and status-only results", async () => {
    manager.getDiagnosticsForFiles.mockResolvedValue({ items: [] });
    const clean = await execute({
      action: "workspace-diagnostics",
      files: [FILE],
    });
    expect(resultText(clean)).toContain(
      "Analyzed 0 file(s): 0 error(s), 0 warning(s) in 0 file(s)",
    );
    expect(resultText(clean)).toContain("No diagnostics.");

    manager.getDiagnosticsForFiles.mockResolvedValue({
      items: [
        {
          file: "relative.ts",
          status: "timeout",
          diagnostics: [],
        },
      ],
    });
    const timeout = await execute({
      action: "workspace-diagnostics",
      files: [FILE],
    });
    expect(resultText(timeout)).toContain("relative.ts: timeout");
  });

  it("signature formats the active signature, documentation, and parameters", async () => {
    const help: SignatureHelp = {
      signatures: [
        { label: "wrongSignature()" },
        {
          label: "format(value: number): string",
          documentation: { kind: "markdown", value: "Formats a value." },
          parameters: [{ label: [0, 5] }, { label: "value: number" }],
        },
      ],
      activeSignature: 1,
    };
    manager.getSignatureHelp.mockResolvedValue(help);

    const result = await execute(positionParams("signature"));

    expect(manager.getSignatureHelp).toHaveBeenCalledWith(FILE, 4, 8);
    expect(resultText(result)).toContain("format(value: number): string");
    expect(resultText(result)).not.toContain("wrongSignature");
    expect(resultText(result)).toContain("Formats a value.");
    expect(resultText(result)).toContain("Parameters: 0-5, value: number");
    expect(result.details).toEqual(help);
  });

  it("signature handles missing help and falls back to the first signature", async () => {
    const missing = await execute(positionParams("signature"));
    expect(resultText(missing)).toContain("No signature help available.");

    manager.getSignatureHelp.mockResolvedValue({
      activeSignature: 99,
      signatures: [
        {
          label: "fallback(value: number): string",
          documentation: "string documentation",
          parameters: [{ label: [0, 5] }],
        },
      ],
    });
    const fallback = await execute(positionParams("signature"));
    expect(resultText(fallback)).toContain("fallback(value: number): string");
    expect(resultText(fallback)).toContain("string documentation");
    expect(resultText(fallback)).toContain("Parameters: 0-5");
  });

  it("rename formats documentChanges and changes workspace edits", async () => {
    const edit: WorkspaceEdit = {
      documentChanges: [
        {
          kind: "create",
          uri: "file:///workspace/src/created.ts",
        } as any,
        {
          textDocument: { uri: "file:///workspace/src/example.ts", version: 1 },
          edits: [
            {
              range: {
                start: { line: 3, character: 4 },
                end: { line: 3, character: 8 },
              },
              newText: "renamed",
            },
          ],
        },
      ],
      changes: {
        "file:///workspace/src/other.ts": [
          {
            range: {
              start: { line: 0, character: 0 },
              end: { line: 0, character: 1 },
            },
            newText: "otherName",
          },
        ],
      },
    };
    manager.rename.mockResolvedValue(edit);

    const result = await execute(
      positionParams("rename", { newName: "renamed" }),
    );

    expect(manager.rename).toHaveBeenCalledWith(FILE, 4, 8, "renamed");
    expect(resultText(result)).toContain("newName: renamed");
    expect(resultText(result)).toContain("src/example.ts:");
    expect(resultText(result)).toContain('[4:5] → "renamed"');
    expect(resultText(result)).toContain("src/other.ts:");
    expect(resultText(result)).toContain('[1:1] → "otherName"');
    expect(result.details).toEqual(edit);
  });

  it("rename reports when no edit is available", async () => {
    const result = await execute(
      positionParams("rename", { newName: "renamed" }),
    );
    expect(resultText(result)).toContain(
      "No rename available at this position.",
    );
    expect(result.details).toBeNull();
  });

  it("rename reports an edit with no displayable changes", async () => {
    manager.rename.mockResolvedValue({});
    const result = await execute(
      positionParams("rename", { newName: "renamed" }),
    );
    expect(resultText(result)).toContain("No edits.");
  });

  it("rename ignores operation-only documentChanges", async () => {
    manager.rename.mockResolvedValue({
      documentChanges: [
        { kind: "create", uri: "file:///workspace/src/created.ts" },
        {
          kind: "rename",
          oldUri: "file:///workspace/src/old.ts",
          newUri: "file:///workspace/src/new.ts",
        },
        { kind: "delete", uri: "file:///workspace/src/deleted.ts" },
      ],
    });
    const result = await execute(
      positionParams("rename", { newName: "renamed" }),
    );
    expect(resultText(result)).toContain("No edits.");
  });

  it("codeAction forwards the range and formats commands", async () => {
    const actions: CodeAction[] = [
      {
        title: "Fix issue",
        kind: "quickfix",
        isPreferred: true,
        command: { title: "Run fix", command: "fix" },
      },
      { title: "", command: { title: "Fallback", command: "fallback" } },
    ];
    manager.getCodeActions.mockResolvedValue(actions);

    const result = await execute(
      positionParams("codeAction", { endLine: 6, endColumn: 10 }),
    );

    expect(manager.getCodeActions).toHaveBeenCalledWith(FILE, 4, 8, 6, 10);
    expect(resultText(result)).toContain("1. Fix issue (quickfix) ★");
    expect(resultText(result)).toContain("2. Fallback");
    expect(result.details).toEqual(actions);
  });

  it("codeAction reports an empty action list", async () => {
    const result = await execute(positionParams("codeAction"));
    expect(resultText(result)).toContain("No code actions available.");
    expect(result.details).toEqual([]);
  });

  it("codeAction uses an untitled fallback", async () => {
    manager.getCodeActions.mockResolvedValue([{ title: "", command: null }]);
    const result = await execute(positionParams("codeAction"));
    expect(resultText(result)).toContain("1. Untitled action");
  });

  it.each([
    "definition",
    "references",
    "hover",
    "symbols",
    "diagnostics",
    "signature",
    "rename",
    "codeAction",
  ])("requires a file for %s", async (action) => {
    await expect(execute({ action })).rejects.toThrow(
      `Action "${action}" requires a file path.`,
    );
  });

  it.each([
    "definition",
    "references",
    "hover",
    "signature",
    "rename",
    "codeAction",
  ])("requires a position or matching query for %s", async (action) => {
    await expect(execute({ action, file: FILE })).rejects.toThrow(
      `Action "${action}" requires line/column or a query matching a symbol.`,
    );
  });

  it("fails when a position query does not match a symbol", async () => {
    await expect(
      execute({ action: "hover", file: FILE, query: "missing" }),
    ).rejects.toThrow(
      'Action "hover" requires line/column or a query matching a symbol.',
    );
    expect(manager.getDocumentSymbols).toHaveBeenCalledWith(FILE);
    expect(manager.getHover).not.toHaveBeenCalled();
  });

  it("requires a files array for workspace diagnostics", async () => {
    await expect(
      execute({ action: "workspace-diagnostics", files: [] }),
    ).rejects.toThrow(
      'Action "workspace-diagnostics" requires a "files" array.',
    );
    expect(manager.getDiagnosticsForFiles).not.toHaveBeenCalled();
  });

  it("requires newName for rename", async () => {
    await expect(execute(positionParams("rename"))).rejects.toThrow(
      'Action "rename" requires a "newName" parameter.',
    );
    expect(manager.rename).not.toHaveBeenCalled();
  });

  it("renders file, workspace, position, query, and fallback call labels", () => {
    const fileCall = tool.renderCall(
      {
        action: "symbols",
        file: FILE,
        query: "Alpha",
        severity: "error",
      },
      renderTheme,
    );
    expect(rendered(fileCall)).toContain("lsp symbols");
    expect(rendered(fileCall)).toContain(FILE);
    expect(rendered(fileCall)).toContain('query="Alpha"');
    expect(rendered(fileCall)).toContain("[error]");

    const workspaceCall = tool.renderCall(
      {
        action: "workspace-diagnostics",
        files: [FILE, OTHER_FILE],
        line: 2,
        column: 3,
      },
      renderTheme,
    );
    expect(rendered(workspaceCall)).toContain("2 file(s)");
    expect(rendered(workspaceCall)).toContain(":2:3");

    expect(rendered(tool.renderCall({}, renderTheme))).toContain("...");
  });

  it("renders partial, collapsed, expanded, and empty results", () => {
    const partial = tool.renderResult(
      { content: [] },
      { isPartial: true, expanded: false },
      renderTheme,
    );
    expect(rendered(partial)).toBe("");

    const output = Array.from({ length: 15 }, (_, i) => `output-${i}`).join(
      "\n",
    );
    const result = {
      content: [
        {
          type: "text",
          text: `action: hover\nquery: target\nseverity: error\nresolvedPosition: 1:2\n${output}`,
        },
      ],
    };
    const collapsed = tool.renderResult(
      result,
      { isPartial: false, expanded: false },
      renderTheme,
    );
    const collapsedText = rendered(collapsed);
    expect(collapsedText).toContain("action: hover");
    expect(collapsedText).toContain("output-9");
    expect(collapsedText).not.toContain("output-10");
    expect(collapsedText).toContain("... (5 more lines)");

    const expanded = tool.renderResult(
      result,
      { isPartial: false, expanded: true },
      renderTheme,
    );
    expect(rendered(expanded)).toContain("output-14");
    expect(rendered(expanded)).not.toContain("more lines");

    const empty = tool.renderResult(
      { content: [] },
      { isPartial: false, expanded: false },
      renderTheme,
    );
    expect(rendered(empty)).toBe("");
  });

  it("propagates manager failures", async () => {
    manager.getHover.mockRejectedValue(new Error("server down"));
    await expect(execute(positionParams("hover"))).rejects.toThrow(
      "server down",
    );
  });

  it("rejects an invalid execution context", async () => {
    await expect(
      tool.execute(
        "bad-context",
        positionParams("symbols"),
        undefined,
        undefined,
        undefined,
      ),
    ).rejects.toThrow("Invalid tool execution context");
  });

  it("supports the legacy Pi argument order", async () => {
    const controller = new AbortController();
    const onUpdate = vi.fn();
    const result = await execute(positionParams("hover"), {
      signal: controller.signal,
      onUpdate,
      convention: "legacy",
    });
    expect(resultText(result)).toContain("action: hover");
    expect(manager.getHover).toHaveBeenCalledWith(FILE, 4, 8);
  });

  it("honors a pre-aborted signal in the legacy argument order", async () => {
    const controller = new AbortController();
    controller.abort();
    const result = await execute(positionParams("hover"), {
      signal: controller.signal,
      onUpdate: vi.fn(),
      convention: "legacy",
      approved: false,
    });
    expect(result).toEqual({
      content: [{ type: "text", text: "Cancelled" }],
      details: { cancelled: true },
    });
    expect(coreMocks.getOrCreateManager).not.toHaveBeenCalled();
  });

  it("cancels an in-flight legacy manager request", async () => {
    const controller = new AbortController();
    let resolveRequest!: (value: Location[]) => void;
    manager.getDefinition.mockReturnValue(
      new Promise<Location[]>((resolve) => {
        resolveRequest = resolve;
      }),
    );
    const pending = execute(positionParams("definition"), {
      signal: controller.signal,
      onUpdate: vi.fn(),
      convention: "legacy",
    });
    await vi.waitFor(() => expect(manager.getDefinition).toHaveBeenCalled());
    controller.abort();
    await expect(pending).resolves.toEqual({
      content: [{ type: "text", text: "Cancelled" }],
      details: { cancelled: true },
    });
    resolveRequest([]);
    await Promise.resolve();
  });

  it("fails closed when direct execution is not authorized", async () => {
    authorizationMocks.authorizeLspCall.mockResolvedValue({
      block: true,
      reason: "authorization denied",
    });

    await expect(
      execute(positionParams("symbols"), { approved: false }),
    ).rejects.toThrow("authorization denied");
    expect(authorizationMocks.authorizeLspCall).toHaveBeenCalledOnce();
    expect(manager.getDocumentSymbols).not.toHaveBeenCalled();
  });

  it("carries tool_call approval into execute without asking twice", async () => {
    const id = "lsp-hook-approved";
    const params = positionParams("symbols");
    const ctx = makeContext();
    const event = { toolName: "lsp", toolCallId: id, input: params };

    await handlers.tool_call[0](event, ctx);
    expect(authorizationMocks.authorizeLspCall).toHaveBeenCalledTimes(1);

    const result = await execute(params, { id, approved: false, ctx });
    expect(resultText(result)).toContain("action: symbols");
    expect(authorizationMocks.authorizeLspCall).toHaveBeenCalledTimes(1);
  });

  it("clears a denied hook approval and ignores unrelated tools", async () => {
    const id = "lsp-hook-denied";
    markLspCallApproved(id);
    approvedIds.add(id);
    authorizationMocks.authorizeLspCall.mockResolvedValue({
      block: true,
      reason: "denied by hook",
    });
    const ctx = makeContext();

    const denied = await handlers.tool_call[0](
      { toolName: "lsp", toolCallId: id, args: positionParams("symbols") },
      ctx,
    );
    expect(denied).toEqual({ block: true, reason: "denied by hook" });

    await expect(
      execute(positionParams("symbols"), { id, approved: false, ctx }),
    ).rejects.toThrow("denied by hook");
    expect(authorizationMocks.authorizeLspCall).toHaveBeenCalledTimes(2);

    authorizationMocks.authorizeLspCall.mockClear();
    await expect(
      handlers.tool_call[0]({ toolName: "read", input: {} }, ctx),
    ).resolves.toBeUndefined();
    expect(authorizationMocks.authorizeLspCall).not.toHaveBeenCalled();
  });

  it("returns Cancelled without creating a manager when already aborted", async () => {
    const controller = new AbortController();
    controller.abort();

    const result = await execute(positionParams("hover"), {
      signal: controller.signal,
      approved: false,
    });

    expect(result).toEqual({
      content: [{ type: "text", text: "Cancelled" }],
      details: { cancelled: true },
    });
    expect(coreMocks.getOrCreateManager).not.toHaveBeenCalled();
  });

  it("cancels an in-flight manager request on abort", async () => {
    const controller = new AbortController();
    let resolveRequest!: (value: Location[]) => void;
    manager.getDefinition.mockReturnValue(
      new Promise<Location[]>((resolve) => {
        resolveRequest = resolve;
      }),
    );

    const pending = execute(positionParams("definition"), {
      signal: controller.signal,
    });
    await vi.waitFor(() => expect(manager.getDefinition).toHaveBeenCalled());
    controller.abort();

    await expect(pending).resolves.toEqual({
      content: [{ type: "text", text: "Cancelled" }],
      details: { cancelled: true },
    });
    resolveRequest([]);
    await Promise.resolve();
  });

  it("treats an aborted manager rejection as cancellation", async () => {
    manager.getHover.mockRejectedValue(new Error("aborted"));
    const result = await execute(positionParams("hover"));
    expect(result).toEqual({
      content: [{ type: "text", text: "Cancelled" }],
      details: { cancelled: true },
    });
  });
});
