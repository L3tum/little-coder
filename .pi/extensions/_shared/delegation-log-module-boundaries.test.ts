import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const sharedDir = fileURLToPath(new URL(".", import.meta.url));

const focusedModules = [
  "delegation-log-entries",
  "delegation-log-layout",
  "delegation-log-state",
  "delegation-log-phases",
  "delegation-log-notified",
  "delegation-log-orphans",
  "delegation-log-markers",
  "delegation-log-copy",
  "delegation-log-ledger",
  "delegation-log-recovery",
] as const;

describe("delegation-log module boundaries", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("re-exports one focused module graph through the compatibility facade", async () => {
    vi.resetModules();
    const [
      facade,
      entries,
      layout,
      state,
      phases,
      notified,
      orphans,
      markers,
      copy,
      ledger,
      recovery,
    ] = await Promise.all([
      import("./delegation-log.js"),
      import("./delegation-log-entries.js"),
      import("./delegation-log-layout.js"),
      import("./delegation-log-state.js"),
      import("./delegation-log-phases.js"),
      import("./delegation-log-notified.js"),
      import("./delegation-log-orphans.js"),
      import("./delegation-log-markers.js"),
      import("./delegation-log-copy.js"),
      import("./delegation-log-ledger.js"),
      import("./delegation-log-recovery.js"),
    ]);

    expect(facade.CUSTOM_TYPE_DELEGATION).toBe(entries.CUSTOM_TYPE_DELEGATION);
    expect(facade.delegationDir).toBe(layout.delegationDir);
    expect(facade.writeRunState).toBe(state.writeRunState);
    expect(facade.newestWorkflowRunMarkerMeta).toBe(
      state.newestWorkflowRunMarkerMeta,
    );
    expect(facade.writePhaseOutput).toBe(phases.writePhaseOutput);
    expect(facade.markRunIdsNotified).toBe(notified.markRunIdsNotified);
    expect(facade.scanDelegations).toBe(orphans.scanDelegations);
    expect(facade.markerResumableRuns).toBe(markers.markerResumableRuns);
    expect(facade.claimMarkerRun).toBe(copy.claimMarkerRun);
    expect(facade.interruptedRunsInBranch).toBe(ledger.interruptedRunsInBranch);
    expect(facade.pipelineRecoveryMessage).toBe(
      recovery.pipelineRecoveryMessage,
    );
  });

  it("keeps the facade out of focused-module imports", () => {
    for (const name of focusedModules) {
      const source = readFileSync(join(sharedDir, `${name}.ts`), "utf8");
      expect(source, name).not.toMatch(
        /from\s*["']\.\/delegation-log(?:\.js|\.ts)?["']/,
      );
    }
  });
});
