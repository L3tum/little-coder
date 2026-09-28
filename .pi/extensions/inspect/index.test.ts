/**
 * Regression test: the inspect extension must not keep a print-mode pi
 * process alive.
 *
 * The extension's request watcher (fsWatch on ~/.pi/agent/inspect/requests)
 * is created at load time in EVERY pi process that loads the extension —
 * including transient subagent children (`--mode json -p`). A ref'd
 * FSWatcher pins the Node event loop, so such a child never exits after
 * agent_settled: the subagent parent then waits for a "close" that never
 * comes (its agent_end grace only covers children that FINISHED), and a
 * /subagent run whose child stalls before agent_end hangs forever with no
 * visible feedback. The watcher must therefore be unref'd.
 *
 * The test below loads the real extension in a child node process and
 * requires that process to exit NATURALLY (no process.exit) — exactly the
 * property a print-mode subagent child needs.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { describe, expect, it } from "vitest";

const here = fileURLToPath(new URL(".", import.meta.url));
const extensionPath = fileURLToPath(new URL("./index.ts", import.meta.url));
// .pi/extensions/inspect → repo root is three levels up.
const repoRoot = resolve(here, "..", "..", "..");

const CHILD_SCRIPT = `
// Load the inspect extension, then idle. No process.exit(): if the
// extension holds a ref'd handle (e.g. an un-unref'd FSWatcher), this
// process never terminates and the parent test times out.
import { createRequire } from "node:module";
const require = createRequire(process.argv[3] + "/package.json");
const { createJiti } = require("jiti");
const jiti = createJiti(import.meta.url);
const mod = await jiti.import(process.argv[2]);
const ext = mod.default;
ext({
  on: () => {},
  registerCommand: () => {},
  registerTool: () => {},
});
process.stdout.write("LOADED\\n");
`;

describe("inspect extension process lifetime", () => {
  it("does not pin the event loop (print-mode children can exit)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lc-inspect-test-"));
    const childScript = join(dir, "child.mjs");
    writeFileSync(childScript, CHILD_SCRIPT, "utf8");
    try {
      await new Promise<void>((resolvePromise, rejectPromise) => {
        const proc = spawn(
          process.execPath,
          [childScript, extensionPath, repoRoot],
          { stdio: ["ignore", "pipe", "pipe"] },
        );
        let out = "";
        let err = "";
        proc.stdout.on("data", (c) => (out += c));
        proc.stderr.on("data", (c) => (err += c));
        const timer = setTimeout(() => {
          proc.kill("SIGKILL");
          rejectPromise(
            new Error(
              `child did not exit within 20s — the inspect request ` +
                `watcher is pinning the event loop (subagent print-mode ` +
                `children would hang forever). stdout: ${out.trim()} ` +
                `stderr: ${err.slice(-500)}`,
            ),
          );
        }, 20000);
        proc.on("exit", (code) => {
          clearTimeout(timer);
          if (code === 0) resolvePromise();
          else
            rejectPromise(
              new Error(
                `child exited with code ${code}: stdout=${out.trim()} stderr=${err.slice(-500)}`,
              ),
            );
        });
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    expect(true).toBe(true);
  }, 30000);
});
