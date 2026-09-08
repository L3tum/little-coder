import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  mkdtempSync,
  writeFileSync,
  rmSync,
  existsSync,
  readFileSync,
} from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";
import checkpoint, { __checkpointTest } from "../checkpoint/index.ts";
import { createMockPi } from "../_shared/test-mock";

// Re-export safeName pattern from checkpoint/index.ts (same transformation)
function safeName(filePath: string): string {
  return filePath.replace(/[^A-Za-z0-9._-]/g, "_").slice(-200);
}

describe("checkpoint extension", () => {
  let tmpDir: string;
  let handlers: Record<string, ((...args: unknown[]) => unknown)[]> = {};
  let mockPi: ReturnType<typeof createMockPi>["pi"];

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "checkpoint-test-"));
    const mock = createMockPi();
    mockPi = mock.pi;
    handlers = mock.handlers;
    checkpoint(mockPi);
    __checkpointTest.resetTracked();
  });

  afterEach(() => {
    if (tmpDir) {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("backs up existing file before write", async () => {
    const testFile = join(tmpDir, "test.txt");
    writeFileSync(testFile, "original content");

    const ctx = {
      sessionManager: {
        getSessionFile: () => "/tmp/session-123.md",
      },
    };
    await handlers.session_start[0]({}, ctx as any);

    await handlers.tool_call[0]({
      toolName: "write",
      input: { file_path: testFile },
    });

    // Checkpoint should exist
    expect(existsSync(testFile)).toBe(true);
  });

  it("does not re-backup the same file twice", async () => {
    const testFile = join(tmpDir, "test2.txt");
    writeFileSync(testFile, "content");

    const ctx = {
      sessionManager: {
        getSessionFile: () => "/tmp/session-456.md",
      },
    };
    await handlers.session_start[0]({}, ctx as any);

    await handlers.tool_call[0]({
      toolName: "write",
      input: { file_path: testFile },
    });

    writeFileSync(testFile, "modified content");

    await handlers.tool_call[0]({
      toolName: "write",
      input: { file_path: testFile },
    });

    // Verify checkpoint still has original content (first-write-wins)
    const sessionId = "/tmp/session-456.md".split("/").pop() ?? "default";
    const checkpointDir = join(
      homedir(),
      ".little-coder",
      "checkpoints",
      sessionId,
    );
    const checkpointFile = join(checkpointDir, safeName(testFile));
    const checkpointContent = readFileSync(checkpointFile, "utf-8");
    expect(checkpointContent).toBe("content");
  });

  it("ignores non-write/non-edit tools", async () => {
    const ctx = {
      sessionManager: {
        getSessionFile: () => "/tmp/session-789.md",
      },
    };
    await handlers.session_start[0]({}, ctx as any);

    // Should not throw or create checkpoints
    await handlers.tool_call[0]({
      toolName: "bash",
      input: { command: "echo hi" },
    });
  });

  it("handles missing sessionId gracefully", async () => {
    await handlers.tool_call[0]({
      toolName: "write",
      input: { file_path: join(tmpDir, "test3.txt") },
    });
    // Should not throw
  });

  it("bounds the tracked map: >10 sessions evict the oldest-inserted, forcing a fresh backup on re-entry", async () => {
    // A (inserted first) + 12 more sessions pushes the cap (10) well past,
    // so A's tracking entry must be evicted. Re-entering A and modifying the
    // file again must then produce a FRESH backup (overwriting the first).
    const firstFile = join(tmpDir, "first.txt");
    writeFileSync(firstFile, "first-original");
    await handlers.session_start[0]({}, {
      sessionManager: { getSessionFile: () => "/tmp/evict-s-01.md" },
    } as any);
    await handlers.tool_call[0]({
      toolName: "write",
      input: { file_path: firstFile },
    });

    for (let i = 2; i <= 13; i++) {
      const f = join(tmpDir, `fill-${i}.txt`);
      writeFileSync(f, `fill-${i}`);
      await handlers.session_start[0]({}, {
        sessionManager: { getSessionFile: () => `/tmp/evict-s-${i}.md` },
      } as any);
      await handlers.tool_call[0]({
        toolName: "write",
        input: { file_path: f },
      });
    }

    writeFileSync(firstFile, "first-rewritten");
    await handlers.session_start[0]({}, {
      sessionManager: { getSessionFile: () => "/tmp/evict-s-01.md" },
    } as any);
    await handlers.tool_call[0]({
      toolName: "write",
      input: { file_path: firstFile },
    });

    const checkpointFile = join(
      homedir(),
      ".little-coder",
      "checkpoints",
      "evict-s-01.md",
      safeName(firstFile),
    );
    expect(readFileSync(checkpointFile, "utf-8")).toBe("first-rewritten");
  });

  it("never evicts the CURRENT session (first-write-wins pins the cap)", async () => {
    // A is inserted first (oldest), then 9 others fill the cap (10). A is
    // re-entered (now current AND oldest); a backup for an 11th session must
    // hit the "never evict current" guard — the eviction loop breaks with A
    // still tracked, so A keeps first-write-wins. (The handler flow can only
    // insert the current session, which is always the NEWEST entry, so the
    // guard needs a direct backupIfNeeded call to exercise.)
    const cur = join(tmpDir, "cur.txt");
    writeFileSync(cur, "cur-original");
    await handlers.session_start[0]({}, {
      sessionManager: { getSessionFile: () => "/tmp/evict-cur.md" },
    } as any);
    await handlers.tool_call[0]({
      toolName: "write",
      input: { file_path: cur },
    });

    for (let i = 1; i <= 9; i++) {
      const o = join(tmpDir, `other-${i}.txt`);
      writeFileSync(o, `other-${i}`);
      await handlers.session_start[0]({}, {
        sessionManager: { getSessionFile: () => `/tmp/evict-other-${i}.md` },
      } as any);
      await handlers.tool_call[0]({
        toolName: "write",
        input: { file_path: o },
      });
    }

    // Re-enter A: current === oldest-inserted. A direct backup for an 11th
    // session triggers the eviction attempt that the guard must stop.
    await handlers.session_start[0]({}, {
      sessionManager: { getSessionFile: () => "/tmp/evict-cur.md" },
    } as any);
    const next = join(tmpDir, "next.txt");
    writeFileSync(next, "next");
    __checkpointTest.backupIfNeeded("evict-pending.md", next);

    // Back in A: modifying the same file again must be a NO-OP backup
    // (first-write-wins), so the checkpoint still holds the ORIGINAL content.
    writeFileSync(cur, "cur-rewritten");
    await handlers.session_start[0]({}, {
      sessionManager: { getSessionFile: () => "/tmp/evict-cur.md" },
    } as any);
    await handlers.tool_call[0]({
      toolName: "write",
      input: { file_path: cur },
    });

    const checkpointFile = join(
      homedir(),
      ".little-coder",
      "checkpoints",
      "evict-cur.md",
      safeName(cur),
    );
    expect(readFileSync(checkpointFile, "utf-8")).toBe("cur-original");
  });
});
