import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@earendil-works/pi-coding-agent", () => ({
  SessionManager: { listAll: vi.fn(), open: vi.fn() },
}));
vi.mock("@earendil-works/pi-ai/compat", () => ({ complete: vi.fn() }));
vi.mock("node:fs/promises", () => ({ writeFile: vi.fn() }));
vi.mock("node:child_process", () => ({
  execFile: vi.fn((_command, _args, callback) => callback?.(null, "", "")),
}));

vi.mock("./cache.ts", () => ({
  DATA_DIR: "/tmp/pi-insights-test",
  FACETS_DIR: "/tmp/pi-insights-test/facets",
  META_DIR: "/tmp/pi-insights-test/meta",
  REPORT_PATH: "/tmp/pi-insights-test/report.html",
  REPORT_MD_PATH: "/tmp/pi-insights-test/report.md",
  ensureDirs: vi.fn(),
  gatherUserContext: vi.fn(),
  loadCachedFacets: vi.fn(),
  loadCachedMeta: vi.fn(),
  deleteCachedFacets: vi.fn(),
  saveFacets: vi.fn(),
  saveMeta: vi.fn(),
}));
vi.mock("./server.ts", () => ({ startReportServer: vi.fn() }));
vi.mock("./report-html.ts", () => ({
  generateHTML: vi.fn(() => "<html>ok</html>"),
}));
vi.mock("./report-markdown.ts", () => ({
  generateMarkdown: vi.fn(() => "# ok"),
}));
vi.mock("./stats.ts", () => ({ aggregateData: vi.fn(() => ({})) }));
vi.mock("./temporal.ts", () => ({ computeTemporalData: vi.fn(() => ({})) }));
vi.mock("./prompts.ts", () => ({
  CHUNK_SUMMARIZE_PROMPT: "chunk:",
  FACET_EXTRACT_PROMPT: "facet:",
  buildSharedDataBlock: vi.fn(() => "shared-data"),
  buildSectionPrompts: vi.fn(() => ({
    alpha: "section-alpha",
    beta: "section-beta",
  })),
  buildSynthesisPrompt: vi.fn(() => "synthesis"),
  parseJsonFromResponse: vi.fn((text: string) => {
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  }),
}));
vi.mock("./sessions.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./sessions.ts")>();
  return { ...actual, readSessionEntriesBounded: vi.fn() };
});

import { complete } from "@earendil-works/pi-ai/compat";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { writeFile } from "node:fs/promises";
import {
  deleteCachedFacets,
  ensureDirs,
  gatherUserContext,
  loadCachedFacets,
  loadCachedMeta,
  REPORT_MD_PATH,
  REPORT_PATH,
  saveFacets,
  saveMeta,
} from "./cache.ts";
import insights, {
  FACET_CONCURRENCY,
  MAX_INSIGHT_SECTIONS,
  MAX_SESSIONS_TO_LOAD,
  TRANSCRIPT_CHUNK_CONCURRENCY,
  selectSessionInfos,
} from "./index.ts";
import { buildSectionPrompts } from "./prompts.ts";
import { startReportServer } from "./server.ts";
import { readSessionEntriesBounded } from "./sessions.ts";
import type { AnyEntry } from "./types.ts";

const completeMock = vi.mocked(complete);
const listAllMock = vi.mocked(SessionManager.listAll);
const openMock = vi.mocked(SessionManager.open);
const readEntriesMock = vi.mocked(readSessionEntriesBounded);
const writeFileMock = vi.mocked(writeFile);
const startServerMock = vi.mocked(startReportServer);

function response(text: string) {
  return { content: [{ type: "text", text }] } as any;
}

function facetResponse() {
  return response(
    JSON.stringify({
      brief_summary: "summary",
      outcome: "fully_achieved",
      goal_categories: {},
    }),
  );
}

function modelResponse(prompt: string) {
  if (prompt.startsWith("chunk:")) return response("chunk summary");
  if (prompt.startsWith("facet:")) return facetResponse();
  if (prompt === "synthesis") {
    return response(JSON.stringify({ whats_working: "working" }));
  }
  return response("{}");
}

