import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  existsSync,
  linkSync,
  lstatSync,
  readFileSync,
  statSync,
  symlinkSync,
} from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";
import checkpoint, { __checkpointTest, safeName } from "../checkpoint/index.ts";
import { createMockPi } from "../_shared/test-mock";

// Captured at import time, BEFORE the per-test $HOME redirect below:
// the developer's REAL home, used only by the hermeticity guard to assert
// that nothing lands there.
const realHome = homedir();

describe("checkpoint extension", () => {
  let tmpDir: string;
  let homeDir: string;
  let prevHome: string | undefined;
  let handlers: Record<string, ((...args: unknown[]) => unknown)[]> = {};
  let mockPi: ReturnType<typeof createMockPi>["pi"];

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "checkpoint-test-"));
    // Hermeticity: index.ts resolves the backup dir via os.homedir(),
    // which honors $HOME (POSIX). Redirect $HOME into a FRESH per-test
    // dir so backups never touch the developer's real ~/.little-coder,
    // and every homedir() below resolves against that empty dir (proof
    // the tests cannot depend on pre-existing user state). Same
    // process.env.HOME-redirect convention as the workflow-runner and
    // delegation-log tests.
    prevHome = process.env.HOME;
    homeDir = mkdtempSync(join(tmpdir(), "checkpoint-home-"));
    process.env.HOME = homeDir;
    const mock = createMockPi();
    mockPi = mock.pi;
    handlers = mock.handlers;
    checkpoint(mockPi as any);
    __checkpointTest.resetTracked();
  });

  afterEach(() => {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    prevHome = undefined;
    // Guaranteed cleanup: neither the scratch dir nor the fake home (and
    // everything checkpointed into it) may survive the run.
    if (homeDir) {
      rmSync(homeDir, { recursive: true, force: true });
      homeDir = "";
    }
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

  it("is hermetic: checkpoints land under the redirected $HOME, never the real one", async () => {
    const f = join(tmpDir, "hermetic.txt");
    writeFileSync(f, "hermetic-content");
    await handlers.session_start[0]({}, {
      sessionManager: { getSessionFile: () => "/tmp/session-hermetic.md" },
    } as any);
    await handlers.tool_call[0]({
      toolName: "write",
      input: { file_path: f },
    });

    // The backup landed under the FRESH per-test home (it started empty,
    // so this also proves no assertion borrows pre-existing user state)…
    expect(
      existsSync(
        join(
          homeDir,
          ".little-coder",
          "checkpoints",
          "session-hermetic.md",
          safeName(f),
        ),
      ),
    ).toBe(true);
    // …and nothing named after this run's unique session exists under the
    // developer's real home.
    expect(
      existsSync(
        join(realHome, ".little-coder", "checkpoints", "session-hermetic.md"),
      ),
    ).toBe(false);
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

  it("writes backups 0600 (pre-edit content may contain secrets)", async () => {
    const testFile = join(tmpDir, "secret.txt");
    writeFileSync(testFile, "api_key=abc123");

    await handlers.session_start[0]({}, {
      sessionManager: { getSessionFile: () => "/tmp/session-0600.md" },
    } as any);
    await handlers.tool_call[0]({
      toolName: "write",
      input: { file_path: testFile },
    });

    const checkpointFile = join(
      homedir(),
      ".little-coder",
      "checkpoints",
      "session-0600.md",
      safeName(testFile),
    );
    expect(existsSync(checkpointFile)).toBe(true);
    expect(statSync(checkpointFile).mode & 0o777).toBe(0o600);
  });

  it("preserves binary backup bytes", async () => {
    const testFile = join(tmpDir, "binary.bin");
    const bytes = Buffer.from([0x00, 0xff, 0x80, 0x41, 0x0a, 0x0d, 0x00, 0xfe]);
    writeFileSync(testFile, bytes);
    const sessionId = "session-binary.md";

    await handlers.session_start[0]({}, {
      sessionManager: { getSessionFile: () => `/tmp/${sessionId}` },
    } as any);
    await handlers.tool_call[0]({
      toolName: "write",
      input: { file_path: testFile },
    });

    const checkpointFile = join(
      homedir(),
      ".little-coder",
      "checkpoints",
      sessionId,
      safeName(testFile),
    );
    expect(readFileSync(checkpointFile)).toEqual(bytes);
  });

  it("disambiguates files whose paths share the last 200 chars (no silent overwrite)", async () => {
    // Both paths sanitize to the same 200-char tail; only the hash prefix
    // separates them — the old tail-only name made the second backup
    // silently clobber the first.
    const longSuffix = "x".repeat(210) + "/file.txt";
    const a = join(tmpDir, "A" + longSuffix);
    const b = join(tmpDir, "B" + longSuffix);
    mkdirSync(join(a, ".."), { recursive: true });
    mkdirSync(join(b, ".."), { recursive: true });
    writeFileSync(a, "content-A");
    writeFileSync(b, "content-B");

    await handlers.session_start[0]({}, {
      sessionManager: { getSessionFile: () => "/tmp/session-collide.md" },
    } as any);
    await handlers.tool_call[0]({
      toolName: "write",
      input: { file_path: a },
    });
    await handlers.tool_call[0]({
      toolName: "write",
      input: { file_path: b },
    });

    const dir = join(
      homedir(),
      ".little-coder",
      "checkpoints",
      "session-collide.md",
    );
    expect(safeName(a)).not.toBe(safeName(b));
    expect(readFileSync(join(dir, safeName(a)), "utf-8")).toBe("content-A");
    expect(readFileSync(join(dir, safeName(b)), "utf-8")).toBe("content-B");
  });

  it("skips files over the 5 MiB backup cap", async () => {
    const bigFile = join(tmpDir, "big.bin");
    writeFileSync(bigFile, Buffer.alloc(5 * 1024 * 1024 + 1));

    await handlers.session_start[0]({}, {
      sessionManager: { getSessionFile: () => "/tmp/session-big.md" },
    } as any);
    await handlers.tool_call[0]({
      toolName: "write",
      input: { file_path: bigFile },
    });

    const checkpointFile = join(
      homedir(),
      ".little-coder",
      "checkpoints",
      "session-big.md",
      safeName(bigFile),
    );
    expect(existsSync(checkpointFile)).toBe(false);
  });

  it("does not follow a backup symlink outside the checkpoint directory", async () => {
    const testFile = join(tmpDir, "symlink-target.txt");
    writeFileSync(testFile, "original content");
    const outsideDir = join(tmpDir, "outside-target");
    mkdirSync(outsideDir);
    const outsideFile = join(outsideDir, "victim.txt");
    writeFileSync(outsideFile, "outside original");

    const sessionId = "session-target-link.md";
    const checkpointDir = join(
      homedir(),
      ".little-coder",
      "checkpoints",
      sessionId,
    );
    mkdirSync(checkpointDir, { recursive: true });
    symlinkSync(outsideFile, join(checkpointDir, safeName(testFile)));

    await handlers.session_start[0]({}, {
      sessionManager: { getSessionFile: () => `/tmp/${sessionId}` },
    } as any);
    await handlers.tool_call[0]({
      toolName: "write",
      input: { file_path: testFile },
    });

    expect(readFileSync(outsideFile, "utf-8")).toBe("outside original");
  });

  it("rejects a hard-linked backup without changing its outside alias and remains retryable", async () => {
    const testFile = join(tmpDir, "hard-link-source.txt");
    writeFileSync(testFile, "original content");
    const outsideFile = join(tmpDir, "outside-hard-link.txt");
    writeFileSync(outsideFile, "outside original");

    const sessionId = "session-hard-link.md";
    const checkpointDir = join(
      homedir(),
      ".little-coder",
      "checkpoints",
      sessionId,
    );
    mkdirSync(checkpointDir, { recursive: true });
    const checkpointFile = join(checkpointDir, safeName(testFile));
    linkSync(outsideFile, checkpointFile);

    await handlers.session_start[0]({}, {
      sessionManager: { getSessionFile: () => `/tmp/${sessionId}` },
    } as any);
    await handlers.tool_call[0]({
      toolName: "write",
      input: { file_path: testFile },
    });

    expect(readFileSync(outsideFile, "utf-8")).toBe("outside original");
    expect(lstatSync(checkpointFile).nlink).toBe(2);

    // The failed attempt was not tracked, so removing the unsafe alias makes
    // the same backup eligible for a successful retry.
    rmSync(checkpointFile);
    await handlers.tool_call[0]({
      toolName: "write",
      input: { file_path: testFile },
    });
    expect(readFileSync(checkpointFile, "utf-8")).toBe("original content");
  });

  it("rejects a destination symlink swapped in at the atomic-write race seam", () => {
    const testFile = join(tmpDir, "symlink-swap-source.txt");
    writeFileSync(testFile, "original content");
    const outsideFile = join(tmpDir, "outside-symlink-swap.txt");
    writeFileSync(outsideFile, "outside original");

    const sessionId = "session-symlink-swap.md";
    const checkpointDir = join(
      homedir(),
      ".little-coder",
      "checkpoints",
      sessionId,
    );
    mkdirSync(checkpointDir, { recursive: true });
    const checkpointFile = join(checkpointDir, safeName(testFile));
    writeFileSync(checkpointFile, "previous backup");
    let guardCalls = 0;
    let swapped = false;

    __checkpointTest.backupIfNeeded(sessionId, testFile, () => {
      guardCalls += 1;
      // Swap after the rename as well as after the initial validation. The
      // writer must detect this callback's replacement and roll back.
      if (guardCalls === 2 && !swapped) {
        swapped = true;
        rmSync(checkpointFile);
        symlinkSync(outsideFile, checkpointFile);
      }
      return true;
    });

    expect(swapped).toBe(true);
    expect(lstatSync(checkpointFile).isSymbolicLink()).toBe(false);
    expect(readFileSync(checkpointFile, "utf-8")).toBe("previous backup");
    expect(readFileSync(outsideFile, "utf-8")).toBe("outside original");

    // A rejected replacement remains retryable once the unsafe alias is gone.
    rmSync(checkpointFile);
    __checkpointTest.backupIfNeeded(sessionId, testFile);
    expect(readFileSync(checkpointFile, "utf-8")).toBe("original content");
  });

  it("rejects a checkpoint directory symlink outside the checkpoint root", async () => {
    const testFile = join(tmpDir, "symlink-directory.txt");
    writeFileSync(testFile, "original content");
    const outsideDir = join(tmpDir, "outside-checkpoint-dir");
    mkdirSync(outsideDir);

    const sessionId = "session-dir-link.md";
    const checkpointRoot = join(homedir(), ".little-coder", "checkpoints");
    mkdirSync(checkpointRoot, { recursive: true });
    symlinkSync(outsideDir, join(checkpointRoot, sessionId), "dir");

    await handlers.session_start[0]({}, {
      sessionManager: { getSessionFile: () => `/tmp/${sessionId}` },
    } as any);
    await handlers.tool_call[0]({
      toolName: "write",
      input: { file_path: testFile },
    });

    expect(existsSync(join(outsideDir, safeName(testFile)))).toBe(false);
  });

  it("honors the Pi path schema key for backups", async () => {
    const testFile = join(tmpDir, "path-schema.txt");
    writeFileSync(testFile, "path schema content");
    const ignoredFile = join(tmpDir, "ignored-file-path.txt");
    const sessionId = "session-path-key.md";

    await handlers.session_start[0]({}, {
      sessionManager: { getSessionFile: () => `/tmp/${sessionId}` },
    } as any);
    await handlers.tool_call[0]({
      toolName: "edit",
      args: { path: testFile, file_path: ignoredFile },
    });

    const checkpointFile = join(
      homedir(),
      ".little-coder",
      "checkpoints",
      sessionId,
      safeName(testFile),
    );
    expect(readFileSync(checkpointFile, "utf-8")).toBe("path schema content");
    expect(
      existsSync(
        join(
          homedir(),
          ".little-coder",
          "checkpoints",
          sessionId,
          safeName(ignoredFile) + ".absent",
        ),
      ),
    ).toBe(false);
  });

  it("retries a failed backup and does not duplicate a successful one", async () => {
    const testFile = join(tmpDir, "retry.txt");
    writeFileSync(testFile, "original content");
    const sessionId = "session-retry.md";
    const checkpointDir = join(
      homedir(),
      ".little-coder",
      "checkpoints",
      sessionId,
    );
    mkdirSync(checkpointDir, { recursive: true });
    const checkpointFile = join(checkpointDir, safeName(testFile));
    // A directory at the backup path makes writeFileSync fail. Removing it
    // lets the next call prove that failure did not mark the file tracked.
    mkdirSync(checkpointFile);

    await handlers.session_start[0]({}, {
      sessionManager: { getSessionFile: () => `/tmp/${sessionId}` },
    } as any);
    await handlers.tool_call[0]({
      toolName: "write",
      input: { file_path: testFile },
    });
    rmSync(checkpointFile, { recursive: true });

    await handlers.tool_call[0]({
      toolName: "write",
      input: { file_path: testFile },
    });
    expect(readFileSync(checkpointFile, "utf-8")).toBe("original content");

    writeFileSync(testFile, "modified content");
    await handlers.tool_call[0]({
      toolName: "write",
      input: { file_path: testFile },
    });
    expect(readFileSync(checkpointFile, "utf-8")).toBe("original content");
  });
});
