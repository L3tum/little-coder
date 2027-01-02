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
// Session keying (`LITTLE_CODER_SESSION_ID` / "default") and SNIPPET_CAP
// truncation are unchanged. Recent memory is capped per session and globally;
// session_shutdown releases only that window, while resetSessionStore remains
// the explicit full-eviction primitive. A capped durable overflow archive is
// installed by evidence/index.ts through the adapter seam below.

/** One stored evidence snippet. Strings and entry counts are bounded at the
 * write/read boundary so a hostile tool call cannot grow the store without
 * limit. */
export interface EvidenceEntry {
  id: string;
  source: string;
  note: string;
  snippet: string;
}

export const SNIPPET_CAP = 1024;
export const EVIDENCE_ID_CAP = 256;
export const EVIDENCE_SOURCE_CAP = 4096;
export const EVIDENCE_NOTE_CAP = 1024;
export const EVIDENCE_SNIPPET_STORAGE_CAP = SNIPPET_CAP + 128;

/** Recent in-memory window and the larger durable overflow archive. The
 * durable archive includes the recent window as well, so evicting an old
 * memory entry never discards it before it has a durable copy. */
export const EVIDENCE_MEMORY_CAP = 100;
export const EVIDENCE_IN_MEMORY_CAP = EVIDENCE_MEMORY_CAP;
export const EVIDENCE_DURABLE_CAP = 500;
export const EVIDENCE_SESSION_CAP = 16;
export const EVIDENCE_DURABLE_SESSION_CAP = 32;
export const EVIDENCE_BRIDGE_SESSION_CAP = 32;

const EVIDENCE_STORE_GLOBAL_KEY = "__littleCoderEvidenceStore";
const EVIDENCE_STATE_PROPERTY = "__littleCoderEvidenceStoreState";
const EVIDENCE_ADAPTER_GLOBAL_KEY = "__littleCoderEvidenceDurableAdapter";

// Map<sessionId, recent entries[]>. The map remains the public/globalThis
// compatibility surface; its non-enumerable state property holds the capped
// durable archive and load markers without adding another global slot that
// tests or embedders could accidentally leave stale.
type EvidenceStoreMap = Map<string, EvidenceEntry[]>;

interface EvidenceStoreState {
  durable: Map<string, EvidenceEntry[]>;
  loaded: Set<string>;
}

/** Synchronous persistence adapter. The leaf deliberately remains import-free;
 * evidence/index.ts supplies the node:fs implementation. Keeping the adapter
 * on globalThis also makes it shared by pi's per-extension jiti instances. */
export interface EvidenceDurableAdapter {
  load(sessionId: string): EvidenceEntry[] | undefined;
  save(sessionId: string, entries: readonly EvidenceEntry[]): void;
  clear(sessionId: string): void;
}

function evidenceStoreMap(): EvidenceStoreMap {
  const g = globalThis as Record<string, unknown>;
  let stores = g[EVIDENCE_STORE_GLOBAL_KEY] as EvidenceStoreMap | undefined;
  if (!stores || !(stores instanceof Map)) {
    stores = new Map();
    g[EVIDENCE_STORE_GLOBAL_KEY] = stores;
  }
  return stores;
}

function evidenceStoreState(stores: EvidenceStoreMap): EvidenceStoreState {
  const target = stores as unknown as Record<string, unknown>;
  let state = target[EVIDENCE_STATE_PROPERTY] as EvidenceStoreState | undefined;
  if (
    !state ||
    !(state.durable instanceof Map) ||
    !(state.loaded instanceof Set)
  ) {
    state = { durable: new Map(), loaded: new Set() };
    Object.defineProperty(stores, EVIDENCE_STATE_PROPERTY, {
      value: state,
      configurable: true,
      enumerable: false,
      writable: false,
    });
  }
  return state;
}

function durableAdapter(): EvidenceDurableAdapter | undefined {
  return (globalThis as Record<string, unknown>)[
    EVIDENCE_ADAPTER_GLOBAL_KEY
  ] as EvidenceDurableAdapter | undefined;
}

/** Install/replace the durable persistence adapter (primarily the evidence
 * composition root and hermetic tests). Passing undefined disables disk I/O
 * while retaining the bounded in-process overflow archive. */
export function __setEvidenceDurableAdapter(
  adapter: EvidenceDurableAdapter | undefined,
): void {
  if (adapter) {
    (globalThis as Record<string, unknown>)[EVIDENCE_ADAPTER_GLOBAL_KEY] =
      adapter;
  } else {
    delete (globalThis as Record<string, unknown>)[EVIDENCE_ADAPTER_GLOBAL_KEY];
  }
  evidenceStoreState(evidenceStoreMap()).loaded.clear();
}

