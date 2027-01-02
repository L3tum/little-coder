import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  __getEvidenceBridgeState,
  __getEvidenceDurableStore,
  __getEvidenceStore,
  __setEvidenceDurableAdapter,
  appendEvidenceEntry,
  evidenceBridgeSignature,
  evidenceBucket,
  getEvidenceEntries,
  getEvidenceEntry,
  getLastEvidenceBridgeAnnouncement,
  getSessionStore,
  releaseSessionStore,
  resetSessionStore,
  setLastEvidenceBridgeAnnouncement,
  SNIPPET_CAP,
  EVIDENCE_BRIDGE_SESSION_CAP,
  EVIDENCE_DURABLE_CAP,
  EVIDENCE_DURABLE_SESSION_CAP,
  EVIDENCE_MEMORY_CAP,
  EVIDENCE_NOTE_CAP,
  EVIDENCE_SESSION_CAP,
  EVIDENCE_SNIPPET_STORAGE_CAP,
  EVIDENCE_SOURCE_CAP,
  type EvidenceDurableAdapter,
  type EvidenceEntry,
} from "./evidence-store.ts";

// ---------------------------------------------------------------------------
// Why these tests exist / why plain vitest imports cannot catch the bug:
//
// The production break was pi's per-extension jiti loader (moduleCache:
// false): every extension that `import`s a file gets its OWN module
// instance, so a module-scope `const stores = new Map()` existed once per
// importer — evidence written through evidence/index.ts was invisible to
// evidence-compact and browser-extract-retention. Under vitest ALL
// imports resolve through ONE shared module graph, so every test file
// always saw the same module instance and every existing test stayed
// green while production silently no-op'd. The only way to reproduce the
// production semantics in one process is to load the leaf through TWO
// SEPARATE jiti instances (below), which is exactly how the consumers
// load it at runtime.
// ---------------------------------------------------------------------------

const EVIDENCE_STORE_GLOBAL_KEY = "__littleCoderEvidenceStore";
const EVIDENCE_BRIDGE_STATE_GLOBAL_KEY = "__littleCoderEvidenceBridgeState";

type LeafModule = typeof import("./evidence-store.ts");

/** Fresh jiti instance → fresh module copy of everything it loads. */
async function loadLeafInstance(): Promise<LeafModule> {
  const { createJiti } = await import("jiti");
  const jiti = createJiti(import.meta.url, { moduleCache: false });
  return (await jiti.import("./evidence-store.ts")) as LeafModule;
}

const SID = `lc-evidence-store-test-${process.pid}`;

describe("evidence store: session keying + retention semantics", () => {
  beforeEach(() => {
    delete process.env.LITTLE_CODER_SESSION_ID;
    resetSessionStore(SID);
  });

  afterEach(() => {
    delete process.env.LITTLE_CODER_SESSION_ID;
    resetSessionStore(SID);
    delete (globalThis as Record<string, unknown>)[EVIDENCE_STORE_GLOBAL_KEY];
  });

  it("key defaults to 'default' without LITTLE_CODER_SESSION_ID", () => {
    evidenceBucket().push({
      id: "ed",
      source: "s",
      note: "n",
      snippet: "x",
    });
    expect(getSessionStore().map((e) => e.id)).toEqual(["ed"]);
    expect(getSessionStore("default").map((e) => e.id)).toEqual(["ed"]);
    resetSessionStore();
  });

  it("key comes from LITTLE_CODER_SESSION_ID when set", () => {
    process.env.LITTLE_CODER_SESSION_ID = SID;
    expect(evidenceBucket()).not.toBe(getSessionStore("default"));
    evidenceBucket().push({
      id: "ee",
      source: "s",
      note: "n",
      snippet: "x",
    });
    expect(getSessionStore(SID).map((e) => e.id)).toEqual(["ee"]);
    expect(getSessionStore("default")).toEqual([]);
    resetSessionStore(SID);
  });

  it("sessions are isolated; getSessionStore never seeds a bucket", () => {
    expect(getSessionStore("s1")).toEqual([]);
    expect(getSessionStore("s2")).toEqual([]);
    expect(getSessionStore("s1")).not.toBe(getSessionStore("s2"));
    // The read accessor must not create entries in the backing map.
    expect(__getEvidenceStore().has("s1")).toBe(false);
  });

  it("resetSessionStore deletes the whole bucket (eviction semantics)", () => {
    evidenceBucket(SID).push({
      id: "er",
      source: "s",
      note: "n",
      snippet: "x",
    });
    expect(getSessionStore(SID)).toHaveLength(1);
    resetSessionStore(SID);
    expect(getSessionStore(SID)).toEqual([]);
    expect(__getEvidenceStore().has(SID)).toBe(false);
  });

  it("SNIPPET_CAP is exported for the EvidenceAdd write path (1024)", () => {
    expect(SNIPPET_CAP).toBe(1024);
  });
});

