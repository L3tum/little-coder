import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import {
  mkdtempSync,
  writeFileSync,
  rmSync,
  readFileSync,
  mkdirSync,
  symlinkSync,
  utimesSync,
  existsSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, sep } from "node:path";
import { createHash } from "node:crypto";
import {
  claimOwnerIfWinner,
  assertOwner,
  releaseOwner,
  forceReleaseOwner,
  readMembers,
  readSessionName,
  readWebUiPasswordHash,
  readWebUiSetting,
  readWebUiState,
  readWebUiStatus,
  refreshMember,
  registerMember,
  removeMember,
  popMyOps,
  queueOp,
  listSessionsForCwd,
  expandHome,
  isAllowedDir,
  sessionDirForCwd,
  webUiStatePath,
  MAX_OWNER_AGE_MS,
  SESSIONS_LIST_MAX,
  WEBUI_PORT,
  WEBUI_STATE_FILE,
} from "./webui-state.mjs";

const tmpRoots: string[] = [];
const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
let sleeper: ChildProcess | null = null;
let sleeperPid: number | null = null;

function mkTmp(name: string): string {
  const p = mkdtempSync(join(tmpdir(), `lc-webui-${name}-`));
  tmpRoots.push(p);
  return p;
}

function writeRaw(path: string, text: string): void {
  writeFileSync(path, text);
}

function readStateRaw(): Record<string, unknown> {
  return JSON.parse(readFileSync(webUiStatePath(), "utf-8"));
}

function writeState(doc: Record<string, unknown>): void {
  writeRaw(webUiStatePath(), JSON.stringify(doc));
}

function settingsPath(): string {
  return join(process.env.PI_CODING_AGENT_DIR!, "settings.json");
}

/** Find a pid that is (almost certainly) dead: spawn a node child and wait. */
function getDeadPid(): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 50)"], {
      stdio: "ignore",
    });
    child.on("exit", () => resolve(child.pid as number));
  });
}

/** A live pid other than process.pid (for live-other-member tests). */
async function startSleeper(): Promise<number> {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], {
    stdio: "ignore",
  });
  await new Promise<void>((r) => child.once("spawn", () => r()));
  sleeper = child;
  sleeperPid = child.pid as number;
  return sleeperPid;
}

function stopSleeper(): void {
  if (sleeper && !sleeper.killed) sleeper.kill("SIGKILL");
  sleeper = null;
  sleeperPid = null;
}

beforeEach(() => {
  process.env.PI_CODING_AGENT_DIR = mkTmp("agent");
});

afterEach(() => {
  stopSleeper();
  if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
  while (tmpRoots.length > 0) {
    const p = tmpRoots.pop()!;
    rmSync(p, { recursive: true, force: true });
  }
});

describe("webUiStatePath / WEBUI_PORT", () => {
  it("is the shared state file in the agent dir on port 15151", () => {
    expect(webUiStatePath()).toBe(
      join(process.env.PI_CODING_AGENT_DIR!, WEBUI_STATE_FILE),
    );
    expect(WEBUI_PORT).toBe(15151);
  });

  it("readWebUiState is null when the file is missing or malformed", () => {
    expect(readWebUiState()).toBeNull();
    writeRaw(webUiStatePath(), "{not-json");
    expect(readWebUiState()).toBeNull();
    writeRaw(webUiStatePath(), "[1, 2]");
    expect(readWebUiState()).toBeNull();
  });
});

describe("schema version", () => {
  it("writes v: 1 on member writes and rejects unknown future versions", async () => {
    await registerMember({
      pid: process.pid,
      startedAt: 1,
      cwd: "/x",
      mode: "tui",
    });
    expect(readStateRaw().v).toBe(1);
    // A hand-written future version is unusable (do not misread the layout).
    writeState({ v: 2, owner: null, members: [] });
    expect(readWebUiState()).toBeNull();
  });
});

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

