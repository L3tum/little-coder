import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import reflectSkills, {
  readHistory,
  recordHistory,
  reflectionQueue,
  writeProposal,
  REFLECTION_HISTORY_MAX_BYTES,
  REFLECTION_HISTORY_MAX_ENTRIES,
  REFLECTION_QUEUE_MAX,
  type Proposal,
} from "./index.ts";

let agentRoot: string;

beforeEach(() => {
  agentRoot = mkdtempSync(join(tmpdir(), "lc-reflect-agent-"));
  process.env.PI_CODING_AGENT_DIR = agentRoot;
});

afterEach(() => {
  delete process.env.LITTLE_CODER_USER_SKILLS_DIR;
  delete process.env.LITTLE_CODER_REFLECT_HISTORY;
  delete process.env.PI_CODING_AGENT_DIR;
});

// Handler-level harness: register the extension with a mock pi, invoke the
// captured command handlers directly, capture ctx.ui.notify output.
function registerCommands() {
  const commands = new Map<string, any>();
  const pi: any = {
    registerCommand: (name: string, spec: any) => commands.set(name, spec),
  };
  reflectSkills(pi);
  return commands;
}

function uiCtx(messages: string[] = []) {
  return { ui: { notify: (msg: string) => messages.push(msg) } };
}

function writeFixtureSession(text: string): void {
  const sessions = join(agentRoot, "sessions", "p");
  mkdirSync(sessions, { recursive: true });
  writeFileSync(
    join(sessions, "fixture.jsonl"),
    JSON.stringify({
      timestamp: "2026-01-02",
      cwd: "/repo/fixture",
      role: "user",
      content: text,
    }) + "\n",
  );
}

