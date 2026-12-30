/** Fleet snapshot assembly from the shared Web-UI state stores. */

import { readFileSync } from "node:fs";
import { readWebUiState } from "../_shared/webui-state.mjs";
import {
  concurrencyStatePath,
  degradedPids,
  pidAlive,
} from "../_shared/concurrency.mjs";
import { lostPendingPromptsAsync } from "../_shared/pending-prompt-outbox.mjs";
import { listDangerousCallsAsync } from "../_shared/dangerous-calls.mjs";

/**
 * One fleet snapshot: the live owner, live members (dead pids filtered)
 * with `slotHeld`/`slotDegraded`/instance `token` merged from the
 * concurrency file, and `lostPrompts` — the pending-prompt outbox entries
 * whose owner is gone (dead OR recycled pid).
 * @typedef {{
 *   owner: { pid: number, [k: string]: unknown } | null,
 *   members: Array<{
 *     pid: number,
 *     startedAt: unknown,
 *     cwd: unknown,
 *     sessionFile: string | null,
 *     sessionName: string | null,
 *     mode: unknown,
 *     parentPid: unknown,
 *     subagent: boolean,
 *     slotHeld: boolean,
 *     slotDegraded: boolean,
 *     token: string
 *   }>,
 *   lostPrompts: Array<{
 *     pid: number,
 *     sessionFile: string | null,
 *     submittedAt: string,
 *     prompt: string
 *   }>,
 *   dangerous: Array<{
 *     sessionId: string,
 *     pid: number,
 *     count: number,
 *     lastCommand: string,
 *     lastDecision: string,
 *     lastSeen: string
 *   }>
 * }} FleetSnapshot
 */

/**
 * Build the current fleet snapshot for `fleet.update`: the live owner +
 * live members (dead pids filtered) with `slotHeld` merged in from the
 * concurrency file (running/idle display — read-only, no separate state
 * channel), plus `lostPrompts` — the pending-prompt outbox entries whose
 * owner is GONE (dead pid OR recycled pid — the non-blocking probe;
 * plans/pending-prompt-outbox.md): prompts that were queued for a
 * concurrency slot when their process crashed and have not been recovered
 * yet (the fleet view is the operator path; the TUI session_start handler
 * owns restore-to-editor). Read once per snapshot, like the other state
 * files. ASYNC (the lost-prompts verdict is the non-blocking probe); never
 * rejects (every failure degrades — liveness-only lost set, members/owner
 * intact).
 * @returns {Promise<FleetSnapshot>}
 */
export async function buildFleetSnapshot() {
  const state = readWebUiState();
  const owner = state && state.owner ? { ...state.owner } : null;
  // Read each state file ONCE per snapshot, not once per member: N members
  // must not mean N reads+parses of the concurrency file.
  const holding = slotsHolding();
  const degraded = degradedPids();
  const members = (state ? state.members : [])
    .filter((m) => pidAlive(m.pid))
    .map((m) => ({
      pid: m.pid,
      startedAt: m.startedAt,
      cwd: m.cwd,
      sessionFile: m.sessionFile ?? null,
      sessionName: m.sessionName ?? null,
      mode: m.mode,
      parentPid: m.parentPid,
      // Subagent flag (UI grouping under the parent's screen): pass
      // through the stored boolean only (the store keeps it as literal
      // true; absent for TUI/web-rpc members).
      subagent: m.subagent === true,
      slotHeld: holding.has(m.pid),
      // Degraded-run marker: this process ran (or is running) at least one
      // request WITHOUT a slot (queue-wait timeout / state failure). The
      // fleet view flags it "uncounted" instead of showing it misleadingly
      // idle while such a run is in flight. Reaped by pid liveness.
      slotDegraded: degraded.has(m.pid),
      // Per-process instance token (pid-recycling defense): carried in the
      // snapshot so the ops/tail handlers validate against it under the
      // shared lock at delivery time (the browser never sends it). It rides
      // the fleet.update frame too — harmless: the browser is loopback-only
      // and any local process can already read the state file.
      token: m.token,
    }));
  // Lost-while-queued prompts (gone owner pids — dead OR recycled — the
  // crash-recovery set). One shared read + one NON-BLOCKING verdict pass
  // per snapshot (the probe is memoized / in-flight-deduped process-wide:
  // at most one ps per distinct crashed owner per second); the fleet view
  // renders it as its own section so an operator can see/re-copy a lost
  // prompt even when no TUI reopens the crashed session. Live-owner
  // entries are excluded (the owner is still holding them in preflight —
  // not lost).
  const lostPrompts = (await lostPendingPromptsAsync()).map((e) => ({
    pid: e.pid,
    sessionFile: e.sessionFile,
    submittedAt: e.submittedAt,
    prompt: e.prompt,
  }));
  // Dangerous-scope flags (whatever the outcome): one record per session
  // that ran a dangerous-scope bash command this window (dead/aged ones
  // reaped by the same async probe pass). The browser keys these to
  // member cards by pid for the ⚠ badge.
  const dangerous = (await listDangerousCallsAsync()).map((r) => ({
    sessionId: r.sessionId,
    pid: r.pid,
    count: r.count,
    lastCommand: r.lastCommand,
    lastDecision: r.lastDecision,
    lastSeen: r.lastSeen,
  }));
  return { owner, members, lostPrompts, dangerous };
}

/** Pids currently holding a concurrency slot (never throws). */
function slotsHolding() {
  const out = new Set();
  try {
    const doc = JSON.parse(readFileSync(concurrencyStatePath(), "utf-8"));
    if (doc && Array.isArray(doc.slots)) {
      for (const s of doc.slots) {
        if (s && typeof s === "object" && pidAlive(s.pid)) out.add(s.pid);
      }
    }
  } catch {
    // no concurrency file / malformed → nobody marked running
  }
  return out;
}
