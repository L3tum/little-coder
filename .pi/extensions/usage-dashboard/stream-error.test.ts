import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const createReadStreamMock = vi.hoisted(() => vi.fn());

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  createReadStreamMock.mockImplementation(actual.createReadStream);
  return { ...actual, createReadStream: createReadStreamMock };
});

import { collectUsageData } from "./index.ts";

let dir: string;
let previousAgentDir: string | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "usage-stream-error-"));
  previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  mkdirSync(join(dir, "sessions"), { recursive: true });
  createReadStreamMock.mockClear();
});

afterEach(() => {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  rmSync(dir, { recursive: true, force: true });
});

describe("usage stream transactions", () => {
  it("rolls back a partial file and accepts a later duplicate exactly once", async () => {
    const header = JSON.stringify({ type: "session", id: "s" });
    const message = JSON.stringify({
      type: "message",
      message: {
        role: "assistant",
        provider: "p",
        model: "m",
        usage: { input: 2, output: 3, cost: { total: 1 } },
        timestamp: 123,
      },
    });
    writeFileSync(join(dir, "sessions", "a.jsonl"), "");
    writeFileSync(join(dir, "sessions", "b.jsonl"), `${header}\n${message}\n`);
    createReadStreamMock.mockImplementationOnce(
      () =>
        Readable.from(
          (async function* () {
            yield `${header}\n${message}\n`;
            throw new Error("injected stream failure");
          })(),
        ) as any,
    );

    const data = await collectUsageData();
    expect(data).not.toBeNull();
    expect(data!.allTime.totals.messages).toBe(1);
    expect(data!.allTime.totals.sessions).toBe(1);
    expect(data!.allTime.totals.cost).toBe(1);
  });
});
