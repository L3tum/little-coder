import { describe, expect, it, vi } from "vitest";
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  claimOwnerIfWinner,
  assertOwner,
  releaseOwner,
  forceReleaseOwner,
  updateWebUiBinding,
  registerMember,
  webUiStatePath,
  MAX_OWNER_AGE_MS,
  OWNER_RENEWAL_EVERY_TICKS,
  OWNER_RENEWAL_THRESHOLD_MS,
  WEBUI_STATE_FILE,
} from "./webui-state.mjs";
import {
  installWebUiStateTestHooks,
  mkTmp,
  readStateRaw,
  writeState,
  getDeadPid,
  startSleeper,
} from "./webui-state-test-helpers.ts";

installWebUiStateTestHooks();

describe("cross-process election race", () => {
  it("two racing processes cannot both claim (exactly one wins; oldest startedAt)", async () => {
    const agentDir = mkTmp("race");
    const stateFile = join(agentDir, WEBUI_STATE_FILE);
    const modUrl = new URL("./webui-state.mjs", import.meta.url).href;
    const now = Date.now();
    const startedA = now - 1000; // older → must win the tie-break
    const startedB = now - 500;
    const script = `
      const startedAt = Number(process.argv[1]);
      process.env.PI_CODING_AGENT_DIR = process.argv[2];
      (async () => {
        const mod = await import(${JSON.stringify(modUrl)});
        await mod.registerMember({ pid: process.pid, startedAt, cwd: "/race", mode: "tui" });
        // Let BOTH children register before EITHER claims (real race window).
        await new Promise((r) => setTimeout(r, 500));
        const res = await mod.claimOwnerIfWinner(process.pid, startedAt);
        // Stay alive long enough that BOTH racers are live for the whole
        // race window: the loser's owner-liveness check must see the winner
        // as a LIVE pid (a test child that exits the instant it claims would
        // look dead and be legitimately succeeded — a false double-claim).
        await new Promise((r) => setTimeout(r, 2000));
        console.log(JSON.stringify({ pid: process.pid, startedAt, claimed: res.ok === true, reason: res.reason ?? null }));
      })().catch((e) => { console.error(String(e)); process.exitCode = 1; });
    `;
    interface RaceResult {
      pid: number;
      startedAt: number;
      claimed: boolean;
      reason: string | null;
      code: number | null;
    }
    function run(startedAt: number): Promise<RaceResult> {
      return new Promise((resolve, reject) => {
        const child = spawn(
          process.execPath,
          ["-e", script, String(startedAt), agentDir],
          { stdio: ["ignore", "pipe", "pipe"] },
        );
        let out = "";
        child.stdout.on("data", (d) => {
          out += String(d);
        });
        const t = setTimeout(() => {
          child.kill("SIGKILL");
          reject(new Error(`race child timed out (output: ${out})`));
        }, 15000);
        child.on("error", (e) => {
          clearTimeout(t);
          reject(e);
        });
        child.on("close", (code) => {
          clearTimeout(t);
          try {
            const line = out.trim().split("\n").filter(Boolean).pop() ?? "";
            resolve({ ...JSON.parse(line), code });
          } catch {
            reject(new Error(`bad race child output (code ${code}): ${out}`));
          }
        });
      });
    }
    const [a, b] = await Promise.all([run(startedA), run(startedB)]);
    expect(a.code).toBe(0);
    expect(b.code).toBe(0);
    // Exactly ONE of the two processes claims ownership.
    const claimed = [a, b].filter((r) => r.claimed);
    expect(claimed).toHaveLength(1);
    // The winner is the one with the OLDER startedAt.
    expect(claimed[0].pid).toBe(a.pid);
    expect(claimed[0].startedAt).toBe(startedA);
    // And the state file agrees.
    const st = JSON.parse(readFileSync(stateFile, "utf-8")) as {
      owner: { pid: number };
    };
    expect(st.owner.pid).toBe(a.pid);
  }, 30000);
});