describe("reflect-skills extension", () => {
  it("registers reflection review and approval commands", () => {
    const commands: string[] = [];
    const pi: any = { registerCommand: (name: string) => commands.push(name) };
    reflectSkills(pi);
    expect(commands).toEqual(
      expect.arrayContaining([
        "reflect",
        "reflect-review",
        "reflect-accept",
        "reflect-deny",
        "reflect-history",
        "reflect-doctor",
      ]),
    );
  });

  it("doctor command describes bounded breadcrumbs and user skill destination", async () => {
    const commands = new Map<string, any>();
    const messages: string[] = [];
    const pi: any = {
      registerCommand: (name: string, spec: any) => commands.set(name, spec),
    };
    reflectSkills(pi);
    await commands
      .get("reflect-doctor")
      .handler("", { ui: { notify: (msg: string) => messages.push(msg) } });
    expect(messages[0]).toContain("bounded breadcrumbs");
    expect(messages[0]).toContain(".pi/skills");
  });

  it("writes accepted skills under the confined user skills root", () => {
    const root = mkdtempSync(join(tmpdir(), "lc-skills-"));
    process.env.LITTLE_CODER_USER_SKILLS_DIR = root;
    const proposal: Proposal = {
      name: "safe-skill",
      createdAt: "now",
      content:
        "---\nname: safe-skill\ndescription: Safe test skill.\ntype: workflow\ntoken_cost: 50\nkeywords: [safe]\n---\nBody\n",
    };
    const file = writeProposal(proposal);
    expect(file).toBe(join(root, "safe-skill", "SKILL.md"));
    expect(existsSync(file)).toBe(true);
    expect(readFileSync(file, "utf-8")).toContain("keywords: [safe]");
  });

  it("rejects invalid skill slugs", () => {
    const proposal: Proposal = {
      name: "../escape",
      createdAt: "now",
      content: "x",
    };
    expect(() => writeProposal(proposal)).toThrow("invalid skill slug");
  });

  describe("async proposal handlers (discoverSessionsAsync regression guard)", () => {
    it("/reflect queues a real proposal object, not a Promise", async () => {
      writeFixtureSession("fix payment route");
      const commands = registerCommands();
      const messages: string[] = [];
      const before = reflectionQueue().length;

      await commands.get("reflect").handler("", uiCtx(messages));

      const q = reflectionQueue();
      expect(q.length).toBe(before + 1);
      const item = q[before];
      // Key regression guard: proposalFromRecent is async; the handler must
      // await it, or this would be a pending Promise in the queue.
      expect(item).not.toBeInstanceOf(Promise);
      expect(typeof item.name).toBe("string");
      expect(item.name).toMatch(/^session-reflection-\d{4}-\d{2}-\d{2}$/);
      expect(typeof item.createdAt).toBe("string");
      expect(typeof item.content).toBe("string");
      // Guidance-free draft markers.
      expect(item.content).toContain("Review this draft before accepting");
      expect(item.content).toContain("Recent pattern summary:");
      expect(item.content).toContain("fix payment route");
      expect(item.content).not.toContain("User edit guidance:");
      expect(messages[0]).toContain("Queued reflection proposal");
    });

    it("/reflect-review edit regenerates the queued proposal with guidance", async () => {
      writeFixtureSession("fix payment route");
      const commands = registerCommands();
      const messages: string[] = [];
      const before = reflectionQueue().length;

      await commands.get("reflect").handler("", uiCtx(messages));
      const initial = reflectionQueue()[before];

      const guidance = "mention the retry budget";
      await commands
        .get("reflect-review")
        .handler(`edit ${before + 1} ${guidance}`, uiCtx(messages));

      const q = reflectionQueue();
      expect(q.length).toBe(before + 1); // regenerated in place, not appended
      const item = q[before];
      expect(item).not.toBeInstanceOf(Promise);
      expect(item).not.toBe(initial);
      expect(typeof item.name).toBe("string");
      expect(item.content).toContain(`User edit guidance:\n\n${guidance}`);
      expect(item.content).toContain("Recent pattern summary:");
      expect(messages.at(-1)).toBe(
        `Regenerated reflection proposal ${before + 1} with edit guidance.`,
      );
    });

    it("/reflect-review edit with no queued proposal reports the real message", async () => {
      writeFixtureSession("fix payment route");
      const commands = registerCommands();
      const messages: string[] = [];

      await commands
        .get("reflect-review")
        .handler("edit 99 add guidance", uiCtx(messages));

      expect(messages).toEqual(["No such reflection proposal."]);
    });
  });

  it("records reflection history", () => {
    const dir = mkdtempSync(join(tmpdir(), "lc-reflect-history-"));
    process.env.LITTLE_CODER_REFLECT_HISTORY = join(dir, "history.jsonl");
    recordHistory("propose", { name: "skill-one" });
    recordHistory("accept", {
      name: "skill-one",
      file: "/tmp/skill-one/SKILL.md",
    });
    const history = readHistory();
    expect(history).toContain("propose skill-one");
    expect(history).toContain("accept skill-one -> /tmp/skill-one/SKILL.md");
  });

  it("bounds a large reflection history while retaining the newest records", () => {
    const dir = mkdtempSync(join(tmpdir(), "lc-reflect-history-bounded-"));
    const file = join(dir, "history.jsonl");
    process.env.LITTLE_CODER_REFLECT_HISTORY = file;
    const total = REFLECTION_HISTORY_MAX_ENTRIES + 40;
    for (let i = 0; i < total; i++) {
      recordHistory("propose", { name: `skill-${i}` });
    }

    const persisted = readFileSync(file, "utf-8");
    const lines = persisted.trim().split("\n").filter(Boolean);
    expect(lines.length).toBeLessThanOrEqual(REFLECTION_HISTORY_MAX_ENTRIES);
    expect(Buffer.byteLength(persisted, "utf-8")).toBeLessThanOrEqual(
      REFLECTION_HISTORY_MAX_BYTES,
    );
    const history = readHistory(REFLECTION_HISTORY_MAX_ENTRIES);
    expect(history).toContain(`skill-${total - 1}`);
    expect(history).not.toContain("skill-0");

    recordHistory("propose", {
      name: "oversized",
      blob: "x".repeat(REFLECTION_HISTORY_MAX_BYTES * 2),
    });
    expect(readFileSync(file).length).toBeLessThanOrEqual(
      REFLECTION_HISTORY_MAX_BYTES,
    );
    expect(readHistory()).toBeTypeOf("string");
  });

  it("reads only a bounded tail of a pre-existing oversized history", () => {
    const dir = mkdtempSync(join(tmpdir(), "lc-reflect-history-tail-"));
    const file = join(dir, "history.jsonl");
    const lines = Array.from({ length: 3000 }, (_, i) =>
      JSON.stringify({
        timestamp: "2026-01-02",
        action: "propose",
        name: `entry-${i}`,
        blob: "x".repeat(600),
      }),
    );
    writeFileSync(file, `${lines.join("\n")}\n`);
    expect(readFileSync(file).length).toBeGreaterThan(
      REFLECTION_HISTORY_MAX_BYTES,
    );
    process.env.LITTLE_CODER_REFLECT_HISTORY = file;

    const history = readHistory(20);
    expect(history.split("\n")).toHaveLength(20);
    expect(history).toContain("entry-2999");
    expect(history).not.toContain("entry-0");
  });

  it("evicts old proposals instead of growing the queue without bound", async () => {
    process.env.LITTLE_CODER_REFLECT_HISTORY = join(
      agentRoot,
      "queue-history.jsonl",
    );
    writeFixtureSession("queue bound fixture");
    const commands = registerCommands();
    const drain = async () => {
      while (reflectionQueue().length > 0) {
        await commands.get("reflect-deny").handler("1", uiCtx());
      }
    };
    await drain();
    try {
      for (let i = 0; i < REFLECTION_QUEUE_MAX + 8; i++) {
        await commands.get("reflect").handler("", uiCtx());
      }
      expect(reflectionQueue()).toHaveLength(REFLECTION_QUEUE_MAX);
    } finally {
      await drain();
    }
  });
});
