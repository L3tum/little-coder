/**
 * Tests for webui-state-core.mjs (the little-coder-webui.json state file:
 * path, schema version, version-skew write refusal) — moved verbatim from
 * the former monolithic webui-state.test.ts (the split; behavior
 * unchanged).
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  WEBUI_PORT,
  WEBUI_STATE_FILE,
  readWebUiState,
  registerMember,
  webUiStatePath,
} from "./webui-state.mjs";
import {
  installWebUiStateTestHooks,
  readStateRaw,
  writeRaw,
  writeState,
} from "./webui-state-test-helpers.ts";

installWebUiStateTestHooks();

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

describe("machine-state repair", () => {
  it("repairs a truncated file while retaining its live owner and member", async () => {
    const now = Date.now();
    const doc = {
      v: 1,
      owner: {
        pid: process.pid,
        startedAt: now - 1000,
        claimedAt: new Date(now).toISOString(),
        renewedAt: now,
      },
      members: [
        {
          pid: process.pid,
          startedAt: now - 1000,
          cwd: "/before",
          sessionFile: null,
          sessionName: null,
          mode: "tui",
          ops: [],
        },
      ],
    };
    const raw = JSON.stringify(doc, null, 2);
    writeRaw(webUiStatePath(), raw.slice(0, -1));

    const res = await registerMember({
      pid: process.pid,
      startedAt: now,
      cwd: "/after",
      mode: "tui",
    });
    expect(res.ok).toBe(true);
    const saved = readStateRaw() as any;
    expect(saved.v).toBe(1);
    expect(saved.owner.pid).toBe(process.pid);
    expect(saved.members).toHaveLength(1);
    expect(saved.members[0].cwd).toBe("/after");
  });

  it("keeps refusing a malformed future-version document", async () => {
    const raw = '{"v":2, "owner": {';
    writeRaw(webUiStatePath(), raw);
    const res = await registerMember({
      pid: process.pid,
      startedAt: Date.now(),
      cwd: "/x",
      mode: "tui",
    });
    expect(res.ok).toBe(false);
    expect(res.error).toContain("version 2");
    expect(readFileSync(webUiStatePath(), "utf-8")).toBe(raw);
  });
});
