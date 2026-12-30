import { afterEach, describe, expect, it } from "vitest";

const ACTIVE_RUN_STATE_KEY = "__littleCoderDelegationActiveRunState";
const AGENT_DISCOVERY_CACHE_KEY = "__littleCoderDelegationAgentDiscoveryCache";

type RunnerModule = typeof import("./runner.ts");

async function loadRunnerInstance(): Promise<RunnerModule> {
  const { createJiti } = await import("jiti");
  const jiti = createJiti(import.meta.url, { moduleCache: false });
  return (await jiti.import("./runner.ts")) as RunnerModule;
}

function unknownAgentRun(runner: RunnerModule) {
  // The unknown-agent path returns before spawning a child, while still
  // passing through runAgent's admission counter.
  return runner.runAgent({
    agents: [],
    agentName: "loader-fidelity-missing-agent",
    task: "loader fidelity",
  } as unknown as Parameters<RunnerModule["runAgent"]>[0]);
}

afterEach(() => {
  delete (globalThis as Record<string, unknown>)[ACTIVE_RUN_STATE_KEY];
  delete (globalThis as Record<string, unknown>)[AGENT_DISCOVERY_CACHE_KEY];
});

describe("delegation loader fidelity", () => {
  it("loads the runner CLI through a query-string module URL", async () => {
    const fresh = await import(
      /* @vite-ignore */ `./runner-cli.js?loader-fidelity=${process.pid}-${Date.now()}`
    );
    const parsed = fresh.parseInheritedCliArgs([
      "node",
      "pi",
      "--model",
      "loader-model",
    ]);
    expect(parsed.fallbackModel).toBe("loader-model");
  });

  it("shares the active-run gate across independent pi/jiti loader copies", async () => {
    const A = await loadRunnerInstance();
    const B = await loadRunnerInstance();
    expect(A).not.toBe(B);
    expect(A.runAgent).not.toBe(B.runAgent);

    const pending = unknownAgentRun(A);
    expect(A.activeSubagentRunCount()).toBe(1);
    expect(B.activeSubagentRunCount()).toBe(1);
    await pending;
    expect(B.activeSubagentRunCount()).toBe(0);
  });
});
