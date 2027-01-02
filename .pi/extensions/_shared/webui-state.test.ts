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
  getWebUiAllowedOrigins,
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

  it("uses the persisted actual bind for URLs and status, never configured port 0", () => {
    process.env.WEBUI_PORT = "0";
    writeState({
      owner: {
        pid: process.pid,
        startedAt: 1,
        claimedAt: "t",
        host: "127.0.0.1",
        port: 34567,
      },
      members: [],
    });
    expect(getWebUiUrl()).toBe("http://127.0.0.1:34567");
    expect(readWebUiStatus()).toMatchObject({
      ownerPid: process.pid,
      url: "http://127.0.0.1:34567",
      remote: false,
    });

    writeState({
      owner: {
        pid: process.pid,
        startedAt: 1,
        claimedAt: "t",
        host: "0.0.0.0",
        port: 34568,
      },
      members: [],
    });
    expect(getWebUiUrl()).toBe("http://127.0.0.1:34568");
    expect(readWebUiStatus().remote).toBe(true);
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

describe("getWebUiAllowedOrigins (non-loopback origin allowlist)", () => {
  // Precedence + GLOBAL-scope-only + never-throws mirror getWebUiPort.
  // NOTE on the per-process warn latch: the warn-once test below runs
  // BEFORE any other test here leaves an INVALID value behind (it asserts
  // the first warn of each source) — same ordering rule as the
  // getWebUiPort suite above.

  it("returns [] when env and settings are both absent", () => {
    expect(getWebUiAllowedOrigins()).toEqual([]);
  });

  it("settings array form is honored; the env var wins over settings (no merge)", () => {
    writeRaw(
      settingsPath(),
      JSON.stringify({
        little_coder: {
          web_ui_allowed_origins: [
            "http://lan.example:8080",
            "https://vpn.example",
          ],
        },
      }),
    );
    expect(getWebUiAllowedOrigins()).toEqual([
      "http://lan.example:8080",
      "https://vpn.example",
    ]);
    process.env.WEBUI_ALLOWED_ORIGINS = "http://env.example:9000";
    expect(getWebUiAllowedOrigins()).toEqual(["http://env.example:9000"]);
  });

  it("comma-separated entries parse from BOTH sources; blanks drop and duplicates collapse", () => {
    process.env.WEBUI_ALLOWED_ORIGINS =
      " http://a.example:1 ,, http://b.example:2 ,http://a.example:1";
    expect(getWebUiAllowedOrigins()).toEqual([
      "http://a.example:1",
      "http://b.example:2",
    ]);
    delete process.env.WEBUI_ALLOWED_ORIGINS;
    writeRaw(
      settingsPath(),
      JSON.stringify({
        little_coder: {
          web_ui_allowed_origins: "http://a.example, https://b.example:8443",
        },
      }),
    );
    expect(getWebUiAllowedOrigins()).toEqual([
      "http://a.example",
      "https://b.example:8443",
    ]);
  });

  it("entries are trimmed + lowercased + one trailing slash repaired (paste-repair, never widening)", () => {
    process.env.WEBUI_ALLOWED_ORIGINS = " HTTP://LAN.Example:8080/ ";
    expect(getWebUiAllowedOrigins()).toEqual(["http://lan.example:8080"]);
  });

  it("warns ONCE per source on invalid entries (per-process latch, like getWebUiPort)", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      // env source: a bare host (no scheme) is invalid; repeated reads
      // must not spam.
      process.env.WEBUI_ALLOWED_ORIGINS = "lan.example:8080";
      expect(getWebUiAllowedOrigins()).toEqual([]);
      expect(getWebUiAllowedOrigins()).toEqual([]);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0][0])).toMatch(
        /ignoring invalid web-UI allowed-origin entry/,
      );
      // settings source: its OWN latch (a second, distinct warn — and the
      // mixed array proves invalid ENTRIES drop while valid survivors
      // remain, in order).
      delete process.env.WEBUI_ALLOWED_ORIGINS;
      writeRaw(
        settingsPath(),
        JSON.stringify({
          little_coder: {
            web_ui_allowed_origins: [
              "http://ok.example",
              "*",
              42,
              "http://ok.example/path",
            ],
          },
        }),
      );
      expect(getWebUiAllowedOrigins()).toEqual(["http://ok.example"]);
      expect(getWebUiAllowedOrigins()).toEqual(["http://ok.example"]);
      expect(warn).toHaveBeenCalledTimes(2);
    } finally {
      warn.mockRestore();
    }
  });

  it("REJECTS anything that would widen an entry: bare host, wildcard, path/query/userinfo, non-http(s) scheme", () => {
    // The trust model is EXACT origin equality in the server's gate — a
    // stored entry that does not normalize to a plain http(s) origin must
    // be DROPPED (with the warn), never silently accepted.
    const bad = [
      "lan.example:8080", // bare host:port (no scheme)
      "lan.example", // bare host
      "*", // wildcard
      "http://lan.example/admin", // path
      "http://lan.example:8080?x=1", // query
      "http://u@lan.example:8080", // userinfo
      "https://*", // wildcard host
      "javascript:alert(1)", // non-http scheme
      "http:/lan.example", // malformed slashes
      "http:///lan.example", // empty host
    ];
    for (const entry of bad) {
      process.env.WEBUI_ALLOWED_ORIGINS = entry;
      expect(getWebUiAllowedOrigins(), entry).toEqual([]);
    }
    // Array form: invalid entries drop, VALID survivors remain, in order.
    delete process.env.WEBUI_ALLOWED_ORIGINS;
    writeRaw(
      settingsPath(),
      JSON.stringify({
        little_coder: {
          web_ui_allowed_origins: [
            "http://keep.example:1", // survivor
            "*", // dropped
            "keep2.example", // dropped (bare host)
            "http://drop.example/path", // dropped (path)
            "https://keep2.example", // survivor
          ],
        },
      }),
    );
    expect(getWebUiAllowedOrigins()).toEqual([
      "http://keep.example:1",
      "https://keep2.example",
    ]);
  });

  it("a BLANK env defers to settings; an all-invalid env list yields [] and shadows settings (fail closed)", () => {
    writeRaw(
      settingsPath(),
      JSON.stringify({
        little_coder: { web_ui_allowed_origins: ["http://lan.example:8080"] },
      }),
    );
    // A blank env value says NOTHING (same semantics as an unset port
    // env) → the settings entry still resolves.
    process.env.WEBUI_ALLOWED_ORIGINS = "   ";
    expect(getWebUiAllowedOrigins()).toEqual(["http://lan.example:8080"]);
    // A PRESENT-but-invalid env entry parses to [] (NOT null): the env
    // source DID speak → settings is not consulted. Deny is the safe
    // direction for a misconfigured allowlist.
    process.env.WEBUI_ALLOWED_ORIGINS = "not-an-origin";
    expect(getWebUiAllowedOrigins()).toEqual([]);
  });

  it("an explicit empty-array settings is honored as []; unexpected types say nothing", () => {
    writeRaw(
      settingsPath(),
      JSON.stringify({ little_coder: { web_ui_allowed_origins: [] } }),
    );
    expect(getWebUiAllowedOrigins()).toEqual([]); // deliberate "nothing allowed"
    writeRaw(
      settingsPath(),
      JSON.stringify({
        little_coder: { web_ui_allowed_origins: { host: "lan.example" } },
      }),
    );
    expect(getWebUiAllowedOrigins()).toEqual([]); // object form → says nothing
    writeRaw(
      settingsPath(),
      JSON.stringify({ little_coder: { web_ui_allowed_origins: 8080 } }),
    );
    expect(getWebUiAllowedOrigins()).toEqual([]); // number form → says nothing
  });
});
