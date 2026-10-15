import { describe, expect, it } from "vitest";
import { stableStringify } from "./stable-stringify.js";

describe("stableStringify", () => {
  it("passes primitives through JSON.stringify", () => {
    expect(stableStringify("hi")).toBe('"hi"');
    expect(stableStringify(42)).toBe("42");
    expect(stableStringify(true)).toBe("true");
    expect(stableStringify(null)).toBe("null");
  });

  it("sorts object keys by codepoint (not insertion order, not locale)", () => {
    expect(stableStringify({ b: 1, a: 2 })).toBe('{"a":2,"b":1}');
    // Codepoint order: uppercase sorts before lowercase.
    expect(stableStringify({ a: 1, Z: 2 })).toBe('{"Z":2,"a":1}');
  });

  it("recurses into nested objects and sorts at every level", () => {
    const value = { b: { d: 1, c: [3, { f: 2, e: 1 }] }, a: "x" };
    expect(stableStringify(value)).toBe(
      '{"a":"x","b":{"c":[3,{"e":1,"f":2}],"d":1}}',
    );
  });

  it("keeps array order (arrays are ordered, objects are not)", () => {
    expect(stableStringify([2, 1, { b: 1, a: 2 }])).toBe(
      '[2,1,{"a":2,"b":1}]',
    );
  });

  it("is deterministic across insertion orders of the same object", () => {
    const v1 = { x: 1, y: { m: 1, n: 2 } };
    const v2 = { y: { n: 2, m: 1 }, x: 1 };
    expect(stableStringify(v1)).toBe(stableStringify(v2));
  });

  it("carries the JSON.stringify undefined quirk (documented, unchanged)", () => {
    // typeof undefined !== "object" → JSON.stringify(undefined) → the
    // value `undefined`, which the two interpolation sites render
    // differently (object: template literal → the string "undefined";
    // array: .join(",") → dropped). Behavior-identical to the former
    // local copy in runner-events.js — pinned here because two consumers
    // (child-event dedupe signatures + loop step signatures) now share
    // this module.
    expect(stableStringify(undefined)).toBeUndefined();
    expect(stableStringify({ a: undefined })).toBe('{"a":undefined}');
    expect(stableStringify([undefined])).toBe("[]");
  });
});
