import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Load every module without a query string so the facade and its focused
// dependencies resolve to the same module graph. This is the compatibility
// seam pi and existing importers use through index.js/index.ts.
describe("permission-gate module boundaries", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("re-exports the focused implementations without creating a second graph", async () => {
    vi.resetModules();
    const [facade, allowlist, commands, workspace, policy, dangerous, factory] =
      await Promise.all([
        import("./index.js"),
        import("./allowlist.js"),
        import("./command-patterns.js"),
        import("./workspace.js"),
        import("./policy.js"),
        import("./dangerous.js"),
        import("./factory.js"),
      ]);

    expect(facade.default).toBe(factory.default);
    expect(facade.parseBashAllow).toBe(allowlist.parseBashAllow);
    expect(facade.hasShellControlOperator).toBe(
      commands.hasShellControlOperator,
    );
    expect(facade.resolveWorkspacePath).toBe(workspace.resolveWorkspacePath);
    expect(facade.evaluateBashGated).toBe(policy.evaluateBashGated);
    expect(facade.DEFAULT_DANGEROUS_EXEC_TIMEOUT_SEC).toBe(
      dangerous.DEFAULT_DANGEROUS_EXEC_TIMEOUT_SEC,
    );
  });

  it("persists exact-session approvals through the shared session store", async () => {
    const agentDir = mkdtempSync(join(tmpdir(), "pg-boundary-agent-"));
    const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    try {
      vi.resetModules();
      const { saveExactSessionApproval } = await import("./session.js");
      const { readSecuritySessionOverrides, writeSecuritySessionOverrides } =
        await import("../_shared/security-session.mjs");

      const command = "printf module-boundary";
      expect(saveExactSessionApproval("boundary-session", command)).toEqual({
        saved: true,
        exact: true,
      });
      expect(readSecuritySessionOverrides("boundary-session")).toMatchObject({
        prefixes: { [command]: "allow" },
        exactPrefixes: { [command]: true },
      });

      // An existing ordinary entry for the same command must not be
      // tightened into an exact-only approval by a later session choice.
      writeSecuritySessionOverrides("ordinary-session", {
        prefixes: { "printf extra": "allow" },
      });
      expect(
        saveExactSessionApproval("ordinary-session", "printf extra"),
      ).toEqual({ saved: true, exact: false });
      expect(
        readSecuritySessionOverrides("ordinary-session")?.exactPrefixes,
      ).toBeUndefined();
    } finally {
      if (previousAgentDir === undefined)
        delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
      rmSync(agentDir, { recursive: true, force: true });
    }
  });
});