describe("evidence store: globalThis side-table (repo idiom)", () => {
  afterEach(() => {
    delete (globalThis as Record<string, unknown>)[EVIDENCE_STORE_GLOBAL_KEY];
  });

  // Mirrors the existing assertions in _shared/subprocess.test.ts and
  // _shared/session-history.test.ts: the __get*() seam must hand back the
  // IDENTICAL object stored on the globalThis slot.
  it("__getEvidenceStore() is the same object as globalThis.__littleCoderEvidenceStore", () => {
    const store = __getEvidenceStore();
    expect(store).toBeInstanceOf(Map);
    expect(
      (globalThis as Record<string, unknown>)[EVIDENCE_STORE_GLOBAL_KEY],
    ).toBe(store);
  });

  it("seed-if-absent: a pre-seeded globalThis store is adopted, not replaced", () => {
    const seeded = new Map<string, EvidenceEntry[]>();
    const entries: EvidenceEntry[] = [
      { id: "epre", source: "s", note: "n", snippet: "x" },
    ];
    seeded.set(SID, entries);
    (globalThis as Record<string, unknown>)[EVIDENCE_STORE_GLOBAL_KEY] = seeded;
    // Simulates a "different module instance" (another extension's jiti
    // copy) that already wrote through the shared slot.
    expect(getSessionStore(SID)).toBe(entries);
    expect(evidenceBucket(SID)).toBe(entries);
    expect(__getEvidenceStore()).toBe(seeded);
  });

  it("a corrupted (non-Map) global slot is replaced, not crashed on", () => {
    (globalThis as Record<string, unknown>)[EVIDENCE_STORE_GLOBAL_KEY] =
      "garbage";
    const store = __getEvidenceStore();
    expect(store).toBeInstanceOf(Map);
    expect(
      (globalThis as Record<string, unknown>)[EVIDENCE_STORE_GLOBAL_KEY],
    ).toBe(store);
  });
});

