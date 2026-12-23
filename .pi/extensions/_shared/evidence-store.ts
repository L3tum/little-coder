// ---------------------------------------------------------------------------
// Shared per-session evidence store (LEAF module)
// ---------------------------------------------------------------------------
// Port of local/tools/evidence.py. Per-session in-memory store of evidence
// entries. GAIA requires cite-before-answer, and these entries survive
// compaction (the evidence-compact extension preserves them).
//
// THIS MODULE MUST REMAIN A LEAF: it imports nothing (not even node
// builtins). evidence/, evidence-compact/ and browser-extract-retention/
// all import this file from _shared/ instead of importing
// ../evidence/index.ts across the extension boundary. That keeps the
// store free of any extension graph (typebox, pi types) and removes the
// extension→extension `index.ts` import edges flagged by the architecture
// review. Re-exported from evidence/index.ts for back-compat.
//
// WHY THE STORE CANNOT BE MODULE-SCOPED (bug class, third occurrence):
// pi loads each extension through its own jiti instance (moduleCache:
// false), so a module-level `const stores = new Map()` is instantiated
// ONCE PER IMPORTING EXTENSION — evidence-compact and
// browser-extract-retention each got their OWN empty copy of the map and
// silently saw zero entries (post-compaction preservation and evidence-ID
// citation in pruned placeholders no-op'd in production). vitest shares
// one module cache, so its tests can never observe the break; this shipped
// for exactly that reason. This is the THIRD instance of this bug class in
// the repo — the two prior fixes are the globalThis side-tables
// `__littleCoderSessionOutlineCache` (_shared/session-history.ts) and
// `__littleCoderSubprocessRegistry` (_shared/subprocess.ts); do not
// reintroduce module-scope state here. The backing Map therefore lives on
// globalThis under the documented key `__littleCoderEvidenceStore` (repo
// idiom: same naming convention, same seed-if-absent idiom, same
// `__get*()` test seam as those two), so every jiti module instance of
// this file shares ONE store.
//
// Session keying (`LITTLE_CODER_SESSION_ID` / "default"), the SNIPPET_CAP
// write-time truncation, and eviction/retention (resetSessionStore on
// session_shutdown; whole-bucket delete) are unchanged from the original
// module-scoped implementation.

/** One stored evidence snippet. `snippet` is capped at SNIPPET_CAP chars. */
export interface EvidenceEntry {
  id: string;
  source: string;
  note: string;
  snippet: string;
}

export const SNIPPET_CAP = 1024;

const EVIDENCE_STORE_GLOBAL_KEY = "__littleCoderEvidenceStore";

// Map<sessionId, entries[]>
type EvidenceStoreMap = Map<string, EvidenceEntry[]>;

function evidenceStoreMap(): EvidenceStoreMap {
  const g = globalThis as Record<string, unknown>;
  let stores = g[EVIDENCE_STORE_GLOBAL_KEY] as EvidenceStoreMap | undefined;
  if (!stores || !(stores instanceof Map)) {
    stores = new Map();
    g[EVIDENCE_STORE_GLOBAL_KEY] = stores;
  }
  return stores;
}

/**
 * Test hook: the shared backing store — the identical object stored on
 * `globalThis.__littleCoderEvidenceStore` (seed/assert the dedup; same
 * seam as `__getSubprocessRegistry()` / `__getOutlineCacheStore()`).
 */
export function __getEvidenceStore(): EvidenceStoreMap {
  return evidenceStoreMap();
}

function sessionKey(): string {
  return process.env.LITTLE_CODER_SESSION_ID || "default";
}

/**
 * Get-or-create the CURRENT session's entries array (the array is live:
 * pushing to it mutates the shared store). Callers that add entries must
 * still apply the SNIPPET_CAP truncation themselves, exactly as
 * EvidenceAdd always has.
 */
export function evidenceBucket(sessionId?: string): EvidenceEntry[] {
  const stores = evidenceStoreMap();
  const key = sessionId ?? sessionKey();
  let b = stores.get(key);
  if (!b) {
    b = [];
    stores.set(key, b);
  }
  return b;
}

