import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { ConcurrencyLimiter, mapWithConcurrency } from "./concurrency.ts";
import {
  MAX_TRANSCRIPT_CHARS,
  MAX_TRANSCRIPT_CHUNKS,
  transcriptChunks,
} from "./transcript.ts";
import { readSessionEntriesBounded } from "./sessions.ts";
import type { AnyEntry } from "./types.ts";

const temporaryDirs: string[] = [];
afterEach(() => {
  for (const dir of temporaryDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function sessionFile(entries: AnyEntry[]): string {
  const dir = mkdtempSync(join(tmpdir(), "pi-insights-bounds-"));
  temporaryDirs.push(dir);
  const path = join(dir, "session.jsonl");
  writeFileSync(
    path,
    [
      JSON.stringify({ type: "session", id: "session", cwd: "/repo" }),
      ...entries.map((entry) => JSON.stringify(entry)),
    ].join("\n") + "\n",
  );
  return path;
}

function entry(id: string): AnyEntry {
  return {
    type: "message",
    id,
    message: { role: "user", content: id },
  } as AnyEntry;
}

describe("Pi Insights resource bounds", () => {
  it("runs ordered work with a hard concurrency ceiling", async () => {
    let active = 0;
    let maximum = 0;
    const result = await mapWithConcurrency(
      Array.from({ length: 12 }, (_, i) => i),
      2,
      async (value) => {
        active++;
        maximum = Math.max(maximum, active);
        await new Promise((resolve) => setTimeout(resolve, 3));
        active--;
        return value * 2;
      },
    );

    expect(result).toEqual(Array.from({ length: 12 }, (_, i) => i * 2));
    expect(maximum).toBe(2);
  });

  it("transfers permits correctly across nested worker pools", async () => {
    const limiter = new ConcurrencyLimiter(2);
    let active = 0;
    let maximum = 0;
    await Promise.all(
      [0, 1].map((group) =>
        mapWithConcurrency([0, 1, 2], 2, () =>
          limiter.run(async () => {
            active++;
            maximum = Math.max(maximum, active);
            await new Promise((resolve) => setTimeout(resolve, 3));
            active--;
            return group;
          }),
        ),
      ),
    );
    expect(maximum).toBeLessThanOrEqual(2);
  });

  it("caps transcript chunks while preserving the recent tail", () => {
    const text = `begin${"x".repeat(MAX_TRANSCRIPT_CHARS * 2)}recent-tail`;
    const chunks = transcriptChunks(text);
    const joined = chunks.join("");

    expect(chunks.length).toBeLessThanOrEqual(MAX_TRANSCRIPT_CHUNKS);
    expect(joined.length).toBeLessThanOrEqual(MAX_TRANSCRIPT_CHARS);
    expect(joined).toContain("recent-tail");
    expect(joined).toContain("middle of transcript omitted");
    expect(transcriptChunks("")).toEqual([]);
  });

  it("streams JSONL without returning the session header or excess entries", async () => {
    const path = sessionFile(
      Array.from({ length: 20 }, (_, i) => entry(`e${i}`)),
    );
    const entries = await readSessionEntriesBounded(path, {
      maxEntries: 3,
      maxBytes: 1024 * 1024,
      maxLineBytes: 1024 * 1024,
    });

    expect(entries.map((item) => item.id)).toEqual(["e0", "e1", "e2"]);
    expect(entries.some((item) => item.type === "session")).toBe(false);
  });

  it("stops at the byte budget and skips oversized lines", async () => {
    const path = sessionFile(
      Array.from({ length: 20 }, (_, i) => entry(`e${i}`)),
    );
    const byteBounded = await readSessionEntriesBounded(path, {
      maxEntries: 20,
      maxBytes: 300,
      maxLineBytes: 1024 * 1024,
    });
    expect(byteBounded.length).toBeLessThan(20);

    const lineBounded = await readSessionEntriesBounded(path, {
      maxEntries: 20,
      maxBytes: 1024 * 1024,
      maxLineBytes: 20,
    });
    expect(lineBounded).toEqual([]);

    const zeroBounded = await readSessionEntriesBounded(path, {
      maxBytes: 0,
    });
    expect(zeroBounded).toEqual([]);
  });
});
