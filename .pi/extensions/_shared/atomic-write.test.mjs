// Direct tests for atomic-write.mjs — the lock-FREE protocol half of
// settings-write.mjs (0600 temp + rename, O_EXCL | O_NOFOLLOW). The
// symlink-refusal behavior is exercised HERE against the module itself,
// for BOTH writers: atomicWriteJson (settings) and atomicWriteText
// (plain-text artifacts) — the latter had no direct test coverage.

import { describe, it, expect } from "vitest";
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  atomicWriteJson,
  atomicWriteText,
  canonicalizePath,
} from "./atomic-write.mjs";

/** @param {string} name @returns {string} */
function mkTmp(name) {
  return mkdtempSync(join(tmpdir(), `aw-${name}-`));
}

describe("atomic-write.mjs (lock-free atomic writer)", () => {
  it("atomicWriteJson: writes pretty JSON + newline, 0600, no temp left", () => {
    const root = mkTmp("json");
    try {
      const path = join(root, "deep", "doc.json");
      atomicWriteJson(path, { a: 1, b: [2, 3] });
      expect(readFileSync(path, "utf-8")).toBe(
        JSON.stringify({ a: 1, b: [2, 3] }, null, 2) + "\n",
      );
      expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(existsSync(`${path}.tmp-${process.pid}`)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("atomicWriteJson: a stale <path>.tmp-<pid> from a crashed writer is unlinked and the write succeeds (EEXIST retry-once)", () => {
    const root = mkTmp("stale");
    try {
      const path = join(root, "doc.json");
      writeFileSync(`${path}.tmp-${process.pid}`, "stale garbage");
      atomicWriteJson(path, { ok: true });
      expect(readFileSync(path, "utf-8")).toBe(
        JSON.stringify({ ok: true }, null, 2) + "\n",
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("atomicWriteJson: a planted SYMLINK at the temp path is refused (never followed, never replaced, target intact)", () => {
    const root = mkTmp("symjson");
    try {
      const path = join(root, "doc.json");
      const target = join(root, "secret.txt");
      writeFileSync(target, "precious");
      const tmp = `${path}.tmp-${process.pid}`;
      symlinkSync(target, tmp);
      expect(() => atomicWriteJson(path, { x: 1 })).toThrow();
      // The symlink is intact (not replaced with a regular file)...
      expect(lstatSync(tmp).isSymbolicLink()).toBe(true);
      // ...its target is untouched, and the destination was never written.
      expect(readFileSync(target, "utf-8")).toBe("precious");
      expect(existsSync(path)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("atomicWriteText: writes text verbatim, 0600, parents created, no temp left", () => {
    const root = mkTmp("text");
    try {
      const path = join(root, "nested", "out.txt");
      atomicWriteText(path, "line one\nline two\n");
      expect(readFileSync(path, "utf-8")).toBe("line one\nline two\n");
      expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(existsSync(`${path}.tmp-${process.pid}`)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("atomicWriteText: mode option preserves source permissions", () => {
    const root = mkTmp("mode");
    try {
      const path = join(root, "out.txt");
      atomicWriteText(path, "executable", { mode: 0o755 });
      expect(statSync(path).mode & 0o777).toBe(0o755);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("atomicWriteText: a stale <path>.tmp-<pid> from a crashed writer is unlinked and the write succeeds (EEXIST retry-once)", () => {
    const root = mkTmp("staletext");
    try {
      const path = join(root, "out.txt");
      writeFileSync(`${path}.tmp-${process.pid}`, "stale garbage");
      atomicWriteText(path, "fresh");
      expect(readFileSync(path, "utf-8")).toBe("fresh");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("atomicWriteText: a planted SYMLINK at the temp path is refused (never followed, never replaced, target intact)", () => {
    const root = mkTmp("symtext");
    try {
      const path = join(root, "out.txt");
      const target = join(root, "secret.txt");
      writeFileSync(target, "precious");
      const tmp = `${path}.tmp-${process.pid}`;
      symlinkSync(target, tmp);
      expect(() => atomicWriteText(path, "overwrite me")).toThrow();
      // The symlink is intact (not replaced with a regular file)...
      expect(lstatSync(tmp).isSymbolicLink()).toBe(true);
      // ...its target is untouched, and the destination was never written.
      expect(readFileSync(target, "utf-8")).toBe("precious");
      expect(existsSync(path)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects dangling destination symlinks for JSON and text writes", () => {
    const root = mkTmp("dangling");
    try {
      const missing = join(root, "not-created");
      const jsonPath = join(root, "doc.json");
      const textPath = join(root, "out.txt");
      symlinkSync(missing, jsonPath);
      symlinkSync(missing, textPath);
      expect(() => atomicWriteJson(jsonPath, { x: 1 })).toThrow(/symlink/);
      expect(() => atomicWriteText(textPath, "new")).toThrow(/symlink/);
      expect(lstatSync(jsonPath).isSymbolicLink()).toBe(true);
      expect(lstatSync(textPath).isSymbolicLink()).toBe(true);
      expect(existsSync(missing)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejectSymlinkedParents: an outside directory is never written through an ancestor symlink", () => {
    const root = mkTmp("parent-symlink");
    try {
      const actual = join(root, "actual");
      const outside = join(root, "outside");
      const alias = join(root, "alias");
      mkdirSync(actual);
      mkdirSync(outside);
      symlinkSync(outside, alias, "dir");
      const outsideFile = join(outside, "doc.json");
      writeFileSync(outsideFile, "precious");

      expect(() =>
        atomicWriteJson(
          join(alias, "doc.json"),
          { replacement: true },
          { rejectSymlinkedParents: true },
        ),
      ).toThrow(/symlinked parent|write parent/);
      expect(readFileSync(outsideFile, "utf-8")).toBe("precious");
      expect(existsSync(join(actual, "doc.json"))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejectSymlinkedParents: missing parents are not created through an ancestor symlink", () => {
    const root = mkTmp("missing-parent-symlink");
    try {
      const outside = join(root, "outside");
      const alias = join(root, "alias");
      mkdirSync(outside);
      symlinkSync(outside, alias, "dir");

      expect(() =>
        atomicWriteText(join(alias, "new", "out.txt"), "new", {
          rejectSymlinkedParents: true,
        }),
      ).toThrow(/symlinked parent|write parent/);
      expect(existsSync(join(outside, "new"))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects a hard-linked destination without changing the other link", () => {
    const root = mkTmp("hardlink");
    try {
      const other = join(root, "other.json");
      const path = join(root, "doc.json");
      writeFileSync(other, "precious");
      linkSync(other, path);
      expect(() => atomicWriteJson(path, { replacement: true })).toThrow(
        /hard-linked/,
      );
      expect(readFileSync(other, "utf-8")).toBe("precious");
      expect(readFileSync(path, "utf-8")).toBe("precious");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("captures a missing expected root before a replacement during mkdir", () => {
    const root = mkTmp("expected-root-race");
    try {
      const expected = join(root, "expected");
      const outside = join(root, "outside");
      mkdirSync(outside);
      const options = {
        expectedParent: expected,
        get directoryMode() {
          // The expected root was absent when it was captured. Replace that
          // missing path with an outside symlink before ensureParent walks it.
          symlinkSync(outside, expected, "dir");
          return 0o700;
        },
      };
      expect(() =>
        atomicWriteJson(join(expected, "doc.json"), { x: 1 }, options),
      ).toThrow(/write parent|expected storage root/);
      expect(existsSync(join(outside, "doc.json"))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("aborts when the write parent symlink is replaced before rename", () => {
    const root = mkTmp("replace-parent");
    try {
      const actual = join(root, "actual");
      const outside = join(root, "outside");
      const alias = join(root, "alias");
      mkdirSync(actual);
      mkdirSync(outside);
      symlinkSync(actual, alias, "dir");
      const path = join(alias, "doc.json");
      let swapped = false;
      expect(() =>
        atomicWriteJson(
          path,
          { x: 1 },
          {
            guard: () => {
              if (!swapped) {
                swapped = true;
                unlinkSync(alias);
                symlinkSync(outside, alias, "dir");
              }
              return true;
            },
          },
        ),
      ).toThrow(/parent was replaced/);
      expect(swapped).toBe(true);
      expect(existsSync(join(actual, "doc.json"))).toBe(false);
      expect(existsSync(join(outside, "doc.json"))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rolls back the destination when a post-rename race guard fails", () => {
    const root = mkTmp("rollback");
    try {
      const path = join(root, "doc.json");
      writeFileSync(path, "old\\n");
      let calls = 0;
      const guard = () => ++calls === 1;
      expect(() =>
        atomicWriteJson(path, { replacement: true }, { guard }),
      ).toThrow(/guard rejected/);
      expect(readFileSync(path, "utf-8")).toBe("old\\n");

      const missing = join(root, "missing.json");
      calls = 0;
      expect(() =>
        atomicWriteJson(missing, { replacement: true }, { guard }),
      ).toThrow(/guard rejected/);
      expect(existsSync(missing)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects a destination symlink swapped in after the initial validation", () => {
    const root = mkTmp("replace-destination-symlink");
    try {
      const path = join(root, "doc.txt");
      const outside = join(root, "outside.txt");
      writeFileSync(path, "old backup");
      writeFileSync(outside, "precious");
      let swapped = false;

      expect(() =>
        atomicWriteText(path, "replacement", {
          guard: () => {
            if (!swapped) {
              swapped = true;
              unlinkSync(path);
              symlinkSync(outside, path);
            }
            return true;
          },
        }),
      ).toThrow(/symlink/);

      expect(swapped).toBe(true);
      expect(lstatSync(path).isSymbolicLink()).toBe(true);
      expect(readFileSync(outside, "utf-8")).toBe("precious");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rechecks a destination symlink planted by the post-rename guard", () => {
    const root = mkTmp("post-rename-destination-symlink");
    try {
      const path = join(root, "doc.txt");
      const outside = join(root, "outside.txt");
      writeFileSync(path, "old backup");
      writeFileSync(outside, "precious");
      let calls = 0;

      expect(() =>
        atomicWriteText(path, "replacement", {
          guard: () => {
            calls += 1;
            if (calls === 2) {
              unlinkSync(path);
              symlinkSync(outside, path);
            }
            return true;
          },
        }),
      ).toThrow(/symlink/);

      expect(calls).toBe(2);
      expect(readFileSync(path, "utf-8")).toBe("old backup");
      expect(readFileSync(outside, "utf-8")).toBe("precious");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rolls back when the post-rename guard replaces the destination with another regular file", () => {
    const root = mkTmp("post-rename-regular-replacement");
    try {
      const path = join(root, "doc.txt");
      writeFileSync(path, "old backup");
      let calls = 0;

      expect(() =>
        atomicWriteText(path, "replacement", {
          guard: () => {
            calls += 1;
            if (calls === 2) {
              unlinkSync(path);
              writeFileSync(path, "unrelated content");
            }
            return true;
          },
        }),
      ).toThrow(/identity|replaced/);

      expect(calls).toBe(2);
      expect(readFileSync(path, "utf-8")).toBe("old backup");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rolls back a post-rename regular-file replacement without a guard", () => {
    const root = mkTmp("post-rename-regular-no-guard");
    try {
      const path = join(root, "doc.txt");
      const tmp = `${path}.tmp-${process.pid}`;
      writeFileSync(path, "old backup");
      const parentIdentity = statSync(root);
      let tempSeen = false;
      let replaced = false;

      expect(() =>
        atomicWriteText(path, "replacement", {
          expectedParent: root,
          get expectedParentIdentity() {
            // Use parent validation as a race seam when no guard exists. The
            // temp disappearing marks the post-rename validation pass.
            if (existsSync(tmp)) tempSeen = true;
            if (tempSeen && !existsSync(tmp) && !replaced) {
              replaced = true;
              unlinkSync(path);
              writeFileSync(path, "unrelated content");
            }
            return parentIdentity;
          },
        }),
      ).toThrow(/identity/);

      expect(replaced).toBe(true);
      expect(readFileSync(path, "utf-8")).toBe("old backup");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("detects a temp symlink replacement before rename", () => {
    const root = mkTmp("replace-temp");
    try {
      const path = join(root, "doc.json");
      const target = join(root, "target.txt");
      const tmp = `${path}.tmp-${process.pid}`;
      writeFileSync(target, "precious");
      let swapped = false;
      expect(() =>
        atomicWriteJson(
          path,
          { x: 1 },
          {
            guard: () => {
              if (!swapped) {
                swapped = true;
                unlinkSync(tmp);
                symlinkSync(target, tmp);
              }
              return true;
            },
          },
        ),
      ).toThrow(/temp was replaced/);
      expect(swapped).toBe(true);
      expect(lstatSync(tmp).isSymbolicLink()).toBe(true);
      expect(readFileSync(target, "utf-8")).toBe("precious");
      expect(existsSync(path)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("canonicalizes raw link/.. in kernel order and writes to the target parent", () => {
    const root = mkTmp("kernel-order");
    try {
      const repo = join(root, "repo");
      const outside = join(root, "outside");
      const nested = join(outside, "nested");
      mkdirSync(repo);
      mkdirSync(nested, { recursive: true });
      symlinkSync(nested, join(repo, "link"), "dir");
      const raw = `${repo}/link/..`;
      expect(canonicalizePath(raw)).toMatchObject({
        path: outside,
        invalid: false,
        dangling: false,
      });
      const destination = `${repo}/link/../doc.json`;
      atomicWriteJson(destination, { ok: true });
      expect(readFileSync(join(outside, "doc.json"), "utf-8")).toContain(
        '"ok": true',
      );
      expect(existsSync(join(repo, "doc.json"))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("retains missing paths but marks dangling links and file/.. invalid", () => {
    const root = mkTmp("canonical-status");
    try {
      const repo = join(root, "repo");
      mkdirSync(repo);
      symlinkSync(join(root, "missing-target"), join(repo, "dangling"), "dir");
      writeFileSync(join(repo, "file"), "x");
      expect(canonicalizePath(join(repo, "new", "child"))).toMatchObject({
        exists: false,
        dangling: false,
        invalid: false,
      });
      expect(canonicalizePath(`${repo}/dangling/..`)).toMatchObject({
        dangling: true,
      });
      expect(canonicalizePath(`${repo}/file/..`)).toMatchObject({
        invalid: true,
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("canonicalizes a deep dot-component path without pending-list copies", () => {
    const root = mkTmp("deep-dot-canonical");
    try {
      const result = canonicalizePath(root + "/.".repeat(5000));
      expect(result).toMatchObject({
        path: realpathSync(root),
        exists: true,
        dangling: false,
        invalid: false,
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
