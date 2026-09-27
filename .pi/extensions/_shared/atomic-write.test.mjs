// Direct tests for atomic-write.mjs — the lock-FREE protocol half of
// settings-write.mjs (0600 temp + rename, O_EXCL | O_NOFOLLOW). The
// symlink-refusal behavior is exercised HERE against the module itself,
// for BOTH writers: atomicWriteJson (settings) and atomicWriteText
// (plain-text artifacts) — the latter had no direct test coverage.

import { describe, it, expect } from "vitest";
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { atomicWriteJson, atomicWriteText } from "./atomic-write.mjs";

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
});
