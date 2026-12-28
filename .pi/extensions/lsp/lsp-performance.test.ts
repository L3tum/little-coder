import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { DocumentSymbol } from "vscode-languageserver-protocol";
import { LSPManager } from "./lsp-core.ts";

function symbol(name: string): DocumentSymbol {
  const range = {
    start: { line: 0, character: 0 },
    end: { line: 0, character: name.length },
  };
  return { name, kind: 13, range, selectionRange: range, children: [] };
}

function methodName(method: unknown): string {
  return typeof method === "string"
    ? method
    : String((method as { method?: unknown } | null)?.method ?? method);
}

function makeFakeConnection() {
  const requests: Array<{ method: unknown; params: unknown }> = [];
  const notifications: Array<{ method: unknown; params: unknown }> = [];
  let symbolHandler: (
    params: unknown,
  ) => Promise<DocumentSymbol[]> = async () => [];
  const connection = {
    requests,
    notifications,
    sendNotification(method: unknown, params: unknown) {
      notifications.push({ method, params });
      return Promise.resolve();
    },
    sendRequest(method: unknown, params: unknown) {
      requests.push({ method, params });
      if (methodName(method) === "textDocument/documentSymbol")
        return symbolHandler(params);
      return Promise.resolve(null);
    },
    onNotification() {},
    onRequest() {},
    onError() {},
    onClose() {},
    listen() {},
    end() {},
  };
  return {
    connection,
    requests,
    setSymbolHandler(handler: (params: unknown) => Promise<DocumentSymbol[]>) {
      symbolHandler = handler;
    },
  };
}

function makeFakeClient(
  root: string,
  connection: ReturnType<typeof makeFakeConnection>["connection"],
) {
  return {
    connection,
    process: { kill: vi.fn() } as any,
    diagnostics: new Map<string, any[]>(),
    openFiles: new Map<string, { version: number; lastAccess: number }>(),
    synced: new Map<
      string,
      { freshnessKey: string | null; contentHash: string }
    >(),
    listeners: new Map<string, Array<() => void>>(),
    stderr: [] as string[],
    capabilities: undefined,
    root,
    closed: false,
  };
}

describe("LSP request and symbol-cache performance", () => {
  let tmpdir: string;
  let file: string;
  let manager: LSPManager;
  let harness: ReturnType<typeof makeFakeConnection>;
  let client: ReturnType<typeof makeFakeClient>;

  beforeEach(() => {
    tmpdir = fs.mkdtempSync(path.join(os.tmpdir(), "lsp-performance-"));
    fs.writeFileSync(path.join(tmpdir, "tsconfig.json"), "{}\n");
    file = path.join(tmpdir, "a.ts");
    fs.writeFileSync(file, "const x = 1;\n");

    manager = new LSPManager(tmpdir);
    harness = makeFakeConnection();
    client = makeFakeClient(tmpdir, harness.connection);
    (manager as any).clients.set(`typescript:${tmpdir}`, client);
  });

  afterEach(async () => {
    vi.useRealTimers();
    await manager.shutdown();
    vi.restoreAllMocks();
    fs.rmSync(tmpdir, { recursive: true, force: true });
  });

  function symbolRequests() {
    return harness.requests.filter(
      (request) => methodName(request.method) === "textDocument/documentSymbol",
    );
  }

  it("coalesces concurrent symbol requests and reuses the result", async () => {
    let resolveSymbols!: (symbols: DocumentSymbol[]) => void;
    harness.setSymbolHandler(
      () =>
        new Promise<DocumentSymbol[]>((resolve) => {
          resolveSymbols = resolve;
        }),
    );

    const first = manager.getDocumentSymbols(file);
    const second = manager.getDocumentSymbols(file);
    await vi.waitFor(() => expect(symbolRequests()).toHaveLength(1));
    resolveSymbols([symbol("shared")]);

    expect((await first).map((s) => s.name)).toEqual(["shared"]);
    expect((await second).map((s) => s.name)).toEqual(["shared"]);
    await manager.getDocumentSymbols(file);
    expect(symbolRequests()).toHaveLength(1);
  });

  it("invalidates cached symbols after a content change and didClose", async () => {
    let current = [symbol("before")];
    harness.setSymbolHandler(async () => current);

    expect((await manager.getDocumentSymbols(file)).map((s) => s.name)).toEqual(
      ["before"],
    );
    current = [symbol("after-edit")];
    fs.writeFileSync(file, "const x = 2; // changed\n");
    expect((await manager.getDocumentSymbols(file)).map((s) => s.name)).toEqual(
      ["after-edit"],
    );
    expect(symbolRequests()).toHaveLength(2);

    current = [symbol("after-close")];
    (manager as any).closeFile(client, file);
    expect((await manager.getDocumentSymbols(file)).map((s) => s.name)).toEqual(
      ["after-close"],
    );
    expect(symbolRequests()).toHaveLength(3);
  });

  it("does not cache a failed symbol request", async () => {
    let attempts = 0;
    harness.setSymbolHandler(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("server unavailable");
      return [symbol("recovered")];
    });

    expect(await manager.getDocumentSymbols(file)).toEqual([]);
    expect((await manager.getDocumentSymbols(file)).map((s) => s.name)).toEqual(
      ["recovered"],
    );
    expect(symbolRequests()).toHaveLength(2);
  });

  it("rejects a request that never answers after the deadline", async () => {
    vi.useFakeTimers();
    const stalledClient = {
      ...client,
      connection: {
        ...client.connection,
        sendRequest: () => new Promise(() => {}),
      },
    };
    const pending = (manager as any).request(
      stalledClient,
      "test/request",
      {},
      "test request",
    );
    const rejection = expect(pending).rejects.toThrow("test request timed out");
    await vi.advanceTimersByTimeAsync(10_000);
    await rejection;
  });
});
