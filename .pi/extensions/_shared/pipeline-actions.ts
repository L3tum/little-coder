/**
 * Pipeline ACTIONS that need nothing but the extension API — the leaf
 * extraction of the `_shared → extension` boundary review.
 *
 * This module imports NO extension: only the host's `ExtensionAPI` type and
 * (dynamically) plannotator's own public events module. That is what lets
 * BOTH the TS pipelines (`mode-commands`) and the workflow runner execute the
 * same plan-phase handshake without a forbidden upward edge — the precedent
 * for moving a symbol down rather than adding an allowed cross-edge (see
 * `_shared/extension-imports.test.ts` and the `threading.js` re-export in
 * `mode-commands/pipeline.ts`).
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// ---------------------------------------------------------------------------
// Plannotator plan-phase handshake (shared by /deep-plan, /deslop, and the
// workflow `action` node's plan_phase variant)
// ---------------------------------------------------------------------------

/**
 * The plannotator plan-mode handshake, shared by the /deep-plan and /deslop
 * pipelines. A pipeline enters plannotator's planning phase (which registers
 * plannotator_submit_plan) only AFTER the pipeline is known to be runnable
 * — entering is a side effect — and must LEAVE that phase again on every
 * failure path (a run that failed has no plan to submit; leaving is a no-op
 * when plannotator is not active — its handlePlanMode ignores an exit while
 * the phase is idle).
 *
 * The returned handle owns three state flags:
 * - `entered()` — true only when a listener answered the enter request (the
 *   fallback-timeout path means plannotator is not active, nothing to exit).
 * - `armed()` — true only when an enter response CONFIRMED the planning
 *   phase (status handled, phase not idle). `entered()` alone is not enough
 *   to trust the submit tool: a listener that answers `unavailable`/`error`
 *   (e.g. its session context is not ready) resolves the handshake without
 *   entering planning — `plannotator_submit_plan` stays OUT of the active
 *   tools, and a handoff telling the model to call it dead-ends in degraded
 *   tool-call attempts (2026-12-23 deep-plan misfire). `enter()` retries
 *   once when the first response did not confirm planning (covers listeners
 *   that register or become ready after the first emit), and the pipelines
 *   surface `!armed()` at the handoff so a silent dead end is impossible.
 * - `markFailed()` — set by every failure path so a LATE enter response
 *   (arriving after the fallback timeout already resolved and the failure
 *   path already issued its exit) can self-heal: plannotator would enter the
 *   planning phase NOW, after our exit — leave it again.
 *
 * `label` only prefixes the request ids (`<label>-<ms>-<mode>`) so two
 * pipelines in the same session stay distinguishable in logs.
 */
export function createPlannotatorPlanPhase(
  pi: ExtensionAPI,
  label: string,
): {
  enter: () => Promise<void>;
  exit: () => Promise<void>;
  entered: () => boolean;
  armed: () => boolean;
  markFailed: () => void;
} {
  let entered = false;
  let failed = false;
  // True only when an enter response confirmed planning (see armed() above).
  let armed = false;
  // A response counts as confirmation unless it explicitly says otherwise:
  // `unavailable`/`error` never do; a `handled` response that reports its
  // phase must report planning (a stale `idle`/`executing` phase means the
  // submit tool is not the active-mode tool). A listener that answers with
  // no status/phase at all is trusted (it predates the status protocol).
  const confirmsPlanning = (resp: unknown): boolean => {
    if (resp === null || typeof resp !== "object") return true;
    const r = resp as { status?: unknown; result?: { phase?: unknown } };
    if (r.status === "unavailable" || r.status === "error") return false;
    if (typeof r.result?.phase === "string")
      return r.result.phase === "planning";
    return true;
  };
  const planMode = async (mode: "enter" | "exit") => {
    try {
      const { PLANNOTATOR_REQUEST_CHANNEL, PLANNOTATOR_TIMEOUT_MS } =
        await import("@plannotator/pi-extension/plannotator-events");
      const requestId = `${label}-${Date.now()}-${mode}`;
      await new Promise<void>((resolve) => {
        // Fallback timeout in case no listener exists; cleared when
        // respond() fires (or if emit throws) so the timer doesn't
        // outlive the handler.
        const fallback = setTimeout(resolve, PLANNOTATOR_TIMEOUT_MS);
        try {
          pi.events.emit(PLANNOTATOR_REQUEST_CHANNEL, {
            requestId,
            action: "plan-mode",
            payload: { mode },
            respond(resp: unknown) {
              if (mode === "enter") {
                entered = true;
                armed = confirmsPlanning(resp);
                if (failed) void planMode("exit");
              }
              clearTimeout(fallback);
              resolve();
            },
          });
        } catch (err) {
          clearTimeout(fallback);
          throw err;
        }
      });
    } catch {
      // Plannotator not installed or not active — no-op
    }
  };
  return {
    enter: async () => {
      await planMode("enter");
      // Retry once when the phase was not confirmed: covers a listener that
      // registers (or whose session context becomes ready) only after the
      // first emit. Bounded — one retry, and never after the run failed.
      if (!armed && !failed) await planMode("enter");
    },
    exit: () => planMode("exit"),
    entered: () => entered,
    armed: () => armed,
    markFailed: () => {
      failed = true;
    },
  };
}
