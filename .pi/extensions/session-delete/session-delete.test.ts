import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sessionDelete, { __sessionDeleteTest } from "./index.ts";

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

    it("tracks only via tool_result — a blocked write (no tool_result event) is structurally untrackable", () => {
      // The extension registers NO tool_call handler: tracking exists only
      // in tool_result, which pi's agent loop skips for blocked calls
      // (the "immediate" path never reaches afterToolCall) and emits with
      // isError: true for failed executions. Both non-success paths fail
      // closed by construction.
      expect(s.handlers["tool_call"]).toBeUndefined();
      expect(Object.keys(s.handlers).sort()).toEqual([
        "session_shutdown",
        "session_start",
        "tool_result",
      ]);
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
    });

    it.skipIf(typeof process.getuid === "function" && process.getuid() === 0)(
      "an unclassified fs error surfaces as a clean 'Delete failed' result (entry retained)",
      async () => {
        const file = join(dir, "locked.md");
        writeFileSync(file, "x");
        await track("locked.md");
        // A read-only directory makes rm fail with EACCES/EPERM — neither
        // ENOENT nor EISDIR, so the generic classification branch runs.
        chmodSync(dir, 0o555);
        try {
          const result = await s.execute({ path: "locked.md" });
          expect(result.isError).toBe(true);
          expect(result.content[0].text).toContain("Delete failed");
          // The file is still there — the tracked entry survives for a
          // retry (unlike the ENOENT class, which is terminal).
          expect(existsSync(file)).toBe(true);
          expect(
            tracked()!.has(__sessionDeleteTest.canonicalPath(file, dir)),
          ).toBe(true);
        } finally {
          chmodSync(dir, 0o755);
        }
      },
    );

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

    it("canonicalPath applies write-guard's /bare rewrite before resolve", () => {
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
