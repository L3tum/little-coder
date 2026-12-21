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
import { resolveAgentDir, stampGlobalSettings } from "./launcher-internal.mjs";

const LABEL = "little-coder-test";

function readJsonFile(path) {
  return JSON.parse(readFileSync(path, "utf-8"));
}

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
