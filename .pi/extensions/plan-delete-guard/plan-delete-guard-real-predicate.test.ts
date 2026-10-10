import { describe, it, expect } from "vitest";
import { PLANNOTATOR_REQUEST_CHANNEL } from "@plannotator/pi-extension/plannotator-events";
import planDeleteGuard from "./index.ts";

// ---------------------------------------------------------------------------
// NO vi.mock in this file: the guard's dynamic imports resolve to
// plannotator's REAL `plannotator-events` channel constant and REAL
// `isPlanWritePathAllowed` predicate. The sibling plan-delete-guard.test.ts
// mocks both (pinning the protocol + fail-open mechanics against a
// reimplementation of the rule); this file pins the guard against the real
// rule, so a plannotator upgrade that changes ALLOWED_PLAN_EXTENSIONS or
// the traversal logic is caught here instead of drifting silently.
//
// The fake plannotator answers the guard's status request on the REAL
// channel constant (imported above), exactly like the real extension does.
// ---------------------------------------------------------------------------

const CWD = "/workspace/project";

type Phase = "idle" | "planning" | "executing";

function setup(phase: Phase) {
  const handlers: Record<string, any[]> = {};
  const listeners: Record<string, Set<(data: unknown) => void>> = {};
  const events = {
    emit(channel: string, data: any) {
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
    on: (name: string, h: any) => (handlers[name] ??= []).push(h),
    events,
  };
  planDeleteGuard(pi);

  // Fake plannotator answering the side-effect-free status request.
  events.on(PLANNOTATOR_REQUEST_CHANNEL, (data: any) => {
    if (data?.action === "plan-mode" && data.payload?.mode === "status")
      data.respond({ status: "handled", result: { phase } });
  });

  const emitToolCall = (
    toolName: string,
    input: Record<string, unknown>,
  ): Promise<unknown> =>
    handlers["tool_call"][0](
      { type: "tool_call", toolCallId: "call-1", toolName, input },
      { cwd: CWD },
    );
  return { emitToolCall };
}

describe("plan-delete-guard with the REAL plannotator predicate", () => {
  it("blocks a non-markdown delete during planning (real isPlanWritePathAllowed)", async () => {
    const s = setup("planning");
    const res = await s.emitToolCall("delete", { path: "scratch.ts" });
    expect(res).toEqual(
      expect.objectContaining({ block: true, reason: expect.any(String) }),
    );
  });

  it("allows a .md delete inside cwd during planning (real predicate)", async () => {
    const s = setup("planning");
    await expect(
      s.emitToolCall("delete", { path: "plans/real-predicate.md" }),
    ).resolves.toBeUndefined();
  });

  it("allows a .mdx delete inside cwd during planning (real predicate)", async () => {
    const s = setup("planning");
    await expect(
      s.emitToolCall("delete", { path: "notes.mdx" }),
    ).resolves.toBeUndefined();
  });

  it("still blocks a ../ traversal .md during planning (real predicate)", async () => {
    const s = setup("planning");
    const res = await s.emitToolCall("delete", { path: "../outside.md" });
    expect(res).toEqual(
      expect.objectContaining({ block: true, reason: expect.any(String) }),
    );
  });

  it("does not gate in the idle phase (real predicate, other phase)", async () => {
    const s = setup("idle");
    await expect(
      s.emitToolCall("delete", { path: "scratch.ts" }),
    ).resolves.toBeUndefined();
  });
});
