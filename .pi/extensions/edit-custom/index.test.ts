import { describe, expect, it, vi } from "vitest";
import { normalizeEditArguments } from "./index.ts";

describe("normalizeEditArguments", () => {
  it("normalizes snake_case edit keys", () => {
    expect(
      normalizeEditArguments({
        path: "/tmp/a",
        edits: [{ old_string: "old", new_string: "new" }],
      }),
    ).toEqual({ path: "/tmp/a", edits: [{ oldText: "old", newText: "new" }] });
  });

  it("normalizes camelCase and snake_text aliases", () => {
    expect(
      normalizeEditArguments({
        file_path: "/tmp/a",
        edits: [
          { oldString: "old1", newString: "new1" },
          { old_text: "old2", new_text: "new2" },
        ],
      }),
    ).toEqual({
      path: "/tmp/a",
      edits: [
        { oldText: "old1", newText: "new1" },
        { oldText: "old2", newText: "new2" },
      ],
    });
  });

  it("normalizes top-level old/new aliases", () => {
    expect(
      normalizeEditArguments({
        path: "/tmp/a",
        oldText: "old",
        newText: "new",
      }),
    ).toEqual({ path: "/tmp/a", edits: [{ oldText: "old", newText: "new" }] });
  });

  it("parses string-valued edits JSON", () => {
    expect(
      normalizeEditArguments({
        path: "/tmp/a",
        edits: JSON.stringify([{ old_string: "old", new_string: "new" }]),
      }),
    ).toEqual({ path: "/tmp/a", edits: [{ oldText: "old", newText: "new" }] });
  });

  it("warns when string-valued edits JSON is malformed", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(
        normalizeEditArguments({ path: "/tmp/a", edits: "[{broken}" }),
      ).toEqual({ path: "/tmp/a", edits: [] });
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("edit-custom: ignoring malformed edits JSON"),
      );
    } finally {
      warn.mockRestore();
    }
  });

  it("warns when string-valued edits JSON is not an array", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(normalizeEditArguments({ path: "/tmp/a", edits: "{}" })).toEqual({
        path: "/tmp/a",
        edits: [],
      });
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("edits JSON must be an array"),
      );
    } finally {
      warn.mockRestore();
    }
  });
});
