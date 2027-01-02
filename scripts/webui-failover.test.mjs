import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SCRIPT = fileURLToPath(new URL("./webui-failover.mjs", import.meta.url));
const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));

/** Run the real gate with its no-TUI test outcome and isolated temp root. */
/** @param {"failure" | "success"} mode */
function run(mode) {
  const tmp = mkdtempSync(join(tmpdir(), "webui-failover-test-"));
  try {
    return spawnSync(process.execPath, [SCRIPT, "--smoke"], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        TMPDIR: tmp,
        TMP: tmp,
        TEMP: tmp,
        WEBUI_FAILOVER_TEST_MODE: mode,
      },
      encoding: "utf8",
      timeout: 10_000,
    });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

describe("webui-failover exit lifecycle", () => {
  it("exits nonzero when an early failure is forced", () => {
    const result = run("failure");
    const output = `${result.stdout}\n${result.stderr}`;
    expect(result.status, output).toBe(1);
    expect(result.stdout).toContain("FAIL: forced failure (test mode)");
    expect(result.stdout).toContain("RESULT: FAIL");
  });

  it("still exits zero when the forced run succeeds", () => {
    const result = run("success");
    const output = `${result.stdout}\n${result.stderr}`;
    expect(result.status, output).toBe(0);
    expect(result.stdout).toContain("forced success (test mode)");
    expect(result.stdout).toContain("RESULT: PASS");
  });
});