/** Test hook for the shared recent-entry map. */
export function __getEvidenceStore(): EvidenceStoreMap {
  const stores = evidenceStoreMap();
  const state = evidenceStoreState(stores);
  for (const key of Array.from(stores.keys())) {
    const bucket = stores.get(key);
    if (bucket) normalizeBucket(key, bucket, stores, state);
  }
  enforceSessionCaps(stores, state);
  return stores;
}

/** Test hook for the capped durable archive (including overflow entries). */
export function __getEvidenceDurableStore(): Map<string, EvidenceEntry[]> {
  return evidenceStoreState(evidenceStoreMap()).durable;
}

function sessionKey(): string {
  return process.env.LITTLE_CODER_SESSION_ID || "default";
}

function touch<K, V>(map: Map<K, V>, key: K): void {
  if (!map.has(key)) return;
  const value = map.get(key);
  map.delete(key);
  map.set(key, value as V);
}

function normalizeEntry(entry: EvidenceEntry): EvidenceEntry {
  const id = String(entry.id ?? "").slice(0, EVIDENCE_ID_CAP);
  const source = String(entry.source ?? "").slice(0, EVIDENCE_SOURCE_CAP);
  const note = String(entry.note ?? "").slice(0, EVIDENCE_NOTE_CAP);
  const snippet = String(entry.snippet ?? "").slice(
    0,
    EVIDENCE_SNIPPET_STORAGE_CAP,
  );
  // Preserve the legacy live-array/object identity for ordinary entries.
  if (
    id === entry.id &&
    source === entry.source &&
    note === entry.note &&
    snippet === entry.snippet
  ) {
    return entry;
  }
  return { id, source, note, snippet };
}

function validEntries(
  entries: readonly EvidenceEntry[] | undefined,
): EvidenceEntry[] {
  if (!Array.isArray(entries)) return [];
  const result: EvidenceEntry[] = [];
  const seen = new Set<string>();
  for (const raw of entries) {
    if (!raw || typeof raw.id !== "string" || !raw.id) {
      continue;
    }
    const normalized = normalizeEntry(raw);
    if (!normalized.id || seen.has(normalized.id)) continue;
    seen.add(normalized.id);
    result.push(normalized);
  }
  return result;
}

/** Merge by id, with later groups winning and retaining chronological order. */
function mergeEntries(
  ...groups: Array<readonly EvidenceEntry[] | undefined>
): EvidenceEntry[] {
  const byId = new Map<string, EvidenceEntry>();
  for (const group of groups) {
    for (const raw of validEntries(group)) {
      byId.delete(raw.id);
      byId.set(raw.id, raw);
    }
  }
  return Array.from(byId.values());
}

function sameEntrySequence(
  a: readonly EvidenceEntry[],
  b: readonly EvidenceEntry[],
): boolean {
  return (
    a.length === b.length &&
    a.every((entry, index) => {
      const other = b[index];
      return (
        other !== undefined &&
        entry.id === other.id &&
        entry.source === other.source &&
        entry.note === other.note &&
        entry.snippet === other.snippet
      );
    })
  );
}

function persistDurable(
  sessionId: string,
  entries: readonly EvidenceEntry[],
): void {
  try {
    durableAdapter()?.save(sessionId, entries);
  } catch {
    // The bounded in-memory archive remains usable if disk is read-only or
    // full. Recent entries are never discarded because of a write failure.
  }
}

function trimDurableSessions(state: EvidenceStoreState): void {
  while (state.durable.size > EVIDENCE_DURABLE_SESSION_CAP) {
    const oldest = state.durable.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    state.durable.delete(oldest);
    try {
      durableAdapter()?.clear(oldest);
    } catch {
      /* best-effort durable eviction */
    }
  }
}

function recordDurable(
  sessionId: string,
  entries: readonly EvidenceEntry[],
  state: EvidenceStoreState,
): void {
  if (entries.length === 0 && !state.durable.has(sessionId)) return;
  const merged = mergeEntries(state.durable.get(sessionId), entries);
  const capped = merged.slice(-EVIDENCE_DURABLE_CAP);
  state.durable.delete(sessionId);
  state.durable.set(sessionId, capped);
  trimDurableSessions(state);
  persistDurable(sessionId, capped);
}

