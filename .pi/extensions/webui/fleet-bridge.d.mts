// Type declarations for fleet-bridge.mjs (session tailers — the P2 live
// conversation view). Sibling `.d.mts` next to the `.mjs`.

export interface SessionTailerHandle {
  /**
   * Start (or re-POST) a tail for `pid` on `sessionFile` (null = the member
   * has not reported a path yet — the tailer waits). Returns the bounded
   * history (last 200 entries) when the file already exists, plus `ready`.
   * A pending tailer's first file contents are emitted live instead (the
   * "blank until first assistant flush" caveat). `token` is the member's
   * instance token captured at start: a re-POST at a DIFFERENT token
   * (recycled pid) stops the old tailer and starts fresh for the new
   * instance — it never retargets the old one (legacy token-less tailers
   * match token-less re-POSTs).
   */
  tail(
    pid: number,
    sessionFile: string | null,
    token?: string,
  ): { history: Array<Record<string, unknown>>; ready: boolean };
  /** Stop the tail for `pid` (no-op when not tailed). */
  untail(pid: number): void;
  /**
   * Align tailers with the live fleet: drop tailers for gone members,
   * STOP tailers whose member re-registered under a DIFFERENT instance
   * token (recycled pid — never retarget; a re-POST re-arms at the new
   * token), re-key tailers whose sessionFile changed (TUI /new, /resume),
   * resolve tailers waiting for a path.
   */
  sync(
    members: Array<{
      pid: number;
      sessionFile?: string | null;
      token?: string;
    }>,
  ): void;
  /** Stop all tailers. */
  close(): void;
  /** Pids currently tailed. */
  tailedPids(): number[];
}

export interface SessionTailerOpts {
  /** Emit a complete parsed entry. Must not throw (it is caught). */
  onEntry?: (pid: number, entry: Record<string, unknown>) => void;
  /** Bounded history size for the tail() reply (default 200). */
  historyLimit?: number;
  /** Fallback mtime/size poll interval (ms, default 2000). */
  pollMs?: number;
  /** Byte window for the bounded initial history read (default 512 KB, 16 KB floor). */
  tailBytes?: number;
}

export function createSessionTailers(
  opts?: SessionTailerOpts,
): SessionTailerHandle;
