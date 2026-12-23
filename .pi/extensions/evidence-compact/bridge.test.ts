import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  evidenceBucket,
  resetSessionStore,
  __getEvidenceBridgeState,
} from "../_shared/evidence-store.ts";
import evidenceCompact, {
  BRIDGE_REFRESH_COMPACTIONS,
  EVIDENCE_BRIDGE_CUSTOM_TYPE,
  formatEvidenceBridge,
} from "./index.ts";

// ---------------------------------------------------------------------------
// evidence-compact
//
// The old version of this file asserted against a COPY of the bridge string
// pasted into the test, so the shipped wording could drift freely and stay
// green. These tests import the real builder and the real handler, and cover
// the three defects the copy could never see:
//   * the line promised evidence "follows" and nothing followed;
//   * it arrived with no stated reason, looking like a random user message;
//   * it fired on every compaction through sendUserMessage, which always
//     triggers a turn — so the agent kept replying to its own notice.
// ---------------------------------------------------------------------------

const SID = `lc-evidence-bridge-${process.pid}`;

type Sent = {
  msg: { customType: string; content: string; display: boolean };
  opts: unknown;
};

function makePi(opts: { withSendMessage?: boolean } = {}) {
  const handlers: Record<string, Array<(...args: any[]) => any>> = {};
  const sent: Sent[] = [];
  const userSent: Array<{ text: string; opts: unknown }> = [];
  const renderers = new Map<string, (...args: any[]) => unknown>();
  const pi: any = {
    on: (event: string, handler: (...args: any[]) => any) => {
      (handlers[event] ??= []).push(handler);
    },
    registerMessageRenderer: (
      type: string,
      renderer: (...args: any[]) => unknown,
    ) => {
      renderers.set(type, renderer);
    },
    sendUserMessage: async (text: string, opts: unknown) => {
      userSent.push({ text, opts });
    },
  };
  if (opts.withSendMessage !== false) {
    pi.sendMessage = (msg: Sent["msg"], opts: unknown) => {
      sent.push({ msg, opts });
    };
  }
  return { pi, handlers, sent, userSent, renderers };
}

/** Context whose live session entries are `entries` (bridge presence probe). */
function makeCtx(entries: unknown[], notified: string[]) {
  return {
    ui: { notify: (msg: string) => void notified.push(msg) },
    sessionManager: {
      getEntries: () => entries,
      buildContextEntries: (e: unknown[]) => e,
    },
  } as any;
}

const BRIDGE_ENTRY = {
  id: "b1",
  type: "custom_message",
  customType: EVIDENCE_BRIDGE_CUSTOM_TYPE,
};
const PLAIN_ENTRY = { id: "m1", type: "message" };

function load() {
  const pi = makePi();
  evidenceCompact(pi.pi);
  return pi;
}

async function compact(
  pi: ReturnType<typeof makePi>,
  ctx: any,
  event: unknown = { reason: "threshold" },
) {
  for (const h of pi.handlers.session_compact) await h(event, ctx);
}

beforeEach(() => {
  process.env.LITTLE_CODER_SESSION_ID = SID;
  resetSessionStore(SID);
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  resetSessionStore(SID);
  delete process.env.LITTLE_CODER_SESSION_ID;
  const g = globalThis as Record<string, unknown>;
  delete g["__littleCoderEvidenceStore"];
  delete g["__littleCoderEvidenceBridgeState"];
});

describe("formatEvidenceBridge wording", () => {
  it("does not promise content that never follows", () => {
    const m = formatEvidenceBridge(4, "threshold");
    expect(m).not.toMatch(/follows\.?\]/);
    expect(m).toContain("Nothing follows this line");
    expect(m).toContain("not re-injected");
  });
  it("names its own cause, including the compaction trigger", () => {
    expect(formatEvidenceBridge(2, "threshold")).toContain(
      "Context was just compacted",
    );
    expect(formatEvidenceBridge(2, "threshold")).toContain(
      "Triggered by the context threshold",
    );
    expect(formatEvidenceBridge(2, "manual")).toContain(
      "Triggered by /compact",
    );
    expect(formatEvidenceBridge(2, "overflow")).toContain(
      "Triggered by context-overflow recovery",
    );
  });
  it("omits the trigger clause for an unknown or missing reason", () => {
    expect(formatEvidenceBridge(2, "mystery")).not.toContain("Triggered by");
    expect(formatEvidenceBridge(2)).not.toContain("Triggered by");
  });
  it("names both retrieval tools and asks for no reply", () => {
    const m = formatEvidenceBridge(1);
    expect(m).toContain("EvidenceList");
    expect(m).toContain("EvidenceGet");
    expect(m).toContain("No reply needed");
  });
  it("agrees in number and pronoun", () => {
    const one = formatEvidenceBridge(1);
    expect(one).toContain("1 evidence entry you saved earlier is kept");
    expect(one).toContain("Recall it with");
    const many = formatEvidenceBridge(5);
    expect(many).toContain("5 evidence entries you saved earlier are kept");
    expect(many).toContain("Recall them with");
  });
});

