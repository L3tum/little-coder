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
  evidenceStoreMap().delete(sessionId ?? sessionKey());
}
