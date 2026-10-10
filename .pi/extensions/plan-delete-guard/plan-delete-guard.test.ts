import { describe, it, expect, vi, afterEach } from "vitest";
import { extname, isAbsolute, relative, resolve } from "node:path";
import planDeleteGuard from "./index.ts";

// ---------------------------------------------------------------------------
// Plannotator subpath mocks (same pattern as mode-commands/index.test.ts).
//
// The guard dynamically imports @plannotator/pi-extension/plannotator-events
// (the request channel constant) and @plannotator/pi-extension/tool-scope
// (the path predicate). Mocking both keeps the suite free of node_modules
// TS-load timing and pins the exact rule the gate must apply.
// ---------------------------------------------------------------------------

vi.mock("@plannotator/pi-extension/plannotator-events", () => ({
  PLANNOTATOR_REQUEST_CHANNEL: "plannotator:request",
}));

// Mirrors @plannotator/pi-extension/tool-scope's isPlanWritePathAllowed:
// target must resolve inside cwd (no traversal / absolute escape) and end
// in a permitted markdown extension. The factory closure runs only when the
// guard dynamically imports the module during a test, so the top-level
// node:path bindings are already initialized by then.
vi.mock("@plannotator/pi-extension/tool-scope", () => ({
  isPlanWritePathAllowed: (inputPath: string, cwd: string): boolean => {
    if (!inputPath) return false;
    const targetAbs = resolve(cwd, inputPath);
    const rel = relative(resolve(cwd), targetAbs);
    if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return false;
    return new Set([".md", ".mdx"]).has(extname(targetAbs).toLowerCase());
  },
}));

// ---------------------------------------------------------------------------
// Hand-rolled mock pi (the same pattern session-delete.test.ts and
// permission-gate/factory.test.ts use): capture `on` handlers and a fake
// `events` bus. A fake plannotator listener can be attached per scenario to
// answer (or not) the guard's side-effect-free `plan-mode` / `status`
// request, exactly like the real extension does on the shared bus.
// ---------------------------------------------------------------------------

const CWD = "/workspace/project";

type Phase = "idle" | "planning" | "executing";

function setup(
  opts: {
    phase?: Phase | "unavailable" | "silent";
    /** If set, the fake plannotator responds with this exact payload for
     *  status requests instead of the phase-driven one (malformed-payload
     *  fail-open tests). */
    respondPayload?: unknown;
  } = {},
) {
  const handlers: Record<string, any[]> = {};
  const listeners: Record<string, Set<(data: unknown) => void>> = {};
  const statusRequests: any[] = [];

  const events = {
    emit(channel: string, data: any) {
      if (channel === "plannotator:request" && data?.action === "plan-mode")
        statusRequests.push(data);
      for (const l of listeners[channel] ?? []) l(data);
    },
    on(channel: string, h: (data: unknown) => void) {
      (listeners[channel] ??= new Set()).add(h);
      return () => {
        listeners[channel]?.delete(h);
      };
    },
  };

  const pi: any = {
    on: (name: string, h: any) => {
      (handlers[name] ??= []).push(h);
    },
    events,
  };
  planDeleteGuard(pi);

  // Fake plannotator: answers status requests per scenario (silent = no
  // listener at all, i.e. plannotator absent/inactive).
  if (opts.phase && opts.phase !== "silent") {
    events.on("plannotator:request", (data: any) => {
      if (data?.action === "plan-mode" && data.payload?.mode === "status") {
        if (opts.respondPayload !== undefined)
          data.respond(opts.respondPayload);
        else if (opts.phase === "unavailable")
          data.respond({
            status: "unavailable",
            error: "Plannotator context is not ready yet.",
          });
        else data.respond({ status: "handled", result: { phase: opts.phase } });
      }
    });
  }

  const emitToolCall = (
    toolName: string,
    input: Record<string, unknown>,
  ): Promise<unknown> =>
    handlers["tool_call"][0](
      { type: "tool_call", toolCallId: "call-1", toolName, input },
      { cwd: CWD },
    );

  return { handlers, statusRequests, emitToolCall };
}

