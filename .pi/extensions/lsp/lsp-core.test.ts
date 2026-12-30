// Unit tests for the `forgetClosedFile` helper in lsp-core.ts: closing a
// file must drop the openFiles entry, the cached diagnostics entry, AND the
// per-(client, file) sync-cache entry (previously closeFile only deleted
// openFiles, so diagnostics for closed files accumulated for the client's
// lifetime).
//
// Also covers the sync cache (P1 perf fix): query ops on an unchanged file
// must not re-read the file or re-send a full-content didChange, while a
// real content change must still sync the new content to the server.
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawn } from "node:child_process";
import { Readable, Writable } from "node:stream";
import {
  createMessageConnection,
  StreamMessageReader,
  StreamMessageWriter,
} from "vscode-languageserver-protocol/node.js";
import {
  SymbolTag,
  type SymbolInformation,
  type SymbolTag as SymbolTagType,
} from "vscode-languageserver-protocol";
import { forgetClosedFile, LSPManager } from "./lsp-core.ts";

const A = "/tmp/fake/a.ts";
const B = "/tmp/fake/b.ts";

async function drainUnhandledRejection(): Promise<void> {
  // Node emits unhandledRejection after the current event-loop turn. Drain
  // two immediate checkpoints instead of relying on a wall-clock sleep.
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));
}

function fakeClient(paths: string[]) {
  return {
    openFiles: new Map(
      paths.map((p) => [p, { version: 1, lastAccess: Date.now() } as const]),
    ),
    diagnostics: new Map(
      paths.map((p) => [
        p,
        [
          {
            range: {
              start: { line: 0, character: 0 },
              end: { line: 0, character: 5 },
            },
            severity: 1,
            message: "fake diagnostic",
          },
        ],
      ]),
    ),
    synced: new Map(
      paths.map((p) => [p, { freshnessKey: "k", contentHash: "h" } as const]),
    ),
  };
}

describe("forgetClosedFile", () => {
  it("removes openFiles, diagnostics, and sync-cache entries for a known path", () => {
    const client = fakeClient([A, B]);
    forgetClosedFile(client as any, A);
    expect(client.openFiles.has(A)).toBe(false);
    expect(client.diagnostics.has(A)).toBe(false);
    expect(client.synced.has(A)).toBe(false);
    // Sibling entries are untouched.
    expect(client.openFiles.has(B)).toBe(true);
    expect(client.diagnostics.has(B)).toBe(true);
    expect(client.synced.has(B)).toBe(true);
  });

  it("is a no-op for an unknown path", () => {
    const client = fakeClient([A]);
    forgetClosedFile(client as any, "/tmp/fake/does-not-exist.ts");
    expect(client.openFiles.has(A)).toBe(true);
    expect(client.diagnostics.has(A)).toBe(true);
    expect(client.openFiles.size).toBe(1);
    expect(client.diagnostics.size).toBe(1);
  });

  it("is safe on an empty client", () => {
    const client = fakeClient([]);
    forgetClosedFile(client as any, A);
    expect(client.openFiles.size).toBe(0);
    expect(client.diagnostics.size).toBe(0);
  });

  it("is idempotent when called twice for the same path", () => {
    const client = fakeClient([A]);
    forgetClosedFile(client as any, A);
    forgetClosedFile(client as any, A);
    expect(client.openFiles.size).toBe(0);
    expect(client.diagnostics.size).toBe(0);
    expect(client.synced.size).toBe(0);
  });
});

describe("LSP SymbolInformation normalization", () => {
  it("converts deprecated-only metadata and preserves existing tags", async () => {
    const manager = new LSPManager("/tmp/fake");
    const range = {
      start: { line: 0, character: 0 },
      end: { line: 0, character: 1 },
    };
    const location = { uri: "file:///tmp/fake/a.ts", range };
    const futureTag = 2 as SymbolTagType;
    const input: SymbolInformation[] = [
      {
        name: "legacy",
        kind: 13,
        location,
        deprecated: true,
      },
      {
        name: "tagged",
        kind: 13,
        location,
        deprecated: true,
        tags: [futureTag],
      },
    ];

    try {
      const symbols = (manager as any).normalizeSymbols(input);

      expect(symbols[0].tags).toEqual([SymbolTag.Deprecated]);
      expect(symbols[0]).not.toHaveProperty("deprecated");
      expect(symbols[1].tags).toEqual([futureTag, SymbolTag.Deprecated]);
      expect(symbols[1]).not.toHaveProperty("deprecated");
    } finally {
      await manager.shutdown();
    }
  });
});

