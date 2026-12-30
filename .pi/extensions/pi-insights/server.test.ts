import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("node:fs/promises", () => ({
  mkdir: vi.fn(),
  readFile: vi.fn(),
  readdir: vi.fn(),
  unlink: vi.fn(),
  writeFile: vi.fn(),
}));
vi.mock("node:http", () => ({ createServer: vi.fn() }));

type RequestHandler = (req: any, res: any) => Promise<void>;

async function setup(listenError?: NodeJS.ErrnoException) {
  // server.ts keeps its listener in module state. Reset modules so each test
  // gets a fresh listener while retaining the module mocks.
  vi.resetModules();
  const http = await import("node:http");
  const fs = await import("node:fs/promises");
  const createServerMock = vi.mocked(http.createServer) as any;
  const readFileMock = fs.readFile as any;
  createServerMock.mockReset();
  readFileMock.mockReset();

  let requestHandler: RequestHandler | undefined;
  const server = new EventEmitter() as any;
  server.listening = false;
  server.listen = vi.fn(
    (_port: number, _host: string, callback: () => void) => {
      if (listenError) {
        server.emit("error", listenError);
        return;
      }
      server.listening = true;
      callback();
    },
  );
  createServerMock.mockImplementation((handler: RequestHandler) => {
    requestHandler = handler;
    return server;
  });

  const serverModule = await import("./server.ts");
  const cache = await import("./cache.ts");
  return {
    serverModule,
    reportPath: cache.REPORT_PATH,
    server,
    createServerMock,
    readFileMock,
    request: async (url?: string) => {
      expect(requestHandler).toBeTypeOf("function");
      const res = { writeHead: vi.fn(), end: vi.fn() };
      await requestHandler!({ url }, res);
      return res;
    },
  };
}

function listenError(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(code), { code });
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("Pi Insights report HTTP server", () => {
  it("serves the report at / and /report.html with no-store HTML headers", async () => {
    const mock = await setup();
    mock.readFileMock.mockResolvedValue("<html>report</html>");
    await mock.serverModule.startReportServer();

    for (const url of ["/", "/report.html?download=1", undefined]) {
      const res = await mock.request(url);
      expect(res.writeHead).toHaveBeenCalledWith(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
      });
      expect(res.end).toHaveBeenCalledWith("<html>report</html>");
    }
    expect(mock.readFileMock).toHaveBeenCalledWith(mock.reportPath, "utf8");
  });

  it("returns 404 for unknown paths without reading the report", async () => {
    const mock = await setup();
    await mock.serverModule.startReportServer();
    const res = await mock.request("/not-the-report");

    expect(res.writeHead).toHaveBeenCalledWith(404, {
      "content-type": "text/plain; charset=utf-8",
    });
    expect(res.end).toHaveBeenCalledWith("Not found");
    expect(mock.readFileMock).not.toHaveBeenCalled();
  });

  it("returns a helpful 404 when the report has not been generated", async () => {
    const mock = await setup();
    mock.readFileMock.mockRejectedValue(new Error("missing report"));
    await mock.serverModule.startReportServer();
    const res = await mock.request("/");

    expect(res.writeHead).toHaveBeenCalledWith(404, {
      "content-type": "text/plain; charset=utf-8",
    });
    expect(res.end).toHaveBeenCalledWith(
      "Pi Insights report has not been generated yet. Run /insights first.",
    );
  });

  it("reuses a listening server instead of binding the port twice", async () => {
    const mock = await setup();
    await expect(mock.serverModule.startReportServer()).resolves.toBe(
      mock.serverModule.REPORT_URL,
    );
    await expect(mock.serverModule.startReportServer()).resolves.toBe(
      mock.serverModule.REPORT_URL,
    );
    expect(mock.createServerMock).toHaveBeenCalledTimes(1);
    expect(mock.server.listen).toHaveBeenCalledTimes(1);
    expect(mock.serverModule.REPORT_PORT).toBe(5463);
  });

  it("treats EADDRINUSE as an already available report server", async () => {
    const mock = await setup(listenError("EADDRINUSE"));
    await expect(mock.serverModule.startReportServer()).resolves.toBe(
      mock.serverModule.REPORT_URL,
    );
  });

  it("rejects other listen errors", async () => {
    const error = listenError("EACCES");
    const mock = await setup(error);
    await expect(mock.serverModule.startReportServer()).rejects.toBe(error);
  });
});
