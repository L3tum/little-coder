import { describe, expect, it } from "vitest";
import { getToolPath } from "./get-tool-path.ts";

describe("getToolPath (dual path/file_path key convention)", () => {
  it("returns `path` when present, even alongside `file_path` (path wins)", () => {
    expect(getToolPath({ path: "/a/b.ts", file_path: "/c/d.ts" })).toBe(
      "/a/b.ts",
    );
    expect(getToolPath({ path: "" })).toBe(""); // "" is a string — returned
  });

  it("falls back to `file_path` when `path` is absent or not a string", () => {
    expect(getToolPath({ file_path: "/only/file.ts" })).toBe("/only/file.ts");
    // Non-string `path` (a small model sending a number) must not win —
    // the fallback applies.
    expect(getToolPath({ path: 42, file_path: "/fallback.ts" })).toBe(
      "/fallback.ts",
    );
  });

  it("returns undefined when neither key is a string, or input is nullish/non-object", () => {
    expect(getToolPath({ path: 42, file_path: ["x"] })).toBeUndefined();
    expect(getToolPath({ other: "/ignored.ts" })).toBeUndefined();
    expect(getToolPath({})).toBeUndefined();
    expect(getToolPath(undefined)).toBeUndefined();
    expect(getToolPath(null)).toBeUndefined();
    expect(
      getToolPath("not-an-object" as unknown as Record<string, unknown>),
    ).toBeUndefined();
  });
});
