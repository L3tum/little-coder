/** Fleet-member tail history and bounded dead-member replay. */

import { readFileSync } from "node:fs";
import { webUiStatePath } from "../_shared/webui-state.mjs";

/** Bounded entry history the tail reply carries (plan §3.5). */
export const TAIL_HISTORY_LIMIT = 200;
/**
 * Bounded read window for the ONE-SHOT dead-member replay (a late tail
 * re-attach after the member closed) — mirrors fleet-bridge's 512 KB
 * tail window: only the LAST ≤512 KB of the (frozen) session file is
 * ever read, never the whole file.
 */
export const TAIL_REPLAY_BYTES = 512 * 1024;

/**
 * The sessionFile of a RECENTLY DEAD fleet member (raw state read).
 * readWebUiState() normalizes (reaps) dead pids out of the snapshot, so a
 * late tail re-attach after child close must look at the RAW file: a
 * closed member's entry lingers there until any live member's next tick
 * reaps it. Returns null when no raw member entry with that pid carries
 * a sessionFile. Never throws.
 * @param {number} pid
 * @returns {string | null}
 */
export function deadMemberSessionFile(pid) {
  try {
    const raw = JSON.parse(readFileSync(webUiStatePath(), "utf-8"));
    const members = Array.isArray(raw?.members) ? raw.members : [];
    const m = members.find((x) => x && x.pid === pid);
    return m && typeof m.sessionFile === "string" ? m.sessionFile : null;
  } catch {
    return null;
  }
}
