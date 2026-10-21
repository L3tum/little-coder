/**
 * Per-process "human wait" marker (see human-wait.mjs header): records which
 * tool calls of THIS process are currently blocked on a human (an
 * interactive confirm prompt) so tool-timeout and concurrency can stop
 * counting limits against a human-waiting call. Never throws; fail-safe.
 */

/**
 * Read the human-wait marker for THIS process.
 * @returns `{pid, waitIds, startedAt}` or null when no wait is active
 *   (missing/malformed/not-ours file — never throws).
 */
export function readHumanWaits(): {
  pid: number;
  waitIds: string[];
  startedAt: number;
} | null;

/**
 * Record that THIS process is blocked on a human for `waitId` (normally the
 * in-flight toolCallId). Concurrent waits accumulate; the marker is removed
 * when the last ends.
 */
export function beginHumanWait(waitId: string): void;

/** Clear `waitId` from THIS process's human waits. */
export function endHumanWait(waitId: string): void;

/**
 * True when THIS process currently has a human wait active for
 * `toolCallId` (its own marker file lists the id).
 */
export function humanWaitActiveFor(toolCallId: string): boolean;

/**
 * Test helper: drop THIS process's marker file (simulates a crash that
 * skipped the end).
 */
export function clearHumanWaitMarker(): void;
