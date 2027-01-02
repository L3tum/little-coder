import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import {
  evidenceBridgeSignature,
  getEvidenceEntries,
  getLastEvidenceBridgeAnnouncement,
  setLastEvidenceBridgeAnnouncement,
} from "../_shared/evidence-store.ts";

// Port of compaction.py's Evidence-preservation contract.
//
// In the Python version, Evidence entries lived as tool-result content
// inside the message array, so compaction had to explicitly skip them
// (via _PRESERVE_TOOL_NAMES) and re-emit them with a bridge message. The
// TypeScript port stores Evidence out-of-band in the shared leaf store
// (_shared/evidence-store.ts, globalThis-backed), so it survives message-
// array compaction automatically — and so this extension actually SEES
// the entries: importing evidence/index.ts here used to hand this jiti
// module instance its own private (empty) copy of the store, silently
// no-op'ing the bridge. See _shared/evidence-store.ts.
//
// WHAT THIS EXTENSION PROMISES, and the three ways it used to break it:
//
//  1. It used to read "[Preserved evidence from earlier in the conversation
//     follows.]" and then deliver nothing — the entries are out-of-band, so
//     nothing ever "follows". The line now says plainly that nothing follows
//     and how to fetch the entries.
//  2. It used to arrive with no reason attached, mid-session, looking like a
//     random user message. It now names its cause (a compaction, and which
//     kind) and registers a renderer, so it reads as a muted system note
//     instead of something the user typed.
//  3. It used to be emitted on EVERY compaction through
//     sendUserMessage(..., {deliverAs: "followUp"}) — and sendUserMessage
//     ALWAYS triggers a turn. One session measured 8 bridges across 24
//     compactions, mostly repeating the same "4 evidence entries" count, and
//     every one of them woke the agent for a turn nobody asked for (it
//     answered its own notice with "Standing by — tree clean…" three times).
//     It is now a custom message delivered with deliverAs: "nextTurn", which
//     per the SDK "does not interrupt or trigger anything" yet still reaches
//     the model, because a custom_message entry is projected into context as
//     a user message (pi dist/core/messages.js, case "custom"). The
//     knowledge now rides along with the user's NEXT real prompt instead of
//     manufacturing a prompt of its own — and it is announced at most once
//     per change in the entry set (see "Post-compaction bridge state" in
//     _shared/evidence-store.ts).

/** customType of the bridge message; also the renderer key. */
export const EVIDENCE_BRIDGE_CUSTOM_TYPE = "evidence-bridge";

const REASON_TEXT: Record<string, string> = {
  manual: "/compact",
  threshold: "the context threshold",
  overflow: "context-overflow recovery",
};

/**
 * The post-compaction bridge line. Deliberate properties (asserted in
 * bridge.test.ts): names its own cause, states that nothing follows, names
 * both retrieval tools, and asks for no reply.
 */
export function formatEvidenceBridge(n: number, reason?: string): string {
  const one = n === 1;
  const cause =
    reason && REASON_TEXT[reason]
      ? ` Triggered by ${REASON_TEXT[reason]}.`
      : "";
  return (
    `[evidence bridge] Context was just compacted.${cause} ` +
    `Nothing follows this line: the ${n} evidence ${one ? "entry" : "entries"} you ` +
    `saved earlier ${one ? "is" : "are"} kept out-of-band, not re-injected, and survive ` +
    `compaction. Recall ${one ? "it" : "them"} with EvidenceList (index) and ` +
    `EvidenceGet <id> (snippet). No reply needed.`
  );
}

/**
 * Window in which a second announcement of the SAME entry set is treated as
 * the same event rather than new information. Two handlers firing for one
 * compaction (duplicate load, or a reload that left the old runtime
 * attached) land milliseconds apart, and an overflow-recovery burst can
 * compact twice inside a second; a bridge that is genuinely worth reading
 * arrives with the NEXT compaction, minutes later (in the measured session:
 * 15:32, 15:33, 15:45, 15:49, 15:59).
 */
const SAME_EVENT_WINDOW_MS = 60_000;

/**
 * How many compactions an unchanged entry set stays quiet for once the
 * previous notice is no longer visible in the session context.
 *
 * Why a counter is needed at all: pi persists a custom message as a
 * `custom_message` entry only on the path that appends it immediately
 * (AgentSession._appendCustomMessage, via message_end →
 * appendCustomMessageEntry). A `nextTurn` message is pushed onto
 * _pendingNextTurnMessages and flushed into the next prompt's payload, so
 * this extension cannot always observe that its own notice landed — no
 * session file under ~/.pi/agent/sessions contains a single custom_message
 * entry. Without a count-based fallback, "re-announce only when the notice is
 * gone" degenerates into "re-announce on every compaction", which is the
 * noise being fixed; and a window alone would go permanently silent in a long
 * session. So an unchanged set gets one refresh every N compactions.
 */
export const BRIDGE_REFRESH_COMPACTIONS = 4;