// ---------------------------------------------------------------------------
// Sync cache (P1): per-(client, file) "last synced" state gates the full
// file re-read + full-content didChange on every query op. Hermetic temp
// dir + in-process mock LSP client (no real language server spawned).
// ---------------------------------------------------------------------------

interface FakeNotification {
  method: string;
  params: any;
}

function makeFakeConnection() {
  const notifications: FakeNotification[] = [];
  return {
    notifications,
    sendNotification(method: string, params: any) {
      notifications.push({ method, params });
      return Promise.resolve();
    },
    sendRequest(method: string) {
      if (method === "textDocument/hover")
        return Promise.resolve({ contents: "fake hover" });
      return Promise.resolve(null);
    },
    onNotification() {},
    onRequest() {},
    onError() {},
    onClose() {},
    listen() {},
    end() {},
  };
}

function makeFakeClient(
  root: string,
  connection: ReturnType<typeof makeFakeConnection>,
) {
  return {
    connection,
    process: {} as any,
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

function methodOf(n: FakeNotification): string {
  // lsp-core sends `XxxNotification.type` (a ProtocolNotificationType
  // object), whose real method name lives on `.method`.
  return typeof n.method === "string"
    ? n.method
    : String((n.method as any)?.method);
}

function didChanges(conn: ReturnType<typeof makeFakeConnection>) {
  return conn.notifications.filter(
    (n) => methodOf(n) === "textDocument/didChange",
  );
}

function didOpens(conn: ReturnType<typeof makeFakeConnection>) {
  return conn.notifications.filter(
    (n) => methodOf(n) === "textDocument/didOpen",
  );
}

function countReads(spy: ReturnType<typeof vi.spyOn>, file: string) {
  return spy.mock.calls.filter((c) => String(c[0]) === file).length;
}

describe("lsp-core sync cache", () => {
  let tmpdir: string;
  let manager: LSPManager;
  let conn: ReturnType<typeof makeFakeConnection>;
  let client: ReturnType<typeof makeFakeClient>;
  let file: string;

  beforeEach(() => {
    tmpdir = fs.mkdtempSync(path.join(os.tmpdir(), "lsp-sync-"));
    // tsconfig.json makes the temp dir the typescript project root.
    fs.writeFileSync(path.join(tmpdir, "tsconfig.json"), "{}\n");
    file = path.join(tmpdir, "a.ts");
    fs.writeFileSync(file, "const x = 1;\n");

    manager = new LSPManager(tmpdir);
    conn = makeFakeConnection();
    client = makeFakeClient(tmpdir, conn);
    (manager as any).clients.set(`typescript:${tmpdir}`, client);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(tmpdir, { recursive: true, force: true });
  });

  it("first query opens + syncs the file exactly once", async () => {
    await manager.getHover(file, 1, 1);
    expect(didOpens(conn)).toHaveLength(1);
    expect(didChanges(conn)).toHaveLength(1);
    expect(didChanges(conn)[0].params.contentChanges[0].text).toBe(
      "const x = 1;\n",
    );
    expect(client.synced.has(file)).toBe(true);
  });

  it("second query on an unchanged file triggers no new read and no new didChange", async () => {
    // Spy on the manager's file-read entry point (node:fs namespace props
    // are not redefinable, so vi.spyOn(fs, ...) is not usable here).
    const readSpy = vi.spyOn(LSPManager.prototype as any, "readFile");

    await manager.getHover(file, 1, 1);
    const readsAfterFirst = countReads(readSpy, file);
    expect(readsAfterFirst).toBeGreaterThan(0);
    expect(didChanges(conn)).toHaveLength(1);

    // Same on-disk freshness key → server already has the content.
    await manager.getHover(file, 1, 1);
    expect(countReads(readSpy, file)).toBe(readsAfterFirst); // no re-read
    expect(didChanges(conn)).toHaveLength(1); // no new didChange
    expect(didOpens(conn)).toHaveLength(1); // no re-open either
  });

  it("content change on disk syncs a new didChange with the new content", async () => {
    await manager.getHover(file, 1, 1);
    expect(didChanges(conn)).toHaveLength(1);

    const newContent = "const x = 2; // changed\n";
    fs.writeFileSync(file, newContent);

    await manager.getHover(file, 1, 1);
    const changes = didChanges(conn);
    expect(changes).toHaveLength(2);
    expect(changes[1].params.contentChanges[0].text).toBe(newContent);
  });

  it("mtime-only touch (content identical) skips didChange", async () => {
    await manager.getHover(file, 1, 1);
    expect(didChanges(conn)).toHaveLength(1);

    const now = new Date();
    fs.utimesSync(file, now, now);

    await manager.getHover(file, 1, 1);
    // Freshness key moved, hash equal → nothing re-sent.
    expect(didChanges(conn)).toHaveLength(1);
    // Cache refreshed with the new key, so a follow-up query is a no-op.
    await manager.getHover(file, 1, 1);
    expect(didChanges(conn)).toHaveLength(1);
  });

  it("close drops the sync cache; the next query re-opens the file", async () => {
    await manager.getHover(file, 1, 1);
    expect(didOpens(conn)).toHaveLength(1);

    forgetClosedFile(client, file);
    expect(client.synced.has(file)).toBe(false);
    expect(client.openFiles.has(file)).toBe(false);

    await manager.getHover(file, 1, 1);
    expect(didOpens(conn)).toHaveLength(2);
    expect(client.synced.has(file)).toBe(true);
  });

  it("diagnostics on an unchanged file return cached diagnostics without re-read", async () => {
    const readSpy = vi.spyOn(LSPManager.prototype as any, "readFile");

    // Seed the client's cached diagnostics (as a publish would).
    client.diagnostics.set(file, [
      {
        range: {
          start: { line: 0, character: 0 },
          end: { line: 0, character: 5 },
        },
        severity: 1,
        message: "cached diagnostic",
      },
    ]);

    // Isolate the sync-cache assertion from the real diagnostics debounce;
    // the fake client has no push event to wait for.
    (manager as any).waitForDiagnostics = () => Promise.resolve(true);
    const first = await manager.touchFileAndWait(file, 100);
    expect(first.receivedResponse).toBe(true);
    const readsAfterFirst = countReads(readSpy, file);

    const second = await manager.touchFileAndWait(file, 100);
    expect(second.receivedResponse).toBe(true);
    expect(second.diagnostics).toHaveLength(1);
    expect(second.diagnostics[0].message).toBe("cached diagnostic");
    expect(countReads(readSpy, file)).toBe(readsAfterFirst); // no re-read
  });
});

// ---------------------------------------------------------------------------
// Regression: LSP server dies right after answering `initialize`.
// In that window the fire-and-forget `initialized` notification sent by
// initClient is written to a dead pipe (EPIPE / ERR_STREAM_DESTROYED).
// The write promise must be handled — otherwise the unhandled rejection
// escalates to an uncaughtException (pi registers no unhandledRejection
// handler, Node >= 15 throws) and pi crashes at startup:
//   "pi exiting due to uncaughtException: Error: write EPIPE"
// ---------------------------------------------------------------------------

const DYING_FAKE_SERVER = `
  let buf = "";
  process.stdin.on("data", (d) => {
    buf += d.toString();
    const sep = buf.indexOf("\\r\\n\\r\\n");
    if (sep < 0) return;
    const head = buf.slice(0, sep);
    const lenLine = head.split("\\r\\n").find((l) => l.startsWith("Content-Length:"));
    if (!lenLine) return;
    const len = parseInt(lenLine.slice("Content-Length:".length).trim(), 10);
    const bodyStart = sep + 4;
    if (buf.length < bodyStart + len) return;
    const msg = JSON.parse(buf.slice(bodyStart, bodyStart + len));
    buf = buf.slice(bodyStart + len);
    if (msg.method === "initialize") {
      const resp = JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { capabilities: {} } });
      process.stdout.write("Content-Length: " + resp.length + "\\r\\n\\r\\n" + resp);
      // Die right after answering, like a crashing language server.
      process.exit(0);
    }
  });
`;

describe("lsp-core initClient: server death after initialize", () => {
  it("does not leak an unhandled rejection when the server exits right after answering initialize", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "lsp-dying-"));
    const child = spawn(process.execPath, ["-e", DYING_FAKE_SERVER], {
      stdio: ["pipe", "pipe", "pipe"],
    });

    try {
      const manager = new LSPManager(root);
      const client = await (manager as any).initClient(
        {
          id: "typescript",
          extensions: [".ts"],
          findRoot: () => root,
          spawn: async () => ({ process: child }),
        },
        root,
      );
      expect(client).toBeDefined();

      // Wait for the actual close transition, then drain the dead-pipe
      // rejection checkpoint. Without the fix, vitest fails on the
      // unhandled rejection.
      await vi.waitFor(() => expect(client.closed).toBe(true), {
        timeout: 2_000,
        interval: 10,
      });
      await drainUnhandledRejection();
      expect(client.closed).toBe(true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// Regression: the "jsonrpc" hard crash on /new in a stale session.
//
// vscode-jsonrpc 8.2.0 Connection.sendRequest builds its promise with
// `new Promise(async (resolve, reject) => {...})`; when the request WRITE
// fails (dead LSP pipe), its catch block's trailing `throw error;` only
// rejects the async executor's IMPLICIT promise — discarded by new Promise.
// That floating rejection is unhandled, pi registers no unhandledRejection
// handler, and Node >= 15 escalates it to uncaughtException, crashing the
// whole pi process with a vscode-jsonrpc stack. `LSPManager.shutdown()`
// (fired by session_shutdown on /new) hits exactly this when a language
// server in a stale session has already died.
//
// The node_modules patch (scripts/patch-node-modules.mjs, "vscode-jsonrpc:
// sendRequest write failure must not leak an unhandled rejection") removes
// the rethrow at the source; the process-level guard in lsp-core.ts is the
// safety net. The first test below pins the patch (it fails on unpatched
// 8.2.0); the second pins the /new shutdown path end to end.
// ---------------------------------------------------------------------------

describe("vscode-jsonrpc sendRequest on a dead pipe (postinstall patch)", () => {
  it("does not leak an unhandled rejection when the request write fails", async () => {
    const rejections: unknown[] = [];
    const onRejection = (r: unknown) => rejections.push(r);
    process.on("unhandledRejection", onRejection);

    try {
      // A writable whose writes always fail — like the stdin pipe of a
      // language server that is already dead.
      const dead = new Writable({
        write(_chunk: Buffer, _enc: string, cb: (e?: Error | null) => void) {
          cb(new Error("write EPIPE"));
        },
      });
      const never = new Readable({ read() {} });

      const conn = createMessageConnection(
        new StreamMessageReader(never),
        new StreamMessageWriter(dead),
      );
      conn.onNotification("*", () => {});
      conn.listen();

      // The caller-visible promise must reject (handleable by callers)...
      let caught: unknown = null;
      try {
        await conn.sendRequest("shutdown");
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeDefined();

      // ...and — with the postinstall patch — nothing else may escape.
      // Without the patch, vscode-jsonrpc 8.2.0 leaks exactly one floating
      // rejection from the async Promise executor in sendRequest (stack
      // through vscode-jsonrpc/lib/node/ril.js) after this await.
      await drainUnhandledRejection();
      expect(rejections).toHaveLength(0);
    } finally {
      process.off("unhandledRejection", onRejection);
    }
  }, 5000);
});

describe("lsp-core shutdown (/new): dead client pipe", () => {
  it("survives a client whose server died: no throw, no unhandled rejection", async () => {
    const rejections: unknown[] = [];
    const onRejection = (r: unknown) => rejections.push(r);
    process.on("unhandledRejection", onRejection);

    const root = fs.mkdtempSync(path.join(os.tmpdir(), "lsp-shutdown-"));
    try {
      const epipe = () => Promise.reject(new Error("write EPIPE"));
      const deadConn = {
        notifications: [] as FakeNotification[],
        sendNotification(_method: string, _params?: unknown) {
          return epipe();
        },
        sendRequest(_method: string) {
          return epipe();
        },
        onNotification() {},
        onRequest() {},
        onError() {},
        onClose() {},
        listen() {},
        end() {},
      };
      const client = makeFakeClient(root, deadConn as any);
      client.process = { kill() {} };

      const manager = new LSPManager(root);
      (manager as any).clients.set(`typescript:${root}`, client);

      // /new → session_shutdown → shutdownManager → manager.shutdown().
      // Before the fix, sendRequest("shutdown") on the dead pipe leaked an
      // unhandled rejection and crashed pi.
      await expect(manager.shutdown()).resolves.toBeUndefined();
      expect(client.closed).toBe(true);

      // Drain the checkpoint where a leaked promise surfaces as an
      // unhandled rejection.
      await drainUnhandledRejection();
      expect(rejections).toHaveLength(0);
    } finally {
      process.off("unhandledRejection", onRejection);
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 5000);
});
