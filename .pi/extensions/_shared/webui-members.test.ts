/**
 * Tests for webui-members.mjs (fleet member entries + the owner→member ops
 * queue, incl. the member-side instance-token delivery rules) — moved
 * verbatim from the former monolithic webui-state.test.ts (the split;
 * behavior unchanged).
 */
import { describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import {
  registerMember,
  refreshMember,
  removeMember,
  readMembers,
  queueOp,
  popMyOps,
  webUiStatePath,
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

  it("subagent members: mode 'print' + subagent flag persist; merge keeps startedAt, foreign token replaces (finding 13)", async () => {
    // (a) A subagent registers with its REAL mode ("print") + the flag +
    // the grandparent pid: all three persist verbatim.
    await registerMember({
      pid: process.pid,
      startedAt: 1,
      cwd: "/me",
      mode: "print",
      subagent: true,
      parentPid: 4242,
      token: "mine",
    });
    let m = (readStateRaw().members as Array<Record<string, unknown>>)[0];
    expect(m.mode).toBe("print");
    expect(m.subagent).toBe(true);
    expect(m.parentPid).toBe(4242);

    // (b) Same-token re-registration (the 5 s tick) with identical fields
    // + subagent: the flag stays, startedAt is PRESERVED (tie-break never
    // changes mid-life).
    await registerMember({
      pid: process.pid,
      startedAt: 9_999,
      cwd: "/me",
      mode: "print",
      subagent: true,
      parentPid: 4242,
      token: "mine",
      sessionFile: "/s/2.jsonl",
    });
    m = (readStateRaw().members as Array<Record<string, unknown>>)[0];
    expect(m.startedAt).toBe(1);
    expect(m.subagent).toBe(true);
    expect(m.sessionFile).toBe("/s/2.jsonl");

    // (c) A NON-boolean subagent value ("yes") is dropped by sanitization.
    process.env.PI_CODING_AGENT_DIR = mkTmp("agent-subagent-str");
    await registerMember({
      pid: process.pid,
      startedAt: 1,
      cwd: "/me",
      mode: "print",
      subagent: "yes" as never,
    });
    m = (readStateRaw().members as Array<Record<string, unknown>>)[0];
    expect(m.subagent).toBeUndefined();

    // (d) FOREIGN-token re-registration at the same pid (recycled pid)
    // REPLACES the entry wholesale — the subagent flag does not leak over
    // from the dead instance.
    process.env.PI_CODING_AGENT_DIR = mkTmp("agent-subagent-foreign");
    await registerMember({
      pid: process.pid,
      startedAt: 1,
      cwd: "/old",
      mode: "print",
      subagent: true,
      parentPid: 4242,
      token: "dead-original",
    });
    await registerMember({
      pid: process.pid,
      startedAt: 5_000,
      cwd: "/new",
      mode: "tui",
      token: "recycled",
    });
    m = (readStateRaw().members as Array<Record<string, unknown>>)[0];
    expect(m.token).toBe("recycled");
    expect(m.subagent).toBeUndefined();
    expect(m.mode).toBe("tui");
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

describe("instance token (pid-recycling defense) — member side", () => {
  function memberOpsLen(): number {
    const members = readStateRaw().members as Array<{ ops?: unknown[] }>;
    return Array.isArray(members[0]?.ops) ? members[0].ops!.length : -1;
  }

  it("queueOp: correct token delivered, wrong token / missing token refused (no write)", async () => {
    await registerMember({
      pid: process.pid,
      startedAt: 1,
      cwd: "/me",
      mode: "tui",
      token: "tok-A",
    });
    expect(
      (readStateRaw().members as Array<Record<string, unknown>>)[0].token,
    ).toBe("tok-A");
    // Correct token → delivered.
    expect(
      await queueOp(process.pid, { op: "compact" }, { token: "tok-A" }),
    ).toEqual({ ok: true });
    expect(memberOpsLen()).toBe(1);
    // Wrong token → refused, no write.
    expect(
      await queueOp(process.pid, { op: "abort" }, { token: "tok-B" }),
    ).toEqual({ ok: false, error: "member token mismatch" });
    // Missing token against a token-bearing entry → refused, no write.
    expect(await queueOp(process.pid, { op: "abort" })).toEqual({
      ok: false,
      error: "member token mismatch",
    });
    expect(memberOpsLen()).toBe(1);
  });

  it("queueOp: legacy token-less member accepts only a MISSING token", async () => {
    await registerMember({
      pid: process.pid,
      startedAt: 1,
      cwd: "/me",
      mode: "tui",
    });
    // Legacy entry (no token) + undefined token → delivered.
    expect(await queueOp(process.pid, { op: "compact" })).toEqual({
      ok: true,
    });
    // Legacy entry + any concrete token → refused (no write).
    expect(
      await queueOp(process.pid, { op: "abort" }, { token: "tok-B" }),
    ).toEqual({ ok: false, error: "member token mismatch" });
    expect(memberOpsLen()).toBe(1);
  });

  it("popMyOps: own entry (pid + token match) consumes; foreign token at my pid (recycled pid) does NOT", async () => {
    // Own entry: register with my token, queue under it, pop under it.
    await registerMember({
      pid: process.pid,
      startedAt: 1,
      cwd: "/me",
      mode: "tui",
      token: "mine",
    });
    expect(
      await queueOp(process.pid, { op: "compact" }, { token: "mine" }),
    ).toEqual({ ok: true });
    const own = await popMyOps(process.pid, "mine");
    expect(own).toMatchObject({ ok: true, ops: [{ op: "compact" }] });
    expect(memberOpsLen()).toBe(0);

    // Recycled-pid scenario: the file says my pid owns an entry carrying a
    // FOREIGN token (the original process that queued these ops is gone —
    // only a recycled pid explains the same live pid + different token).
    // A fresh process (token "fresh") must NOT consume that entry's ops.
    writeState({
      owner: null,
      members: [
        {
          pid: process.pid,
          startedAt: 1,
          cwd: "/me",
          mode: "tui",
          token: "dead-original",
          ops: [{ id: "stale-1", op: "send", text: "x" }],
        },
      ],
    });
    const blocked = await popMyOps(process.pid, "fresh");
    expect(blocked).toEqual({ ok: true, ops: [] });
    // The foreign entry's stale ops are untouched (no write happened).
    expect(memberOpsLen()).toBe(1);
    // ...but MY registration under my own token takes the entry over and
    // drops the stale ops (see the re-registration test below).
  });

  it("popMyOps: legacy token-less entry is consumed with a MISSING token only", async () => {
    writeState({
      owner: null,
      members: [
        {
          pid: process.pid,
          startedAt: 1,
          cwd: "/me",
          mode: "tui",
          ops: [{ id: "stale-1", op: "compact" }],
        },
      ],
    });
    // Missing token matches the legacy entry.
    const legacy = await popMyOps(process.pid);
    expect(legacy).toMatchObject({ ok: true, ops: [{ op: "compact" }] });
    // A concrete token does NOT match the legacy entry (no write).
    writeState({
      owner: null,
      members: [
        {
          pid: process.pid,
          startedAt: 1,
          cwd: "/me",
          mode: "tui",
          ops: [{ id: "stale-2", op: "compact" }],
        },
      ],
    });
    const mismatched = await popMyOps(process.pid, "tok-B");
    expect(mismatched).toEqual({ ok: true, ops: [] });
    expect(memberOpsLen()).toBe(1);
  });

  it("re-registration under a FOREIGN token at my pid REPLACES the entry wholesale (stale ops dropped, startedAt reset)", async () => {
    const deadStartedAt = 1;
    const mineStartedAt = 5_000;
    writeState({
      owner: null,
      members: [
        {
          pid: process.pid,
          startedAt: deadStartedAt,
          cwd: "/old-cwd",
          mode: "tui",
          token: "dead-original",
          sessionFile: "/old/session.jsonl",
          ops: [
            { id: "stale-1", op: "send", text: "x" },
            { id: "stale-2", op: "abort" },
          ],
        },
      ],
    });
    await registerMember({
      pid: process.pid,
      startedAt: mineStartedAt,
      cwd: "/new-cwd",
      mode: "tui",
      token: "mine",
      sessionFile: "/new/session.jsonl",
    });
    const m = (readStateRaw().members as Array<Record<string, unknown>>)[0];
    expect(m.token).toBe("mine");
    // Whole-entry replacement: the dead instance's startedAt (which would
    // let a recycled pid win the owner tie-break as "oldest") is reset to
    // mine, and its stale ops queue is dropped.
    expect(m.startedAt).toBe(mineStartedAt);
    expect(m.cwd).toBe("/new-cwd");
    expect(m.sessionFile).toBe("/new/session.jsonl");
    expect(m.ops).toEqual([]);
  });

  it("re-registration with the SAME token (session switch) preserves startedAt + ops; a legacy entry upgrades to my token", async () => {
    await registerMember({
      pid: process.pid,
      startedAt: 1,
      cwd: "/me",
      mode: "tui",
      token: "mine",
      sessionFile: "/a.jsonl",
    });
    expect(
      await queueOp(process.pid, { op: "compact" }, { token: "mine" }),
    ).toEqual({ ok: true });
    // Same token, new session file: refresh only, startedAt + ops kept.
    await registerMember({
      pid: process.pid,
      startedAt: 9_999,
      cwd: "/me",
      mode: "tui",
      token: "mine",
      sessionFile: "/b.jsonl",
    });
    let m = (readStateRaw().members as Array<Record<string, unknown>>)[0];
    expect(m.startedAt).toBe(1);
    expect(m.sessionFile).toBe("/b.jsonl");
    expect((m.ops as unknown[]).length).toBe(1);

    // Legacy entry (no token) picks up my token on re-registration.
    writeState({
      owner: null,
      members: [
        { pid: process.pid, startedAt: 2, cwd: "/me", mode: "tui", ops: [] },
      ],
    });
    await registerMember({
      pid: process.pid,
      startedAt: 2,
      cwd: "/me",
      mode: "tui",
      token: "mine",
    });
    m = (readStateRaw().members as Array<Record<string, unknown>>)[0];
    expect(m.token).toBe("mine");
    expect(m.startedAt).toBe(2);
  });
});
