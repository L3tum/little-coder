/**
 * Tests for webui-parent-pid.mjs (grandparent-pid resolution for subagent
 * fleet members — extracted from webui/index.ts, finding 6/14).
 */
import { describe, expect, it, vi, afterEach } from "vitest";
import {
  parseStatPpid,
  subagentParentPid,
  __resetSubagentParentPidCache,
} from "./webui-parent-pid.mjs";

const fsMock = vi.hoisted(() => ({
  readFileSync: vi.fn<(path: string, enc?: string) => string>(),
}));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    readFileSync: (path: string, enc?: string) =>
      fsMock.readFileSync(path, enc),
  };
});

/** Swap process.platform for the duration of a test; returns the undo. */
function setPlatform(p: string): () => void {
  const desc = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", {
    value: p,
    configurable: true,
  });
  return () => Object.defineProperty(process, "platform", desc);
}

afterEach(() => {
  __resetSubagentParentPidCache();
  fsMock.readFileSync.mockReset();
});

describe("parseStatPpid (pure /proc/<pid>/stat parser)", () => {
  it("parses field 4 (ppid) from a normal stat line", () => {
    // format: pid (comm) state ppid pgrp ...
    expect(parseStatPpid("1234 (node) S 77 1234 1234 0 -1 4194304 0")).toBe(77);
  });

  it("cuts at the LAST ')' — the comm may contain spaces and parens", () => {
    expect(parseStatPpid("42 (my (weird) proc) S 9 42 42 0 -1 0 0")).toBe(9);
  });

  it("malformed lines → null (no closing paren, non-numeric, ppid 0, empty)", () => {
    expect(parseStatPpid("1234 (node S 77 1234")).toBeNull();
    expect(parseStatPpid("1234 (node) S xx 1234")).toBeNull();
    expect(parseStatPpid("1234 (node) S 0 1234")).toBeNull();
    expect(parseStatPpid("")).toBeNull();
  });
});

describe("subagentParentPid (memoized /proc reader)", () => {
  it("non-Linux → undefined (no /proc)", () => {
    const undo = setPlatform("darwin");
    try {
      expect(subagentParentPid()).toBeUndefined();
      expect(fsMock.readFileSync).not.toHaveBeenCalled();
    } finally {
      undo();
    }
  });

  it("Linux: resolves the grandparent pid from /proc/<ppid>/stat", () => {
    const undo = setPlatform("linux");
    try {
      fsMock.readFileSync.mockImplementation((path: string) => {
        expect(path).toBe(`/proc/${process.ppid}/stat`);
        return "1 (init) S 55 1 1 0 -1 0 0";
      });
      expect(subagentParentPid()).toBe(55);
    } finally {
      undo();
    }
  });

  it("Linux: missing /proc entry (launcher already gone) → undefined", () => {
    const undo = setPlatform("linux");
    try {
      fsMock.readFileSync.mockImplementation(() => {
        throw new Error("ENOENT: no such file");
      });
      expect(subagentParentPid()).toBeUndefined();
    } finally {
      undo();
    }
  });

  it("Linux: ppid <= 1 (init / reused-pid guard) → undefined", () => {
    const undo = setPlatform("linux");
    try {
      fsMock.readFileSync.mockImplementation(() => "1 (init) S 1 1 1 0 -1 0 0");
      expect(subagentParentPid()).toBeUndefined();
    } finally {
      undo();
    }
  });

  it("memoized: /proc is read at most ONCE per process (finding 6)", () => {
    const undo = setPlatform("linux");
    try {
      fsMock.readFileSync.mockImplementation(
        () => "1 (init) S 55 1 1 0 -1 0 0",
      );
      expect(subagentParentPid()).toBe(55);
      expect(subagentParentPid()).toBe(55);
      expect(fsMock.readFileSync).toHaveBeenCalledTimes(1);
    } finally {
      undo();
    }
  });
});