function loadDurable(
  sessionId: string,
  state: EvidenceStoreState,
): EvidenceEntry[] {
  if (state.loaded.has(sessionId)) {
    touch(state.durable, sessionId);
    return state.durable.get(sessionId) ?? [];
  }
  // Mark before calling user adapter code: a re-entrant read must not loop.
  state.loaded.add(sessionId);
  try {
    const loaded = validEntries(durableAdapter()?.load(sessionId));
    if (loaded.length > 0) {
      const capped = mergeEntries(loaded).slice(-EVIDENCE_DURABLE_CAP);
      state.durable.delete(sessionId);
      state.durable.set(sessionId, capped);
      touch(state.durable, sessionId);
      trimDurableSessions(state);
      // Heal legacy/oversized archives on the first durable read as well as
      // on subsequent appends; the on-disk cap is enforced immediately.
      persistDurable(sessionId, capped);
    }
  } catch {
    /* an unreadable durable archive degrades to the recent memory window */
  }
  return state.durable.get(sessionId) ?? [];
}

function enforceSessionCaps(
  stores: EvidenceStoreMap,
  state: EvidenceStoreState,
): void {
  while (stores.size > EVIDENCE_SESSION_CAP) {
    const oldest = stores.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    const bucket = stores.get(oldest);
    if (bucket) recordDurable(oldest, bucket, state);
    stores.delete(oldest);
    evidenceBridgeStateMap().delete(oldest);
  }
  trimDurableSessions(state);
}

function patchBucketPush(
  sessionId: string,
  bucket: EvidenceEntry[],
  stores: EvidenceStoreMap,
  state: EvidenceStoreState,
): void {
  const target = bucket as EvidenceEntry[] & {
    __littleCoderEvidenceBoundedPush?: string;
  };
  if (target.__littleCoderEvidenceBoundedPush === sessionId) return;
  Object.defineProperty(bucket, "push", {
    configurable: true,
    enumerable: false,
    writable: true,
    value: function (this: EvidenceEntry[], ...entries: EvidenceEntry[]) {
      Array.prototype.push.apply(
        this,
        entries.map((entry) => normalizeEntry(entry)),
      );
      normalizeBucket(sessionId, this, stores, state);
      return this.length;
    },
  });
  Object.defineProperty(bucket, "__littleCoderEvidenceBoundedPush", {
    configurable: true,
    enumerable: false,
    value: sessionId,
  });
}

function normalizeBucket(
  sessionId: string,
  bucket: EvidenceEntry[],
  stores: EvidenceStoreMap,
  state: EvidenceStoreState,
): void {
  const durable = loadDurable(sessionId, state);
  const merged = mergeEntries(durable, bucket);
  // Archive the complete merged batch before trimming the recent window. A
  // variadic push can add more entries than the memory cap in one operation;
  // recording only the sliced bucket would otherwise lose its oldest entries.
  recordDurable(sessionId, merged, state);
  const recent = merged.slice(-EVIDENCE_MEMORY_CAP);
  if (!sameEntrySequence(bucket, recent)) {
    bucket.splice(0, bucket.length, ...recent);
  }
  patchBucketPush(sessionId, bucket, stores, state);
  touch(stores, sessionId);
  enforceSessionCaps(stores, state);
}

/**
 * Get-or-create the CURRENT session's recent entries array. The array remains
 * live for compatibility; its push method now records durable overflow and
 * evicts only the oldest entries beyond EVIDENCE_MEMORY_CAP.
 */
export function evidenceBucket(sessionId?: string): EvidenceEntry[] {
  const stores = evidenceStoreMap();
  const state = evidenceStoreState(stores);
  const key = sessionId ?? sessionKey();
  let bucket = stores.get(key);
  if (!bucket) {
    bucket = mergeEntries(loadDurable(key, state)).slice(-EVIDENCE_MEMORY_CAP);
    stores.set(key, bucket);
  }
  normalizeBucket(key, bucket, stores, state);
  return bucket;
}

/** Recent-session accessor. It never seeds a missing memory bucket; durable
 * entries are returned as a bounded snapshot when memory was evicted. */
export function getSessionStore(sessionId?: string): EvidenceEntry[] {
  const stores = evidenceStoreMap();
  const state = evidenceStoreState(stores);
  const key = sessionId ?? sessionKey();
  const bucket = stores.get(key);
  if (bucket) {
    normalizeBucket(key, bucket, stores, state);
    return bucket;
  }
  return mergeEntries(loadDurable(key, state)).slice(-EVIDENCE_MEMORY_CAP);
}

