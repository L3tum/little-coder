import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { harnessIntervention } from "../_shared/intervention.ts";
import { isSubagentProcess } from "../_shared/subagent-process.ts";
import { humanWaitActiveFor } from "../_shared/human-wait.mjs";

// Per-tool-call timeout: every tool call that runs longer than the limit
// (default 30 minutes) stops the run via ctx.abort() — the same harness
// intervention mechanism as turn-cap (turn limit) and loop-guard (tier-2
// step loop).
//
// Why run-abort and not a per-call error result: pi's extension surface has
// no per-tool-call cancellation — the only lever a handler can pull is the
// RUN's AbortController (ctx.abort → Agent.abort → activeRun controller).
// Aborting the run is exactly what a user Ctrl+C/Esc does, and the built-in
// tools honor the run signal: bash KILLS THE PROCESS TREE (utils/shell.js
// killProcessTree on the "abort" event — so a hung `npm run dev`-style
// command dies, not just its wrapper) and returns "Command aborted"; the
// other built-ins throw on the signal or are instant. Tools that ignore the
// signal entirely would hang a user-initiated abort just the same, so this
// extension is strictly no worse than the manual escape hatch it automates.
//
// Mechanics:
//   tool_execution_start → arm a one-shot wall-clock timer per toolCallId
//   tool_execution_end   → clear it (fires for EVERY start, even the
//                          blocked/aborted immediate-error paths — the agent
//                          loop emits start and end as a pair around
//                          prepareToolCall/executePreparedToolCall)
//   human-wait re-arm    → a FIRED timer that finds its call blocked on a
//                          HUMAN (the per-process human-wait marker, written
//                          by the sandbox gate prompt / dangerous_tool
//                          confirmation under the in-flight toolCallId) does
//                          not abort: it re-arms for another full limit. A
//                          human wait is unbounded BY design (the same
//                          reason ask_user itself is excluded by name);
//                          the re-check happens at every firing, so a call
//                          that is CPU-busy before the wait is still capped
//                          for the busy part, and the wait stops counting
//                          the moment the prompt is up (and the execution
//                          after the prompt counts again).
//   agent_settled        → clear ALL pending (fires exactly once per request
//                          on every exit path — success, error, abort — so a
//                          timer can never outlive its run; the belt for the
//                          suspenders the end pairing already provides,
//                          against pi version drift)
//   session_start / session_shutdown → clear ALL (session switch / process
//                          teardown — no stale timer may fire on a new run)
//
// Timer semantics:
//   - wall clock from start, total-call duration (NOT idle time — a command
//     streaming output for 40 minutes still exceeds the cap);
//   - unref'd, so headless (print/json) processes never stay alive for a
//     pending timer;
//   - a firing timer re-checks the ctx: a replaced session (stale ctx throws
//     on pi's assertActive) or a finished run (isIdle()) is a no-op — the
//     entry is already dropped, so it can never double-fire;
//   - env overrides are re-read on EVERY start (unmemoized, the
//     concurrency-settings convention): a live edit applies to the NEXT tool
//     call, not the next process start.
//
// Configuration (env, operational guardrails — same class as
// LITTLE_CODER_MAX_TURNS, LITTLE_CODER_MAX_OLD_SPACE_MB):
//   LITTLE_CODER_TOOL_TIMEOUT_MINUTES  per-call limit in minutes (decimal
//     ok). Default 30. `0` or negative EXPLICITLY disables (the off switch —
//     a strict value, like loop_detection:false). Unset or NON-NUMERIC
//     falls back to the default: a typo must not silently disable the
//     safety net (loop-guard's fail-open philosophy).
//   LITTLE_CODER_TOOL_TIMEOUT_EXCLUDE  comma-separated EXTRA tool names to
//     exclude (unioned with the defaults below) — the escape hatch for
//     project-specific long-running tools, e.g. a workflow-runner tool
//     binding whose DAG legitimately spans hours or waits at a human gate.
//
// Excluded by default (the call blocks on something other than THIS
// process's own tool work, so the cap would kill legitimate waits):
//   - ask_user, plannotator_submit_plan, dangerous_tool: human feedback —
//     unbounded BY DESIGN (the same set the concurrency user-wait release
//     uses; dangerous_tool's 'Dangerous Command, Execute?' prompt waits for
//     a human before it executes anything);
//   - subagent: a parent-side delegation span lasting the WHOLE child
//     session. The child is a full pi process loading this SAME extension,
//     so every tool call inside it is capped at its own level — the real
//     work is bounded; only the parent's wait-for-child span would be
//     wrongly killed (benchmarks and large delegations routinely exceed
//     30 minutes). Workflow tools (dynamic names, multi-phase subagent DAGs
//     + human gates) get the same treatment via the env exclude list.
//
// Subagent children (LITTLE_CODER_SUBAGENT / PI_SUBAGENT_DEPTH set): before
// the self-abort, one `{"type":"tool_timeout_abort","reason":...}` line is
// written synchronously (the loop-guard `loop_guard_abort` precedent). Pi's
// non-interactive output guard redirects ordinary stdout writes to stderr,
// so the parent's runner-events.js consumes the line from either pipe. It
// forces the abort outcome WITH the reason so the PARENT model sees exactly
// why the child stopped ("Subagent was aborted: tool call \"bash\" ran
// longer than ...") instead of retrying the same hung call blind. Without
// the line the parent still gets the canonical generic abort outcome (normalizeCompletedResult's self-exited-child branch).

