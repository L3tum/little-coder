// Declarations for fleet tail history and dead-member replay.

/** Maximum number of entries returned by a tail reply. */
export const TAIL_HISTORY_LIMIT: number;
/** Maximum bytes read from a frozen dead-member session file. */
export const TAIL_REPLAY_BYTES: number;

/** Find a recently dead member's frozen session file, if one remains. */
export function deadMemberSessionFile(pid: number): string | null;
