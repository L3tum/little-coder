// Type declarations for away-state.mjs (per-session "the user is away"
// mode consumed by the away, permission-gate, security, subagent and
// workflow prompt paths).
// Sibling `.d.mts` next to the `.mjs`: under the repo's
// `moduleResolution: "bundler"`, a `../_shared/away-state.mjs` import from
// TS resolves to this declaration (TS maps `.mjs` → `.d.mts`).
//
// SEE: README ("Away mode") and .pi/extensions/away/index.ts.

/** The two away modes: hard-off vs policy-only pass-through. */
export type AwayMode = "disable" | "pass";

/** True when `value` is one of the two away modes. */
export function isAwayMode(value: unknown): value is AwayMode;

/**
 * Record a session's away mode; a non-mode value (null, "off", garbage)
 * clears it — the session is interactive again.
 */
export function setAwayMode(
  sessionId: string | null | undefined,
  mode: AwayMode | null | undefined,
): void;

/** The session's current away mode, or null when interactive. */
export function getAwayMode(
  sessionId: string | null | undefined,
): AwayMode | null;

/** Away lookup for a pi tool/command context (missing session = interactive). */
export function getAwayModeForContext(ctx: unknown): AwayMode | null;

/** Forget one session's mode (session shutdown / tests). */
export function clearAwayMode(sessionId: string | null | undefined): void;

/** Drop all sessions and the advisor probe (test isolation). */
export function resetAwayState(): void;

/** Install (null to clear) the "advisor model configured" probe. */
export function setAdvisorConfiguredProbe(probe: null | (() => boolean)): void;

/** Whether an advisor model is configured (broken probe = false). */
export function advisorIsConfigured(): boolean;

/** Note replacing an ask_user call. */
export function awayAskUserNote(ctx: {
  mode: AwayMode;
  advisorHint: boolean;
}): string;

/** Note replacing a plannotator_submit_plan call. */
export function awayPlanSubmitNote(ctx: {
  mode: AwayMode;
  advisorHint: boolean;
}): string;

/**
 * Note returned when away mode refused a dangerous-scope execution.
 */
export function awayDangerousNote(ctx: { mode: AwayMode }): string;
