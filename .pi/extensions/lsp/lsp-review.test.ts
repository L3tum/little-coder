import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { clearLittleCoderScopeCache } from "../_shared/little-coder-settings.mjs";
import { LSP_SERVERS, LSPManager, shutdownManager } from "./lsp-core.ts";
import lspExtension from "./index.ts";

const typescript = LSP_SERVERS.find((server) => server.id === "typescript")!;

function methodName(method: unknown): string {
  return typeof method === "string"
    ? method
    : String((method as { method?: unknown } | null)?.method ?? method);
}

function fakeConnection() {
  return {
    sendNotification() {
      return Promise.resolve();
    },
    sendRequest(method: unknown) {
      // The review performance tests replace waitForDiagnostics; no pull
      // request is needed when a pushed diagnostic is supplied.
      if (methodName(method) === "initialize") return Promise.resolve({});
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

function fakeClient(root: string) {
  return {
    connection: fakeConnection(),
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

function diagnostic(message = "review diagnostic") {
  return {
    range: {
      start: { line: 0, character: 0 },
      end: { line: 0, character: 1 },
    },
    severity: 1 as const,
    message,
  };
}

describe("LSP review security regressions", () => {
  let dirs: string[];
  let previousAgentDir: string | undefined;
  let previousPkgRoot: string | undefined;

  beforeEach(() => {
    dirs = [];
    previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    previousPkgRoot = process.env.LITTLE_CODER_PKG_ROOT;
    const agent = fs.mkdtempSync(path.join(os.tmpdir(), "lsp-review-agent-"));
    const pkg = fs.mkdtempSync(path.join(os.tmpdir(), "lsp-review-pkg-"));
    dirs.push(agent, pkg);
    process.env.PI_CODING_AGENT_DIR = agent;
    process.env.LITTLE_CODER_PKG_ROOT = pkg;
    fs.writeFileSync(path.join(agent, "trust.json"), "{}\n");
  });

  afterEach(async () => {
    await shutdownManager();
    vi.restoreAllMocks();
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    if (previousPkgRoot === undefined) delete process.env.LITTLE_CODER_PKG_ROOT;
    else process.env.LITTLE_CODER_PKG_ROOT = previousPkgRoot;
    for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
  });

  function tempDir(name: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), name));
    dirs.push(dir);
    return dir;
  }

  function writeLocalServer(root: string): string {
    const local = path.join(
      root,
      "node_modules/.bin/typescript-language-server",
    );
    fs.mkdirSync(path.dirname(local), { recursive: true });
    fs.writeFileSync(
      local,
      "#!/usr/bin/env node\nsetTimeout(() => {}, 1000);\n",
      { mode: 0o755 },
    );
    return local;
  }

  it("does not discover an outside package.json for an outside source file", () => {
    const cwd = tempDir("lsp-review-cwd-");
    const outside = tempDir("lsp-review-outside-");
    fs.writeFileSync(path.join(outside, "package.json"), "{}\n");
    fs.mkdirSync(path.join(outside, "src"));
    const file = path.join(outside, "src/a.ts");
    fs.writeFileSync(file, "export const outside = true;\n");

    expect(typescript.findRoot(file, cwd)).toBeUndefined();
  });

  it("canonicalizes a relative workspace root without duplicating it", () => {
    const cwd = tempDir("lsp-review-cwd-");
    fs.mkdirSync(path.join(cwd, "src"));
    fs.writeFileSync(path.join(cwd, "package.json"), "{}\n");
    fs.writeFileSync(path.join(cwd, "src/a.ts"), "export {};\n");
    const relativeCwd = path.relative(process.cwd(), cwd);

    expect(typescript.findRoot("src/a.ts", relativeCwd)).toBe(
      fs.realpathSync(cwd),
    );
  });

  it("never spawns or reads an outside project server for an outside file", async () => {
    const cwd = tempDir("lsp-review-cwd-");
    const outside = tempDir("lsp-review-outside-");
    fs.writeFileSync(path.join(outside, "package.json"), "{}\n");
    writeLocalServer(outside);
    const file = path.join(outside, "a.ts");
    fs.writeFileSync(file, "export const OUTSIDE_SECRET = true;\n");
    const agent = process.env.PI_CODING_AGENT_DIR!;
    fs.writeFileSync(
      path.join(agent, "trust.json"),
      JSON.stringify({ [fs.realpathSync(outside)]: true }) + "\n",
    );
    const manager = new LSPManager(cwd);
    try {
      await expect(manager.getClientsForFile(file)).resolves.toEqual([]);
    } finally {
      await manager.shutdown();
    }
  });

  it("rejects symlink escapes for both a linked directory and a linked file", () => {
    const cwd = tempDir("lsp-review-cwd-");
    const outside = tempDir("lsp-review-outside-");
    fs.writeFileSync(path.join(outside, "package.json"), "{}\n");
    fs.mkdirSync(path.join(outside, "src"));
    const outsideFile = path.join(outside, "src/a.ts");
    fs.writeFileSync(outsideFile, "export const outside = true;\n");
    fs.symlinkSync(outside, path.join(cwd, "linked"), "dir");
    fs.symlinkSync(outsideFile, path.join(cwd, "linked-file.ts"), "file");

    expect(
      typescript.findRoot(path.join(cwd, "linked/src/a.ts"), cwd),
    ).toBeUndefined();
    expect(
      typescript.findRoot(path.join(cwd, "linked-file.ts"), cwd),
    ).toBeUndefined();
  });

  it("does not treat a symlinked project marker outside the workspace as a root", () => {
    const cwd = tempDir("lsp-review-cwd-");
    const outside = tempDir("lsp-review-outside-");
    fs.mkdirSync(path.join(cwd, "src"));
    fs.writeFileSync(
      path.join(cwd, "src/a.ts"),
      "export const inside = true;\n",
    );
    fs.writeFileSync(path.join(outside, "package.json"), "{}\n");
    fs.symlinkSync(
      path.join(outside, "package.json"),
      path.join(cwd, "package.json"),
    );

    expect(
      typescript.findRoot(path.join(cwd, "src/a.ts"), cwd),
    ).toBeUndefined();
  });

  it("requires trust or explicit approval for the preferred project-local server", async () => {
    const root = tempDir("lsp-review-project-");
    writeLocalServer(root);

    await expect(typescript.spawn(root)).resolves.toBeUndefined();

    // The second argument is the manager's explicit per-session approval
    // signal. It must be sufficient without weakening the warmup trust gate.
    const approved = await typescript.spawn(root, true);
    expect(approved).toBeDefined();
    approved?.process.kill();
  });

  it("allows the preferred local server after explicit project trust", async () => {
    const root = tempDir("lsp-review-project-");
    writeLocalServer(root);
    const agent = process.env.PI_CODING_AGENT_DIR!;
    fs.writeFileSync(
      path.join(agent, "trust.json"),
      JSON.stringify({ [fs.realpathSync(root)]: true }) + "\n",
    );

    const trusted = await typescript.spawn(root);
    expect(trusted).toBeDefined();
    trusted?.process.kill();
  });

  it("does not execute a project-local shim whose target escapes the root", async () => {
    const root = tempDir("lsp-review-project-");
    const outside = tempDir("lsp-review-outside-");
    const escaped = path.join(outside, "typescript-language-server");
    fs.writeFileSync(
      escaped,
      "#!/usr/bin/env node\nsetTimeout(() => {}, 1000);\n",
      {
        mode: 0o755,
      },
    );
    const local = path.join(
      root,
      "node_modules/.bin/typescript-language-server",
    );
    fs.mkdirSync(path.dirname(local), { recursive: true });
    fs.symlinkSync(escaped, local);

    await expect(typescript.spawn(root, true)).resolves.toBeUndefined();
  });

  it("enables a discovered root only after explicit file approval", async () => {
    const cwd = tempDir("lsp-review-cwd-");
    fs.writeFileSync(path.join(cwd, "package.json"), "{}\n");
    writeLocalServer(cwd);
    const file = path.join(cwd, "a.ts");
    fs.writeFileSync(file, "export const approved = true;\n");
    const manager = new LSPManager(cwd);
    const client = fakeClient(cwd);
    const init = vi
      .spyOn(manager as any, "initClient")
      .mockResolvedValue(client);
    try {
      await expect(manager.getClientsForFile(file)).resolves.toEqual([]);
      expect(init).not.toHaveBeenCalled();
      manager.authorizeFile(file);
      await expect(manager.getClientsForFile(file)).resolves.toEqual([client]);
      expect(init).toHaveBeenCalledTimes(1);
    } finally {
      await manager.shutdown();
    }
  });

  it("disposes a client whose trust is revoked during initialization", async () => {
    const cwd = tempDir("lsp-review-cwd-");
    fs.writeFileSync(path.join(cwd, "package.json"), "{}\n");
    const file = path.join(cwd, "a.ts");
    fs.writeFileSync(file, "export {};\n");
    const manager = new LSPManager(cwd);
    const client = fakeClient(cwd);
    (client as any).requiresProjectTrust = true;
    client.connection.end = vi.fn();
    vi.spyOn(manager as any, "initClient").mockResolvedValue(client);
    vi.spyOn(manager as any, "rootAuthorized")
      .mockReturnValueOnce(true)
      .mockReturnValueOnce(false);
    try {
      await expect(manager.getClientsForFile(file)).resolves.toEqual([]);
      expect(client.process.kill).toHaveBeenCalledTimes(1);
      expect(client.connection.end).toHaveBeenCalledTimes(1);
    } finally {
      await manager.shutdown();
    }
  });

  it("suppresses startup warmup for an untrusted project", async () => {
    const cwd = tempDir("lsp-review-cwd-");
    fs.writeFileSync(path.join(cwd, "package.json"), "{}\n");
    const spy = vi
      .spyOn(LSPManager.prototype, "getClientsForFile")
      .mockResolvedValue([]);
    const handlers: Record<string, Array<(...args: any[]) => any>> = {};
    const pi: any = {
      on(event: string, handler: any) {
        (handlers[event] ??= []).push(handler);
      },
      registerTool: vi.fn(),
      registerCommand: vi.fn(),
      registerMessageRenderer: vi.fn(),
      appendEntry: vi.fn(),
    };
    lspExtension(pi);
    const ctx = {
      cwd,
      hasUI: false,
      sessionManager: { getBranch: () => [] },
    };

    await handlers.session_start[0]({}, ctx);
    expect(spy).not.toHaveBeenCalled();
  });

  it("authorizes LSP calls and rejects outside files before execution", async () => {
    const cwd = tempDir("lsp-review-cwd-");
    const outside = tempDir("lsp-review-outside-");
    fs.writeFileSync(path.join(cwd, "package.json"), "{}\n");
    const file = path.join(cwd, "a.ts");
    fs.writeFileSync(file, "export const inside = true;\n");
    const handlers: Record<string, Array<(...args: any[]) => any>> = {};
    const pi: any = {
      on(event: string, handler: any) {
        (handlers[event] ??= []).push(handler);
      },
      registerTool: vi.fn(),
      registerCommand: vi.fn(),
      registerMessageRenderer: vi.fn(),
      appendEntry: vi.fn(),
    };
    lspExtension(pi);
    const confirm = vi.fn().mockResolvedValue(true);
    const ctx = {
      cwd,
      hasUI: true,
      ui: { confirm },
      sessionManager: { getBranch: () => [], getSessionId: () => "lsp-review" },
    };
    const event = { toolName: "lsp", input: { action: "symbols", file } };

    await expect(handlers.tool_call[0](event, ctx)).resolves.toBeUndefined();
    expect(confirm).toHaveBeenCalledTimes(1);

    const outsideEvent = {
      toolName: "lsp",
      input: { action: "symbols", file: path.join(outside, "a.ts") },
    };
    const blocked = await handlers.tool_call[0](outsideEvent, ctx);
    expect(blocked).toMatchObject({ block: true });
    expect(blocked.reason).toContain("outside the workspace");
    expect(confirm).toHaveBeenCalledTimes(1);

    // The raw relative spelling must reach the component-wise canonicalizer;
    // path.resolve() would incorrectly collapse this link/.. to cwd/secret.ts.
    fs.mkdirSync(path.join(outside, "nested"));
    fs.writeFileSync(path.join(outside, "secret.ts"), "export {};\n");
    fs.symlinkSync(path.join(outside, "nested"), path.join(cwd, "link"), "dir");
    const traversal = await handlers.tool_call[0](
      {
        toolName: "lsp",
        input: { action: "symbols", file: "link/../secret.ts" },
      },
      ctx,
    );
    expect(traversal).toMatchObject({ block: true });
    expect(confirm).toHaveBeenCalledTimes(1);

    const agent = process.env.PI_CODING_AGENT_DIR!;
    fs.writeFileSync(
      path.join(agent, "settings.json"),
      JSON.stringify({
        little_coder: {
          security: {
            prefixes: { global: { "lsp symbols": "deny" } },
          },
        },
      }) + "\n",
    );
    clearLittleCoderScopeCache();
    const actionDenied = await handlers.tool_call[0](
      {
        toolName: "lsp",
        toolCallId: "lsp-action-denied",
        input: { action: "symbols", file },
      },
      ctx,
    );
    expect(actionDenied).toMatchObject({ block: true });
    expect(confirm).toHaveBeenCalledTimes(1);
  });
});

describe("LSP bounded parallel workspace diagnostics", () => {
  let tmpdir: string;
  let manager: LSPManager;
  let client: ReturnType<typeof fakeClient>;

  beforeEach(() => {
    tmpdir = fs.mkdtempSync(path.join(os.tmpdir(), "lsp-review-perf-"));
    fs.writeFileSync(path.join(tmpdir, "tsconfig.json"), "{}\n");
    manager = new LSPManager(tmpdir);
    client = fakeClient(tmpdir);
    (manager as any).clients.set(`typescript:${tmpdir}`, client);
  });

  afterEach(async () => {
    vi.useRealTimers();
    await manager.shutdown();
    fs.rmSync(tmpdir, { recursive: true, force: true });
  });

  function writeFiles(count: number): string[] {
    return Array.from({ length: count }, (_, index) => {
      const file = path.join(tmpdir, `file-${index}.ts`);
      fs.writeFileSync(file, `export const value${index} = ${index};\n`);
      return file;
    });
  }

  it("runs diagnostics concurrently without exceeding the worker bound", async () => {
    const files = writeFiles(10);
    let active = 0;
    let maximum = 0;
    const releases: Array<() => void> = [];
    (manager as any).waitForDiagnostics = (
      _client: unknown,
      absPath: string,
    ) => {
      active++;
      maximum = Math.max(maximum, active);
      return new Promise<boolean>((resolve) => {
        releases.push(() => {
          active--;
          client.diagnostics.set(absPath, [diagnostic()]);
          resolve(true);
        });
      });
    };

    const pending = manager.getDiagnosticsForFiles(files, 5_000);
    // Let the worker pool fill before releasing the first wave; this keeps
    // the concurrency assertion deterministic without a timer delay.
    await vi.waitFor(() => expect(releases.length).toBeGreaterThan(1), {
      timeout: 1_000,
      interval: 10,
    });
    let completed = 0;
    while (completed < files.length) {
      await vi.waitFor(() => expect(releases.length).toBeGreaterThan(0), {
        timeout: 1_000,
        interval: 10,
      });
      const batch = releases.splice(0);
      for (const release of batch) release();
      completed += batch.length;
    }

    const result = await pending;
    expect(result.items).toHaveLength(files.length);
    expect(result.items.every((item) => item.status === "ok")).toBe(true);
    expect(maximum).toBeGreaterThan(1);
    expect(maximum).toBeLessThanOrEqual(4);
  });

  it("shares one request-level deadline across queued files", async () => {
    vi.useFakeTimers();
    try {
      const files = writeFiles(12);
      (manager as any).waitForDiagnostics = () => new Promise(() => {});

      const started = Date.now();
      const pending = manager.getDiagnosticsForFiles(files, 50);
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(50);
      const result = await pending;
      // Advancing the fake clock proves the shared deadline rather than
      // relying on a loaded CI machine's wall-clock timing.
      expect(Date.now() - started).toBe(50);
      expect(result.items).toHaveLength(files.length);
      expect(result.items.every((item) => item.status === "timeout")).toBe(
        true,
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("returns a timeout item when a diagnostics wait exceeds its deadline", async () => {
    vi.useFakeTimers();
    try {
      const [file] = writeFiles(1);
      (manager as any).waitForDiagnostics = () => new Promise(() => {});

      const started = Date.now();
      const pending = manager.getDiagnosticsForFiles([file], 30);
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(30);
      const result = await pending;
      expect(Date.now() - started).toBe(30);
      expect(result.items).toHaveLength(1);
      expect(result.items[0]).toMatchObject({
        file,
        status: "timeout",
        error: "LSP did not respond",
      });
    } finally {
      vi.useRealTimers();
    }
  });
});
