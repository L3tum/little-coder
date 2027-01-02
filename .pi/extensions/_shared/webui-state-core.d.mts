// Type declarations for webui-state-core.mjs (the fleet web-UI state-file
// core: path, locked read-modify-write, normalization, reaping). Sibling
// `.d.mts` next to the `.mjs`: under the repo's `moduleResolution:
// "bundler"`, a `./webui-state-core.mjs` import from TS resolves to this
// declaration (TS maps `.mjs` → `.d.mts`).
//
// The shared state-file types (WebUiOwnerEntry, WebUiMemberOp,
// WebUiMemberEntry, WebUiMemberFields, WebUiState, WebUiLockOpts) live in
// THIS declaration — the sibling submodules' `.d.mts` files import them
// from here.

/** State file name (sibling of settings.json in the agent dir). */
export const WEBUI_STATE_FILE: string;

/**
 * Max age (ms) of an owner entry's `renewedAt` stamp before the owner is
 * treated as stale (dead, re-claimable) regardless of pid liveness. The 5 s
 * owner tick renews via assertOwner, so 30 s = 6 ticks of slack.
 */
export const MAX_OWNER_AGE_MS: number;
/**
 * Hard cap on persisted/live member rows. Overflow registration is refused;
 * sharding is the documented follow-up for fleets above this bound.
 */
export const WEBUI_MEMBER_MAX: number;

/** A live owner entry (dead owners normalize to null). */
export interface WebUiOwnerEntry {
  pid: number;
  /** Process start time (ms epoch) — the owner tie-break key. */
  startedAt: number;
  /** ISO timestamp of the last claim/re-assert. */
  claimedAt: string;
  /** Epoch ms of the last owner-tick renewal (absent in pre-renewal files). */
  renewedAt?: number;
  /**
   * Per-process instance token (absent in pre-token files): minted by the
   * claiming process and re-stamped on the pid-recycling takeover path.
   */
  token?: string;
  /** Actual bound host, published after a successful listen. */
  host?: string;
  /** Actual kernel-assigned port (never the configured ephemeral value 0). */
  port?: number;
}

/** One op queued for a member by the owner (ops queue, §3.4a of the plan). */
export interface WebUiMemberOp {
  id: string;
  op: string;
  text?: string;
  deliverAs?: "steer" | "followUp";
}

/** A fleet member entry in the state file. */
export interface WebUiMemberEntry {
  pid: number;
  /** Process start time (ms epoch) — preserved across re-registration. */
  startedAt: number;
  cwd: string;
  sessionFile: string | null;
  sessionName: string | null;
  /**
   * "print" is the real mode of subagent members (display-only; owner
   * election filters on "tui", so they can never win the owner slot).
   */
  mode: "tui" | "web-rpc" | "print";
  /**
   * Display-only "parent" pid — the member's UI card is grouped under
   * this process's screen. TWO meanings by member kind (NEVER use it for
   * liveness/kill decisions — it is a grouping hint, not a process link;
   * a stale or unresolvable value just degrades the grouping):
   *   - web-UI child (mode "web-rpc"): the OWNER runtime's pid (the
   *     process that spawned the child; from LITTLE_CODER_OWNER_PID).
   *   - subagent (subagent: true): the GRANDPARENT pid — the parent pi
   *     runtime. The subagent's DIRECT parent is the launcher wrapper, so
   *     the direct ppid is not the grouping target; the grandparent is
   *     resolved from /proc (see webui-parent-pid.mjs).
   */
  parentPid?: number;
  /** Unique RPC-child id (set by the child from LITTLE_CODER_WEB_CHILD_ID). */
  webChildId?: number;
  /**
   * Subagent member flag (always the literal `true` when present — never
   * false). Grouping is best-effort: the member is listed under its
   * parent's screen ONLY when parentPid is resolvable, and degrades to a
   * standalone card with a `subagent` badge otherwise. Display-only: owner
   * election filters on mode "tui", so a subagent can never win the owner
   * slot.
   */
  subagent?: boolean;
  /**
   * Per-process instance token (absent in pre-token entries): minted once
   * per process at extension load and registered with it. Validated at op
   * delivery (queueOp/popMyOps) and by the tailer sync; a same-pid
   * re-registration under a FOREIGN token (pid recycling) REPLACES the
   * entry wholesale under the lock, dropping its stale ops.
   */
  token?: string;
  ops: WebUiMemberOp[];
}

/** Fields accepted by registerMember. */
export interface WebUiMemberFields {
  pid: number;
  startedAt: number;
  cwd: string;
  mode?: "tui" | "web-rpc" | "print";
  parentPid?: number;
  sessionFile?: string | null;
  sessionName?: string | null;
  /** Unique RPC-child id; kept only when a positive integer. */
  webChildId?: number;
  /** Subagent member flag; kept only as the literal true. */
  subagent?: boolean;
  /**
   * Per-process instance token (minted once per process); persisted in the
   * member entry and used for delivery-time identity validation. Omit for
   * legacy (token-less) entries — a token-less entry only ever matches a
   * missing token.
   */
  token?: string;
}

/** Normalized state document. */
export interface WebUiState {
  owner: WebUiOwnerEntry | null;
  members: WebUiMemberEntry[];
}

export interface WebUiLockOpts {
  staleMs?: number;
  maxRetries?: number;
  retryDelayMs?: number;
}

/**
 * Path of the shared web-UI state file:
 * `$PI_CODING_AGENT_DIR/little-coder-webui.json` or
 * `~/.pi/agent/little-coder-webui.json`.
 */
export function webUiStatePath(): string;

/**
 * Read-modify-write the web-UI state file under the shared lock (delegate
 * over updateSettingsFile). Malformed machine state is repaired from the
 * recoverable JSON prefix, retaining live owner/member records where
 * possible. A newer-than-supported schema version is still refused WITHOUT
 * writing (the file is left byte-identical), including when repair is
 * needed. `mutate` returning `false` skips the write. Never rejects.
 */
export function updateWebUiState(
  mutate: (doc: Record<string, unknown>) => false | void,
  opts?: WebUiLockOpts,
): Promise<{
  ok: boolean;
  path: string;
  value?: Record<string, unknown>;
  error?: string;
}>;

/**
 * Normalize a raw parsed document into the expected shape (dead pids
 * dropped, malformed shapes coerced, stale owners re-claimable, and the
 * member array capped at WEBUI_MEMBER_MAX). null when unusable. Never
 * throws.
 */
export function normalizeState(raw: unknown): WebUiState | null;

/**
 * Did reaping (dead owner / dead + malformed members) change the document
 * vs the raw file? No-claim write paths use this to persist a reaped file.
 * Call BEFORE overwriting doc.owner/doc.members with the normalized values.
 */
export function reapChanged(
  doc: Record<string, unknown>,
  state: WebUiState,
): boolean;

/** Write the normalized state back with the schema version. */
export function commitState(
  doc: Record<string, unknown>,
  state: WebUiState,
): void;

/**
 * Read the state file (no lock, no write; live pids only). Missing /
 * malformed → null. Never throws.
 */
export function readWebUiState(): WebUiState | null;
