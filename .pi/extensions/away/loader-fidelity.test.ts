import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
// @ts-expect-error -- untyped JavaScript test fixture
import { discoverAndLoadExtensions } from "../../../node_modules/@earendil-works/pi-coding-agent/dist/bundle/index.js";
import {
  readDangerousCall,
  type DangerousCallRecord,
} from "../_shared/dangerous-calls.mjs";
import { until } from "../../../scripts/_lib/test-helpers.ts";

const AWAY_ENTRY = fileURLToPath(new URL("./index.ts", import.meta.url));
const PERMISSION_GATE_ENTRY = fileURLToPath(
  new URL("../permission-gate/index.ts", import.meta.url),
);
const SECURITY_ENTRY = fileURLToPath(
  new URL("../security/index.ts", import.meta.url),
);
const SESSION = "away-loader-fidelity-session";

async function expectDecision(command: string) {
  await until(
    "dangerous-call denial was recorded",
    () => {
      const record = readDangerousCall(SESSION) as DangerousCallRecord | null;
      return (
        record?.lastDecision === "denied" && record.lastCommand === command
      );
    },
    {
      timeoutMs: 5000,
      intervalMs: 25,
      timeoutMessage: () =>
        `dangerous-call denial for ${command} was not recorded`,
    },
  );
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
      [AWAY_ENTRY, PERMISSION_GATE_ENTRY, SECURITY_ENTRY],
      cwd,
      agentDir,
    );
    expect(loaded.errors).toEqual([]);
    const awayExtension = loaded.extensions.find((extension: any) =>
      extension.path.split(/[\\/]/).includes("away"),
    );
    const gateExtension = loaded.extensions.find((extension: any) =>
      extension.path.split(/[\\/]/).includes("permission-gate"),
    );
    const securityExtension = loaded.extensions.find((extension: any) =>
      extension.path.split(/[\\/]/).includes("security"),
    );
    expect(awayExtension).toBeDefined();
    expect(gateExtension).toBeDefined();
    expect(securityExtension).toBeDefined();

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

    // The bash gate and security are separate tool_call handlers. In pass
    // mode with dangerous=allow, the gate auto-approves; security must not
    // open its independent recursive-delete confirm on the same call.
    await awayCommand("pass", ctx);
    process.env.LITTLE_CODER_SANDBOX_DANGEROUS = "allow";
    const toolCallExtensions = [
      awayExtension!,
      gateExtension!,
      securityExtension!,
    ];
    const fireToolCallInLoadOrder = async (event: any) => {
      for (const extension of toolCallExtensions) {
        for (const handler of extension.handlers.get("tool_call") ?? []) {
          const result = await handler(event, ctx);
          // pi stops at the first blocking handler; later extensions must
          // not add a second prompt after that decision.
          if (result?.block) return result;
        }
      }
      return undefined;
    };
    const allowedEvent = {
      toolName: "bash",
      input: { command: "rm -rf ./sweep" },
      toolCallId: "loader-away-allow",
    };
    expect(await fireToolCallInLoadOrder(allowedEvent)).toBeUndefined();
    expect(ctx.ui.confirm).not.toHaveBeenCalled();

    // accept-all skips the gate entirely. Away mode still has to suppress
    // security's prompt when the policy wants a confirmation.
    process.env.LITTLE_CODER_PERMISSION_MODE = "accept-all";
    delete process.env.LITTLE_CODER_SANDBOX_DANGEROUS;
    const askedEvent = {
      toolName: "bash",
      input: { command: "rm -rf ./sweep" },
      toolCallId: "loader-away-ask",
    };
    const asked = await fireToolCallInLoadOrder(askedEvent);
    expect(asked).toMatchObject({ block: true });
    expect(asked.reason).toContain("/away");

    // The generic security checkpoint (soft protected paths) is also away-
    // aware. Hard protected paths remain unconditional blocks.
    const softWrite = await fireToolCallInLoadOrder({
      toolName: "write",
      input: { path: "package-lock.json", content: "{}" },
      toolCallId: "loader-away-soft-write",
    });
    expect(softWrite).toMatchObject({ block: true });
    expect(softWrite.reason).toContain("/away");
    const hardWrite = await fireToolCallInLoadOrder({
      toolName: "write",
      input: { path: ".env", content: "SECRET=1" },
      toolCallId: "loader-away-hard-write",
    });
    expect(hardWrite).toMatchObject({ block: true });
    expect(hardWrite.reason).toContain("Protected path");
    expect(ctx.ui.confirm).not.toHaveBeenCalled();
  });
});
