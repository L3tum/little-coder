import { existsSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  PATCHES,
  applyTextPatch,
  isPatchApplied,
  resolvePiBundleChunk,
} from "./patch-extension-notifications.mjs";

const root = process.cwd();

/** The file a patch targets (dynamic for the pi bundle chunk patches). */
function patchTargetFile(patch) {
  return patch.resolvePath
    ? patch.resolvePath(root)
    : join(root, ...patch.path);
}

describe("postinstall node_modules patches", () => {
  it("does not patch vendored pi-insights through node_modules", () => {
    expect(
      PATCHES.some(
        (patch) =>
          patch.name.includes("pi-insights") ||
          patch.path.includes("@observal"),
      ),
    ).toBe(false);
  });

  it("all patch targets either match upstream text or are already applied", () => {
    for (const patch of PATCHES) {
      const file = patchTargetFile(patch);
      if (patch.resolvePath && !file) {
        // The pi bundle chunk could not be resolved: fail loudly when the
        // package IS installed (the layout changed upstream and every chunk
        // patch is dead), skip only for a partial install where the package
        // itself is absent (postinstall skips those too).
        expect(
          existsSync(
            join(root, "node_modules", "@earendil-works", "pi-coding-agent"),
          ),
          `${patch.name}: pi-coding-agent is installed but its bundle chunk could not be resolved (upstream layout changed?)`,
        ).toBe(false);
        continue;
      }
      const current = readFileSync(file, "utf8");
      const canApply = current.includes(patch.oldText);
      const alreadyApplied = isPatchApplied(current, patch);
      expect(
        canApply || alreadyApplied,
        `${patch.name} target should contain oldText or patched text`,
      ).toBe(true);
      // After (re)applying, the patcher must consider the patch present. This
      // tolerates patches that extend a region a later patch also modifies
      // (the later patch breaks the earlier newText's exact contiguity while
      // keeping its markers intact), while still failing if a patch's own
      // transform is broken.
      expect(
        isPatchApplied(applyTextPatch(current, patch), patch),
        patch.name,
      ).toBe(true);
    }
  });

  it("all patches still transform their upstream text", () => {
    for (const patch of PATCHES) {
      expect(applyTextPatch(patch.oldText, patch), patch.name).toBe(
        patch.newText,
      );
    }
  });

  it("the patched pi bundle chunk stays valid JS (syntax)", () => {
    const chunk = resolvePiBundleChunk(root);
    if (!chunk) return; // package/layout absent — nothing to check
    // node --check parses without executing (ESM via the package's
    // "type": "module"): catches brace/semicolon breakage from a chunk
    // patch that text-matches but produces invalid JS.
    execFileSync(process.execPath, ["--check", chunk], { stdio: "pipe" });
  });
});