describe("readWebUiSetting / readWebUiStatus", () => {
  it("defaults to disabled when the settings file is missing", () => {
    expect(readWebUiSetting()).toBe(false);
    expect(readWebUiStatus()).toEqual({
      enabled: false,
      ownerPid: null,
      url: `http://127.0.0.1:${WEBUI_PORT}`,
    });
  });

  it("is enabled only when little_coder.web_ui is strictly true", () => {
    for (const [value, expected] of [
      [true, true],
      [false, false],
      ["true", false],
      [1, false],
    ] as const) {
      writeRaw(
        settingsPath(),
        JSON.stringify({ little_coder: { web_ui: value } }),
      );
      expect(readWebUiSetting()).toBe(expected);
    }
    writeRaw(settingsPath(), "{broken");
    expect(readWebUiSetting()).toBe(false);
  });

  it("reports a live owner pid and null for a dead one", async () => {
    writeRaw(
      settingsPath(),
      JSON.stringify({ little_coder: { web_ui: true } }),
    );
    writeState({
      owner: { pid: process.pid, startedAt: 1, claimedAt: "t" },
      members: [],
    });
    expect(readWebUiStatus().ownerPid).toBe(process.pid);
    const deadPid = await getDeadPid();
    writeState({
      owner: { pid: deadPid, startedAt: 1, claimedAt: "t" },
      members: [],
    });
    expect(readWebUiStatus().ownerPid).toBeNull();
  });

  it("never reports a dead member as live", async () => {
    const deadPid = await getDeadPid();
    writeState({
      owner: null,
      members: [
        { pid: process.pid, startedAt: 1, cwd: "/a", mode: "tui", ops: [] },
        { pid: deadPid, startedAt: 1, cwd: "/b", mode: "tui", ops: [] },
      ],
    });
    const members = readMembers();
    expect(members.map((m) => m.pid)).toEqual([process.pid]);
  });
});

describe("readWebUiPasswordHash", () => {
  function writePasswordSetting(v: unknown): void {
    writeRaw(
      settingsPath(),
      JSON.stringify({ little_coder: { web_ui_password_hash: v } }),
    );
  }

  it("is null when the settings file is missing", () => {
    expect(readWebUiPasswordHash()).toBeNull();
  });

  it("returns invalid stored values AS-IS (the server owns validation + fail-closed)", () => {
    for (const bad of [
      "", // empty string
      "abc", // too short
      "g".repeat(64), // not hex
      createHash("sha256").update("x").digest("hex").toUpperCase(), // wrong case
      42, // non-string (present-but-garbage must NOT read as absent)
      1234, // non-string
      { hex: "abc" }, // wrong shape
    ]) {
      writePasswordSetting(bad);
      // A malformed stored value is NOT treated as "no password set": the
      // reader passes it through raw and the server's readPasswordHash
      // fails CLOSED. (round-6: normalizing invalid → null here made the
      // fail-closed contract dead code in production.)
      expect(readWebUiPasswordHash(), JSON.stringify(bad)).toStrictEqual(bad);
    }
    // A key present with an explicit null value still reads as unset.
    writePasswordSetting(null);
    expect(readWebUiPasswordHash()).toBeNull();
  });

  it("returns the 64-hex value when it is a valid sha256 hex string", () => {
    const hash = createHash("sha256").update("s3cret-9x").digest("hex");
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    writePasswordSetting(hash);
    expect(readWebUiPasswordHash()).toBe(hash);
    // A valid hash alongside other namespace keys still reads back.
    writeRaw(
      settingsPath(),
      JSON.stringify({
        little_coder: { web_ui: true, web_ui_password_hash: hash },
      }),
    );
    expect(readWebUiPasswordHash()).toBe(hash);
  });
});

