import { describe, expect, it } from "vitest";
import {
  mkdtempSync,
  mkdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

describe("parseInheritedCliArgs — extension resource containment", () => {
  it("canonicalizes absolute files and rejects symlink escapes", () => {
    const tmp = mkdtempSync(join(tmpdir(), "lc-runner-cli-"));
    try {
      const pkg = join(tmp, "pkg");
      mkdirSync(pkg, { recursive: true });
      writeFileSync(join(pkg, "package.json"), "{}");
      const inside = join(pkg, "inside.js");
      const outside = join(tmp, "outside.js");
      writeFileSync(inside, "export default {}");
      writeFileSync(outside, "export default {}");
      symlinkSync(outside, join(pkg, "linked.js"));

      const parsed = parseInheritedCliArgs([
        "node",
        "pi",
        "--extension",
        join(pkg, "linked.js"),
        "--extension",
        inside,
      ]);
      expect(parsed.extensionArgs).toEqual(["--extension", inside]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("rejects a relative extension escape from the declaring package", () => {
    const parsed = parseInheritedCliArgs([
      "node",
      "pi",
      "--extension",
      "../outside-little-coder-test.js",
    ]);
    expect(parsed.extensionArgs).toEqual([]);
    const normalized = parseInheritedCliArgs([
      "node",
      "pi",
      "--extension",
      "extensions/../outside-little-coder-test.js",
    ]);
    expect(normalized.extensionArgs).toEqual([]);
  });

  it("uses contained package.json.main and index directory entries", () => {
    const tmp = mkdtempSync(join(tmpdir(), "lc-runner-cli-"));
    try {
      const pkg = join(tmp, "pkg");
      const ext = join(pkg, "ext");
      mkdirSync(join(ext, "lib"), { recursive: true });
      writeFileSync(join(pkg, "package.json"), "{}");
      const main = join(ext, "lib", "main.js");
      writeFileSync(main, "export default {}");
      writeFileSync(
        join(ext, "package.json"),
        JSON.stringify({ main: "lib/main.js" }),
      );
      let parsed = parseInheritedCliArgs(["node", "pi", "--extension", ext]);
      expect(parsed.extensionArgs).toEqual(["--extension", realpathSync(main)]);

      rmSync(join(ext, "package.json"));
      const index = join(ext, "index.js");
      writeFileSync(index, "export default {}");
      parsed = parseInheritedCliArgs(["node", "pi", "--extension", ext]);
      expect(parsed.extensionArgs).toEqual([
        "--extension",
        realpathSync(index),
      ]);

      rmSync(index);
      const outside = join(tmp, "outside.ts");
      writeFileSync(outside, "export default {}");
      symlinkSync(outside, join(ext, "index.ts"));
      parsed = parseInheritedCliArgs(["node", "pi", "--extension", ext]);
      expect(parsed.extensionArgs).toEqual([]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("preserves npm and git extension package sources", () => {
    const parsed = parseInheritedCliArgs([
      "node",
      "pi",
      "--extension",
      "npm:some-extension",
      "--extension",
      "git:https://example.invalid/ext.git",
    ]);
    expect(parsed.extensionArgs).toEqual([
      "--extension",
      "npm:some-extension",
      "--extension",
      "git:https://example.invalid/ext.git",
    ]);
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
