# Pending-prompt outbox: durable recovery for prompts queued on the concurrency slot

Status: **IMPLEMENTED** (divergences listed under "Implementation notes").

## Problem (verified)

When the global max-concurrency cap is hit, a submitted prompt is held in
**preflight**: `prompt()` stores it in the in-memory `_pendingPrompt` marker
and runs `before_agent_start`, where the concurrency extension blocks in
`acquireSlot` for up to the bounded queue wait (10 min default, 1 h clamped).

The prompt text exists **only in process memory** during that window:

1. The user message is persisted to the session JSONL only when the run
   actually starts (bundle: `message_end` for role `user` →
   `sessionManager.appendMessage`). The preflight-cancel patch documents the
   same: a preflight-cancelled prompt "was never persisted" (E2E A2 asserts
   `messageCount=0`).
2. A queued waiter holds **no slot** — `little-coder-concurrency.json` only
   records acquired slots (`{slotId, pid, startedAt}`); a process sitting in
   the queue has no on-disk footprint at all.
3. The Esc path restores the text to the editor from memory
   (`cancelPendingPrompt()` returns `pending.text`) — useful only while the
   process is alive.

So a crash (SIGKILL / OOM-kill / power loss) while queued loses the prompt
permanently — worst when the pool is saturated, i.e. exactly when the queue
is non-empty.

## Design (decided)

**Outbox**: `<agentDir>/little-coder-pending-prompts.json`, same conventions
as the concurrency state file (shared `updateSettingsFile` lock protocol,
dead-pid liveness reaper, object-root wrapper, fail-safe: every op never
rejects). Entry: `{id, pid, prompt, sessionFile, submittedAt}`. One entry per
pid (a process holds at most one in-flight preflight; re-record replaces).

- **Record** — concurrency extension `before_agent_start`, top-level
  processes only, `await`ed as the FIRST statement after the subagent guard
  (before the self-heal loop, before `acquireSlot`): the text is on disk
  before the queue wait begins. The residual loss window (submit → disk
  write) is sub-millisecond and unavoidable for any disk-durable design.
  Record failure (lock exhaustion) degrades to today's behavior silently —
  the run proceeds; recovery is an affordance, never a gate.
- **Clear** — two paths, both under the same LIFO `heldSlots` discipline:
  - preflight ABORTED (Esc / `session.abort()`): the aborted result pushes no
    marker (existing invariant), so the extension clears its entry explicitly
    before returning. Same for the micro-race path (slot won, handoff
    skipped): explicit clear, no marker.
  - run STARTED: the pushed `HeldSlot` marker gains `outboxId`; `agent_settled`
    (fires for every started run, success/error/abort — same "exactly once
    per run" guarantee as slot release) clears it. Settled ⇒ the user
    message is definitely persisted (its `message_end` dispatch — the only
    persistence point — precedes any model work), so dropping the entry
    there is safe. A crash between persist and settle leaves a dead-pid
    entry for text that IS in the transcript — the recovery dedupe below
    drops it silently.
- **Recover (restore-to-editor, decided UX — never auto-resubmit)** —
  `session_start` handler (top-level only): read the outbox lock-free, keep
  entries with `!pidAlive(pid)` (dead owner = the crash case; a live pid
  still owns its entry) and `sessionFile === ctx.sessionManager.getSessionFile()`.
  Dedupe each entry's text against the session file's user messages
  (`ctx.sessionManager.getEntries()`, last 500 user texts):
  - text already in the transcript → drop the entry silently (crash after
    persist);
  - text NOT in the transcript → if `ctx.mode === "tui"` and the editor is
    empty: `ctx.ui.setEditorText(...)` (multiple unrecovered entries join
    oldest-first with a blank line) + a `Warning:` notify, then drop the
    entries. If the editor is non-empty or the mode is not TUI: keep the
    entries (no nagging re-restore; the next TUI open with an empty editor
    restores) and notify once.
    Recovery never blocks or breaks session start (whole handler try/caught).
    Auto-resubmit was rejected: it re-triggers a paid model run without a live
    human, and the crash may have been an intentional kill.
- **TTL**: entries older than 7 days (`PENDING_PROMPT_TTL_MS`) are reaped
  under the lock on every RMW — regardless of owner state (BUG L-1 fix:
  the originally documented "live-pid entries always survive reaping" was
  wrong for the tolerance-window ghost case — a pid recycled within
  ~5 s of submission keeps the owner-gone verdict false forever, so a
  gone-gated TTL could never reap the entry; the queue wait is bounded to
  1 h, so a 7-day-old "in-flight" entry is abandoned by definition).
- **Webui fleet view**: `buildFleetSnapshot()` gains `lostPrompts` (dead-pid
  entries, read once per snapshot) with `{pid, sessionFile, submittedAt,
prompt}`; the fleet panel renders a compact "lost queued prompts" section
  (truncated preview + expandable full text) when non-empty. This is the
  operator path when no TUI reopens the session. `lostPendingPrompts()` in
  the shared module keeps the liveness rule in one place.

**No pi chunk patches**: everything runs on existing extension events
(`before_agent_start` carries `event.prompt` + `event.images`; `session_start`,
`agent_settled`; `ctx.sessionManager.getSessionFile()/getEntries()`;
`ctx.ui.setEditorText()/getEditorText()`). Zero new maintenance surface on
`patch-node-modules.mjs`.

Scope: the preflight concurrency queue only. The mid-run steering/follow-up
queues are the same in-memory loss class (lost on a mid-RUN crash) but are a
separate follow-up — they have no dedicated wait window to instrument and
their recovery point (mid-run) has different dedupe semantics.

## Tests

- `pending-prompt-outbox.test.ts` (unit): record → entry on disk; list;
  clear; same-pid replace; past-TTL reaping regardless of owner verdict;
  malformed file → `[]`; `lostPendingPrompts` filters by liveness.
  `pending-prompt-outbox-ghost.test.ts`: the tolerance-window ghost case
  (owner verdict false + past TTL ⇒ reaped — Bug L-1 regression).
- `concurrency/index.test.ts`:
  - queued preflight records an outbox entry BEFORE `acquireSlot` runs;
  - aborted preflight (Esc) clears its entry, pushes no marker;
  - micro-race abort (slot won, signal aborted) clears entry + releases slot;
  - `agent_settled` clears the settled run's entry (and only that run's);
  - degraded run still records + clears at settle;
  - `session_start` recovery: dead-pid + matching file + empty editor →
    `setEditorText(text)` + warning + entry dropped; text already in
    transcript → dropped silently, no editor touch; editor busy / non-TUI →
    entry kept + notice; subagent process → no-op; live-pid entries ignored.
