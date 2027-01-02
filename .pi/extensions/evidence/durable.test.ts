import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import evidence from "./index.ts";
import {
  __setEvidenceDurableAdapter,
  getEvidenceEntries,
  releaseSessionStore,
  resetSessionStore,
} from "../_shared/evidence-store.ts";

const SID = `durable-filesystem-${process.pid}`;
const globals = globalThis as Record<string, unknown>;
let durableDir = "";
let tools: Map<string, any>;
let handlers: Map<string, () => Promise<void>>;

beforeEach(() => {
  durableDir = mkdtempSync(join(tmpdir(), "lc-evidence-durable-"));
  process.env.LITTLE_CODER_EVIDENCE_DIR = durableDir;
  process.env.LITTLE_CODER_SESSION_ID = SID;
  __setEvidenceDurableAdapter(undefined);
  resetSessionStore(SID);
  tools = new Map();
  handlers = new Map();
  const pi = {
    on: (event: string, handler: () => Promise<void>) =>
      handlers.set(event, handler),
    registerTool: (tool: any) => tools.set(tool.name, tool),
  };
  evidence(pi as any);
});

afterEach(() => {
  resetSessionStore(SID);
  __setEvidenceDurableAdapter(undefined);
  delete process.env.LITTLE_CODER_EVIDENCE_DIR;
  delete process.env.LITTLE_CODER_SESSION_ID;
  delete globals.__littleCoderEvidenceStore;
  delete globals.__littleCoderEvidenceBridgeState;
  delete globals.__littleCoderEvidenceDurableAdapter;
  rmSync(durableDir, { recursive: true, force: true });
});

describe("evidence durable filesystem adapter", () => {
  it("persists overflow evidence and reloads it through EvidenceGet", async () => {
    const added = await tools.get("EvidenceAdd").execute("call", {
      source: "https://example.test/source",
      note: "durable note",
      snippet: "exact durable snippet",
    });
    expect(added.isError).not.toBe(true);
    expect(readdirSync(durableDir)).toHaveLength(1);
    const [stored] = getEvidenceEntries(SID);
    expect(stored).toBeDefined();

    // Simulate a fresh process/global store while retaining the durable file.
    releaseSessionStore(SID);
    delete globals.__littleCoderEvidenceStore;
    delete globals.__littleCoderEvidenceBridgeState;

    const fetched = await tools.get("EvidenceGet").execute("call", {
      id: stored.id,
    });
    expect(fetched.isError).not.toBe(true);
    expect(fetched.content[0].text).toContain("exact durable snippet");

    // Shutdown evicts only the recent window, not the durable archive.
    await handlers.get("session_shutdown")!();
    expect(getEvidenceEntries(SID).map((entry) => entry.id)).toEqual([
      stored.id,
    ]);
  });
});
