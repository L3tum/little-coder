import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

// Extension-level tests for loop-guard:
// - tier 1 (first confirmation) steers a correction, tier 2 aborts
// - p=1 and p=2 rhythms both escalate; paraphrased thinking still fires
// - different arguments never fire (the key false-positive guard)
// - no re-fire after abort; stop-reason turns clear state
// - session_start / session_compact / before_agent_start all reset
// - little_coder.loop_detection (strict boolean, trust-gated project scope,
//   fail-open) gates both tiers
// - the loop_guard_abort reason line is written to stdout ONLY in subagent
//   children (LITTLE_CODER_SUBAGENT=1), before ctx.abort()

describe("loop-guard extension behavior", () => {
  let extension: (pi: any) => void;
  let pi: any;
  let handlers: Map<string, any[]>;
  let sendUserMessage: ReturnType<typeof vi.fn>;

  // Hermetic settings env: fresh per-TEST scratch dirs so the resolver never
  // reads the developer's real settings (and a trust.json written by one
  // test cannot leak into a later test's trust decision).
  let agentDir: string;
  let pkgRoot: string;
  let cwd: string;
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  const prevPkgRoot = process.env.LITTLE_CODER_PKG_ROOT;

  /** One assistant step as a turn_end event (pi's content-block format). */
  function stepEvent(
    opts: {
      thinking?: string;
      redacted?: boolean;
      calls?: Array<{ name: string; args?: Record<string, unknown> }>;
      text?: string;
      stopReason?: string;
    } = {},
  ) {
    const content: any[] = [];
    if (opts.thinking !== undefined) {
      content.push({
        type: "thinking",
        thinking: opts.thinking,
        ...(opts.redacted ? { redacted: true } : {}),
      });
    }
    if (opts.text !== undefined)
      content.push({ type: "text", text: opts.text });
    for (const c of opts.calls ?? []) {
      content.push({
        type: "toolCall",
        id: "1",
        name: c.name,
        arguments: c.args ?? {},
      });
    }
    return {
      turnIndex: 1,
      message: {
        role: "assistant",
        stopReason: opts.stopReason ?? "toolUse",
        content,
      },
      toolResults: [],
    };
  }

  /** ctx shaped like pi's ExtensionContext: ui.notify + abort + sessionManager. */
  function makeCtx(cwdOverride?: string) {
    return {
      ui: { notify: vi.fn() },
      abort: vi.fn(),
      sessionManager: { getCwd: () => cwdOverride ?? cwd },
    };
  }

  const stepA = (paraphrase = false) =>
    stepEvent({
      thinking: paraphrase ? "Let me check that file" : "Let me check the file",
      calls: [{ name: "read", args: { path: "a" } }],
    });
  const stepB = (paraphrase = false) =>
    stepEvent({
      thinking: paraphrase
        ? "Now let me write that fix"
        : "Now let me write the fix",
      calls: [{ name: "write", args: { path: "b" } }],
    });

  async function fire(
    turnEnd: (e: any, ctx: any) => Promise<void>,
    event: any,
  ) {
    const ctx = makeCtx();
    await turnEnd(event, ctx);
    return ctx;
  }

  beforeEach(async () => {
    agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "lg-agent-"));
    pkgRoot = fs.mkdtempSync(path.join(os.tmpdir(), "lg-pkg-"));
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), "lg-cwd-"));
    process.env.PI_CODING_AGENT_DIR = agentDir;
    process.env.LITTLE_CODER_PKG_ROOT = pkgRoot;
    delete process.env.LITTLE_CODER_SUBAGENT;

    vi.resetModules();
    handlers = new Map();
    sendUserMessage = vi.fn();
    pi = {
      on: vi.fn((event: string, handler: any) => {
        handlers.set(event, [...(handlers.get(event) ?? []), handler]);
      }),
      sendUserMessage,
    };
    const mod = await import("./index.js");
    extension = mod.default;
  });

  afterEach(() => {
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    if (prevPkgRoot === undefined) delete process.env.LITTLE_CODER_PKG_ROOT;
    else process.env.LITTLE_CODER_PKG_ROOT = prevPkgRoot;
    delete process.env.LITTLE_CODER_SUBAGENT;
    fs.rmSync(agentDir, { recursive: true, force: true });
    fs.rmSync(pkgRoot, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  it("registers handlers for its events", () => {
    extension(pi);

    expect(pi.on).toHaveBeenCalledWith("session_start", expect.any(Function));
    expect(pi.on).toHaveBeenCalledWith("session_compact", expect.any(Function));
    expect(pi.on).toHaveBeenCalledWith(
      "before_agent_start",
      expect.any(Function),
    );
    expect(pi.on).toHaveBeenCalledWith("turn_end", expect.any(Function));
  });

  it("tier 1: a confirmed p=1 loop (paraphrased thinking) steers, does not abort", async () => {
    extension(pi);
    const turnEnd = handlers.get("turn_end")![0];

    await fire(turnEnd, stepA());
    expect(sendUserMessage).not.toHaveBeenCalled();

    const ctx = await fire(turnEnd, stepA(true));
    expect(sendUserMessage).toHaveBeenCalledTimes(1);
    expect(sendUserMessage.mock.calls[0][0]).toContain("STOP:");
    expect(sendUserMessage.mock.calls[0][0]).toContain("Change approach");
    expect(sendUserMessage.mock.calls[0][1]).toEqual({ deliverAs: "steer" });
    expect(ctx.abort).not.toHaveBeenCalled();
    // The intervention line surfaces the harness decision.
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("harness intervention:"),
      "info",
    );
  });

  it("falls back to an exact call rhythm when thinking is completely reworded", async () => {
    extension(pi);
    const turnEnd = handlers.get("turn_end")![0];
    const repeatedCall = (thinking: string) =>
      stepEvent({
        thinking,
        calls: [{ name: "read", args: { path: "a" } }],
      });

    await fire(
      turnEnd,
      repeatedCall(
        "Let me inspect the first file before editing anything else",
      ),
    );
    const ctx = await fire(
      turnEnd,
      repeatedCall(
        "A completely different explanation with no useful similarity whatsoever",
      ),
    );

    expect(sendUserMessage).toHaveBeenCalledTimes(1);
    expect(sendUserMessage.mock.calls[0][0]).toContain("STOP:");
    expect(ctx.abort).not.toHaveBeenCalled();
  });

  it("detects repeated same-offset reads in a child and preserves them across compaction", async () => {
    process.env.LITTLE_CODER_SUBAGENT = "1";
    extension(pi);
    const turnEnd = handlers.get("turn_end")![0];
    const readAt = (limit: number) =>
      stepEvent({
        thinking: `inspect the same chunk with limit ${limit}`,
        calls: [{ name: "read", args: { path: "a", offset: 1, limit } }],
      });

    for (const limit of [100, 130, 160]) {
      await fire(turnEnd, readAt(limit));
    }
    expect(sendUserMessage).not.toHaveBeenCalled();

    // Child compaction must not erase the three-read evidence window.
    await handlers.get("session_compact")![0]({ type: "session_compact" });
    const ctx = await fire(turnEnd, readAt(190));
    expect(sendUserMessage).toHaveBeenCalledTimes(1);
    expect(sendUserMessage.mock.calls[0][0]).toContain(
      "same file at the same offset",
    );
    expect(ctx.abort).not.toHaveBeenCalled();

    // Other calls may separate two reads; they must not discard the pending
    // confirmation while the read evidence is still inside its window.
    const cleanCtx = await fire(
      turnEnd,
      stepEvent({
        thinking: "inspect a different file instead",
        calls: [{ name: "grep", args: { pattern: "unique-next-step" } }],
      }),
    );
    expect(cleanCtx.abort).not.toHaveBeenCalled();

    const writeSpy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation(() => true);
    const ctx2 = await fire(turnEnd, readAt(220));
    expect(ctx2.abort).toHaveBeenCalledTimes(1);
    writeSpy.mockRestore();
  });

  it("parent compaction clears repeated-read evidence", async () => {
    extension(pi);
    const turnEnd = handlers.get("turn_end")![0];
    const readAt = (limit: number) =>
      stepEvent({
        thinking: `inspect the same chunk with limit ${limit}`,
        calls: [{ name: "read", args: { path: "a", offset: 1, limit } }],
      });
    for (const limit of [100, 130, 160]) {
      await fire(turnEnd, readAt(limit));
    }
    await handlers.get("session_compact")![0]({ type: "session_compact" });
    await fire(turnEnd, readAt(190));
    expect(sendUserMessage).not.toHaveBeenCalled();
  });

  it("does not fire for ordinary forward read pagination", async () => {
    process.env.LITTLE_CODER_SUBAGENT = "1";
    extension(pi);
    const turnEnd = handlers.get("turn_end")![0];
    for (const offset of [1, 101, 201, 301]) {
      await fire(
        turnEnd,
        stepEvent({
          thinking: `read the next chunk at ${offset}`,
          calls: [{ name: "read", args: { path: "a", offset, limit: 100 } }],
        }),
      );
    }
    expect(sendUserMessage).not.toHaveBeenCalled();
  });

  it("tier 2: still looping after the nudge aborts — and does not re-fire", async () => {
    process.env.LITTLE_CODER_SUBAGENT = "1";
    const order: string[] = [];
    const writeSpy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation((chunk: unknown) => {
        if (String(chunk).includes("loop_guard_abort")) order.push("write");
        return true;
      });

    extension(pi);
    const turnEnd = handlers.get("turn_end")![0];

    await fire(turnEnd, stepA());
    await fire(turnEnd, stepA(true)); // confirmation 1 → steer
    expect(sendUserMessage).toHaveBeenCalledTimes(1);
    expect(order).toEqual([]);

    const ctx = makeCtx();
    ctx.abort.mockImplementation(() => {
      order.push("abort");
    });
    await turnEnd(stepA(), ctx); // confirmation 2 → abort
    expect(ctx.abort).toHaveBeenCalledTimes(1);
    // The reason line was written to stdout synchronously BEFORE the abort.
    expect(order).toEqual(["write", "abort"]);
    const stdoutText = writeSpy.mock.calls.map((c) => String(c[0])).join("");
    const line = stdoutText.trim().split("\n").pop() ?? "";
    const parsed = JSON.parse(line);
    expect(parsed.type).toBe("loop_guard_abort");
    expect(parsed.reason).toContain("loop detected");
    expect(parsed.reason).toContain("period-1");

    // No re-fire after abort (even after the aborted turn clears the window).
    await fire(turnEnd, {
      ...stepA(),
      message: { ...stepA().message, stopReason: "aborted" },
    });
    const ctx3 = await fire(turnEnd, stepA());
    expect(ctx3.abort).not.toHaveBeenCalled();
    expect(sendUserMessage).toHaveBeenCalledTimes(1); // still only tier 1
    writeSpy.mockRestore();
  });

  it("p=2: an A-B-A-B rhythm escalates steer → abort", async () => {
    extension(pi);
    const turnEnd = handlers.get("turn_end")![0];

    await fire(turnEnd, stepA());
    await fire(turnEnd, stepB());
    await fire(turnEnd, stepA(true));
    const ctx4 = await fire(turnEnd, stepB(true)); // A-B-A′-B′ → steer
    expect(sendUserMessage).toHaveBeenCalledTimes(1);
    expect(sendUserMessage.mock.calls[0][0]).toContain("A, B, A, B");
    expect(ctx4.abort).not.toHaveBeenCalled();

    // The model keeps the same rhythm (the nudge failed): B again — the
    // window is now [B, A′, B′, B″] → p=1 (B′ vs B″) → confirmation 2 → abort.
    const ctx5 = await fire(turnEnd, stepB(true));
    expect(ctx5.abort).toHaveBeenCalledTimes(1);
  });

  it("different arguments never fire, even with similar thinking", async () => {
    extension(pi);
    const turnEnd = handlers.get("turn_end")![0];

    await fire(turnEnd, stepA());
    // Same thinking, different arguments — a legit retry, not a loop.
    await fire(
      turnEnd,
      stepEvent({
        thinking: "Let me check that file",
        calls: [{ name: "read", args: { path: "b" } }],
      }),
    );
    expect(sendUserMessage).not.toHaveBeenCalled();

    // The loop still fires once the SAME step genuinely repeats:
    // window [A, A′(different args), A, A] — the final pair matches (p=1).
    await fire(turnEnd, stepA());
    expect(sendUserMessage).not.toHaveBeenCalled();
    await fire(turnEnd, stepA(true));
    expect(sendUserMessage).toHaveBeenCalledTimes(1);
  });

  it("a nudge the model obeys resets confirmations — a later repeat steers again, no false abort", async () => {
    extension(pi);
    const turnEnd = handlers.get("turn_end")![0];

    await fire(turnEnd, stepA());
    await fire(turnEnd, stepA(true)); // confirmation 1 → steer (nudge)
    expect(sendUserMessage).toHaveBeenCalledTimes(1);

    // The model obeys: a genuinely different step breaks the rhythm and
    // must reset the confirmation streak.
    await fire(
      turnEnd,
      stepEvent({
        thinking: "Okay, let me try the other approach instead",
        calls: [{ name: "bash", args: { command: "ls other-dir" } }],
      }),
    );

    // Later, the same A step repeats twice — a NEW first confirmation:
    // must steer again, NOT abort (if the clean step had not reset
    // confirmations, this pair would be confirmation 2 → abort).
    await fire(turnEnd, stepA());
    const ctx = await fire(turnEnd, stepA(true));
    expect(sendUserMessage).toHaveBeenCalledTimes(2);
    expect(ctx.abort).not.toHaveBeenCalled();
  });

  it("stop-reason turns (aborted / length / error) clear window + confirmations", async () => {
    for (const stopReason of ["aborted", "length", "error"]) {
      // Fresh extension state per iteration (the rolling state is
      // module-scoped; vi.resetModules + re-import is the isolation seam).
      vi.resetModules();
      handlers = new Map();
      sendUserMessage = vi.fn();
      pi = {
        on: vi.fn((event: string, handler: any) => {
          handlers.set(event, [...(handlers.get(event) ?? []), handler]);
        }),
        sendUserMessage,
      };
      const mod = await import("./index.js");
      (mod.default as (pi: any) => void)(pi);
      const turnEnd = handlers.get("turn_end")![0];

      await fire(turnEnd, stepA());
      await fire(turnEnd, stepA(true)); // confirmation 1 → steer
      expect(sendUserMessage).toHaveBeenCalledTimes(1);

      // The interrupted turn wipes the window AND the confirmation count.
      await fire(turnEnd, stepEvent({ thinking: "partial", stopReason }));

      // A fresh A-A pair is confirmation 1 AGAIN (steer, not abort):
      // if the interrupted turn had not cleared state, this second pair
      // would have been confirmations=2 → abort.
      await fire(turnEnd, stepA());
      const ctx = await fire(turnEnd, stepA(true));
      expect(sendUserMessage).toHaveBeenCalledTimes(2);
      expect(ctx.abort).not.toHaveBeenCalled();
    }
  });

  it("session_start, session_compact and before_agent_start all reset state", async () => {
    for (const resetEvent of [
      "session_start",
      "session_compact",
      "before_agent_start",
    ]) {
      // Fresh extension instance per iteration (module state is module-scoped).
      vi.resetModules();
      handlers = new Map();
      sendUserMessage = vi.fn();
      pi = {
        on: vi.fn((event: string, handler: any) => {
          handlers.set(event, [...(handlers.get(event) ?? []), handler]);
        }),
        sendUserMessage,
      };
      const mod = await import("./index.js");
      (mod.default as (pi: any) => void)(pi);
      const turnEndHandler = handlers.get("turn_end")![0];

      await fire(turnEndHandler, stepA());
      await fire(turnEndHandler, stepA(true)); // confirmation 1 → steer
      expect(sendUserMessage).toHaveBeenCalledTimes(1);

      // The reset point wipes window + confirmations → the loop re-detects
      // from scratch instead of instantly re-aborting.
      await handlers.get(resetEvent)![0]({ type: resetEvent });
      await fire(turnEndHandler, stepA());
      await fire(turnEndHandler, stepA(true)); // fresh confirmation 1 → steer
      expect(sendUserMessage).toHaveBeenCalledTimes(2);
    }
  });

  it("a throwing sendUserMessage (stale ctx) is logged, and tier 2 still aborts", async () => {
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    sendUserMessage.mockImplementation(() => {
      throw new Error("stale ctx");
    });

    extension(pi);
    const turnEnd = handlers.get("turn_end")![0];

    await fire(turnEnd, stepA());
    const ctx = await fire(turnEnd, stepA(true)); // steer attempt throws
    expect(consoleError).toHaveBeenCalledWith(
      expect.stringContaining("loop-guard: steer failed"),
    );
    expect(ctx.abort).not.toHaveBeenCalled(); // the throw must not skip tier 2
    const ctx2 = await fire(turnEnd, stepA()); // confirmation 2 → abort
    expect(ctx2.abort).toHaveBeenCalledTimes(1);
  });

  it("little_coder.loop_detection: false (pkg scope) disables both tiers", async () => {
    fs.mkdirSync(path.join(pkgRoot, ".pi"), { recursive: true });
    fs.writeFileSync(
      path.join(pkgRoot, ".pi", "settings.json"),
      JSON.stringify({ little_coder: { loop_detection: false } }),
    );

    extension(pi);
    const turnEnd = handlers.get("turn_end")![0];

    await fire(turnEnd, stepA());
    const ctx = await fire(turnEnd, stepA(true));
    expect(sendUserMessage).not.toHaveBeenCalled();
    expect(ctx.abort).not.toHaveBeenCalled();
  });

  it("a NON-boolean loop_detection (string 'false') does NOT disable detection", async () => {
    fs.mkdirSync(path.join(pkgRoot, ".pi"), { recursive: true });
    fs.writeFileSync(
      path.join(pkgRoot, ".pi", "settings.json"),
      JSON.stringify({ little_coder: { loop_detection: "false" } }),
    );

    extension(pi);
    const turnEnd = handlers.get("turn_end")![0];

    await fire(turnEnd, stepA());
    await fire(turnEnd, stepA(true));
    expect(sendUserMessage).toHaveBeenCalledTimes(1);
  });

  it("project-scope loop_detection: false is ignored for an UNTRUSTED repo (fail-closed)", async () => {
    fs.mkdirSync(path.join(cwd, ".pi"), { recursive: true });
    fs.writeFileSync(
      path.join(cwd, ".pi", "settings.json"),
      JSON.stringify({ little_coder: { loop_detection: false } }),
    );
    // No trust.json in agentDir → untrusted → the project scope is ignored.

    extension(pi);
    const turnEnd = handlers.get("turn_end")![0];

    await fire(turnEnd, stepA());
    await fire(turnEnd, stepA(true));
    expect(sendUserMessage).toHaveBeenCalledTimes(1);
  });

  it("project-scope loop_detection: false disables detection for a TRUSTED repo", async () => {
    fs.mkdirSync(path.join(cwd, ".pi"), { recursive: true });
    fs.writeFileSync(
      path.join(cwd, ".pi", "settings.json"),
      JSON.stringify({ little_coder: { loop_detection: false } }),
    );
    // Grant trust for this cwd (pi-exact: <agentDir>/trust.json).
    fs.writeFileSync(
      path.join(agentDir, "trust.json"),
      JSON.stringify({ [fs.realpathSync(cwd)]: true }),
    );

    extension(pi);
    const turnEnd = handlers.get("turn_end")![0];

    await fire(turnEnd, stepA());
    const ctx = await fire(turnEnd, stepA(true));
    expect(sendUserMessage).not.toHaveBeenCalled();
    expect(ctx.abort).not.toHaveBeenCalled();
  });

  it("settings read failure fails OPEN to ON (loud once)", async () => {
    vi.doMock("../_shared/little-coder-settings.mjs", () => ({
      resolveLittleCoderSettings: () => {
        throw new Error("simulated settings read failure");
      },
      resolveKey: () => undefined,
    }));
    vi.resetModules();
    handlers = new Map();
    sendUserMessage = vi.fn();
    pi = {
      on: vi.fn((event: string, handler: any) => {
        handlers.set(event, [...(handlers.get(event) ?? []), handler]);
      }),
      sendUserMessage,
    };
    const mod = await import("./index.js");
    (mod.default as (pi: any) => void)(pi);
    const turnEnd = handlers.get("turn_end")![0];

    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});

    await fire(turnEnd, stepA());
    await fire(turnEnd, stepA(true));
    // Detection stayed ON despite the settings failure…
    expect(sendUserMessage).toHaveBeenCalledTimes(1);
    // …and the failure was surfaced once.
    expect(consoleError).toHaveBeenCalledTimes(1);
    expect(consoleError).toHaveBeenCalledWith(
      expect.stringContaining("loop detection stays ON"),
    );
  });

  it("a turn_end without a message is a no-op (no throw, no state reset)", async () => {
    extension(pi);
    const turnEnd = handlers.get("turn_end")![0];

    await fire(turnEnd, stepA());
    await fire(turnEnd, stepA(true)); // 1st confirmation → tier 1 steer
    expect(sendUserMessage).toHaveBeenCalledTimes(1);

    // Malformed event (no message): must be a silent no-op — and must NOT
    // reset the pending confirmation streak, so the next repeated step
    // still escalates to tier 2.
    await fire(turnEnd, { turnIndex: 2, toolResults: [] });
    expect(sendUserMessage).toHaveBeenCalledTimes(1);

    const ctx = await fire(turnEnd, stepA());
    expect(ctx.abort).toHaveBeenCalledTimes(1);
  });

  it("no cwd on the ctx: project opt-out ignored, detection stays ON", async () => {
    // A session without a working directory (no sessionManager, or a
    // getCwd() returning undefined) takes the untrusted path in
    // isLoopDetectionEnabled: the project-scope value is absent either way,
    // so the opt-out below must not disable the safety net — and the
    // undefined-cwd settings read must not throw.
    fs.mkdirSync(path.join(cwd, ".pi"), { recursive: true });
    fs.writeFileSync(
      path.join(cwd, ".pi", "settings.json"),
      JSON.stringify({ little_coder: { loop_detection: false } }),
    );

    extension(pi);
    const turnEnd = handlers.get("turn_end")![0];
    const bareCtx = { ui: { notify: vi.fn() }, abort: vi.fn() };

    await turnEnd(stepA(), bareCtx);
    await turnEnd(stepA(true), bareCtx);
    expect(sendUserMessage).toHaveBeenCalledTimes(1);
  });

  it("the reason line is written ONLY in subagent children (LITTLE_CODER_SUBAGENT=1)", async () => {
    // Main session (no marker): abort without the stdout line.
    {
      const writeSpy = vi
        .spyOn(process.stdout, "write")
        .mockImplementation(() => true);
      extension(pi);
      const turnEnd = handlers.get("turn_end")![0];

      await fire(turnEnd, stepA());
      await fire(turnEnd, stepA(true));
      const ctx = await fire(turnEnd, stepA());
      expect(ctx.abort).toHaveBeenCalledTimes(1);
      const stdoutText = writeSpy.mock.calls.map((c) => String(c[0])).join("");
      expect(stdoutText).not.toContain("loop_guard_abort");
      writeSpy.mockRestore();
    }

    // Child (marker set): the line IS written (pinned by the tier-2 test).
    process.env.LITTLE_CODER_SUBAGENT = "1";
    const writeSpy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation(() => true);
    vi.resetModules();
    handlers = new Map();
    sendUserMessage = vi.fn();
    pi = {
      on: vi.fn((event: string, handler: any) => {
        handlers.set(event, [...(handlers.get(event) ?? []), handler]);
      }),
      sendUserMessage,
    };
    const mod = await import("./index.js");
    (mod.default as (pi: any) => void)(pi);
    const turnEnd = handlers.get("turn_end")![0];

    await fire(turnEnd, stepA());
    await fire(turnEnd, stepA(true));
    const ctx = await fire(turnEnd, stepA());
    expect(ctx.abort).toHaveBeenCalledTimes(1);
    const stdoutText = writeSpy.mock.calls.map((c) => String(c[0])).join("");
    expect(stdoutText).toContain('"type":"loop_guard_abort"');
    writeSpy.mockRestore();
  });
});