- **E2E** `scripts/concurrency-queued-crash-e2e.mjs` (hermetic, mirrors the
  preflight-cancel E2E: real pi RPC child, real extension, cap=1, pool
  pre-filled by a live foreign slot, dead model endpoint):
  - Q1 while the prompt sits in the queue the outbox file holds
    `{pid: child, prompt, sessionFile}` (durability: on disk, not in memory);
  - Q2 `kill -9` of the child → the entry survives with a dead pid;
  - Q3 `lostPendingPrompts()` (and `buildFleetSnapshot`-shaped read) reports
    it.

## Implementation notes (divergences from this draft)

- **No-clobber on a malformed outbox file.** `recordPendingPrompt` goes through
  the shared `updateSettingsFile` locked writer, which REFUSES to overwrite a
  malformed existing file (same fail-safe as settings.json). A corrupted
  outbox file therefore makes records fail with `{ok:false}` (the run
  proceeds; the file is left for the operator) rather than self-healing on
  the next RMW. The writer's `{ok}` result is checked — the first draft
  silently reported success (bug caught by the unit tests).
- **The session file path is precomputed but the file is lazy.** pi's session
  manager assigns the JSONL path at session START but creates the file on
  first append. While queued (nothing persisted) the recorded `sessionFile`
  path may point at a not-yet-existing file. That is fine: recovery matches
  `e.sessionFile === ctx.sessionManager.getSessionFile()` only when a process
  OPENS that file (resuming), by which point it exists. The E2E asserts the
  path is under the hermetic agent dir, not that the file exists.
- **The fleet wire format omits the entry `id`.** `buildFleetSnapshot()`
  maps entries to `{pid, sessionFile, submittedAt, prompt}` — the browser has
  no clear operation, so the clear-target id stays server/TUI-side.
- **E2E env note:** the driver script must set `PI_CODING_AGENT_DIR` on
  ITSELF as well as on the child — the shared modules resolve state-file
  paths from the env at CALL time, so `lostPendingPrompts()` /
  `buildFleetSnapshot()` invoked from the script would otherwise read the
  real `~/.pi/agent`.
- **Zombie liveness:** a SIGKILLed child is a zombie until the driver reaps
  it (node does on the `exit` event); `pidAlive` (kill -0) is only correct
  AFTER reap. The E2E awaits `exit` before asserting the dead-pid filter.
- **Empty prompts are not recorded, and the self-heal shift clears the
  stale marker's outboxId.** (a) An empty or whitespace-only
  `event.prompt` (image-only submissions arrive as `""`) skips
  `recordPendingPrompt` entirely: there is no text to recover, and crash
  recovery "restoring" an empty editor with a warning would be noise —
  `outboxId` stays `null`, so no record/clear round-trip happens at all.
  (b) The 10-minute self-heal shift in `before_agent_start` now clears
  the shifted marker's `outboxId` fire-and-forget: the stale run already
  started (its user message is persisted, so the recovery's transcript
  dedupe would drop it anyway), so clearing here makes the "every
  outboxId is explicitly cleared on every no-settle path" invariant
  total; the TTL reaper remains the backstop.
