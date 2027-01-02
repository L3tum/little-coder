import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import setupWriteGuard from "./index.ts";
import { normalizeWritePath } from "../_shared/normalize-write-path.ts";

describe("normalizeWritePath", () => {
  const cwd = "/home/me/proj";

  it("rewrites /<bare-filename> to <cwd>/<bare-filename>", () => {
    // The model anchoring at filesystem root is the bug we're fixing.
    expect(normalizeWritePath("/foo.md", cwd)).toEqual({
      path: "/home/me/proj/foo.md",
      rewrittenFrom: "/foo.md",
    });
    expect(normalizeWritePath("/person.md", cwd)).toEqual({
      path: "/home/me/proj/person.md",
      rewrittenFrom: "/person.md",
    });
  });

  it("resolves bare filenames against cwd (no rewrite flag — already cwd-relative)", () => {
    expect(normalizeWritePath("foo.md", cwd)).toEqual({
      path: "/home/me/proj/foo.md",
    });
  });

  it("resolves nested relative paths against cwd", () => {
    expect(normalizeWritePath("sub/foo.md", cwd)).toEqual({
      path: "/home/me/proj/sub/foo.md",
    });
    expect(normalizeWritePath("a/b/c.md", cwd)).toEqual({
      path: "/home/me/proj/a/b/c.md",
    });
  });

  it("leaves genuine absolute paths alone (path has an intermediate directory)", () => {
    // /etc/hosts has an intermediate directory, so it's a legitimate
    // absolute path. We don't rewrite it.
    expect(normalizeWritePath("/etc/hosts", cwd)).toEqual({
      path: "/etc/hosts",
    });
    expect(normalizeWritePath("/tmp/foo.log", cwd)).toEqual({
      path: "/tmp/foo.log",
    });
  });

  it("leaves deep absolute paths in cwd untouched", () => {
    // Model handing back its own cwd-prefixed path: unchanged.
    expect(normalizeWritePath("/home/me/proj/notes/plan.md", cwd)).toEqual({
      path: "/home/me/proj/notes/plan.md",
    });
  });
});

describe("kernel-order normalizeWritePath", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "wg-normalize-"));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("rejects a nonexistent component before .. instead of collapsing it", () => {
    const workspace = join(root, "workspace");
    mkdirSync(workspace);
    writeFileSync(join(workspace, "new.txt"), "keep");
    expect(() => normalizeWritePath("missing/../new.txt", workspace)).toThrow(
      /cannot resolve write path/,
    );
  });

  it("resolves link/.. in kernel order", () => {
    const workspace = join(root, "workspace");
    const outside = join(root, "outside");
    const nested = join(outside, "nested");
    mkdirSync(workspace);
    mkdirSync(nested, { recursive: true });
    symlinkSync(nested, join(workspace, "link"), "dir");

    // Do not construct this with path.join: join would erase link/.. before
    // the normalizer gets the raw spelling.
    expect(normalizeWritePath("link/../new.txt", workspace).path).toBe(
      join(outside, "new.txt"),
    );
  });

  it("maps relative, dot, /bare, and symlinked-parent aliases to one target", () => {
    const real = join(root, "real");
    mkdirSync(real);
    const workspace = join(root, "workspace");
    symlinkSync(real, workspace, "dir");
    // The workspace and its alias both resolve to real; all four spellings
    // therefore denote real/new.txt rather than two different files.
    symlinkSync(real, join(real, "alias"), "dir");
    const expected = join(real, "new.txt");

    for (const alias of ["new.txt", "./new.txt", "/new.txt", "alias/new.txt"]) {
      expect(normalizeWritePath(alias, workspace).path).toBe(expected);
    }
  });
});

// ── tool_call interceptor: the actual existing-file guard ───────────────────
// pi ships a built-in `write` that overwrites existing files and shadowed our
// old custom tool, so the guard never fired. We now enforce on the `tool_call`
// event, which catches whichever write implementation runs.

function getToolCallHandler() {
  let handler: ((event: any, ctx: any) => any) | undefined;
  const pi = {
    on(name: string, h: (event: any, ctx: any) => any) {
      if (name === "tool_call") handler = h;
    },
  };
  setupWriteGuard(pi as any);
  if (!handler)
    throw new Error("write-guard did not register a tool_call handler");
  return handler;
}

function makeCtx(cwd: string) {
  const notifies: string[] = [];
  return { cwd, notifies, ui: { notify: (m: string) => notifies.push(m) } };
}

