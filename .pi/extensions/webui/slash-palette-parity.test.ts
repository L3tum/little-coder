/**
 * Source-parity guard for the hand-synced mirrors of pi's built-in data
 * (house pattern: see dmt-parity.test.ts — derive the source of truth from
 * node_modules and check the hand-written mirror against it).
 *
 * SOURCE OF TRUTH (installed pi, version pinned in package.json — as of
 * 0.85.1 the dist is plain tsgo output, NOT minified):
 *   BUILTIN_SLASH_COMMANDS  →  dist/core/slash-commands.js
 *     module-top declaration: `export const BUILTIN_SLASH_COMMANDS = [...]`
 *   THINKING_LEVEL_OPTIONS  →  dist/core/defaults.js
 *     module-top declaration: `export const THINKING_LEVEL_OPTIONS = [...]`
 *     (this is the list the TUI exposes via getAvailableThinkingLevels() when
 *     no model is set; the wider CLI-parsing list in dist/cli/args.js is
 *     separate and is NOT what the web UI mirrors)
 *
 * MIRRORS (hand-maintained; pi does not export these from its public API):
 *   BUILTIN_SLASH   →  ./slash-palette.ts   (header: mirrors
 *                    BUILTIN_SLASH_COMMANDS, "kept in sync by hand")
 *   THINKING_LEVELS →  ./owner-controls.ts  (header: "mirrors pi's
 *                    THINKING_LEVEL_OPTIONS")
 *
 * EXTRACTION: the two arrays are located by their declaration anchor (which
 * must occur exactly once in the file) and parsed with one regex pass over
 * the array body. No pi module is executed and nothing is spawned, so the
 * check is deterministic and fast. If a future pi release moves or renames
 * a declaration, the anchor search fails loudly (naming the anchor and
 * file) instead of silently passing or under-extracting.
 *
 * Note: slash-palette.test.ts additionally re-checks BUILTIN_SLASH at
 * runtime by importing pi's module; this file is the text-extraction guard
 * that also covers the thinking-levels mirror.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { BUILTIN_SLASH } from "./slash-palette.ts";
import { THINKING_LEVELS } from "./owner-controls.ts";

// 3 levels up from .pi/extensions/webui/ = repo root (same layout the
// existing slash-palette.test.ts relies on for its deep import).
const PI_PKG = "../../../node_modules/@earendil-works/pi-coding-agent";
const SLASH_FILE = "dist/core/slash-commands.js";
const DEFAULTS_FILE = "dist/core/defaults.js";
const SLASH_ANCHOR = "export const BUILTIN_SLASH_COMMANDS =";
const THINKING_ANCHOR = "export const THINKING_LEVEL_OPTIONS =";

function readPiDist(relPath: string): string {
  return readFileSync(
    fileURLToPath(new URL(`${PI_PKG}/${relPath}`, import.meta.url)),
    "utf8",
  );
}

/**
 * Slice out the body of the first `[ ... ];` array declared at `anchor`.
 * The anchor must occur exactly once (pi's dist is unminified, but a
 * repeated declaration or a renamed one must fail loudly, not silently).
 */
function extractArrayBody(text: string, anchor: string, file: string): string {
  const first = text.indexOf(anchor);
  expect(
    first,
    `anchor ${JSON.stringify(anchor)} not found in pi's ${file} — did pi move/rename the declaration?`,
  ).toBeGreaterThanOrEqual(0);
  expect(
    text.indexOf(anchor, first + 1),
    `anchor ${JSON.stringify(anchor)} is not unique in pi's ${file} — extraction would be ambiguous`,
  ).toBe(-1);
  const open = text.indexOf("[", first);
  expect(
    open,
    `no array literal after anchor ${JSON.stringify(anchor)} in pi's ${file}`,
  ).toBeGreaterThanOrEqual(0);
  const close = text.indexOf("];", open);
  expect(
    close,
    `no closing '];' for the array at anchor ${JSON.stringify(anchor)} in pi's ${file}`,
  ).toBeGreaterThanOrEqual(0);
  return text.slice(open + 1, close);
}

/**
 * Extract the `name` fields from a BUILTIN_SLASH_COMMANDS-style body.
 * Entries look like `{ name: "quit", description: "..." }`; only the
 * first `name:` string per entry is captured — descriptions and argument
 * hints (also quoted strings) are ignored by design.
 */
