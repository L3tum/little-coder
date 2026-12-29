import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { harnessIntervention } from "../_shared/intervention.ts";
import { getLittleCoderOptions } from "../_shared/little-coder-options.ts";

// Port of agent.py's max_turns early-break. Counts turn_start events per
// agent_start span; when the count exceeds LITTLE_CODER_MAX_TURNS (or the
// per-benchmark override injected via systemPromptOptions), calls ctx.abort()
// to halt the loop. Resets on agent_start. The runner injects a finite
// default for subagent children; the parent receives a turn_cap_abort JSON
// line when a child hits that ceiling so the reason is not lost.

let turnsThisRun = 0;
let capForRun = 0;
let abortedForRun = false;

function envCap(): number {
  const raw = process.env.LITTLE_CODER_MAX_TURNS;
  if (!raw) return 0;
  const n = parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

export default function (pi: ExtensionAPI) {
  pi.on("before_agent_start", async (event) => {
    turnsThisRun = 0;
    abortedForRun = false;
    const opts = getLittleCoderOptions(
      (event as unknown as { systemPromptOptions?: Record<string, unknown> })
        .systemPromptOptions,
    );
    const lcCap = Number(opts.maxTurns);
    capForRun = Number.isFinite(lcCap) && lcCap > 0 ? lcCap : envCap();
  });

  pi.on("turn_start", async (_event, ctx) => {
    if (capForRun <= 0 || abortedForRun) return;
    turnsThisRun++;
    if (turnsThisRun > capForRun) {
      abortedForRun = true;
      const reason = `the model hit the turn limit (${capForRun}) — stopping the run.`;
      if (process.env.LITTLE_CODER_SUBAGENT === "1") {
        // ExtensionContext.abort has no reason argument. Use the same JSONL
        // side channel as loop-guard/tool-timeout, written before aborting,
        // so the parent can report and classify the turn-cap stop accurately.
        // Pi's JSON-mode stdout takeover may deliver that write on stderr;
        // the runner consumes abort records from either pipe.
        try {
          process.stdout.write(
            `${JSON.stringify({ type: "turn_cap_abort", reason })}\n`,
          );
        } catch {
          // Best-effort only: ctx.abort() below is the actual backstop.
        }
      }
      harnessIntervention(ctx, reason);
      ctx.abort();
    }
  });
}
