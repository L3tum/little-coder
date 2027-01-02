import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, unlink: vi.fn(actual.unlink) };
});

import sessionDelete, { __sessionDeleteTest } from "./index.ts";

const unlinkMock = vi.mocked(unlink);

/** Hand-rolled mock pi (the project's convention for extension unit tests):
 *  capture `on` handlers and `registerTool` definitions so the tests can
 *  drive handlers and call `execute` directly. */
function setup(cwd: string) {
  const tools = new Map<string, any>();
  const handlers: Record<string, any[]> = {};
  const notifies: string[] = [];
  const pi: any = {
    on: (name: string, h: any) => {
      (handlers[name] ??= []).push(h);
    },
    registerTool: (t: any) => {
      tools.set(t.name, t);
    },
  };
  sessionDelete(pi);
  const makeCtx = (sessionFile?: string) => ({
    cwd,
    hasUI: true,
    ui: { notify: (m: string) => notifies.push(m) },
    sessionManager: { getSessionFile: () => sessionFile },
  });
  const emitToolResult = (
    event: any,
    ctx: any = makeCtx("a.jsonl"),
  ): Promise<unknown> => handlers["tool_result"][0](event, ctx);
  const emitToolCall = (
    event: any,
    ctx: any = makeCtx("a.jsonl"),
  ): Promise<any> => handlers["tool_call"][0](event, ctx);
  const emitSessionStart = (
    reason: string,
    ctx: any = makeCtx("a.jsonl"),
  ): Promise<unknown> =>
    handlers["session_start"][0]({ type: "session_start", reason }, ctx);
  const emitSessionShutdown = (
    reason: string,
    ctx: any = makeCtx("a.jsonl"),
  ): Promise<unknown> =>
    handlers["session_shutdown"][0]({ type: "session_shutdown", reason }, ctx);
  const delTool = () => tools.get("delete");
  const execute = (
    params: Record<string, unknown>,
    sessionFile = "a.jsonl",
  ): Promise<any> =>
    delTool().execute(
      "call-1",
      params,
      undefined,
      undefined,
      makeCtx(sessionFile),
    );
  return {
    tools,
    handlers,
    notifies,
    makeCtx,
    emitToolResult,
    emitToolCall,
    emitSessionStart,
    emitSessionShutdown,
    delTool,
    execute,
  };
}

