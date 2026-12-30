import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import skillInject from "./index.ts";

function makePi() {
  const commands = new Map<
    string,
    { handler: (args?: string, ctx?: any) => Promise<void> }
  >();
  const pi: any = {
    registerCommand: (name: string, definition: any) =>
      commands.set(name, definition),
    registerTool: () => {},
    on: () => {},
    sendUserMessage: vi.fn(),
  };
  return { pi, commands };
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("skill catalog freshness", () => {
  it("refreshes an edited user skill without losing the registered command", async () => {
    const dir = mkdtempSync(join(tmpdir(), "skill-refresh-test-"));
    const skillsDir = join(dir, "skills");
    mkdirSync(skillsDir, { recursive: true });
    const path = join(skillsDir, "refresh.md");
    const source = (body: string, name = "refresh-me") =>
      `---\nname: ${name}\ntype: knowledge\ntoken_cost: 100\n---\n${body}`;
    writeFileSync(path, source("OLD_BODY"));
    vi.stubEnv("LITTLE_CODER_USER_SKILLS_DIR", skillsDir);

    try {
      const { pi, commands } = makePi();
      skillInject(pi);
      const handler = commands.get("skill:refresh-me")!.handler;
      const ctx = { hasUI: false, ui: { notify: vi.fn() } };

      await handler("", ctx);
      expect(pi.sendUserMessage.mock.calls[0][0]).toContain("OLD_BODY");

      writeFileSync(path, source("NEW_BODY_WITH_A_DIFFERENT_SIZE"));
      await handler("", ctx);
      expect(pi.sendUserMessage.mock.calls[1][0]).toContain(
        "NEW_BODY_WITH_A_DIFFERENT_SIZE",
      );
      expect(pi.sendUserMessage.mock.calls[1][0]).not.toContain("OLD_BODY");

      writeFileSync(join(skillsDir, "added.md"), source("ADDED_BODY", "added"));
      await handler("", ctx);
      expect(commands.has("skill:added")).toBe(true);

      rmSync(path);
      const sendsBeforeDeletedCommand = pi.sendUserMessage.mock.calls.length;
      await commands.get("skill:refresh-me")!.handler("", ctx);
      expect(pi.sendUserMessage).toHaveBeenCalledTimes(
        sendsBeforeDeletedCommand,
      );
      await commands.get("skill:added")!.handler("", ctx);
      expect(pi.sendUserMessage.mock.calls.at(-1)![0]).toContain("ADDED_BODY");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("scopes newly registered commands to the invoking Pi instance", async () => {
    const dir = mkdtempSync(join(tmpdir(), "skill-refresh-api-"));
    const skillsDir = join(dir, "skills");
    mkdirSync(skillsDir, { recursive: true });
    const path = join(skillsDir, "initial.md");
    writeFileSync(
      path,
      "---\nname: initial\ntype: knowledge\ntoken_cost: 100\n---\nINITIAL",
    );
    vi.stubEnv("LITTLE_CODER_USER_SKILLS_DIR", skillsDir);

    try {
      const first = makePi();
      const second = makePi();
      skillInject(first.pi);
      skillInject(second.pi);
      writeFileSync(
        join(skillsDir, "generic.md"),
        "---\nname: generic\ntype: knowledge\ntoken_cost: 100\n---\nGENERIC",
      );
      await first.commands.get("skill")!.handler("generic", {
        hasUI: false,
        ui: { notify: vi.fn() },
      });
      expect(first.commands.has("skill:generic")).toBe(true);
      expect(second.commands.has("skill:generic")).toBe(false);
      await second.commands.get("skill")!.handler("generic", {
        hasUI: false,
        ui: { notify: vi.fn() },
      });
      expect(second.commands.has("skill:generic")).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("registers normalized aliases and honors user overrides", async () => {
    const dir = mkdtempSync(join(tmpdir(), "skill-override-test-"));
    const skillsDir = join(dir, "skills");
    mkdirSync(skillsDir, { recursive: true });
    writeFileSync(
      join(skillsDir, "code_review.md"),
      "---\nname: code_review\ntype: knowledge\ntoken_cost: 100\n---\nUSER_BODY",
    );
    vi.stubEnv("LITTLE_CODER_USER_SKILLS_DIR", skillsDir);

    try {
      const { pi, commands } = makePi();
      skillInject(pi);
      expect(commands.has("skill:code-review")).toBe(true);
      expect(commands.has("skill:code_review")).toBe(true);
      const ctx = { hasUI: false, ui: { notify: vi.fn() } };
      await commands.get("skill:code-review")!.handler("", ctx);
      await commands.get("skill:code_review")!.handler("", ctx);
      expect(pi.sendUserMessage.mock.calls[0][0]).toContain("USER_BODY");
      expect(pi.sendUserMessage.mock.calls[1][0]).toContain("USER_BODY");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps command bindings stable when skill names swap", async () => {
    const dir = mkdtempSync(join(tmpdir(), "skill-swap-test-"));
    const skillsDir = join(dir, "skills");
    mkdirSync(skillsDir, { recursive: true });
    const source = (name: string, body: string) =>
      `---\nname: ${name}\ntype: knowledge\ntoken_cost: 100\n---\n${body}`;
    const alphaPath = join(skillsDir, "alpha.md");
    const betaPath = join(skillsDir, "beta.md");
    writeFileSync(alphaPath, source("alpha", "ALPHA"));
    writeFileSync(betaPath, source("beta", "BETA"));
    vi.stubEnv("LITTLE_CODER_USER_SKILLS_DIR", skillsDir);

    try {
      const { pi, commands } = makePi();
      skillInject(pi);
      const alphaHandler = commands.get("skill:alpha")!.handler;
      const betaHandler = commands.get("skill:beta")!.handler;
      writeFileSync(alphaPath, source("beta", "BETA_AT_A"));
      writeFileSync(betaPath, source("alpha", "ALPHA_AT_B"));
      const ctx = { hasUI: false, ui: { notify: vi.fn() } };
      await alphaHandler("", ctx);
      await betaHandler("", ctx);
      expect(pi.sendUserMessage.mock.calls[0][0]).toContain("ALPHA_AT_B");
      expect(pi.sendUserMessage.mock.calls[1][0]).toContain("BETA_AT_A");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("loads valid skills larger than the metadata prefix cap", async () => {
    const dir = mkdtempSync(join(tmpdir(), "skill-large-test-"));
    const skillsDir = join(dir, "skills");
    mkdirSync(skillsDir, { recursive: true });
    writeFileSync(
      join(skillsDir, "large.md"),
      `---\nname: large\ntype: knowledge\ntoken_cost: 100\n---\nLARGE_BODY${"x".repeat(1024 * 1024)}`,
    );
    vi.stubEnv("LITTLE_CODER_USER_SKILLS_DIR", skillsDir);

    try {
      const { pi, commands } = makePi();
      skillInject(pi);
      const handler = commands.get("skill:large")!.handler;
      await handler("", { hasUI: false, ui: { notify: vi.fn() } });
      const prompt = pi.sendUserMessage.mock.calls[0][0];
      expect(prompt).toContain("LARGE_BODY");
      expect(prompt.length).toBeGreaterThan(1024 * 1024);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("loads skills whose frontmatter exceeds the metadata prefix", async () => {
    const dir = mkdtempSync(join(tmpdir(), "skill-frontmatter-test-"));
    const skillsDir = join(dir, "skills");
    mkdirSync(skillsDir, { recursive: true });
    writeFileSync(
      join(skillsDir, "frontmatter.md"),
      `---\nname: frontmatter\ntype: knowledge\ndescription: ${"d".repeat(1024 * 1024 + 100)}\ntoken_cost: 100\n---\nFRONTMATTER_BODY`,
    );
    vi.stubEnv("LITTLE_CODER_USER_SKILLS_DIR", skillsDir);

    try {
      const { pi, commands } = makePi();
      skillInject(pi);
      await commands.get("skill:frontmatter")!.handler("", {
        hasUI: false,
        ui: { notify: vi.fn() },
      });
      expect(pi.sendUserMessage.mock.calls[0][0]).toContain("FRONTMATTER_BODY");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refreshes same-size edits even when mtime is restored", async () => {
    const dir = mkdtempSync(join(tmpdir(), "skill-refresh-ctime-"));
    const skillsDir = join(dir, "skills");
    mkdirSync(skillsDir, { recursive: true });
    const path = join(skillsDir, "same.md");
    const source = (body: string) =>
      `---\nname: same-size\ntype: knowledge\ntoken_cost: 100\n---\n${body}`;
    writeFileSync(path, source("AAA"));
    vi.stubEnv("LITTLE_CODER_USER_SKILLS_DIR", skillsDir);

    try {
      const { pi, commands } = makePi();
      skillInject(pi);
      const handler = commands.get("skill:same-size")!.handler;
      const ctx = { hasUI: false, ui: { notify: vi.fn() } };
      await handler("", ctx);
      expect(pi.sendUserMessage.mock.calls[0][0]).toContain("AAA");

      const before = statSync(path);
      writeFileSync(path, source("BBB"));
      utimesSync(path, before.atime, before.mtime);
      await handler("", ctx);
      expect(pi.sendUserMessage.mock.calls[1][0]).toContain("BBB");
      expect(pi.sendUserMessage.mock.calls[1][0]).not.toContain("AAA");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
