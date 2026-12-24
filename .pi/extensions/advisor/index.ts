/**
 * /advisor-model + ask_advisor + /advisor — a stronger "advisor" model the
 * working (typically small, local) model can consult.
 *
 * Three surfaces, ONE consultation path (./consult.ts):
 *   - `/advisor-model [model]` — show/set/clear the advisor model stored as
 *     `little_coder.advisor_model` (`provider/model`) in the SAME global
 *     settings layer /subagent-model writes to (./settings.ts).
 *   - `ask_advisor` tool — the AGENT-facing path: a one-shot, read-only,
 *     isolated child-pi consultation with the configured model. Works in
 *     subagent/non-interactive mode too (it is a tool, not a command).
 *   - `/advisor <question>` — the HUMAN-facing convenience: same
 *     consultation, answer shown via ctx.ui. Interactive-only, guarded in
 *     subagent mode exactly like mode-commands' /readme.
 *
 * Auto-loaded from the agent extensions dir (no launcher registration);
 * pi lists both commands in the palette automatically (webui/slash-palette
 * only hand-mirrors pi BUILTINS — nothing to edit there).
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "@sinclair/typebox";
import { isSubagentProcess } from "../_shared/subagent-process.ts";
import { setAdvisorConfiguredProbe } from "../_shared/away-state.mjs";
import { consultAdvisor } from "./consult.js";
import {
  clearAdvisorModel,
  getAdvisorModel,
  setAdvisorModel,
  type SettingsWriteResult,
} from "./settings.js";

// ---------------------------------------------------------------------------
// Shared messages
// ---------------------------------------------------------------------------

/** The unset-advisor message. The tool path MUST surface this instead of
 *  silently consulting the current (weak) model — the whole point of the
 *  feature is an explicitly configured stronger model. */
export const ADVISOR_UNSET_MESSAGE =
  "No advisor model is configured. Ask the user to run " +
  "/advisor-model <provider/model> (a strong cloud model from /model works " +
  "best for advising), then retry.";

/** Values that REMOVE the setting (case-insensitive). */
const UNSET_VALUES = ["clear", "none", "unset"];

export function isAdvisorUnsetValue(value: string): boolean {
  return UNSET_VALUES.includes(value.trim().toLowerCase());
}

// ---------------------------------------------------------------------------
// Model validation (defensive by contract)
// ---------------------------------------------------------------------------

/** The minimal registry shape validation needs; pi's ModelRegistry.find is
 *  the real implementation, but the API may be absent (headless contexts)
 *  or throw — both degrade to "stored unvalidated". */
export interface AdvisorRegistryLike {
  find?(provider: string, modelId: string): unknown;
}

export type AdvisorModelValidation =
  | { kind: "valid" }
  /** Accepted, but the caller must tell the user it was NOT validated. */
  | { kind: "unvalidated"; reason: string }
  | { kind: "invalid"; reason: string };

/**
 * Validate a `provider/model` value against the session's model catalogue.
 * `provider` is the FIRST "/"-separated segment and the model id is the
 * REST (ids themselves may contain "/", e.g. openrouter-style ids — so this
 * splits at the first separator only, matching how pi scopes ids to
 * providers). Deliberately conservative: only a POSITIVE catalogue hit
 * counts as validated; anything else the registry can do (absent, throwing,
 * miss) is reported, never swallowed.
 */
export function validateAdvisorModel(
  value: string,
  registry: AdvisorRegistryLike | undefined,
): AdvisorModelValidation {
  const idx = value.indexOf("/");
  if (idx <= 0 || idx === value.length - 1) {
    return {
      kind: "invalid",
      reason: `expected <provider>/<model> (e.g. anthropic/claude-sonnet-4), got "${value}"`,
    };
  }
  const provider = value.slice(0, idx);
  const modelId = value.slice(idx + 1);
  if (typeof registry?.find !== "function") {
    return {
      kind: "unvalidated",
      reason: "no model catalogue is reachable from this context",
    };
  }
  let found: unknown;
  try {
    found = registry.find(provider, modelId);
  } catch (err) {
    return {
      kind: "unvalidated",
      reason: `model lookup failed (${err instanceof Error ? err.message : String(err)})`,
    };
  }
  if (found) return { kind: "valid" };
  return {
    kind: "invalid",
    reason: `"${value}" is not in this session's model catalogue (see /model for the exact provider/model ids)`,
  };
}

/**
 * Report a settings-write result (info on success, error with the reason on
 * failure) — same shape and message style as the subagent extension's
 * notifySettingsResult for its /subagent-model writes.
 */