describe("claimOwnerIfWinner (atomic single-file election)", () => {
  it("claims when there is no owner", async () => {
    const res = await claimOwnerIfWinner(process.pid, 1000);
    expect(res).toEqual({ ok: true });
    const { owner } = readStateRaw();
    expect(owner).toMatchObject({ pid: process.pid, startedAt: 1000 });
    expect(typeof (owner as { claimedAt: string }).claimedAt).toBe("string");
  });

  it("refuses while a live owner exists (no write)", async () => {
    writeState({
      owner: { pid: process.pid, startedAt: 1, claimedAt: "t" },
      members: [
        { pid: process.pid, startedAt: 1, cwd: "/a", mode: "tui", ops: [] },
      ],
    });
    const other = await startSleeper();
    const res = await claimOwnerIfWinner(other, 2);
    expect(res).toEqual({ ok: false, reason: "owner-live" });
    expect((readStateRaw().owner as { pid: number }).pid).toBe(process.pid);
  });

  it("reclaims when the recorded owner is dead", async () => {
    const deadPid = await getDeadPid();
    writeState({
      owner: { pid: deadPid, startedAt: 1, claimedAt: "t" },
      members: [
        { pid: process.pid, startedAt: 1, cwd: "/a", mode: "tui", ops: [] },
      ],
    });
    const res = await claimOwnerIfWinner(process.pid, 1);
    expect(res).toEqual({ ok: true });
    expect((readStateRaw().owner as { pid: number }).pid).toBe(process.pid);
  });

  it("does not claim when the caller is not the winner (no write)", async () => {
    const other = await startSleeper();
    // Both live TUI members; `other` started earlier → `other` wins.
    writeState({
      owner: null,
      members: [
        { pid: other, startedAt: 1000, cwd: "/a", mode: "tui", ops: [] },
        { pid: process.pid, startedAt: 5000, cwd: "/b", mode: "tui", ops: [] },
      ],
    });
    const res = await claimOwnerIfWinner(process.pid, 5000);
    expect(res).toEqual({ ok: false, reason: "not-winner" });
    expect(
      existsSync(webUiStatePath()) && (readStateRaw().owner ?? null),
    ).toBeNull();
  });

  it("winner = oldest startedAt, tie → lower pid", async () => {
    const other = await startSleeper();
    // Tie on startedAt: lower pid wins.
    writeState({
      owner: null,
      members: [
        { pid: other, startedAt: 42, cwd: "/a", mode: "tui", ops: [] },
        { pid: process.pid, startedAt: 42, cwd: "/b", mode: "tui", ops: [] },
      ],
    });
    const winner = Math.min(other, process.pid);
    const loser = Math.max(other, process.pid);
    const losing = await claimOwnerIfWinner(loser, 42);
    expect(losing).toEqual({ ok: false, reason: "not-winner" });
    const winning = await claimOwnerIfWinner(winner, 42);
    expect(winning).toEqual({ ok: true });
    expect((readStateRaw().owner as { pid: number }).pid).toBe(winner);
  });

  it("includes an unregistered caller as its own candidate (never ownerless)", async () => {
    // No members at all, no owner: the caller can still win via its own
    // STARTED_AT even before registerMember landed.
    const res = await claimOwnerIfWinner(process.pid, 777);
    expect(res).toEqual({ ok: true });
    expect((readStateRaw().owner as { startedAt: number }).startedAt).toBe(777);
  });

  it("rejects bad args without writing", async () => {
    await expect(claimOwnerIfWinner(-1, 1)).resolves.toEqual({
      ok: false,
      reason: "bad-args",
    });
    await expect(claimOwnerIfWinner(process.pid, NaN)).resolves.toEqual({
      ok: false,
      reason: "bad-args",
    });
    expect(existsSync(webUiStatePath())).toBe(false);
  });
});

