import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  buildLoopAbortReason,
  buildLoopCorrectionMessage,
  buildReadPaginationStep,
  buildStepSignature,
  detectLoop,
  detectReadPaginationLoop,
  detectToolCallLoop,
  loopTierFor,
  LOOP_READ_WINDOW,
  type ReadPaginationStep,
  type StepSignature,
} from "../_shared/loop-signature.ts";
import { harnessIntervention } from "../_shared/intervention.ts";
import {
  resolveKey,
  resolveLittleCoderSettings,
} from "../_shared/little-coder-settings.mjs";
import { isProjectTrustedFailClosed } from "../_shared/project-trust.mjs";

// Detects the "think → tool call → think → same tool call → back to first"
// burn of turns that existing guards miss: quality-monitor's
// repeated_tool_call requires a verbatim-identical call AND that tool name
// to have errored in both turns, so loops of identical calls with different
// (paraphrased) thinking — or of successful repeated calls — sail through.
//
// One assistant message is exactly one step, and pi's turn_end event
// delivers the full step (message.content = thinking + text + tool calls),
// so each completed turn_end feeds one signature into the rolling window
// (last 4, consumer-owned) and a compact read-identity history (last 256).
// The pure detection lives in
// _shared/loop-signature.ts: thinking is fuzzy (char-bigram Jaccard ≥
// 0.85 — survives small-model paraphrasing), the tool-call part is EXACT
// (name + stable-stringified arguments — similar thinking alone can never
// fire). If the full comparator does not fire because the model keeps
// paraphrasing its thinking, an exact non-empty tool-call-only fallback
// catches the same runaway rhythm. A rhythm hit requires ≥2 full repetitions
// (p=1: same step ×2; p=2: A-B-A-B). A separate repeated-read fallback catches
// the common pagination failure: four reads of the same path and offset in a
// 256-turn window, even when only `limit` changes. Forward pagination (a new
// offset each time) does not match, and a file edit starts a fresh read segment.
//
// Escalation (confirmations are consumer-owned state; a clean rhythm turn
// clears them, while a pending read confirmation expires with its window):
//   1st confirmation → tier 1: steer a correction (polled by the agent
//      loop before the next response — lands mid-run)
//   2nd confirmation → tier 2: stop the run (ctx.abort). In subagent
//      children (LITTLE_CODER_SUBAGENT=1) one `{"type":"loop_guard_abort",
//      "reason":...}` line is written BEFORE the abort — the child runs
//      --mode json and the parent's lenient line parser picks it up from
//      stdout or stderr (Pi redirects extension stdout writes in that mode)
//      as runner-events.js "loop_guard_abort", forcing the abort outcome
//      with the loop reason so the PARENT model sees exactly why it stopped.
//
// Off switch (safety valve, not a tuning knob):
//   little_coder.loop_detection: false   (settings files; project scope is
//   trust-gated like token_limit_auto_continue) restores no-detection.
//   Only a strict boolean false disables; a settings-read failure fails
//   OPEN to ON (a broken settings file must not silently disable the
//   safety net), loud once.

const MAX_RECENT = 4;

// Module-scoped rolling state — owned here, the pure detector stays
// stateless (the _shared / "each consumer owns its counter" convention;
// per-extension jiti instances cannot diverge on shared mutable logic).
// Pi loads a fresh extension instance per session, so this is session-scoped.
let recent: StepSignature[] = [];
// The repeated-read detector needs a longer history, but stores only compact
// read identities rather than retaining every full signature/argument payload.
let paginationRecent: ReadPaginationStep[] = [];
let confirmations = 0;
let lastDetection: "rhythm" | "pagination" | null = null;
let paginationCleanTurns = 0;
let loopAborted = false;
// De-spam flag for the fail-open console.error: once per session.
let failOpenNotified = false;

/**
 * Per-turn off-switch resolution (the token-limit-guard pattern, minus the
 * env override — resolveKey provides none and the knob was cut for
 * minimalism): project → global → pkg-shipped settings, project scope
 * honored only for trusted repos, strict-boolean, fail-open to ON.
 */
