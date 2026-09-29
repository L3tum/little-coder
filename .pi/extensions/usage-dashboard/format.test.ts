import { describe, expect, it } from "vitest";
import { visibleWidth } from "@earendil-works/pi-tui";
import {
  clampLines,
  fitCell,
  formatCost,
  formatInsightPercent,
  formatNumber,
  formatThresholdTokens,
  formatTokens,
  getTableLayout,
  padLeft,
  padRight,
  pickFittingText,
  sumColumnWidths,
} from "./index.ts";
import type { DataColumn } from "./index.ts";

describe("formatCost", () => {
  it("renders zero as a dash", () => {
    expect(formatCost(0)).toBe("-");
  });

  it("uses 4 decimal places under $0.01", () => {
    expect(formatCost(0.001)).toBe("$0.0010");
    expect(formatCost(0.0099)).toBe("$0.0099");
  });

  it("uses 2 decimal places below $1", () => {
    expect(formatCost(0.5)).toBe("$0.50");
  });

  it("uses 1 decimal place from $1 to $100", () => {
    expect(formatCost(12.345)).toBe("$12.3");
    expect(formatCost(99.96)).toBe("$100.0");
  });

  it("rounds to whole dollars at $100 and above", () => {
    expect(formatCost(100)).toBe("$100");
    expect(formatCost(1234.7)).toBe("$1235");
  });
});

describe("formatTokens", () => {
  it("renders zero as a dash", () => {
    expect(formatTokens(0)).toBe("-");
  });

  it("renders counts under 1000 verbatim", () => {
    expect(formatTokens(999)).toBe("999");
  });

  it("uses one-decimal k from 1k to 10k", () => {
    expect(formatTokens(1000)).toBe("1.0k");
    expect(formatTokens(9999)).toBe("10.0k");
  });

  it("uses whole k from 10k to 1M", () => {
    expect(formatTokens(10000)).toBe("10k");
    expect(formatTokens(14999)).toBe("15k");
    expect(formatTokens(999999)).toBe("1000k");
  });

  it("uses one-decimal M from 1M to 10M", () => {
    expect(formatTokens(1_000_000)).toBe("1.0M");
    expect(formatTokens(1_500_000)).toBe("1.5M");
  });

  it("uses whole M at 10M and above, including very large counts", () => {
    expect(formatTokens(12_345_678)).toBe("12M");
    expect(formatTokens(150_000_000)).toBe("150M");
  });
});

describe("formatNumber", () => {
  it("renders zero as a dash", () => {
    expect(formatNumber(0)).toBe("-");
  });

  it("passes through small numbers", () => {
    expect(formatNumber(1)).toBe("1");
    expect(formatNumber(42)).toBe("42");
  });

  it("groups large numbers with thousands separators", () => {
    // Locale-agnostic: expect a grouped 7-digit number (e.g. "1,234,567").
    expect(formatNumber(1234567)).toMatch(/^\d{1,3}[\s.,]\d{3}[\s.,]\d{3}$/);
  });
});

describe("formatThresholdTokens", () => {
  it("renders sub-k thresholds verbatim", () => {
    expect(formatThresholdTokens(500)).toBe("500");
  });

  it("renders k thresholds", () => {
    expect(formatThresholdTokens(1000)).toBe("1k");
    expect(formatThresholdTokens(1500)).toBe("1.5k");
    expect(formatThresholdTokens(150_000)).toBe("150k");
  });

  it("renders M thresholds", () => {
    expect(formatThresholdTokens(1_000_000)).toBe("1M");
    expect(formatThresholdTokens(2_500_000)).toBe("2.5M");
  });
});

describe("formatInsightPercent", () => {
  it("rounds to whole percent at 10 and above", () => {
    expect(formatInsightPercent(12.6)).toBe("13%");
    expect(formatInsightPercent(12.4)).toBe("12%");
    expect(formatInsightPercent(10)).toBe("10%");
  });

  it("keeps one decimal below 10", () => {
    expect(formatInsightPercent(5.5)).toBe("5.5%");
    expect(formatInsightPercent(0.94)).toBe("0.9%");
  });

  it("rounds 9.96 up to 10%", () => {
    expect(formatInsightPercent(9.96)).toBe("10%");
  });
});