function extractCommandNames(body: string): string[] {
  return [...body.matchAll(/\{\s*name:\s*"([^"]*)"/g)].map((m) => m[1]);
}

/**
 * Extract the flat string literals from a THINKING_LEVELS-style body
 * (`["off", "minimal", "low", "medium", "high"]` — strings only).
 */
function extractLevelValues(body: string): string[] {
  return [...body.matchAll(/"([^"]*)"/g)].map((m) => m[1]);
}

/**
 * Builtins the web UI intentionally does NOT show in the terminal group.
 *
 * As of pi 0.83.0 this is EMPTY: slash-palette.ts documents the complete
 * BUILTIN_SLASH_COMMANDS list with no filtering. If a builtin is ever
 * deliberately hidden from the palette, its name goes here — and it must
 * still exist in pi's list (asserted below), so a typo cannot silently
 * mask a real gap.
 */
const EXCLUDED_BUILTINS: readonly string[] = [];

describe("slash-palette source parity (vs installed pi dist text)", () => {
  let piBuiltinNames: string[];
  let piThinkingLevels: string[];

  beforeAll(() => {
    piBuiltinNames = extractCommandNames(
      extractArrayBody(readPiDist(SLASH_FILE), SLASH_ANCHOR, SLASH_FILE),
    );
    piThinkingLevels = extractLevelValues(
      extractArrayBody(
        readPiDist(DEFAULTS_FILE),
        THINKING_ANCHOR,
        DEFAULTS_FILE,
      ),
    );
  });

  it("pi source extraction is sane (anchors resolve to real, unique data)", () => {
    // Guard the guard: an extraction change that captures nothing (or
    // garbage) fails here before it can make the mirror assertions pass.
    expect(
      piBuiltinNames.length,
      "no names extracted from BUILTIN_SLASH_COMMANDS",
    ).toBeGreaterThan(0);
    expect(
      new Set(piBuiltinNames).size,
      `duplicate names extracted from pi: ${piBuiltinNames.join(", ")}`,
    ).toBe(piBuiltinNames.length);
    // Stable text anchors for the current pi layout.
    expect(piBuiltinNames).toContain("compact");
    expect(piBuiltinNames).toContain("new");
    expect(
      piThinkingLevels.length,
      "no values extracted from THINKING_LEVELS",
    ).toBeGreaterThan(0);
    expect(
      new Set(piThinkingLevels).size,
      `duplicate values extracted from THINKING_LEVELS: ${piThinkingLevels.join(", ")}`,
    ).toBe(piThinkingLevels.length);
    expect(piThinkingLevels).toContain("off");
    expect(piThinkingLevels).toContain("high");
  });

  it("EXCLUDED_BUILTINS only names builtins that actually exist in pi", () => {
    const unknown = EXCLUDED_BUILTINS.filter(
      (n) => !piBuiltinNames.includes(n),
    );
    expect(
      unknown,
      `EXCLUDED_BUILTINS entries that pi does not define: ${unknown.join(", ")}`,
    ).toEqual([]);
  });

  it("every non-excluded pi builtin appears in the mirror", () => {
    const mirrorNames = new Set(BUILTIN_SLASH.map((e) => e.name));
    const expected = piBuiltinNames.filter(
      (n) => !EXCLUDED_BUILTINS.includes(n),
    );
    const missing = expected.filter((n) => !mirrorNames.has(n));
    expect(
      missing,
      `builtins present in pi but missing from BUILTIN_SLASH in slash-palette.ts: ${missing.join(", ")}`,
    ).toEqual([]);
  });

  it("no stale mirror entries (every mirror builtin exists in pi)", () => {
    const piNames = new Set(
      piBuiltinNames.filter((n) => !EXCLUDED_BUILTINS.includes(n)),
    );
    const stale = BUILTIN_SLASH.map((e) => e.name).filter(
      (n) => !piNames.has(n),
    );
    expect(
      stale,
      `BUILTIN_SLASH entries no longer in pi's BUILTIN_SLASH_COMMANDS (stale): ${stale.join(", ")}`,
    ).toEqual([]);
  });

  it("thinking levels match pi exactly (order-insensitive set equality)", () => {
    // Chosen contract: SET equality (the order of getThinking().levels is
    // not part of the mirror's contract), with duplicate-freeness asserted
    // on both sides so set equality implies list equality.
    expect(
      [...new Set(THINKING_LEVELS)].length,
      "duplicate in mirror THINKING_LEVELS",
    ).toBe(THINKING_LEVELS.length);
    expect(
      [...new Set(piThinkingLevels)].length,
      "duplicate in pi THINKING_LEVELS",
    ).toBe(piThinkingLevels.length);
    const missing = piThinkingLevels.filter(
      (l) => !THINKING_LEVELS.includes(l as any),
    );
    const stale = [...THINKING_LEVELS].filter(
      (l) => !piThinkingLevels.includes(l),
    );
    expect(
      [...missing, ...stale],
      `thinking-level drift — missing from mirror: ${missing.join(", ") || "(none)"}; stale in mirror: ${stale.join(", ") || "(none)"}`,
    ).toEqual([]);
  });

  it("extractors work on synthetic sources and reject unknown anchors (self-test)", () => {
    const fakeSlashes = [
      'import { X } from "y.js";',
      "export const BUILTIN_SLASH_COMMANDS = [",
      '  { name: "compact", description: "a \\"quoted\\" hint" },',
      '  { name: "new", description: "d" },',
      "];",
    ].join("\n");
    const body = extractArrayBody(fakeSlashes, SLASH_ANCHOR, "fake");
    expect(extractCommandNames(body)).toEqual(["compact", "new"]);

    const fakeLevels =
      'export const THINKING_LEVEL_OPTIONS = ["off", "low"];\n';
    expect(
      extractLevelValues(extractArrayBody(fakeLevels, THINKING_ANCHOR, "fake")),
    ).toEqual(["off", "low"]);

    expect(() =>
      extractArrayBody("nothing here", SLASH_ANCHOR, "fake"),
    ).toThrow(/not found/);
    expect(() =>
      extractArrayBody(
        `${SLASH_ANCHOR} []\nx\n${SLASH_ANCHOR} []`,
        SLASH_ANCHOR,
        "fake",
      ),
    ).toThrow(/not unique/);
  });
});