/**
 * Is a bridge we already announced still in the live (post-compaction)
 * context? If it is, the model literally still has the notice and repeating it
 * is pure noise. This is a sufficient condition, not a necessary one: when the
 * notice was never persisted (see BRIDGE_REFRESH_COMPACTIONS) the counter
 * takes over. Defaults to true (assume present, i.e. suppress) when the
 * session manager isn't readable, so an unreadable context degrades into
 * silence rather than back into the old per-compaction spam.
 */
function bridgeStillInContext(ctx?: ExtensionContext): boolean {
  try {
    const sm = ctx?.sessionManager as unknown as
      | {
          getEntries?: () => { type: string; customType?: string }[];
          buildContextEntries?: (entries: never) => {
            type: string;
            customType?: string;
          }[];
        }
      | undefined;
    if (!sm || typeof sm.getEntries !== "function") return true;
    const raw = sm.getEntries();
    if (!Array.isArray(raw)) return true;
    const entries =
      typeof sm.buildContextEntries === "function"
        ? sm.buildContextEntries(raw as never)
        : raw;
    if (!Array.isArray(entries)) return true;
    return entries.some(
      (e) =>
        e &&
        e.type === "custom_message" &&
        e.customType === EVIDENCE_BRIDGE_CUSTOM_TYPE,
    );
  } catch {
    return true;
  }
}

export default function (pi: ExtensionAPI) {
  // Distinct, muted rendering: this is a system note, not something the user
  // typed. (pi already styles custom messages apart from user messages; the
  // renderer makes the "why" legible at a glance.)
  pi.registerMessageRenderer?.(
    EVIDENCE_BRIDGE_CUSTOM_TYPE,
    (message, _options, theme) => {
      const content =
        typeof message.content === "string" ? message.content : undefined;
      if (!content) return undefined;
      return new Text(theme.fg("muted", content), 0, 0);
    },
  );

  pi.on("session_compact", async (event, ctx) => {
    try {
      const store = getEvidenceEntries();
      if (store.length === 0) return;

      const signature = evidenceBridgeSignature(store);
      const announced = getLastEvidenceBridgeAnnouncement();
      const sameSet =
        announced !== undefined && announced.signature === signature;
      const sameEvent =
        sameSet && Date.now() - announced.at < SAME_EVENT_WINDOW_MS;
      // Three independent reasons to stay quiet about a set the model was
      // already told, checked in order of confidence:
      //   sameEvent  — this is the same compaction firing twice;
      //   inContext  — the notice is verifiably still in the live context, so
      //                there is nothing to add and nothing to age;
      //   quietFor   — otherwise: count the blind suppression, and let an
      //                unchanged set refresh once every N compactions.
      const inContext = bridgeStillInContext(ctx);
      const blind = !(sameEvent || inContext);
      const quietFor =
        announced === undefined
          ? 0
          : announced.compactionsSince + (blind ? 1 : 0);
      if (
        sameSet &&
        (sameEvent || inContext || quietFor < BRIDGE_REFRESH_COMPACTIONS)
      ) {
        setLastEvidenceBridgeAnnouncement({
          signature,
          at: announced.at,
          compactionsSince: quietFor,
        });
        // Transient toast only: the entries are still there and the model was
        // already told.
        ctx.ui?.notify?.(
          `evidence-compact: ${store.length} evidence ${store.length === 1 ? "entry" : "entries"} still preserved across compaction (bridge not repeated)`,
          "info",
        );
        return;
      }

      const content = formatEvidenceBridge(
        store.length,
        (event as { reason?: string } | undefined)?.reason,
      );
      // Delivery is recorded only once it actually succeeded: a bridge that
      // threw (e.g. a stale extension runtime) must not burn the announcement,
      // or the next compaction would "already told you" something never said.
      const announce = () => {
        setLastEvidenceBridgeAnnouncement({
          signature,
          at: Date.now(),
          compactionsSince: 0,
        });
        ctx.ui?.notify?.(
          `evidence-compact: ${store.length} evidence ${store.length === 1 ? "entry" : "entries"} preserved across compaction`,
          "info",
        );
      };
      if (typeof pi.sendMessage === "function") {
        // nextTurn: queued for the user's next prompt. Triggers nothing on its
        // own, and still lands in LLM context.
        pi.sendMessage(
          {
            customType: EVIDENCE_BRIDGE_CUSTOM_TYPE,
            content,
            display: true,
          },
          { deliverAs: "nextTurn" },
        );
        announce();
      } else {
        // Older ExtensionAPI without sendMessage: keep the (weaker) contract
        // rather than lose the bridge. This path does trigger a turn.
        await pi.sendUserMessage(content, { deliverAs: "followUp" });
        announce();
      }
    } catch (err) {
      try {
        ctx.ui?.notify?.(
          `evidence-compact: bridge notification failed (${err instanceof Error ? err.message : String(err)}); evidence is still preserved`,
          "warning",
        );
      } catch {}
    }
  });
}