describe("assertOwner / releaseOwner", () => {
  it("publishes the actual bind without letting renewal or a foreign pid erase it", async () => {
    writeState({
      owner: {
        pid: process.pid,
        startedAt: 1,
        claimedAt: "t",
        renewedAt: Date.now(),
      },
      members: [],
    });
    await expect(
      updateWebUiBinding(process.pid, "127.0.0.1", 34567),
    ).resolves.toEqual({ ok: true, updated: true });
    expect(readStateRaw().owner).toMatchObject({
      host: "127.0.0.1",
      port: 34567,
    });
    await assertOwner(process.pid, 1);
    expect(readStateRaw().owner).toMatchObject({
      host: "127.0.0.1",
      port: 34567,
    });

    const foreign = await getDeadPid();
    const before = readFileSync(webUiStatePath(), "utf8");
    await expect(
      updateWebUiBinding(foreign, "127.0.0.1", 34568),
    ).resolves.toEqual({ ok: true, updated: false });
    expect(readFileSync(webUiStatePath(), "utf8")).toBe(before);
    await expect(
      updateWebUiBinding(process.pid, "127.0.0.1", 0),
    ).resolves.toMatchObject({ ok: false, reason: "bad-args" });
  });

  it("keeps ownership and renews (bumps renewedAt) when I already own it", async () => {
    writeState({
      owner: { pid: process.pid, startedAt: 5, claimedAt: "t" },
      members: [],
    });
    const before = Date.now();
    const res = await assertOwner(process.pid, 5);
    expect(res).toEqual({ ok: true });
    const owner = readStateRaw().owner as {
      pid: number;
      startedAt: number;
      renewedAt?: number;
    };
    // Ownership preserved (startedAt unchanged) and renewedAt bumped within
    // the last few seconds (the 5 s owner tick keeps the entry fresh).
    expect(owner.pid).toBe(process.pid);
    expect(owner.startedAt).toBe(5);
    expect(typeof owner.renewedAt).toBe("number");
    expect(owner.renewedAt!).toBeGreaterThanOrEqual(before);
    expect(owner.renewedAt! - before).toBeLessThan(5_000);
  });

  it("claims when no live owner exists", async () => {
    const res = await assertOwner(process.pid, 9);
    expect(res).toEqual({ ok: true, claimed: true });
    expect((readStateRaw().owner as { pid: number }).pid).toBe(process.pid);
  });

  it("refuses when a different live pid owns it", async () => {
    writeState({
      owner: { pid: process.pid, startedAt: 1, claimedAt: "t" },
      members: [],
    });
    const other = await startSleeper();
    const res = await assertOwner(other, 2);
    expect(res).toEqual({ ok: false, reason: "owner-live" });
  });

  it("releaseOwner clears only my own entry", async () => {
    writeState({
      owner: { pid: process.pid, startedAt: 1, claimedAt: "t" },
      members: [],
    });
    const other = await startSleeper();
    const foreign = await releaseOwner(other);
    expect(foreign.released).toBe(false);
    expect((readStateRaw().owner as { pid: number }).pid).toBe(process.pid);
    const mine = await releaseOwner(process.pid);
    expect(mine).toEqual({ ok: true, released: true });
    expect(readStateRaw().owner).toBeNull();
  });
});

describe("owner staleness (renewedAt) + forceReleaseOwner", () => {
  it("re-claims a STALE owner (live pid, renewedAt older than MAX_OWNER_AGE_MS)", async () => {
    // A reused dead-owner pid: the pid is live but the entry was not
    // renewed within 30 s — the fleet must not be dashboard-less forever.
    expect(MAX_OWNER_AGE_MS).toBe(30_000);
    const other = await startSleeper();
    writeState({
      owner: {
        pid: other,
        startedAt: 1,
        claimedAt: "t",
        renewedAt: Date.now() - 31_000,
      },
      members: [
        { pid: process.pid, startedAt: 1, cwd: "/a", mode: "tui", ops: [] },
      ],
    });
    const res = await claimOwnerIfWinner(process.pid, 1);
    expect(res).toEqual({ ok: true });
    expect((readStateRaw().owner as { pid: number }).pid).toBe(process.pid);
  });

  it("keeps a FRESH owner (renewedAt within the window) → owner-live", async () => {
    const other = await startSleeper();
    writeState({
      owner: {
        pid: other,
        startedAt: 1,
        claimedAt: "t",
        renewedAt: Date.now() - 1_000,
      },
      members: [],
    });
    const res = await claimOwnerIfWinner(process.pid, 1);
    expect(res).toEqual({ ok: false, reason: "owner-live" });
  });

  it("treats a MISSING renewedAt as fresh (back-compat) → owner-live", async () => {
    const other = await startSleeper();
    writeState({
      owner: { pid: other, startedAt: 1, claimedAt: "t" },
      members: [],
    });
    const res = await claimOwnerIfWinner(process.pid, 1);
    expect(res).toEqual({ ok: false, reason: "owner-live" });
  });

  it("forceReleaseOwner releases a recorded owner and keeps members", async () => {
    const other = await startSleeper();
    writeState({
      owner: { pid: other, startedAt: 1, claimedAt: "t" },
      members: [
        { pid: process.pid, startedAt: 1, cwd: "/a", mode: "tui", ops: [] },
      ],
    });
    const res = await forceReleaseOwner();
    expect(res).toEqual({ ok: true, released: true });
    const st = readStateRaw();
    expect(st.owner).toBeNull();
    expect((st.members as Array<{ pid: number }>).map((m) => m.pid)).toEqual([
      process.pid,
    ]);
  });

  it("forceReleaseOwner without an owner → released false, no write", async () => {
    writeState({ owner: null, members: [] });
    const before = readFileSync(webUiStatePath(), "utf-8");
    const res = await forceReleaseOwner();
    expect(res).toEqual({ ok: true, released: false });
    expect(readFileSync(webUiStatePath(), "utf-8")).toBe(before);
  });
});

