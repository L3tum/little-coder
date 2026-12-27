import { describe, expect, it } from "vitest";
import { parseInheritedCliArgs } from "../_shared/delegation/runner-cli.js";

// ---------------------------------------------------------------------------
// parseInheritedCliArgs — system-prompt inheritance
//
// Children must rebuild the parent's system prompt from CLI args (pi never
// restores a parent's system prompt on session resume), so:
//   --system-prompt is proxied to every child (alwaysProxy) AND captured as
//   fallbackSystemPrompt (last occurrence wins, matching pi's parse
//   semantics) so the child's project-AGENTS.md dedupe guard uses the same
//   base the parent's launcher used.
//   --append-system-prompt is intentionally NOT proxied/captured: the runner
//   composes each child's appends itself (child project AGENTS.md + the
//   per-agent prompt, per delegation mode).
// ---------------------------------------------------------------------------

describe("parseInheritedCliArgs — --system-prompt", () => {
  it("captures the value and keeps proxying it", () => {
    const parsed = parseInheritedCliArgs([
      "node",
      "pi",
      "--no-context-files",
      "--system-prompt",
      "/pkg/AGENTS.md",
    ]);
    expect(parsed.fallbackSystemPrompt).toBe("/pkg/AGENTS.md");
    expect(parsed.alwaysProxy).toContain("--system-prompt");
    expect(parsed.alwaysProxy).toContain("/pkg/AGENTS.md");
  });

  it("uses the LAST --system-prompt occurrence as the dedupe base (pi last-wins)", () => {
    const parsed = parseInheritedCliArgs([
      "node",
      "pi",
      "--system-prompt",
      "/first/AGENTS.md",
      "--system-prompt",
      "/second/AGENTS.md",
    ]);
    // pi keeps the last one, so the dedupe base must be the last one too.
    expect(parsed.fallbackSystemPrompt).toBe("/second/AGENTS.md");
    // Both occurrences stay proxied verbatim (pi applies last-wins itself).
    expect(parsed.alwaysProxy.join(" ")).toContain("/first/AGENTS.md");
    expect(parsed.alwaysProxy.join(" ")).toContain("/second/AGENTS.md");
  });

  it("is undefined when no --system-prompt was passed (bare pi parent)", () => {
    const parsed = parseInheritedCliArgs(["node", "pi", "--model", "m"]);
    expect(parsed.fallbackSystemPrompt).toBeUndefined();
    expect(parsed.alwaysProxy).not.toContain("--system-prompt");
  });

  it("ignores a --system-prompt with a missing value (does not capture, does not proxy)", () => {
    const parsed = parseInheritedCliArgs([
      "node",
      "pi",
      "--system-prompt",
      "--model",
      "m",
    ]);
    expect(parsed.fallbackSystemPrompt).toBeUndefined();
  });
});

describe("parseInheritedCliArgs — --append-system-prompt is skipped (runner composes it)", () => {
  it("is neither proxied nor captured", () => {
    const parsed = parseInheritedCliArgs([
      "node",
      "pi",
      "--system-prompt",
      "/pkg/AGENTS.md",
      "--append-system-prompt",
      "/proj/AGENTS.md",
      "--append-system-prompt",
      "custom text",
    ]);
    expect(parsed.alwaysProxy.join(" ")).not.toContain(
      "--append-system-prompt",
    );
    expect(parsed.fallbackSystemPrompt).toBe("/pkg/AGENTS.md");
    // (InheritedCliArgs has no append field — the runner derives the child's
    // project AGENTS.md itself from the child cwd + the base above.)
  });
});
