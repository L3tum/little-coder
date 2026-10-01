import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  DEFAULT_MAX_WAIT_MS,
  acquireSlot,
  getProcessSlotId,
  isSlotBorrowed,
  readUserWaitTools,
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
// USER-WAIT RELEASE: while the run is blocked on a "user-wait" tool call —
// one that waits for HUMAN feedback (ask_user, plannotator_submit_plan, or
// any name in `little_coder.concurrency_user_wait_tools`) — the session does
// no work, so the `tool_execution_start` handler RELEASES the run's slot and
// the `tool_execution_end` handler RE-ACQUIRES it (same bounded queue wait
// + notices as before_agent_start: the run may queue behind other agents
// until one frees, then degrades to run-anyway rather than hang). The
// handlers are awaited by pi's event dispatch, so the run's next turn only
// starts once the slot is back. Invariants that keep this leak-free:
//   - only the ACTIVE run's marker (the stack top — see the heldSlots note
//     below) is touched, and the release is claimed synchronously before the
//     first await, so parallel user-wait tool calls can never double-release;
//   - a slot that is currently LOANED to a subagent (borrowedBy) is NOT
//     released (it would drop the child's accounting) — the release is
//     simply skipped (conservative);
//   - a run that settles while its slot is released / being re-acquired
//     pops a null marker (nothing to release) or, if the re-acquire already
//     won a slot, the end handler drops the fresh slot immediately;
//   - the marker's userWaitDepth counts in-flight user-wait calls (parallel
//     tool calls in one turn): the slot is released at the FIRST start and
//     re-acquired only when the LAST of them ends.
//
// The slot owner pid is THIS (top-level) pi process. A subagent process's
// own work is already counted by its PARENT's runAgent subagent slot, so
// when LITTLE_CODER_SUBAGENT / PI_SUBAGENT_DEPTH is set this extension
// returns early — without the guard the subagent's own before_agent_start
// would take a second slot for the same work (double count). The user-wait
// handlers apply the same guard: a subagent process holds no session slot.
//
// Fail-safe: a degraded acquire (queue-wait timeout / malformed state /
// lock exhaustion) holds no slot and runs anyway — a concurrency failure
// must never block a session. The degrade is MARKED in the shared state
// file (recordDegradedRun inside acquireSlot) and surfaced here as a
// warning notice, so an over-admitted run is visible instead of starting
// silently once the "queued" message stops. A degraded RE-ACQUIRE (the pool
// stayed full past the bound after a user-wait tool returned) degrades the
// same way: the run continues uncounted with the same warning.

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
  /**
   * One in-flight run's slot record. `userWaitDepth` counts the run's
   * in-flight user-wait tool calls (see the header): while ≥ 1 the run is
   * blocked on human feedback and holds NO slot. Invariant: userWaitDepth >
   * 0 ⟺ slotId === null — a released run holds nothing until the last
   * user-wait call ends (then re-acquires), and a degraded run (never held
   * a slot) has depth 0 and is never tracked.
   */
  type HeldSlot = {
    slotId: string | null;
    at: number;
    userWaitDepth: number;
  };
  const heldSlots: HeldSlot[] = [];

  /**
   * In-flight user-wait tool calls: toolCallId → the marker whose
   * userWaitDepth was incremented for it. A tool_execution_end acts ONLY
   * for a call whose start was counted here — an end for anything else (a
   * non-user-wait tool, a start we skipped: borrowed slot / degraded run /
   * subagent process) is a no-op, so depth can never run negative and a
   * stray end can never trigger a re-acquire.
   */
  const userWaitCalls = new Map<string, HeldSlot>();

  /**
   * Re-point the lendable process slot id away from `releasedId` at the
   * newest REMAINING non-null marker (null when none) — only if it still
   * names the released slot, so the sibling run of an overlapping pair
   * keeps lending ITS slot to subagents instead of losing borrowing
   * capacity mid-run (which would make every parent+subagent pair draw two
   * pool slots and drain the cap).
   */
  function repointLendableSlot(releasedId: string): void {
    if (getProcessSlotId() === releasedId) {
      const remaining = [...heldSlots].reverse().find((h) => h.slotId !== null);
      setProcessSlotId(remaining ? remaining.slotId : null);
    }
  }

  /**
   * Release one held slot (the caller has already popped its marker).
   */
  async function releaseHeldSlot(slotId: string): Promise<void> {
    repointLendableSlot(slotId);
    await releaseSlot(slotId);
  }

  /**
   * The shared "queued, waiting for a free slot" notice (throttled by
   * acquireSlot itself): identical wording for the initial acquire and the
   * user-wait re-acquire, so a user cannot tell them apart — both mean
   * "this session is held back by the cap". The FIRST notice of a wait is a
   * prominent `Warning:` line — a dim info line is easy to miss (it scrolls
   * past unnoticed); re-notices while the pool stays full stay dim, because
   * the TUI merges consecutive dim status lines in place, whereas warning
   * lines would pile up a new colored line on every 5 s re-notify.
   */
  function queueWaitNotice(ctx: ExtensionContext) {
    let warned = false;
    return (count: number, max: number): void => {
      if (!ctx.hasUI) return;
      // "Esc to cancel" — the preflight wait is abortable since the
      // little-coder pi patch exposes the pending-prompt signal
      // (TUI Esc cancels the queued prompt and restores its text to the
      // editor; matches pi's own "Retrying … (esc to cancel)" indicator).
      const line = `Max concurrency (${max}) reached — queued, waiting for a free slot (${count}/${max} running) — Esc to cancel`;
      ctx.ui.notify(line, warned ? "info" : "warning");
      warned = true;
      ctx.ui.setWorkingMessage(line);
    };
  }

  /**
   * Clear the "queued" working message once the slot wait ends (slot
   * acquired, degraded to run-anyway, or aborted). The working indicator
   * only renders while the run is streaming: a message set during the
   * pre-stream queue wait would otherwise keep showing the stale "queued"
   * line for the whole run, and after a user-wait re-acquire it would stay
   * visible mid-stream — so every acquire resolution clears it.
   */
  function clearQueueWorkingMessage(ctx: ExtensionContext): void {
    if (ctx.hasUI) ctx.ui.setWorkingMessage(undefined);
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
      onWait: queueWaitNotice(ctx),
    });
    // The queue wait is over (slot, degraded, or aborted): drop the
    // "queued" working message so the run never shows it once started.
    clearQueueWorkingMessage(ctx);
    if (result.slotId === null) {
      if ("aborted" in result) {
        // The preflight was CANCELLED while waiting for a slot (TUI Esc /
        // session.abort() / ctx.abort() — the little-coder pi patch exposes
        // the pending-prompt signal as ctx.signal). The run never starts, so
        // NO agent_settled fires for this prompt: push NO marker — a pushed
        // marker would desync the LIFO stack (a later run's settle would pop
        // this phantom marker and its own slot would leak until process
        // death / the 10-minute self-heal).
        return;
      }
      // degraded — nothing held, but the marker still goes on
      // the stack so THIS run's agent_settled pops a no-op instead of a
      // sibling's slot
      heldSlots.push({ slotId: null, at: Date.now(), userWaitDepth: 0 });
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
    // Micro-race hardening: the preflight may have been cancelled (TUI Esc /
    // session.abort()) in the gap between this slot win and the bundle's
    // handoff check. ctx.signal IS the pending-prompt controller's signal
    // (there is no active run yet, so the little-coder pi patch resolves it
    // to the preflight's) and `aborted` is monotonic, so an aborted signal
    // here means the handoff WILL skip the run: no agent_settled will ever
    // fire for it, so release what we just took and push NO marker (a
    // pushed marker would leak this real slot until process death / the
    // 10-minute self-heal). The residual window (abort landing after this
    // check, before the handoff) is the same bounded, safe-direction case.
    if (ctx.signal?.aborted) {
      await releaseSlot(result.slotId);
      return;
    }
    heldSlots.push({ slotId: result.slotId, at: Date.now(), userWaitDepth: 0 });
    setProcessSlotId(result.slotId);
  });

  // ── user-wait slot release / re-acquire ──────────────────────────────────
  // See the module header: while the run blocks on a user-wait tool call
  // (human feedback pending) it holds NO slot; the slot comes back (bounded
  // queue wait) when the call returns. Both handlers are awaited by pi's
  // event dispatch, so the re-acquire genuinely holds the run back until a
  // slot frees (or the bounded wait degrades to run-anyway).

  pi.on("tool_execution_start", async (event, ctx) => {
    // Subagent processes hold no session slot (same guard as
    // before_agent_start) — nothing to release here.
    if (isSubagentProcess()) return;
    const toolName = typeof event.toolName === "string" ? event.toolName : "";
    // Re-read the setting on every call (unmemoized, like the other
    // concurrency readers): a live settings edit applies to the NEXT
    // user-wait tool call, not just the next process start.
    if (!readUserWaitTools().includes(toolName)) return;
    // The ACTIVE run is the stack's TOP (see the heldSlots note above: a
    // phantom overlap run acquires LAST and settles FIRST, so any in-flight
    // tool call belongs to the top marker).
    const marker = heldSlots[heldSlots.length - 1];
    if (!marker) return;
    if (marker.slotId === null) {
      // Holds nothing: either already released for an EARLIER user-wait
      // call in this run (a parallel tool call in the same turn — count
      // this one so the re-acquire waits for IT too) or a degraded run
      // (depth 0 — nothing was ever released, track nothing).
      if (marker.userWaitDepth > 0) {
        marker.userWaitDepth += 1;
        userWaitCalls.set(event.toolCallId, marker);
      }
      return;
    }
    if (marker.userWaitDepth > 0) return; // invariant: depth > 0 ⟺ slotId null
    // The slot is on LOAN to a subagent (a parallel fan-out): releasing it
    // would drop the child's accounting (the child would run uncounted).
    // Keep holding — the release is simply skipped (conservative; it only
    // forgoes the optimization in that rare parallel case). Known accepted
    // race: this lock-free check and the locked releaseSlot below are not
    // atomic, so a sibling process could win the borrow in that gap and the
    // release would then drop the whole entry — the child runs uncounted
    // (under-count, the safe direction), same advisory class as
    // isSlotLendable.
    if (isSlotBorrowed(marker.slotId)) return;
    // Synchronous claim BEFORE the first await (single-threaded → atomic):
    // a parallel user-wait start can only ever see the released state, so
    // two starts can never double-release (releaseSlot would be a no-op on
    // the second, but the depth bookkeeping must be exact).
    marker.userWaitDepth = 1;
    userWaitCalls.set(event.toolCallId, marker);
    const slotId = marker.slotId;
    marker.slotId = null;
    repointLendableSlot(slotId);
    await releaseSlot(slotId);
    if (ctx.hasUI) {
      ctx.ui.notify(
        `Waiting for user feedback (${toolName}) — concurrency slot released; re-acquiring when the tool returns.`,
        "info",
      );
    }
  });

  pi.on("tool_execution_end", async (event, ctx) => {
    if (isSubagentProcess()) return;
    const marker = userWaitCalls.get(event.toolCallId);
    if (!marker) return; // start was not counted (see userWaitCalls note)
    userWaitCalls.delete(event.toolCallId);
    // The run settled while the tool was in flight (an abort): its marker is
    // off the stack and no settle is left to release anything we re-acquire
    // — skip, or the fresh slot would leak until process death.
    if (!heldSlots.includes(marker)) return;
    marker.userWaitDepth = Math.max(0, marker.userWaitDepth - 1);
    if (marker.userWaitDepth > 0) return; // a sibling user-wait call is still pending
    if (marker.slotId !== null) return; // defensive: already holds a slot
    // Re-acquire: the run may now QUEUE behind other agents (the whole point
    // — the freed slot can go to them) until the bounded wait gives up.
    const result = await acquireSlot({
      signal: ctx.signal,
      onWait: queueWaitNotice(ctx),
    });
    // The re-acquire wait is over (slot, degraded, or aborted): drop the
    // "queued" working message so the run never keeps showing it.
    clearQueueWorkingMessage(ctx);
    // The run may have settled WHILE we queued (an abort landed mid-wait):
    // the marker is popped — drop what we just took (nobody would release it).
    if (!heldSlots.includes(marker)) {
      if (result.slotId !== null) await releaseSlot(result.slotId);
      return;
    }
    if (result.slotId === null) {
      if ("degraded" in result && ctx.hasUI) {
        // Same wording as the initial-acquire degrade: the run now continues
        // UNCOUNTED against the cap for the rest of the run.
        const line =
          result.reason === "state-error"
            ? "Concurrency slot state/lock failed — this session runs UNCOUNTED against the cap."
            : "Concurrency queue wait ended without a slot — this session runs UNCOUNTED against the cap.";
        ctx.ui.notify(line, "warning");
      }
      return; // marker stays null — the run continues uncounted
    }
    marker.slotId = result.slotId;
    marker.at = Date.now(); // keep the self-heal loop from treating it as stale
    setProcessSlotId(result.slotId);
    // Known accepted failure mode: if the EARLIER releaseSlot's locked write
    // had silently failed (lock exhaustion), the old entry is still in the
    // pool and this re-acquire adds a second one — the process double-holds
    // until process death reaps the stale entry by pid liveness. Rare ×
    // rare; it shrinks pool capacity rather than over-admitting or hanging
    // (same backstop class as the dead-pid reaper documented module-wide).
  });

  pi.on("agent_settled", async () => {
    // LIFO: pops this run's own marker (see the heldSlots note above).
    const held = heldSlots.pop();
    if (held) {
      // Drop any still-tracked user-wait calls of the settled run (e.g. a
      // tool end that never fired because the run was aborted mid-wait) so
      // the map never grows unboundedly.
      for (const [id, marker] of userWaitCalls) {
        if (marker === held) userWaitCalls.delete(id);
      }
    }
    // A null marker (degraded run, or a run whose slot was released for a
    // user-wait tool and not yet re-acquired) releases nothing.
    if (held?.slotId) await releaseHeldSlot(held.slotId);
  });
}
