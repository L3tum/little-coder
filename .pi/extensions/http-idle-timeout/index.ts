import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  applyHttpIdleTimeoutMs,
  DEFAULT_CHILD_HTTP_IDLE_TIMEOUT_MS,
  DISABLE_ENV,
  getGlobalDispatcher,
  installHttpIdleTimeout,
  isSubagentProcess,
  readHttpIdleTimeoutConfig,
  resolveHttpIdleTimeoutMs,
  SETTINGS_KEY,
  TIMEOUT_ENV,
} from "../_shared/http-idle-timeout.mjs";
import {
  clearGlobalSettingsDocCache,
  clearLittleCoderScopeCache,
  updateGlobalSettings,
} from "../_shared/little-coder-settings.mjs";

/**
 * http-idle-timeout
 *
 * Aligns undici's HTTP idle timeout (headersTimeout / bodyTimeout — the
 * per-request wait for response headers and for the next byte of the
 * response body) with what the operator configured, in the processes where
 * pi does NOT apply it. Read
 * `../_shared/http-idle-timeout.mjs` for the full story: pi only re-applies
 * the user's `httpIdleTimeoutMs` in interactive mode, while
 * `rpc-entry.js` / `main.js` / `cli/setup.js` all install the 5-minute
 * default with no argument — and every little-coder subagent (the subagent
 * tool's parallel tasks, and every phase of /review, /review-project,
 * /deep-plan, /deslop and /readme) runs through one of those non-interactive
 * entries. On a self-hosted backend, headersTimeout is effectively the time
 * allowed before the first token, so a big prompt on a small local model
 * fails the phase with `Request timed out. (after 3 attempts)` while the
 * same request in the TUI would have been allowed to keep thinking.
 *
 * Policy (agreed with the operator):
 *   1. `LITTLE_CODER_HTTP_IDLE_TIMEOUT_MS` (explicit; inherited by children)
 *   2. `little_coder.http_idle_timeout_ms` (explicit; `/http-idle-timeout`)
 *   3. the user's own pi `httpIdleTimeoutMs` — applied here so that setting
 *      finally reaches the child processes pi ignores it in
 *   4. otherwise: the raised {@link DEFAULT_CHILD_HTTP_IDLE_TIMEOUT_MS}
 *      default for SUBAGENT CHILDREN ONLY. An interactive session is left
 *      exactly as pi configured it, because interactive mode already honors
 *      the user's setting and pi's own default is a deliberate choice there.
 *   `0` (or `disabled`) removes the timeout entirely.
 *   `LITTLE_CODER_NO_HTTP_IDLE_TIMEOUT=1` opts out of this extension.
 *
 * The timeout is rewritten INSIDE pi's own dispatcher (see the shared module)
 * rather than by installing a replacement, so pi's per-client `error`
 * listeners, proxy handling and pooling are untouched. Re-application happens
 * at `before_agent_start` — cheap, idempotent, and it recovers both cases
 * where the first pass could stop holding: pi replaced the global dispatcher
 * (an interactive `/settings` HTTP-timeout change runs after extension init),
 * or the operator edited the setting mid-session.
 *
 * `LITTLE_CODER_HTTP_IDLE_TIMEOUT_DEBUG=1` logs the decision, its source and
 * how many fields were patched to stderr at init and on any later change —
 * the way to see what a subagent child actually thinks is in force.
 */

/** Truthy-on (`1`/`true`/`yes`/`on`), like the other little-coder switches. */
function debugEnabled(): boolean {
  const v = process.env.LITTLE_CODER_HTTP_IDLE_TIMEOUT_DEBUG;
  if (v === undefined) return false;
  const t = v.trim().toLowerCase();
  return t !== "" && t !== "0" && t !== "false" && t !== "off" && t !== "no";
}

type Decision = ReturnType<typeof resolveHttpIdleTimeoutMs>;
type Applied = {
  ms: number;
  source: Decision["source"];
  fields: number;
  dispatcher: unknown;
};

const SOURCE_LABEL: Record<Decision["source"], string> = {
  env: `${TIMEOUT_ENV} (env)`,
  setting: `little_coder.${SETTINGS_KEY}`,
  pi: "pi httpIdleTimeoutMs",
  "default-child": `little-coder default for subagent children`,
  off: `${DISABLE_ENV} (opt-out)`,
  "pi-default": "left to pi",
};

function formatMs(ms: number): string {
  if (ms === 0) return "disabled (no idle timeout)";
  if (ms % 60_000 === 0) return `${ms / 60_000} min`;
  if (ms % 1000 === 0) return `${ms / 1000} sec`;
  return `${ms} ms`;
}

/** `off` / `pi`: stop overriding — the sentinel that means "remove the key". */
const REMOVE_KEY = -1;

/** Parse a `/http-idle-timeout` argument into ms (REMOVE_KEY for `off`). */
export function parseTimeoutArg(arg: string): number | null {
  const raw = arg.trim().toLowerCase();
  if (raw === "") return null;
  if (raw === "off" || raw === "pi") return REMOVE_KEY;
  if (raw === "disabled" || raw === "0") return 0;
  const m = /^(\d+(?:\.\d+)?)\s*(ms|s|sec|secs|seconds|m|min|mins)?$/u.exec(
    raw,
  );
  if (!m) return null;
  const n = Number(m[1]);
  if (!Number.isFinite(n)) return null;
  const unit = m[2] ?? "ms";
  const mult = unit === "ms" ? 1 : unit.startsWith("s") ? 1000 : 60_000;
  return Math.floor(n * mult);
}

