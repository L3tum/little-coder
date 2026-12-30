import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import browserExtension, {
  __getBrowserSessions,
  resetBrowserSession,
} from "../browser/index.ts";
import {
  evidenceBucket,
  getSessionStore,
  resetSessionStore,
} from "../_shared/evidence-store.ts";
import retentionExtension from "./index.ts";

// Drive the real extension registrations through the small ExtensionAPI
// surface they use. In particular, BrowserExtract is enabled through the
// extension's own enableBrowserTools tool, just as it is in the agent.
type ToolResult = {
  content: Array<{ type?: string; text?: string }>;
  isError?: boolean;
  details?: unknown;
};
type Tool = {
  name: string;
  execute: (id: string, args: Record<string, unknown>) => Promise<ToolResult>;
};
type Handler = (...args: any[]) => any;

type MockExtensionApi = {
  pi: ExtensionAPI;
  tools: Map<string, Tool>;
  handlers: Map<string, Handler[]>;
};

function makeMockExtensionApi(): MockExtensionApi {
  const tools = new Map<string, Tool>();
  const handlers = new Map<string, Handler[]>();
  const pi = {
    registerTool(tool: Tool) {
      tools.set(tool.name, tool);
    },
    on(event: string, handler: Handler) {
      const registered = handlers.get(event) ?? [];
      registered.push(handler);
      handlers.set(event, registered);
    },
    registerCommand: () => undefined,
  } as unknown as ExtensionAPI;
  return { pi, tools, handlers };
}

type LiveHarness = {
  tools: Map<string, Tool>;
  context: Handler;
};

function makeLiveHarness(): LiveHarness {
  const mock = makeMockExtensionApi();
  browserExtension(mock.pi);
  retentionExtension(mock.pi);
  const context = mock.handlers.get("context")?.[0];
  if (!context) throw new Error("retention context handler was not registered");
  return { tools: mock.tools, context };
}

function resultText(result: ToolResult): string {
  return result.content.map((block) => block.text ?? "").join("\n");
}

function requireSuccess(result: ToolResult, label: string): string {
  const text = resultText(result);
  expect(result.isError, `${label}: ${text}`).not.toBe(true);
  return text;
}

function assistantToolCall(
  id: string,
  name: string,
  args: Record<string, unknown>,
) {
  return {
    role: "assistant",
    content: [{ type: "toolCall", id, name, arguments: args }],
  };
}

function toolResultMessage(
  callId: string,
  name: string,
  result: ToolResult,
  timestamp: number,
) {
  return {
    role: "toolResult",
    toolCallId: callId,
    toolName: name,
    content: result.content,
    isError: result.isError ?? false,
    timestamp,
  };
}

type ExtractedChunk = {
  callId: string;
  resultIndex: number;
  text: string;
  chunk: string;
  cursor: number;
  next: number | null;
  total: number;
  hasMore: boolean;
};

function parseExtractResult(
  result: ToolResult,
  callId: string,
  resultIndex: number,
): ExtractedChunk {
  const text = requireSuccess(result, `BrowserExtract ${callId}`);
  const footer =
    /\[cursor=(\d+) next=(\d+|null) total=(\d+)(?: has_more=(true|false))?\]/.exec(
      text,
    );
  if (!footer) {
    throw new Error(
      `BrowserExtract ${callId} returned no cursor footer: ${text}`,
    );
  }
  const next = footer[2] === "null" ? null : Number(footer[2]);
  const hasMore = footer[4] === "true";
  if (hasMore !== (next !== null)) {
    throw new Error(
      `BrowserExtract ${callId} returned inconsistent footer: ${text}`,
    );
  }
  // The newline immediately before the footer is the tool's delimiter, not
  // part of the extracted page chunk.
  const chunk = text.slice(0, footer.index).replace(/\n$/, "");
  return {
    callId,
    resultIndex,
    text,
    chunk,
    cursor: Number(footer[1]),
    next,
    total: Number(footer[3]),
    hasMore,
  };
}

async function navigateAndExtract(
  harness: LiveHarness,
  url: string,
  requiredChunks: number,
): Promise<{ messages: any[]; extracts: ExtractedChunk[] }> {
  const navigate = harness.tools.get("BrowserNavigate");
  const extract = harness.tools.get("BrowserExtract");
  if (!navigate || !extract) {
    throw new Error("BrowserNavigate/BrowserExtract were not registered");
  }

  const messages: any[] = [
    { role: "user", content: `Research the Wikipedia article at ${url}` },
  ];
  const navCallId = "live-navigate";
  messages.push(assistantToolCall(navCallId, "BrowserNavigate", { url }));
  const navResult = await navigate.execute(navCallId, { url });
  const navText = requireSuccess(navResult, "BrowserNavigate");
  messages.push(toolResultMessage(navCallId, "BrowserNavigate", navResult, 1));
  expect(navText).toMatch(/\[status=200\]/);

  const extracts: ExtractedChunk[] = [];
  let cursor: string | null = "0";
  for (let i = 0; i < requiredChunks; i++) {
    if (cursor === null) break;
    const callId = `live-extract-${i + 1}`;
    const args = { cursor };
    messages.push(assistantToolCall(callId, "BrowserExtract", args));
    const resultIndex = messages.length;
    const result = await extract.execute(callId, args);
    const parsed = parseExtractResult(result, callId, resultIndex);
    messages.push(toolResultMessage(callId, "BrowserExtract", result, i + 2));
    extracts.push(parsed);
    cursor = parsed.next === null ? null : String(parsed.next);
  }

  // This assertion is intentional: a short remote page must fail the live
  // retention scenario rather than returning early and passing vacuously.
  expect(
    extracts,
    `BrowserExtract returned only ${extracts.length} chunks; ${requiredChunks} are required`,
  ).toHaveLength(requiredChunks);
  if (extracts.length !== requiredChunks) {
    throw new Error(`required ${requiredChunks} BrowserExtract chunks`);
  }
  return { messages, extracts };
}

