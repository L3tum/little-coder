// Type declarations for concurrency.mjs (the shared global max-concurrency
// slot manager). Sibling `.d.mts` next to the `.mjs`: under the repo's
// `moduleResolution: "bundler"`, a `../_shared/concurrency.mjs` import from
// TS resolves to this declaration (TS maps `.mjs` → `.d.mts`).
//
// The module itself is plain dependency-light ESM (node:fs + proper-lockfile
// transitively via settings-write.mjs) so the plain-.mjs launcher can import
// it natively and the jiti-loaded TS extensions can import it with these
// types.

/** Default cap when the setting is missing/invalid/non-positive. */
export const DEFAULT_MAX_CONCURRENCY: number;
/** State file name (sibling of settings.json in the agent dir). */
export const CONCURRENCY_STATE_FILE: string;
/**
 * Bound on the pidStartedAfter probe memo (a hostile state file with many
 * unique (pid, recorded-at) pairs must not grow it without limit). Eviction
 * is oldest-first (LRU), not all-or-nothing. Exported so tests can fill the
 * memo to the cap without knowing the internal size.
 */
export const PID_START_MEMO_MAX: number;
/** Maximum distinct PIDs requested from one platform probe child. */
export const PID_START_BATCH_MAX: number;
/** Maximum simultaneous probe children in one async batch pass. */
export const PID_START_BATCH_CONCURRENCY: number;
/**
 * Bounded queue wait (ms) — the DEFAULT when the optional
 * `little_coder.concurrency_queue_max_wait_ms` setting is missing/invalid.
 * After this long of unsuccessful polling, acquire degrades to run-anyway
 * (no slot) rather than waiting forever. Breaks the nested-delegation
 * deadlock; the run goes UNCOUNTED above the cap for its whole duration
 * (marked in the state file, flagged in the fleet view) — never a hang.
 */
export const DEFAULT_MAX_WAIT_MS: number;
/**
 * Hard cap on the bounded queue wait (ms): 1 hour. The
 * `concurrency_queue_max_wait_ms` setting is clamped to this value so an
 * absurdly large user setting still honors the "no wait-forever" guarantee.
 */
export const MAX_QUEUE_WAIT_MS: number;
/**
 * Env var carrying the lendable slot id to a subagent child (so the first
 * subagent of a waiting level borrows the parent's slot — one slot per
 * waiting pair; deeper levels acquire their own while the parent's loan is
 * still held).
 */
export const SUBAGENT_SLOT_ENV: string;
/** Pid of the parent currently holding the inherited slot loan. */
export const SUBAGENT_SLOT_PARENT_ENV: string;
/**
 * Default "user-wait" tool names: tool calls that block until a HUMAN
 * responds (an interactive question, or a plan review in the browser). While
 * a top-level session is blocked on such a call, the concurrency extension
 * releases the session's slot and re-acquires it (bounded queue wait) when
 * the call returns.
 */
export const DEFAULT_USER_WAIT_TOOLS: string[];
/**
 * RAM budget per concurrently running agent slot (v1 constant; an optional
 * user setting is a named follow-up). A slot is a FULL pi process
 * (~300–500 MB RSS).
 */
export const BYTES_PER_SLOT: number;
/**
 * Floor for the RAM-limited effective cap (matches the /max-concurrency ≥2
 * self-deadlock floor).
 */
export const MIN_EFFECTIVE_CONCURRENCY: number;

/**
 * Path of the shared slot state file:
 * `$PI_CODING_AGENT_DIR/little-coder-concurrency.json` or
 * `~/.pi/agent/little-coder-concurrency.json`.
 */
export function concurrencyStatePath(): string;

/**
 * Read `little_coder.max_concurrency` from the GLOBAL settings file
 * (default 8; invalid/non-positive → 8). NEVER throws.
 *
 * Cross-reference: subagent/settings.ts getMaxConcurrency() reads the same
 * file + key — keep the two readers in sync.
 */
export function readMaxConcurrency(): number;

/**
 * Read `little_coder.concurrency_queue_max_wait_ms` from the GLOBAL settings
 * file: a finite value ≥ 1 is used as an integer millisecond count; missing
 * / invalid / non-positive → DEFAULT_MAX_WAIT_MS. Never throws. There is no
 * "wait forever" value — the bound is the nested-deadlock breaker.
 */
