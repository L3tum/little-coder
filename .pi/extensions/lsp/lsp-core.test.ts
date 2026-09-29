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
import { forgetClosedFile, LSPManager } from "./lsp-core.ts";

const A = "/tmp/fake/a.ts";
const B = "/tmp/fake/b.ts";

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
    forgetClosedFile(client, A);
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
    forgetClosedFile(client, "/tmp/fake/does-not-exist.ts");
    expect(client.openFiles.has(A)).toBe(true);
    expect(client.diagnostics.has(A)).toBe(true);
    expect(client.openFiles.size).toBe(1);
    expect(client.diagnostics.size).toBe(1);
  });

  it("is safe on an empty client", () => {
    const client = fakeClient([]);
    forgetClosedFile(client, A);
    expect(client.openFiles.size).toBe(0);
    expect(client.diagnostics.size).toBe(0);
  });

  it("is idempotent when called twice for the same path", () => {
    const client = fakeClient([A]);
    forgetClosedFile(client, A);
    forgetClosedFile(client, A);
    expect(client.openFiles.size).toBe(0);
    expect(client.diagnostics.size).toBe(0);
    expect(client.synced.size).toBe(0);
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