function messageText(message: any): string {
  if (typeof message.content === "string") return message.content;
  return message.content
    .map((block: { text?: string }) => block.text ?? "")
    .join("\n");
}

function seedEvidence(url: string, extracts: ExtractedChunk[]): void {
  const bucket = evidenceBucket();
  bucket.push(
    {
      id: "live-e1",
      source: url,
      note: "first live extraction",
      snippet: extracts[0].chunk.slice(0, 512),
    },
    {
      id: "live-e2",
      source: url,
      note: "second live extraction",
      snippet: extracts[1].chunk.slice(0, 512),
    },
  );
  // The retention extension reads this exact globalThis-backed bucket through
  // getSessionStore(), rather than receiving a separate evidence array.
  expect(getSessionStore()).toBe(bucket);
}

async function runRetention(
  harness: LiveHarness,
  messages: any[],
): Promise<any[]> {
  const result = await harness.context({ messages });
  expect(result).toBeDefined();
  if (!result) throw new Error("retention context handler returned no result");
  return result.messages;
}

const describeLive =
  process.env.RUN_LIVE_TESTS === "1" ? describe : describe.skip;

describeLive("live integration — Wikipedia extraction + retention", () => {
  let harness: LiveHarness;
  let sessionId = "";
  let previousSessionId: string | undefined;
  let sequence = 0;

  beforeEach(async () => {
    previousSessionId = process.env.LITTLE_CODER_SESSION_ID;
    sessionId = `live-retention-${process.pid}-${++sequence}`;
    process.env.LITTLE_CODER_SESSION_ID = sessionId;
    await resetBrowserSession(sessionId);
    resetSessionStore(sessionId);

    harness = makeLiveHarness();
    const enable = harness.tools.get("enableBrowserTools");
    if (!enable) throw new Error("enableBrowserTools was not registered");
    requireSuccess(
      await enable.execute("enable-browser", {}),
      "enableBrowserTools",
    );
    expect(harness.tools.get("BrowserNavigate")).toBeDefined();
    expect(harness.tools.get("BrowserExtract")).toBeDefined();
  });

  afterEach(async () => {
    try {
      await resetBrowserSession(sessionId);
      resetSessionStore(sessionId);
      expect(__getBrowserSessions().has(sessionId)).toBe(false);
      expect(getSessionStore(sessionId)).toEqual([]);
    } finally {
      resetSessionStore(sessionId);
      if (previousSessionId === undefined) {
        delete process.env.LITTLE_CODER_SESSION_ID;
      } else {
        process.env.LITTLE_CODER_SESSION_ID = previousSessionId;
      }
    }
  });

  it("extracts Wikipedia Test page through the Browser extension tools", async () => {
    const url = "https://en.wikipedia.org/wiki/Software_testing";
    const { extracts } = await navigateAndExtract(harness, url, 1);
    expect(extracts).toHaveLength(1);
    const first = extracts[0];

    expect(first.total).toBeGreaterThan(500);
    expect(first.chunk.toLowerCase()).toMatch(/bench|test|software|terminal/);
    expect(first.cursor).toBe(0);
    const expectedChunkLength =
      first.next === null ? first.total : first.next - first.cursor;
    expect(first.chunk.length).toBe(expectedChunkLength);
    if (first.next !== null) {
      expect(first.hasMore).toBe(true);
      expect(first.next).toBeGreaterThan(first.cursor);
    }
  }, 30000);

  it("prunes three real extracts through the retention context handler", async () => {
    const url = "https://en.wikipedia.org/wiki/Apollo_11";
    const { messages, extracts } = await navigateAndExtract(harness, url, 3);
    expect(extracts).toHaveLength(3);
    seedEvidence(url, extracts);

    const out = await runRetention(harness, messages);
    const prunedText = messageText(out[extracts[0].resultIndex]);
    expect(prunedText).toContain("pruned");
    expect(prunedText).toContain(`URL: ${url}`);
    expect(prunedText).toContain("live-e1 (first live extraction)");
    expect(prunedText).toContain("live-e2 (second live extraction)");
    expect(prunedText).toMatch(/\d+ chars originally extracted/);

    // Exactly the oldest extract is replaced; the two newest remain raw.
    const placeholders = extracts.map((extract) =>
      messageText(out[extract.resultIndex]),
    );
    expect(
      placeholders.filter((text) =>
        text.startsWith("[BrowserExtract tool-result pruned"),
      ),
    ).toHaveLength(1);
    expect(placeholders[1]).toContain(extracts[1].chunk.slice(0, 100));
    expect(placeholders[2]).toContain(extracts[2].chunk.slice(0, 100));
  }, 45000);

  it("measures context contraction through the retention context handler", async () => {
    const url = "https://en.wikipedia.org/wiki/Gaia";
    const { messages, extracts } = await navigateAndExtract(harness, url, 3);
    expect(extracts).toHaveLength(3);

    const sizeBefore = JSON.stringify(messages).length;
    const out = await runRetention(harness, messages);
    const sizeAfter = JSON.stringify(out).length;
    expect(sizeAfter).toBeLessThan(sizeBefore);
    const savedChars = sizeBefore - sizeAfter;
    console.log(
      `    context savings: ${savedChars} chars (${((1 - sizeAfter / sizeBefore) * 100).toFixed(1)}% reduction from pruning 1 of 3 extracts)`,
    );
    expect(savedChars).toBeGreaterThan(1000);
  }, 45000);
});
