// Declarations for server-fleet.mjs. Reuse the shared state-file contracts
// instead of maintaining a second member/owner shape here.

import type {
  WebUiMemberEntry,
  WebUiOwnerEntry,
} from "../_shared/webui-state.mjs";

/** A live fleet member with concurrency-slot state merged in. */
export interface FleetMember extends Omit<
  WebUiMemberEntry,
  "ops" | "subagent"
> {
  /** Normalized to a boolean for every snapshot row. */
  subagent: boolean;
  slotHeld: boolean;
  slotDegraded: boolean;
}

export interface FleetSnapshot {
  owner: WebUiOwnerEntry | null;
  members: FleetMember[];
  lostPrompts: Array<{
    pid: number;
    sessionFile: string | null;
    submittedAt: string;
    prompt: string;
  }>;
  dangerous: Array<{
    sessionId: string;
    pid: number;
    count: number;
    lastCommand: string;
    lastDecision: string;
    lastSeen: string;
  }>;
}

/** Build a best-effort fleet snapshot; never rejects. */
export function buildFleetSnapshot(): Promise<FleetSnapshot>;
