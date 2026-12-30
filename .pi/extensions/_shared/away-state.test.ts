import { afterEach, describe, expect, it } from "vitest";
import {
  advisorIsConfigured,
  awayAskUserNote,
  awayDangerousNote,
  awayPlanSubmitNote,
  clearAwayMode,
  getAwayMode,
  getAwayModeForContext,
  isAwayMode,
  resetAwayState,
  setAdvisorConfiguredProbe,
  setAwayMode,
} from "./away-state.mjs";

describe("away-state (shared /away stance)", () => {
  afterEach(() => resetAwayState());

  it("isAwayMode accepts exactly the two modes", () => {
    expect(isAwayMode("disable")).toBe(true);
    expect(isAwayMode("pass")).toBe(true);
    for (const bad of ["off", "", "PASS", null, undefined, 1, {}])
      expect(isAwayMode(bad)).toBe(false);
  });

  it("set/get round-trips per session; garbage clears", () => {
    setAwayMode("a", "disable");
    setAwayMode("b", "pass");
    expect(getAwayMode("a")).toBe("disable");
    expect(getAwayMode("b")).toBe("pass");
    // An unknown sessionId is simply interactive.
    expect(getAwayMode("c")).toBeNull();
    setAwayMode("a", "off" as any); // "off" is NOT a mode → clears
    expect(getAwayMode("a")).toBeNull();
    setAwayMode("a", "disable");
    setAwayMode("a", null);
    expect(getAwayMode("a")).toBeNull();
  });

  it("a missing sessionId is a no-op, never a shared slot", () => {
    setAwayMode(null as any, "pass");
    setAwayMode("" as any, "pass");
    expect(getAwayMode(null as any)).toBeNull();
    expect(getAwayMode("" as any)).toBeNull();
  });

  it("clear/reset remove modes", () => {
    setAwayMode("a", "pass");
    setAwayMode("b", "disable");
    clearAwayMode("a");
    expect(getAwayMode("a")).toBeNull();
    expect(getAwayMode("b")).toBe("disable");
    resetAwayState();
    expect(getAwayMode("b")).toBeNull();
  });

  it("reads the mode from a tool context and fails open without a session id", () => {
    setAwayMode("context-session", "pass");
    expect(
      getAwayModeForContext({
        sessionManager: { getSessionId: () => "context-session" },
      }),
    ).toBe("pass");
    expect(getAwayModeForContext({})).toBeNull();
    expect(
      getAwayModeForContext({
        sessionManager: {
          getSessionId: () => {
            throw new Error("no session");
          },
        },
      }),
    ).toBeNull();
  });

  it("shares mode and advisor probe with an independently evaluated copy", async () => {
    setAwayMode("fresh-copy-session", "disable");
    setAdvisorConfiguredProbe(() => true);
    const freshCopy = await import(
      /* @vite-ignore */ `./away-state.mjs?fresh-copy=${process.pid}-${Date.now()}`
    );
    expect(freshCopy.getAwayMode("fresh-copy-session")).toBe("disable");
    expect(freshCopy.advisorIsConfigured()).toBe(true);
  });

  it("advisor probe: absent=false, true passes, broken probe=false", () => {
    expect(advisorIsConfigured()).toBe(false);
    setAdvisorConfiguredProbe(() => true);
    expect(advisorIsConfigured()).toBe(true);
    setAdvisorConfiguredProbe(() => {
      throw new Error("boom");
    });
    expect(advisorIsConfigured()).toBe(false);
    setAdvisorConfiguredProbe(null);
    expect(advisorIsConfigured()).toBe(false);
  });

  describe("note wording", () => {
    it("ask_user disable: flat unavailability, no autonomy nudge", () => {
      const note = awayAskUserNote({ mode: "disable", advisorHint: true });
      expect(note).toContain("/away disable");
      expect(note).not.toContain("decide by yourself");
      // disable never hints (the note is built by the CALLER with the
      // flag, but the disable text itself must not carry the hint).
      expect(note).not.toContain("ask_advisor");
    });

    it("ask_user pass: autonomy nudge, hint only when advisor configured", () => {
      const base = awayAskUserNote({ mode: "pass", advisorHint: false });
      expect(base).toContain("decide by yourself");
      expect(base).not.toContain("ask_advisor");
      const hint = awayAskUserNote({ mode: "pass", advisorHint: true });
      expect(hint).toContain("ask_advisor");
    });

    it("plan submit: disable sends the plan as text, pass self-approves", () => {
      expect(
        awayPlanSubmitNote({ mode: "disable", advisorHint: false }),
      ).toContain("plain text");
      const pass = awayPlanSubmitNote({ mode: "pass", advisorHint: true });
      expect(pass).toContain("self-approved");
      expect(pass).toContain("ask_advisor");
    });

    it("dangerous: disable rejects hard; pass names the policy mechanism", () => {
      const dis = awayDangerousNote({ mode: "disable" });
      expect(dis).toContain("/away disable");
      expect(dis).toContain("rejected");
      const pass = awayDangerousNote({ mode: "pass" });
      expect(pass).toContain("no prompt will open");
      expect(pass).toContain("dangerous: allow");
    });
  });
});
