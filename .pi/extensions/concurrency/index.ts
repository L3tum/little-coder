import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { acquireSlot, releaseSlot } from "../_shared/concurrency.mjs";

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
// Fail-safe: a degraded acquire (malformed state / lock exhaustion) holds no
// slot and runs anyway — a concurrency failure must never block a session.

let currentSlotId: string | null = null;

function isSubagentProcess(): boolean {
  return Boolean(
    process.env.LITTLE_CODER_SUBAGENT || process.env.PI_SUBAGENT_DEPTH,
  );
}

/** Release the in-flight slot if one is held (agent_settled / defensive). */
async function releaseCurrentSlot(): Promise<void> {
  if (currentSlotId === null) return;
  const slotId = currentSlotId;
  currentSlotId = null;
  await releaseSlot(slotId);
}

export default function (pi: ExtensionAPI) {
  pi.on("before_agent_start", async (_event, ctx) => {
    // Defensive: if a previous request's slot was never released (agent
    // settled skipped), free it before double-counting this one.
    await releaseCurrentSlot();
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
      // aborted or degraded — nothing held, nothing to release
      return;
    }
    currentSlotId = result.slotId;
  });

  pi.on("agent_settled", async () => {
    await releaseCurrentSlot();
  });
}

// Exported for test isolation — the module-level slot var persists across
// tests in the same file.
export function __resetConcurrencyExtensionTestState(): void {
  currentSlotId = null;
}