const DEFAULT_TIMEOUT_MINUTES = 30;
const TIMEOUT_ENV = "LITTLE_CODER_TOOL_TIMEOUT_MINUTES";
const EXCLUDE_ENV = "LITTLE_CODER_TOOL_TIMEOUT_EXCLUDE";

const DEFAULT_EXCLUDED = [
  "ask_user",
  "plannotator_submit_plan",
  "subagent",
  "dangerous_tool",
];

/**
 * Resolve the per-call limit in ms from a raw env value.
 * 0 (or negative) = explicitly disabled; unset/blank = default;
 * non-numeric = default (a typo must not silently disable the guard).
 */
export function parseTimeoutMs(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "")
    return DEFAULT_TIMEOUT_MINUTES * 60_000;
  const n = Number(raw);
  if (!Number.isFinite(n)) return DEFAULT_TIMEOUT_MINUTES * 60_000;
  return n <= 0 ? 0 : n * 60_000;
}

/** Parse the env exclude list: trimmed, deduped, empties dropped. */
export function parseExcludedTools(raw: string | undefined): string[] {
  if (!raw) return [];
  return [
    ...new Set(
      raw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  ];
}

/**
 * Hyphenated duration adjective for the intervention line / child reason
 * ("exceeded the 30-minute tool-call timeout") — one decimal for
 * non-integer minutes, one decimal for non-integer seconds, whole
 * milliseconds below a second (never rounded UP to "1-second": the line
 * must describe the limit that was actually enforced, even at test-scale
 * limits).
 */
export function formatDuration(ms: number): string {
  if (ms >= 60_000) {
    const minutes = ms / 60_000;
    const label = Number.isInteger(minutes) ? `${minutes}` : minutes.toFixed(1);
    return `${label}-minute`;
  }
  if (ms >= 1000) {
    const seconds = ms / 1000;
    const label = Number.isInteger(seconds) ? `${seconds}` : seconds.toFixed(1);
    return `${label}-second`;
  }
  return `${Math.max(1, Math.round(ms))}-millisecond`;
}

/**
 * Structural ctx — the fire path only needs these members. Keeps the helper
 * mockable in tests without the pi type surface (the intervention.ts
 * convention).
 */
interface TimeoutCtx {
  isIdle?: () => boolean;
  abort: () => void;
  ui: { notify(message: string, type?: "info" | "warning" | "error"): void };
}

export default function (pi: ExtensionAPI) {
  /** toolCallId → toolName of every in-flight tracked call (bookkeeping
   *  for dedup + cleanup; the fire path reads nothing from this — name,
   *  limit and ctx are all captured in the timer closure at arm time).
   */
  const tracked = new Map<string, string>();
  /** armed one-shot timer → its toolCallId (the reverse index clearCall
   *  needs; small map — in-flight tool calls per run are few). */
  const timers = new Map<ReturnType<typeof setTimeout>, string>();

  function excludedNames(): Set<string> {
    return new Set([
      ...DEFAULT_EXCLUDED,
      ...parseExcludedTools(process.env[EXCLUDE_ENV]),
    ]);
  }

  function clearCall(toolCallId: string): void {
    tracked.delete(toolCallId);
    for (const [timer, id] of timers) {
      if (id === toolCallId) {
        clearTimeout(timer);
        timers.delete(timer);
      }
    }
  }

  function clearAll(): void {
    for (const timer of timers.keys()) clearTimeout(timer);
    timers.clear();
    tracked.clear();
  }

  /**
   * The timer fired with no tool_execution_end in between. A timer is
   * one-shot, so this can never run twice for one call. `toolName`,
   * `limitMs` and `ctx` are all the values captured at ARM time (the env
   * may have been edited since — the message must describe the limit that
   * was actually enforced, and the name must be the one that was tracked,
   * even if a same-tick end/settle already cleared `tracked`).
   */
  function onTimeout(
    toolCallId: string,
    toolName: string,
    limitMs: number,
    ctx: TimeoutCtx,
  ): void {
    // Drop the entry as we go: any late tool_execution_end / clearAll is
    // then a pure no-op (and the name for the message is already held).
    tracked.delete(toolCallId);
    const reason = `tool call "${toolName}" exceeded the ${formatDuration(
      limitMs,
    )} tool-call timeout`;
    try {
      // Stale-ctx guard first: a replaced session throws on pi's
      // assertActive (caught below), a finished run reports idle — either
      // way there is nothing left to stop.
      if (ctx.isIdle?.() !== false) return;
      if (isSubagentProcess()) {
        // Child path (loop-guard precedent): the reason must reach the
        // PARENT model, and ExtensionContext.abort takes no reason argument
        // — so it rides one JSON line written synchronously BEFORE
        // ctx.abort(). Pi may redirect that stdout write to stderr in
        // --mode json; the runner accepts both pipes. Best-effort: a failed
        // write still self-aborts.
        try {
          process.stdout.write(
            `${JSON.stringify({ type: "tool_timeout_abort", reason })}\n`,
          );
        } catch {
          /* the abort below still lands */
        }
      }
      harnessIntervention(ctx, `${reason} — aborting the run.`);
      ctx.abort();
    } catch {
      // Stale ctx (session replaced mid-run): nothing to notify or abort.
      // A throwing timer must never escape into the event loop.
    }
  }

  pi.on("tool_execution_start", (event, ctx) => {
    const limitMs = parseTimeoutMs(process.env[TIMEOUT_ENV]);
    if (limitMs <= 0) return; // explicitly disabled
    const toolCallId =
      typeof event.toolCallId === "string" ? event.toolCallId : "";
    const toolName = typeof event.toolName === "string" ? event.toolName : "";
    if (!toolCallId || !toolName) return; // malformed event: never arm
    if (excludedNames().has(toolName)) return;
    clearCall(toolCallId); // defensive: never double-arm one id
    // Shared timer body: drop the handle (already done by the caller),
    // then either re-arm (human wait in progress — see module doc) or fire.
    const fire = (_timerHandle: ReturnType<typeof setTimeout>) => {
      if (humanWaitActiveFor(toolCallId)) {
        const rearm = setTimeout(() => {
          timers.delete(rearm);
          fire(rearm);
        }, limitMs);
        rearm.unref?.();
        timers.set(rearm, toolCallId);
        return;
      }
      onTimeout(toolCallId, toolName, limitMs, ctx);
    };
    const timer = setTimeout(() => {
      // Drop the timer handle first, then act (onTimeout drops the tracked
      // entry) — after the callback the id has no armed timer at all.
      timers.delete(timer);
      fire(timer);
    }, limitMs);
    timer.unref?.();
    timers.set(timer, toolCallId);
    tracked.set(toolCallId, toolName);
  });

  pi.on("tool_execution_end", (event) => {
    if (typeof event.toolCallId === "string") clearCall(event.toolCallId);
  });

  pi.on("agent_settled", clearAll);
  pi.on("session_start", clearAll);
  pi.on("session_shutdown", clearAll);
}
