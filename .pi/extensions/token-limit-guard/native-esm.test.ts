import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

type NativeGuardResult = {
  aborted: number;
  notices: string[];
};

const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
const guardUrl = new URL("./index.ts", import.meta.url).href;

/** Run the real guard in a fresh native Node ESM process, without jiti/Vite. */
function runNativeGuard(compactionEnabled: boolean): NativeGuardResult {
  const root = mkdtempSync(join(tmpdir(), "tlg-native-esm-"));
  try {
    const agentDir = join(root, "agent");
    const pkgRoot = join(root, "pkg");
    const cwd = join(root, "repo");
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(pkgRoot, { recursive: true });
    mkdirSync(join(cwd, ".pi"), { recursive: true });
    writeFileSync(
      join(agentDir, "settings.json"),
      JSON.stringify({ compaction: { enabled: compactionEnabled } }),
    );

    const script = `
      const handlers = new Map();
      const { default: extension } = await import(${JSON.stringify(guardUrl)});
      extension({
        on(event, handler) { handlers.set(event, handler); },
      });
      let aborted = 0;
      const notices = [];
      const ctx = {
        abort() { aborted += 1; },
        sessionManager: { getCwd() { return ${JSON.stringify(cwd)}; } },
        ui: { notify(message) { notices.push(message); } },
      };
      await handlers.get("turn_end")({
        message: { stopReason: "length", content: [] },
      }, ctx);
      process.stdout.write(JSON.stringify({ aborted, notices }));
    `;
    const result = spawnSync(
      process.execPath,
      ["--input-type=module", "--eval", script],
      {
        cwd: repoRoot,
        encoding: "utf8",
        env: {
          ...process.env,
          PI_CODING_AGENT_DIR: agentDir,
          LITTLE_CODER_PKG_ROOT: pkgRoot,
          LITTLE_CODER_TOKEN_LIMIT_AUTO_CONTINUE: "0",
        },
        timeout: 15_000,
      },
    );
    expect(result.status, result.stderr).toBe(0);
    return JSON.parse(result.stdout) as NativeGuardResult;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("token-limit guard native ESM loading", () => {
  it("takes compaction instead of abort when compaction is enabled", () => {
    const result = runNativeGuard(true);
    expect(result.aborted).toBe(0);
    expect(result.notices.join("\n")).toContain("compaction will recover");
  });

  it("still aborts when compaction is disabled", () => {
    const result = runNativeGuard(false);
    expect(result.aborted).toBe(1);
    expect(result.notices.join("\n")).toContain("will not be retried");
  });
});
