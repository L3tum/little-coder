import { describe, it, expect } from "vitest";
import {
  buildContextEntries,
  convertToLlm,
  sessionEntryToContextMessages,
} from "@earendil-works/pi-coding-agent";
import { EVIDENCE_BRIDGE_CUSTOM_TYPE, formatEvidenceBridge } from "./index.ts";

// ---------------------------------------------------------------------------
// The upstream contracts this extension's delivery choice rests on.
//
// The bridge used to go out through sendUserMessage, which ALWAYS triggers a
// turn: the notice woke the agent, and it answered its own notice. It now goes
// out as a `nextTurn` custom message, which per pi's AgentSession is pushed
// onto _pendingNextTurnMessages (no prompt, no turn) and injected into the
// payload of the user's next real prompt.
//
// That switch is only safe if the message still reaches the MODEL, and the
// de-duplication is only correct if "is my notice still in context?" can be
// answered the same way pi answers it. Both are upstream behaviour, so both
// are asserted against upstream's own exported functions here rather than
// against a re-implementation that would stay green after upstream changed.
// ---------------------------------------------------------------------------

const ts = "2026-01-01T00:00:00.000Z";
const bridgeText = formatEvidenceBridge(4, "threshold");

const customMessageEntry = {
  id: "b1",
  parentId: "m1",
  timestamp: ts,
  type: "custom_message",
  customType: EVIDENCE_BRIDGE_CUSTOM_TYPE,
  display: true,
  content: bridgeText,
} as any;

const msgEntry = (id: string, parentId: string | null, text: string) =>
  ({
    id,
    parentId,
    timestamp: ts,
    type: "message",
    message: { role: "user", content: [{ type: "text", text }], timestamp: ts },
  }) as any;

describe("pi contract: a custom message reaches the model", () => {
  it("projected entry -> agent message -> LLM user message with the bridge text", () => {
    const [agentMessage] = sessionEntryToContextMessages(customMessageEntry);
    expect((agentMessage as any).role).toBe("custom");
    expect((agentMessage as any).customType).toBe(EVIDENCE_BRIDGE_CUSTOM_TYPE);

    const [llmMessage] = convertToLlm([agentMessage as any]) as any[];
    expect(llmMessage.role).toBe("user");
    expect(llmMessage.content).toEqual([{ type: "text", text: bridgeText }]);
  });

  it("a role-custom message converts the same way from agent state", () => {
    // What AgentSession pushes for a nextTurn send (_pendingNextTurnMessages →
    // the next prompt's payload), converted directly.
    const [llmMessage] = convertToLlm([
      {
        role: "custom",
        customType: EVIDENCE_BRIDGE_CUSTOM_TYPE,
        content: bridgeText,
        display: true,
        timestamp: Date.parse(ts),
      },
    ] as any) as any[];
    expect(llmMessage.role).toBe("user");
    expect(llmMessage.content[0].text).toContain("Nothing follows this line");
    expect(llmMessage.content[0].text).toContain("EvidenceList");
  });
});

describe("pi contract: whether the bridge is still in the live context", () => {
  it("keeps the bridge inside the kept window and drops it outside it", () => {
    // Chain: e1 (old) -> e2 -> e3 (bridge) -> e4 -> e5, then compactions whose
    // kept windows start before / after the bridge.
    const entries = [
      msgEntry("e1", null, "oldest turn"),
      msgEntry("e2", "e1", "kept turn"),
      { ...customMessageEntry, id: "e3", parentId: "e2" },
      msgEntry("e4", "e3", "after the bridge"),
      msgEntry("e5", "e4", "newest turn"),
    ];
    const compaction = {
      id: "c1",
      parentId: "e5",
      timestamp: ts,
      type: "compaction",
      summary: "S",
      tokensBefore: 100,
    } as any;

    // Window starts before the bridge → still in context → must not repeat.
    const inside = buildContextEntries([
      ...entries,
      { ...compaction, firstKeptEntryId: "e2" } as any,
    ]);
    expect(inside.map((e) => e.id)).toContain("e3");

    // A later compaction whose window starts after the bridge → the notice is
    // gone from context, so a refresh is informative again.
    const outside = buildContextEntries([
      ...entries,
      { ...compaction, firstKeptEntryId: "e2" } as any,
      { ...compaction, id: "c2", firstKeptEntryId: "e4" } as any,
    ]);
    expect(outside.map((e) => e.id)).not.toContain("e3");
    expect(outside.map((e) => e.id)).toContain("e4");
  });

  it("a plain custom ENTRY (not custom_message) never appears as context", () => {
    // Contrast case: this is why the bridge is a custom MESSAGE. Display/state
    // entries of type "custom" are ignored by context building, so they could
    // not carry the notice to the model at all.
    const plain = {
      id: "x1",
      parentId: null,
      timestamp: ts,
      type: "custom",
      customType: EVIDENCE_BRIDGE_CUSTOM_TYPE,
      data: { anything: true },
    } as any;
    expect(sessionEntryToContextMessages(plain)).toEqual([]);
  });
});
