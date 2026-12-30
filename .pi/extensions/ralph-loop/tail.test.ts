import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { progressTail, readBoundedTailSync, type RalphRun } from "./run.ts";
import { tailText } from "./contracts.ts";

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ralph-tail-test-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

describe("bounded Ralph progress tails", () => {
  it("seeks to a bounded suffix instead of retaining the whole file", () => {
    const path = join(tempDir(), "progress.md");
    writeFileSync(path, `${"x".repeat(40_000)}END`);

    const read = readBoundedTailSync(path, 128);
    expect(read.omittedBytes).toBeGreaterThan(0);
    expect(read.text.length).toBeLessThanOrEqual(129);
    expect(read.text.endsWith("END")).toBe(true);

    const tail = progressTail({ progressPath: path } as RalphRun);
    expect(tail.endsWith("END")).toBe(true);
    expect(tail).toContain("truncated");
  });

  it("does not split a UTF-8 code point at the read boundary", () => {
    const path = join(tempDir(), "unicode.md");
    writeFileSync(path, `${"a".repeat(31)}${"😀".repeat(20)}TAIL`);

    const read = readBoundedTailSync(path, 17);
    expect(read.text).not.toContain("\uFFFD");
    expect(read.text.endsWith("TAIL")).toBe(true);
  });

  it("handles zero caps without mixing units or returning the full suffix", () => {
    expect(tailText("abcdef", 0, 10, "bytes")).toBe("…[truncated 16 bytes]…");
  });

  it("honors a zero byte cap in the bounded file reader", () => {
    const path = join(tempDir(), "zero.md");
    writeFileSync(path, "abc");
    expect(readBoundedTailSync(path, 0)).toEqual({
      text: "",
      omittedBytes: 3,
    });
  });

  it("does not split a UTF-16 surrogate pair at the suffix boundary", () => {
    const result = tailText(`a😀${"b".repeat(7999)}`, 8000);
    const suffix = result.slice(result.indexOf("\n") + 1);
    const first = suffix.charCodeAt(0);
    expect(first < 0xdc00 || first > 0xdfff).toBe(true);
    expect(suffix.startsWith("b")).toBe(true);
  });

  it("labels bounded omissions as bytes rather than UTF-16 characters", () => {
    const path = join(tempDir(), "unicode-progress.md");
    writeFileSync(path, `${"é".repeat(20_000)}END`);

    const tail = progressTail({ progressPath: path } as RalphRun);
    expect(tail).toContain("bytes]");
    expect(tail).not.toContain("chars]");
    expect(tail.endsWith("END")).toBe(true);
  });
});
