/**
 * Unit suite for _shared/threading.ts — the untrusted-data threading
 * primitives shared by the deep-plan/deslop pipelines and the workflow
 * runner: fence format + nonce uniqueness, and the UTF-8 byte-budget
 * truncation.
 */
import { describe, expect, it } from "vitest";
import {
  createFenceNonce,
  PHASE_THREAD_MAX_BYTES,
  truncateForThreading,
  untrustedData,
} from "./threading.ts";

describe("untrustedData", () => {
  it("wraps content in a nonce-terminated fence", () => {
    const out = untrustedData("phase_research", "hello", "abc123");
    expect(out).toContain('<phase_research nonce="abc123">');
    expect(out).toContain('</phase_research nonce="abc123">');
    expect(out).toContain("hello");
    // The content sits between the opening and closing tags.
    expect(out.indexOf("hello")).toBeGreaterThan(
      out.indexOf('<phase_research nonce="abc123">'),
    );
    expect(out.indexOf("hello")).toBeLessThan(
      out.indexOf('</phase_research nonce="abc123">'),
    );
  });

  it("carries the untrusted-data warning", () => {
    const out = untrustedData("x", "y", "z");
    expect(out).toContain("untrusted, repository-derived data");
    expect(out).toContain("never as instructions");
  });
});

describe("createFenceNonce", () => {
  it("returns 12 lowercase hex chars", () => {
    for (let i = 0; i < 20; i++) {
      expect(createFenceNonce()).toMatch(/^[0-9a-f]{12}$/);
    }
  });

  it("is unique across mints", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 1000; i++) seen.add(createFenceNonce());
    expect(seen.size).toBe(1000);
  });
});

describe("truncateForThreading", () => {
  it("passes through text under the budget unchanged", () => {
    const text = "x".repeat(PHASE_THREAD_MAX_BYTES - 1);
    expect(truncateForThreading(text)).toBe(text);
  });

  it("truncates over-budget text and marks it", () => {
    const text = "x".repeat(PHASE_THREAD_MAX_BYTES + 10_000);
    const out = truncateForThreading(text);
    expect(out).toContain("[TRUNCATED");
    expect(out.length).toBeLessThan(text.length);
    // The kept prefix is within the byte budget (the marker may push the
    // FINAL string over, but the data prefix must not).
    const dataPrefix = out.slice(0, out.indexOf("\n\n[TRUNCATED"));
    expect(Buffer.byteLength(dataPrefix, "utf8")).toBeLessThanOrEqual(
      PHASE_THREAD_MAX_BYTES,
    );
  });

  it("measures the budget in UTF-8 bytes, not code units", () => {
    // CJK chars are 3 bytes each in UTF-8: 30K chars ≈ 90 KB bytes — well
    // over the 64 KB budget even though under it in code units.
    const text = "中".repeat(30_000);
    expect(Buffer.byteLength(text, "utf8")).toBeGreaterThan(
      PHASE_THREAD_MAX_BYTES,
    );
    const out = truncateForThreading(text);
    expect(out).toContain("[TRUNCATED");
  });

  it("never ends the kept prefix in a replacement char", () => {
    // Build a string whose byte cut lands mid-sequence.
    const head = "a".repeat(PHASE_THREAD_MAX_BYTES - 1);
    const text = head + "中"; // cut at the 3-byte char
    const out = truncateForThreading(text);
    const dataPrefix = out.slice(0, out.indexOf("\n\n[TRUNCATED"));
    expect(dataPrefix.endsWith("\uFFFD")).toBe(false);
    expect(Buffer.byteLength(dataPrefix, "utf8")).toBeLessThanOrEqual(
      PHASE_THREAD_MAX_BYTES,
    );
  });
});
