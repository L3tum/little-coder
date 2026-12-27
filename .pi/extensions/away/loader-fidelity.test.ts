import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { discoverAndLoadExtensions } from "../../../node_modules/@earendil-works/pi-coding-agent/dist/bundle/index.js";
import {
  readDangerousCall,
  type DangerousCallRecord,
} from "../_shared/dangerous-calls.mjs";

const AWAY_ENTRY = fileURLToPath(new URL("./index.ts", import.meta.url));
const PERMISSION_GATE_ENTRY = fileURLToPath(
  new URL("../permission-gate/index.ts", import.meta.url),
);
const SESSION = "away-loader-fidelity-session";

async function expectDecision(command: string) {
  const deadline = Date.now() + 5000;
  for (;;) {
    const record = readDangerousCall(SESSION) as DangerousCallRecord | null;
    if (record?.lastDecision === "denied" && record.lastCommand === command)
      return;
    if (Date.now() > deadline)
      throw new Error(`dangerous-call denial for ${command} was not recorded`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

// Exercise the actual bundled pi loader, rather than a hand-built extension
// harness. The query-string import below deliberately creates a fresh copy of
// away-state.mjs: native ESM caching can otherwise make a module-scoped Map
// look shared and hide the loader bug.
describe("/away through the real pi loader", () => {
  const dirs: string[] = [];
  const envKeys = [
    "PI_CODING_AGENT_DIR",
    "LITTLE_CODER_PKG_ROOT",
    "LITTLE_CODER_BASH_ALLOW",
    "LITTLE_CODER_PERMISSION_MODE",
    "LITTLE_CODER_SANDBOX_PYTHON",
    "LITTLE_CODER_SANDBOX_TYPESCRIPT",
    "LITTLE_CODER_SANDBOX_DANGEROUS",
  ] as const;
  const previousEnv: Record<string, string | undefined> = {};
  for (const key of envKeys) previousEnv[key] = process.env[key];

  afterEach(() => {
    for (const key of envKeys) {
      const value = previousEnv[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    for (const dir of dirs.splice(0))
      rmSync(dir, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 30,
      });
    delete (globalThis as Record<string, unknown>).__littleCoderAwayState;
    vi.restoreAllMocks();
  });

  it("shares disable/pass/off writes with the permission-gate reader", async () => {
    const agentDir = mkdtempSync(join(tmpdir(), "away-loader-agent-"));
    const pkgRoot = mkdtempSync(join(tmpdir(), "away-loader-pkg-"));
    const cwd = mkdtempSync(join(tmpdir(), "away-loader-cwd-"));
    dirs.push(agentDir, pkgRoot, cwd);
    process.env.PI_CODING_AGENT_DIR = agentDir;
    process.env.LITTLE_CODER_PKG_ROOT = pkgRoot;
    // Use the permission gate's ordinary ask policy, not a caller's ambient
    // auto-allow settings, so the away conversion is the code under test.
    for (const key of envKeys.slice(2)) delete process.env[key];

    const loaded = await discoverAndLoadExtensions(
      [AWAY_ENTRY, PERMISSION_GATE_ENTRY],
      cwd,
      agentDir,
    );
    expect(loaded.errors).toEqual([]);
    const awayExtension = loaded.extensions.find((extension) =>
      extension.path.split(/[\\/]/).includes("away"),
    );
    const gateExtension = loaded.extensions.find((extension) =>
      extension.path.split(/[\\/]/).includes("permission-gate"),
    );
    expect(awayExtension).toBeDefined();
    expect(gateExtension).toBeDefined();

    const select = vi.fn().mockResolvedValue("Yes");
    const ctx: any = {
      cwd,
      hasUI: true,
      ui: {
        notify: vi.fn(),
        confirm: vi.fn().mockResolvedValue(true),
        select,
      },
      sessionManager: {
        getSessionId: () => SESSION,
        getCwd: () => cwd,
        getSessionFile: () => null,
      },
    };
    const awayCommand = awayExtension!.commands.get("away")!.handler;
    const dangerousTool =
      gateExtension!.tools.get("dangerous_tool")!.definition;

    await awayCommand("disable", ctx);
    const disabled = await dangerousTool.execute(
      "loader-fidelity-disable",
      { command: "echo loader-fidelity-disable" },
      undefined,
      undefined,
      ctx,
    );
    expect(select).not.toHaveBeenCalled();
    expect(disabled.isError).toBe(true);
    expect(disabled.content[0].text).toContain("/away disable");
    await expectDecision("echo loader-fidelity-disable");

    // This is a genuinely independent module instance, not Vitest's normal
    // shared module graph. It must see the write made by the real /away
    // extension loaded above, even though native .mjs caching is bypassed.
    const freshState = await import(
      /* @vite-ignore */ `../_shared/away-state.mjs?loader-fidelity=${process.pid}-${Date.now()}`
    );
    expect(freshState.getAwayMode(SESSION)).toBe("disable");

    await awayCommand("pass", ctx);
    expect(freshState.getAwayMode(SESSION)).toBe("pass");
    const passed = await dangerousTool.execute(
      "loader-fidelity-pass",
      { command: "echo loader-fidelity-pass" },
      undefined,
      undefined,
      ctx,
    );
    expect(select).not.toHaveBeenCalled();
    expect(passed.isError).toBe(true);
    expect(passed.content[0].text).toContain("/away");
    await expectDecision("echo loader-fidelity-pass");

    await awayCommand("off", ctx);
    expect(freshState.getAwayMode(SESSION)).toBeNull();
  });
});
