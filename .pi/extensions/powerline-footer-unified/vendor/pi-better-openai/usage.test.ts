// Test guard for the vendored pi-better-openai usage chain (Arch #4): pins
// the parse behavior the powerline footer relies on, so a re-sync of the
// vendor copies from upstream cannot silently change it.
import { describe, expect, it } from "vitest";
import {
  formatPercent,
  parseUsageSnapshot,
  usageScopeForModel,
  type CodexUsageResponse,
} from "./usage.ts";

const NOW = Date.parse("2026-09-27T12:00:00Z");

describe("usageScopeForModel", () => {
  it("maps the spark model to the spark scope, everything else to default", () => {
    expect(usageScopeForModel("gpt-5.3-codex-spark")).toBe("spark");
    expect(usageScopeForModel("gpt-5.3-codex")).toBe("default");
    expect(usageScopeForModel(undefined)).toBe("default");
  });
});

describe("parseUsageSnapshot (default scope)", () => {
  it("reads primary/secondary windows from rate_limit", () => {
    const data: CodexUsageResponse = {
      rate_limit: {
        primary_window: { used_percent: 30, reset_after_seconds: 3600 },
        secondary_window: { used_percent: 10, reset_after_seconds: 7200 },
      },
    };
    const s = parseUsageSnapshot(data, "gpt-5.3-codex", NOW);
    expect(s.scope).toBe("default");
    expect(s.capturedAt).toBe(NOW);
    expect(s.fiveHourLeftPercent).toBe(70);
    expect(s.sevenDayLeftPercent).toBe(90);
    expect(s.fiveHourResetInSeconds).toBe(3600);
    expect(s.sevenDayResetInSeconds).toBe(7200);
    expect(s.isLimited).toBe(false);
  });

  it("treats missing rate_limit as an empty snapshot", () => {
    const s = parseUsageSnapshot({}, "gpt-5.3-codex", NOW);
    expect(s.fiveHourLeftPercent).toBeNull();
    expect(s.sevenDayLeftPercent).toBeNull();
    expect(s.fiveHourResetInSeconds).toBeNull();
    expect(s.sevenDayResetInSeconds).toBeNull();
    expect(s.isLimited).toBe(false);
  });

  it("clamps used_percent into [0, 100] for the leftover", () => {
    const s = parseUsageSnapshot(
      {
        rate_limit: {
          primary_window: { used_percent: 120 },
          secondary_window: { used_percent: -5 },
        },
      },
      "gpt-5.3-codex",
      NOW,
    );
    expect(s.fiveHourLeftPercent).toBe(0);
    expect(s.sevenDayLeftPercent).toBe(100);
  });

  it("flags isLimited on limit_reached or allowed=false", () => {
    expect(
      parseUsageSnapshot(
        { rate_limit: { limit_reached: true } },
        "m",
        NOW,
      ).isLimited,
    ).toBe(true);
    expect(
      parseUsageSnapshot(
        { rate_limit: { allowed: false } },
        "m",
        NOW,
      ).isLimited,
    ).toBe(true);
    expect(
      parseUsageSnapshot(
        { rate_limit: { allowed: true, limit_reached: false } },
        "m",
        NOW,
      ).isLimited,
    ).toBe(false);
  });

  it("derives reset seconds from reset_at (ms and s epochs)", () => {
    const s = parseUsageSnapshot(
      {
        rate_limit: {
          primary_window: { reset_at: NOW / 1000 + 600 },
          secondary_window: { reset_at: NOW + 1200 * 1000 },
        },
      },
      "m",
      NOW,
    );
    expect(s.fiveHourResetInSeconds).toBe(600);
    expect(s.sevenDayResetInSeconds).toBe(1200);
  });
});

describe("parseUsageSnapshot (spark scope)", () => {
  it("prefers the spark bucket from additional_rate_limits (array form)", () => {
    const data: CodexUsageResponse = {
      rate_limit: {
        primary_window: { used_percent: 1 },
        secondary_window: { used_percent: 2 },
      },
      additional_rate_limits: [
        {
          limit_name: "GPT-5.3-Codex-Spark",
          rate_limit: {
            primary_window: { used_percent: 40 },
            secondary_window: { used_percent: 50 },
          },
        },
        { limit_name: "other", rate_limit: { primary_window: { used_percent: 99 } } },
      ],
    };
    const s = parseUsageSnapshot(data, "gpt-5.3-codex-spark", NOW);
    expect(s.scope).toBe("spark");
    expect(s.fiveHourLeftPercent).toBe(60);
    expect(s.sevenDayLeftPercent).toBe(50);
  });

  it("prefers the spark bucket from additional_rate_limits (map form)", () => {
    const data: CodexUsageResponse = {
      rate_limit: { primary_window: { used_percent: 1 } },
      additional_rate_limits: {
        spark: {
          limit_name: "GPT-5.3-Codex-Spark",
          rate_limit: { primary_window: { used_percent: 20 } },
        },
      },
    };
    const s = parseUsageSnapshot(data, "gpt-5.3-codex-spark", NOW);
    expect(s.fiveHourLeftPercent).toBe(80);
  });

  it("falls back to rate_limit when no spark bucket exists", () => {
    const data: CodexUsageResponse = {
      rate_limit: { primary_window: { used_percent: 11 } },
      additional_rate_limits: [{ limit_name: "other" }],
    };
    const s = parseUsageSnapshot(data, "gpt-5.3-codex-spark", NOW);
    expect(s.fiveHourLeftPercent).toBe(89);
  });

  it("a default-scope model never reads the spark bucket", () => {
    const data: CodexUsageResponse = {
      rate_limit: { primary_window: { used_percent: 33 } },
      additional_rate_limits: [
        {
          limit_name: "GPT-5.3-Codex-Spark",
          rate_limit: { primary_window: { used_percent: 40 } },
        },
      ],
    };
    const s = parseUsageSnapshot(data, "gpt-5.3-codex", NOW);
    expect(s.fiveHourLeftPercent).toBe(67);
  });
});

describe("formatPercent", () => {
  it("renders finite values rounded and nulls as --", () => {
    expect(formatPercent(12.4)).toBe("12%");
    expect(formatPercent(null)).toBe("--");
    expect(formatPercent(NaN)).toBe("--");
  });
});
