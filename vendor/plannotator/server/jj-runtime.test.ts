/**
 * jj runtime (Pi/Node): stdout ceiling
 *
 * A fake jj executable makes this regression test hermetic: CI does not need
 * to install Jujutsu, and the test still exercises the real node:child_process
 * stdout reader in server/vcs.ts. The fake emits more than 10 KiB and stays
 * alive briefly so the output cap can kill it while it is still writing.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { jjRuntime } from "./vcs.ts";

describe("pi jj runtime output ceiling", () => {
  let workspace = "";
  let originalPath: string | undefined;

  beforeEach(() => {
    workspace = mkdtempSync(join(tmpdir(), "plannotator-pi-jj-cap-"));
    const fakeBin = join(workspace, "bin");
    mkdirSync(fakeBin);
    writeFileSync(
      join(fakeBin, "jj"),
      `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes("diff")) {
  process.stdout.write("x".repeat(20000));
  setTimeout(() => process.exit(0), 250);
} else {
  process.exit(0);
}
`,
      { mode: 0o755 },
    );
    originalPath = process.env.PATH;
    process.env.PATH = `${fakeBin}${delimiter}${originalPath ?? ""}`;
  });

  afterEach(() => {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    originalPath = undefined;
    if (workspace) rmSync(workspace, { recursive: true, force: true });
    workspace = "";
  });

  test("stops reading and flags truncation once maxOutputBytes is passed", async () => {
    const args = [
      "--ignore-working-copy",
      "diff",
      "--git",
      "--from",
      "root()",
      "--to",
      "@-",
    ];
    const uncapped = await jjRuntime.runJj(args, { cwd: workspace });
    expect(uncapped.exitCode).toBe(0);
    expect(uncapped.truncated).toBeUndefined();
    expect(uncapped.stdout.length).toBeGreaterThan(10_000);

    const capped = await jjRuntime.runJj(args, {
      cwd: workspace,
      maxOutputBytes: 64,
    });
    expect(capped.truncated).toBe(true);
    expect(capped.stdout.length).toBeLessThanOrEqual(64);
  });
});
