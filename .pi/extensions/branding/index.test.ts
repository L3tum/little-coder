/**
 * Tests for the fleet web-UI status line in the branding header.
 *
 * Seam: `buildWebUiStatusLine` — the tiny pure helper extracted from
 * buildHeader when the web-UI status line was added. It takes exactly what
 * readWebUiStatus() returns (or null) and a pi Theme, so no extension host,
 * settings file, or state file is needed: the test is fully hermetic.
 */
import { describe, expect, it, vi } from "vitest";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { getWebUiUrl } from "../_shared/webui-state.mjs";
import { buildWebUiStatusLine } from "./index";

// Stub the powerline welcome header so importing the extension never loads
// the vendored fork's real module (no session/cwd reads in tests).
vi.mock("../powerline-footer-unified/welcome.ts", () => ({
  WelcomeHeader: class {
    render(): string[] {
      return [];
    }
    invalidate(): void {}
  },
  discoverLoadedCounts: () => 0,
  getRecentSessions: () => [],
  // branding/index.ts consumes the TTL-cached wrappers (welcome.ts) so the
  // per-turn applyBranding does not re-sweep the filesystem every call.
  discoverLoadedCountsCached: () => 0,
  getRecentSessionsCached: () => [],
}));

/** Identity theme: fg/bold return the text unchanged (plain-text asserts). */
const theme = {
  fg: (_color: string, text: string): string => text,
  bold: (text: string): string => text,
} as unknown as Theme;

describe("buildWebUiStatusLine (branding header web-UI status line)", () => {
  it("renders the status line when enabled with a live owner", () => {
    expect(buildWebUiStatusLine({ enabled: true, ownerPid: 4242 }, theme)).toBe(
      `Web UI: ${getWebUiUrl()} (owner pid 4242)`,
    );
  });

  it("renders owner-pending when enabled without a live owner", () => {
    expect(buildWebUiStatusLine({ enabled: true, ownerPid: null }, theme)).toBe(
      `Web UI: ${getWebUiUrl()} (owner pending)`,
    );
  });

  it("renders no line when disabled or the status is unknown", () => {
    expect(
      buildWebUiStatusLine({ enabled: false, ownerPid: null }, theme),
    ).toBeNull();
    expect(
      buildWebUiStatusLine({ enabled: false, ownerPid: 4242 }, theme),
    ).toBeNull();
    expect(buildWebUiStatusLine(null, theme)).toBeNull();
  });

  it("emits the line prefix exactly once (regression)", () => {
    for (const status of [
      { enabled: true, ownerPid: 4242 },
      { enabled: true, ownerPid: null },
    ]) {
      const line = buildWebUiStatusLine(status, theme);
      expect(line).not.toBeNull();
      // exactly one "Web UI: " prefix per rendered line
      expect(line!.split("Web UI: ").length).toBe(2);
    }
  });
});
