import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  appendProjectHistory,
  appendProjectHistoryAsync,
  flushProjectHistoryWrites,
  readGlobalShellHistoryAsync,
  readProjectHistoryAsync,
} from "./history.ts";

let home: string;
let histfile: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "powerline-history-test-"));
  histfile = join(home, "shell-history");
  writeFileSync(histfile, "");
  vi.stubEnv("HOME", home);
  vi.stubEnv("HISTFILE", histfile);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

describe("bounded shell history", () => {
  it("reads a bounded tail and returns only complete newest commands", async () => {
    const lines = Array.from(
      { length: 400 },
      (_, index) => `cmd-${index}-${"x".repeat(5000)}`,
    );
    writeFileSync(histfile, lines.join("\n"));

    const entries = await readGlobalShellHistoryAsync("/bin/bash");
    expect(entries.length).toBeGreaterThan(0);
    expect(entries.length).toBeLessThan(500);
    expect(entries[0]).toMatch(/^cmd-399-/);
    expect(entries.some((entry) => entry.startsWith("cmd-0-"))).toBe(false);
    expect(entries.every((entry) => entry.length <= 4096)).toBe(true);
  });

  it("refreshes a same-size global replacement with restored mtime", async () => {
    writeFileSync(histfile, "old\n");
    expect(await readGlobalShellHistoryAsync("/bin/bash")).toEqual(["old"]);
    const before = statSync(histfile);
    writeFileSync(histfile, "new\n");
    utimesSync(histfile, before.atime, before.mtime);
    expect(await readGlobalShellHistoryAsync("/bin/bash")).toEqual(["new"]);
  });

  it("persists history for paths whose encoded filename is too long", async () => {
    const cwd = join(tmpdir(), "nested".repeat(40));
    appendProjectHistory(cwd, "long-path-command", cwd);
    const entries = await readProjectHistoryAsync(cwd);
    expect(entries.map((entry) => entry.command)).toContain(
      "long-path-command",
    );
  });

  it("caps parsed entries and honors an already-aborted signal", async () => {
    writeFileSync(
      histfile,
      Array.from({ length: 600 }, (_, index) => `cmd-${index}`).join("\n"),
    );

    const entries = await readGlobalShellHistoryAsync("/bin/bash");
    expect(entries).toHaveLength(500);
    expect(entries[0]).toBe("cmd-599");
    expect(entries.at(-1)).toBe("cmd-100");

    const controller = new AbortController();
    controller.abort();
    expect(
      await readGlobalShellHistoryAsync("/bin/bash", controller.signal),
    ).toEqual([]);
  });

  it("handles missing files when the signal is already aborted", async () => {
    rmSync(histfile);
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const globalController = new AbortController();
      globalController.abort();
      expect(
        await readGlobalShellHistoryAsync("/bin/bash", globalController.signal),
      ).toEqual([]);

      const projectController = new AbortController();
      projectController.abort();
      expect(
        await readProjectHistoryAsync(
          join(home, "missing-project"),
          projectController.signal,
        ),
      ).toEqual([]);

      // Let the already-created stat promises reject so Node can report any
      // rejection that withAbort failed to observe.
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});

describe("project history async cache", () => {
  it("returns appended commands without waiting for a process restart", async () => {
    const cwd = join(home, "project");
    mkdirSync(cwd, { recursive: true });

    appendProjectHistory(cwd, "echo first", cwd);
    expect((await readProjectHistoryAsync(cwd))[0]?.command).toBe("echo first");

    await appendProjectHistoryAsync(cwd, "echo second", cwd);
    await flushProjectHistoryWrites();
    const entries = await readProjectHistoryAsync(cwd);
    expect(entries[0]?.command).toBe("echo second");
    expect(entries.some((entry) => entry.command === "echo first")).toBe(true);
  });

  it("keeps distinct project paths in distinct history files", async () => {
    const first = join(home, "x", "a", "b");
    const second = join(home, "x-a-b");
    mkdirSync(first, { recursive: true });
    mkdirSync(second, { recursive: true });
    appendProjectHistory(first, "from-first", first);
    appendProjectHistory(second, "from-second", second);

    expect((await readProjectHistoryAsync(first))[0]?.command).toBe(
      "from-first",
    );
    expect((await readProjectHistoryAsync(second))[0]?.command).toBe(
      "from-second",
    );
  });

  it("invalidates a same-size replacement when mtime is restored", async () => {
    const cwd = join(home, "project");
    mkdirSync(cwd, { recursive: true });
    appendProjectHistory(cwd, "old", cwd);
    expect((await readProjectHistoryAsync(cwd))[0]?.command).toBe("old");
    const key = `p-${encodeURIComponent(cwd)}`;
    const path = join(
      home,
      ".pi",
      "agent",
      "powerline-footer",
      "bash-history",
      `${key}.json`,
    );
    const before = statSync(path);
    const replacement = readFileSync(path, "utf8").replace('"old"', '"new"');
    writeFileSync(path, replacement);
    utimesSync(path, before.atime, before.mtime);

    expect((await readProjectHistoryAsync(cwd))[0]?.command).toBe("new");
  });

  it("does not erase an oversized existing history file on append", () => {
    const cwd = join(home, "project");
    mkdirSync(cwd, { recursive: true });
    const key = `p-${encodeURIComponent(cwd)}`;
    const path = join(
      home,
      ".pi",
      "agent",
      "powerline-footer",
      "bash-history",
      `${key}.json`,
    );
    mkdirSync(join(path, ".."), { recursive: true });
    const serialized = JSON.stringify({
      version: 1,
      entries: [
        { command: "a".repeat(2_200_000), cwd, timestamp: 1 },
        { command: "b".repeat(2_200_000), cwd, timestamp: 2 },
      ],
    });
    writeFileSync(path, serialized);
    expect(Buffer.byteLength(serialized)).toBeGreaterThan(4 * 1024 * 1024);

    appendProjectHistory(cwd, "new-command", cwd);
    expect(readFileSync(path, "utf8")).toBe(serialized);
  });

  it("does not split a surrogate pair when capping commands", async () => {
    const cwd = join(home, "project");
    mkdirSync(cwd, { recursive: true });
    appendProjectHistory(cwd, `${"x".repeat(4095)}😀`, cwd);

    const entries = await readProjectHistoryAsync(cwd);
    expect(entries[0]?.command).toHaveLength(4095);
    expect(entries[0]?.command.includes("\uD83D")).toBe(false);
  });
});