describe("write-guard tool_call interceptor", () => {
  let dir: string;
  let existing: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "wg-"));
    existing = join(dir, "already.md");
    writeFileSync(existing, "old content\n");
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("blocks a write to an existing file with an Edit recipe", async () => {
    const handler = getToolCallHandler();
    const ctx = makeCtx(dir);
    const event = {
      toolName: "write",
      input: { path: existing, content: "new" },
    };
    const result = await handler(event, ctx);
    expect(result?.block).toBe(true);
    expect(result.reason).toContain("already exists");
    expect(result.reason).toContain('"name": "edit"'); // correct pi edit recipe
    expect(result.reason).toContain("oldText");
    expect(ctx.notifies[0]).toMatch(
      /harness intervention:.*redirected the model to Edit/i,
    );
  });

  it("allows a write to a NEW file without creating it and normalizes the path in place", async () => {
    const handler = getToolCallHandler();
    const ctx = makeCtx(dir);
    const input: any = { path: "fresh.md", content: "hi" };
    const event = { toolName: "write", input };
    const result = await handler(event, ctx);
    expect(result).toBeUndefined();
    expect(input.path).toBe(join(dir, "fresh.md")); // normalized relative → cwd
    expect(existsSync(input.path)).toBe(false);
    expect(ctx.notifies).toHaveLength(0);
  });

  it("rewrites a root-anchored /<bare> path to cwd in place", async () => {
    const handler = getToolCallHandler();
    const ctx = makeCtx(dir);
    const input: any = { path: "/fresh.md", content: "hi" };
    await handler({ toolName: "write", input }, ctx);
    expect(input.path).toBe(join(dir, "fresh.md"));
  });

  it("honors the file_path arg key as well as path", async () => {
    const handler = getToolCallHandler();
    const ctx = makeCtx(dir);
    const result = await handler(
      { toolName: "write", input: { file_path: existing, content: "x" } },
      ctx,
    );
    expect(result?.block).toBe(true);
  });

  it("is case-insensitive on the tool name", async () => {
    const handler = getToolCallHandler();
    const ctx = makeCtx(dir);
    const result = await handler(
      { toolName: "Write", input: { path: existing } },
      ctx,
    );
    expect(result?.block).toBe(true);
  });

  it("ignores non-write tools", async () => {
    const handler = getToolCallHandler();
    const ctx = makeCtx(dir);
    const result = await handler(
      { toolName: "read", input: { path: existing } },
      ctx,
    );
    expect(result).toBeUndefined();
  });

  it("ignores a write call with no path argument", async () => {
    const handler = getToolCallHandler();
    const ctx = makeCtx(dir);
    const result = await handler(
      { toolName: "write", input: { content: "x" } },
      ctx,
    );
    expect(result).toBeUndefined();
  });

  it("does not prefix a relative ctx cwd twice", async () => {
    const handler = getToolCallHandler();
    const input: any = { path: "relative-fresh.md", content: "new" };
    const result = await handler(
      { toolName: "write", input },
      makeCtx(relative(process.cwd(), dir)),
    );
    expect(result).toBeUndefined();
    expect(input.path).toBe(join(dir, "relative-fresh.md"));
  });

  it("blocks missing/.. instead of redirecting to the lexical sibling", async () => {
    const handler = getToolCallHandler();
    const input: any = { path: "missing/../fresh.md", content: "new" };
    const result = await handler({ toolName: "write", input }, makeCtx(dir));
    expect(result?.block).toBe(true);
    expect(result.reason).toContain("could not be resolved");
    expect(input.path).toBe("missing/../fresh.md");
    expect(existsSync(join(dir, "fresh.md"))).toBe(false);
  });

  it("preserves symlink/.. kernel ordering when normalizing a write", async () => {
    const handler = getToolCallHandler();
    const ctx = makeCtx(dir);
    const outside = mkdtempSync(join(tmpdir(), "wg-outside-"));
    try {
      mkdirSync(join(outside, "nested"));
      symlinkSync(join(outside, "nested"), join(dir, "escape"), "dir");
      const input: any = { path: "escape/../fresh.md", content: "new" };
      const result = await handler({ toolName: "write", input }, ctx);
      expect(result).toBeUndefined();
      // Lexical join would incorrectly produce dir/fresh.md. The kernel
      // follows escape first, then .., landing beside the outside/nested dir.
      expect(input.path).toBe(join(outside, "fresh.md"));
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});
