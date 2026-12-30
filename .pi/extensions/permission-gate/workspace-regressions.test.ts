import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  expandBracePatterns,
  getExternalWorkspaceAccess,
  hasParentTraversal,
  loadConfig,
  saveConfig,
} from "./workspace.ts";

const WS = "/home/testuser/proj";

describe("workspace policy regressions", () => {
  it("expands brace alternatives before traversal and absolute checks", () => {
    const pattern = "{a,..}/secret.txt";
    expect(expandBracePatterns(pattern)).toEqual([
      "a/secret.txt",
      "../secret.txt",
    ]);
    expect(hasParentTraversal(pattern)).toBe(true);
    expect(hasParentTraversal("foo/\\../secret.txt")).toBe(true);
    expect(hasParentTraversal("{1..3}/secret.txt")).toBe(false);
    expect(getExternalWorkspaceAccess("glob", { pattern }, WS)).toEqual({
      summary: `${WS} (pattern escapes base: ${pattern})`,
    });

    const absolute = "{src,/etc}/secret.txt";
    expect(
      getExternalWorkspaceAccess("findRead", { pattern: absolute }, WS),
    ).toEqual({
      summary: `${WS} (absolute pattern ignores base: ${absolute})`,
    });
    expect(
      getExternalWorkspaceAccess("glob", { pattern: "{a,b}/secret.txt" }, WS),
    ).toBeNull();
  });

  it("does not poison later saves after a rejected queued save", async () => {
    const root = mkdtempSync(join(tmpdir(), "workspace-config-queue-"));
    const goodAgentDir = join(root, "agent");
    const blockedAgentDir = join(root, "blocked");
    mkdirSync(goodAgentDir);
    writeFileSync(blockedAgentDir, "a file, not a directory");
    const previous = process.env.PI_CODING_AGENT_DIR;
    try {
      process.env.PI_CODING_AGENT_DIR = blockedAgentDir;
      const first = saveConfig({ externalFilePolicy: "deny" });
      process.env.PI_CODING_AGENT_DIR = goodAgentDir;
      const second = saveConfig({ externalFilePolicy: "accept" });
      await expect(first).rejects.toThrow();
      await second;
      await expect(loadConfig()).resolves.toEqual({
        externalFilePolicy: "accept",
      });
    } finally {
      if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previous;
      rmSync(root, { recursive: true, force: true });
    }
  });
});
