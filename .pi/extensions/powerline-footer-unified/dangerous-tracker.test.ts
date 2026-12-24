import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  applyDangerousRecord,
  createDangerousActivity,
  dangerousActivityCounts,
  refreshDangerousActivity,
  type DangerousActivity,
} from "./dangerous-tracker.ts";
import { SEGMENTS } from "./segments.ts";
import { PRESETS } from "./presets.ts";
import type { SegmentContext } from "./types.ts";

describe("dangerous activity fold", () => {
  it("folds count + lastDecision, reports changes only", () => {
    const a = createDangerousActivity();
    expect(dangerousActivityCounts(a)).toEqual({
      count: 0,
      lastDecision: null,
    });
    expect(applyDangerousRecord(a, { count: 2, lastDecision: "denied" })).toBe(
      true,
    );
    // Same snapshot again → no change (no spurious re-render).
    expect(applyDangerousRecord(a, { count: 2, lastDecision: "denied" })).toBe(
      false,
    );
    expect(
      applyDangerousRecord(a, { count: 3, lastDecision: "approved" }),
    ).toBe(true);
    expect(a).toEqual({ count: 3, lastDecision: "approved" });
    // null record (none) resets.
    expect(applyDangerousRecord(a, null)).toBe(true);
    expect(dangerousActivityCounts(a)).toEqual({
      count: 0,
      lastDecision: null,
    });
  });

  it("sanitizes malformed record shapes defensively", () => {
    const a: DangerousActivity = createDangerousActivity();
    applyDangerousRecord(a, { count: "3", lastDecision: 42 });
    expect(a).toEqual({ count: 0, lastDecision: null });
    applyDangerousRecord(a, { count: -4, lastDecision: "" });
    expect(a).toEqual({ count: 0, lastDecision: null });
    applyDangerousRecord(a, { count: 2.9, lastDecision: "auto-allowed" });
    expect(a).toEqual({ count: 2, lastDecision: "auto-allowed" });
  });
});

describe("refreshDangerousActivity (reader seam)", () => {
  it("pulls through the injected reader", () => {
    const a = createDangerousActivity();
    let rec: unknown = { count: 1, lastDecision: "auto-allowed" };
    expect(refreshDangerousActivity(a, "s", () => rec as never)).toBe(true);
    expect(a).toEqual({ count: 1, lastDecision: "auto-allowed" });
    rec = null;
    expect(refreshDangerousActivity(a, "s", () => null)).toBe(true);
    expect(a.count).toBe(0);
  });

  it("a throwing reader is fail-safe: keeps the snapshot, never throws", () => {
    const a = createDangerousActivity();
    refreshDangerousActivity(a, "s", () => ({
      count: 4,
      lastDecision: "denied",
    }));
    expect(
      refreshDangerousActivity(a, "s", () => {
        throw new Error("store exploded");
      }),
    ).toBe(false);
    expect(a).toEqual({ count: 4, lastDecision: "denied" });
  });
});

describe("dangerous segment rendering", () => {
  // Deterministic ASCII icons regardless of the test host's terminal env.
  // MUST be per-test (not describe-body): a describe body runs at COLLECTION
  // time, so setting/restoring there left the tests themselves running under
  // whatever the host exports — on a nerd-font machine (TERM_PROGRAM=iTerm.app
  // + no POWERLINE_NERD_FONTS) icons.ts auto-detected the glyph font and the
  // ASCII-icon assertions below went deterministically RED.
  let savedNerd: string | undefined;
  beforeEach(() => {
    savedNerd = process.env.POWERLINE_NERD_FONTS;
    // hasNerdFonts() reads the env per render call (icons.ts), so pinning it
    // per test is enough to make the glyph choice deterministic.
    process.env.POWERLINE_NERD_FONTS = "0";
  });
  afterEach(() => {
    if (savedNerd === undefined) delete process.env.POWERLINE_NERD_FONTS;
    else process.env.POWERLINE_NERD_FONTS = savedNerd;
  });

  function segCtx(dangerous: {
    count: number;
    lastDecision: string | null;
  }): SegmentContext {
    return {
      dangerous,
      theme: { fg: (color: string, text: string) => `[${color}]${text}` },
      options: {},
    } as unknown as SegmentContext;
  }

  const render = (dangerous: { count: number; lastDecision: string | null }) =>
    SEGMENTS.dangerous.render(segCtx(dangerous));

  it("hidden while nothing is flagged", () => {
    expect(render({ count: 0, lastDecision: null })).toEqual({
      content: "",
      visible: false,
    });
  });

  it("shows the warning glyph + count; red once a call actually executed", () => {
    const denied = render({ count: 2, lastDecision: "denied" });
    expect(denied.visible).toBe(true);
    expect(denied.content).toContain("!"); // ASCII warning icon
    expect(denied.content).toContain("[warning]");
    expect(denied.content).toContain("2");
    const executed = render({ count: 3, lastDecision: "auto-allowed" });
    expect(executed.content).toContain("[error]");
    expect(executed.content).toContain("3");
  });

  it("is configured in EVERY preset (flagged sessions stay visibly flagged)", () => {
    for (const [name, preset] of Object.entries(PRESETS)) {
      expect(preset.rightSegments, name).toContain("dangerous");
    }
  });
});