export function readQueueMaxWaitMs(): number;

/**
 * Read `little_coder.concurrency_user_wait_tools` from the GLOBAL settings
 * file: an array of trimmed, non-empty tool-name strings. Any array value
 * is the user's explicit choice — empty array = feature disabled, and
 * invalid entries (non-strings, blank) are dropped (an all-invalid array
 * becomes `[]`, i.e. disabled). Only missing / null / non-array values / a
 * read failure fall back to DEFAULT_USER_WAIT_TOOLS. Re-read on every call
 * so a live settings edit applies to the next tool call. Never throws.
 */
export function readUserWaitTools(): string[];

/**
 * Lock-free pre-check: does `slotId`'s slot entry currently carry a
 * `borrowedBy`? Used before releasing the session's slot while waiting on
 * user feedback (releasing a LOANED slot would drop the child's
 * accounting). A read failure returns `true` (keep holding — never orphan a
 * loan); an unknown slot id returns `false`. Never throws.
 */
export function isSlotBorrowed(slotId: string): boolean;

/**
 * RAM-aware effective concurrency cap:
 * `max(2, min(configuredMax, floor(os.freemem() / BYTES_PER_SLOT)))`. Free
 * memory only LOWERS the configured cap; the floor guards low-memory
 * machines from starving to 0/1. A configured max below the floor is
 * returned as-is. Any os.freemem() failure falls back to the configured
 * max (fail-safe). NEVER throws.
 */
export function effectiveMaxConcurrency(configuredMax?: number): number;

/**
 * Whether a pid refers to a live process (kill(pid, 0): ESRCH → false,
 * EPERM → true, non-numeric → false).
 */
export function pidAlive(pid: unknown): boolean;

/**
 * Parse a ps(1) etime string ("[[dd-]hh:]mm:ss") into whole seconds; null
 * when unparseable (including a days prefix on a 2-part shape, which ps
 * never produces). Exported as the test seam for the table pinned in
 * concurrency.test.ts — pidStartedAfter uses it to gate pending-prompt
 * recovery, so the parse must stay pinned.
 */
export function parseEtimeSeconds(s: string): number | null;

/**
 * Sleep up to `ms`; resolves `false` if `signal` aborts first.
 */
export function sleepAbortable(
  ms: number,
  signal?: AbortSignal,
): Promise<boolean>;

/**
 * Whether the process currently holding `pid` demonstrably started AFTER
 * `sinceMs` (i.e. the pid has been recycled and its holder is not the
 * original process that recorded something at/after `sinceMs`). Best
 * effort, never throws; any probe failure returns false (degrades to
 * plain pidAlive liveness). This SYNC variant (a synchronous spawn) is for
 * non-async callers (scripts, one-shot checks); the hot consumers — the 1
 * Hz fleet path and the pre-lock outbox/slot reapers — use the non-BLOCKING
 * batch twin pidStartedAfterBatchAsync. No probe fan-out runs under the
 * settings lock. The verdict is memoized per (pid, sinceMs) for ~1 s
 * (SHARED by both variants — a verdict one consumer just paid for is free
 * for the other), in a memo capped at PID_START_MEMO_MAX with oldest-first
 * (LRU) eviction. `sinceMs` is typed `unknown` on purpose: callers pass
 * `Date.parse(...)` of a recorded timestamp, and any non-finite value
 * fails safe to false (liveness-only behavior). Entries within the 5 s
 * tolerance window of `sinceMs` are never probed (ps etime has 1 s
 * resolution — the probe's documented blind spot; the outbox's 7-day TTL
 * is the backstop).
 */
export function pidStartedAfter(pid: unknown, sinceMs: unknown): boolean;

/**
 * Non-BLOCKING recycled-pid probe: same (pid, sinceMs) → "definitely a
 * different process" contract as pidStartedAfter, but resolves via
 * child_process.spawn instead of spawnSync — for the hot fleet path (1 Hz
 * webui poll / SSE initial frame / ops requests) so it never blocks the
 * event loop. Same guards, same shared memo, plus in-flight dedup
 * (concurrent callers for the same pair share ONE probe). Never rejects;
 * degrades to plain liveness exactly like the sync variant.
 */
