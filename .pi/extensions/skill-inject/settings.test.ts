import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  readFileSync,
  writeFileSync,
  existsSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import skillInject from "./index.ts";

// Regression (agent-dir fix): settingsPath() must honor PI_CODING_AGENT_DIR
// like every other subsystem (launcher, _shared, subagent, permission-gate)
// instead of hardcoding ~/.pi/agent. settingsPath() is module-private, so the
// routing is exercised through the exported extension entry point's
// /skill-budgets command (persisted budgets read + write).

// Capture the real env at module scope; afterEach restores it (delete only
// if previously undefined) so the developer's own PI_CODING_AGENT_DIR never
// leaks across test files — same convention as _shared/little-coder-settings.test.ts.
const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
let agentDir: string;

function globalSettingsPath(): string {
  return join(homedir(), ".pi", "agent", "settings.json");
}

function createMockPi() {
  const commands = new Map<
    string,
    { description: string; handler: (args: any, ctx: any) => Promise<void> }
  >();
  const pi: any = {
    registerCommand: (name: string, def: any) => commands.set(name, def),
    registerTool: () => {},
    on: () => {},
    sendUserMessage: () => {},
  };
  return { pi, commands };
}

function notifyCtx() {
  const notifications: string[] = [];
  const ctx = {
    ui: {
      notify: (msg: string, level?: string) =>
        notifications.push(`${level}: ${msg}`),
    },
  };
  return { ctx, notifications };
}

beforeEach(() => {
  agentDir = mkdtempSync(join(tmpdir(), "lc-skill-inject-agent-"));
  process.env.PI_CODING_AGENT_DIR = agentDir;
});

afterEach(() => {
  if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
  rmSync(agentDir, { recursive: true, force: true });
});

describe("PI_CODING_AGENT_DIR settings routing (agent-dir fix)", () => {
  it("persists /skill-budgets into $PI_CODING_AGENT_DIR/settings.json, not ~/.pi/agent/settings.json", async () => {
    const globalBefore = existsSync(globalSettingsPath())
      ? readFileSync(globalSettingsPath(), "utf-8")
      : null;

    const { pi, commands } = createMockPi();
    skillInject(pi);
    const handler = commands.get("skill-budgets")!.handler;
    const { ctx, notifications } = notifyCtx();

    await handler("200 300", ctx);

    expect(notifications).toContain(
      "info: Skill injection budgets set to knowledge=200, tools=300.",
    );
    const target = join(agentDir, "settings.json");
    expect(existsSync(target)).toBe(true);
    const doc = JSON.parse(readFileSync(target, "utf-8"));
    expect(doc.little_coder).toEqual({
      knowledgeTokenBudget: 200,
      skillTokenBudget: 300,
    });
    // The real global file must be untouched (content identical, or still absent).
    const globalAfter = existsSync(globalSettingsPath())
      ? readFileSync(globalSettingsPath(), "utf-8")
      : null;
    expect(globalAfter).toBe(globalBefore);
  });

  it("reads persisted budgets from $PI_CODING_AGENT_DIR/settings.json", async () => {
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(
      join(agentDir, "settings.json"),
      JSON.stringify({
        little_coder: { knowledgeTokenBudget: 123, skillTokenBudget: 456 },
      }),
    );

    const { pi, commands } = createMockPi();
    skillInject(pi);
    const handler = commands.get("skill-budgets")!.handler;
    const { ctx, notifications } = notifyCtx();

    // No args → reports the persisted budgets (persistedBudget → readSettings).
    await handler("", ctx);

    expect(notifications).toContain(
      "info: Skill injection budgets: knowledge=123, tools=456. Usage: /skill-budgets <knowledge-tokens> <tool-tokens>",
    );
  });

  it("re-reads settings when the file changes (mtime/size-keyed cache stays fresh)", async () => {
    const { pi, commands } = createMockPi();
    skillInject(pi);
    const handler = commands.get("skill-budgets")!.handler;
    const { ctx, notifications } = notifyCtx();

    // First write through the shared locked writer (changes mtime).
    await handler("111 222", ctx);
    notifications.length = 0;
    // No-args read back — primes the freshness cache.
    await handler("", ctx);
    expect(notifications).toContain(
      "info: Skill injection budgets: knowledge=111, tools=222. Usage: /skill-budgets <knowledge-tokens> <tool-tokens>",
    );
    notifications.length = 0;

    // External edit: different size (4-digit budgets) so the freshness key
    // changes even if mtime has millisecond granularity.
    writeFileSync(
      join(agentDir, "settings.json"),
      JSON.stringify({
        little_coder: { knowledgeTokenBudget: 3333, skillTokenBudget: 4444 },
      }),
    );
    await handler("", ctx);
    expect(notifications).toContain(
      "info: Skill injection budgets: knowledge=3333, tools=4444. Usage: /skill-budgets <knowledge-tokens> <tool-tokens>",
    );
  });
});