describe("instance token (pid-recycling defense) — owner side", () => {
  it("claimOwnerIfWinner stores my token; assertOwner takes over a same-pid owner entry with a FOREIGN token and renews with the same token", async () => {
    await registerMember({
      pid: process.pid,
      startedAt: 1,
      cwd: "/me",
      mode: "tui",
      token: "mine",
    });
    const claimed = await claimOwnerIfWinner(process.pid, 1, "mine");
    expect(claimed).toEqual({ ok: true });
    const owner = readStateRaw().owner as Record<string, unknown>;
    expect(owner.token).toBe("mine");

    // Recycled-pid takeover: a same-pid owner entry with a FOREIGN token
    // (the original owner died, its pid was reused) is taken over —
    // re-stamped with MY startedAt + token, not ridden for 30 s.
    const foreign = {
      owner: {
        pid: process.pid,
        startedAt: 1,
        claimedAt: "t",
        renewedAt: Date.now(),
        token: "dead-owner",
      },
      members: readStateRaw().members,
    };
    writeState(foreign);
    const taken = await assertOwner(process.pid, 5_000, "mine");
    expect(taken.ok).toBe(true);
    const after = readStateRaw().owner as Record<string, unknown>;
    expect(after.token).toBe("mine");
    expect(after.startedAt).toBe(5_000);

    // My own token: plain renewal, token unchanged.
    const renewed = await assertOwner(process.pid, 5_000, "mine");
    expect(renewed.ok).toBe(true);
    expect((readStateRaw().owner as Record<string, unknown>).token).toBe(
      "mine",
    );
  });
});

describe("assertOwner renewal write-cadence (P3)", () => {
  it("renews at most every K ticks and skips the write while fresh", async () => {
    const K = OWNER_RENEWAL_EVERY_TICKS;
    const threshold = OWNER_RENEWAL_THRESHOLD_MS;
    // Derive the tick length from the A3-pinned constants (TICK_MS =
    // MAX_OWNER_AGE_MS / OWNER_MISMATCH_GRACE = 30000 / 6 = 5000). This is
    // exactly K * TICK_MS, so the renewal period is K ticks.
    const tickMs = threshold / K;
    expect(tickMs).toBe(5_000);

    // Drive the clock so "ticks" advance deterministically (no fake timers —
    // they would break the async proper-lockfile retry loop inside
    // assertOwner). Date.now() stays monotonic and close to real time.
    const dateSpy = vi.spyOn(Date, "now");
    const t0 = Date.now();
    dateSpy.mockImplementation(() => t0);

    // Seed a live owner whose renewedAt is FRESH (no renewal needed yet).
    writeState({
      owner: { pid: process.pid, startedAt: 1, claimedAt: "t", renewedAt: t0 },
      members: [],
    });

    let writes = 0;
    const N = 12; // several full renewal periods (K ticks each)
    for (let tick = 1; tick <= N; tick++) {
      const now = t0 + tick * tickMs;
      dateSpy.mockImplementation(() => now);
      const res = await assertOwner(process.pid, 1);
      expect(res.ok).toBe(true);
      // A renewal write is observable ONLY as renewedAt jumping to `now`
      // (assertOwner changes nothing else on the already-owner path). While
      // fresh it skips the write and renewedAt stays at its last value.
      const after = readStateRaw().owner as { renewedAt?: number };
      if (after.renewedAt === now) writes++;
    }

    dateSpy.mockRestore();
    // The renew path works (not skipped forever), reaping still applies, and
    // the write cadence is at most one renewal per K ticks: N/K upper bound
    // at K=3 (actually floor(N/(K+1))=3 — the strict `>` threshold adds one
    // extra tick before the first renewal fires).
    expect(writes).toBeGreaterThanOrEqual(1);
    expect(writes).toBeLessThanOrEqual(Math.floor(N / K));
    expect(writes).toBeLessThan(N);
  });

  it("still persists a reap of a dead member even while renewedAt is fresh", async () => {
    // The skip path must not strand a reaped (dead) member: a reap that drops
    // a dead member still triggers a write even when no renewal is due.
    const dateSpy = vi.spyOn(Date, "now");
    const t0 = Date.now();
    dateSpy.mockImplementation(() => t0);
    const dead = await getDeadPid();
    writeState({
      owner: { pid: process.pid, startedAt: 1, claimedAt: "t", renewedAt: t0 },
      members: [{ pid: dead, startedAt: 1, cwd: "/a", mode: "tui", ops: [] }],
    });
    const res = await assertOwner(process.pid, 1);
    expect(res.ok).toBe(true);
    const st = readStateRaw();
    // Owner renewedAt untouched (fresh — no renewal), but the dead member was
    // reaped out of the persisted file.
    expect((st.owner as { renewedAt?: number }).renewedAt).toBe(t0);
    expect((st.members as Array<{ pid: number }>).length).toBe(0);
    dateSpy.mockRestore();
  });
});
