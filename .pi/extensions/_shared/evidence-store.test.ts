import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  __getEvidenceStore,
  evidenceBucket,
  getSessionStore,
  resetSessionStore,
  SNIPPET_CAP,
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