/** Snapshot accessor for tests and cross-extension readers (never seeds). */
export function getSessionStore(sessionId?: string): EvidenceEntry[] {
  return evidenceStoreMap().get(sessionId ?? sessionKey()) ?? [];
}

/** Eviction primitive: drop one session's bucket (session_shutdown path). */
export function resetSessionStore(sessionId?: string): void {
  const key = sessionId ?? sessionKey();
  evidenceStoreMap().delete(key);
  evidenceBridgeStateMap().delete(key);
}

// ---------------------------------------------------------------------------
// Post-compaction bridge state (evidence-compact only)
// ---------------------------------------------------------------------------
// The bridge used to be re-emitted on EVERY compaction, so a session that
// compacts every ~15 turns got the same "4 evidence entries remain
// available" line 8+ times (measured: 8 bridges for 24 compactions in one
// session, several of them back to back). Each one also woke the agent for a
// turn of its own, because it was delivered with sendUserMessage, which
// always triggers a turn — the model dutifully answered the notice
// ("Standing by — tree clean…") three times in that session.
//
// evidence-compact now announces at most once per CHANGE: it remembers the
// signature of the entry set it last announced and stays quiet while that
// signature still describes the store AND the previous bridge is still in the
// live context. The signature lives here, on globalThis, for the same reason
// the entries do: a module-scoped Map would be private to one jiti module
// instance, and a second instance of the extension (reload, duplicate load)
// would then re-announce the identical line — which is precisely the noise
// being fixed. Same seed-if-absent + `__get*()` test seam idiom as the store.

/** sessionId -> what the bridge last announced, and when. */
type EvidenceBridgeStateMap = Map<string, EvidenceBridgeAnnouncement>;

/** One bridge announcement: the entry set it described, and its timestamp. */
export interface EvidenceBridgeAnnouncement {
  signature: string;
  /** Date.now() at announcement; lets a same-burst duplicate be recognised. */
  at: number;
  /**
   * Compactions seen since that announcement. Lets the caller keep an
   * unchanged set quiet without having to observe whether its own notice
   * landed (a `nextTurn` custom message is not persisted as a session entry),
   * while still refreshing a long session occasionally.
   */
  compactionsSince: number;
}

const EVIDENCE_BRIDGE_STATE_GLOBAL_KEY = "__littleCoderEvidenceBridgeState";

function evidenceBridgeStateMap(): EvidenceBridgeStateMap {
  const g = globalThis as Record<string, unknown>;
  let state = g[EVIDENCE_BRIDGE_STATE_GLOBAL_KEY] as
    EvidenceBridgeStateMap | undefined;
  if (!state || !(state instanceof Map)) {
    state = new Map();
    g[EVIDENCE_BRIDGE_STATE_GLOBAL_KEY] = state;
  }
  return state;
}

/**
 * Test hook: the shared bridge-announcement state (the identical object on
 * `globalThis.__littleCoderEvidenceBridgeState`).
 */
export function __getEvidenceBridgeState(): EvidenceBridgeStateMap {
  return evidenceBridgeStateMap();
}

/**
 * Identity of an evidence set. Buckets are append-only within a session, so
 * `count + newest id` pins the whole set: any EvidenceAdd changes the count,
 * and a session reset (or a different session) changes the newest id.
 */
export function evidenceBridgeSignature(entries: EvidenceEntry[]): string {
  const last = entries[entries.length - 1];
  return `${entries.length}:${last ? last.id : "-"}`;
}

/** What the bridge last announced for this session, if ever. */
export function getLastEvidenceBridgeAnnouncement(
  sessionId?: string,
): EvidenceBridgeAnnouncement | undefined {
  return evidenceBridgeStateMap().get(sessionId ?? sessionKey());
}

/** Record what the bridge just announced for this session. */
export function setLastEvidenceBridgeAnnouncement(
  announcement: EvidenceBridgeAnnouncement,
  sessionId?: string,
): void {
  evidenceBridgeStateMap().set(sessionId ?? sessionKey(), announcement);
}
