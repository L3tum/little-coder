import { describe, expect, it } from "vitest";
import { scanBashSegments } from "./bash-segments.ts";

describe("bash segment heredoc consumption", () => {
  it("consumes a large pending heredoc list without losing delimiters", () => {
    const count = 1000;
    const delimiters = Array.from({ length: count }, (_, i) => `D${i}`);
    const command = [
      `cat ${delimiters.map((delimiter) => `<<${delimiter}`).join(" ")}`,
      ...delimiters,
      "",
    ].join("\n");

    expect(scanBashSegments(command)).toEqual(["cat"]);
  });

  it("continues scanning after multiple heredoc groups", () => {
    const groupCount = 40;
    const command =
      Array.from({ length: groupCount }, (_, group) =>
        [
          `cat <<A${group} <<B${group}`,
          `body A${group}`,
          `A${group}`,
          `body B${group}`,
          `B${group}`,
        ].join("\n"),
      ).join("\n") + "\necho done";

    expect(scanBashSegments(command)).toEqual([
      ...Array.from({ length: groupCount }, () => "cat"),
      "echo done",
    ]);
  });
});
