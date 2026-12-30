import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import setupReadGuard from "./index.ts";

const roots: string[] = [];

function tempDir(prefix: string): string {
  const path = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  roots.push(path);
  return path;
}

afterEach(() => {
  while (roots.length > 0)
    rmSync(roots.pop()!, { recursive: true, force: true });
});

function toolCallHandler() {
  let handler: ((event: any, ctx: any) => any) | undefined;
  setupReadGuard({
    on(name: string, h: (event: any, ctx: any) => any) {
      if (name === "tool_call") handler = h;
    },
  } as any);
  if (!handler) throw new Error("read-guard did not register tool_call");
  return handler;
}

describe("read-guard read path canonicalization", () => {
  it("preserves symlink/.. kernel ordering before the built-in read", async () => {
    const cwd = tempDir("read-guard-cwd-");
    const outside = tempDir("read-guard-outside-");
    mkdirSync(join(outside, "nested"));
    symlinkSync(join(outside, "nested"), join(cwd, "escape"), "dir");
    const input: any = { path: "escape/../fresh.txt" };

    await toolCallHandler()({ toolName: "read", input }, { cwd });

    expect(input.path).toBe(join(outside, "fresh.txt"));
  });

  it("normalizes file_path and ignores non-read tools", async () => {
    const cwd = tempDir("read-guard-file-path-");
    mkdirSync(join(cwd, "nested"));
    const input: any = { file_path: "nested/../fresh.txt" };
    await toolCallHandler()({ toolName: "read", input }, { cwd });
    expect(input.file_path).toBe(join(cwd, "fresh.txt"));

    const other: any = { path: "escape/../fresh.txt" };
    await toolCallHandler()({ toolName: "write", input: other }, { cwd });
    expect(other.path).toBe("escape/../fresh.txt");

    const empty: any = { path: "" };
    await toolCallHandler()({ toolName: "read", input: empty }, { cwd });
    expect(empty.path).toBe("");
  });
});