describe("session-delete extension", () => {
  let dir: string;
  let s: ReturnType<typeof setup>;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "session-delete-"));
    s = setup(dir);
    __sessionDeleteTest.resetTracked();
  });

  afterEach(() => {
    __sessionDeleteTest.resetTracked();
    rmSync(dir, { recursive: true, force: true });
  });

  const tracked = (key = "a.jsonl") =>
    __sessionDeleteTest.trackedWrites.get(key);

  describe("tracking (tool_result)", () => {
    it("tracks a successful write in the current session", async () => {
      const file = join(dir, "a.md");
      writeFileSync(file, "x");
      await s.emitToolResult({
        toolName: "write",
        toolCallId: "w1",
        input: { path: file, content: "x" },
        isError: false,
      });
      expect(tracked()!.has(__sessionDeleteTest.canonicalPath(file, dir))).toBe(
        true,
      );
    });

    it("does not track an errored write", async () => {
      await s.emitToolResult({
        toolName: "write",
        input: { path: join(dir, "a.md"), content: "x" },
        isError: true,
      });
      expect(tracked()?.size ?? 0).toBe(0);
    });

    it("a tool_result without input does not throw and does not track", () => {
      // Malformed / stripped events must degrade to a no-op, not an
      // exception inside the handler (write-guard's `input ?? {}` shape).
      expect(() =>
        s.emitToolResult({ toolName: "write", isError: false }),
      ).not.toThrow();
      expect(() =>
        s.emitToolResult({
          toolName: "write",
          isError: false,
          input: "nonsense",
        }),
      ).not.toThrow();
      expect(tracked()?.size ?? 0).toBe(0);
    });

    it("does not track a successful write with an unresolved path", async () => {
      const file = join(dir, "new.txt");
      writeFileSync(file, "keep me");
      await s.emitToolResult({
        toolName: "write",
        input: { path: file, content: "keep me" },
        isError: false,
      });

      // A missing component before .. cannot be lexically collapsed. The
      // successful write must not arm the lexical sibling as deletable.
      await s.emitToolResult({
        toolName: "write",
        input: { path: "missing/../other.txt", content: "not tracked" },
        isError: false,
      });

      expect(tracked()!.size).toBe(1);
      expect(tracked()!.has(__sessionDeleteTest.canonicalPath(file, dir))).toBe(
        true,
      );
      expect(
        tracked()!.has(__sessionDeleteTest.canonicalPath("other.txt", dir)),
      ).toBe(false);
    });

    it("loop invariant: a gate-blocked write's error result is not tracked", async () => {
      // The "blocked writes never track" invariant rests on pi's agent
      // loop: gate-blocked calls are IMMEDIATE results, and the immediate
      // path skips afterToolCall, so no tool_result event is emitted at
      // all (pinned structurally by the no-tool_call-handler test). If a
      // future pi upgrade DID emit a tool_result for such a call, the
      // block result would be an error — this pins that the extension
      // still fails closed for the exact shape a blocked write would
      // have. Full-stack pin (real pi child) is a tracked follow-up:
      // plans/session-delete-blocked-write-e2e.md.
      await s.emitToolResult({
        toolName: "write",
        toolCallId: "w-blocked",
        input: { path: join(dir, ".env"), content: "x" },
        isError: true,
        result: {
          content: [{ type: "text", text: "Protected path: environment file" }],
        },
      });
      expect(tracked()?.size ?? 0).toBe(0);
    });

    it("tracks via the file_path key (write-guard's dual-key compat shim)", async () => {
      const file = join(dir, "fp.md");
      await s.emitToolResult({
        toolName: "write",
        input: { file_path: file, content: "x" },
        isError: false,
      });
      expect(tracked()!.has(__sessionDeleteTest.canonicalPath(file, dir))).toBe(
        true,
      );
    });

    it("ignores non-write tools; matches write case-insensitively", async () => {
      await s.emitToolResult({
        toolName: "read",
        input: { path: join(dir, "a.md") },
        isError: false,
      });
      // A stripped toolName uses the same fail-closed no-op path.
      await s.emitToolResult({
        input: { path: join(dir, "a.md") },
        isError: false,
      });
      expect(tracked()?.size ?? 0).toBe(0);
      await s.emitToolResult({
        toolName: "Write",
        input: { path: join(dir, "a.md") },
        isError: false,
      });
      expect(tracked()?.size ?? 0).toBe(1);
    });

    it("keys foo.md / ./foo.md / /foo.md identically (write-guard rewrite)", async () => {
      await s.emitToolResult({
        toolName: "write",
        input: { path: "foo.md", content: "x" },
        isError: false,
      });
      await s.emitToolResult({
        toolName: "write",
        input: { path: "./foo.md", content: "x" },
        isError: false,
      });
      // /<bare> is rewritten to <cwd>/<bare> by write-guard before
      // execution, so the tool_result carries the rewritten path — and
      // even if a raw /foo.md arrived, canonicalPath resolves it to the
      // same key.
      await s.emitToolResult({
        toolName: "write",
        input: { path: join(dir, "foo.md"), content: "x" },
        isError: false,
      });
      expect(tracked()?.size).toBe(1);
      expect(
        tracked()!.has(__sessionDeleteTest.canonicalPath("foo.md", dir)),
      ).toBe(true);
    });

    it("tracks only via tool_result — delete preflight never tracks writes", () => {
      // Tracking exists only in tool_result, which pi's agent loop skips for
      // blocked calls (the "immediate" path never reaches afterToolCall) and
      // emits with isError: true for failed executions. The delete-only
      // tool_call preflight handles canonicalization refusals and ignores
      // writes, so both non-success write paths still fail closed.
      expect(s.handlers["tool_call"]).toHaveLength(1);
      expect(
        s.handlers["tool_call"][0](
          { toolName: "write", input: { path: "new.txt" } },
          s.makeCtx("a.jsonl"),
        ),
      ).toBeUndefined();
      expect(tracked()?.size ?? 0).toBe(0);
      expect(Object.keys(s.handlers).sort()).toEqual([
        "session_shutdown",
        "session_start",
        "tool_call",
        "tool_result",
      ]);
    });

    it("preflight ignores missing tool names and malformed delete inputs", async () => {
      const events = [
        // No toolName must not be treated as a delete call.
        { input: { path: "new.txt" } },
        // Missing, non-object, and pathless inputs are harmless no-ops.
        { toolName: "delete" },
        { toolName: "delete", input: "nonsense" },
        { toolName: "delete", input: { path: 42 } },
      ];
      for (const event of events) {
        expect(await s.emitToolCall(event)).toBeUndefined();
      }
      expect(tracked()?.size ?? 0).toBe(0);
    });

    it("registers ONLY the 'delete' tool — never a built-in name (shadow insurance)", () => {
      // The installed pi has NO built-in `delete` (builtins: bash/edit/find/
      // grep/ls/powershell/read/write), and `_refreshToolRegistry` sets
      // extension tools AFTER built-ins — so on a name collision the
      // extension WINS. This pin records that fact: if a future pi adds a
      // built-in `delete` (or this tool is renamed), the registered-name set
      // stops matching and the collision's resolution must be re-verified.
      expect([...s.tools.keys()].sort()).toEqual(["delete"]);
      const BUILTINS = [
        "write",
        "edit",
        "read",
        "bash",
        "ls",
        "grep",
        "find",
        "powershell",
      ];
      for (const name of BUILTINS) expect(s.tools.has(name)).toBe(false);
    });
  });

  describe("execute", () => {
    const track = (rel: string) =>
      s.emitToolResult({
        toolName: "write",
        input: { path: join(dir, rel), content: "x" },
        isError: false,
      });

    it("deletes a tracked file and drops the set entry", async () => {
      const file = join(dir, "a.md");
      writeFileSync(file, "x");
      await track("a.md");
      const result = await s.execute({ path: "a.md" });
      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toContain("Successfully deleted");
      expect(existsSync(file)).toBe(false);
      expect(tracked()!.has(__sessionDeleteTest.canonicalPath(file, dir))).toBe(
        false,
      );
    });

    it("refuses missing/.. with the contract refusal without deleting the lexically collapsed tracked file", async () => {
      const file = join(dir, "new.txt");
      writeFileSync(file, "keep me");
      await track("new.txt");

      const blocked = await s.emitToolCall({
        toolName: "delete",
        input: { path: "missing/../new.txt" },
      });
      expect(blocked).toMatchObject({ block: true });
      expect(blocked.reason).toContain("Delete refused");

      // Preflight and direct execution must produce the same contract
      // refusal rather than leaking the normalizer's internal error.
      const result = await s.execute({ path: "missing/../new.txt" });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toBe(blocked.reason);
      expect(result.content[0].text).toContain("Delete refused");
      expect(result.content[0].text).toContain("write tool");
      expect(result.content[0].text).not.toContain("cannot resolve write path");
      expect(readFileSync(file, "utf8")).toBe("keep me");
      expect(
        tracked()!.has(__sessionDeleteTest.canonicalPath("new.txt", dir)),
      ).toBe(true);
    });

    it("refuses ENOTDIR at the tool_call boundary with the canonical refusal", async () => {
      const notes = join(dir, "notes.md");
      writeFileSync(notes, "keep me");
      await s.emitToolResult({
        toolName: "write",
        input: { path: "notes.md/sub.md", content: "should fail" },
        isError: true,
      });

      const blocked = await s.emitToolCall({
        toolName: "delete",
        input: { path: "notes.md/sub.md" },
      });
      expect(blocked).toMatchObject({ block: true });
      expect(blocked.reason).toContain("Delete refused");
      expect(blocked.reason).toContain("write tool");
      expect(blocked.reason).not.toContain("cannot resolve write path");

      // Direct execution uses the very same refusal, even if a gate is absent.
      const result = await s.execute({ path: "notes.md/sub.md" });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toBe(blocked.reason);
      expect(readFileSync(notes, "utf8")).toBe("keep me");
      expect(tracked()?.size ?? 0).toBe(0);
    });

    it("tracks and unlinks the kernel-order link/.. target, not the lexical sibling", async () => {
      const outside = join(dir, "outside");
      const nested = join(outside, "nested");
      mkdirSync(nested, { recursive: true });
      symlinkSync(nested, join(dir, "link"), "dir");
      const actual = join(outside, "file.md");
      const lexical = join(dir, "file.md");
      writeFileSync(actual, "actual");
      writeFileSync(lexical, "keep me");

      await s.emitToolResult({
        toolName: "write",
        input: { path: "link/../file.md", content: "actual" },
        isError: false,
      });
      const result = await s.execute({ path: "link/../file.md" });

      expect(result.isError).toBeFalsy();
      expect(existsSync(actual)).toBe(false);
      expect(readFileSync(lexical, "utf8")).toBe("keep me");
    });

    it("matches a write through a symlinked-parent alias with its real path", async () => {
      const real = join(dir, "real");
      mkdirSync(real);
      symlinkSync(real, join(dir, "alias"), "dir");
      const file = join(real, "alias.md");
      writeFileSync(file, "x");

      await s.emitToolResult({
        toolName: "write",
        input: { path: "alias/alias.md", content: "x" },
        isError: false,
      });
      expect(
        tracked()!.has(__sessionDeleteTest.canonicalPath("real/alias.md", dir)),
      ).toBe(true);

      const result = await s.execute({ path: "./real/alias.md" });
      expect(result.isError).toBeFalsy();
      expect(existsSync(file)).toBe(false);
    });

    it("unlinks a final symlink itself and preserves its target", async () => {
      const target = join(dir, "target.md");
      const link = join(dir, "link.md");
      writeFileSync(target, "target stays");
      symlinkSync(target, link);
      __sessionDeleteTest.trackedWrites.set(
        "a.jsonl",
        new Set([__sessionDeleteTest.canonicalPath("link.md", dir)]),
      );

      const result = await s.execute({ path: "link.md" });
      expect(result.isError).toBeFalsy();
      expect(existsSync(link)).toBe(false);
      expect(readFileSync(target, "utf8")).toBe("target stays");
    });

    it("refuses an untracked file: file intact, intervention notified, contract restated", async () => {
      const file = join(dir, "b.md");
      writeFileSync(file, "keep me");
      const result = await s.execute({ path: "b.md" });
      expect(result.isError).toBe(true);
      expect(readFileSync(file, "utf8")).toBe("keep me");
      expect(result.content[0].text).toContain("Delete refused");
      expect(result.content[0].text).toContain(file);
      expect(result.content[0].text).toContain("write tool"); // contract restated
      expect(s.notifies.some((n: string) => n.includes("delete refused"))).toBe(
        true,
      );
    });

    it("surfaces a manually-deleted tracked file as 'already deleted' (ENOENT)", async () => {
      const file = join(dir, "c.md");
      writeFileSync(file, "x");
      await track("c.md");
      rmSync(file);
      const result = await s.execute({ path: "c.md" });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("Already deleted");
      // the stale set entry is dropped with it
      expect(tracked()!.has(__sessionDeleteTest.canonicalPath(file, dir))).toBe(
        false,
      );
    });

    it("surfaces a directory target as 'is a directory' (EISDIR)", async () => {
      const sub = join(dir, "subdir");
      mkdirSync(sub);
      __sessionDeleteTest.trackedWrites.set(
        "a.jsonl",
        new Set([__sessionDeleteTest.canonicalPath(sub, dir)]),
      );
      const result = await s.execute({ path: "subdir" });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("directory");
      expect(existsSync(sub)).toBe(true);
    });

    it("a second delete of the same file is refused (the entry was consumed)", async () => {
      const file = join(dir, "d.md");
      writeFileSync(file, "x");
      await track("d.md");
      const first = await s.execute({ path: "d.md" });
      expect(first.isError).toBeFalsy();
      const second = await s.execute({ path: "d.md" });
      expect(second.isError).toBe(true);
      expect(second.content[0].text).toContain("Delete refused");
    });

    it("parallel duplicate deletes: exactly one succeeds, the other classifies ENOENT", async () => {
      // pi runs tool calls in parallel (executeToolCallsParallel); both
      // passes of the membership check can run before either rm settles.
      // The loser must surface as the clean ENOENT class, and the set
      // entry is consumed exactly once either way.
      const file = join(dir, "race.md");
      writeFileSync(file, "x");
      await track("race.md");
      const [a, b] = await Promise.all([
        s.execute({ path: "race.md" }),
        s.execute({ path: "race.md" }),
      ]);
      const texts = [a.content[0].text, b.content[0].text].sort();
      expect(
        texts.some((t: string) => t.includes("Successfully deleted")),
      ).toBe(true);
      expect(texts.some((t: string) => t.includes("Already deleted"))).toBe(
        true,
      );
      expect(existsSync(file)).toBe(false);
      expect(tracked()!.has(__sessionDeleteTest.canonicalPath(file, dir))).toBe(
        false,
      );
    });

    it("an empty path is refused before any fs access", async () => {
      const tool = s.delTool();
      const params = tool.prepareArguments({});
      expect(params).toEqual({ path: "" });
      const result = await tool.execute(
        "call-1",
        params,
        undefined,
        undefined,
        s.makeCtx(),
      );
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("requires a path");

      // Runtime callers can bypass prepareArguments; a non-string path is
      // refused before canonicalization just like an empty string.
      const nonString = await tool.execute(
        "call-2",
        { path: 42 },
        undefined,
        undefined,
        s.makeCtx(),
      );
      expect(nonString.isError).toBe(true);
      expect(nonString.content[0].text).toContain("requires a path");
    });

    it("an unclassified fs error surfaces as a clean 'Delete failed' result (entry retained)", async () => {
      const file = join(dir, "locked.md");
      writeFileSync(file, "x");
      await track("locked.md");
      // Simulate EACCES deterministically (also when tests run as root).
      // Neither ENOENT nor EISDIR, so the generic classification branch runs.
      unlinkMock.mockRejectedValueOnce(
        Object.assign(new Error("Permission denied"), { code: "EACCES" }),
      );

      const result = await s.execute({ path: "locked.md" });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("Delete failed");
      expect(result.content[0].text).toContain("Permission denied");
      expect(unlinkMock).toHaveBeenCalledWith(file);
      // The file is still there — the tracked entry survives for a retry
      // (unlike the ENOENT class, which is terminal).
      expect(existsSync(file)).toBe(true);
      expect(tracked()!.has(__sessionDeleteTest.canonicalPath(file, dir))).toBe(
        true,
      );
    });

    it("prepareArguments aliases file_path → path (findRead's precedent)", () => {
      const tool = s.delTool();
      expect(tool.prepareArguments({ path: "p.md" })).toEqual({ path: "p.md" });
      expect(tool.prepareArguments({ file_path: "f.md" })).toEqual({
        path: "f.md",
      });
      // path wins when both are present
      expect(
        tool.prepareArguments({ path: "p.md", file_path: "f.md" }),
      ).toEqual({ path: "p.md" });
      // Malformed argument shapes degrade to an empty path, never throw.
      expect(tool.prepareArguments(null)).toEqual({ path: "" });
      expect(tool.prepareArguments("nonsense")).toEqual({ path: "" });
      expect(tool.prepareArguments([])).toEqual({ path: "" });
      expect(
        tool.prepareArguments({ path: 42, file_path: "fallback.md" }),
      ).toEqual({ path: "fallback.md" });
    });
  });

  describe("session lifecycle", () => {
    it("session isolation: a write under session A is not deletable under session B", async () => {
      const file = join(dir, "e.md");
      writeFileSync(file, "x");
      await s.emitToolResult(
        {
          toolName: "write",
          input: { path: file, content: "x" },
          isError: false,
        },
        s.makeCtx("a.jsonl"),
      );
      expect(tracked("a.jsonl")?.size).toBe(1);
      expect(tracked("b.jsonl")?.size ?? 0).toBe(0);
      const result = await s.execute({ path: "e.md" }, "b.jsonl");
      expect(result.isError).toBe(true);
      expect(existsSync(file)).toBe(true); // intact
    });

    it("session_shutdown drops the shutting-down session's entry", async () => {
      await s.emitToolResult({
        toolName: "write",
        input: { path: join(dir, "f.md"), content: "x" },
        isError: false,
      });
      expect(tracked("a.jsonl")?.size).toBe(1);
      await s.emitSessionShutdown("quit", s.makeCtx("a.jsonl"));
      expect(__sessionDeleteTest.trackedWrites.has("a.jsonl")).toBe(false);
      const result = await s.execute({ path: "f.md" }, "a.jsonl");
      expect(result.isError).toBe(true);
    });

    it("session_shutdown for a stale session preserves the current session", async () => {
      const current = join(dir, "current.md");
      const stale = join(dir, "stale.md");
      writeFileSync(current, "current");
      writeFileSync(stale, "stale");
      await s.emitToolResult(
        {
          toolName: "write",
          input: { path: current, content: "current" },
          isError: false,
        },
        s.makeCtx("current.jsonl"),
      );
      await s.emitToolResult(
        {
          toolName: "write",
          input: { path: stale, content: "stale" },
          isError: false,
        },
        s.makeCtx("stale.jsonl"),
      );

      await s.emitSessionShutdown("quit", s.makeCtx("stale.jsonl"));
      expect(__sessionDeleteTest.trackedWrites.has("stale.jsonl")).toBe(false);
      expect(tracked("current.jsonl")?.size).toBe(1);
      const result = await s.execute({ path: "current.md" }, "current.jsonl");
      expect(result.isError).toBeFalsy();
      expect(existsSync(current)).toBe(false);
      expect(existsSync(stale)).toBe(true);
    });

    it("falls back to the default key for stale contexts without session metadata", async () => {
      const file = join(dir, "stale-context.md");
      writeFileSync(file, "x");
      const staleCtx = {
        cwd: dir,
        ui: { notify: vi.fn() },
      };
      await s.emitToolResult(
        {
          toolName: "write",
          input: { path: file, content: "x" },
          isError: false,
        },
        staleCtx,
      );
      expect(__sessionDeleteTest.trackedWrites.get("default")?.size).toBe(1);

      const result = await s
        .delTool()
        .execute(
          "call-stale",
          { path: "stale-context.md" },
          undefined,
          undefined,
          staleCtx,
        );
      expect(result.isError).toBeFalsy();
      expect(existsSync(file)).toBe(false);
      expect(__sessionDeleteTest.sessionKey(undefined)).toBe("default");
      expect(__sessionDeleteTest.sessionKey({})).toBe("default");
      expect(__sessionDeleteTest.sessionKey({ sessionManager: {} })).toBe(
        "default",
      );
    });

    it("session_start pins a FRESH EMPTY set — resume/reload fails closed, a new write re-arms", async () => {
      const file = join(dir, "g.md");
      writeFileSync(file, "x");
      await s.emitToolResult({
        toolName: "write",
        input: { path: file, content: "x" },
        isError: false,
      });
      expect(tracked("a.jsonl")?.size).toBe(1);
      // A resume (or reload) of the same session starts with nothing
      // deletable — deliberately conservative (no JSONL backfill in v1).
      await s.emitSessionStart("resume", s.makeCtx("a.jsonl"));
      expect(tracked("a.jsonl")?.size).toBe(0);
      const refused = await s.execute({ path: "g.md" }, "a.jsonl");
      expect(refused.isError).toBe(true);
      // Re-writing the file in the live session re-arms it.
      await s.emitToolResult(
        {
          toolName: "write",
          input: { path: file, content: "y" },
          isError: false,
        },
        s.makeCtx("a.jsonl"),
      );
      const ok = await s.execute({ path: "g.md" }, "a.jsonl");
      expect(ok.isError).toBeFalsy();
      expect(existsSync(file)).toBe(false);
    });

    it("session_start pins a FRESH EMPTY set for EVERY reason (startup/reload/new/resume/fork)", async () => {
      // The extension's handler has no per-reason branching — pin that all
      // five pi reasons fail closed identically, so a future reason added
      // by pi (or a typo here) is caught.
      const file = join(dir, "reasons.md");
      for (const reason of ["startup", "reload", "new", "resume", "fork"]) {
        writeFileSync(file, "x");
        await s.emitToolResult({
          toolName: "write",
          input: { path: file, content: "x" },
          isError: false,
        });
        expect(tracked("a.jsonl")?.size, `reason ${reason}`).toBe(1);
        await s.emitSessionStart(reason, s.makeCtx("a.jsonl"));
        expect(tracked("a.jsonl")?.size, `reason ${reason}`).toBe(0);
        const refused = await s.execute({ path: "reasons.md" }, "a.jsonl");
        expect(refused.isError, `reason ${reason}`).toBe(true);
      }
      rmSync(file, { force: true });
    });

    it("a write keyed under a different cwd is not deletable (cwd divergence is refused)", async () => {
      // The canonical key is cwd-relative: tracking and deleting must run
      // through the SAME cwd for the sets to match. A write tracked under
      // one cwd must not become deletable under another (e.g. a subagent
      // with a different workdir writing, the main session deleting).
      const file = join(dir, "diverge.md");
      writeFileSync(file, "x");
      const otherCwd = mkdtempSync(join(tmpdir(), "session-delete-other-"));
      try {
        await s.emitToolResult(
          {
            toolName: "write",
            input: { path: "diverge.md", content: "x" },
            isError: false,
          },
          { ...s.makeCtx("a.jsonl"), cwd: otherCwd },
        );
        const result = await s.execute({ path: "diverge.md" }); // ctx.cwd = dir
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain("Delete refused");
        expect(existsSync(file)).toBe(true); // intact
      } finally {
        rmSync(otherCwd, { recursive: true, force: true });
      }
    });

    it("uses the 'default' key when the session has no file (in-memory session)", async () => {
      const file = join(dir, "h.md");
      writeFileSync(file, "x");
      await s.emitToolResult(
        {
          toolName: "write",
          input: { path: file, content: "x" },
          isError: false,
        },
        s.makeCtx(),
      );
      expect(__sessionDeleteTest.trackedWrites.get("default")?.size).toBe(1);
      const result = await s
        .delTool()
        .execute("call-1", { path: "h.md" }, undefined, undefined, s.makeCtx());
      // execute's ctx carries no session file either → same 'default' key
      expect(result.isError).toBeFalsy();
      expect(existsSync(file)).toBe(false);
    });

    it("canonicalPath applies write-guard's /bare rewrite before canonicalization", () => {
      expect(__sessionDeleteTest.canonicalPath("foo.md", dir)).toBe(
        join(dir, "foo.md"),
      );
      expect(__sessionDeleteTest.canonicalPath("/foo.md", dir)).toBe(
        join(dir, "foo.md"),
      );
      expect(__sessionDeleteTest.canonicalPath("/etc/hosts", dir)).toBe(
        "/etc/hosts",
      );
    });
  });
});