function makeInfo(index: number, modifiedOffset = 0) {
  const created = new Date(Date.now() - 10 * 60_000 + index * 1000);
  return {
    id: `session-${index}`,
    path: `/sessions/${index}.jsonl`,
    cwd: "/repo",
    created,
    modified: new Date(created.getTime() + 2 * 60_000 + modifiedOffset),
  };
}

function substantiveEntries(long = false): AnyEntry[] {
  const now = Date.now();
  const entries: AnyEntry[] = [
    {
      type: "message",
      message: {
        role: "user",
        content: "first request",
        timestamp: now - 120_000,
      },
    },
  ];
  const count = long ? 400 : 1;
  for (let i = 0; i < count; i++) {
    entries.push({
      type: "message",
      message: {
        role: "assistant",
        model: "mock-model",
        timestamp: now - 110_000 + i * 100,
        content: [{ type: "text", text: "x".repeat(300) }],
      },
    } as AnyEntry);
  }
  entries.push({
    type: "message",
    message: {
      role: "user",
      content: "second request",
      timestamp: now - 60_000,
    },
  });
  return entries;
}

function setup() {
  const commands = new Map<string, any>();
  const pi = {
    registerCommand: vi.fn((name: string, definition: any) => {
      commands.set(name, definition);
    }),
  };
  insights(pi as any);
  const handler = commands.get("insights")?.handler as (
    args: string | undefined,
    ctx: any,
  ) => Promise<void>;
  const ctx = {
    model: { id: "mock-model" },
    modelRegistry: {
      getApiKeyAndHeaders: vi.fn().mockResolvedValue({
        ok: true,
        apiKey: "test-key",
        headers: {},
      }),
    },
    sessionManager: { getSessionId: vi.fn(() => "current-session") },
    ui: {
      setStatus: vi.fn(),
      setWidget: vi.fn(),
      notify: vi.fn(),
    },
  };
  return { pi, commands, handler, ctx };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(ensureDirs).mockResolvedValue();
  vi.mocked(gatherUserContext).mockResolvedValue({
    existing_agents_md_rules: [],
    installed_skills: [],
    installed_extensions: [],
    installed_packages: [],
    default_model: "",
  });
  vi.mocked(loadCachedMeta).mockResolvedValue(null);
  vi.mocked(loadCachedFacets).mockResolvedValue(null);
  vi.mocked(deleteCachedFacets).mockResolvedValue();
  vi.mocked(saveMeta).mockResolvedValue();
  vi.mocked(saveFacets).mockResolvedValue();
  writeFileMock.mockResolvedValue();
  startServerMock.mockResolvedValue("http://localhost:5463");
  listAllMock.mockResolvedValue([]);
  openMock.mockImplementation(() => {
    throw new Error("SessionManager.open fallback was not expected");
  });
  readEntriesMock.mockResolvedValue([]);
  completeMock.mockImplementation(((_model: unknown, request: any) => {
    const prompt = request.messages[0].content[0].text as string;
    return Promise.resolve(modelResponse(prompt));
  }) as any);
});

