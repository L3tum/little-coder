// Type declarations for pending-prompt-outbox.mjs (the durable outbox for
// prompts held in preflight — queued on the global concurrency slot).
// Sibling `.d.mts` next to the `.mjs`: under the repo's
// `moduleResolution: "bundler"`, a `../_shared/pending-prompt-outbox.mjs`
// import from TS resolves to this declaration (TS maps `.mjs` → `.d.mts`).
//
// The module itself is plain dependency-light ESM so the plain-.mjs
// launcher/webui server can import it natively and the jiti-loaded TS
// extensions can import it with these types.
//
// SEE: plans/pending-prompt-outbox.md

/** State file name (sibling of settings.json in the agent dir). */
export const PENDING_PROMPT_STATE_FILE: string;
/**
 * TTL (ms) for entries whose owner pid is DEAD — after this the session is
 * considered abandoned and the entry is reaped. Live-pid entries are never
 * TTL-reaped.
 */
export const PENDING_PROMPT_TTL_MS: number;

/** One durable pending-prompt record (crash-recovery payload). */
export interface PendingPromptEntry {
  /** Random entry id (clear target). */
  id: string;
  /** Owner process (the pi process holding the prompt in preflight). */
  pid: number;
  /** The raw user prompt text (after expansion). */
  prompt: string;
  /**
   * The owner session's JSONL file (the recovery matcher). null when the
   * owner has no file-backed session (unrecoverable by design, recorded
   * for fleet visibility only).
   */
  sessionFile: string | null;
  /** ISO timestamp (display + TTL). */
  submittedAt: string;
}

/**
 * Path of the shared pending-prompt state file
 * (`$PI_CODING_AGENT_DIR/little-coder-pending-prompts.json`).
 */
export function pendingPromptStatePath(): string;
/**
 * Drop malformed entries + DEAD-pid entries older than the TTL. Live-pid
 * entries are always kept. Never throws.
 */
export function reapPendingPrompts(
  entries: unknown,
  now?: number,
): PendingPromptEntry[];
/**
 * Record that THIS process's prompt is held in preflight. MUST be awaited
 * before the slot wait begins (durability). One entry per pid (a re-record
 * replaces). Never rejects: failure → { ok: false } (the caller runs on).
 */
export function recordPendingPrompt(opts: {
  prompt: string;
  sessionFile?: string | null;
}): Promise<{ ok: true; id: string } | { ok: false }>;
/**
 * Clear one recorded prompt (settled with the message persisted, or
 * preflight cancelled). No-op when unknown. Never throws.
 */
export function clearPendingPrompt(
  id: string | null | undefined,
): Promise<void>;
/**
 * Lock-free snapshot read of all entries (atomic rename-based writes
 * guarantee a consistent read). Malformed / missing file → []. Never
 * throws.
 */
export function listPendingPrompts(): PendingPromptEntry[];
/**
 * Entries whose owner pid is DEAD — the "lost while queued" set (recovery
 * candidates / the webui fleet view's lost-prompts list). Never throws.
 */
export function lostPendingPrompts(): PendingPromptEntry[];
