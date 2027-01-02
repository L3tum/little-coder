import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const SCRIPT = fileURLToPath(
  new URL("./coverage-ratchet.mjs", import.meta.url),
);
const ROOT = fileURLToPath(new URL("../", import.meta.url));
const METRICS = ["lines", "statements", "branches", "functions"];

/** @param {number} pct */
function metricSet(pct) {
  return Object.fromEntries(METRICS.map((metric) => [metric, { pct }]));
}

/**
 * @param {number} totalPct
 * @param {number} filePct
 * @param {string | null} [key]
 */
function makeSummary(totalPct, filePct, key = "critical.ts") {
  return {
    total: metricSet(totalPct),
    ...(key ? { [key]: metricSet(filePct) } : {}),
  };
}

/** @param {number} [fileFloor] */
function makeBaseline(fileFloor = 80) {
  return {
    lines: 50,
    statements: 50,
    branches: 50,
    functions: 50,
    files: {
      "critical.ts": Object.fromEntries(
        METRICS.map((metric) => [metric, fileFloor]),
      ),
    },
    _note: "test fixture",
  };
}

/** @type {string} */
let directory = "";
/** @type {string} */
let summaryPath = "";
/** @type {string} */
let baselinePath = "";

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "coverage-ratchet-test-"));
  summaryPath = join(directory, "summary.json");
  baselinePath = join(directory, "baseline.json");
});

afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

/**
 * @param {any} summary
 * @param {any} baseline
 * @param {string[]} [extraArgs]
 */
function run(summary, baseline, extraArgs = []) {
  writeFileSync(summaryPath, JSON.stringify(summary));
  writeFileSync(baselinePath, JSON.stringify(baseline));
  return spawnSync(
    process.execPath,
    [
      SCRIPT,
      "--summary",
      summaryPath,
      "--baseline",
      baselinePath,
      ...extraArgs,
    ],
    { encoding: "utf8" },
  );
}

describe("coverage ratchet per-file enforcement", () => {
  it("fails a zero-covered critical file when aggregate totals pass", () => {
    const result = run(makeSummary(90, 0), makeBaseline(80));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("per-file critical.ts.lines");
    expect(result.stderr).toContain("0.00% < floor 80.00%");
  });

  it("accepts absolute summary keys when all per-file floors hold", () => {
    const absoluteKey = join(ROOT, "critical.ts");
    const result = run(makeSummary(90, 90, absoluteKey), makeBaseline(80));
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(
      "OK (rise-only floor held; 1 per-file floors)",
    );
  });

  it("normalizes Windows-style summary keys", () => {
    const windowsKey = ["C:", "repo", "critical.ts"].join(
      String.fromCharCode(92),
    );
    const result = run(makeSummary(90, 90, windowsKey), makeBaseline(80));
    expect(result.status).toBe(0);
  });

  it("rejects a missing critical file instead of letting aggregate totals pass", () => {
    const result = run(makeSummary(90, 90, null), makeBaseline(80));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "critical.ts (missing from coverage summary)",
    );
  });

  it("still rejects aggregate metric regressions", () => {
    const result = run(makeSummary(40, 90), makeBaseline(80));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("aggregate metrics: lines");
  });

  it("updates aggregate and per-file floors without dropping critical entries", () => {
    const result = run(makeSummary(92, 93), makeBaseline(10), ["--update"]);
    expect(result.status).toBe(0);
    const updated = JSON.parse(readFileSync(baselinePath, "utf8"));
    expect(updated.lines).toBe(92);
    expect(updated.files["critical.ts"].lines).toBe(93);
    expect(updated.files["critical.ts"].functions).toBe(93);
    expect(updated._note).toBe("test fixture");
  });
});
