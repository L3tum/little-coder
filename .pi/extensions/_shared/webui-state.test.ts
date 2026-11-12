/**
 * Facade integration tests for webui-state.mjs (the post-split thin
 * facade): the facade-local API — port resolution (getWebUiPort /
 * getWebUiUrl) and /web-ui status (readWebUiSetting / readWebUiStatus).
 *
 * The per-module suites live next to their submodules (the split of the
 * former monolithic webui-state.test.ts — same tests, moved; behavior
 * unchanged):
 *
 *   webui-state-core.test.ts — state file (path, schema, version-skew guard)
 *   webui-owner.test.ts      — owner election (claim / assert / release /
 *                              force-release + renewal cadence)
 *   webui-members.test.ts    — member entries + ops queue (+ member-side
 *                              instance-token delivery rules)
 *   webui-sessions.test.ts   — session-file listing/scanning
 *   webui-dir-policy.test.ts — spawn whitelist / dir allowlist
 *   webui-password.test.ts   — password hash readers + credential records
 */
import { describe, expect, it, vi } from "vitest";
import {
  WEBUI_PORT,
  getWebUiPort,
  getWebUiUrl,
  readMembers,
  readWebUiSetting,
  readWebUiStatus,
} from "./webui-state.mjs";
import {
  installWebUiStateTestHooks,
  getDeadPid,
  mkTmp,
  settingsPath,
  writeRaw,
  writeState,
} from "./webui-state-test-helpers.ts";

installWebUiStateTestHooks();

/** Alias kept local so the remote-mirror test reads naturally. */
const mkTmpForRemote = (name?: string) => mkTmp(name ?? "agent-remote");

describe("getWebUiPort / getWebUiUrl (port override)", () => {
  it("defaults to WEBUI_PORT (15151) when env and settings are absent", () => {
    expect(getWebUiPort()).toBe(15151);
    expect(getWebUiUrl()).toBe(`http://127.0.0.1:${WEBUI_PORT}`);
  });

  it("settings override (little_coder.web_ui_port) wins over the default", () => {
    writeRaw(
      settingsPath(),
      JSON.stringify({ little_coder: { web_ui_port: 4000 } }),
    );
    expect(getWebUiPort()).toBe(4000);
    expect(getWebUiUrl()).toBe("http://127.0.0.1:4000");
  });

  it("env WEBUI_PORT wins over settings", () => {
    process.env.WEBUI_PORT = "5000";
    writeRaw(
      settingsPath(),
      JSON.stringify({ little_coder: { web_ui_port: 4000 } }),
    );
    expect(getWebUiPort()).toBe(5000);
  });

  // Runs BEFORE any other test that leaves an invalid env value behind: the
  // env warn latch is per-process, so this must observe the first warn.
  it("warns ONCE across repeated calls on an invalid env port, falling through to settings", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      writeRaw(
        settingsPath(),
        JSON.stringify({ little_coder: { web_ui_port: 4000 } }),
      );
      for (const bad of ["abc", "-1", "70000", "12.5"]) {
        process.env.WEBUI_PORT = bad;
        // Every invalid env value silently falls through to settings.
        expect(getWebUiPort(), bad).toBe(4000);
      }
      // One-time: env is still invalid, no further warns.
      expect(getWebUiPort()).toBe(4000);
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  it("falls through to the default when the env port is invalid and settings is absent", () => {
    process.env.WEBUI_PORT = "99999"; // latch already tripped above: silent
    expect(getWebUiPort()).toBe(WEBUI_PORT);
  });

  it("treats 0 (ephemeral) as a valid env port", () => {
    process.env.WEBUI_PORT = "0";
    expect(getWebUiPort()).toBe(0);
  });
});

describe("readWebUiSetting / readWebUiStatus", () => {
  it("defaults to disabled when the settings file is missing", () => {
    expect(readWebUiSetting()).toBe(false);
    expect(readWebUiStatus()).toEqual({
      enabled: false,
      ownerPid: null,
      url: `http://127.0.0.1:${WEBUI_PORT}`,
      remote: false,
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

  it("remote mirrors the bind host policy: well-formed record → true, absent/malformed → false", () => {
    const recB = {
      v: 2,
      salt: "b".repeat(64),
      iter: 100_000,
      hash: "a".repeat(64),
    };
    const recC = {
      v: 2,
      salt: "c".repeat(64),
      iter: 100_000,
      hash: "a".repeat(64),
    };
    // A fresh agent dir per case: the cached password reader keys on the
    // settings path, so no stale entry can leak between these writes.
    for (const ns of [
      {},
      { web_ui_password_hash: recB }, // well-formed → remote
      { web_ui_password_hash: "abc" }, // malformed → fail-closed, loopback
      { web_ui_password_hash: recC }, // set again → remote
      { web_ui_password_hash: null }, // cleared (null) → loopback
    ]) {
      process.env.PI_CODING_AGENT_DIR = mkTmpForRemote();
      writeRaw(settingsPath(), JSON.stringify({ little_coder: ns }));
      const { remote, url } = readWebUiStatus();
      expect(url).toBe(`http://127.0.0.1:${WEBUI_PORT}`);
      expect(remote).toBe(
        ns.web_ui_password_hash === recB || ns.web_ui_password_hash === recC,
      );
    }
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