/** All retained evidence for EvidenceGet/List and the compaction bridge. */
export function getEvidenceEntries(sessionId?: string): EvidenceEntry[] {
  const stores = evidenceStoreMap();
  const state = evidenceStoreState(stores);
  const key = sessionId ?? sessionKey();
  const bucket = stores.get(key);
  if (bucket) normalizeBucket(key, bucket, stores, state);
  return mergeEntries(loadDurable(key, state), bucket ?? []).slice(
    -EVIDENCE_DURABLE_CAP,
  );
}

export function getEvidenceEntry(
  id: string,
  sessionId?: string,
): EvidenceEntry | undefined {
  const normalizedId = String(id).slice(0, EVIDENCE_ID_CAP);
  return getEvidenceEntries(sessionId).find(
    (entry) => entry.id === id || entry.id === normalizedId,
  );
}

/** Append through the bounded write path (EvidenceAdd uses this directly). */
export function appendEvidenceEntry(
  entry: EvidenceEntry,
  sessionId?: string,
): EvidenceEntry {
  const bucket = evidenceBucket(sessionId);
  const normalized = normalizeEntry(entry);
  bucket.push(normalized);
  return getEvidenceEntry(normalized.id, sessionId) ?? normalized;
}

/** Evict only the memory window; durable evidence survives shutdown/reload. */
export function releaseSessionStore(sessionId?: string): void {
  const stores = evidenceStoreMap();
  const state = evidenceStoreState(stores);
  const key = sessionId ?? sessionKey();
  const bucket = stores.get(key);
  if (bucket) recordDurable(key, bucket, state);
  stores.delete(key);
  state.loaded.add(key);
  evidenceBridgeStateMap().delete(key);
}

/** Full eviction primitive used by tests and explicit session resets. */
export function resetSessionStore(sessionId?: string): void {
  const stores = evidenceStoreMap();
  const state = evidenceStoreState(stores);
  const key = sessionId ?? sessionKey();
  stores.delete(key);
  state.durable.delete(key);
  // Keep this session marked loaded so a failed adapter.clear() cannot
  // resurrect the just-reset entries in the current process.
  state.loaded.add(key);
  try {
    durableAdapter()?.clear(key);
  } catch {
    /* best-effort */
  }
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

function trimBridgeSessions(state: EvidenceBridgeStateMap): void {
  while (state.size > EVIDENCE_BRIDGE_SESSION_CAP) {
    const oldest = state.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    state.delete(oldest);
  }
}

function evidenceBridgeStateMap(): EvidenceBridgeStateMap {
  const g = globalThis as Record<string, unknown>;
  let state = g[EVIDENCE_BRIDGE_STATE_GLOBAL_KEY] as
    EvidenceBridgeStateMap | undefined;
  if (!state || !(state instanceof Map)) {
    state = new Map();
    g[EVIDENCE_BRIDGE_STATE_GLOBAL_KEY] = state;
  }
  trimBridgeSessions(state);
  return state;
}

/**
 * Test hook: the shared bridge-announcement state (the identical object on
 * `globalThis.__littleCoderEvidenceBridgeState`).
 */
export function __getEvidenceBridgeState(): EvidenceBridgeStateMap {
  const state = evidenceBridgeStateMap();
  trimBridgeSessions(state);
  return state;
}

/**
 * Identity of an evidence set. Normal appends change the count/newest id;
 * overflow eviction also changes the retained window, and a session reset
 * clears the signature. The bridge uses this only as a cheap change hint.
 */
export function evidenceBridgeSignature(entries: EvidenceEntry[]): string {
  const last = entries[entries.length - 1];
  return `${entries.length}:${last ? last.id : "-"}`;
}

/** What the bridge last announced for this session, if ever. */
export function getLastEvidenceBridgeAnnouncement(
  sessionId?: string,
): EvidenceBridgeAnnouncement | undefined {
  const state = evidenceBridgeStateMap();
  const key = sessionId ?? sessionKey();
  const announcement = state.get(key);
  if (announcement) touch(state, key);
  return announcement;
}

/** Record what the bridge just announced for this session. */
export function setLastEvidenceBridgeAnnouncement(
  announcement: EvidenceBridgeAnnouncement,
  sessionId?: string,
): void {
  const state = evidenceBridgeStateMap();
  state.set(sessionId ?? sessionKey(), announcement);
  trimBridgeSessions(state);
}
