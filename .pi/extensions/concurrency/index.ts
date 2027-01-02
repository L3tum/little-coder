import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  DEFAULT_MAX_WAIT_MS,
  acquireSlot,
  getProcessSlotId,
  isSlotBorrowed,
  peekPoolFull,
  readUserWaitTools,
  releaseSlot,
  setProcessSlotId,
} from "../_shared/concurrency.mjs";
import { existsSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { dirname } from "node:path";
import {
  clearPendingPrompt,
  lostPendingPromptsAsync,
  recordPendingPrompt,
  PENDING_PROMPT_MAX_ENTRIES,
  PENDING_PROMPT_TTL_MS,
  type PendingPromptEntry,
} from "../_shared/pending-prompt-outbox.mjs";
import { humanWaitActiveFor } from "../_shared/human-wait.mjs";
import { isSubagentProcess } from "../_shared/subagent-process.ts";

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
// GATE-PROMPT TOOLS (dangerous_tool): the wait lands MID-CALL — the tool
// prompts, then EXECUTES (up to 30 minutes). Releasing at start would
// under-count the pool while the approved command runs; holding until end
// would hold a slot through a human wait that is unbounded by design. So
// these tools go through the GATE WATCHER instead of the immediate start
// release: a 1 s tick (unref'd, only armed while such a call is pending)
// checks the per-process human-wait marker (the shared marker file the
// prompt owner writes around its confirm, keyed by this toolCallId) and
// releases the slot the moment the prompt is UP, then re-acquires it the
// moment the prompt RESOLVES (marker cleared) — so the slot is free exactly
// while the run blocks on a human, and held for the whole execution phase
// after. If the prompt never goes up (no-UI early error, or a prompt that
// resolved before the first tick) the slot was never released and the call
// simply ends as usual (conservative: holding is always safe).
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
//
// DURABILITY (pending-prompt outbox — plans/pending-prompt-outbox.md):
// a queued prompt lives only in this process's memory until the run starts
// (the user message is persisted to the session JSONL only when the run
// begins), so a crash during the queue wait loses it forever. The
// extension therefore records the prompt text in the shared
// little-coder-pending-prompts.json BEFORE the wait (before_agent_start,
// top-level processes only) and clears it on the run's agent_settled or on
// a cancelled preflight (both "no settle follows" paths clear explicitly).
// A CRASHED owner leaves a dead-pid entry; the next top-level process that
// opens the same session file (session_start) dedupes each entry against
// the session transcript (already-persisted text is dropped silently) and
// restores the unrecovered text to the TUI editor (restore-to-editor —
// never auto-resubmit). Dead entries older than the TTL are reaped; the
// webui fleet view surfaces the dead-pid set (lostPendingPrompts).

// Hold the held slot id process-wide so this session's runAgent/issue-agent
// calls can BORROW it for a subagent they wait on (one slot for the pair,
// not two — see _shared/concurrency.mjs slot borrowing).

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
   *
   * `outboxId` is the durable pending-prompt record written BEFORE the
   * queue wait (plans/pending-prompt-outbox.md): a crash while queued
   * otherwise loses the prompt text (in-memory only until the run starts
   * and persists it). Cleared by THIS run's agent_settled (settled ⇒ the
   * user message is definitely persisted) — or explicitly when the
   * preflight aborts (no marker is pushed for that path, so there is no
   * settle to clear it).
   */
  type HeldSlot = {
    slotId: string | null;
    at: number;
    userWaitDepth: number;
    outboxId: string | null;
  };
  const heldSlots: HeldSlot[] = [];

  // Request metadata is kept only as a same-process write-through aid. The
  // durable outbox tombstones are authoritative after a process restart.
  const outboxRequestMetadata = new Map<string, PendingPromptEntry>();
  const persistedRecoveryTombstones = new Map<string, PendingPromptEntry>();
  const FALLBACK_TOMBSTONE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
  const FALLBACK_TOMBSTONE_CAP = 2000;

  function recoveryRequestKey(entry: PendingPromptEntry): string {
    return JSON.stringify([
      entry.sessionFile ?? "",
      entry.requestId || entry.id,
    ]);
  }

  function isPersistedRecoveryEntry(entry: PendingPromptEntry): boolean {
    return entry.persisted === true || typeof entry.persistedAt === "string";
  }

  function pruneRecoveryLedger(ledger: Map<string, PendingPromptEntry>): void {
    const ttl = Number.isFinite(PENDING_PROMPT_TTL_MS)
      ? PENDING_PROMPT_TTL_MS
      : FALLBACK_TOMBSTONE_TTL_MS;
    const cap = Number.isFinite(PENDING_PROMPT_MAX_ENTRIES)
      ? Math.max(0, Math.floor(PENDING_PROMPT_MAX_ENTRIES))
      : FALLBACK_TOMBSTONE_CAP;
    const now = Date.now();
    for (const [key, entry] of ledger) {
      const persistedAt = Date.parse(entry.persistedAt ?? "");
      const submittedAt = Date.parse(entry.submittedAt);
      const at = Number.isFinite(persistedAt) ? persistedAt : submittedAt;
      if (Number.isFinite(at) && now - at > ttl) ledger.delete(key);
    }
    while (ledger.size > cap) {
      const oldest = ledger.keys().next().value;
      if (oldest === undefined) break;
      ledger.delete(oldest);
    }
  }

  function registerOutboxRequest(
    id: string,
    prompt: string,
    sessionFile: string | null,
    requestId: string,
  ): void {
    outboxRequestMetadata.set(id, {
      id,
      pid: process.pid,
      prompt,
      sessionFile,
      submittedAt: new Date().toISOString(),
      requestId,
      promptHash: sessionTextKey(prompt),
    });
    pruneRecoveryLedger(outboxRequestMetadata);
  }

  function rememberPersistedRecoveryEntry(entry: PendingPromptEntry): void {
    const key = recoveryRequestKey(entry);
    const existing = persistedRecoveryTombstones.get(key);
    const persistedAt =
      entry.persistedAt ?? existing?.persistedAt ?? new Date().toISOString();
    const promptHash =
      entry.promptHash ?? existing?.promptHash ?? sessionTextKey(entry.prompt);
    persistedRecoveryTombstones.delete(key);
    persistedRecoveryTombstones.set(key, {
      ...existing,
      ...entry,
      // Only identity + hash are needed for occurrence reservation. Do not
      // retain a second full-payload copy for every session in this process.
      prompt: "",
      promptHash,
      persisted: true,
      persistedAt,
    });
    pruneRecoveryLedger(persistedRecoveryTombstones);
  }

  /** Clear an outbox entry and update the same-process recovery write-through. */
  function clearOutboxRequest(
    id: string,
    persisted = false,
    entry?: PendingPromptEntry,
  ): Promise<void> {
    const request = entry ?? outboxRequestMetadata.get(id);
    if (persisted && request) rememberPersistedRecoveryEntry(request);
    outboxRequestMetadata.delete(id);
    // Keep the one-argument call shape for cancellation/editor restore. The
    // persisted form is the durable occurrence-ledger transition.
    const result = persisted
      ? clearPendingPrompt(id, { persisted: true })
      : clearPendingPrompt(id);
    return Promise.resolve(result);
  }

  /**
   * The current session's JSONL file path (the pending-prompt outbox
   * matcher: only the process reopening THIS file recovers its entries).
   * null when the session has no file-backed store (in-memory session) or
   * the manager doesn't answer — never throws.
   */
  function getSessionFilePath(ctx: ExtensionContext): string | null {
    try {
      const f = ctx.sessionManager?.getSessionFile?.();
      return typeof f === "string" && f ? f : null;
    } catch {
      return null;
    }
  }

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
   *
   * A FAILED release write matters: the entry stays on disk owned by THIS
   * live pid while the marker is already off the stack — the dead-pid
   * reaper waits for process death, and nothing in memory knows about the
   * entry anymore. On a long-lived TUI that is a permanent leak (the old
   * code swallowed the failure as "rare × rare, process death reaps it" —
   * a TUI does not die, and the orphaned entries ate the pool cap until
   * slots looked like "nothing ever releases"). So: retry briefly, then
   * park in `failedReleases` for `staleSweep` to drain. Only a reported
   * `false` counts as failure (shared-writer contract: `releaseSlot`
   * returns false ONLY when its locked RMW failed; absence of the entry
   * is a successful release).
   */
  const RELEASE_RETRY_DELAYS_MS = [100, 500, 2000];

  /** Retries exhausted — slot ids whose release the sweep must retry. */
  const failedReleases: string[] = [];

  /** The most recent handler ctx — the idle sweep has no event ctx. */
  let lastCtx: ExtensionContext | undefined;
  let sessionLifecycleActive = true;

  const sleep = (ms: number): Promise<void> =>
    new Promise((resolve) => setTimeout(resolve, ms));

  function newPendingPromptRequestId(): string {
    return randomBytes(8).toString("hex");
  }

  async function tryReleaseSlot(slotId: string): Promise<boolean> {
    return (await releaseSlot(slotId)) !== false;
  }

  async function releaseHeldSlot(slotId: string): Promise<void> {
    repointLendableSlot(slotId);
    for (let attempt = 0; ; attempt++) {
      if (await tryReleaseSlot(slotId)) return;
      if (attempt >= RELEASE_RETRY_DELAYS_MS.length) break;
      await sleep(RELEASE_RETRY_DELAYS_MS[attempt]);
    }
    if (!failedReleases.includes(slotId)) failedReleases.push(slotId);
  }

  /**
   * Retry every parked failed release (reverse order so a splice cannot
   * skip an entry). Success removes it from the queue; failures stay for
   * the next sweep — a live pid's orphaned entry is the ONE failure mode
   * with no other recovery path short of process death, so we never give
   * up on it.
   */
  async function drainFailedReleases(): Promise<void> {
    for (let i = failedReleases.length - 1; i >= 0; i--) {
      if (await tryReleaseSlot(failedReleases[i])) failedReleases.splice(i, 1);
    }
  }

  const STALE_SWEEP_INTERVAL_MS = 60_000;
  let sweeping = false;

  function contextIsIdle(ctx: ExtensionContext | undefined): boolean {
    if (!ctx || typeof ctx.isIdle !== "function") return true;
    try {
      return ctx.isIdle();
    } catch {
      // A replaced session can invalidate its context. Fail safe: retain
      // the slot rather than interrupting work we cannot prove is done.
      return false;
    }
  }

  /**
   * Free any slot held for longer than the bound and drain failed releases.
   * The bound is a missed-settle backstop, NOT a run timeout: a live run
   * keeps its slot until agent_settled. PID liveness alone cannot distinguish
   * those cases because the owner is this long-lived TUI process; Pi's
   * ctx.isIdle() can. Dead owners are still reaped by the shared slot manager.
   *
   * The scan covers EVERY marker, not just the stack bottom: the old
   * bottom-anchored `while` stopped at the first null marker (a degraded
   * run or a user-wait release), and one null at the bottom made every
   * stale slot above it permanently unhealable — during a state-corruption
   * storm degraded runs (null markers) are exactly what gets produced.
   * Removal is in place: surviving markers keep their relative order, so
   * the LIFO pops stay exact.
   */
  async function staleSweep(ctx?: ExtensionContext): Promise<void> {
    if (sweeping) return;
    sweeping = true;
    try {
      const ui = ctx ?? lastCtx;
      const runActive = !contextIsIdle(ui);
      const now = Date.now();
      for (let i = 0; i < heldSlots.length; i++) {
        const held = heldSlots[i];
        if (
          !runActive &&
          held.slotId !== null &&
          now - held.at > DEFAULT_MAX_WAIT_MS
        ) {
          heldSlots.splice(i, 1);
          i--;
          // Outbox: the stale run already started (its user message is
          // persisted, so a recovery dedupe would drop it anyway) — clear
          // the record to keep "every outboxId is explicitly cleared on
          // every no-settle path" total; the TTL reaper is the backstop.
          if (held.outboxId) void clearOutboxRequest(held.outboxId, true);
          await releaseHeldSlot(held.slotId);
          notifySafe(
            ui,
            "Concurrency: freed a slot whose run never settled (held > 10 min) — pool capacity restored.",
            "info",
          );
        }
      }
      // Input-gate handoffs that were never adopted: a delivered queued
      // prompt whose run never started (the message rode another run as
      // follow-up, or delivery raced a command's run). Same class as a
      // stale marker — release under the same bound.
      for (let i = queuedPrompts.length - 1; i >= 0; i--) {
        const q = queuedPrompts[i];
        if (q.slotId !== null && now - q.slotAt > DEFAULT_MAX_WAIT_MS) {
          queuedPrompts.splice(i, 1);
          if (q.outboxId) void clearOutboxRequest(q.outboxId);
          await releaseHeldSlot(q.slotId);
          notifySafe(
            ui,
            "Concurrency: freed a slot for a queued prompt that never started (held > 10 min) — pool capacity restored.",
            "info",
          );
        }
      }
      await drainFailedReleases();
    } finally {
      sweeping = false;
    }
  }

  // An idle TUI that is never prompted again would otherwise hold a leaked
  // slot until process death — sweep on a timer too. Unref'd: never keeps
  // the process alive; when nothing is held the sweep is a no-op scan.
  // The timer is restartable because /new emits session_shutdown followed by
  // session_start in the same extension process.
  let staleSweepTimer: ReturnType<typeof setInterval> | undefined;
  function startStaleSweep(): void {
    if (!sessionLifecycleActive || staleSweepTimer) return;
    staleSweepTimer = setInterval(
      () => void staleSweep().catch(() => {}),
      STALE_SWEEP_INTERVAL_MS,
    );
    staleSweepTimer.unref?.();
  }
  function stopStaleSweep(): void {
    if (!staleSweepTimer) return;
    clearInterval(staleSweepTimer);
    staleSweepTimer = undefined;
  }
  startStaleSweep();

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
      if (contextUIState(ctx) !== "yes") return;
      // "Esc to cancel" is TRUE only where the wait is abortable: the
      // little-coder pi patch exposes the pending-prompt signal as
      // ctx.signal (npm pi). On runtimes without the patch (Pi-Bolt) the
      // signal is undefined, the wait is NOT interruptible, and claiming
      // otherwise would be a lie — say nothing there (an Esc still lands
      // as the delayed native abort once the run starts).
      const cancelHint = ctx.signal ? " — Esc to cancel" : "";
      const line = `Max concurrency (${max}) reached — queued, waiting for a free slot (${count}/${max} running)${cancelHint}`;
      notifySafe(ctx, line, warned ? "info" : "warning");
      warned = true;
      setWorkingMessageSafe(ctx, line);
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
  function contextUIState(
    ctx: ExtensionContext | undefined,
  ): "yes" | "no" | "unknown" {
    try {
      return ctx?.hasUI ? "yes" : "no";
    } catch {
      return "unknown";
    }
  }

  function setWorkingMessageSafe(
    ctx: ExtensionContext | undefined,
    message: string | undefined,
  ): void {
    try {
      if (contextUIState(ctx) === "yes") ctx!.ui.setWorkingMessage(message);
    } catch {
      // A stale extension context must not prevent slot/outbox rollback.
    }
  }

  function clearWorkingMessageSafe(ctx: ExtensionContext | undefined): void {
    setWorkingMessageSafe(ctx, undefined);
  }

  function notifySafe(
    ctx: ExtensionContext | undefined,
    message: string,
    level: "info" | "warning" | "error",
  ): void {
    try {
      if (contextUIState(ctx) === "yes") ctx!.ui.notify(message, level);
    } catch {
      // Notifications are best-effort, including during session teardown.
    }
  }

  function notifyPendingPromptOverflow(
    ctx: ExtensionContext | undefined,
    rec: {
      ok: boolean;
      overflowDetails?: {
        droppedEntries: number;
        truncatedPrompts: number;
        droppedBytes: number;
      };
    },
  ): void {
    if (!rec.ok || !rec.overflowDetails) return;
    const dropped = rec.overflowDetails.droppedEntries;
    const truncated = rec.overflowDetails.truncatedPrompts;
    if (dropped === 0 && truncated === 0) return;
    notifySafe(
      ctx,
      `Concurrency: pending-prompt outbox overflow — ${dropped} older prompt(s) dropped, ${truncated} prompt payload(s) truncated.`,
      "warning",
    );
  }

  function restoreEditorSafe(
    ctx: ExtensionContext | undefined,
    text: string,
    message: string,
  ): boolean {
    if (contextUIState(ctx) !== "yes") return false;
    try {
      ctx!.ui.setEditorText(text);
    } catch {
      return false;
    }
    notifySafe(ctx, message, "warning");
    return true;
  }

  function restoreQueuedEditor(entry: QueuedPrompt, message: string): boolean {
    // RPC/no-UI contexts must not cause text to be written into an
    // unrelated TUI context left in lastCtx.
    if (contextUIState(entry.ctx) === "no") return false;
    if (restoreEditorSafe(entry.ctx, entry.text, message)) return true;
    // The originating context can be stale after /new or a session reload.
    // A live context is a safe fallback; if none exists, retain the durable
    // outbox entry instead of discarding the only copy of the text.
    if (lastCtx && lastCtx !== entry.ctx) {
      return restoreEditorSafe(lastCtx, entry.text, message);
    }
    return false;
  }

  async function releaseEntrySlot(entry: QueuedPrompt): Promise<void> {
    const slotId = entry.slotId;
    entry.slotId = null;
    if (!slotId) return;
    try {
      await releaseHeldSlot(slotId);
    } catch {
      // releaseHeldSlot normally retries/parks failures itself. Keep the
      // rollback going even if a mock or an older runtime rejects.
    }
  }

  function clearQueueWorkingMessage(ctx: ExtensionContext): void {
    clearWorkingMessageSafe(ctx);
  }

  // ── input-gate queue: prompts sent against a full pool ─────────────────
  // The preflight queue below hangs off before_agent_start — and on pi
  // RUNTIMES WITHOUT THE LITTLE-CODER PATCH (the Pi-Bolt binaries: the
  // patches live in the npm pi bundle, not the compiled bolt release)
  // ctx.signal is undefined there, so the user's Esc cannot reach the wait
  // and cancelling only takes effect once the slot actually arrives.
  // On the `input` event the session is still IDLE and stays idle while
  // this handler waits — pi never enters preflight — so the extension can
  // own the cancellation outright: /unqueue aborts the wait and the text
  // comes BACK to the editor (uniform across every runtime, patched npm
  // pi and bolt alike).
  //
  // Only intercept the narrow safe case: a fresh top-level TUI prompt,
  // text-only, non-slash, with the pool LOOKING full (cheap lock-free
  // peek). Everything else sails through to the untouched preflight
  // machinery. A queued prompt that wins a slot is delivered with
  // sendUserMessage; that run's before_agent_start ADOPTS the held slot as
  // its marker (the handoff below) instead of acquiring a second time.

  /** One intercepted prompt waiting for a slot (see the input-gate note). */
  interface QueuedPrompt {
    text: string;
    ctx: ExtensionContext;
    controller: AbortController;
    /** The wait resolved (delivered or cancelled) — the FIFO tail moved on. */
    done: boolean;
    /** Handed to pi — the cancel window is closed (a run owns the slot now). */
    delivered: boolean;
    /** Won during the wait and carried for the handoff (null = still waiting/degraded). */
    slotId: string | null;
    slotAt: number;
    outboxId: string | null;
    /** Stable identity shared with the durable outbox record. */
    requestId: string;
    /** True after before_agent_start has adopted this entry's slot. */
    adopted: boolean;
  }
  const queuedPrompts: QueuedPrompt[] = [];
  // FIFO serialization: each held prompt starts its own wait (and delivery)
  // only after the previous one resolved — Enter order is run order.
  let gateTail: Promise<void> = Promise.resolve();

  function gateWaitNotice(ctx: ExtensionContext) {
    let warned = false;
    return (count: number, max: number): void => {
      if (contextUIState(ctx) !== "yes") return;
      // No "Esc to cancel" here — the session is IDLE during this wait and
      // Esc belongs to the editor. /unqueue is the cancel surface (it runs
      // even while an input handler is mid-wait — commands are dispatched
      // before the input pipeline).
      const line = `Max concurrency (${max}) reached — prompt queued (${count}/${max} running) — /unqueue to cancel (returns the text to the editor)`;
      notifySafe(ctx, line, warned ? "info" : "warning");
      warned = true;
    };
  }

  /** Finish a cancelled wait without losing the text on a stale UI context. */
  async function finishCancelled(entry: QueuedPrompt): Promise<void> {
    if (entry.adopted) return;
    entry.done = true;
    entry.delivered = false;
    clearWorkingMessageSafe(entry.ctx);
    const restored = restoreQueuedEditor(
      entry,
      "Removed the queued prompt — its text is back in the editor.",
    );
    await releaseEntrySlot(entry);
    // If the editor could not be restored, leave the queue token and durable
    // outbox record in place. /unqueue can retry the restoration later.
    // With no UI at all, cancellation is an explicit discard.
    if (!restored && contextUIState(entry.ctx) !== "no") return;
    if (entry.outboxId) {
      try {
        await clearOutboxRequest(entry.outboxId);
        entry.outboxId = null;
      } catch {
        // Keep the token/outbox id so a later cancellation can retry.
        return;
      }
    }
    const idx = queuedPrompts.indexOf(entry);
    if (idx >= 0) queuedPrompts.splice(idx, 1);
  }

  /**
   * Wait for a slot for one intercepted prompt, then deliver it. Runs
   * strictly one at a time (gateTail) so FIFO order holds.
   */
  async function runQueuedPrompt(entry: QueuedPrompt): Promise<void> {
    const ctx = entry.ctx;
    if (entry.controller.signal.aborted) {
      await finishCancelled(entry);
      return;
    }
    // Durability, same reasoning as the preflight outbox: the text exists
    // only in this process's memory until a run persists it — record it
    // before the wait window opens.
    if (entry.text.trim() !== "") {
      const rec = await recordPendingPrompt({
        prompt: entry.text,
        sessionFile: getSessionFilePath(ctx),
        requestId: entry.requestId,
        id: entry.requestId,
      });
      notifyPendingPromptOverflow(ctx, rec);
      entry.outboxId = rec.ok ? rec.id : null;
      if (rec.ok && entry.outboxId) {
        registerOutboxRequest(
          entry.outboxId,
          entry.text,
          getSessionFilePath(ctx),
          entry.requestId,
        );
      }
      if (entry.controller.signal.aborted) {
        await finishCancelled(entry);
        return;
      }
    }
    const result = await acquireSlot({
      signal: entry.controller.signal,
      onWait: gateWaitNotice(ctx),
    });
    if ("aborted" in result) {
      await finishCancelled(entry);
      return;
    }
    if (result.slotId === null) {
      // degraded (queue timeout / state error) — deliver UNCOUNTED: the
      // preflight acquire will make the same bounded attempt and degrade
      // the same way (with its own markers). Do not strand the user's
      // Enter behind a bookkeeping failure.
      await deliverQueuedPrompt(entry);
      return;
    }
    entry.slotId = result.slotId;
    entry.slotAt = Date.now();
    await deliverQueuedPrompt(entry);
  }

  async function deliverQueuedPrompt(entry: QueuedPrompt): Promise<void> {
    // The entry stays in queuedPrompts while a new run is being handed off:
    // before_agent_start uses it as the slot-adoption token. Follow-up
    // delivery likewise keeps it until sendUserMessage has actually resolved.
    entry.done = true;
    const ctx = entry.ctx;
    clearWorkingMessageSafe(ctx);
    const followUp = !contextIsIdle(ctx);
    if (followUp) {
      // A run started while we waited. Do not remove the queue entry or
      // release its slot before delivery: sendUserMessage may throw
      // synchronously or return a rejected promise. The outbox remains in
      // place for both success recovery and failure rollback.
      try {
        await pi.sendUserMessage(entry.text, { deliverAs: "followUp" });
      } catch {
        await failQueuedDelivery(entry);
        return;
      }
      if (entry.adopted) return;
      const idx = queuedPrompts.indexOf(entry);
      if (idx >= 0) queuedPrompts.splice(idx, 1);
      await releaseEntrySlot(entry);
      // As before, leave the durable record on successful follow-up
      // delivery. Pi persists the follow-up when it is actually consumed;
      // the record is the crash backstop until then.
      return;
    }

    entry.delivered = true;
    try {
      // Await both synchronous throws and asynchronous rejections. The
      // handoff may adopt the entry while this promise is in flight.
      await pi.sendUserMessage(entry.text);
    } catch {
      await failQueuedDelivery(entry);
    }
  }

  /** Roll back a failed send, or retain the only durable copy on a stale UI. */
  async function failQueuedDelivery(entry: QueuedPrompt): Promise<void> {
    // If before_agent_start adopted the slot, the run owns the handoff now;
    // releasing or clearing its marker here would strand the active run.
    if (entry.adopted) return;
    entry.delivered = false;
    entry.done = true;
    clearWorkingMessageSafe(entry.ctx);
    const restored = restoreQueuedEditor(
      entry,
      "Concurrency: could not deliver the queued prompt — text returned to the editor.",
    );
    // The slot was not released before send, so this is the matching
    // rollback/release on every synchronous or asynchronous failure.
    await releaseEntrySlot(entry);
    if (!restored) {
      // Keep the queue entry, slot id (now null), and outbox id. The slot is
      // back in the pool, while the text remains recoverable and /unqueue can
      // retry editor restoration. In particular, never clear the outbox when
      // the editor did not accept the text.
      return;
    }

    // Editor restoration succeeded: this is a terminal cancelled delivery.
    // Clear durability first; if that fails, retain the queue token as a
    // retry backstop rather than losing the record.
    if (entry.outboxId) {
      try {
        await clearOutboxRequest(entry.outboxId);
        entry.outboxId = null;
      } catch {
        return;
      }
    }
    const idx = queuedPrompts.indexOf(entry);
    if (idx >= 0) queuedPrompts.splice(idx, 1);
  }

  pi.on("input", async (event, ctx) => {
    lastCtx = ctx;
    if (isSubagentProcess()) return;
    if (event.source !== "interactive") return;
    // steer/followUp rides an already-running (already-slotted) run.
    if (event.streamingBehavior) return;
    // Slash shapes (skill commands, templates) keep the legacy path; an
    // empty submit is image-only or noise — leave it alone too.
    if (event.text.trim() === "" || event.text.startsWith("/")) return;
    if (event.images && event.images.length > 0) return;
    if (!peekPoolFull()) return; // pool has room: the unchanged legacy path
    const entry: QueuedPrompt = {
      text: event.text,
      ctx,
      controller: new AbortController(),
      done: false,
      delivered: false,
      slotId: null,
      slotAt: 0,
      outboxId: null,
      requestId: newPendingPromptRequestId(),
      adopted: false,
    };
    queuedPrompts.push(entry);
    const mine = gateTail.then(() => runQueuedPrompt(entry));
    gateTail = mine.catch(() => {});
    return { action: "handled" };
  });

  pi.registerCommand("unqueue", {
    description:
      "Cancel the oldest prompt queued for a concurrency slot (text returns to the editor)",
    handler: async (_args, ctx) => {
      const entry = queuedPrompts.find((q) => !q.delivered);
      if (!entry) {
        notifySafe(ctx, "No prompt is queued for a concurrency slot.", "info");
        return;
      }
      if (entry.done && !entry.delivered) {
        // The slot wait/delivery has already finished. Abort alone would have
        // no waiter left to observe it, so finish the cancellation directly;
        // this also retries editor restoration after a stale-context failure.
        await finishCancelled(entry);
        return;
      }
      entry.controller.abort();
    },
  });

  pi.on("before_agent_start", async (event, ctx) => {
    // Defensive self-heal + failed-release drain (see staleSweep). Pi emits
    // this during preflight, before marking the NEW run active, so the
    // current ctx still describes whether an older run is live.
    lastCtx = ctx;
    await staleSweep(ctx);
    if (isSubagentProcess()) return;

    // Input-gate handoff (see pi.on("input") above): a queued prompt that
    // won a slot was delivered with sendUserMessage — ADOPT its held slot
    // as this run's marker instead of acquiring again. Adoption matches on
    // `delivered`, not on prompt text: even when an unrelated run (a
    // command's sendUserMessage tail) starts first, adopting keeps one
    // slot per run exact, and the queued message still gets delivered (it
    // rides that run as follow-up). Clearing slotId first makes the
    // delivery-catch's release a no-op once adopted.
    const handoff = queuedPrompts.find((q) => q.delivered && q.slotId !== null);
    if (handoff) {
      queuedPrompts.splice(queuedPrompts.indexOf(handoff), 1);
      handoff.adopted = true;
      const carried = handoff.slotId;
      handoff.slotId = null;
      handoff.delivered = false;
      heldSlots.push({
        slotId: carried,
        at: Date.now(),
        userWaitDepth: 0,
        outboxId: handoff.outboxId,
      });
      if (carried) setProcessSlotId(carried);
      clearQueueWorkingMessage(ctx);
      return;
    }

    // DURABILITY (pending-prompt outbox — plans/pending-prompt-outbox.md):
    // record the prompt text BEFORE the queue wait begins. Until the run
    // actually starts (and its user message is persisted to the session
    // JSONL) the text exists ONLY in this process's memory, and a queued
    // waiter holds no slot — so a crash during the wait loses the prompt
    // with nothing durable to recover from. Awaiting the record here puts
    // it on disk before the loss window opens; recordPendingPrompt never
    // rejects, so a failure only forfeits the recovery affordance (the run
    // proceeds exactly as today).
    const promptText = typeof event?.prompt === "string" ? event.prompt : "";
    // An empty / whitespace-only prompt (an image-only submission arrives
    // as "") has no text to recover: recording it would later "restore"
    // an empty editor with a noise warning, so no record/clear round-trip
    // happens at all (outboxId stays null).
    let outboxId: string | null = null;
    if (promptText.trim() !== "") {
      const requestId = newPendingPromptRequestId();
      const outboxRes = await recordPendingPrompt({
        prompt: promptText,
        sessionFile: getSessionFilePath(ctx),
        requestId,
        id: requestId,
      });
      notifyPendingPromptOverflow(ctx, outboxRes);
      outboxId = outboxRes.ok ? outboxRes.id : null;
      if (outboxRes.ok && outboxId) {
        registerOutboxRequest(
          outboxId,
          promptText,
          getSessionFilePath(ctx),
          requestId,
        );
      }
    }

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
        // Outbox: same "no settle follows" rule — the settle would have
        // been the clear path, so clear explicitly (the TUI restores the
        // text to the editor from memory; the durable record must not
        // survive a deliberate cancel).
        if (outboxId) await clearOutboxRequest(outboxId);
        return;
      }
      // degraded — nothing held, but the marker still goes on
      // the stack so THIS run's agent_settled pops a no-op instead of a
      // sibling's slot (outboxId rides the marker: the run DOES start,
      // so its settle clears the record)
      heldSlots.push({
        slotId: null,
        at: Date.now(),
        userWaitDepth: 0,
        outboxId,
      });
      if ("degraded" in result) {
        // The acquire degraded — either the queue wait timed out or the
        // slot state/lock failed — and this session runs uncounted against
        // the cap. Say so explicitly (worded per reason): for a timeout
        // the "queued" working message above just stops, which otherwise
        // reads as "started while the limit was reached".
        const line =
          result.reason === "state-error"
            ? "Concurrency slot state/lock failed — this session runs UNCOUNTED against the cap."
            : "Concurrency queue wait ended without a slot — this session runs UNCOUNTED against the cap.";
        notifySafe(ctx, line, "warning");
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
      // A failed release here would orphan a live-pid entry with no memory
      // trace — route it through the retry/retention path.
      await releaseHeldSlot(result.slotId);
      // Outbox: no settle follows a skipped handoff — clear explicitly.
      if (outboxId) await clearOutboxRequest(outboxId);
      return;
    }
    heldSlots.push({
      slotId: result.slotId,
      at: Date.now(),
      userWaitDepth: 0,
      outboxId,
    });
    setProcessSlotId(result.slotId);
  });

  // ── user-wait slot release / re-acquire ──────────────────────────────────
  // See the module header: while the run blocks on a user-wait tool call
  // (human feedback pending) it holds NO slot; the slot comes back (bounded
  // queue wait) when the call returns (or — for gate-prompt tools — when
  // the PROMPT resolves). Both handlers are awaited by pi's event dispatch,
  // so the re-acquire genuinely holds the run back until a slot frees (or
  // the bounded wait degrades to run-anyway).

  // Gate-prompt tools: the user wait lands MID-CALL (the tool prompts, then
  // executes). Their slot handling goes through the gate watcher below
  // instead of the immediate start-release — see the header's GATE-PROMPT
  // TOOLS note. (dangerous_tool's prompt is written by the permission-gate
  // extension's human-wait marker, keyed by this toolCallId.)
  const GATE_PROMPT_TOOLS: ReadonlySet<string> = new Set(["dangerous_tool"]);
  const GATE_WAIT_TICK_MS = 1000;

  /**
   * A registered gate-prompt call. `state` transitions (every transition is
   * a SYNCHRONOUS claim — single-threaded → atomic, so the tick and the end
   * handler can never both release or both re-acquire for one call):
   *   awaiting-prompt → prompt-released  (the tick saw the human-wait marker
   *                                            and claimed the release)
   *   awaiting-prompt → piggybacked      (the slot was already released for an
   *                                            EARLIER user-wait call in this
   *                                            run — this one rides its re-acquire)
   *   prompt-released → reacquiring      (the prompt resolved — marker cleared
   *                                            by the prompt owner — or the end
   *                                            event arrived; the re-acquire
   *                                            is in flight)
   */
  interface GateWaitCall {
    toolCallId: string;
    toolName: string;
    marker: HeldSlot;
    ctx: ExtensionContext;
    state:
      "awaiting-prompt" | "prompt-released" | "piggybacked" | "reacquiring";
  }
  const gateWaitCalls = new Map<string, GateWaitCall>();
  let gateWaitTimer: ReturnType<typeof setInterval> | undefined;

  function startGateTick(): void {
    if (!sessionLifecycleActive || gateWaitTimer) return;
    gateWaitTimer = setInterval(() => tickGateWaits(), GATE_WAIT_TICK_MS);
    gateWaitTimer.unref?.();
  }

  function stopGateTickIfIdle(): void {
    if (gateWaitCalls.size === 0 && gateWaitTimer) {
      clearInterval(gateWaitTimer);
      gateWaitTimer = undefined;
    }
  }

  pi.on("session_shutdown", () => {
    // Neither interval may survive a session replacement. Clear the waiter
    // maps too, so a late tick cannot re-acquire a slot for the old session.
    sessionLifecycleActive = false;
    stopStaleSweep();
    gateWaitCalls.clear();
    userWaitCalls.clear();
    if (gateWaitTimer) {
      clearInterval(gateWaitTimer);
      gateWaitTimer = undefined;
    }
    lastCtx = undefined;
  });

  /**
   * The re-acquire half of the user-wait release (extracted from the end
   * handler): decodes the depth bookkeeping, then queues behind other
   * agents for the slot until the bounded wait gives up (degrade to
   * run-anyway). The CALLER has already claimed the transition
   * synchronously (depth is this call's to release); a run that settled
   * mid-queue drops the fresh slot (nobody would release it).
   */
  async function reacquireAfterUserWait(
    marker: HeldSlot,
    ctx: ExtensionContext,
  ): Promise<void> {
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
    // the marker is popped — drop what we just took (nobody would release
    // it). Retried/retained: a failure here is a live-pid orphan.
    if (!heldSlots.includes(marker)) {
      if (result.slotId !== null) await releaseHeldSlot(result.slotId);
      return;
    }
    if (result.slotId === null) {
      if ("degraded" in result) {
        // Same wording as the initial-acquire degrade: the run now continues
        // UNCOUNTED against the cap for the rest of the run.
        const line =
          result.reason === "state-error"
            ? "Concurrency slot state/lock failed — this session runs UNCOUNTED against the cap."
            : "Concurrency queue wait ended without a slot — this session runs UNCOUNTED against the cap.";
        notifySafe(ctx, line, "warning");
      }
      return; // marker stays null — the run continues uncounted
    }
    marker.slotId = result.slotId;
    marker.at = Date.now(); // keep the self-heal loop from treating it as stale
    setProcessSlotId(result.slotId);
    // If the EARLIER user-wait release's locked write failed, its entry is
    // retried/retained by releaseHeldSlot's queue, so the window where this
    // re-acquire double-holds is now seconds wide, not process-life wide —
    // the sweep drains the old entry without waiting for pid death.
  }

  /**
   * One gate-watcher tick: for each registered gate-prompt call, check the
   * per-process human-wait marker (the file the prompt owner writes around
   * its confirm, keyed by the toolCallId) and move the call along:
   *   - prompt appeared  → release the slot (the run holds nothing while the
   *                        human decides);
   *   - prompt resolved  (marker cleared) → re-acquire the slot (the
   *                        execution phase after an approval is held work,
   *                        and a denial ends the call on the next tick's end
   *                        event anyway).
   * If the marker never appears (no-UI early error, or a prompt that
   * resolved before the first tick) the slot was never released — the end
   * handler finishes the bookkeeping, and holding is always safe.
   */
  function tickGateWaits(): void {
    for (const call of [...gateWaitCalls.values()]) {
      // The run settled (abort/settle popped its marker): nothing to release
      // or re-acquire — agent_settled's cleanup owns the rest.
      if (!heldSlots.includes(call.marker)) {
        gateWaitCalls.delete(call.toolCallId);
        continue;
      }
      if (call.state === "awaiting-prompt") {
        if (!humanWaitActiveFor(call.toolCallId)) continue; // prompt not up yet
        const m = call.marker;
        if (m.userWaitDepth > 0 || m.slotId === null) {
          // The slot is already released for an EARLIER user-wait call in
          // this run (or this is a degraded run that never held one) — ride
          // that call's re-acquire; release nothing, re-acquire nothing.
          call.state = "piggybacked";
          continue;
        }
        // Still on LOAN to a subagent this tick: releasing would drop the
        // child's accounting — retry on the NEXT tick instead (a borrow can
        // end mid-prompt, and holding is the safe direction). Same advisory
        // race class as the start handler's lock-free borrow check.
        if (isSlotBorrowed(m.slotId)) continue;
        // Synchronous claim BEFORE any await (single-threaded → atomic): the
        // end handler can only ever see a post-claim state, so release and
        // re-acquire each happen exactly once.
        m.userWaitDepth = 1;
        const slotId = m.slotId;
        m.slotId = null;
        call.state = "prompt-released";
        // Retried/retained on failure (a failed write here would leak the
        // entry for the life of a long-lived TUI — the user-wait double-
        // hold "accepted failure mode" made permanent by process longevity).
        void releaseHeldSlot(slotId).catch(() => {
          /* never throws — belt only */
        });
        notifySafe(
          call.ctx,
          `Waiting for user feedback (${call.toolName}) — concurrency slot released; re-acquiring when the prompt resolves.`,
          "info",
        );
      } else if (call.state === "prompt-released") {
        // The marker is gone: the prompt owner cleared it in its finally
        // (approved, denied, or aborted — the wait is over either way).
        if (humanWaitActiveFor(call.toolCallId)) continue;
        call.state = "reacquiring"; // synchronous claim — the end event now no-ops
        void reacquireAfterUserWait(call.marker, call.ctx).catch(() => {
          /* a failed re-acquire degrades to running uncounted (acquireSlot never throws: it degrades) */
        });
      }
      // "piggybacked" / "reacquiring": nothing to do this tick.
    }
    stopGateTickIfIdle();
  }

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
    // GATE-PROMPT TOOLS: the wait is mid-call — register with the watcher
    // instead of releasing now (see the header's GATE-PROMPT TOOLS note).
    if (GATE_PROMPT_TOOLS.has(toolName)) {
      if (gateWaitCalls.has(event.toolCallId)) return; // defensive: never double-register
      gateWaitCalls.set(event.toolCallId, {
        toolCallId: event.toolCallId,
        toolName,
        marker,
        ctx,
        state: "awaiting-prompt",
      });
      startGateTick();
      return;
    }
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
    // Retried/retained on failure (repoint inside) — a failed write here
    // would orphan a live-pid entry no memory trace can heal.
    await releaseHeldSlot(slotId);
    notifySafe(
      ctx,
      `Waiting for user feedback (${toolName}) — concurrency slot released; re-acquiring when the tool returns.`,
      "info",
    );
  });

  pi.on("tool_execution_end", async (event, ctx) => {
    if (isSubagentProcess()) return;
    const gateCall = gateWaitCalls.get(event.toolCallId);
    if (gateCall) {
      gateWaitCalls.delete(event.toolCallId);
      // The call finished: the prompt owner has already cleared the marker
      // in its finally (approved, denied, or aborted — endHumanWait runs on
      // every path), or the prompt never went up. If we released the slot
      // for the prompt, claim the re-acquire now (the tick no-ops on the
      // claimed state); if the prompt never appeared, the slot was never
      // released — nothing to do (conservative). "reacquiring" means the
      // tick already claimed it — the re-acquire is in flight; "piggybacked"
      // rides the earlier call's re-acquire.
      if (gateCall.state === "prompt-released") {
        gateCall.state = "reacquiring";
        await reacquireAfterUserWait(gateCall.marker, gateCall.ctx);
      }
      stopGateTickIfIdle();
      return;
    }
    const marker = userWaitCalls.get(event.toolCallId);
    if (!marker) return; // start was not counted (see userWaitCalls note)
    userWaitCalls.delete(event.toolCallId);
    await reacquireAfterUserWait(marker, ctx);
  });

  pi.on("agent_settled", async (_event, ctx) => {
    // Pi has cleared its active-run flag before this event. Retain the
    // current context for the timer's idle check and trailing stale sweep.
    if (ctx) lastCtx = ctx;
    // LIFO: pops this run's own marker (see the heldSlots note above).
    const held = heldSlots.pop();
    if (held) {
      // Drop any still-tracked user-wait calls of the settled run (e.g. a
      // tool end that never fired because the run was aborted mid-wait) so
      // the map never grows unboundedly.
      for (const [id, marker] of userWaitCalls) {
        if (marker === held) userWaitCalls.delete(id);
      }
      // Same for gate-prompt calls: a settled run's pending gate watcher
      // entries are dead (its marker is off the stack, so there is nothing
      // to release or re-acquire — the tick's heldSlots check would drop
      // them within a second, but a settle is the authoritative point).
      for (const [id, call] of gateWaitCalls) {
        if (call.marker === held) gateWaitCalls.delete(id);
      }
      stopGateTickIfIdle();
      // Pending-prompt outbox: a SETTLED run definitely persisted its user
      // message (the message_end dispatch — the only persistence point —
      // precedes any model work), so the durable record is done: clear it.
      // Fire-and-forget: a clear must not delay the settle (the TTL reaper
      // is the backstop; clearPendingPrompt never throws). The persisted
      // transition retains the request's occurrence tombstone.
      if (held.outboxId) void clearOutboxRequest(held.outboxId, true);
    }
    // A null marker (degraded run, or a run whose slot was released for a
    // user-wait tool and not yet re-acquired) releases nothing.
    if (held?.slotId) await releaseHeldSlot(held.slotId);
    // Every settle is a cheap chance to free a skipped-settle slot and to
    // retry any parked failed release (idle processes: the unref'd sweep
    // timer covers them).
    await staleSweep(ctx);
  });

  // ── crash recovery: prompts lost while queued ───────────────────────────
  // The pending-prompt outbox (plans/pending-prompt-outbox.md): a process
  // that CRASHED while its prompt sat in the preflight queue (or between
  // run start and settle) left a dead-pid entry in the shared state file.
  // When a top-level pi process opens the SAME session file, restore the
  // unrecovered text to the TUI editor — restore-to-editor, never
  // auto-resubmit (a crash may have been an intentional kill, and a silent
  // resubmit would re-trigger a paid model run without a live human).

  /**
   * The session file's user-message text-hash multiset (newest first, capped
   * at 500 user-message occurrences) — the recovery DEDUPE counts: each
   * persisted occurrence clears at most one matching outbox entry. An entry
   * whose text is already a user message in this session was persisted
   * before the crash (crash after the run started, before its settle cleared
   * the entry) and must not be restored again. Reads the READ-ONLY manager
   * snapshot; never throws.
   */
  function sessionTextKey(text: string): string {
    // Hashing avoids retaining up to 500 complete user messages (some of
    // which can be multi-megabyte tool/prompt payloads) in the dedupe counts.
    return createHash("sha256").update(text, "utf8").digest("hex");
  }

  function recoveryTextKey(entry: PendingPromptEntry): string {
    // New records carry a hash of the complete prompt, so durable byte
    // truncation cannot change occurrence identity. Legacy records fall back
    // to hashing their stored payload.
    return entry.promptHash ?? sessionTextKey(entry.prompt);
  }

  function sessionUserTexts(ctx: ExtensionContext): Map<string, number> {
    const out = new Map<string, number>();
    let messages = 0;
    const add = (key: string): void => {
      out.set(key, (out.get(key) ?? 0) + 1);
    };
    let entries: unknown;
    try {
      entries = ctx.sessionManager?.getEntries?.();
    } catch {
      return out;
    }
    if (!Array.isArray(entries)) return out;
    for (let i = entries.length - 1; i >= 0 && messages < 500; i--) {
      const e = entries[i] as {
        type?: string;
        message?: { role?: string; content?: unknown };
      };
      if (!e || e.type !== "message") continue;
      if (e.message?.role !== "user") continue;
      const content = e.message.content;
      if (typeof content === "string") {
        if (content) {
          add(sessionTextKey(content));
          messages++;
        }
      } else if (Array.isArray(content)) {
        // Hash the same concatenation as the old filter/map/join(""), but
        // never materialize that intermediate full-text string.
        const hash = createHash("sha256");
        let textLength = 0;
        for (const block of content) {
          if (
            !block ||
            typeof block !== "object" ||
            (block as { type?: unknown }).type !== "text" ||
            typeof (block as { text?: unknown }).text !== "string"
          ) {
            continue;
          }
          const text = (block as { text: string }).text;
          hash.update(text, "utf8");
          textLength += text.length;
        }
        if (textLength > 0) {
          add(hash.digest("hex"));
          messages++;
        }
      }
    }
    return out;
  }

  pi.on("session_start", async (_event, ctx) => {
    // Same guard as the record path: subagent processes hold no session
    // slot and own no TUI (their mode is not "tui" — the restore below
    // would be a no-op, but don't touch the outbox at all from them).
    if (isSubagentProcess()) return;
    // A session replacement stops both intervals on shutdown; resume the
    // active-session stale sweep as soon as the replacement session starts.
    sessionLifecycleActive = true;
    startStaleSweep();
    if (gateWaitCalls.size > 0) startGateTick();
    const file = getSessionFilePath(ctx);
    if (!file) return; // in-memory session: nothing to match against
    // GONE-owner entries (dead pid, or recycled pid — the outbox's
    // NON-BLOCKING lost set: the SAME rule the fleet view applies, no
    // drift) for THIS session file = the crash candidates. An in-flight
    // owner (live, unrecycled pid) still owns its entry (it clears on
    // settle/abort) and never appears in the lost set.
    // Crash candidates, two kinds:
    //   • EXACT match — a lost entry for THIS session file: a PERSISTED
    //     session that crashed mid-queue and is now reopened by path
    //     (--session), or a resumed session that always had this file.
    //     Restored as before.
    //   • ORPHAN claim — a lost entry for a DIFFERENT session path that
    //     WAS NEVER CREATED on disk, in the SAME project directory (the
    //     path encodes the cwd: <agentDir>/sessions/<encoded-cwd>/<id>).
    //     This is the brand-new session that queued a prompt then crashed
    //     before its first message was written: pi creates the .jsonl
    //     LAZILY, so that originating session is invisible to
    //     --continue/--resume and an EXACT match could NEVER recover the
    //     text — it would sit stranded until the 7-day TTL. Claim it into
    //     the current editor instead. Two guardrails: an entry whose file
    //     EXISTS on disk is NOT claimed (that is a real, resumable session
    //     — recover it by resuming THAT session, never steal it into the
    //     wrong one), and another project's orphan is left for that
    //     project's next open. Owners here are already gone (the lost
    //     set), so a claim can never race a live process.
    const projectDir = dirname(file);
    const orphanIds = new Set<string>();
    let recoveryEntries: PendingPromptEntry[];
    try {
      // The fleet's default view is a bounded preview. Recovery needs the
      // complete prompt for transcript dedupe and editor restoration, plus
      // persisted tombstones for same-text occurrence accounting.
      recoveryEntries = await lostPendingPromptsAsync({ full: true });
      pruneRecoveryLedger(outboxRequestMetadata);
      pruneRecoveryLedger(persistedRecoveryTombstones);
      for (const e of recoveryEntries) {
        if (isPersistedRecoveryEntry(e) && e.sessionFile === file) {
          rememberPersistedRecoveryEntry(e);
        }
      }
    } catch {
      return; // recovery must never break session start
    }
    const tombstones = [...persistedRecoveryTombstones.values()].filter(
      (e) => e.sessionFile === file,
    );
    // Tombstones are ledger records, not restoration candidates. Only active
    // gone-owner entries participate in the usual exact/orphan matching.
    const entries = recoveryEntries
      .filter((e) => !isPersistedRecoveryEntry(e))
      .filter((e) => {
        if (e.sessionFile === file) return true; // EXACT
        if (
          typeof e.sessionFile === "string" &&
          dirname(e.sessionFile) === projectDir &&
          !existsSync(e.sessionFile) // never-created ORPHAN
        ) {
          orphanIds.add(e.id);
          return true;
        }
        return false;
      });
    if (entries.length === 0) return;
    // Hash both sides so large persisted prompts do not remain in the
    // dedupe multiset after this recovery pass.
    let persisted: Map<string, number>;
    try {
      persisted = sessionUserTexts(ctx);
    } catch {
      // A replaced session context must not break session_start; leave the
      // durable entries available to the fleet and a later recovery attempt.
      return;
    }
    const lost: PendingPromptEntry[] = [];
    const alreadyPersisted: PendingPromptEntry[] = [];
    const consumeOccurrence = (key: string): boolean => {
      const remaining = persisted.get(key) ?? 0;
      if (remaining <= 0) return false;
      if (remaining === 1) persisted.delete(key);
      else persisted.set(key, remaining - 1);
      return true;
    };

    // A tombstone belongs to the request that actually produced its
    // occurrence. Reserve those occurrences FIRST, oldest request first;
    // only then may an active same-text request consume a transcript item.
    // This remains correct when the older active entry was cleared after
    // delivery in an earlier process.
    const orderedTombstones = [...tombstones].sort((a, b) =>
      a.submittedAt.localeCompare(b.submittedAt),
    );
    const tombstoneKeys = new Set(
      orderedTombstones.map((e) => recoveryRequestKey(e)),
    );
    for (const e of orderedTombstones) {
      consumeOccurrence(recoveryTextKey(e));
    }

    // Consume the remaining transcript occurrences per active request,
    // oldest first. Same-text requests remain independent: one occurrence
    // can clear at most one active request.
    const orderedEntries = [...entries].sort((a, b) =>
      a.submittedAt.localeCompare(b.submittedAt),
    );
    for (const e of orderedEntries) {
      // Orphan entries belong to a session file that was never created. They
      // must not consume occurrences from the currently opened exact session;
      // only exact-session entries participate in transcript dedupe.
      if (e.sessionFile !== file) {
        lost.push(e);
        continue;
      }
      // A retry can leave an active copy alongside its durable tombstone.
      // It is the same request, not another occurrence to allocate.
      if (tombstoneKeys.has(recoveryRequestKey(e))) {
        alreadyPersisted.push(e);
      } else if (consumeOccurrence(recoveryTextKey(e))) {
        alreadyPersisted.push(e);
      } else {
        lost.push(e);
      }
    }
    // Already in the transcript (crash after the run started): atomically
    // clear the waiter and retain its persisted tombstone before returning.
    await Promise.all(
      alreadyPersisted.map((e) =>
        clearOutboxRequest(e.id, true, e).catch(() => {}),
      ),
    );
    if (lost.length === 0) return;
    if (ctx.mode === "tui" && contextUIState(ctx) === "yes") {
      let current;
      try {
        current = ctx.ui.getEditorText?.();
      } catch {
        current = "";
      }
      if (current.trim() === "") {
        // Restore (oldest first — submission order) and drop the entries:
        // the text is now live in the user's editor, same semantics as the
        // Esc-cancel restore. A restore failure keeps the entries (the
        // fleet view still shows them; the next open retries).
        const text = lost
          .sort((a, b) => a.submittedAt.localeCompare(b.submittedAt))
          .map((e) => e.prompt)
          .join("\n\n");
        let restored = false;
        try {
          ctx.ui.setEditorText(text);
          restored = true;
        } catch {
          // restore failed (broken TUI): keep the entries (the fleet view
          // still shows them; the next open retries) and fall through to
          // the info notice below
        }
        if (restored) {
          const orphanRestored = lost.filter((e) => orphanIds.has(e.id)).length;
          const origin =
            orphanRestored > 0
              ? ` (${orphanRestored} from a session that never started — its file was never created, so it could not be resumed)`
              : "";
          notifySafe(
            ctx,
            (lost.length === 1
              ? "Recovered a prompt that was queued for a concurrency slot when a process crashed"
              : `Recovered ${lost.length} prompts that were queued for a concurrency slot when a process crashed`) +
              ` — restored to the editor, resubmit when ready.${origin}`,
            "warning",
          );
          await Promise.all(
            lost.map((e) => clearOutboxRequest(e.id).catch(() => {})),
          );
          return;
        }
      }
    }
    // Not restorable right now (non-TUI mode, or the editor already has
    // text): keep the entries — the fleet view still shows them, and a
    // later TUI open with an empty editor restores. Tell the user once.
    notifySafe(
      ctx,
      `Unrecovered queued prompt${lost.length > 1 ? "s" : ""} from a crashed process ${lost.length > 1 ? "are" : "is"} waiting in this project — see the webui fleet view.`,
      "info",
    );
  });
}
