import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  PATCHES,
  applyTextPatch,
  ensurePlannotatorLink,
  isPatchApplied,
  resolvePiBundleChunk,
  syncPiBundleChunk,
} from "./patch-node-modules.mjs";

const root = process.cwd();

/** The file targeted by one of the remaining exact-text patches. */
/** @param {{ resolvePath?: (root: string) => string | null, path: string[] }} patch @returns {string | null} */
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
      if (!file) continue;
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

  it("keeps the pi runtime edits in the vendor tree, not the patch series", () => {
    expect(PATCHES.some((patch) => patch.name.startsWith("pi bundle:"))).toBe(
      false,
    );
    expect(PATCHES.every((patch) => patch.required)).toBe(true);
    expect(
      existsSync(
        join(
          root,
          "vendor",
          "pi-coding-agent",
          "dist",
          "bundle",
          "chunks",
          "chunk-JVUZSMYM.js",
        ),
      ),
    ).toBe(true);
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

describe("vendored pi runtime chunk synchronization", () => {
  const anchor =
    "Cannot submit a prompt while compaction is in progress. Wait for compaction to finish and retry.";
  const chunkName = "chunk-JVUZSMYM.js";
  /** @param {string} text */
  const hash = (text) => createHash("sha256").update(text).digest("hex");
  /** @param {string} body */
  const chunk = (body) =>
    `const anchor = ${JSON.stringify(anchor)};\n${body}\n`;

  /** @param {string} current @param {string} vendored @param {string} [targetName] */
  function fixture(current, vendored, targetName = chunkName) {
    const dir = mkdtempSync(join(tmpdir(), "pi-vendor-"));
    const chunks = join(
      dir,
      "node_modules",
      "@earendil-works",
      "pi-coding-agent",
      "dist",
      "bundle",
      "chunks",
    );
    mkdirSync(chunks, { recursive: true });
    const target = join(chunks, targetName);
    writeFileSync(target, current);
    const vendorDir = join(dir, "vendor", "pi-coding-agent");
    const vendorChunks = join(vendorDir, "dist", "bundle", "chunks");
    mkdirSync(vendorChunks, { recursive: true });
    writeFileSync(join(vendorChunks, chunkName), vendored);
    return {
      dir,
      target,
      cleanup: () => rmSync(dir, { recursive: true, force: true }),
    };
  }

  it("copies the vendor chunk over the known pristine npm chunk", () => {
    const pristine = chunk("export const upstream = true;");
    const vendored = chunk("export const littleCoder = true;");
    const h = fixture(pristine, vendored);
    try {
      const result = syncPiBundleChunk(h.dir, {
        upstreamSha256: hash(pristine),
        legacyPatchedSha256: hash("different legacy input"),
      });
      expect(result.state).toBe("applied");
      expect(readFileSync(h.target, "utf8")).toBe(vendored);
      expect(syncPiBundleChunk(h.dir).state).toBe("no-op");
    } finally {
      h.cleanup();
    }
  });

  it("refuses to synchronize through a symlinked chunks directory", () => {
    const pristine = chunk("export const upstream = true;");
    const vendored = chunk("export const formattedVendor = true;");
    const h = fixture(pristine, vendored);
    try {
      const outside = join(h.dir, "outside-chunks");
      mkdirSync(outside, { recursive: true });
      const outsideTarget = join(outside, chunkName);
      writeFileSync(outsideTarget, pristine);
      const chunksDir = dirname(h.target);
      rmSync(chunksDir, { recursive: true });
      symlinkSync(outside, chunksDir, "dir");

      const result = syncPiBundleChunk(h.dir, {
        upstreamSha256: hash(pristine),
        legacyPatchedSha256: hash("different legacy input"),
      });
      expect(result.state).toBe("failed");
      expect(readFileSync(outsideTarget, "utf8")).toBe(pristine);
    } finally {
      h.cleanup();
    }
  });

  it("accepts the exact minified result of the former patch series", () => {
    const legacy = chunk("export const legacyPatch = true;");
    const vendored = chunk("export const formattedVendor = true;");
    const h = fixture(legacy, vendored);
    try {
      const result = syncPiBundleChunk(h.dir, {
        upstreamSha256: hash("different upstream input"),
        legacyPatchedSha256: hash(legacy),
      });
      expect(result.state).toBe("applied");
      expect(readFileSync(h.target, "utf8")).toBe(vendored);
    } finally {
      h.cleanup();
    }
  });

  it("accepts the previous formatted vendor chunk when upgrading", () => {
    const previous = chunk("export const previousFormatted = true;");
    const vendored = chunk("export const nextFormatted = true;");
    const h = fixture(previous, vendored);
    try {
      const result = syncPiBundleChunk(h.dir, {
        upstreamSha256: hash("different upstream input"),
        legacyPatchedSha256: hash("different legacy input"),
        previousFormattedSha256: hash(previous),
      });
      expect(result.state).toBe("applied");
      expect(readFileSync(h.target, "utf8")).toBe(vendored);
    } finally {
      h.cleanup();
    }
  });

  it("is a no-op when the installed chunk is already vendored", () => {
    const vendored = chunk("export const alreadyVendored = true;");
    const h = fixture(vendored, vendored);
    try {
      expect(syncPiBundleChunk(h.dir).state).toBe("no-op");
      expect(readFileSync(h.target, "utf8")).toBe(vendored);
    } finally {
      h.cleanup();
    }
  });

  it("fails loudly and preserves an unrecognized installed chunk", () => {
    const current = chunk("export const localEdit = true;");
    const vendored = chunk("export const vendored = true;");
    const h = fixture(current, vendored);
    try {
      const result = syncPiBundleChunk(h.dir, {
        upstreamSha256: hash("known upstream"),
        legacyPatchedSha256: hash("known legacy"),
      });
      expect(result.state).toBe("failed");
      expect(result.error).toMatch(/neither the known pristine/);
      expect(readFileSync(h.target, "utf8")).toBe(current);
    } finally {
      h.cleanup();
    }
  });

  it("fails when the vendored chunk is missing", () => {
    const pristine = chunk("export const upstream = true;");
    const vendored = chunk("export const vendored = true;");
    const h = fixture(pristine, vendored);
    try {
      rmSync(
        join(
          h.dir,
          "vendor",
          "pi-coding-agent",
          "dist",
          "bundle",
          "chunks",
          chunkName,
        ),
      );
      const result = syncPiBundleChunk(h.dir, {
        upstreamSha256: hash(pristine),
        legacyPatchedSha256: hash("known legacy"),
      });
      expect(result.state).toBe("failed");
      expect(result.error).toMatch(/vendored chunk is missing/);
      expect(readFileSync(h.target, "utf8")).toBe(pristine);
    } finally {
      h.cleanup();
    }
  });

  it("requires a pi chunk rename to be reviewed instead of re-targeting", () => {
    const pristine = chunk("export const upstream = true;");
    const vendored = chunk("export const vendored = true;");
    const h = fixture(pristine, vendored, "chunk-NEW.js");
    try {
      const result = syncPiBundleChunk(h.dir, {
        upstreamSha256: hash(pristine),
        legacyPatchedSha256: hash("known legacy"),
      });
      expect(result.state).toBe("failed");
      expect(result.error).toMatch(/filename changed/);
      expect(readFileSync(h.target, "utf8")).toBe(pristine);
    } finally {
      h.cleanup();
    }
  });

  it("fails when an installed pi package has no resolvable chunk", () => {
    const h = fixture(chunk("export const upstream = true;"), chunk("vendor"));
    try {
      rmSync(h.target);
      const result = syncPiBundleChunk(h.dir);
      expect(result.state).toBe("failed");
      expect(result.error).toMatch(/could not be resolved/);
    } finally {
      h.cleanup();
    }
  });

  it("skips synchronization for a partial install without pi", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-vendor-absent-"));
    try {
      expect(syncPiBundleChunk(dir).state).toBe("skipped-target");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("patch application edge cases", () => {
  it("throws when oldText is missing", () => {
    const patch = { name: "missing oldText", oldText: "old", newText: "new" };
    expect(() => applyTextPatch("unrelated source", patch)).toThrow(
      /missing oldText: expected text not found/,
    );
  });

  it("returns an already-applied patch unchanged", () => {
    const current = "before\nnew text\nafter";
    const patch = {
      name: "already applied",
      oldText: "old",
      newText: "new text",
    };
    expect(applyTextPatch(current, patch)).toBe(current);
    expect(
      applyTextPatch("marker: yes", {
        name: "already applied marker",
        oldText: "old",
        newText: "new",
        alreadyAppliedText: ["marker: yes"],
      }),
    ).toBe("marker: yes");
  });
});

describe("ensurePlannotatorLink (vendored planner compatibility link)", () => {
  // Fresh fixture root: <tmp>/node_modules/@plannotator/ (absent) +
  // <tmp>/vendor/plannotator (the authoritative copy).
  function fixture() {
    const dir = mkdtempSync(join(tmpdir(), "plannlink-"));
    const vendor = join(dir, "vendor", "plannotator");
    mkdirSync(vendor, { recursive: true });
    writeFileSync(
      join(vendor, "package.json"),
      '{"name":"@plannotator/pi-extension"}',
    );
    return {
      dir,
      vendor,
      link: join(dir, "node_modules", "@plannotator", "pi-extension"),
      cleanup: () => rmSync(dir, { recursive: true, force: true }),
    };
  }

  it("creates the relative vendor link when missing, idempotently", () => {
    const h = fixture();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(existsSync(h.link)).toBe(false);
      expect(ensurePlannotatorLink(h.dir).state).toBe("linked");
      // The link is RELATIVE (survives repo moves) and resolves to the vendor copy.
      expect(readlinkSync(h.link)).toBe(
        join("..", "..", "vendor", "plannotator"),
      );
      expect(realpathSync(h.link)).toBe(realpathSync(h.vendor));
      // Idempotent: second run changes nothing and warns nothing.
      expect(ensurePlannotatorLink(h.dir).state).toBe("already-linked");
      expect(readlinkSync(h.link)).toBe(
        join("..", "..", "vendor", "plannotator"),
      );
      expect(warn.mock.calls.length).toBe(0);
    } finally {
      warn.mockRestore();
      h.cleanup();
    }
  });

  it("re-points a link that targets something else", () => {
    const h = fixture();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const other = join(h.dir, "somewhere-else");
      mkdirSync(other, { recursive: true });
      mkdirSync(join(h.dir, "node_modules", "@plannotator"), {
        recursive: true,
      });
      symlinkSync(join("..", "..", "somewhere-else"), h.link);
      expect(ensurePlannotatorLink(h.dir).state).toBe("relinked");
      expect(realpathSync(h.link)).toBe(realpathSync(h.vendor));
      expect(warn.mock.calls.flat().join(" ")).toMatch(/re-pointing/i);
    } finally {
      warn.mockRestore();
      h.cleanup();
    }
  });

  it("re-links a DANGLING symlink instead of erroring (silent-breakage case)", () => {
    // A symlink whose target no longer resolves (moved/deleted target) made
    // realpathSync throw ENOENT: the old code returned state "error", the
    // postinstall still exited 0, and the planner stayed broken FOREVER
    // (every later run hit the same dangling link). It is the RE-LINK case.
    const h = fixture();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      mkdirSync(join(h.dir, "node_modules", "@plannotator"), {
        recursive: true,
      });
      symlinkSync(join("..", "..", "vendor", "deleted-target"), h.link);
      const r = ensurePlannotatorLink(h.dir);
      expect(r.state).toBe("relinked");
      expect(readlinkSync(h.link)).toBe(
        join("..", "..", "vendor", "plannotator"),
      );
      // The link now RESOLVES (realpath succeeds — the planner is loadable).
      expect(realpathSync(h.link)).toBe(realpathSync(h.vendor));
      // Idempotent from here on:
      expect(ensurePlannotatorLink(h.dir).state).toBe("already-linked");
      expect(warn.mock.calls.flat().join(" ")).toMatch(/re-pointing/i);
    } finally {
      warn.mockRestore();
      h.cleanup();
    }
  });

  it("a real directory is NEVER deleted: loud warning, vendor stays authoritative", () => {
    const h = fixture();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      mkdirSync(h.link, { recursive: true });
      writeFileSync(join(h.link, "stale.txt"), "old npm install\n");
      const r = ensurePlannotatorLink(h.dir);
      expect(r.state).toBe("real-dir");
      // untouched — a human decides (it may hold an old dependency install)
      expect(readFileSync(join(h.link, "stale.txt"), "utf8")).toContain(
        "old npm",
      );
      const msg = warn.mock.calls.flat().join(" ");
      expect(msg).toMatch(/REAL DIRECTORY/);
      expect(msg).toMatch(/authoritative/);
    } finally {
      warn.mockRestore();
      h.cleanup();
    }
  });

  it("warns and does nothing when the vendor copy itself is missing", () => {
    const dir = mkdtempSync(join(tmpdir(), "plannlink-"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(ensurePlannotatorLink(dir).state).toBe("vendor-missing");
      expect(
        existsSync(join(dir, "node_modules", "@plannotator", "pi-extension")),
      ).toBe(false);
      expect(warn.mock.calls.flat().join(" ")).toMatch(/vendor\/plannotator/);
    } finally {
      warn.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