export function pidStartedAfterAsync(
  pid: unknown,
  sinceMs: unknown,
): Promise<boolean>;

/** One recycled-PID probe request; tuples are accepted at runtime too. */
export interface PidStartRequest {
  pid: unknown;
  sinceMs: unknown;
}

/**
 * Bounded, deduplicated async probe pass. Results align with the input;
 * invalid/dead/tolerance-window requests are false. Raw probes are shared
 * by PID and multi-PID batches have a hard child-concurrency bound.
 */
export function pidStartedAfterBatchAsync(
  requests: Array<PidStartRequest | [unknown, unknown]>,
): Promise<boolean[]>;

/** Synchronous lock-free batch twin of pidStartedAfterBatchAsync. */
export function pidStartedAfterBatch(
  requests: Array<PidStartRequest | [unknown, unknown]>,
): boolean[];

/**
 * Test helper: drop the pidStartedAfter probe/raw memos (forces re-probing
 * on the next call) AND the in-flight async probe registries.
 */
export function __resetPidStartMemo(): void;

/**
 * Register the slot id this process's TOP-LEVEL session holds (null when
 * the session runs degraded / is a subagent process, i.e. holds no session
 * slot). Set by the concurrency extension; read by runAgent/issue-agent to
 * decide whether they can borrow the session slot. Relies on the
 * one-top-level-session-per-process invariant: a second instance in the same
 * process would clobber the first's id (conservative failure — a missed
 * borrow, never over-admission).
 */
export function setProcessSlotId(slotId: string | null): void;

/** @returns the session slot id this process holds, or null. */
export function getProcessSlotId(): string | null;

/**
 * Lend `slotId` to a subagent run the caller will wait on: under the shared
 * lock, set `borrowedBy` = borrowerPid on the entry IF it exists and is not
 * already borrowed (atomic first-writer-wins for the parallel fan-out: the
 * first subagent borrows, siblings fall back to acquireSlot). If
 * `previousBorrowerPid` is supplied and matches the current loan holder,
 * atomically hand the loan off to borrowerPid instead. The slot stays in
 * the pool and is still reaped by the OWNER's liveness, including a
 * recycled pid whose current holder started after `startedAt`. Never
 * rejects — any failure (missing/unknown/released slot, malformed state, lock exhaustion)
 * → `{ ok: true, borrowed: false }`.
 */
export function borrowSlot(
  slotId: string,
  borrowerPid: number,
  previousBorrowerPid?: number,
): Promise<{ ok: true; borrowed: boolean }>;

/**
 * Lock-free pre-check: is `slotId` currently lendable — its slot entry
 * exists, is NOT already borrowed, and is owned by a live, non-recycled
 * pid? Used to skip
 * the borrowSlot round-trip in a parallel fan-out where a sibling will win
 * the race anyway. Reads the state file WITHOUT the shared lock; a `false`
 * here is advisory only (caller falls through to acquireSlot, the safe
 * over-count direction). Never throws.
 */
export function isSlotLendable(slotId: string): boolean;

/**
 * Return a borrowed slot to its owner: clear `borrowedBy`, but ONLY when it
 * still names borrowerPid (the guard exists so one borrower never clears a
 * DIFFERENT pid's live loan — e.g. a same-process sibling that won the race,
 * or a stale call — preserving the under-count fail-safe). The slot owner
 * may also clear a dead deeper handoff borrower during final cleanup; a
 * live deeper loan is left untouched. No-op when the entry is gone. Never
 * throws.
 */
export function unborrowSlot(
  slotId: string,
  borrowerPid: number,
): Promise<void>;

/**
 * Record that this process ran (or is running) a degraded, uncounted
 * request: one entry per pid in the state file's `degraded` array
 * ({pid, at, reason}); a re-degrade updates the existing entry. Dead-pid
 * entries are reaped under the same lock. Never throws.
 */
export function recordDegradedRun(reason: string): Promise<void>;

