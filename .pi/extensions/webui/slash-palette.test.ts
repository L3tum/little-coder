// Drift protection for the two hand-maintained pi-internal replicas in the
// web-UI extension:
//   - BUILTIN_SLASH (slash-palette.ts) — mirrors pi's BUILTIN_SLASH_COMMANDS;
//   - sessionDirForCwd (_shared/webui-state.mjs) — mirrors pi's
//     getDefaultSessionDir cwd → session-dir encoding.
// Both are checked against the real pi implementation deep-imported from
// node_modules, so a pi upgrade that changes either list/encoding fails here.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BUILTIN_SLASH, buildPalette } from "./slash-palette.ts";
import { sessionDirForCwd } from "../_shared/webui-state.mjs";

// pi's own implementations (private to the package — deep imports, resolved
// relative to this file: 3 levels up = repo root).
const { BUILTIN_SLASH_COMMANDS } = await import(
  new URL(
    "../../../node_modules/@earendil-works/pi-coding-agent/dist/core/slash-commands.js",
    import.meta.url,
  ).href
);
const { getDefaultSessionDir } = await import(
  new URL(
    "../../../node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js",
    import.meta.url,
  ).href
);

describe("BUILTIN_SLASH shape", () => {
  it("every entry has a non-empty name + description", () => {
    for (const e of BUILTIN_SLASH) {
      expect(
        e.name.length,
        `entry with empty name: ${JSON.stringify(e)}`,
      ).toBeGreaterThan(0);
      expect(
        e.description.length,
        `empty description for "${e.name}"`,
      ).toBeGreaterThan(0);
    }
  });

  it("names are unique", () => {
    const names = BUILTIN_SLASH.map((e) => e.name);
    expect(new Set(names).size, `duplicates in ${JSON.stringify(names)}`).toBe(
      names.length,
    );
  });

  it("names are /-less lowercase", () => {
    for (const e of BUILTIN_SLASH) {
      expect(e.name, `name is not /-less: ${e.name}`).not.toContain("/");
      expect(e.name, `name is not lowercase: ${e.name}`).toBe(
        e.name.toLowerCase(),
      );
    }
  });
});

describe("buildPalette semantics", () => {
  it("a runtime command colliding with a builtin wins and is drivable control", () => {
    const palette = buildPalette([
      { name: "model", description: "custom model command", source: "prompt" },
    ]);
    const model = palette.find((e) => e.name === "model");
    expect(model, "colliding builtin name missing").toBeDefined();
    expect(model!.drivable).toBe("control");
    expect(model!.source).toBe("prompt");
    expect(model!.description).toBe("custom model command");
  });

  it("pure builtins are drivable terminal with source builtin", () => {
    const palette = buildPalette([]);
    expect(palette).toHaveLength(BUILTIN_SLASH.length);
    for (const e of palette) {
      expect(e.source).toBe("builtin");
      expect(e.drivable).toBe("terminal");
    }
  });

  it("unknown runtime source maps to extension; prompt/skill preserved", () => {
    const palette = buildPalette([
      { name: "weird-cmd", source: "banana" },
      { name: "my-prompt", source: "prompt" },
      { name: "my-skill", source: "skill" },
    ]);
    expect(palette.find((e) => e.name === "weird-cmd")!.source).toBe(
      "extension",
    );
    expect(palette.find((e) => e.name === "my-prompt")!.source).toBe("prompt");
    expect(palette.find((e) => e.name === "my-skill")!.source).toBe("skill");
  });
});

describe("drift vs pi's builtin slash commands", () => {
  it("BUILTIN_SLASH names are set-equal to pi's BUILTIN_SLASH_COMMANDS", () => {
    const piNames = BUILTIN_SLASH_COMMANDS.map((c: any) => c.name).sort();
    const ours = BUILTIN_SLASH.map((e) => e.name).sort();
    expect(
      ours,
      "pi's builtin slash command list changed — update BUILTIN_SLASH in .pi/extensions/webui/slash-palette.ts",
    ).toEqual(piNames);
  });
});

describe("drift vs pi's session-dir encoding", () => {
  let agentDir: string;
  beforeAll(() => {
    // getDefaultSessionDir mkdirSyncs the dir; use a per-test-run temp one.
    agentDir = mkdtempSync(join(tmpdir(), "lc-drift-agent-"));
  });
  afterAll(() => {
    rmSync(agentDir, { recursive: true, force: true });
  });

  const cwds = ["/tmp/lc-drift/proj", "/a/b/c/d", "/tmp/lc-drift/colon:name"];
  for (const cwd of cwds) {
    it(`sessionDirForCwd(${JSON.stringify(cwd)}) matches getDefaultSessionDir`, () => {
      expect(sessionDirForCwd(cwd, agentDir)).toBe(
        getDefaultSessionDir(cwd, agentDir),
      );
    });
  }
});
