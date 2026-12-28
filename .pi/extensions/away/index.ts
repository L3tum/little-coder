import type {
  ExtensionAPI,
  ExtensionContext,
  ToolCallEventResult,
} from "@earendil-works/pi-coding-agent";
import {
  advisorIsConfigured,
  awayAskUserNote,
  awayPlanSubmitNote,
  clearAwayMode,
  getAwayMode,
  isAwayMode,
  setAwayMode,
} from "../_shared/away-state.mjs";

//
// away — /away [disable|pass]: the user is stepping away from the machine,
// so NOTHING may block on a human answer until they return.
//
// The interactive surfaces include:
//
//   ask_user                — the agent asks the user something;
//   plannotator_submit_plan — the plan waits for the user's approval;
//   dangerous_tool (+ the bash gate's "ask" prompt) — "Dangerous Command,
//                             Execute?" before a dangerous-scope command;
//   security's own destructive/protected-path confirmations;
//   external-workspace access and project-agent trust confirmations.
//
// /away [mode] records a per-session stance for those autonomous prompts.
// The mode is shared through _shared/away-state.mjs; this extension gates
// the first two tools on `tool_call`, while the permission-gate extension
// converts its own prompt paths (it owns the sandbox policy lookups the
// decision needs — see its away handling). /away with no argument means
// the DEFAULT mode, "pass":
//
//   pass    — dangerous execution is decided by policy only: a command
//             runs when the sandbox policy is `dangerous: allow` (the
//             ordinary pre-approval path never prompts anyway) and is
//             rejected whenever it is `ask`/`deny` — prompts simply never
//             open. Independent security, workspace and trust confirmations
//             are suppressed too; hard protected paths still block.
//             ask_user and plannotator_submit_plan are
//             rejected with a note telling the agent to use its autonomy
//             and decide by itself; when an advisor model is configured
//             the note also points at ask_advisor (it needs no human).
//   disable — everything above is rejected outright, even a
//             `dangerous: allow` policy does not loosen it. Only the
//             ordinary safe/pre-approved tool path keeps running.
//
//   off     — interactive again (the return from lunch).
//
// Session-scoped and in-memory on purpose: a restart (or a new session)
// starts interactive; nothing is written to disk.

/** The tools this extension refuses on the tool_call event itself. */
const INTERACTIVE_TOOLS = new Set(["ask_user", "plannotator_submit_plan"]);

interface AwayToolCallEvent {
  toolName?: unknown;
}

function sessionIdOf(ctx: unknown): string | null {
  try {
    const sm = (
      ctx as { sessionManager?: { getSessionId?: () => unknown } | null } | null
    )?.sessionManager;
    const id = sm?.getSessionId?.();
    return typeof id === "string" && id !== "" ? id : null;
  } catch {
    return null;
  }
}

export default function (pi: ExtensionAPI) {
  pi.registerCommand("away", {
    description:
      "Step away: gate autonomous prompts (ask_user, plannotator_submit_plan, " +
      "dangerous commands, security confirmations, workspace access and agent trust) " +
      "so nothing blocks on a human. " +
      "/away — pass mode (default): dangerous commands run iff the sandbox policy " +
      "is `dangerous: allow` (else rejected, no prompt); ask_user and plan approval " +
      "answer with a note to decide by yourself (and ask_advisor, when configured). " +
      "/away disable — all three rejected with an away note. " +
      "/away off — interactive again.",
    handler: async (args: string, ctx: ExtensionContext) => {
      const sessionId = sessionIdOf(ctx);
      const notify = (text: string, level: "info" | "warning" = "info") => {
        if (ctx?.hasUI) ctx.ui.notify(text, level);
        else console.log(text);
      };
      if (sessionId === null) {
        notify(
          "/away: no session id available — cannot record away mode",
          "warning",
        );
        return;
      }
      const arg = String(args ?? "")
        .trim()
        .toLowerCase()
        .split(/\s+/)[0];

      if (arg === "") {
        // Bare /away defaults to pass.
        setAwayMode(sessionId, "pass");
        notify(
          `away: pass mode — dangerous commands run only under \`dangerous: allow\` (else rejected, no prompt); ask_user and plan approval return a note to decide by yourself. /away off to restore`,
        );
        return;
      }
      if (arg === "off" || arg === "interactive") {
        setAwayMode(sessionId, null);
        notify("away: off — the interactive tools work again");
        return;
      }
      if (arg === "status") {
        const mode = getAwayMode(sessionId);
        notify(
          mode === null
            ? "away: off — the interactive tools work"
            : `away: ${mode} mode (dangerous: ${mode === "disable" ? "always rejected" : "policy-only"}; ask_user/plan approval: rejected with a note)`,
        );
        return;
      }
      if (!isAwayMode(arg)) {
        notify(
          `away: unknown mode "${arg}" — expected disable, pass (default), off or status`,
          "warning",
        );
        return;
      }
      setAwayMode(sessionId, arg);
      notify(
        arg === "disable"
          ? "away: disable mode — ask_user, plan approval and dangerous execution are all rejected with an away note. /away off to restore"
          : "away: pass mode — dangerous commands run only under `dangerous: allow` (else rejected, no prompt); ask_user and plan approval return a note to decide by yourself. /away off to restore",
      );
    },
  });

  pi.on(
    "tool_call",
    async (event, ctx): Promise<ToolCallEventResult | undefined> => {
      const name = (event as AwayToolCallEvent).toolName;
      if (typeof name !== "string" || !INTERACTIVE_TOOLS.has(name)) return;
      const mode = getAwayMode(sessionIdOf(ctx));
      if (mode === null) return;
      const advisorHint = advisorIsConfigured();
      const reason =
        name === "ask_user"
          ? awayAskUserNote({ mode, advisorHint })
          : awayPlanSubmitNote({ mode, advisorHint });
      return { block: true, reason };
    },
  );

  // A finished session must not leak its stance into a recycled id.
  pi.on("session_shutdown", async (_event, ctx) => {
    clearAwayMode(sessionIdOf(ctx));
  });
}