function isLoopDetectionEnabled(cwd?: string): boolean {
  try {
    const r = resolveLittleCoderSettings(cwd);
    // No cwd means no project scope at all → treated as untrusted (the
    // project value is absent either way).
    const trusted = cwd
      ? isProjectTrustedFailClosed(cwd, r.defaultProjectTrust)
      : false;
    const v = resolveKey(r, "loop_detection", trusted);
    // Only a strict boolean is honored (default ON). Non-boolean values
    // (undefined included) fall through to the default ON.
    return typeof v === "boolean" ? v : true;
  } catch (err) {
    // Deliberate fail-open — to the DEFAULT (ON), never to OFF. Loud on
    // purpose, but rate-limited to once per session (the detection loop
    // re-enters this path on every turn).
    if (!failOpenNotified) {
      failOpenNotified = true;
      console.error(
        `loop-guard: settings read failed, loop detection stays ON: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
    return true;
  }
}

export default function (pi: ExtensionAPI) {
  const reset = () => {
    recent = [];
    paginationRecent = [];
    confirmations = 0;
    lastDetection = null;
    paginationCleanTurns = 0;
    loopAborted = false;
  };

  // session_start: the quality-monitor reset point for a new session.
  // session_compact has explicit parent/child behavior below. The
  // before_agent_start turn-cap reset point means a fresh agent run starts,
  // so ralph-loop main-session rounds can't cross-contaminate (ralph
  // refuses to arm inside subagent children, so in children this fires
  // once per run).
  pi.on("session_start", reset);
  pi.on("session_compact", () => {
    // Compaction is frequent in long-running review children. Preserve the
    // loop evidence across it there; otherwise a 200-compaction run can
    // repeatedly erase the very pattern the guard is meant to stop. Parent
    // sessions retain the original reset-on-compaction behavior.
    if (process.env.LITTLE_CODER_SUBAGENT === "1") return;
    reset();
  });
  pi.on("before_agent_start", reset);

  pi.on("turn_end", async (event, ctx) => {
    // The message is a typed AgentMessage (TurnEndEvent), and only an
    // ASSISTANT message carries the step content (thinking + text + tool
    // calls) the signature is built from. The runtime guards below stay
    // for the malformed-event case (a turn_end with no/foreign message
    // must be a no-op, never a throw).
    const message = event?.message;
    if (!message || message.role !== "assistant") return;

    // Skip turns that were interrupted/aborted and clear the rolling state
    // (mirrors quality-monitor's skip block): their content is
    // legitimately partial/empty, and the window must not inherit it.
    const stopReason = message.stopReason;
    if (
      stopReason === "aborted" ||
      stopReason === "length" ||
      stopReason === "error"
    ) {
      recent = [];
      paginationRecent = [];
      confirmations = 0;
      lastDetection = null;
      paginationCleanTurns = 0;
      return;
    }

    // Per-turn off-switch (settings are re-read fresh on every call).
    if (!isLoopDetectionEnabled(ctx?.sessionManager?.getCwd?.())) {
      recent = [];
      paginationRecent = [];
      confirmations = 0;
      lastDetection = null;
      paginationCleanTurns = 0;
      return;
    }

    const content = Array.isArray(message.content) ? message.content : [];
    const signature = buildStepSignature(content);
    recent.push(signature);
    if (recent.length > MAX_RECENT) recent.shift();
    paginationRecent.push(buildReadPaginationStep(signature));
    if (paginationRecent.length > LOOP_READ_WINDOW) {
      paginationRecent.shift();
    }

    // Prefer the full step comparator. The call-only fallback is important
    // for small models that keep changing (or paraphrasing) their reasoning
    // while repeatedly issuing the identical call; without it those runs can
    // continue until the turn cap. The pagination fallback covers the other
    // common small-model loop: rereading the same offset with a new limit.
    const period = detectLoop(recent) ?? detectToolCallLoop(recent);
    const paginationLoop =
      period === null && detectReadPaginationLoop(paginationRecent);
    if (period === null && !paginationLoop) {
      // A rhythm is broken immediately by a clean turn. For a repeated-read
      // loop, other calls often separate two reads, so retain the pending
      // confirmation only while its rolling evidence window is still active.
      if (lastDetection === "pagination") {
        paginationCleanTurns += 1;
        if (paginationCleanTurns < LOOP_READ_WINDOW) return;
      }
      confirmations = 0;
      lastDetection = null;
      paginationCleanTurns = 0;
      return;
    }
    if (loopAborted) return;

    const detectionKind = period === null ? "pagination" : "rhythm";
    if (lastDetection !== detectionKind) confirmations = 0;
    lastDetection = detectionKind;
    paginationCleanTurns = 0;
    const reportedPeriod = period ?? 1;
    confirmations += 1;
    if (loopTierFor(confirmations) === "steer") {
      harnessIntervention(
        ctx,
        "the model is repeating the same step — steering it to change approach.",
      );
      try {
        // "steer" is polled by the agent loop before the next response, so
        // the nudge lands mid-run (issue #16's "followUp" parked it until
        // the next user input — too late).
        pi.sendUserMessage(
          buildLoopCorrectionMessage(reportedPeriod, paginationLoop),
          { deliverAs: "steer" },
        );
      } catch (err) {
        // Documented limitation (inherited from quality-monitor /
        // token-limit-guard): pi's ExtensionAPI sendUserMessage throws
        // synchronously on a stale ctx (session replaced after this handler
        // was captured). Async steer failures are host-side banners. The
        // tier-2 abort below is the guaranteed backstop either way.
        console.error(
          `loop-guard: steer failed: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
      return;
    }

    // Tier 2: still looping after the nudge — stop the run.
    loopAborted = true;
    if (process.env.LITTLE_CODER_SUBAGENT === "1") {
      // Child path only: the reason must reach the PARENT model, and
      // ExtensionContext.abort takes no reason argument — so it rides one
      // JSON line on the child's output channel, written synchronously
      // BEFORE ctx.abort(). Pi redirects stdout to stderr in --mode json;
      // the parent parses the record from either pipe.
      // Best-effort: if the write ever fails the child still self-aborts,
      // and the parent's normalizeCompletedResult treats a self-exited
      // child whose final turn ended "aborted" as the canonical abort
      // outcome — still an error to the model, never a masked success.
      try {
        process.stdout.write(
          `${JSON.stringify({
            type: "loop_guard_abort",
            reason: buildLoopAbortReason(
              reportedPeriod,
              confirmations,
              paginationLoop,
            ),
          })}\n`,
        );
      } catch {
        /* best-effort — the abort below still lands */
      }
    }
    const loopDescription = paginationLoop
      ? "repeating the same read at the same offset"
      : "repeating the same step";
    const rhythmDescription = paginationLoop
      ? "repeated-read rhythm"
      : `period-${reportedPeriod} rhythm`;
    harnessIntervention(
      ctx,
      `the model is still ${loopDescription} after the correction (${rhythmDescription}, ${confirmations} confirmations) — stopping the run.`,
    );
    ctx.abort();
  });
}
