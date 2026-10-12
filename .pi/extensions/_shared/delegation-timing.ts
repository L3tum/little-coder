/**
 * Cross-extension timing signals for delegated (subagent-heavy) runs.
 *
 * /review-*, /deep-plan, /deslop, and /workflow do their work in isolated
 * pi subagent processes while the PARENT process sits in its command
 * handler — no agent run (agent_start/agent_settled) fires in the parent
 * during the run, so an extension that tracks "AI working" time would see
 * nothing. The pipeline machinery (mode-commands/pipeline.ts) and the
 * workflow runner (workflow-runner/runner.ts) therefore emit events on
 * this channel when a run is known to start, when it reaches its terminal
 * state, and (workflow gate prompts) when it blocks on human input. The
 * invoiceninja time-tracking extension subscribes and keeps its task timer
 * running for the subagent wall time the same way it does for an agent run
 * (paused, like a user-wait, while every active run waits on the human).
 *
 * Emission is fire-and-forget and fail-safe: the emitters never throw (a
 * timing listener must never break a run) and a host without an event bus
 * degrades to a no-op. The host's EventBus is synchronous (a plain
 * EventEmitter wrapper), so a listener sees start/wait/end strictly in the
 * order the run produced them.
 */

/** The event-bus channel carrying delegation-timing events. */
export const DELEGATION_TIMING_CHANNEL = "little-coder:delegation-timing";

export type DelegationSource = "pipeline" | "workflow";

/** One timing event (the wire format on the channel). */
export type DelegationTimingEvent =
  | {
      kind: "start";
      runId: string;
      source: DelegationSource;
      /** The pipeline command name (e.g. "review", "deep-plan") — display only. */
      command?: string;
      /** The run label (e.g. "themed code review") — display only. */
      label?: string;
    }
  | { kind: "end"; runId: string; source: DelegationSource }
  | {
      kind: "wait";
      runId: string;
      source: DelegationSource;
      /** true = the run now blocks on human input; false = it works again. */
      on: boolean;
    };

/**
 * The minimal host surface the emitters need: the full ExtensionAPI
 * structurally satisfies it, and tests may pass a plain object. `events`
 * is optional so a minimal ctx/host without a bus degrades to a no-op
 * rather than throwing.
 */
export interface DelegationTimingHost {
  events?: { emit(channel: string, data: unknown): void } | null;
}

const MAX_ID_LEN = 200;
const MAX_TEXT_LEN = 200;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Validate an inbound channel payload. The bus is in-process, but the
 * listener treats the payload as untrusted input (a malformed value must
 * never crash the listener or desync its depth counters) — returns null
 * for anything malformed.
 */
export function parseDelegationTimingEvent(
  data: unknown,
): DelegationTimingEvent | null {
  if (!isPlainObject(data)) return null;
  const { kind, runId, source } = data;
  if (
    typeof runId !== "string" ||
    runId.length === 0 ||
    runId.length > MAX_ID_LEN ||
    (source !== "pipeline" && source !== "workflow")
  ) {
    return null;
  }
  if (kind === "start") {
    const command =
      typeof data.command === "string" && data.command.length > 0
        ? data.command.slice(0, MAX_TEXT_LEN)
        : undefined;
    const label =
      typeof data.label === "string" && data.label.length > 0
        ? data.label.slice(0, MAX_TEXT_LEN)
        : undefined;
    return {
      kind: "start",
      runId,
      source,
      ...(command !== undefined ? { command } : {}),
      ...(label !== undefined ? { label } : {}),
    };
  }
  if (kind === "end") return { kind: "end", runId, source };
  if (kind === "wait" && typeof data.on === "boolean")
    return { kind: "wait", runId, source, on: data.on };
  return null;
}

function emitSafe(
  host: DelegationTimingHost,
  event: DelegationTimingEvent,
): void {
  try {
    host.events?.emit(DELEGATION_TIMING_CHANNEL, event);
  } catch {
    // timing is best-effort — never break the run
  }
}

/** A pipeline/workflow run is known to start (all preflight gates passed). */
export function emitDelegationStart(
  host: DelegationTimingHost,
  runId: string,
  source: DelegationSource,
  command?: string,
  label?: string,
): void {
  emitSafe(host, {
    kind: "start",
    runId,
    source,
    ...(command !== undefined ? { command } : {}),
    ...(label !== undefined ? { label } : {}),
  });
}

/** A pipeline/workflow run reached its terminal state (ok/failed/rejected). */
export function emitDelegationEnd(
  host: DelegationTimingHost,
  runId: string,
  source: DelegationSource,
): void {
  emitSafe(host, { kind: "end", runId, source });
}

/** A run now blocks on human input (on=true) or works again (on=false). */
export function emitDelegationWait(
  host: DelegationTimingHost,
  runId: string,
  source: DelegationSource,
  on: boolean,
): void {
  emitSafe(host, { kind: "wait", runId, source, on });
}
