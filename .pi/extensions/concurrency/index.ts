import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  DEFAULT_MAX_WAIT_MS,
  acquireSlot,
  getProcessSlotId,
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
  // Slots this instance holds, one per in-flight run. Normally the list has
  // at most one entry (a session's TUI blocks new prompts while a run is
  // streaming), but it can transiently hold two: a fire-and-forget
  // sendUserMessage pair issued microseconds apart (the mode-commands
  // pipeline tail — report message + mode message) can BOTH pass prompt()'s
  // isStreaming check before the first run flips _isAgentRunActive, so two
  // before_agent_start events interleave and both acquire. The loser's
  // agent.prompt() then throws ("Agent is already processing"), its
  // agent_settled fires immediately, and the winner settles later.
  //
  // Release is LIFO (stack): the loser always acquires LAST (its acquire
  // can only complete after the winner's agent.prompt has started, which is
  // what makes the loser's throw possible) and always settles FIRST (it
  // throws within ms; the winner is still generating). So popping on each
  // agent_settled releases each run's OWN slot — exact when runs don't
  // overlap, leak-free when they do. (A single shared `currentSlotId` cell
  // was clobbered by the second acquire and the winner's slot was released
  // by nobody — the stale-slot leak.)
  //
  // Every before_agent_start pushes ONE marker — the slotId, or null when
  // the acquire degraded/aborted (degraded runs hold nothing, but their
  // agent_settled still fires: without the null marker a degraded settle
  // would pop and release a SIBLING run's live slot). agent_settled pops
  // exactly one marker, so #pushes === #settles and a settle can never
  // release a run it doesn't belong to.
  const heldSlots: { slotId: string | null; at: number }[] = [];

  /**
   * Release one held slot (the caller has already popped its marker).
   * The lendable process slot id is re-pointed at the newest REMAINING
   * non-null marker (null when none) only if it still names the slot
   * being released — so the sibling run of an overlapping pair keeps
   * lending ITS slot to subagents instead of losing borrowing capacity
   * mid-run (which would make every parent+subagent pair draw two pool
   * slots and drain the cap).
   */
  async function releaseHeldSlot(slotId: string): Promise<void> {
    if (getProcessSlotId() === slotId) {
      const remaining = [...heldSlots].reverse().find((h) => h.slotId !== null);
      setProcessSlotId(remaining ? remaining.slotId : null);
    }
    await releaseSlot(slotId);
  }

  pi.on("before_agent_start", async (_event, ctx) => {
    // Defensive self-heal: free any NON-NULL slot held for longer than the
    // bound. While a run streams, prompt() QUEUES a new message instead of
    // starting a new run (isStreaming → followUp), so a fresh
    // before_agent_start can only start while the previous run is done —
    // a still-held slot this old therefore belongs to a run whose
    // agent_settled never fired (the documented "skipped settle" case),
    // not to a live run. The bound (10 min) is far above any overlapping
    // pair's millisecond-scale acquire gap, so the overlap race above is
    // never touched by this. Stale entries can only sit at the BOTTOM of
    // the stack (settles pop from the top), so scan from there.
    const now = Date.now();
    while (
      heldSlots.length > 0 &&
      heldSlots[0].slotId !== null &&
      now - heldSlots[0].at > DEFAULT_MAX_WAIT_MS
    ) {
      const stale = heldSlots.shift();
      if (stale?.slotId) await releaseHeldSlot(stale.slotId);
    }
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
      // aborted or degraded — nothing held, but the marker still goes on
      // the stack so THIS run's agent_settled pops a no-op instead of a
      // sibling's slot
      heldSlots.push({ slotId: null, at: Date.now() });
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
    heldSlots.push({ slotId: result.slotId, at: Date.now() });
    setProcessSlotId(result.slotId);
  });

  pi.on("agent_settled", async () => {
    // LIFO: pops this run's own marker (see the heldSlots note above).
    const held = heldSlots.pop();
    if (held?.slotId) await releaseHeldSlot(held.slotId);
  });
}