describe("plan-delete-guard extension", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("registers exactly one tool_call handler and nothing else", () => {
    const s = setup();
    // Meaningful registration pin: exactly one handler, on the one event
    // the guard reacts to (mirrors session-delete's structural test).
    expect(Object.keys(s.handlers).sort()).toEqual(["tool_call"]);
    expect(s.handlers.tool_call).toHaveLength(1);
  });

  describe("planning phase (plannotator answers status=planning)", () => {
    it("allows a relative .md path inside cwd (same rule as write/edit)", async () => {
      const s = setup({ phase: "planning" });
      await expect(
        s.emitToolCall("delete", { path: "plan-draft.md" }),
      ).resolves.toBeUndefined();
    });

    it("allows a .mdx path inside cwd", async () => {
      const s = setup({ phase: "planning" });
      await expect(
        s.emitToolCall("delete", { path: "notes.mdx" }),
      ).resolves.toBeUndefined();
    });

    it("allows a .md path in a cwd subdirectory", async () => {
      const s = setup({ phase: "planning" });
      await expect(
        s.emitToolCall("delete", { path: "plans/spec.md" }),
      ).resolves.toBeUndefined();
    });

    it("blocks a non-markdown path inside cwd", async () => {
      const s = setup({ phase: "planning" });
      const res = await s.emitToolCall("delete", { path: "scratch.ts" });
      expect(res).toEqual(
        expect.objectContaining({
          block: true,
          reason: expect.stringContaining("scratch.ts"),
        }),
      );
      expect((res as any).reason).toContain("markdown");
    });

    it("blocks a ../ traversal escape even when the extension is .md", async () => {
      const s = setup({ phase: "planning" });
      const res = await s.emitToolCall("delete", { path: "../outside.md" });
      expect(res).toEqual(
        expect.objectContaining({ block: true, reason: expect.any(String) }),
      );
    });

    it("blocks an absolute path outside cwd", async () => {
      const s = setup({ phase: "planning" });
      const res = await s.emitToolCall("delete", { path: "/etc/other.md" });
      expect(res).toEqual(
        expect.objectContaining({ block: true, reason: expect.any(String) }),
      );
    });

    it("honors the file_path alias like permission-gate's delete case", async () => {
      const s = setup({ phase: "planning" });
      const res = await s.emitToolCall("delete", { file_path: "scratch.ts" });
      expect(res).toEqual(
        expect.objectContaining({
          block: true,
          reason: expect.stringContaining("scratch.ts"),
        }),
      );
    });

    it("passes through when no path is present (session-delete rejects it)", async () => {
      const s = setup({ phase: "planning" });
      await expect(s.emitToolCall("delete", {})).resolves.toBeUndefined();
      // A pathless call has nothing to evaluate — no status query is wasted.
      expect(s.statusRequests).toHaveLength(0);
    });

    it("queries plannotator with the side-effect-free status protocol", async () => {
      const s = setup({ phase: "planning" });
      await s.emitToolCall("delete", { path: "plan.md" });
      expect(s.statusRequests).toHaveLength(1);
      expect(s.statusRequests[0]).toMatchObject({
        action: "plan-mode",
        payload: { mode: "status" },
      });
      expect(typeof s.statusRequests[0].respond).toBe("function");
    });
  });

  describe("other phases", () => {
    it("idle: a non-markdown delete passes (no planning gate)", async () => {
      const s = setup({ phase: "idle" });
      await expect(
        s.emitToolCall("delete", { path: "scratch.ts" }),
      ).resolves.toBeUndefined();
    });

    it("executing: a non-markdown delete passes (plannotator's write gate is planning-only)", async () => {
      const s = setup({ phase: "executing" });
      await expect(
        s.emitToolCall("delete", { path: "scratch.ts" }),
      ).resolves.toBeUndefined();
    });
  });

  describe("fail-open paths (no planning phase to police)", () => {
    it("plannotator unavailable (no active context) → passes without blocking", async () => {
      const s = setup({ phase: "unavailable" });
      await expect(
        s.emitToolCall("delete", { path: "scratch.ts" }),
      ).resolves.toBeUndefined();
    });

    it("plannotator absent (no listener answers) → times out and passes", async () => {
      vi.useFakeTimers();
      const s = setup({ phase: "silent" });
      const pending = s.emitToolCall("delete", { path: "scratch.ts" });
      // A status query with no listener must not stall the tool call:
      // the guard's bounded wait (250 ms) resolves fail-open.
      await vi.advanceTimersByTimeAsync(300);
      await expect(pending).resolves.toBeUndefined();
    });

    it("malformed respond payloads (null / missing status / missing phase) → fail open", async () => {
      for (const payload of [
        null,
        {},
        { status: "handled" },
        { status: "handled", result: {} },
        { status: "handled", result: { phase: "executing" } },
      ]) {
        const s = setup({ phase: "planning", respondPayload: payload });
        await expect(
          s.emitToolCall("delete", { path: "scratch.ts" }),
        ).resolves.toBeUndefined();
      }
    });

    it("undefined / non-string path input → passes (session-delete rejects the call)", async () => {
      const s = setup({ phase: "planning" });
      await expect(
        s.emitToolCall("delete", undefined as any),
      ).resolves.toBeUndefined();
      await expect(
        s.emitToolCall("delete", { path: 42 }),
      ).resolves.toBeUndefined();
      await expect(
        s.emitToolCall("delete", { path: { nested: true } }),
      ).resolves.toBeUndefined();
      expect(s.statusRequests).toHaveLength(0); // no wasted status queries
    });
  });

  it("does not touch non-delete tools (no status query, no block)", async () => {
    const s = setup({ phase: "planning" });
    await expect(
      s.emitToolCall("write", { path: "anything.ts" }),
    ).resolves.toBeUndefined();
    expect(s.statusRequests).toHaveLength(0);
  });
});
