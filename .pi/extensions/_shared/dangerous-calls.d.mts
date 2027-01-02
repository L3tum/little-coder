// Type declarations for dangerous-calls.mjs (per-session "dangerous-scope
// was invoked" flags written by the permission gate, read by the TUI
// footer and the fleet web UI).
// Sibling `.d.mts` next to the `.mjs`: under the repo's
// `moduleResolution: "bundler"`, a `../_shared/dangerous-calls.mjs` import
// from TS resolves to this declaration (TS maps `.mjs` → `.d.mts`).
//
// The module itself is plain dependency-light ESM so the plain-.mjs
// launcher/webui server can import it natively and the jiti-loaded TS
// extensions can import it with these types.
//
// SEE: docs/security-permissions.md ("Dangerous-call flagging").

/** State file name (sibling of settings.json in the agent dir). */
export const DANGEROUS_CALLS_STATE_FILE: string;
/**
 * TTL (ms) past a record's lastSeen after which it is reaped regardless
 * of the owner verdict (the bounded backstop).
 */
export const DANGEROUS_CALL_TTL_MS: number;
/**
 * How long (ms) a gone-owner (dead or recycled pid) record survives past
 * its lastSeen before being reaped.
 */
export const DANGEROUS_DEAD_GRACE_MS: number;
/**
 * lastCommand / recent[].command truncation length. The raw display prefix is
 * capped before the expensive redaction pass; the result is capped again.
 */
export const DANGEROUS_COMMAND_MAX_CHARS: number;
/** Per-record ring cap for remembered calls. */
export const DANGEROUS_RECENT_MAX: number;
/** Hard cap on durable per-session dangerous-call records. */
export const DANGEROUS_CALL_MAX_RECORDS: number;
/** Plural compatibility alias for the durable record cap. */
export const DANGEROUS_CALLS_MAX_RECORDS: number;
/** Marker substituted for secret-looking values by the bounded redactor. */
export const DANGEROUS_SECRET_REDACTION: string;
/** The decision vocabulary written by the permission gate. */
export const DANGEROUS_DECISIONS: readonly [
  "approved",
  "auto-allowed",
  "denied",
];

/** One remembered dangerous-scope invocation (ring item). */
export interface DangerousCallItem {
  /** The command, truncated to DANGEROUS_COMMAND_MAX_CHARS. */
  command: string;
  /** The outcome label (DANGEROUS_DECISIONS). */
  decision: string;
  /** ISO timestamp of the call. */
  at: string;
}

/** One per-session dangerous-call record. */
export interface DangerousCallRecord {
  /** The owning pi session id (the key; `pid:<pid>` for an in-memory session). */
  sessionId: string;
  /** Owner process (the pi process that made the calls). */
  pid: number;
  /** Total dangerous-scope invocations flagged. */
  count: number;
  /** The most recent command (truncated). */
  lastCommand: string;
  /** The most recent outcome label. */
  lastDecision: string;
  /** ISO timestamp of the first flagged call. */
  firstSeen: string;
  /** ISO timestamp of the most recent call (activity clock). */
  lastSeen: string;
  /** The last DANGEROUS_RECENT_MAX calls, oldest first. */
  recent: DangerousCallItem[];
}

/**
 * Path of the shared dangerous-call state file
 * (`$PI_CODING_AGENT_DIR/little-coder-dangerous-calls.json`).
 */
export function dangerousCallsStatePath(): string;

/**
 * Whether this record's owner is demonstrably GONE: the pid is dead, or
 * the pid was recycled — the process now holding it demonstrably started
 * after the record's lastSeen (best effort; probe failures degrade to
 * plain liveness). Exported so every consumer applies the SAME owner-gone
 * rule as the reaper (one implementation).
 */
export function isDangerousCallOwnerGone(r: DangerousCallRecord): boolean;
/**
 * Non-blocking twin of isDangerousCallOwnerGone: same dead-OR-recycled
 * rule, but the recycled-pid probe resolves via child_process.spawn
 * (non-blocking). Shares the probe memo (and in-flight dedup) with the
 * sync variant. Never rejects; degrades to plain liveness exactly like
 * the sync variant. A dead pid resolves true without any probe.
 */
export function isDangerousCallOwnerGoneAsync(
  r: DangerousCallRecord,
): Promise<boolean>;

/**
 * Drop malformed records, past-TTL records, and gone-owner records past
 * the dead grace; retain at most the durable newest-record cap. Recycled-pid
 * probes use bounded batches. Never throws.
 */
export function reapDangerousCalls(
  records: unknown,
  now?: number,
): DangerousCallRecord[];
/**
 * Non-blocking twin of reapDangerousCalls (same kept-set semantics, async
 * bounded batch probes). Never rejects.
 */
export function reapDangerousCallsAsync(
  records: unknown,
  now?: number,
): Promise<DangerousCallRecord[]>;
/**
 * Flag one dangerous-scope bash invocation for THIS session (upsert by
 * sessionId; count++, ring append). Call sites fire-and-forget — the
 * command path never awaits. Malformed machine state is repaired from its
 * recoverable JSON prefix, retaining live records where possible. The durable
 * newest-record cap records cumulative overflow in the state document and in
 * the optional result metadata. Never rejects: failure is swallowed (flagging
 * is an affordance, never a gate).
 */
export interface DangerousCallOverflowDetails {
  /** Cumulative number of oldest records evicted by the durable cap. */
  droppedRecords: number;
}

export function recordDangerousCall(opts: {
  sessionId: string | null | undefined;
  command: string;
  decision: string;
}): Promise<{
  ok: boolean;
  overflow?: true;
  overflowDetails?: DangerousCallOverflowDetails;
}>;
/**
 * Retain a fire-and-forget state write until it settles. Called by the
 * permission gate's markDangerousCall boundary; not a command-path await.
 */
export function trackDangerousCallWrite(write: Promise<unknown>): void;
/**
 * Wait for every tracked fire-and-forget dangerous-call write, including
 * writes added while draining. Intended for deterministic test cleanup.
 */
export function drainDangerousCallWrites(): Promise<void>;
/**
 * Lock-free snapshot read of all live records (atomic rename-based writes
 * guarantee a consistent read). Malformed / missing file → [] until a
 * machine-state writer repairs the file. Never throws.
 */
export function listDangerousCalls(): DangerousCallRecord[];
/**
 * Non-blocking twin of listDangerousCalls (same kept-set semantics, async
 * verdict) — the 1 Hz webui fleet path's source (consumed by
 * buildFleetSnapshot). Never rejects.
 */
export function listDangerousCallsAsync(): Promise<DangerousCallRecord[]>;
/**
 * This session's record (exact sessionId match), or null. Lock-free,
 * never throws.
 */
export function readDangerousCall(
  sessionId: string | null | undefined,
): DangerousCallRecord | null;

/** Redact credentials from a command without retaining the raw payload. */
export function redactDangerousCommand(text: unknown): string;