describe("evidence store: shared across TWO separate jiti module instances", () => {
  afterEach(() => {
    delete (globalThis as Record<string, unknown>)[EVIDENCE_STORE_GLOBAL_KEY];
  });

  it("write via instance A is visible via instance B (production loader semantics)", async () => {
    // Two independent jiti instances, each with moduleCache: false — the
    // exact way pi hands every extension its own copy of a module. With
    // the old module-scope `stores` Map, A and B would each carry a
    // private Map and every assertion below would fail; through vitest's
    // single shared module graph (plain `import`) they can never fail,
    // which is precisely how the bug shipped.
    const A = await loadLeafInstance();
    const B = await loadLeafInstance();

    // Prove these really are two distinct module instances (distinct
    // function identities). A shared module cache — or vitest's own graph
    // — would collapse them to the same objects.
    expect(A).not.toBe(B);
    expect(A.getSessionStore).not.toBe(B.getSessionStore);

    // The store itself is shared, though: write through A...
    A.evidenceBucket(SID).push({
      id: "ejiti",
      source: "https://example.org/a",
      note: "written by instance A",
      snippet: "hello from A",
    });

    // ...read back through B (and through the vitest-loaded copy, a third
    // independent instance).
    const viaB = B.getSessionStore(SID);
    expect(viaB).toHaveLength(1);
    expect(viaB[0]).toBe(A.getSessionStore(SID)[0]); // the SAME entry object, no copy
    expect(getSessionStore(SID)).toBe(viaB);

    // Both instances also expose the identical live bucket array and the
    // identical backing Map off the same globalThis slot.
    expect(B.evidenceBucket(SID)).toBe(A.evidenceBucket(SID));
    expect(B.__getEvidenceStore()).toBe(A.__getEvidenceStore());
    expect(A.__getEvidenceStore()).toBe(
      (globalThis as Record<string, unknown>)[EVIDENCE_STORE_GLOBAL_KEY],
    );

    // Eviction through one instance is seen by the other.
    A.resetSessionStore(SID);
    expect(B.getSessionStore(SID)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Post-compaction bridge state (consumed by evidence-compact).
//
// This is what stops the bridge from re-announcing the same entry set on
// every compaction — and it must be shared across jiti module instances for
// the same reason the entries are: a duplicate copy of the extension is
// precisely the case that used to double-announce.
// ---------------------------------------------------------------------------
const entry = (id: string): EvidenceEntry => ({
  id,
  source: "s",
  note: "n",
  snippet: "x",
});

describe("bridge state: signature identity", () => {
  it("pins an empty set, a single entry, and the newest id of a longer one", () => {
    expect(evidenceBridgeSignature([])).toBe("0:-");
    expect(evidenceBridgeSignature([entry("e1")])).toBe("1:e1");
    expect(evidenceBridgeSignature([entry("e1"), entry("e2")])).toBe("2:e2");
  });

  it("changes on every append and on a session reset", () => {
    const before = evidenceBridgeSignature([entry("e1")]);
    const after = evidenceBridgeSignature([entry("e1"), entry("e2")]);
    expect(after).not.toBe(before);
    expect(evidenceBridgeSignature([])).not.toBe(before);
  });

  it("distinguishes same-count-but-different-set (ids differ)", () => {
    expect(evidenceBridgeSignature([entry("e1")])).not.toBe(
      evidenceBridgeSignature([entry("e9")]),
    );
  });
});

describe("bridge state: per-session announcement bookkeeping", () => {
  beforeEach(() => {
    delete process.env.LITTLE_CODER_SESSION_ID;
    resetSessionStore(SID);
  });

  afterEach(() => {
    delete process.env.LITTLE_CODER_SESSION_ID;
    resetSessionStore(SID);
    delete (globalThis as Record<string, unknown>)[EVIDENCE_STORE_GLOBAL_KEY];
    delete (globalThis as Record<string, unknown>)[
      EVIDENCE_BRIDGE_STATE_GLOBAL_KEY
    ];
  });

  it("unset until something is announced", () => {
    expect(getLastEvidenceBridgeAnnouncement(SID)).toBeUndefined();
  });

  it("records and reads back signature + timestamp", () => {
    setLastEvidenceBridgeAnnouncement(
      { signature: "1:e1", at: 1234, compactionsSince: 2 },
      SID,
    );
    expect(getLastEvidenceBridgeAnnouncement(SID)).toEqual({
      signature: "1:e1",
      at: 1234,
      compactionsSince: 2,
    });
  });

  it("announcements are keyed per session, like the entries", () => {
    setLastEvidenceBridgeAnnouncement(
      { signature: "1:e1", at: 1, compactionsSince: 0 },
      SID,
    );
    expect(getLastEvidenceBridgeAnnouncement("other")).toBeUndefined();
    setLastEvidenceBridgeAnnouncement(
      { signature: "3:e3", at: 2, compactionsSince: 1 },
      "other",
    );
    expect(getLastEvidenceBridgeAnnouncement(SID)?.signature).toBe("1:e1");
    expect(getLastEvidenceBridgeAnnouncement("other")?.compactionsSince).toBe(
      1,
    );
  });

  it("uses LITTLE_CODER_SESSION_ID as the default key", () => {
    process.env.LITTLE_CODER_SESSION_ID = SID;
    setLastEvidenceBridgeAnnouncement({
      signature: "2:e2",
      at: 9,
      compactionsSince: 0,
    });
    expect(getLastEvidenceBridgeAnnouncement()).toEqual({
      signature: "2:e2",
      at: 9,
      compactionsSince: 0,
    });
    expect(getLastEvidenceBridgeAnnouncement(SID)?.signature).toBe("2:e2");
  });

  it("resetSessionStore evicts the entries AND the announcement together", () => {
    evidenceBucket(SID).push(entry("e1"));
    setLastEvidenceBridgeAnnouncement(
      { signature: "1:e1", at: 5, compactionsSince: 3 },
      SID,
    );
    resetSessionStore(SID);
    expect(getSessionStore(SID)).toEqual([]);
    expect(getLastEvidenceBridgeAnnouncement(SID)).toBeUndefined();
  });

  it("__getEvidenceBridgeState() is the identical object on globalThis, and a seeded slot is adopted", () => {
    const state = __getEvidenceBridgeState();
    expect(state).toBeInstanceOf(Map);
    expect(
      (globalThis as Record<string, unknown>)[EVIDENCE_BRIDGE_STATE_GLOBAL_KEY],
    ).toBe(state);

    const seeded = new Map([
      [SID, { signature: "7:e7", at: 42, compactionsSince: 1 }],
    ]);
    (globalThis as Record<string, unknown>)[EVIDENCE_BRIDGE_STATE_GLOBAL_KEY] =
      seeded;
    expect(getLastEvidenceBridgeAnnouncement(SID)?.signature).toBe("7:e7");
    expect(__getEvidenceBridgeState()).toBe(seeded);
  });

  it("a corrupted (non-Map) bridge-state slot is replaced, not crashed on", () => {
    (globalThis as Record<string, unknown>)[EVIDENCE_BRIDGE_STATE_GLOBAL_KEY] =
      42;
    const state = __getEvidenceBridgeState();
    expect(state).toBeInstanceOf(Map);
    expect(
      (globalThis as Record<string, unknown>)[EVIDENCE_BRIDGE_STATE_GLOBAL_KEY],
    ).toBe(state);
  });
});

describe("bridge state: shared across TWO separate jiti module instances", () => {
  afterEach(() => {
    delete (globalThis as Record<string, unknown>)[EVIDENCE_STORE_GLOBAL_KEY];
    delete (globalThis as Record<string, unknown>)[
      EVIDENCE_BRIDGE_STATE_GLOBAL_KEY
    ];
  });

  it("an announcement written by instance A suppresses instance B (the duplicate-load case)", async () => {
    const A = await loadLeafInstance();
    const B = await loadLeafInstance();
    expect(A.getLastEvidenceBridgeAnnouncement).not.toBe(
      B.getLastEvidenceBridgeAnnouncement,
    );

    A.setLastEvidenceBridgeAnnouncement(
      { signature: "4:e4", at: 7, compactionsSince: 0 },
      SID,
    );
    expect(B.getLastEvidenceBridgeAnnouncement(SID)).toEqual({
      signature: "4:e4",
      at: 7,
      compactionsSince: 0,
    });
    expect(B.__getEvidenceBridgeState()).toBe(A.__getEvidenceBridgeState());

    // Eviction through one instance clears the other's dedup too.
    A.resetSessionStore(SID);
    expect(B.getLastEvidenceBridgeAnnouncement(SID)).toBeUndefined();
  });
});

describe("evidence store: bounded recent window + durable overflow", () => {
  const adapterGlobalKey = "__littleCoderEvidenceDurableAdapter";

  function memoryAdapter(): {
    adapter: EvidenceDurableAdapter;
    files: Map<string, EvidenceEntry[]>;
  } {
    const files = new Map<string, EvidenceEntry[]>();
    return {
      files,
      adapter: {
        load: (sessionId) =>
          files.get(sessionId)?.map((entry) => ({ ...entry })),
        save: (sessionId, entries) => {
          files.set(
            sessionId,
            entries.map((entry) => ({ ...entry })),
          );
        },
        clear: (sessionId) => files.delete(sessionId),
      },
    };
  }

  beforeEach(() => {
    __setEvidenceDurableAdapter(undefined);
    delete (globalThis as Record<string, unknown>)[EVIDENCE_STORE_GLOBAL_KEY];
    delete (globalThis as Record<string, unknown>)[
      EVIDENCE_BRIDGE_STATE_GLOBAL_KEY
    ];
    resetSessionStore(SID);
  });

  afterEach(() => {
    resetSessionStore(SID);
    __setEvidenceDurableAdapter(undefined);
    delete (globalThis as Record<string, unknown>)[EVIDENCE_STORE_GLOBAL_KEY];
    delete (globalThis as Record<string, unknown>)[
      EVIDENCE_BRIDGE_STATE_GLOBAL_KEY
    ];
    delete (globalThis as Record<string, unknown>)[adapterGlobalKey];
  });

  it("retains the recent memory window while archiving older entries", () => {
    const bucket = evidenceBucket(SID);
    const total = EVIDENCE_MEMORY_CAP + 7;
    for (let i = 0; i < total; i++) bucket.push(entry(`e${i}`));

    expect(bucket).toHaveLength(EVIDENCE_MEMORY_CAP);
    expect(bucket[0]?.id).toBe(`e${total - EVIDENCE_MEMORY_CAP}`);
    expect(bucket.at(-1)?.id).toBe(`e${total - 1}`);
    expect(getSessionStore(SID)).toBe(bucket);
    expect(getEvidenceEntries(SID)).toHaveLength(total);
    expect(getEvidenceEntry("e0", SID)?.note).toBe("n");
  });

  it("retains the oldest entry from one oversized variadic push after reload", () => {
    const { adapter, files } = memoryAdapter();
    __setEvidenceDurableAdapter(adapter);
    const bucket = evidenceBucket(SID);
    const batch = Array.from({ length: EVIDENCE_MEMORY_CAP + 1 }, (_, i) =>
      entry(`e${i}`),
    );
    const expectedIds = batch.map((item) => item.id);

    // A single variadic push must be archived before the recent window drops
    // its oldest entry; repeated single-entry pushes cannot reproduce this.
    bucket.push(...batch);

    expect(bucket).toHaveLength(EVIDENCE_MEMORY_CAP);
    expect(bucket[0]?.id).toBe("e1");
    expect(
      __getEvidenceDurableStore()
        .get(SID)
        ?.map((item) => item.id),
    ).toEqual(expectedIds);
    expect(files.get(SID)?.map((item) => item.id)).toEqual(expectedIds);

    // Simulate a fresh process/global store while retaining the durable file.
    releaseSessionStore(SID);
    delete (globalThis as Record<string, unknown>)[EVIDENCE_STORE_GLOBAL_KEY];
    const reloaded = getEvidenceEntries(SID);
    expect(reloaded.map((item) => item.id)).toEqual(expectedIds);
    expect(reloaded[0]?.id).toBe("e0");
  });

  it("caps the durable archive without losing the newest useful entries", () => {
    const bucket = evidenceBucket(SID);
    const total = EVIDENCE_DURABLE_CAP + 10;
    for (let i = 0; i < total; i++) bucket.push(entry(`e${i}`));

    expect(__getEvidenceDurableStore().get(SID)).toHaveLength(
      EVIDENCE_DURABLE_CAP,
    );
    expect(getEvidenceEntries(SID)).toHaveLength(EVIDENCE_DURABLE_CAP);
    expect(getEvidenceEntries(SID).at(-1)?.id).toBe(`e${total - 1}`);
    expect(getEvidenceEntries(SID)[0]?.id).toBe("e10");
  });

  it("bounds memory sessions by LRU while retaining durable session overflow", () => {
    const total = EVIDENCE_SESSION_CAP + 3;
    for (let i = 0; i < total; i++) {
      evidenceBucket(`bounded-session-${i}`).push(entry(`e${i}`));
    }

    expect(__getEvidenceStore().size).toBe(EVIDENCE_SESSION_CAP);
    expect(__getEvidenceDurableStore().size).toBeLessThanOrEqual(
      EVIDENCE_DURABLE_SESSION_CAP,
    );
    expect(getEvidenceEntries("bounded-session-0")).toHaveLength(1);
  });

  it("reloads durable overflow after a fresh global store is created", () => {
    const { adapter, files } = memoryAdapter();
    __setEvidenceDurableAdapter(adapter);
    appendEvidenceEntry(entry(" durable-1 "), SID);
    appendEvidenceEntry(entry("durable-2"), SID);
    expect(files.get(SID)).toHaveLength(2);

    releaseSessionStore(SID);
    delete (globalThis as Record<string, unknown>)[EVIDENCE_STORE_GLOBAL_KEY];
    expect(getEvidenceEntries(SID).map((item) => item.id)).toEqual([
      " durable-1 ",
      "durable-2",
    ]);

    resetSessionStore(SID);
    expect(files.has(SID)).toBe(false);
    expect(getEvidenceEntries(SID)).toEqual([]);
  });

  it("bounds bridge announcement sessions as well", () => {
    for (let i = 0; i < EVIDENCE_BRIDGE_SESSION_CAP + 4; i++) {
      setLastEvidenceBridgeAnnouncement(
        { signature: `1:e${i}`, at: i, compactionsSince: 0 },
        `bridge-${i}`,
      );
    }
    expect(__getEvidenceBridgeState().size).toBe(EVIDENCE_BRIDGE_SESSION_CAP);
  });

  it("caps oversized fields in both the live bucket and durable copy", () => {
    const bucket = evidenceBucket(SID);
    bucket.push({
      id: "huge",
      source: "s".repeat(EVIDENCE_SOURCE_CAP * 2),
      note: "n".repeat(EVIDENCE_NOTE_CAP * 2),
      snippet: "x".repeat(EVIDENCE_SNIPPET_STORAGE_CAP * 2),
    });

    expect(bucket[0]?.source).toHaveLength(EVIDENCE_SOURCE_CAP);
    expect(bucket[0]?.note).toHaveLength(EVIDENCE_NOTE_CAP);
    expect(bucket[0]?.snippet).toHaveLength(EVIDENCE_SNIPPET_STORAGE_CAP);
    expect(__getEvidenceDurableStore().get(SID)?.[0]?.source).toHaveLength(
      EVIDENCE_SOURCE_CAP,
    );
  });

  it("keeps recent entries when the durable adapter cannot write", () => {
    __setEvidenceDurableAdapter({
      load: () => [],
      save: () => {
        throw new Error("read-only");
      },
      clear: () => {},
    });
    const bucket = evidenceBucket(SID);
    for (let i = 0; i < EVIDENCE_MEMORY_CAP + 2; i++) {
      expect(() => bucket.push(entry(`e${i}`))).not.toThrow();
    }
    expect(bucket).toHaveLength(EVIDENCE_MEMORY_CAP);
    expect(bucket.at(-1)?.id).toBe(`e${EVIDENCE_MEMORY_CAP + 1}`);
  });
});
