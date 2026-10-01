# Concurrency queue: make the preflight wait visible + cancelable

Status: **IMPLEMENTED** (pi 0.85.1, bundle chunk `chunk-JVUZSMYM.js`).
Implementation notes (divergences from this draft):

- the slot accounting is an IN-PROCESS LIFO marker stack (`heldSlots` in the
  concurrency extension), not a `slotWaitPids` state-file field (that design
  was speculative — no such field exists upstream); the abort invariant is
  about the in-process stack (an aborted acquire pushes no marker, because no
  `agent_settled` will ever follow a cancelled preflight);
- the pi patch captures the pending-prompt controller in a call-local
  (`pendingPrompt`) because `cancelPendingPrompt()` clears the field before
  `prompt()` reaches its handoff check (caught by the E2E A2 assertion);
- 14 chunk patches (one more than the draft: the call-local declaration);
- verification: `scripts/concurrency-preflight-cancel-e2e.mjs`
  (`npm run test:concurrency-preflight-cancel`), assertions A1–A4 below.

## Problem

When the global max-concurrency cap is hit, `before_agent_start` (concurrency
extension) holds the prompt in **preflight** — before `_runAgentPrompt`. In the
TUI that means:

1. The prompt is **invisible** until a slot frees: `pendingMessageCount` is 0,
   no working indicator, no JSONL entry, nothing in the UI.
2. It **cannot be cancelled**: `session.abort()` / TUI Esc are no-ops before a
   run starts; `ctx.abort()` (extension abort) maps to
   `restoreQueuedMessagesToEditor({abort:true})` → `agent.abort()` → no-op;
   `ctx.signal` is `agent.signal` = `undefined` while preflight runs, so
   `acquireSlot`'s `signal` is unused.
3. A second prompt submitted while the first is held starts a **second,
   invisible preflight** (both call `before_agent_start`; the loser's
   `agent.prompt()` throws "Agent is already processing" → message lost or
   duplicated).
4. `ctx.signal` also means the **mid-run user-wait re-acquire** wait is
   uncancelable (Esc aborts the run mid tool-call, mid-stream).

## Design (decided)

- **AgentSession (pi core, patched via postinstall — bundle chunk + not the
  stale dist copies)**: add a `_pendingPrompt = { controller, text }` marker
  set when `prompt()` finishes queue-gating and is held through the whole
  preflight (validation, compaction check, `before_agent_start`).
  - `prompt()` submissions while `isPromptPending` join the steering queue
    (default `steer`) instead of racing a second preflight.
  - `isPromptPending` getter; `cancelPendingPrompt()` aborts the controller
    and returns the text (for editor restore); the handoff to
    `_runAgentPrompt` is skipped when the signal was aborted.
  - `pendingMessageCount` includes the pending prompt.
  - `session.abort()` + `dispose()` cancel it; `getSignal` returns
    `agent.signal ?? _pendingPrompt.controller.signal` (fixes #4 too).
- **InteractiveMode (TUI, same chunk)**:
  - Esc: `isStreaming` → abort run; else `isPromptPending` →
    `cancelPendingPromptUi()` (restore text + queued messages to editor,
    status "Cancelled queued message"); else existing bash/queue paths.
  - Submit while pending → `prompt(..., {streamingBehavior:"steer"})` →
    visible steering queue.
  - Extension `abortHandler` + shortcut-ctx `abort` → cancel pending first.
  - `setWorkingMessage` while a prompt is pending → show the working
    indicator live (visibility while queued for a slot).
- **Concurrency extension**: when `acquireSlot` resolves `aborted`, push NO
  `heldSlots` marker (the cancelled preflight never runs, so no
  `agent_settled` follows it; a pushed marker would desync the LIFO stack and
  leak the real slot until process death / the 10-minute self-heal).
  The degraded (timeout) path still pushes its marker — that run does start.
  Queue line gains an "— Esc to cancel" hint (matches pi's own
  "Retrying … (esc to cancel)" indicator pattern).
  - **Micro-race hardening**: after a SUCCESSFUL acquire, re-check
    `ctx.signal?.aborted`. The preflight may have been cancelled in the gap
    between the slot win and the bundle's handoff check; `ctx.signal` IS the
    pending-prompt controller's signal and `aborted` is monotonic, so an
    aborted signal here means the handoff WILL skip the run — release the
    just-won slot and push no marker (a marker would leak this REAL slot
    until process death / self-heal). Closes the residual window left by the
    bundle-only handoff check.

## Patch-target note

The `pi` bin runs `dist/bundle/cli.js` → version-hashed
`dist/bundle/chunks/chunk-*.js`; `dist/core/*.js` +
`dist/modes/interactive/*.js` are **not the runtime** (and diverge from the
chunk build). Patches therefore target the chunk, resolved dynamically by a
stable anchor (the chunk filename is hashed per upstream version).

## Tests

- Patcher test suite (`scripts/patch-extension-notifications.test.mjs`):
  14 chunk patches (match + idempotence) and a `node --check` on the patched
  chunk (catches brace/semicolon breakage that text-matching misses).
- `concurrency/index.test.ts`: updated queue-line wording ("— Esc to cancel")
  - new "an aborted acquire pushes NO marker" regression test.
- **E2E** `scripts/concurrency-preflight-cancel-e2e.mjs` (hermetic: real pi
  RPC process + real extension + real state file; cap=1 with the pool
  pre-filled by one live foreign slot; dead model endpoint; no network):
  - A1 the queued prompt is VISIBLE (`get_state`: not streaming,
    `pendingMessageCount=1` — pre-fix: 0);
  - A2 RPC `abort` CANCELS it (`pendingMessageCount=0`, `messageCount=0` —
    not persisted; pre-fix: abort was a no-op and the prompt eventually ran);
  - A3 a second prompt while the first is held joins the VISIBLE steering
    queue (`pendingMessageCount=2`, immediate RPC ack; pre-fix: a second
    racing preflight);
  - A4 after the held run acquires the freed slot and settles, ZERO slots
    remain for the child pid (no phantom-marker desync).
- `test:concurrency-race` was REWRITTEN to the new semantics: with the
  preflight gate the fire-and-forget pipeline tail no longer races — the
  second message joins the followUp queue and both messages run inside ONE
  agent run under ONE slot (the agent loop drains followUps at turn
  boundaries). New assertions: S1 max one simultaneous slot (a two-slot
  state would mean the gate regressed); S3 both fire-and-forget messages
  appear in the session transcript (pre-fix the loser's message was lost);
  S2 zero leftover slots after the settle (the original leak assertion).
- `test:concurrency-cross-process` unchanged and passing.
