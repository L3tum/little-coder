import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import {
  resolvePiBundleChunk,
  syncPiBundleChunk,
} from "./patch-node-modules.mjs";

const root = process.cwd();

async function loadSessionManager() {
  const sync = syncPiBundleChunk(root);
  if (sync.state === "failed") throw new Error(sync.error);
  const chunk = resolvePiBundleChunk(root);
  if (!chunk) throw new Error("pi runtime chunk is not installed");
  const { SessionManager } = await import(pathToFileURL(chunk).href);
  return SessionManager;
}

function toolResultMessage() {
  return {
    role: "toolResult",
    toolCallId: "call",
    toolName: "subagent",
    content: [{ type: "text", text: "old tool output" }],
    details: {
      mode: "parallel",
      results: [
        {
          exitCode: 0,
          model: "child-model",
          usage: { input: 7 },
          messages: [
            {
              role: "user",
              content: [{ type: "text", text: "child payload" }],
            },
          ],
        },
      ],
    },
    usage: { input: 1 },
  };
}

describe("vendored session-store pruning", () => {
  it("drops full child payloads, preserves extension details, and rehydrates on branch", async () => {
    const SessionManager = await loadSessionManager();
    const dir = mkdtempSync(join(tmpdir(), "lc-prune-test-"));
    try {
      const store = SessionManager.create(process.cwd(), dir);
      const oldId = store.appendMessage(toolResultMessage());
      const customId = store.appendCustomMessageEntry(
        "extension:safe",
        [{ type: "text", text: "extension content" }],
        undefined,
        { extension: "keep-me" },
      );
      const keepId = store.appendMessage({
        role: "assistant",
        content: [{ type: "text", text: "kept" }],
        usage: { input: 2 },
      });

      store.appendCompaction("summary", keepId, 1);

      const old = store.byId.get(oldId);
      const custom = store.byId.get(customId);
      const keep = store.byId.get(keepId);
      expect(old.message.content).toEqual([]);
      expect(old.message.details.mode).toBe("parallel");
      expect(old.message.details.results[0].messages).toEqual([]);
      expect(old.message.details.results[0].exitCode).toBe(0);
      expect(old.message.details.results[0].model).toBe("child-model");
      expect(old.message.details.results[0].usage).toEqual({ input: 7 });
      expect(old.message.usage).toEqual({ input: 1 });
      expect(custom.content).toEqual([]);
      expect(custom.details).toEqual({ extension: "keep-me" });
      expect(keep.message.content).toHaveLength(1);
      expect(store._lcPruned).toBe(2);

      // Pruning is memory-only; the on-disk store still has the payloads.
      expect(readFileSync(store.getSessionFile(), "utf8")).toContain(
        "child payload",
      );

      // Branching enters the pruned region and must restore the full store.
      store.branch(oldId);
      expect(store._lcPruned).toBe(0);
      expect(store.byId.get(oldId).message.content).toHaveLength(1);
      expect(
        store.byId.get(oldId).message.details.results[0].messages,
      ).toHaveLength(1);
      expect(store.byId.get(customId).content).toHaveLength(1);
      expect(store.byId.get(customId).details).toEqual({
        extension: "keep-me",
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not prune in-memory sessions", async () => {
    const SessionManager = await loadSessionManager();
    const store = SessionManager.inMemory(process.cwd());
    const oldId = store.appendMessage(toolResultMessage());
    const keepId = store.appendMessage({
      role: "user",
      content: [{ type: "text", text: "keep" }],
    });

    store.appendCompaction("summary", keepId, 1);

    expect(store._lcPruned).toBe(0);
    expect(store.byId.get(oldId).message.content).toHaveLength(1);
    expect(
      store.byId.get(oldId).message.details.results[0].messages,
    ).toHaveLength(1);
  });
});
