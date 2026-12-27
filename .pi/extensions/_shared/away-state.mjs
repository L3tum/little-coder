// Per-session "the user is away" mode for the interactive tools.
//
// /away (see ../away/index.ts) records that the human has stepped away from
// the machine, after which NO interactive prompt can ever be answered. The
// mode is stored HERE — a tiny in-process, in-memory map — because every
// consumer runs in the same pi process as the command that set it: the away
// extension's `tool_call` gate (ask_user, plannotator_submit_plan) and the
// permission gate's two prompt paths (the bash-gate "ask" confirm and
// dangerous_tool's "Dangerous Command, Execute?" select). Unlike
// dangerous-calls.mjs there is nothing for the fleet web UI to read — an
// away flag is a per-process stance, deliberately not persisted, and a
// restart (or a fresh session) starts interactive again.
//
// Two modes (spec):
//   "disable" — every interactive tool (ask_user, plannotator_submit_plan,
//               the dangerous prompt channel) is REJECTED with a short note
//               that the user is away. Even the `dangerous: allow` sandbox
//               policy does not loosen this; only the bash gate's ordinary
//               pre-approved paths keep running.
//   "pass"    — the default. Dangerous execution is decided POLICY-ONLY:
//               dangerous-scope commands run when the sandbox policy is
//               `allow` (the same auto-allow the policy already grants) and
//               are REJECTED whenever it is `ask`/`deny` (the prompt simply
//               never opens). ask_user and plannotator_submit_plan are
//               rejected with a note telling the agent to decide by itself
//               with the autonomy it has — and to prefer ask_advisor when an
//               advisor model is configured.
//
// The advisor hint needs a fact the _shared layer may not reach UP for
// (shared-no-extension-import), so the advisor extension PUSHES a probe on
// load (setAdvisorConfiguredProbe) — same downward-injection pattern the
// other _shared leaves use. Without a probe the hint is simply omitted
// (fail toward no hint, never toward a lie).
//
// The note builders are pure (mode + flags in, string out) so the exact
// wording the agent sees is unit-testable without spinning any UI.

/** @typedef {"disable" | "pass"} AwayMode */
/** @typedef {{ mode: AwayMode, advisorHint: boolean }} AwayNoteContext */

const AWAY_MODES = new Set(["disable", "pass"]);

/**
 * Pi can give each importing extension a fresh copy of this module. Keep both
 * pieces of mutable state on globalThis so every copy shares the same
 * per-process away stance (and advisor probe). This is the same side-table
 * pattern used by the other _shared in-process registries; a module-scoped
 * Map would be private to whichever copy happened to evaluate it.
 *
 * @typedef {{
 *   modesBySession: Map<string, AwayMode>,
 *   advisorConfiguredProbe: null | (() => boolean),
 * }} AwayState
 */
const AWAY_STATE_GLOBAL_KEY = "__littleCoderAwayState";

/** @returns {AwayState} */
function awayState() {
  const g = /** @type {Record<string, unknown>} */ (globalThis);
  let state = /** @type {AwayState | undefined} */ (g[AWAY_STATE_GLOBAL_KEY]);
  if (!state || !(state.modesBySession instanceof Map)) {
    state = { modesBySession: new Map(), advisorConfiguredProbe: null };
    g[AWAY_STATE_GLOBAL_KEY] = state;
  } else if (typeof state.advisorConfiguredProbe !== "function") {
    state.advisorConfiguredProbe = null;
  }
  return state;
}

/** @returns {Map<string, AwayMode>} */
function modesBySession() {
  return awayState().modesBySession;
}

/** Is `value` one of the two away modes? */
export function isAwayMode(value) {
  return typeof value === "string" && AWAY_MODES.has(value);
}

/**
 * Record the away mode for a session. `mode` must be "disable"/"pass";
 * anything else (including null/undefined/"off") CLEARS the mode — the
 * session is interactive again.
 */
export function setAwayMode(sessionId, mode) {
  if (typeof sessionId !== "string" || sessionId === "") return;
  if (isAwayMode(mode)) modesBySession().set(sessionId, mode);
  else modesBySession().delete(sessionId);
}

/** The session's current away mode, or null when interactive. */
export function getAwayMode(sessionId) {
  if (typeof sessionId !== "string" || sessionId === "") return null;
  return modesBySession().get(sessionId) ?? null;
}

/** Forget a session's mode (session shutdown hook / test isolation). */
export function clearAwayMode(sessionId) {
  if (typeof sessionId === "string" && sessionId !== "")
    modesBySession().delete(sessionId);
}

/** Drop every session (test isolation). */
export function resetAwayState() {
  modesBySession().clear();
  awayState().advisorConfiguredProbe = null;
}

/**
 * Install (or clear, with null) the probe reporting whether an advisor
 * model is configured. Called by the advisor extension on load; the away
 * notes mention ask_advisor only while a probe answers true.
 *
 * @param {null | (() => boolean)} probe
 */
export function setAdvisorConfiguredProbe(probe) {
  awayState().advisorConfiguredProbe =
    typeof probe === "function" ? probe : null;
}

/** Never throws: a broken probe just means "no advisor hint". */
export function advisorIsConfigured() {
  const probe = awayState().advisorConfiguredProbe;
  if (!probe) return false;
  try {
    return probe() === true;
  } catch {
    return false;
  }
}

/** The ask_advisor sentence, present only when it would actually work. */
function advisorHintSentence(advisorHint) {
  return advisorHint
    ? " If you are genuinely stuck between real alternatives, ask_advisor consults the stronger model the user configured — it needs no human."
    : "";
}

/**
 * Note returned to the agent in place of an ask_user answer.
 * disable: a flat unavailability note. pass: the user is away AND the agent
 * is told to make the call itself.
 */
export function awayAskUserNote({ mode, advisorHint }) {
  if (mode === "disable") {
    return "ask_user is unavailable: the user is away (/away disable mode) and no answer can arrive. Do not retry; choose a different approach that needs no input.";
  }
  return (
    "The user is away (/away) — ask_user will not reach them. Use the autonomy you have: decide by yourself from the context, state the option you chose and why in your final message, and continue." +
    advisorHintSentence(advisorHint)
  );
}

/**
 * Note returned in place of a plannotator_submit_plan approval. In pass
 * mode the agent may proceed on its own judgment; in disable mode plan
 * approval is simply unavailable.
 */
export function awayPlanSubmitNote({ mode, advisorHint }) {
  if (mode === "disable") {
    return "plannotator_submit_plan is unavailable: the user is away (/away disable mode) and no plan approval can arrive. Do not retry; deliver the plan as plain text in your final message instead.";
  }
  return (
    "The user is away (/away) — the plan cannot be interactively approved. Use the autonomy you have: judge the plan yourself, apply it where your judgment supports it (stating that you self-approved), or deliver it as plain text and continue." +
    advisorHintSentence(advisorHint)
  );
}

/**
 * Note returned when a dangerous-scope execution was refused while the
 * user is away. In pass mode a `dangerous: allow` policy EXECUTES (the
 * ordinary auto-allow path, no note); this text only ever surfaces when
 * the effective policy demands a confirmation no one can answer.
 */
export function awayDangerousNote({ mode }) {
  if (mode === "disable") {
    return "User is away (/away disable mode): dangerous-scope execution is rejected while they are gone. Do not retry the same command; choose a safe approach or leave the work for the user.";
  }
  return "User is away (/away): this command needs confirmation under the current policies — no prompt will open while they are gone (pass mode only waves through `dangerous: allow`). Do not retry the same command; choose a safe approach or leave the work for the user.";
}
