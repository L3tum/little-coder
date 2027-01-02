// Unit tests for the extracted global-settings-stamp protocol in
// bin/launcher-internal.mjs (resolveAgentDir + stampGlobalSettings) — the
// function both launchers (bin/little-coder.mjs step 8 and
// bin/little-coder-bolt.mjs step 6) now call directly. These exercise the
// shared function in-process (no launcher spawn), so a regression in the
// stamp protocol (no-op guard, malformed-file refusal, footer.mode stamp)
// is caught without a full-launch round trip. The launcher-level stamp
// semantics are additionally covered end-to-end by bin/little-coder.test.mjs
// and bin/little-coder-bolt.test.mjs.

import { describe, it, expect, vi } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  statSync,
  writeFileSync,
  rmSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  bundledPackageArgs,
  resolveAgentDir,
  setPkgRoot,
  stampGlobalSettings,
} from "./launcher-internal.mjs";

const LABEL = "little-coder-test";

/** @param {string} path */
function readJsonFile(path) {
  return JSON.parse(readFileSync(path, "utf-8"));
}

describe("bundledPackageArgs: unresolvable package warning", () => {
  // A littleCoder.packages entry whose package.json cannot be read used to be
  // skipped SILENTLY — with the vendored planner now load-bearing through the
  // postinstall symlink at node_modules/@plannotator/pi-extension, a missing
  // planner must announce itself (a broken planner otherwise looks like a
  // working launch).
  it("warns once per package whose node_modules package.json is unreadable", () => {
    const tmp = mkdtempSync(join(tmpdir(), "lc-bundle-warn-"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      setPkgRoot(tmp);
      const args = bundledPackageArgs({
        littleCoder: { packages: ["@plannotator/pi-extension"] },
      });
      expect(args).toEqual([]); // still a skip, not a crash
      expect(warn.mock.calls.length).toBe(1);
      expect(warn.mock.calls[0][0]).toBe(
        "little-coder: bundled package @plannotator/pi-extension not found under node_modules — skipping (run npm install / postinstall?)",
      );

      // A package that IS installed with a pi manifest: no warning.
      warn.mockClear();
      const pkgDir = join(tmp, "node_modules", "ok-pkg");
      mkdirSync(pkgDir, { recursive: true });
      writeFileSync(
        join(pkgDir, "package.json"),
        JSON.stringify({ name: "ok-pkg", pi: { extensions: ["index.js"] } }),
      );
      writeFileSync(join(pkgDir, "index.js"), "export default {}");
      bundledPackageArgs({ littleCoder: { packages: ["ok-pkg"] } });
      expect(warn.mock.calls.length).toBe(0);

      // Installed but WITHOUT a pi manifest: silently not an extension
      // source (pre-existing contract — no warning).
      warn.mockClear();
      const noPi = join(tmp, "node_modules", "no-pi-pkg");
      mkdirSync(noPi, { recursive: true });
      writeFileSync(
        join(noPi, "package.json"),
        JSON.stringify({ name: "no-pi-pkg" }),
      );
      expect(
        bundledPackageArgs({ littleCoder: { packages: ["no-pi-pkg"] } }),
      ).toEqual([]);
      expect(warn.mock.calls.length).toBe(0);

      // Scoped entry with a CORRUPT (unreadable) package.json: warns too.
      warn.mockClear();
      const corrupt = join(tmp, "node_modules", "@scope", "bad-pkg");
      mkdirSync(corrupt, { recursive: true });
      writeFileSync(join(corrupt, "package.json"), "{ not json");
      bundledPackageArgs({ littleCoder: { packages: ["@scope/bad-pkg"] } });
      expect(warn.mock.calls.length).toBe(1);
      expect(warn.mock.calls[0][0]).toContain("@scope/bad-pkg not found");
    } finally {
      warn.mockRestore();
      setPkgRoot(null);
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("resolveAgentDir", () => {
  it("defaults to ~/.pi/agent when PI_CODING_AGENT_DIR is unset", () => {
    delete process.env.PI_CODING_AGENT_DIR;
    expect(resolveAgentDir()).toBe(join(homedir(), ".pi", "agent"));
  });

  it("honors an absolute PI_CODING_AGENT_DIR", () => {
    process.env.PI_CODING_AGENT_DIR = "/tmp/agent-absolute";
    try {
      expect(resolveAgentDir()).toBe("/tmp/agent-absolute");
    } finally {
      delete process.env.PI_CODING_AGENT_DIR;
    }
  });

  it("expands ~ and ~/... forms against the home dir", () => {
    process.env.PI_CODING_AGENT_DIR = "~";
    try {
      expect(resolveAgentDir()).toBe(homedir());
      process.env.PI_CODING_AGENT_DIR = "~/agent-tilde";
      expect(resolveAgentDir()).toBe(join(homedir(), "agent-tilde"));
    } finally {
      delete process.env.PI_CODING_AGENT_DIR;
    }
  });

  it("treats a blank PI_CODING_AGENT_DIR as unset", () => {
    process.env.PI_CODING_AGENT_DIR = "   ";
    try {
      expect(resolveAgentDir()).toBe(join(homedir(), ".pi", "agent"));
    } finally {
      delete process.env.PI_CODING_AGENT_DIR;
    }
  });
  it("uses the regular Pi agent directory for both runtimes and honors overrides", () => {
    const previous = process.env.PI_CODING_AGENT_DIR;
    try {
      delete process.env.PI_CODING_AGENT_DIR;
      expect(resolveAgentDir({ runtime: "node" })).toBe(
        join(homedir(), ".pi", "agent"),
      );
      expect(resolveAgentDir({ runtime: "bolt" })).toBe(
        join(homedir(), ".pi", "agent"),
      );

      process.env.PI_CODING_AGENT_DIR = "/tmp/explicitly-isolated-agent";
      expect(resolveAgentDir({ runtime: "node" })).toBe(
        "/tmp/explicitly-isolated-agent",
      );
      expect(resolveAgentDir({ runtime: "bolt" })).toBe(
        "/tmp/explicitly-isolated-agent",
      );
    } finally {
      if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previous;
    }
  });
});

describe("stampGlobalSettings", () => {
  it("creates the agent dir and stamps quietStartup + lastChangelogVersion + footer.mode", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "lc-stamp-"));
    try {
      const agentDir = join(tmp, "agent");
      await stampGlobalSettings({ agentDir, version: "1.10.0", label: LABEL });
      const settings = readJsonFile(join(agentDir, "settings.json"));
      expect(settings.quietStartup).toBe(true);
      expect(settings.lastChangelogVersion).toBe("1.10.0");
      const footerConfig = readJsonFile(
        join(agentDir, "extensions", "pi-better-openai.json"),
      );
      expect(footerConfig.footer?.mode).toBe("off");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("stamps only quietStartup when version is empty (unknown)", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "lc-stamp-"));
    try {
      const agentDir = join(tmp, "agent");
      await stampGlobalSettings({ agentDir, version: "", label: LABEL });
      const settings = readJsonFile(join(agentDir, "settings.json"));
      expect(settings.quietStartup).toBe(true);
      expect("lastChangelogVersion" in settings).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("preserves existing keys (idempotent merge, no clobber)", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "lc-stamp-"));
    try {
      const agentDir = join(tmp, "agent");
      const settingsPath = join(agentDir, "settings.json");
      mkdirSync(agentDir, { recursive: true });
      writeFileSync(
        settingsPath,
        JSON.stringify({ model: "local-model", quietStartup: false }),
      );
      await stampGlobalSettings({ agentDir, version: "1.10.0", label: LABEL });
      const settings = readJsonFile(settingsPath);
      expect(settings.model).toBe("local-model");
      expect(settings.quietStartup).toBe(true);
      expect(settings.lastChangelogVersion).toBe("1.10.0");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("is a no-op (no write, mtime untouched) when both stamps are current", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "lc-stamp-"));
    try {
      const agentDir = join(tmp, "agent");
      const settingsPath = join(agentDir, "settings.json");
      const footerPath = join(agentDir, "extensions", "pi-better-openai.json");
      mkdirSync(join(agentDir, "extensions"), { recursive: true });
      writeFileSync(
        settingsPath,
        JSON.stringify({ quietStartup: true, lastChangelogVersion: "1.10.0" }),
      );
      writeFileSync(footerPath, JSON.stringify({ footer: { mode: "off" } }));
      const settingsMtime = statSync(settingsPath).mtimeMs;
      const footerMtime = statSync(footerPath).mtimeMs;
      await stampGlobalSettings({ agentDir, version: "1.10.0", label: LABEL });
      expect(statSync(settingsPath).mtimeMs).toBe(settingsMtime);
      expect(statSync(footerPath).mtimeMs).toBe(footerMtime);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("REFUSES a malformed settings.json (never clobbers) and names the launcher label + full path", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "lc-stamp-"));
    try {
      const agentDir = join(tmp, "agent");
      const settingsPath = join(agentDir, "settings.json");
      mkdirSync(agentDir, { recursive: true });
      const corrupted = "{not json";
      writeFileSync(settingsPath, corrupted);
      const spy = vi.spyOn(console, "error").mockImplementation(() => {});
      let lines;
      try {
        await stampGlobalSettings({
          agentDir,
          version: "1.10.0",
          label: LABEL,
        });
        // Capture BEFORE mockRestore() — restore clears mock.calls.
        lines = spy.mock.calls.map((args) => args[0]).join("\n");
      } finally {
        spy.mockRestore();
      }
      // The corrupt file is left byte-identical (never clobbered).
      expect(readFileSync(settingsPath, "utf-8")).toBe(corrupted);
      // The refusal is logged under the launcher's own label, full path.
      expect(lines).toContain(`${LABEL}: ${settingsPath} — `);
      expect(lines).toContain("existing settings.json is malformed JSON");
      expect(lines).toContain("(file left untouched). Fix it manually.");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("REFUSES a non-object-root settings.json (never clobbers)", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "lc-stamp-"));
    try {
      const agentDir = join(tmp, "agent");
      const settingsPath = join(agentDir, "settings.json");
      mkdirSync(agentDir, { recursive: true });
      const arrayRoot = "[1,2,3]";
      writeFileSync(settingsPath, arrayRoot);
      const spy = vi.spyOn(console, "error").mockImplementation(() => {});
      let lines;
      try {
        await stampGlobalSettings({
          agentDir,
          version: "1.10.0",
          label: LABEL,
        });
        lines = spy.mock.calls.map((args) => args[0]).join("\n");
      } finally {
        spy.mockRestore();
      }
      expect(readFileSync(settingsPath, "utf-8")).toBe(arrayRoot);
      expect(lines).toContain(`${LABEL}: ${settingsPath} — `);
      expect(lines).toContain("is not a JSON object");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("REFUSES a malformed extensions/pi-better-openai.json (never clobbers)", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "lc-stamp-"));
    try {
      const agentDir = join(tmp, "agent");
      const extensionsDir = join(agentDir, "extensions");
      const footerPath = join(extensionsDir, "pi-better-openai.json");
      mkdirSync(extensionsDir, { recursive: true });
      const corrupted = '{"footer": {mode: bad';
      writeFileSync(footerPath, corrupted);
      const spy = vi.spyOn(console, "error").mockImplementation(() => {});
      let lines;
      try {
        await stampGlobalSettings({
          agentDir,
          version: "1.10.0",
          label: LABEL,
        });
        lines = spy.mock.calls.map((args) => args[0]).join("\n");
      } finally {
        spy.mockRestore();
      }
      expect(readFileSync(footerPath, "utf-8")).toBe(corrupted);
      expect(lines).toContain(`${LABEL}: ${footerPath} — `);
      expect(lines).toContain(
        "existing pi-better-openai.json is malformed JSON",
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("merges footer.mode into an existing footer object without dropping sibling keys", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "lc-stamp-"));
    try {
      const agentDir = join(tmp, "agent");
      const extensionsDir = join(agentDir, "extensions");
      const footerPath = join(extensionsDir, "pi-better-openai.json");
      mkdirSync(extensionsDir, { recursive: true });
      writeFileSync(
        footerPath,
        JSON.stringify({ footer: { mode: "on", height: 2 }, other: "keep" }),
      );
      await stampGlobalSettings({ agentDir, version: "1.10.0", label: LABEL });
      const doc = readJsonFile(footerPath);
      expect(doc.footer.mode).toBe("off");
      expect(doc.footer.height).toBe(2);
      expect(doc.other).toBe("keep");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("does not throw on a missing agent dir (creates it), and never throws on refusal", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "lc-stamp-"));
    try {
      const agentDir = join(tmp, "agent");
      expect(existsSync(agentDir)).toBe(false);
      // No agentDir on disk: created by the stamp.
      await stampGlobalSettings({ agentDir, version: "1.10.0", label: LABEL });
      expect(existsSync(join(agentDir, "settings.json"))).toBe(true);
      // Corrupt file → refusal is logged, NOT thrown.
      const settingsPath = join(agentDir, "settings.json");
      writeFileSync(settingsPath, "{broken");
      await stampGlobalSettings({ agentDir, version: "1.10.1", label: LABEL });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
