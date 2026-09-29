// SPDX-FileCopyrightText: 2026 Hari Srinivasan <harisrini21@gmail.com>
// SPDX-License-Identifier: AGPL-3.0-only
//
// Vendored AGPL code — tests for the @observal/pi-insights vendor copy.

import { describe, expect, it } from "vitest";

import {
  barChart,
  esc,
  fmtCost,
  fmtHours,
  fmtTokens,
  renderMarkdown,
  responseTimeChart,
  statCard,
  timeOfDayChart,
  wrapP,
  REPORT_STYLE,
} from "./report-format.ts";

describe("esc", () => {
  it("escapes HTML special characters", () => {
    expect(esc('<a href="x">&`y`')).toBe(
      "&lt;a href=&quot;x&quot;&gt;&amp;`y`",
    );
  });

  it("coerces null/undefined to ''", () => {
    expect(esc(null)).toBe("");
    expect(esc(undefined)).toBe("");
    expect(esc(42)).toBe("42");
  });
});

describe("renderMarkdown", () => {
  it("converts bold, paragraph breaks, line breaks, and bullets", () => {
    expect(renderMarkdown("**bold**")).toBe("<strong>bold</strong>");
    expect(renderMarkdown("a\n\nb")).toBe("a</p><p>b");
    expect(renderMarkdown("a\nb")).toBe("a<br>b");
    expect(renderMarkdown("- item")).toBe("• item");
  });
});

describe("wrapP", () => {
  it("wraps escaped markdown in a <p> tag", () => {
    expect(wrapP("hi <there>")).toBe("<p>hi &lt;there&gt;</p>");
  });
});

describe("fmtHours", () => {
  it("formats minutes under an hour and hours otherwise", () => {
    expect(fmtHours(0)).toBe("0m");
    expect(fmtHours(0.5)).toBe("30m");
    expect(fmtHours(1)).toBe("1.0h");
    expect(fmtHours(2.35)).toBe("2.4h");
  });
});

describe("fmtTokens", () => {
  it("formats raw, kilo, and mega counts", () => {
    expect(fmtTokens(999)).toBe("999");
    expect(fmtTokens(1500)).toBe("2k");
    expect(fmtTokens(2_500_000)).toBe("2.5M");
  });
});

describe("fmtCost", () => {
  it("floors tiny costs and rounds to cents", () => {
    expect(fmtCost(0)).toBe("<$0.01");
    expect(fmtCost(0.004)).toBe("<$0.01");
    expect(fmtCost(0.01)).toBe("$0.01");
    expect(fmtCost(1.234)).toBe("$1.23");
  });
});

describe("barChart", () => {
  it("renders 'No data' for empty input", () => {
    expect(barChart({})).toBe("<p class='muted'>No data</p>");
  });

  it("renders rows scaled to the maximum value", () => {
    const html = barChart({ a: 3, b: 1 });
    expect(html).toContain('bar-label">A</div>');
    expect(html).toContain("width:100.0%");
    expect(html).toContain("width:33.3%");
    expect(html).toContain('bar-count">3</div>');
    expect(html).toContain('bar-count">1</div>');
  });

  it("respects an explicit order and limit", () => {
    const html = barChart({ a: 3, b: 1 }, { order: ["b", "a"] });
    expect(html.indexOf('bar-count">1</div>')).toBeLessThan(
      html.indexOf('bar-count">3</div>'),
    );
  });
});

describe("timeOfDayChart", () => {
  it("renders all 24 hour buckets with counts", () => {
    const html = timeOfDayChart([10, 10, 22]);
    expect(html.match(/bar-row compact/g)).toHaveLength(24);
    expect(html).toContain("10:00");
    expect(html).toContain("22:00");
    expect(html).toContain('bar-count">2</div>');
  });
});

describe("responseTimeChart", () => {
  it("buckets response times into the fixed 7 bands", () => {
    const html = responseTimeChart([5, 45, 900]);
    expect(html).toContain("2–10s");
    expect(html).toContain("30s–1m");
    expect(html).toContain("&gt;15m");
    expect(html.match(/bar-row/g)).toHaveLength(7);
  });
});

describe("statCard", () => {
  it("renders label/value with optional sub", () => {
    expect(statCard("Label", "42")).toBe(
      '<div class="stat-card">\n  <div class="stat-value">42</div>\n  <div class="stat-label">Label</div>\n  \n</div>',
    );
    expect(statCard("L", "v", "sub")).toContain(
      '<div class="stat-sub">sub</div>',
    );
  });
});

describe("REPORT_STYLE", () => {
  it("is a non-empty CSS template with the theme variables", () => {
    expect(REPORT_STYLE).toContain(":root");
    expect(REPORT_STYLE).toContain("--bg: #0d0f12");
    expect(REPORT_STYLE).toContain(".stat-card");
  });
});