describe("Pi Insights composition root", () => {
  it("registers the insights command and cleans up when no model is active", async () => {
    const { pi, commands, handler, ctx } = setup();
    expect(pi.registerCommand).toHaveBeenCalledWith(
      "insights",
      expect.objectContaining({ description: expect.any(String) }),
    );
    expect(commands.has("insights")).toBe(true);
    ctx.model = undefined as any;

    await handler(undefined, ctx);

    expect(ctx.ui.notify).toHaveBeenCalledWith(
      "No active model — set a model first (/model)",
      "error",
    );
    expect(ctx.ui.setStatus).toHaveBeenLastCalledWith("insights", "");
    expect(ctx.ui.setWidget).toHaveBeenLastCalledWith("insights", undefined);
    expect(listAllMock).not.toHaveBeenCalled();
  });

  it("runs a mocked smoke report and reuses the report server lifecycle", async () => {
    const { handler, ctx } = setup();
    listAllMock.mockResolvedValue([makeInfo(1)] as any);
    readEntriesMock.mockResolvedValue(substantiveEntries());

    await handler("--no-open", ctx);

    expect(writeFileMock).toHaveBeenCalledWith(REPORT_PATH, "<html>ok</html>", {
      encoding: "utf-8",
    });
    expect(startServerMock).toHaveBeenCalledTimes(1);
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      `✅ Report saved: ${REPORT_PATH}`,
      "info",
    );
    expect(ctx.ui.setStatus).toHaveBeenLastCalledWith("insights", "");
    expect(ctx.ui.setWidget).toHaveBeenLastCalledWith("insights", undefined);
  });

  it("writes Markdown without starting the HTTP server", async () => {
    const { handler, ctx } = setup();
    await handler("--md --no-open", ctx);

    expect(writeFileMock).toHaveBeenCalledWith(REPORT_MD_PATH, "# ok", {
      encoding: "utf-8",
    });
    expect(startServerMock).not.toHaveBeenCalled();
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      `✅ Markdown report saved: ${REPORT_MD_PATH}`,
      "info",
    );
  });

  it("cleans up status/widget and reports rendering failures", async () => {
    const { handler, ctx } = setup();
    writeFileMock.mockRejectedValueOnce(new Error("disk full"));

    await handler("--no-open", ctx);

    expect(ctx.ui.notify).toHaveBeenCalledWith(
      "Insights failed: disk full",
      "error",
    );
    expect(ctx.ui.setStatus).toHaveBeenLastCalledWith("insights", "");
    expect(ctx.ui.setWidget).toHaveBeenLastCalledWith("insights", undefined);
  });

  it("bounds session selection and materialization to the recent window", async () => {
    const { handler, ctx } = setup();
    const infos = Array.from({ length: MAX_SESSIONS_TO_LOAD + 30 }, (_, i) =>
      makeInfo(i, i),
    );
    listAllMock.mockResolvedValue(infos as any);

    await handler("--no-open", ctx);

    expect(readEntriesMock).toHaveBeenCalledTimes(MAX_SESSIONS_TO_LOAD);
    const loadedPaths = readEntriesMock.mock.calls.map(([path]) => path);
    expect(loadedPaths).not.toContain("/sessions/0.jsonl");
    expect(loadedPaths).toContain(`/sessions/${infos.length - 1}.jsonl`);
  });

  it("caps insight section fan-out", async () => {
    const { handler, ctx } = setup();
    vi.mocked(buildSectionPrompts).mockReturnValue(
      Object.fromEntries(
        Array.from({ length: MAX_INSIGHT_SECTIONS + 5 }, (_, i) => [
          `section-${i}`,
          `section-prompt-${i}`,
        ]),
      ) as any,
    );

    await handler("--no-open", ctx);

    const sectionRequests = completeMock.mock.calls.filter(([, request]) => {
      const prompt = (request as any).messages[0].content[0].text as string;
      return prompt.startsWith("section-prompt-");
    });
    expect(sectionRequests).toHaveLength(MAX_INSIGHT_SECTIONS);
  });

  it("bounds long-transcript chunk requests with a worker pool", async () => {
    const { handler, ctx } = setup();
    listAllMock.mockResolvedValue([makeInfo(1)] as any);
    readEntriesMock.mockResolvedValue(substantiveEntries(true));
    let activeChunks = 0;
    let maxActiveChunks = 0;
    let chunkRequests = 0;
    completeMock.mockImplementation(((_model: unknown, request: any) => {
      const prompt = request.messages[0].content[0].text as string;
      if (prompt.startsWith("chunk:")) {
        chunkRequests++;
        activeChunks++;
        maxActiveChunks = Math.max(maxActiveChunks, activeChunks);
        return new Promise((resolve) => {
          setTimeout(() => {
            activeChunks--;
            resolve(response("chunk summary"));
          }, 5);
        });
      }
      return Promise.resolve(modelResponse(prompt));
    }) as any);

    await handler("--no-open", ctx);

    expect(chunkRequests).toBeGreaterThan(1);
    expect(maxActiveChunks).toBeLessThanOrEqual(TRANSCRIPT_CHUNK_CONCURRENCY);
    expect(maxActiveChunks).toBeGreaterThan(0);
    expect(FACET_CONCURRENCY).toBeGreaterThan(0);
  });
});

describe("Pi Insights session selection helper", () => {
  it("deduplicates, excludes the current session, sorts recent first, and caps", () => {
    const infos = [makeInfo(1), makeInfo(2), makeInfo(1), makeInfo(3)];
    const selected = selectSessionInfos(infos as any, "session-2", 0, 2);
    expect(selected.map((info) => info.id)).toEqual(["session-3", "session-1"]);
  });
});