export default function (pi: ExtensionAPI): void {
  let applied: Applied | null = null;

  const apply = (where: string): Applied | null => {
    const res = installHttpIdleTimeout();
    if (!res.applied || res.ms === null) {
      if (debugEnabled()) {
        console.error(
          `[http-idle-timeout] ${where}: no change (${res.source}${
            res.reason ? `: ${res.reason}` : ""
          })`,
        );
      }
      applied = null;
      return null;
    }
    const next: Applied = {
      ms: res.ms,
      source: res.source,
      fields: res.patched?.length ?? 0,
      dispatcher: getGlobalDispatcher(),
    };
    if (debugEnabled()) {
      console.error(
        `[http-idle-timeout] ${where}: ${formatMs(next.ms)} via ${
          SOURCE_LABEL[next.source]
        } (${next.fields} field${next.fields === 1 ? "" : "s"} patched, ${
          isSubagentProcess() ? "subagent child" : "interactive"
        })`,
      );
    }
    applied = next;
    return next;
  };

  // Extension init runs after every non-interactive entry has installed its
  // dispatcher (rpc-entry.js / main.js / cli/setup.js all do it at module
  // load), and before the first LLM request of the session.
  apply("init");

  pi.on("before_agent_start", async () => {
    const want = resolveHttpIdleTimeoutMs(readHttpIdleTimeoutConfig());
    const replaced =
      applied !== null && applied.dispatcher !== getGlobalDispatcher();
    if (want.ms === null) {
      // Nothing to enforce (opt-out, or the interactive default). If pi
      // rebuilt the dispatcher, our patch went away with it — forget it and
      // leave pi alone.
      if (replaced) applied = null;
      return;
    }
    if (replaced || applied?.ms !== want.ms) {
      apply(replaced ? "dispatcher-replaced" : "before_agent_start");
    }
  });

  pi.registerCommand("http-idle-timeout", {
    description:
      "HTTP idle timeout (time to first token / between response bytes) for this session and its subagents — no arg: show, <N ms|s|min|disabled>: set, off: leave it to pi",
    handler: async (args: string, ctx) => {
      const arg = String(args ?? "").trim();

      if (arg === "") {
        const cfg = readHttpIdleTimeoutConfig();
        const decision = resolveHttpIdleTimeoutMs(cfg);
        const lines = [
          `Effective: ${
            decision.ms === null ? "pi's own value" : formatMs(decision.ms)
          } — from ${SOURCE_LABEL[decision.source]}`,
          `This process: ${
            isSubagentProcess() ? "subagent child" : "interactive session"
          }; override: ${TIMEOUT_ENV} (env), ${DISABLE_ENV}=1 (opt out)`,
        ];
        if (cfg.piValue === undefined) {
          lines.push(
            `pi's httpIdleTimeoutMs is unset, so pi uses its 5-min default — children would otherwise be capped at 5 min to first token.`,
          );
        }
        ctx.ui?.notify?.(lines.join("\n"), "info");
        return;
      }

      const ms = parseTimeoutArg(arg);
      if (ms === null) {
        ctx.ui?.notify?.(
          `Unrecognized value "${arg}". Examples: 900000, 900s, 15m, disabled, off.`,
          "error",
        );
        return;
      }

      if (ms === REMOVE_KEY) {
        // "off" = stop overriding: remove the key, so resolution falls back
        // to pi's own setting (and, in children, to the raised default).
        const write = await updateGlobalSettings((doc) => {
          const lc = doc.little_coder;
          if (
            lc !== null &&
            typeof lc === "object" &&
            !Array.isArray(lc) &&
            SETTINGS_KEY in (lc as Record<string, unknown>)
          ) {
            delete (lc as Record<string, unknown>)[SETTINGS_KEY];
          }
        });
        clearLittleCoderScopeCache();
        clearGlobalSettingsDocCache();
        if (!write.ok) {
          ctx.ui?.notify?.(
            `Could not update settings: ${write.error}`,
            "error",
          );
          return;
        }
        const next = apply("command-off");
        ctx.ui?.notify?.(
          next
            ? `little-coder no longer overrides the timeout; now ${formatMs(
                next.ms,
              )} via ${SOURCE_LABEL[next.source]}.`
            : `little-coder no longer overrides the timeout; pi's own value is in force.`,
          "info",
        );
        return;
      }

      const write = await updateGlobalSettings((doc) => {
        const lc =
          doc.little_coder !== null &&
          typeof doc.little_coder === "object" &&
          !Array.isArray(doc.little_coder)
            ? (doc.little_coder as Record<string, unknown>)
            : {};
        lc[SETTINGS_KEY] = ms;
        doc.little_coder = lc;
      });
      clearLittleCoderScopeCache();
      clearGlobalSettingsDocCache();
      if (!write.ok) {
        ctx.ui?.notify?.(`Could not write settings: ${write.error}`, "error");
        return;
      }
      const next = apply("command-set");
      ctx.ui?.notify?.(
        next
          ? `HTTP idle timeout: ${formatMs(ms)} — applied to this process and to every subagent from now on.`
          : `HTTP idle timeout: ${formatMs(
              ms,
            )} saved, but this process's dispatcher could not be patched (pi's value stays until restart).`,
        next ? "info" : "warning",
      );
    },
  });
}