describe("member upsert / refresh / remove / reap", () => {
  it("registers, preserves startedAt on re-registration, refreshes, removes", async () => {
    const res = await registerMember({
      pid: process.pid,
      startedAt: 1000,
      cwd: "/proj",
      mode: "tui",
    });
    expect(res).toEqual({ ok: true });
    let member = readMembers().find((m) => m.pid === process.pid);
    expect(member?.startedAt).toBe(1000);
    expect(member?.cwd).toBe("/proj");
    expect(member?.mode).toBe("tui");
    expect(member?.ops).toEqual([]);

    // A session switch re-registers with a NEW startedAt — it must NOT change
    // the tie-break key, but display fields refresh.
    await registerMember({
      pid: process.pid,
      startedAt: 9999,
      cwd: "/proj",
      mode: "tui",
      sessionFile: "/s/1.jsonl",
    });
    member = readMembers().find((m) => m.pid === process.pid);
    expect(member?.startedAt).toBe(1000);
    expect(member?.sessionFile).toBe("/s/1.jsonl");

    const refresh = await refreshMember(process.pid, {
      sessionFile: "/s/2.jsonl",
      sessionName: "renamed",
    });
    expect(refresh).toEqual({ ok: true, found: true });
    member = readMembers().find((m) => m.pid === process.pid);
    expect(member?.sessionFile).toBe("/s/2.jsonl");
    expect(member?.sessionName).toBe("renamed");
    expect(member?.startedAt).toBe(1000);

    const remove = await removeMember(process.pid);
    expect(remove).toEqual({ ok: true });
    expect(readMembers()).toEqual([]);
  });

  it("refreshMember is a no-op for an unregistered pid (no write)", async () => {
    const res = await refreshMember(process.pid, { sessionFile: "/x.jsonl" });
    expect(res).toEqual({ ok: true, found: false });
    expect(existsSync(webUiStatePath())).toBe(false);
  });

  it("reaps dead members under the lock on register", async () => {
    const deadPid = await getDeadPid();
    writeState({
      owner: null,
      members: [
        { pid: deadPid, startedAt: 1, cwd: "/dead", mode: "tui", ops: [] },
        { pid: "bogus", startedAt: 1, cwd: "/x", mode: "tui" },
      ],
    });
    await registerMember({
      pid: process.pid,
      startedAt: 1,
      cwd: "/live",
      mode: "tui",
    });
    const members = readStateRaw().members as Array<{ pid: number }>;
    expect(members.map((m) => m.pid)).toEqual([process.pid]);
  });

  it("rejects invalid fields without writing", async () => {
    const bad = await registerMember({
      pid: -3,
      startedAt: 1,
      cwd: "/x",
    } as never);
    expect(bad.ok).toBe(false);
    const badCwd = await registerMember({
      pid: process.pid,
      startedAt: 1,
      cwd: 42 as never,
    });
    expect(badCwd.ok).toBe(false);
    expect(existsSync(webUiStatePath())).toBe(false);
  });

  it("sanitizeMemberFields: webChildId kept only as a positive integer", async () => {
    await registerMember({
      pid: process.pid,
      startedAt: 1,
      cwd: "/a",
      mode: "web-rpc",
      webChildId: 3,
    });
    expect(readMembers().find((m) => m.pid === process.pid)?.webChildId).toBe(
      3,
    );

    // string → dropped
    process.env.PI_CODING_AGENT_DIR = mkTmp("agent-wcid-str");
    await registerMember({
      pid: process.pid,
      startedAt: 1,
      cwd: "/a",
      mode: "web-rpc",
      webChildId: "3" as never,
    });
    expect(
      readMembers().find((m) => m.pid === process.pid)?.webChildId,
    ).toBeUndefined();

    // negative → dropped (missing is dropped by construction)
    process.env.PI_CODING_AGENT_DIR = mkTmp("agent-wcid-neg");
    await registerMember({
      pid: process.pid,
      startedAt: 1,
      cwd: "/a",
      mode: "web-rpc",
      webChildId: -2,
    });
    expect(
      readMembers().find((m) => m.pid === process.pid)?.webChildId,
    ).toBeUndefined();
  });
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

describe("version-skew write refusal (A3)", () => {
  it("refuses to write a v:2 file — file left byte-identical, state intact", async () => {
    writeState({
      v: 2,
      owner: { pid: process.pid, startedAt: 1, claimedAt: "t" },
      members: [
        { pid: process.pid, startedAt: 1, cwd: "/a", mode: "tui", ops: [] },
      ],
    });
    const before = readFileSync(webUiStatePath(), "utf-8");
    const res = await registerMember({
      pid: process.pid,
      startedAt: 1,
      cwd: "/x",
      mode: "tui",
    });
    expect(res.ok).toBe(false);
    expect(res.error).toContain("version 2");
    expect(res.error).toContain("refusing to write");
    // Byte-identical: owner + members intact, newer schema untouched.
    expect(readFileSync(webUiStatePath(), "utf-8")).toBe(before);
    const st = JSON.parse(readFileSync(webUiStatePath(), "utf-8"));
    expect(st.v).toBe(2);
    expect(st.owner.pid).toBe(process.pid);
    expect(st.members).toHaveLength(1);
  });

  it('refuses a STRING version (v: "2") — file left byte-identical', async () => {
    writeState({
      v: "2",
      owner: { pid: process.pid, startedAt: 1, claimedAt: "t" },
      members: [
        { pid: process.pid, startedAt: 1, cwd: "/a", mode: "tui", ops: [] },
      ],
    });
    const before = readFileSync(webUiStatePath(), "utf-8");
    const res = await registerMember({
      pid: process.pid,
      startedAt: 1,
      cwd: "/x",
      mode: "tui",
    });
    expect(res.ok).toBe(false);
    expect(res.error).toContain('version "2"');
    expect(res.error).toContain("refusing to write");
    // Byte-identical: the guard refuses before normalizeState can wipe it.
    expect(readFileSync(webUiStatePath(), "utf-8")).toBe(before);
    const st = JSON.parse(readFileSync(webUiStatePath(), "utf-8"));
    expect(st.v).toBe("2");
    expect(st.owner.pid).toBe(process.pid);
    expect(st.members).toHaveLength(1);
  });
});

describe("queueOp / popMyOps", () => {
  it("queues for a live member and pops only my own ops", async () => {
    const other = await startSleeper();
    await registerMember({
      pid: process.pid,
      startedAt: 1,
      cwd: "/me",
      mode: "tui",
    });
    await registerMember({
      pid: other,
      startedAt: 1,
      cwd: "/other",
      mode: "tui",
    });

    const q1 = await queueOp(process.pid, {
      op: "send",
      text: "hello",
      deliverAs: "steer",
    });
    expect(q1).toEqual({ ok: true });
    const q2 = await queueOp(process.pid, { op: "compact" });
    expect(q2).toEqual({ ok: true });
    // The other member's ops must stay untouched by my pop.
    writeState({
      owner: null,
      members: readStateRaw().members,
    });

    const popped = await popMyOps(process.pid);
    expect(popped.ok).toBe(true);
    expect(popped.ops).toHaveLength(2);
    expect(popped.ops[0]).toMatchObject({ op: "send", text: "hello" });
    expect(typeof popped.ops[0].id).toBe("string");
    expect(popped.ops[1]).toMatchObject({ op: "compact" });

    // Second pop: empty (fast path, no lock needed).
    const empty = await popMyOps(process.pid);
    expect(empty).toEqual({ ok: true, ops: [] });
  });

  it("returns [] when the file is missing or I have no ops (no write)", async () => {
    const res = await popMyOps(process.pid);
    expect(res).toEqual({ ok: true, ops: [] });
    expect(existsSync(webUiStatePath())).toBe(false);
  });

  it("refuses to queue for a dead or absent member (no write)", async () => {
    const deadPid = await getDeadPid();
    const res = await queueOp(deadPid, { op: "send", text: "x" });
    expect(res.ok).toBe(false);
    expect(existsSync(webUiStatePath())).toBe(false);
    const absent = await queueOp(process.pid, { op: "send", text: "x" });
    expect(absent.ok).toBe(false);
    expect(existsSync(webUiStatePath())).toBe(false);
  });

  it("caps the ops queue at 100 and strips unknown op fields", async () => {
    await registerMember({
      pid: process.pid,
      startedAt: 1,
      cwd: "/me",
      mode: "tui",
    });
    const q0 = await queueOp(process.pid, {
      op: "send",
      text: "x",
      forceLiteral: true,
    } as never);
    expect(q0).toEqual({ ok: true });
    for (let i = 1; i < 100; i++) {
      const q = await queueOp(process.pid, { op: "compact" });
      expect(q).toEqual({ ok: true });
    }
    // 101st op: refused, no write.
    const full = await queueOp(process.pid, { op: "compact" });
    expect(full).toEqual({ ok: false, error: "ops queue full" });
    const popped = await popMyOps(process.pid);
    expect(popped.ok).toBe(true);
    expect(popped.ops).toHaveLength(100);
    expect(popped.ops[0]).toMatchObject({ op: "send", text: "x" });
    // Client-supplied junk must not be persisted.
    expect(popped.ops[0]).not.toHaveProperty("forceLiteral");
  });

  it("refuses a malformed op", async () => {
    await registerMember({
      pid: process.pid,
      startedAt: 1,
      cwd: "/me",
      mode: "tui",
    });
    const res = await queueOp(process.pid, { op: 5 } as never);
    expect(res.ok).toBe(false);
  });

  it("refuses oversized text before it touches the state file", async () => {
    await registerMember({
      pid: process.pid,
      startedAt: 1,
      cwd: "/me",
      mode: "tui",
    });
    const res = await queueOp(process.pid, {
      op: "send",
      text: "x".repeat(16 * 1024 + 1),
    });
    expect(res).toEqual({ ok: false, error: "text too large" });
    const popped = await popMyOps(process.pid);
    expect(popped.ok).toBe(true);
    expect(popped.ops).toHaveLength(0);
  });
});

describe("expandHome / isAllowedDir (spawn whitelist)", () => {
  it("expands ~ and ~/x; leaves absolute paths; resolves relatives", () => {
    expect(expandHome("~")).toBe(homedir());
    expect(expandHome("~/x/y")).toBe(join(homedir(), "x/y"));
    expect(expandHome("/abs/path")).toBe("/abs/path");
    expect(expandHome("")).toBe("");
    expect(expandHome("   ")).toBe("");
    expect(expandHome("rel/dir").endsWith("rel" + sep + "dir")).toBe(true);
  });

  it("allows exact and subpath matches, blocks sibling-prefix and outside", () => {
    const root = mkTmp("allow");
    const allowed = join(root, "a");
    const outside = join(root, "b");
    const sibling = join(root, "a-evil");
    const sub = join(allowed, "sub");
    mkdirSync(allowed);
    mkdirSync(outside);
    mkdirSync(sibling);
    mkdirSync(sub);

    expect(isAllowedDir(allowed, [allowed])).toBe(true);
    expect(isAllowedDir(sub, [allowed])).toBe(true);
    expect(isAllowedDir(sibling, [allowed])).toBe(false);
    expect(isAllowedDir(outside, [allowed])).toBe(false);
    expect(isAllowedDir(join(root, "nope"), [allowed])).toBe(false);
    expect(isAllowedDir(allowed, [])).toBe(false);
    expect(isAllowedDir("", [allowed])).toBe(false);
  });

  it("allows subpaths when the allowed dir is / (root)", () => {
    // Allowing / must allow every real subpath, not just / itself.
    expect(isAllowedDir("/home", ["/"])).toBe(true);
    expect(isAllowedDir("/etc", ["/"])).toBe(true);
  });

  it("rejects a nonexistent path (fail closed)", () => {
    expect(isAllowedDir("/nonexistent/little-coder-test-dir", ["/"])).toBe(
      false,
    );
  });

  it("rejects a path NOT under an allowed dir", () => {
    const root = mkTmp("outside");
    const allowed = join(root, "allowed");
    mkdirSync(allowed);
    const notUnder = join(root, "other");
    mkdirSync(notUnder);
    expect(isAllowedDir(notUnder, [allowed])).toBe(false);
  });

  it("expands ~ in both candidate and allowlist entries", () => {
    expect(isAllowedDir(homedir(), ["~"])).toBe(true);
    expect(isAllowedDir(join(homedir(), ".pi"), ["~"])).toBe(true);
  });

  it("closes the symlink escape (realpath on both sides)", () => {
    const root = mkTmp("sym");
    const allowed = join(root, "a");
    const outside = join(root, "b");
    const link = join(allowed, "link");
    mkdirSync(allowed);
    mkdirSync(outside);
    symlinkSync(outside, link);
    // Candidate INSIDE allowed via a symlink that targets outside → refuse.
    expect(isAllowedDir(link, [allowed])).toBe(false);
    // Candidate inside allowed via a symlink targeting inside → allow.
    const innerTarget = join(allowed, "real");
    const innerSub = join(innerTarget, "x");
    const innerLink = join(allowed, "inlink");
    mkdirSync(innerSub, { recursive: true });
    symlinkSync(innerTarget, innerLink);
    expect(isAllowedDir(join(innerLink, "x"), [allowed])).toBe(true);
    // Allowlist entry that is itself a symlink is resolved too.
    const linkAsAllow = join(root, "alink");
    symlinkSync(outside, linkAsAllow);
    expect(isAllowedDir(outside, [linkAsAllow])).toBe(true);
    expect(isAllowedDir(allowed, [linkAsAllow])).toBe(false);
  });
});

describe("sessionDirForCwd / listSessionsForCwd / readSessionName", () => {
  it("replicates pi's cwd encoding (strip one leading sep, map / \\ : to -)", () => {
    const agentDir = process.env.PI_CODING_AGENT_DIR!;
    if (sep === "/") {
      expect(sessionDirForCwd("/home/tom/projects/x", agentDir)).toBe(
        join(agentDir, "sessions", "--home-tom-projects-x--"),
      );
      expect(sessionDirForCwd("/x", agentDir)).toBe(
        join(agentDir, "sessions", "--x--"),
      );
      // Root edge: "//a" resolves to "/a" → "--a--"
      expect(sessionDirForCwd("//a/b", agentDir)).toBe(
        join(agentDir, "sessions", "--a-b--"),
      );
    } else {
      // Windows: drive colon is mapped too.
      expect(sessionDirForCwd("C:/x/y", agentDir)).toBe(
        join(agentDir, "sessions", "--C-x-y--"),
      );
    }
  });

  it("lists a member's own cwd sessions newest-first, with names", () => {
    const agentDir = process.env.PI_CODING_AGENT_DIR!;
    const cwd1 = join(mkTmp("cwd1"), "proj");
    const cwd2 = join(mkTmp("cwd2"), "proj");
    mkdirSync(cwd1);
    mkdirSync(cwd2);
    const dir1 = sessionDirForCwd(cwd1, agentDir);
    const dir2 = sessionDirForCwd(cwd2, agentDir);
    mkdirSync(dir1, { recursive: true });
    mkdirSync(dir2, { recursive: true });
    const fA = join(dir1, "2026-01-01T00-00-00_001.jsonl");
    const fB = join(dir1, "2026-02-02T00-00-00_002.jsonl");
    const fC = join(dir2, "2026-03-03T00-00-00_003.jsonl");
    const header = JSON.stringify({
      type: "session",
      version: 3,
      id: "s1",
      timestamp: "t",
      cwd: cwd1,
    });
    const info = JSON.stringify({
      type: "session_info",
      id: "i1",
      parentId: "s1",
      timestamp: "t2",
      name: "my session",
    });
    writeFileSync(fA, `${header}\n${info}\n`);
    writeFileSync(fB, `${header}\n`);
    writeFileSync(fC, `${header}\n`);
    // Distinct mtimes: fB newest, fA oldest.
    utimesSync(fA, new Date(1_700_000_000_000), new Date(1_700_000_000_000));
    utimesSync(fB, new Date(1_800_000_000_000), new Date(1_800_000_000_000));
    utimesSync(fC, new Date(1_750_000_000_000), new Date(1_750_000_000_000));

    const list = listSessionsForCwd(cwd1, { agentDir });
    expect(list.map((s) => s.path)).toEqual([fB, fA]);
    expect(list[1].name).toBe("my session");
    expect(list[0].name).toBeNull();

    // cwd2's sessions must NOT leak into cwd1's picker.
    const list2 = listSessionsForCwd(cwd2, { agentDir });
    expect(list2.map((s) => s.path)).toEqual([fC]);
  });

  it("returns [] for a missing dir", () => {
    expect(
      listSessionsForCwd(join(mkTmp("missing"), "x"), {
        agentDir: process.env.PI_CODING_AGENT_DIR!,
      }),
    ).toEqual([]);
  });

  it("caps the list at the SESSIONS_LIST_MAX NEWEST session files", () => {
    expect(SESSIONS_LIST_MAX).toBe(100);
    const agentDir = process.env.PI_CODING_AGENT_DIR!;
    const dir = sessionDirForCwd("/proj-capped", agentDir);
    mkdirSync(dir, { recursive: true });
    const total = SESSIONS_LIST_MAX + 5;
    const paths: string[] = [];
    for (let i = 0; i < total; i++) {
      const p = join(dir, `s${String(i).padStart(3, "0")}.jsonl`);
      writeFileSync(
        p,
        `${JSON.stringify({ type: "session_info", id: String(i), name: `n${i}` })}\n`,
      );
      // Staggered mtimes: index 0 oldest, index total-1 newest.
      const t = new Date(1_700_000_000_000 + i * 1_000);
      utimesSync(p, t, t);
      paths.push(p);
    }
    const list = listSessionsForCwd("/proj-capped", { agentDir });
    expect(list).toHaveLength(SESSIONS_LIST_MAX);
    // The 100 NEWEST: first = newest, last = the oldest that still fits.
    expect(list[0].path).toBe(paths[total - 1]);
    expect(list[SESSIONS_LIST_MAX - 1].path).toBe(
      paths[total - SESSIONS_LIST_MAX],
    );
  });

  it("readSessionName: recovers the latest name; bounded for big files", () => {
    const root = mkTmp("name");
    const p = join(root, "s.jsonl");
    writeFileSync(
      p,
      `${JSON.stringify({ type: "session_info", id: "1", name: "old" })}\n` +
        `${JSON.stringify({ type: "session_info", id: "2", name: "new" })}\n`,
    );
    expect(readSessionName(p)).toBe("new");

    const none = join(root, "none.jsonl");
    writeFileSync(none, `${JSON.stringify({ type: "user", id: "1" })}\n`);
    expect(readSessionName(none)).toBeNull();

    // A name far beyond the bounded tail window → null (documented
    // heuristic), and never throws.
    const big = join(root, "big.jsonl");
    const padding = JSON.stringify({
      type: "assistant",
      id: "p",
      pad: "x".repeat(300_000),
    });
    writeFileSync(
      big,
      `${JSON.stringify({ type: "session_info", id: "1", name: "buried" })}\n` +
        `${padding}\n`,
    );
    expect(readSessionName(big)).toBeNull();
    expect(readSessionName(join(root, "missing.jsonl"))).toBeNull();
  });
});
