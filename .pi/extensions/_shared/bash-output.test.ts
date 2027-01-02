// Side-table behavior of the moved bash-output cluster (the jiti rule):
// the freshness-keyed memo behind resolveBashMaxBytes must live on
// globalThis (`__littleCoderBashLimitMemo`), NOT in module-local state —
// module-scope state imported across an extension boundary is per-importer
// under jiti (proven three times in this repo; see the module headers of
// _shared/subprocess.ts and _shared/bash-output.ts).
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  __getBashLimitMemo,
  BASH_MAX_BYTES_DEFAULT,
  OutputAccumulator,
  resetBashLimitMemo,
  resolveBashMaxBytes,
} from "./bash-output.ts";

const GLOBAL_KEY = "__littleCoderBashLimitMemo";

describe("bash-output memo lives on globalThis (shared across jiti copies)", () => {
  let agentDir: string;
  let pkgRoot: string;
  let projectCwd: string;
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    agentDir = mkdtempSync(join(tmpdir(), "bo-agent-"));
    pkgRoot = mkdtempSync(join(tmpdir(), "bo-pkg-"));
    projectCwd = mkdtempSync(join(tmpdir(), "bo-cwd-"));
    saved.PI_CODING_AGENT_DIR = process.env.PI_CODING_AGENT_DIR;
    saved.LITTLE_CODER_PKG_ROOT = process.env.LITTLE_CODER_PKG_ROOT;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    process.env.LITTLE_CODER_PKG_ROOT = pkgRoot;
    delete (globalThis as Record<string, unknown>)[GLOBAL_KEY];
  });

  afterEach(() => {
    for (const [k, v] of Object.entries(saved))
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    delete (globalThis as Record<string, unknown>)[GLOBAL_KEY];
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(pkgRoot, { recursive: true, force: true });
    rmSync(projectCwd, { recursive: true, force: true });
  });

  it("resolveBashMaxBytes reads the globalThis-backed memo, not module state", () => {
    // Seed the registry the way ANOTHER module copy would have written it.
    (globalThis as Record<string, unknown>)[GLOBAL_KEY] = {
      key: "sentinel-key",
      value: 4321,
    };
    // Fresh key (no settings exist) → the memo would MISS, but the store
    // must still be the seeded object afterwards, proving reads/writes go
    // through globalThis.
    const value = resolveBashMaxBytes(projectCwd);
    expect(value).toBe(BASH_MAX_BYTES_DEFAULT);
    const store = (globalThis as Record<string, unknown>)[GLOBAL_KEY] as {
      key: string;
      value: number;
    };
    expect(store).toBeDefined();
    expect(store.key).not.toBe("sentinel-key"); // overwritten by the fresh resolve
    expect(store.value).toBe(BASH_MAX_BYTES_DEFAULT);
  });

  it("a memo hit served from the globalThis store short-circuits resolution", () => {
    // Prime through the public API...
    expect(resolveBashMaxBytes(projectCwd)).toBe(BASH_MAX_BYTES_DEFAULT);
    // ...then rewrite the SHARED store's cached value under the CURRENT key.
    const store = __getBashLimitMemo();
    const currentKey = store.key;
    store.value = 9999;
    expect(resolveBashMaxBytes(projectCwd)).toBe(9999); // key match → hit
    store.key = currentKey;
    store.value = BASH_MAX_BYTES_DEFAULT;
  });

  it("resetBashLimitMemo resets the SHARED store", () => {
    resolveBashMaxBytes(projectCwd);
    const store = __getBashLimitMemo();
    store.key = "dirty";
    store.value = 111;
    resetBashLimitMemo();
    // Same object identity: every module copy sees the reset.
    expect((globalThis as Record<string, unknown>)[GLOBAL_KEY]).toBe(store);
    expect(store.key).toBe("");
    expect(store.value).toBe(BASH_MAX_BYTES_DEFAULT);
  });

  it("settings values still resolve through the memo (behavior preserved)", () => {
    writeFileSync(
      join(agentDir, "settings.json"),
      JSON.stringify({ little_coder: { bash_max_output_bytes: 4242 } }),
    );
    resetBashLimitMemo();
    expect(resolveBashMaxBytes(projectCwd)).toBe(4242);
    resetBashLimitMemo();
    // Second resolve repopulates the same shared store.
    expect(resolveBashMaxBytes(projectCwd)).toBe(4242);
    expect(__getBashLimitMemo().value).toBe(4242);
  });
});

describe("OutputAccumulator temporary-file failures", () => {
  it("surfaces an invalid TMPDIR as a close failure without an uncaught stream error", async () => {
    const root = mkdtempSync(join(tmpdir(), "bo-invalid-tmpdir-"));
    const previousTmpdir = process.env.TMPDIR;
    try {
      process.env.TMPDIR = join(root, "does-not-exist");
      const output = new OutputAccumulator({
        maxLines: 10,
        maxBytes: 1,
        tempFilePrefix: "bo-invalid-tmpdir",
      });
      output.append(Buffer.from("output beyond the inline limit"));
      output.finish();
      output.snapshot({ persistIfTruncated: true });

      // Let the asynchronous open failure happen before closeTempFile().
      // The immediately-installed error listener must turn it into stored
      // accumulator state rather than an uncaughtException.
      await new Promise<void>((resolve) => setImmediate(resolve));
      await expect(output.closeTempFile()).rejects.toMatchObject({
        code: "ENOENT",
      });
      expect(output.snapshot().fullOutputPath).toBeUndefined();
    } finally {
      if (previousTmpdir === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previousTmpdir;
      rmSync(root, { recursive: true, force: true });
    }
  });
});
