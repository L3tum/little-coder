import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  acquireSlot,
  releaseSlot,
  setProcessSlotId,
} from "../_shared/concurrency.mjs";

// Global max-concurrency gate for TOP-LEVEL session requests.
//
// One slot is held per submitted request: acquired in `before_agent_start`
// (awaited by the agent loop, so the run is genuinely held back until a slot
// frees) and released in `agent_settled` (emitted in a finally in
// _runAgentPrompt, so it fires exactly once per request on every exit path
// — success, error, abort). An idle TUI / home screen holds no slot.
//
// The slot owner pid is THIS (top-level) pi process. A subagent process's
// own work is already counted by its PARENT's runAgent subagent slot, so
// when LITTLE_CODER_SUBAGENT / PI_SUBAGENT_DEPTH is set this extension
// returns early — without the guard the subagent's own before_agent_start
// would take a second slot for the same work (double count).
//
// Fail-safe: a degraded acquire (queue-wait timeout / malformed state /
// lock exhaustion) holds no slot and runs anyway — a concurrency failure
// must never block a session. The degrade is MARKED in the shared state
// file (recordDegradedRun inside acquireSlot) and surfaced here as a
// warning notice, so an over-admitted run is visible instead of starting
// silently once the "queued" message stops.

// Hold the held slot id process-wide so this session's runAgent/issue-agent
// calls can BORROW it for a subagent they wait on (one slot for the pair,
// not two — see _shared/concurrency.mjs slot borrowing).

function isSubagentProcess(): boolean {
  return Boolean(
    process.env.LITTLE_CODER_SUBAGENT || process.env.PI_SUBAGENT_DEPTH,
  );
}

export default function (pi: ExtensionAPI) {
  // Per-instance state: each extension instantiation tracks its own slot,
  // so concurrent / multiple instances cannot clobber each other's slot id.
  let currentSlotId: string | null = null;

  /** Release the in-flight slot if one is held (agent_settled / defensive). */
  async function releaseCurrentSlot(): Promise<void> {
    if (currentSlotId === null) return;
    const slotId = currentSlotId;
    currentSlotId = null;
    // Clear the lendable id BEFORE releasing: a still-winding-down runAgent
    // must not borrow a slot that is already being freed (borrowSlot is
    // lock-guarded anyway — this just keeps the invariant visible).
    setProcessSlotId(null);
    await releaseSlot(slotId);
  }
  pi.on("before_agent_start", async (_event, ctx) => {
    // Defensive: if a previous request's slot was never released (agent
    // settled skipped), free it before double-counting this one.
    await releaseCurrentSlot();
    if (isSubagentProcess()) return;

    const result = await acquireSlot({
      signal: ctx.signal,
      onWait: (count, max) => {
        if (!ctx.hasUI) return;
        const line = `Max concurrency (${max}) reached — queued, waiting for a free slot (${count}/${max} running)…`;
        ctx.ui.notify(line, "info");
        ctx.ui.setWorkingMessage(line);
      },
    });
    if (result.slotId === null) {
      // aborted or degraded — nothing held, nothing to release
      if ("degraded" in result && ctx.hasUI) {
        // The acquire degraded — either the queue wait timed out or the
        // slot state/lock failed — and this session runs uncounted against
        // the cap. Say so explicitly (worded per reason): for a timeout
        // the "queued" working message above just stops, which otherwise
        // reads as "started while the limit was reached".
        const line =
          result.reason === "state-error"
            ? "Concurrency slot state/lock failed — this session runs UNCOUNTED against the cap."
            : "Concurrency queue wait ended without a slot — this session runs UNCOUNTED against the cap.";
        ctx.ui.notify(line, "warning");
      }
      return;
    }
    currentSlotId = result.slotId;
    setProcessSlotId(result.slotId);
  });

  pi.on("agent_settled", async () => {
    await releaseCurrentSlot();
  });
}
