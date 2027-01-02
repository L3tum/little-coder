/**
 * P6: the per-request ops path and the ≤1 Hz fleet poll share ONE
 * server-instance snapshot freshness cache. A request reuses the last built
 * snapshot when it is < SNAPSHOT_FRESH_MS (250 ms) old, so a burst of requests
 * reads the state file once, not N times; a request after the window expires
 * rebuilds. We verify transparently via the real fs seam: count readFileSync
 * calls on the STATE file — a cache HIT means the request skipped
 * buildFleetSnapshot and read the state file 0 extra times. (The poll loop is
 * parked at 60 s so it never fires during the short test.)
 */
import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startWebUiServer } from "./server.mjs";
import { webUiStatePath } from "../_shared/webui-state.mjs";

const fsReadState = vi.hoisted(() => ({ paths: [] as string[] }));
vi.mock("node:fs", async (importOriginal) => {
  const actual: any = await importOriginal();
  return {
    ...actual,
    readFileSync: (p: any, ...rest: any[]) => {
      fsReadState.paths.push(String(p));
      return actual.readFileSync(p, ...rest);
    },
  };
});

/** How many readFileSync calls hit the given (state) path so far. */
function readsTo(path: string): number {
  return fsReadState.paths.filter((p) => p === path).length;
}

const tmpRoots: string[] = [];
const prevAgentDir = process.env.PI_CODING_AGENT_DIR;

function mkTmp(name: string): string {
  const p = mkdtempSync(join(tmpdir(), `lc-${name}-`));
  tmpRoots.push(p);
  return p;
}

beforeEach(() => {
  process.env.PI_CODING_AGENT_DIR = mkTmp("snap-cache");
  fsReadState.paths = [];
});

afterEach(() => {
  if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
  while (tmpRoots.length > 0) {
    const p = tmpRoots.pop()!;
    rmSync(p, { recursive: true, force: true });
  }
});

describe("P6 per-request fleet-snapshot freshness cache", () => {
  it("two requests within the window share one build; a stale one rebuilds", async () => {
    const statePath = webUiStatePath();
    writeFileSync(
      statePath,
      JSON.stringify({
        owner: {
          pid: process.pid,
          startedAt: 1,
          claimedAt: "t",
          renewedAt: Date.now(),
        },
        members: [
          { pid: process.pid, startedAt: 1, cwd: "/p", mode: "tui", ops: [] },
        ],
      }),
    );
    const handle = await startWebUiServer({ port: 0, pollMs: 60_000 });
    // Startup now persists the actual owner endpoint under the state lock.
    // Reset the read counter so this test measures only the request/snapshot
    // cache window below, not that one-time startup write.
    fsReadState.paths = [];
    try {
      // `untail` is a guaranteed-200 op (no live-member requirement) that
      // still runs the per-request snapshot build before dispatch — so a 200
      // proves the request reached getFleetSnapshot.
      const doOps = () =>
        fetch(`http://127.0.0.1:${handle.port}/api/ops`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ op: "untail", pid: 999999 }),
        }).then(async (r) => ({ status: r.status, body: await r.json() }));

      const r1 = await doOps();
      expect(r1.status).toBe(200);
      expect(readsTo(statePath)).toBe(1); // built once

      const r2 = await doOps(); // lands well within 250 ms of r1
      expect(r2.status).toBe(200);
      expect(r2.body).toEqual(r1.body);
      // Reused the still-fresh snapshot — no second state-file read.
      expect(readsTo(statePath)).toBe(1);

      // After the 250 ms freshness window expires, the next request rebuilds.
      await new Promise((r) => setTimeout(r, 300));
      const r3 = await doOps();
      expect(r3.status).toBe(200);
      expect(readsTo(statePath)).toBe(2); // cache expired → rebuilt
    } finally {
      handle.close();
    }
  });
});