describe("padLeft / padRight", () => {
  it("pads ASCII strings to the target visible width", () => {
    expect(padRight("ab", 4)).toBe("ab  ");
    expect(padLeft("ab", 4)).toBe("  ab");
  });

  it("does not pad strings already at or above the target width", () => {
    expect(padRight("abcdef", 4)).toBe("abcdef");
    expect(padLeft("abcdef", 4)).toBe("abcdef");
  });

  it("accounts for full-width unicode when padding", () => {
    // "日" is 2 columns wide, so padding to 4 adds exactly 2 spaces.
    expect(padLeft("日", 4)).toBe("  日");
    expect(padRight("日", 4)).toBe("日  ");
    // "日本語" is 6 columns wide — already wider than 4, so unchanged.
    expect(padRight("日本語", 4)).toBe("日本語");
  });
});

describe("sumColumnWidths", () => {
  it("sums column widths", () => {
    const cols: DataColumn[] = [
      { label: "a", width: 9, getValue: () => "" },
      { label: "b", width: 8, getValue: () => "" },
      { label: "c", width: 7, getValue: () => "" },
    ];
    expect(sumColumnWidths(cols)).toBe(24);
  });
});

describe("fitCell", () => {
  it("returns an empty string for non-positive widths", () => {
    expect(fitCell("hello", 0)).toBe("");
    expect(fitCell("hello", -3)).toBe("");
  });

  it("left-aligns by default", () => {
    expect(fitCell("he", 5, "left")).toBe("he   ");
  });

  it("right-aligns when asked", () => {
    expect(fitCell("he", 5, "right")).toBe("   he");
  });

  it("truncates to the visible width, including unicode", () => {
    const cell = fitCell("日本語の長い文字列", 4, "left");
    expect(visibleWidth(cell)).toBeLessThanOrEqual(4);
    expect(visibleWidth(fitCell("hello world", 5, "left"))).toBe(5);
  });
});

describe("clampLines", () => {
  it("truncates every line to the width", () => {
    const lines = clampLines(["short", "a much longer line of text"], 10);
    expect(lines).toHaveLength(2);
    for (const line of lines)
      expect(visibleWidth(line)).toBeLessThanOrEqual(10);
  });

  it("handles empty input and non-positive widths", () => {
    expect(clampLines([], 5)).toEqual([]);
    expect(clampLines(["abc"], -1)).toEqual([""]);
  });
});

describe("pickFittingText", () => {
  it("returns the first variant that fits", () => {
    expect(pickFittingText(10, ["hi", "hello world"])).toBe("hi");
  });

  it("skips variants that do not fit", () => {
    expect(pickFittingText(3, ["hello world", "hi"])).toBe("hi");
  });

  it("falls back to the last variant when nothing fits", () => {
    expect(pickFittingText(1, ["hello", "world"])).toBe("world");
  });

  it("returns an empty string for no variants", () => {
    expect(pickFittingText(10, [])).toBe("");
  });
});

describe("getTableLayout", () => {
  it("picks the full 7-column layout at wide widths", () => {
    const layout = getTableLayout(100);
    expect(layout.columns).toHaveLength(7);
    expect(layout.nameWidth).toBe(26); // capped at MAX_NAME_COL_WIDTH
    expect(layout.tableWidth).toBe(86);
    expect(layout.compact).toBe(false);
  });

  it("drops to the 4-column compact layout below 86", () => {
    const layout = getTableLayout(85);
    expect(layout.columns).toHaveLength(4);
    expect(layout.nameWidth).toBe(26);
    expect(layout.tableWidth).toBe(62);
    expect(layout.compact).toBe(true);
  });

  it("sizes the name column exactly at the compact threshold", () => {
    expect(getTableLayout(50).nameWidth).toBe(14);
    expect(getTableLayout(50).tableWidth).toBe(50);
  });

  it("steps down through 3-column and 2-column layouts", () => {
    const l3 = getTableLayout(49);
    expect(l3.columns).toHaveLength(3);
    expect(l3.nameWidth).toBe(22);

    const l2 = getTableLayout(30);
    expect(l2.columns).toHaveLength(2);
    expect(l2.nameWidth).toBe(12);
  });

  it("uses the cost-only layout at narrow widths", () => {
    const l1 = getTableLayout(25);
    expect(l1.columns).toHaveLength(1);
    expect(l1.nameWidth).toBe(16);
    expect(l1.compact).toBe(true);
  });

  it("falls back with a shrunken name column when nothing fits", () => {
    const layout = getTableLayout(15);
    expect(layout.columns).toHaveLength(1);
    expect(layout.nameWidth).toBe(6);
    expect(layout.tableWidth).toBe(15);
  });

  it("clamps non-positive widths to zero", () => {
    const layout = getTableLayout(0);
    expect(layout.nameWidth).toBe(0);
    expect(layout.tableWidth).toBe(9);
  });
});