/**
 * Pids with a LIVE degraded-run record (dead pids filtered) — the fleet
 * view uses this to flag a member that ran uncounted instead of showing it
 * misleadingly idle. Never throws.
 */
export function degradedPids(): Set<number>;

export interface AcquireSlotOptions {
  /**
   * Called (throttled) while the pool is full: on the first poll, whenever
   * the count changes, and at most once every `notifyThrottleMs`.
   */
  onWait?: (count: number, max: number) => void;
  /** Abort signal — aborting while queued ends the wait. */
  signal?: AbortSignal;
  /** Poll interval (ms) while waiting. Default DEFAULT_SLOT_WAIT_MS. */
  waitMs?: number;
  /**
   * Bounded queue wait (ms). After this long of unsuccessful polling the
   * acquire degrades to run-anyway (no slot). Default DEFAULT_MAX_WAIT_MS.
   */
  maxWaitMs?: number;
  /**
   * onWait re-notify interval (ms) while the pool stays full at the same
   * count. 0 disables the throttle. Default NOTIFY_THROTTLE_MS.
   */
  notifyThrottleMs?: number;
  /**
   * Queue-wait deadline outcome. "degrade" (default) runs UNCOUNTED on
   * timeout (marked in the state file) — sound for ONE interactive session.
   * "fail" returns the `expired` result instead: the run is REFUSED (nothing
   * held, nothing marked, nothing spawned). Fan-out callers (the subagent
   * runner) must use "fail": N » max simultaneous waiters would otherwise
   * all degrade at the same deadline — an uncounted stampede past the
   * machine-wide cap (the OOM vector the cap exists to prevent).
   */
  onTimeout?: "degrade" | "fail";
}

/**
 * Acquire result: a held slot, a fail-safe "run anyway" (degraded), a
 * queue-wait REFUSAL under onTimeout "fail" (expired — nothing held,
 * nothing marked degraded), or an aborted-while-waiting outcome
 * (slotId null, nothing held).
 */
export type AcquireSlotResult =
  | { ok: true; slotId: string }
  | {
      ok: true;
      slotId: null;
      degraded: true;
      reason: "queue-timeout" | "state-error";
    }
  | {
      ok: true;
      slotId: null;
      expired: true;
      /** Milliseconds actually waited before the refusal. */
      waitedMs: number;
      /** Last pool count observed while polling (-1 = never observed). */
      count: number;
    }
  | { ok: true; slotId: null; aborted: true };

/**
 * Acquire one global slot, waiting (poll + retry under the shared settings
 * lock) while the pool is full. Dead and recycled-owner leases are reaped
 * inside the locked RMW. `max` is re-read on every attempt as the RAM-aware
 * effective cap (effectiveMaxConcurrency). The queue wait is
 * bounded (default DEFAULT_MAX_WAIT_MS): on timeout it degrades to
 * `{ ok: true, slotId: null, degraded: true }` (run anyway), or — with
 * `onTimeout: "fail"` — refuses with `{ ok: true, slotId: null,
 * expired: true, waitedMs, count }` (fan-out default). NEVER rejects —
 * every failure yields a decision, never a throw.
 */
export function acquireSlot(
  opts?: AcquireSlotOptions,
): Promise<AcquireSlotResult>;

/**
 * Release a previously acquired slot. `null`/`undefined` is a no-op
 * (returns true — nothing to hold).
 *
 * NEVER throws; failures are REPORTED, not swallowed: `true` = the state
 * file is in the released state (entry removed or already absent),
 * `false` = the locked RMW failed and the entry may still be on disk.
 * A false entry is owned by THIS live pid, so the dead/recycled-owner
 * reaper can never reclaim it — slot-tracking callers must retry (the
 * concurrency extension parks failed releases and sweeps); callers that
 * ignore the result rely on process-death reaping as the backstop.
 */
export function releaseSlot(
  slotId: string | null | undefined,
): Promise<boolean>;

/**
 * Cheap LOCK-FREE peek at whether the pool looks full right now (plain
 * unlocked read + dead/recycled-owner filter, no reaping write, no lock).
 * Approximate by design — see the .mjs docstring. ANY read/parse failure reports false
 * (fail open to the legacy preflight queue).
 */
export function peekPoolFull(): boolean;
