import { describe, expect, it } from "vitest";
import { visibleWidth } from "@earendil-works/pi-tui";
import type { Theme } from "@earendil-works/pi-coding-agent";
import extension, {
  UsageComponent,
  emptyModelStats,
  emptyProviderStats,
  emptyUsageData,
} from "./index.ts";
import type { UsageData } from "./index.ts";

type RegisteredCommand = {
  description: string;
  handler: (args: string, ctx: unknown) => Promise<void>;
};

function makePi() {
  const commands = new Map<string, RegisteredCommand>();
  return {
    commands,
    registerCommand: (name: string, def: RegisteredCommand) =>
      commands.set(name, def),
  };
}

/** Plain-text theme: wraps accent-styled text in markers so tests can observe styling. */
function makeTheme() {
  return {
    fg: (color: string, text: string) =>
      color === "accent" ? `⟨${text}⟩` : text,
    bold: (text: string) => text,
  } as unknown as Theme;
}

function makeComponent(data?: UsageData, done?: () => void) {
  const renders: string[] = [];
  const component = new UsageComponent(
    makeTheme(),
    data ?? emptyUsageData(),
    () => renders.push("render"),
    done ?? (() => {}),
  );
  return { component, renders };
}

function makeData(): UsageData {
  const data = emptyUsageData();
  const allTime = data.allTime;

  const providerA = emptyProviderStats();
  providerA.sessions.add("s1");
  providerA.messages = 3;
  providerA.cost = 1.0;
  providerA.tokens = {
    total: 2000,
    input: 1200,
    output: 600,
    cacheRead: 100,
    cacheWrite: 100,
  };
  const modelA = emptyModelStats();
  modelA.sessions.add("s1");
  modelA.messages = 3;
  modelA.cost = 1.0;
  modelA.tokens = {
    total: 2000,
    input: 1200,
    output: 600,
    cacheRead: 100,
    cacheWrite: 100,
  };
  providerA.models.set("model-a", modelA);

  const providerB = emptyProviderStats();
  providerB.sessions.add("s2");
  providerB.messages = 1;
  providerB.cost = 0.5;
  providerB.tokens = {
    total: 500,
    input: 400,
    output: 90,
    cacheRead: 10,
    cacheWrite: 0,
  };

  allTime.providers.set("providerA", providerA);
  allTime.providers.set("providerB", providerB);
  allTime.totals = {
    sessions: 2,
    messages: 4,
    cost: 1.5,
    tokens: {
      total: 2500,
      input: 1600,
      output: 690,
      cacheRead: 110,
      cacheWrite: 100,
    },
  };
  return data;
}

describe("extension entry point", () => {
  it("registers the /usage command", () => {
    const pi = makePi();
    extension(pi as never);
    const cmd = pi.commands.get("usage");
    expect(cmd).toBeDefined();
    expect(cmd!.description).toBe("Show usage statistics dashboard");
  });

  it("exits early when the command context has no UI", async () => {
    const pi = makePi();
    extension(pi as never);
    const uiCalls: unknown[] = [];
    const ctx = {
      hasUI: false,
      ui: {
        custom: (...args: unknown[]) => {
          uiCalls.push(args);
          return Promise.resolve(null);
        },
      },
    };
    await expect(
      pi.commands.get("usage")!.handler("", ctx),
    ).resolves.toBeUndefined();
    expect(uiCalls).toEqual([]);
  });
});

describe("UsageComponent", () => {
  it("renders the table view with a title and an empty-state row", () => {
    const { component } = makeComponent();
    const lines = component.render(100);
    expect(lines[0]).toContain("Usage Statistics");
    expect(lines.join("\n")).toContain("No usage data for this period");
  });

  it("toggles between table and insights views with v", () => {
    const { component } = makeComponent();
    const tableLines = component.render(100).join("\n");
    expect(tableLines).toContain("Usage Statistics");

    component.handleInput("v");
    const insightLines = component.render(100).join("\n");
    expect(insightLines).toContain("Usage Insights");
    expect(insightLines).toContain("No usage recorded for this period");

    component.handleInput("v");
    expect(component.render(100).join("\n")).toContain("Usage Statistics");
  });

  it("cycles tabs with Tab and wraps around with Shift+Tab", () => {
    const { component } = makeComponent(makeData());
    const active = () =>
      component.render(100).find((l) => l.includes("]")) ?? "";

    // Starts on All Time.
    expect(active()).toContain("[All Time]");
    component.handleInput("\t");
    expect(active()).toContain("[Today]");
    component.handleInput("\t");
    expect(active()).toContain("[This Week]");
    component.handleInput("\t");
    expect(active()).toContain("[Last Week]");
    component.handleInput("\t");
    expect(active()).toContain("[All Time]");

    // Shift+Tab wraps back from All Time to Last Week.
    component.handleInput("\x1b[Z");
    expect(active()).toContain("[Last Week]");
  });

  it("closes on q and escape", () => {
    let doneCalls = 0;
    const { component } = makeComponent(undefined, () => doneCalls++);
    component.handleInput("q");
    expect(doneCalls).toBe(1);
    component.handleInput("\x1b");
    expect(doneCalls).toBe(2);
  });

  it("selects providers in cost-descending order, clamped at the bounds", () => {
    const { component } = makeComponent(makeData());
    const lines = () => component.render(100);

    // providerA costs more, so it is selected first.
    expect(lines().join("\n")).toContain("⟨providerA");

    component.handleInput("\x1b[B"); // down
    expect(lines().join("\n")).toContain("⟨providerB");

    component.handleInput("\x1b[B"); // down again — clamped
    expect(lines().join("\n")).toContain("⟨providerB");

    component.handleInput("\x1b[A"); // up
    expect(lines().join("\n")).toContain("⟨providerA");
    component.handleInput("\x1b[A"); // up again — clamped at top
    expect(lines().join("\n")).toContain("⟨providerA");
  });

  it("expands and collapses the selected provider with Enter", () => {
    const { component } = makeComponent(makeData());
    const text = () => component.render(100).join("\n");

    expect(text()).not.toContain("model-a");
    component.handleInput("\r"); // enter
    expect(text()).toContain("model-a");
    component.handleInput(" "); // space also toggles
    expect(text()).not.toContain("model-a");
  });

  it("renders insight rows with formatted percent and headline", () => {
    const data = makeData();
    data.allTime.insights = {
      insights: [
        {
          percent: 42.3,
          headline: "of your cost was at >150k context",
          advice: "Longer sessions are more expensive even when cached.",
        },
      ],
    };
    const { component } = makeComponent(data);
    component.handleInput("v");
    const text = component.render(100).join("\n");
    expect(text).toContain("42%");
    expect(text).toContain("of your cost was at >150k context");
    expect(text).toContain(
      "Longer sessions are more expensive even when cached.",
    );
  });

  it("keeps every rendered line within the requested width", () => {
    const { component } = makeComponent(makeData());
    for (const width of [30, 60, 100]) {
      for (const line of component.render(width)) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(width);
      }
    }
  });
});
