// SPDX-FileCopyrightText: 2026 Hari Srinivasan <harisrini21@gmail.com>
// SPDX-License-Identifier: AGPL-3.0-only
//
// Vendored AGPL code — tests for the @observal/pi-insights vendor copy.

import { describe, expect, it } from "vitest";

import {
  buildSessionMeta,
  countNewlines,
  extractSessionStats,
  extractTextFromContent,
  formatTranscript,
  getLanguageFromPath,
  isHumanMessage,
  isMetaSession,
} from "./sessions.ts";
import type { AnyEntry, AnyMessage } from "./types.ts";

const TS0 = 1_746_000_000_000;

const entries: AnyEntry[] = [
  {
    type: "message",
    message: { role: "user", content: "Fix the bug", timestamp: TS0 },
  },
  {
    type: "message",
    message: {
      role: "assistant",
      model: "m1",
      timestamp: TS0 + 60_000,
      usage: { input: 100, output: 50, cost: { total: 0.01 } },
      content: [
        { type: "text", text: "Working on it" },
        {
          type: "toolCall",
          id: "t1",
          name: "write",
          arguments: { path: "/repo/src/a.ts", content: "line1\nline2" },
        },
      ],
    },
  },
  {
    type: "message",
    message: {
      role: "assistant",
      model: "m1",
      timestamp: TS0 + 120_000,
      usage: { input: 10, output: 10, cost: { total: 0.001 } },
      content: [
        {
          type: "toolCall",
          id: "t2",
          name: "bash",
          arguments: { command: "git commit -m 'fix'" },
        },
      ],
    },
  },
  {
    type: "message",
    message: { role: "user", content: "", timestamp: TS0 + 200_000 },
  },
  {
    type: "message",
    message: {
      role: "toolResult",
      isError: true,
      content: "Command exited with exit code 1",
    },
  },
];

describe("getLanguageFromPath", () => {
  it("maps known extensions case-insensitively", () => {
    expect(getLanguageFromPath("/repo/src/Foo.ts")).toBe("TypeScript");
    expect(getLanguageFromPath("/repo/src/Foo.TS")).toBe("TypeScript");
    expect(getLanguageFromPath("/repo/README.md")).toBe("Markdown");
  });

  it("returns null for unknown or missing extensions", () => {
    expect(getLanguageFromPath("/repo/data.toml")).toBeNull();
    expect(getLanguageFromPath("/repo/Makefile")).toBeNull();
  });
});

describe("extractTextFromContent", () => {
  it("passes strings through", () => {
    expect(extractTextFromContent("hello")).toBe("hello");
  });

  it("joins text blocks from arrays and skips non-text blocks", () => {
    const content = [
      { type: "text", text: "a" },
      { type: "toolCall", name: "bash" },
      { type: "text", text: "b" },
    ];
    expect(extractTextFromContent(content)).toBe("a b");
  });

  it("returns '' for anything else", () => {
    expect(extractTextFromContent({})).toBe("");
    expect(extractTextFromContent(null)).toBe("");
  });
});

describe("isHumanMessage", () => {
  it("accepts non-empty string content", () => {
    expect(isHumanMessage({ content: "hi" } as AnyMessage)).toBe(true);
  });

  it("rejects empty string content", () => {
    expect(isHumanMessage({ content: "   " } as AnyMessage)).toBe(false);
  });

  it("accepts arrays containing a non-empty text block", () => {
    expect(
      isHumanMessage({
        content: [{ type: "toolCall" }, { type: "text", text: "hi" }],
      } as AnyMessage),
    ).toBe(true);
  });

  it("rejects arrays without text blocks", () => {
    expect(
      isHumanMessage({ content: [{ type: "toolCall" }] } as AnyMessage),
    ).toBe(false);
  });
});

describe("countNewlines", () => {
  it("counts \\n characters", () => {
    expect(countNewlines("a\nb\nc")).toBe(2);
    expect(countNewlines("")).toBe(0);
  });
});

describe("isMetaSession", () => {
  it("detects pipeline-generated sessions by marker phrases", () => {
    expect(
      isMetaSession([
        {
          type: "message",
          message: {
            role: "user",
            content: "Please extract structured facets for this session",
          },
        },
      ]),
    ).toBe(true);
  });

  it("returns false for regular user sessions", () => {
    expect(
      isMetaSession([
        { type: "message", message: { role: "user", content: "Fix the bug" } },
      ]),
    ).toBe(false);
  });
});

describe("extractSessionStats", () => {
  it("computes hand-verifiable stats from a small entry list", () => {
    const s = extractSessionStats(entries, "/sessions/x.jsonl");
    expect(s.userMessageCount).toBe(1);
    expect(s.assistantMessageCount).toBe(2);
    expect(s.inputTokens).toBe(110);
    expect(s.outputTokens).toBe(60);
    expect(s.totalCost).toBeCloseTo(0.011, 10);
    expect(s.firstPrompt).toBe("Fix the bug");
    expect(s.toolCounts).toEqual({ write: 1, bash: 1 });
    expect(s.languages).toEqual({ TypeScript: 1 });
    expect(s.filesModified).toBe(1);
    expect(s.linesAdded).toBe(2);
    expect(s.linesRemoved).toBe(0);
    expect(s.gitCommits).toBe(1);
    expect(s.gitPushes).toBe(0);
    expect(s.toolErrors).toBe(1);
    expect(s.toolErrorCategories).toEqual({ "Command Failed": 1 });
    expect(s.usesSubagent).toBe(false);
    expect(s.usesMcp).toBe(false);
    expect(s.modelUsage).toEqual({
      m1: {
        input_tokens: 110,
        output_tokens: 60,
        cost: 0.011,
        message_count: 2,
      },
    });
    expect(s.userMessageTimestamps).toEqual([new Date(TS0).toISOString()]);
  });
});

describe("buildSessionMeta", () => {
  it("maps extracted stats onto the meta shape", () => {
    const m = buildSessionMeta(
      {
        id: "abcd1234-0000",
        path: "/sessions/x.jsonl",
        cwd: "/home/u/repo",
        created: new Date("2026-05-01T10:00:00.000Z"),
        modified: new Date("2026-05-01T10:40:00.000Z"),
      },
      entries,
    );
    expect(m.session_id).toBe("abcd1234-0000");
    expect(m.session_path).toBe("/sessions/x.jsonl");
    expect(m.project_path).toBe("/home/u/repo");
    expect(m.start_time).toBe("2026-05-01T10:00:00.000Z");
    expect(m.duration_minutes).toBe(40);
    expect(m.first_prompt).toBe("Fix the bug");
    expect(m.input_tokens).toBe(110);
    expect(m.total_cost).toBeCloseTo(0.011, 10);
  });
});

describe("formatTranscript", () => {
  it("renders a transcript with session headers and user text", () => {
    const m = buildSessionMeta(
      {
        id: "abcd1234-0000",
        path: "/sessions/x.jsonl",
        cwd: "/home/u/repo",
        created: new Date("2026-05-01T10:00:00.000Z"),
        modified: new Date("2026-05-01T10:40:00.000Z"),
      },
      entries,
    );
    const t = formatTranscript(entries, m);
    expect(t).toContain("Session: abcd12");
    expect(t).toContain("Date: 2026-05-01T10:00:00.000Z");
    expect(t).toContain("Project: /home/u/repo");
    expect(t).toContain("Duration: 40 min");
    expect(t).toContain("Fix the bug");
  });
});
