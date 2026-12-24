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
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  PATCHES,
  applyTextPatch,
  ensurePlannotatorLink,
  isPatchApplied,
  resolvePiBundleChunk,
} from "./patch-node-modules.mjs";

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

  it("re-links a DANGLING symlink instead of erroring (the reviewer's silent-breakage case)", () => {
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
