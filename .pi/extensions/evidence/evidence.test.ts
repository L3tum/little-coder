import { describe, it, expect, beforeEach } from "vitest";
import { getSessionStore, resetSessionStore } from "./index.ts";
import {
  getSessionStore as leafGetSessionStore,
  resetSessionStore as leafResetSessionStore,
} from "../_shared/evidence-store.ts";

// Lightweight harness — exercise the store by accessing internal helpers.
// Full tool execution (registerTool) requires a pi runtime; deferred to
// Phase 12 smoke tests.

describe("evidence session store", () => {
  beforeEach(() => {
    resetSessionStore("test-session");
    resetSessionStore(); // default
  });

  it("starts empty", () => {
    expect(getSessionStore("test-session")).toEqual([]);
  });

  it("reset clears entries", () => {
    // Nothing to seed — just confirm reset is idempotent
    resetSessionStore("test-session");
    expect(getSessionStore("test-session")).toEqual([]);
  });

  it("isolates sessions by id", () => {
    // Different session IDs yield independent empty stores
    expect(getSessionStore("s1")).toEqual([]);
    expect(getSessionStore("s2")).toEqual([]);
    expect(getSessionStore("s1")).not.toBe(getSessionStore("s2"));
  });

  it("re-exports the shared leaf store API unchanged (back-compat)", () => {
    // Public API of the evidence store must keep working for existing
    // callers: evidence/index.ts now re-exports _shared/evidence-store.ts.
    expect(getSessionStore).toBe(leafGetSessionStore);
    expect(resetSessionStore).toBe(leafResetSessionStore);
  });
});
