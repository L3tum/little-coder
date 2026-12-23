/**
 * session-affinity — tell the backend which session a request belongs to.
 *
 * Local routers and gateways (llama-swap, Basalt, OpenRouter, LLM Gateway,
 * LiteLLM, BlazeInfer, …) key cache/prefix affinity and per-session routing
 * off a request header, so every turn of one conversation lands on the same
 * worker and reuses its KV/prefix cache. pi ships the plumbing for this but
 * leaves it dark for the generic OpenAI-compatible path:
 *   - pi-ai's own affinity headers are gated behind a per-model
 *     `sendSessionAffinityHeaders` flag that defaults to false;
 *   - pi-coding-agent's built-in session header (`x-opencode-session`) is
 *     emitted ONLY for the opencode host (see provider-attribution.js);
 *   - pi-ai's `openrouter` format DOES use `x-session-id`, but only when that
 *     flag is on for that provider.
 * So `rm`-free scratch backends like llama-swap / Basalt get nothing today.
 *
 * This extension fills the gap on the ONE hook that fires for EVERY provider
 * request regardless of how the model was configured — `before_provider_headers`
 * (pi: "Handlers mutate `headers` in place e.g. to inject tracing/session
 * headers"). It stamps the live pi session id onto the request as `x-session-id`
 * (llama-swap's documented default, and the OpenRouter format's name), overridable
 * to any header set. It never overrides a header pi, a model's `headers`, or a
 * more specific hook already set, so enabling pi's native affinity (or a custom
 * `model.headers`) still wins.
 *
 * Config (little_coder namespace; project scope honored only in a trusted repo,
 * matching the loop-guard / token-limit-guard trust gate — an untrusted repo can
 * only ever ADD a header, never exfiltrate one it did not name, and the value is
 * the opaque session UUID, already present in request bodies):
 *   session_id_headers: string[] | string   header name(s) to send. A string is
 *                comma-split. Default ["x-session-id"]. `false` / [] / "" /
 *                "off" disables.
 * Kill switches (env, highest precedence):
 *   LITTLE_CODER_SESSION_ID_HEADERS="a,b"  override the header list ("off"/"" → none)
 *   LITTLE_CODER_SESSION_AFFINITY=off      disable entirely (also 0/false/no)
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  resolveKey,
  resolveLittleCoderSettings,
} from "../_shared/little-coder-settings.mjs";
import { isProjectTrustedFailClosed } from "../_shared/project-trust.mjs";
import { parseBoolean } from "../_shared/parse-boolean.ts";

/** llama-swap's documented default session header (case-insensitive match on
 *  the server side; the OpenRouter affinity format uses the same name). */
const DEFAULT_HEADERS = ["x-session-id"];

/** Spec words that mean "send nothing" for a header list. */
const OFF_WORDS = new Set(["off", "none", "disable", "disabled", "false", "0"]);

/**
 * Normalize one header-list spec (settings value or env string) into a
 * de-duplicated, lower-cased name list, or `null` when it means "disabled".
 * Lower-casing is safe: HTTP header names are case-insensitive, and pi merges
 * the returned record case-insensitively.
 */
export function normalizeHeaderSpec(spec: unknown): string[] | null {
  if (spec === false || spec === 0) return null;
  if (typeof spec === "boolean") return spec ? [...DEFAULT_HEADERS] : null;
  if (typeof spec === "string") {
    const s = spec.trim();
    if (s === "") return null;
    if (OFF_WORDS.has(s.toLowerCase())) return null;
    return dedupe(
      s
        .split(",")
        .map((h) => h.trim().toLowerCase())
        .filter((h) => h !== ""),
    );
  }
  if (Array.isArray(spec)) {
    const list = dedupe(
      spec
        .map((h) => (typeof h === "string" ? h.trim().toLowerCase() : ""))
        .filter((h) => h !== ""),
    );
    return list.length > 0 ? list : null;
  }
  // Anything else (a stray number, object, …) is not a header list we can act
  // on → fail closed by sending nothing rather than guessing a name.
  return null;
}

function dedupe(list: string[]): string[] {
  return [...new Set(list)];
}

interface EnvLike {
  LITTLE_CODER_SESSION_AFFINITY?: string;
  LITTLE_CODER_SESSION_ID_HEADERS?: string;
}

/**
 * Pure config resolution (exported for tests): kill-switch env → header-list
 * precedence (env `LITTLE_CODER_SESSION_ID_HEADERS` if PRESENT, else the
 * settings value, else the default).
 */
export function resolveSessionAffinity(
  env: EnvLike,
  settingsValue: unknown,
): { enabled: boolean; headers: string[] } {
  // An explicit env kill switch beats every source (including a truthy list).
  const kill = parseBoolean(env.LITTLE_CODER_SESSION_AFFINITY);
  if (kill === false) return { enabled: false, headers: [] };

  let headers: string[] | null;
  if (env.LITTLE_CODER_SESSION_ID_HEADERS !== undefined) {
    headers = normalizeHeaderSpec(env.LITTLE_CODER_SESSION_ID_HEADERS);
  } else if (settingsValue !== undefined) {
    headers = normalizeHeaderSpec(settingsValue);
  } else {
    headers = [...DEFAULT_HEADERS];
  }
  if (!headers || headers.length === 0) return { enabled: false, headers: [] };
  return { enabled: true, headers };
}

/**
 * Inject the session header(s) into a provider request's header record,
 * IN PLACE. Exposed for tests; pi's hook ignores the return value and reads
 * the mutated `headers`. Pure of any settings/env read.
 */
export function applySessionHeaders(
  headers: Record<string, string | null>,
  sessionId: string | undefined,
  headerNames: readonly string[],
): void {
  if (!headers || typeof headers !== "object") return;
  if (typeof sessionId !== "string" || sessionId === "") return;
  // Case-insensitive presence set, built once. A header pi / a model's
  // `headers` / a null-delete already placed is left untouched.
  const present = new Set(Object.keys(headers).map((k) => k.toLowerCase()));
  for (const name of headerNames) {
    const lower = name.toLowerCase();
    if (present.has(lower)) continue;
    headers[name] = sessionId;
    present.add(lower);
  }
}

export default function (pi: ExtensionAPI) {
  pi.on("before_provider_headers", async (event, ctx) => {
    const cwd = ctx?.cwd;
    let settingsValue: unknown;
    try {
      // Trust-gated exactly like loop-guard: project scope only in a trusted
      // repo, global → pkg otherwise. A read failure falls through to the
      // DEFAULT (send `x-session-id`), never silently disables affinity.
      const r = resolveLittleCoderSettings(cwd);
      const trusted = cwd
        ? isProjectTrustedFailClosed(cwd, r.defaultProjectTrust)
        : false;
      settingsValue = resolveKey(r, "session_id_headers", trusted);
    } catch {
      settingsValue = undefined; // → default headers
    }

    const { enabled, headers: names } = resolveSessionAffinity(
      process.env as EnvLike,
      settingsValue,
    );
    if (!enabled) return;

    let sessionId: string | undefined;
    try {
      sessionId = ctx?.sessionManager?.getSessionId?.();
    } catch {
      sessionId = undefined;
    }
    applySessionHeaders(event.headers, sessionId, names);
  });
}