function notifySettingsResult(
  ctx: {
    ui?: {
      notify?: (message: string, level?: "info" | "warning" | "error") => void;
    };
  },
  r: SettingsWriteResult,
  successMessage: string,
): void {
  if (r.ok) {
    ctx.ui?.notify?.(successMessage, "info");
  } else {
    ctx.ui?.notify?.(`Could not update settings: ${r.error}`, "error");
  }
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

export default function (pi: ExtensionAPI) {
  // Publish "is an advisor model configured?" DOWN into _shared/away-state
  // (the boundary forbids away/ from importing advisor/), so /away notes
  // can hint at ask_advisor exactly when a consultation would work. The
  // probe re-reads the setting per call, so /advisor-model changes are
  // reflected immediately.
  setAdvisorConfiguredProbe(() => getAdvisorModel() !== undefined);

  pi.registerCommand("advisor-model", {
    description:
      "Show or set the advisor model (a stronger model ask_advisor consults): /advisor-model [provider/model | clear]",
    handler: async (args, ctx) => {
      const value = String(args ?? "").trim();
      if (!value) {
        const current = getAdvisorModel();
        ctx.ui?.notify?.(
          current
            ? `Advisor model: ${current} (clear with /advisor-model clear)`
            : `Advisor model is not set — /advisor-model <provider/model> to set it, e.g. one of the cloud models from /model.`,
          "info",
        );
        return;
      }
      if (isAdvisorUnsetValue(value)) {
        notifySettingsResult(
          ctx,
          await clearAdvisorModel(),
          "Advisor model cleared — ask_advisor is unavailable until one is set again.",
        );
        return;
      }
      if (/\s/.test(value)) {
        ctx.ui?.notify?.(
          `Advisor model must be a single provider/model id, got "${value}".`,
          "warning",
        );
        return;
      }
      const validation = validateAdvisorModel(
        value,
        ctx.modelRegistry as AdvisorRegistryLike | undefined,
      );
      if (validation.kind === "invalid") {
        ctx.ui?.notify?.(
          `Not setting the advisor model: ${validation.reason}.`,
          "warning",
        );
        return;
      }
      const r = await setAdvisorModel(value);
      notifySettingsResult(
        ctx,
        r,
        validation.kind === "valid"
          ? `Advisor model set to ${value}.`
          : `Advisor model set to ${value} (not validated — ${validation.reason}; ask_advisor will fail if the id or its provider auth is wrong).`,
      );
    },
  });

  pi.registerCommand("advisor", {
    description:
      "Ask the configured advisor model a question interactively: /advisor <question>",
    handler: async (args, ctx) => {
      if (isSubagentProcess()) {
        ctx.ui?.notify?.(
          "/advisor is interactive-only and is disabled in subagent mode (agents there use the ask_advisor tool).",
          "warning",
        );
        return;
      }
      const question = String(args ?? "").trim();
      if (!question) {
        ctx.ui?.notify?.("Usage: /advisor <question>", "warning");
        return;
      }
      const model = getAdvisorModel();
      if (!model) {
        ctx.ui?.notify?.(ADVISOR_UNSET_MESSAGE, "warning");
        return;
      }
      ctx.ui?.setWorkingMessage?.(`Consulting the advisor (${model})…`);
      try {
        const outcome = await consultAdvisor({
          model,
          question,
          cwd: ctx.cwd,
          signal: ctx.signal,
        });
        if (outcome.ok) {
          ctx.ui?.notify?.(
            `Advisor (${outcome.model}):\n\n${outcome.answer}`,
            "info",
          );
        } else {
          ctx.ui?.notify?.(
            `Advisor consultation failed (${outcome.model}): ${outcome.error}`,
            "warning",
          );
        }
      } finally {
        ctx.ui?.setWorkingMessage?.(undefined);
      }
    },
  });

  pi.registerTool({
    name: "ask_advisor",
    label: "ask_advisor",
    description:
      "Consult the configured advisor model — a stronger model the user set " +
      "with /advisor-model — on one focused question. Runs an isolated, " +
      "read-only one-shot consultation (the advisor can inspect files and " +
      "the web but changes nothing). Use when stuck, before a risky design " +
      "call, or to double-check an approach. Returns the advisor's answer as " +
      "text; on failure returns the error text (never guesses with the " +
      "current model).",
    promptSnippet:
      "Consult the configured stronger advisor model when stuck or needing a second opinion.",
    parameters: Type.Object({
      question: Type.String({
        description: "The question to put to the advisor model",
      }),
      context: Type.Optional(
        Type.String({
          description:
            "Relevant context the advisor needs (error text, code excerpts, constraints)",
        }),
      ),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const model = getAdvisorModel();
      if (!model) {
        return {
          content: [{ type: "text", text: ADVISOR_UNSET_MESSAGE }],
          details: { ok: false, model: null },
          isError: true,
        };
      }
      const question = String(params?.question ?? "").trim();
      if (!question) {
        return {
          content: [
            { type: "text", text: "ask_advisor: question is required" },
          ],
          details: { ok: false, model },
          isError: true,
        };
      }
      const outcome = await consultAdvisor({
        model,
        question,
        context: params?.context,
        cwd: ctx?.cwd ?? process.cwd(),
        signal,
      });
      if (outcome.ok) {
        return {
          content: [{ type: "text", text: outcome.answer }],
          details: { ok: true, model: outcome.model },
        };
      }
      return {
        content: [
          {
            type: "text",
            text: `Advisor consultation failed: ${outcome.error}`,
          },
        ],
        details: { ok: false, model: outcome.model },
        isError: true,
      };
    },
  });
}