describe("session_compact bridge", () => {
  it("registers a renderer for its custom type", () => {
    const pi = load();
    expect(pi.renderers.has(EVIDENCE_BRIDGE_CUSTOM_TYPE)).toBe(true);
    const rendered: any = pi.renderers.get(EVIDENCE_BRIDGE_CUSTOM_TYPE)!(
      { content: "hello" },
      {},
      { fg: (_c: string, t: string) => t },
    );
    expect(rendered).toBeDefined();
    expect(
      pi.renderers.get(EVIDENCE_BRIDGE_CUSTOM_TYPE)!(
        { content: [{ type: "text", text: "x" }] as any },
        {},
        { fg: (_c: string, t: string) => t },
      ),
    ).toBeUndefined();
  });

  it("stays silent when nothing was ever stored", async () => {
    const pi = load();
    const notified: string[] = [];
    await compact(pi, makeCtx([PLAIN_ENTRY], notified));
    expect(pi.sent).toHaveLength(0);
    expect(pi.userSent).toHaveLength(0);
    expect(notified).toHaveLength(0);
  });

  it("delivers a custom message on nextTurn and never a turn-triggering user message", async () => {
    evidenceBucket().push({ id: "e1", source: "u", note: "n", snippet: "s" });
    const pi = load();
    const notified: string[] = [];
    await compact(pi, makeCtx([PLAIN_ENTRY], notified));

    expect(pi.sent).toHaveLength(1);
    expect(pi.sent[0].msg.customType).toBe(EVIDENCE_BRIDGE_CUSTOM_TYPE);
    expect(pi.sent[0].msg.display).toBe(true);
    expect(pi.sent[0].msg.content).toContain("1 evidence entry");
    // The defect that cost three unsolicited turns: sendUserMessage always
    // triggers a turn. nextTurn "does not interrupt or trigger anything".
    expect(pi.sent[0].opts).toEqual({ deliverAs: "nextTurn" });
    expect(pi.userSent).toHaveLength(0);
    expect(notified.join("\n")).toContain("1 evidence entry preserved");
    // State is the shared globalThis object, not module scope.
    expect(__getEvidenceBridgeState().get(SID)).toEqual({
      signature: "1:e1",
      at: Date.now(),
      compactionsSince: 0,
    });
  });

  it("does not repeat an unchanged set while its bridge is still in context", async () => {
    evidenceBucket().push({ id: "e1", source: "u", note: "n", snippet: "s" });
    const pi = load();
    const notified: string[] = [];
    const live = [PLAIN_ENTRY];
    await compact(pi, makeCtx(live, notified));
    expect(pi.sent).toHaveLength(1);

    // The bridge is now in the live context, as it would be after delivery.
    live.push(BRIDGE_ENTRY);
    for (let i = 0; i < 5; i++) await compact(pi, makeCtx(live, notified));
    expect(pi.sent).toHaveLength(1); // still one bridge, eight compactions later
    expect(notified.filter((n) => n.includes("not repeated"))).toHaveLength(5);
  });

  it("re-announces an unchanged set once every N compactions, not every one", async () => {
    // The blind path: the notice is not observable in the session entries and
    // the same-event window has passed, so only the count is left. Without it
    // this is the measured "8 bridges for 24 compactions" pattern; with it, a
    // long session gets one refresh per N compactions.
    evidenceBucket().push({ id: "e1", source: "u", note: "n", snippet: "s" });
    const pi = load();
    const notified: string[] = [];
    const noNotice = makeCtx([PLAIN_ENTRY], notified);
    await compact(pi, noNotice);
    expect(pi.sent).toHaveLength(1);

    vi.advanceTimersByTime(61_000);
    for (let i = 1; i < BRIDGE_REFRESH_COMPACTIONS; i++) {
      await compact(pi, noNotice);
      expect(pi.sent).toHaveLength(1);
      expect(__getEvidenceBridgeState().get(SID)?.compactionsSince).toBe(i);
    }
    await compact(pi, noNotice);
    expect(pi.sent).toHaveLength(2);
    expect(__getEvidenceBridgeState().get(SID)).toEqual({
      signature: "1:e1",
      at: Date.now(),
      compactionsSince: 0,
    });

    // The streak restarts at the refresh.
    vi.advanceTimersByTime(61_000);
    for (let i = 1; i < BRIDGE_REFRESH_COMPACTIONS; i++) {
      await compact(pi, noNotice);
      expect(pi.sent).toHaveLength(2);
    }
    await compact(pi, noNotice);
    expect(pi.sent).toHaveLength(3);
  });

  it("does not age while the notice is verifiably still in context", async () => {
    // The confident path: a persisted bridge inside the kept window means the
    // model still has it, so there is nothing to add — and the quiet streak is
    // not consumed, so the first refresh comes N blind compactions after the
    // notice actually disappears.
    evidenceBucket().push({ id: "e1", source: "u", note: "n", snippet: "s" });
    const pi = load();
    const notified: string[] = [];
    const live = [PLAIN_ENTRY, BRIDGE_ENTRY];
    await compact(pi, makeCtx(live, notified));
    expect(pi.sent).toHaveLength(1);

    vi.advanceTimersByTime(61_000);
    for (let i = 0; i < 10; i++) {
      await compact(pi, makeCtx(live, notified));
      expect(pi.sent).toHaveLength(1);
      expect(__getEvidenceBridgeState().get(SID)?.compactionsSince).toBe(0);
    }

    const gone = makeCtx([PLAIN_ENTRY], notified);
    for (let i = 1; i < BRIDGE_REFRESH_COMPACTIONS; i++) {
      await compact(pi, gone);
      expect(pi.sent).toHaveLength(1);
      expect(__getEvidenceBridgeState().get(SID)?.compactionsSince).toBe(i);
    }
    await compact(pi, gone);
    expect(pi.sent).toHaveLength(2);
  });

  it("does not repeat inside one compaction burst, even before the bridge lands", async () => {
    // Overflow recovery can compact twice in a second; the first notice is
    // still queued (so it is not in the entry list yet). Re-sending here is
    // exactly the 15:49:44 / 15:49:45 pair that cost two unsolicited turns.
    evidenceBucket().push({ id: "e1", source: "u", note: "n", snippet: "s" });
    const pi = load();
    const notified: string[] = [];
    await compact(pi, makeCtx([PLAIN_ENTRY], notified));
    await compact(pi, makeCtx([PLAIN_ENTRY], notified));
    expect(pi.sent).toHaveLength(1);
    expect(notified.filter((n) => n.includes("not repeated"))).toHaveLength(1);
  });

  it("re-announces when the entry set changed, bridge or no bridge", async () => {
    evidenceBucket().push({ id: "e1", source: "u", note: "n", snippet: "s" });
    const pi = load();
    const notified: string[] = [];
    const live = [PLAIN_ENTRY, BRIDGE_ENTRY];
    await compact(pi, makeCtx(live, notified));
    expect(pi.sent).toHaveLength(1);

    evidenceBucket().push({
      id: "e2",
      source: "u2",
      note: "n2",
      snippet: "s2",
    });
    await compact(pi, makeCtx(live, notified));
    expect(pi.sent).toHaveLength(2);
    expect(pi.sent[1].msg.content).toContain("2 evidence entries");
    expect(__getEvidenceBridgeState().get(SID)?.signature).toBe("2:e2");
  });

  it("treats an unreadable context as 'bridge still present' (no spam)", async () => {
    evidenceBucket().push({ id: "e1", source: "u", note: "n", snippet: "s" });
    const pi = load();
    const notified: string[] = [];
    const noSm = {
      ui: { notify: (m: string) => void notified.push(m) },
    } as any;
    await compact(pi, noSm);
    expect(pi.sent).toHaveLength(1);
    await compact(pi, noSm);
    expect(pi.sent).toHaveLength(1);
    // A throwing session manager behaves the same way.
    await compact(pi, {
      ui: { notify: (m: string) => void notified.push(m) },
      sessionManager: {
        getEntries: () => {
          throw new Error("boom");
        },
      },
    } as any);
    expect(pi.sent).toHaveLength(1);
  });

  it("announces again after a session reset clears the store and the state", async () => {
    evidenceBucket().push({ id: "e1", source: "u", note: "n", snippet: "s" });
    const pi = load();
    const notified: string[] = [];
    const live = [PLAIN_ENTRY, BRIDGE_ENTRY];
    await compact(pi, makeCtx(live, notified));
    expect(pi.sent).toHaveLength(1);

    resetSessionStore(SID);
    await compact(pi, makeCtx(live, notified));
    expect(pi.sent).toHaveLength(1); // store empty → nothing to announce

    evidenceBucket().push({ id: "e7", source: "u", note: "n", snippet: "s" });
    await compact(pi, makeCtx(live, notified));
    expect(pi.sent).toHaveLength(2);
    expect(pi.sent[1].msg.content).toContain("1 evidence entry");
  });

  it("keeps another session's announcement from silencing this one", async () => {
    const other = "lc-evidence-bridge-other";
    resetSessionStore(other);
    __getEvidenceBridgeState().set(other, {
      signature: "1:e1",
      at: Date.now(),
      compactionsSince: 0,
    });
    evidenceBucket().push({ id: "e1", source: "u", note: "n", snippet: "s" });

    const pi = load();
    const notified: string[] = [];
    await compact(pi, makeCtx([PLAIN_ENTRY], notified));
    expect(pi.sent).toHaveLength(1);
    resetSessionStore(other);
  });

  it("a duplicate extension instance cannot double-announce the same set", async () => {
    // pi can end up with two handlers for one event (reload / duplicate load).
    // The globalThis signature is what keeps that from doubling every notice.
    evidenceBucket().push({ id: "e1", source: "u", note: "n", snippet: "s" });
    const shared = makePi();
    evidenceCompact(shared.pi);
    evidenceCompact(shared.pi); // second registration, same event
    expect(shared.handlers.session_compact).toHaveLength(2);

    const notified: string[] = [];
    await compact(shared, makeCtx([PLAIN_ENTRY], notified));
    expect(shared.sent).toHaveLength(1);
  });

  it("falls back to sendUserMessage only when sendMessage is unavailable", async () => {
    evidenceBucket().push({ id: "e1", source: "u", note: "n", snippet: "s" });
    const pi = makePi({ withSendMessage: false });
    evidenceCompact(pi.pi);
    const notified: string[] = [];
    await compact(pi, makeCtx([PLAIN_ENTRY], notified));
    expect(pi.sent).toHaveLength(0);
    expect(pi.userSent).toHaveLength(1);
    expect(pi.userSent[0].opts).toEqual({ deliverAs: "followUp" });
    expect(pi.userSent[0].text).toContain("evidence bridge");
  });

  it("surfaces a delivery failure as a warning without rejecting", async () => {
    evidenceBucket().push({ id: "e1", source: "u", note: "n", snippet: "s" });
    const pi = makePi();
    pi.pi.sendMessage = () => {
      throw new Error("runtime replaced");
    };
    evidenceCompact(pi.pi);
    const notified: string[] = [];
    await compact(pi, makeCtx([PLAIN_ENTRY], notified));
    expect(pi.sent).toHaveLength(0);
    expect(notified.join("\n")).toContain("bridge notification failed");
    expect(notified.join("\n")).toContain("runtime replaced");
    expect(notified.join("\n")).toContain("evidence is still preserved");
    // The failed attempt did not consume the announcement: next compaction retries.
    pi.pi.sendMessage = (msg: Sent["msg"], opts: unknown) =>
      pi.sent.push({ msg, opts });
    await compact(pi, makeCtx([PLAIN_ENTRY], notified));
    expect(pi.sent).toHaveLength(1);
  });

  it("never throws when ctx is entirely absent", async () => {
    evidenceBucket().push({ id: "e1", source: "u", note: "n", snippet: "s" });
    const pi = load();
    await compact(pi, undefined as any);
    expect(pi.sent).toHaveLength(1);
  });
});
