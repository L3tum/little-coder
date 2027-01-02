#!/usr/bin/env node
// Rise-only coverage ratchet for the full Vitest suite (.pi/extensions,
// bin/, and scripts/, with declaration-only files excluded).
//
// Reads the istanbul-style summary vitest's `json-summary` coverage reporter
// writes (coverage/coverage-summary.json — configured in vitest.config.ts)
// and compares both aggregate totals and optional per-file floors against
// scripts/coverage-baseline.json. The `files` map uses repo-relative source
// paths and metric floors; a missing critical file is a failure, not a pass.
// CI fails ONLY when a metric DROPS below a floor; measuring and never
// enforcing let the number drift silently, while an aspirational target
// would just stay red and get ignored.
//
// SCOPE: generate the unit summary with `npm run test:coverage:unit` (the full
// Vitest suite). The bolt/launcher suites run against temporary copies of
// bin/, so including them does not mutate the real runtime tree. Spawned/E2E
// coverage is instrumented separately by `npm run test:coverage:e2e`; test:all
// gates coverage/e2e/coverage-summary.json with coverage-e2e-baseline.json.
//
// Usage:
//   node scripts/coverage-ratchet.mjs                 # gate: exit 1 on drops
//   node scripts/coverage-ratchet.mjs --update        # raise (or knowingly
//                                                     # lower) aggregate and
//                                                     # per-file baselines
//   node scripts/coverage-ratchet.mjs --summary P --baseline P   # alternate paths

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");
const DEFAULT_SUMMARY = join(ROOT, "coverage", "coverage-summary.json");
const DEFAULT_BASELINE = join(HERE, "coverage-baseline.json");
const METRICS = ["lines", "statements", "branches", "functions"];
// Tolerance for float/rounding noise only — real movement is far larger.
const EPSILON = 0.01;

/** @typedef {Record<string, any>} JsonObject */

/**
 * @param {string[]} argv
 * @returns {{ update: boolean, summary: string, baseline: string }}
 */
function parseArgs(argv) {
  /** @type {{ update: boolean, summary: string, baseline: string }} */
  const args = {
    update: false,
    summary: DEFAULT_SUMMARY,
    baseline: DEFAULT_BASELINE,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--update") args.update = true;
    else if (a === "--summary" || a === "--baseline") {
      const value = argv[++i];
      if (value === undefined) fail(`coverage-ratchet: ${a} requires a path`);
      if (a === "--summary") args.summary = value;
      else args.baseline = value;
    } else fail(`coverage-ratchet: unknown argument ${a}`);
  }
  return args;
}

/**
 * @param {string} message
 * @returns {never}
 */
function fail(message) {
  console.error(`\n${message}`);
  process.exit(1);
}

/**
 * @param {string} path
 * @param {string} label
 * @returns {JsonObject}
 */
function readJson(path, label) {
  let raw;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    fail(
      `coverage-ratchet: cannot read ${label} at ${path}\n` +
        `  Run coverage first:\n` +
        `    npm run test:coverage`,
    );
  }
  return JSON.parse(raw);
}

/**
 * @param {JsonObject} summary
 * @param {string} path
 * @returns {Record<string, number>}
 */
function totalsFrom(summary, path) {
  const total = summary && summary.total;
  for (const metric of METRICS) {
    if (!total || typeof total[metric]?.pct !== "number") {
      fail(
        `coverage-ratchet: ${path} has no total.${metric}.pct — ` +
          `did the run use the json-summary reporter (vitest.config.ts coverage.reporter)?`,
      );
    }
  }
  return Object.fromEntries(METRICS.map((m) => [m, total[m].pct]));
}

/** @param {string} path */
function repoRelative(path) {
  const normalized = String(path).split(String.fromCharCode(92)).join("/");
  if (isAbsolute(path))
    return relative(ROOT, path).split(String.fromCharCode(92)).join("/");
  return normalized.startsWith("./") ? normalized.slice(2) : normalized;
}

/**
 * @param {JsonObject} summary
 * @param {string} file
 */
function fileSummaryEntry(summary, file) {
  const wanted = repoRelative(file);
  const keys = Object.keys(summary ?? {}).filter((key) => key !== "total");
  const exact = keys.find((key) => repoRelative(key) === wanted);
  // Vitest normally writes absolute keys. The suffix fallback also makes the
  // check usable with summaries produced by another checkout/root.
  const key =
    exact ??
    keys.find((candidate) => repoRelative(candidate).endsWith(`/${wanted}`));
  return key ? { key, data: summary[key] } : null;
}

/** @param {JsonObject} baseline */
function perFileFloors(baseline) {
  const files = baseline.files ?? baseline.perFile;
  if (files === undefined) return [];
  if (!files || typeof files !== "object" || Array.isArray(files))
    fail("coverage-ratchet: files/perFile baseline must be an object");
  return Object.entries(files).map(([file, floors]) => {
    if (!floors || typeof floors !== "object" || Array.isArray(floors))
      fail(`coverage-ratchet: per-file floor for ${file} must be an object`);
    const metrics = METRICS.filter((metric) => Object.hasOwn(floors, metric));
    if (metrics.length === 0)
      fail(
        `coverage-ratchet: per-file floor for ${file} has no coverage metrics`,
      );
    for (const metric of metrics) {
      if (typeof floors[metric] !== "number")
        fail(
          `coverage-ratchet: per-file ${file}.${metric} floor must be numeric`,
        );
    }
    return { file, floors, metrics };
  });
}

/**
 * @param {JsonObject} summary
 * @param {JsonObject} baseline
 * @returns {string[]}
 */
function perFileRegressions(summary, baseline) {
  const failures = [];
  for (const { file, floors, metrics } of perFileFloors(baseline)) {
    const entry = fileSummaryEntry(summary, file);
    if (!entry) {
      failures.push(`${file} (missing from coverage summary)`);
      continue;
    }
    for (const metric of metrics) {
      const actual = entry.data?.[metric]?.pct;
      if (typeof actual !== "number") {
        failures.push(`${file}.${metric} (missing from coverage summary)`);
        continue;
      }
      if (actual < floors[metric] - EPSILON)
        failures.push(
          `${file}.${metric}: ${actual.toFixed(2)}% < floor ${floors[metric].toFixed(2)}%`,
        );
    }
  }
  return failures;
}

/**
 * @param {JsonObject} summary
 * @param {JsonObject} baseline
 * @returns {JsonObject}
 */
function updatedPerFileBaseline(summary, baseline) {
  const key =
    baseline.files !== undefined
      ? "files"
      : baseline.perFile !== undefined
        ? "perFile"
        : null;
  if (!key) return {};
  /** @type {Record<string, any>} */
  const updates = {};
  for (const { file, floors } of perFileFloors(baseline)) {
    const entry = fileSummaryEntry(summary, file);
    if (!entry)
      fail(
        `coverage-ratchet: cannot update ${file}; it is missing from the summary`,
      );
    updates[file] = {};
    for (const metric of METRICS) {
      if (typeof floors[metric] !== "number") continue;
      const pct = entry.data?.[metric]?.pct;
      if (typeof pct !== "number")
        fail(
          `coverage-ratchet: cannot update ${file}.${metric}; summary value is missing`,
        );
      updates[file][metric] = pct;
    }
  }
  return { [key]: updates };
}

const args = parseArgs(process.argv.slice(2));
const summary = readJson(args.summary, "coverage summary");
const totals = totalsFrom(summary, args.summary);
const baseline = readJson(args.baseline, "coverage baseline");

if (args.update) {
  /** @type {Record<string, any>} */
  const updates = {};
  /** @type {string[]} */
  const changes = [];
  for (const metric of METRICS) {
    updates[metric] = totals[metric];
    const prev = baseline[metric];
    if (typeof prev === "number" && Math.abs(prev - totals[metric]) > EPSILON) {
      changes.push(
        `  ${metric}: ${prev.toFixed(2)} -> ${totals[metric].toFixed(2)}`,
      );
    }
  }
  Object.assign(updates, updatedPerFileBaseline(summary, baseline));
  if (baseline._note !== undefined) updates._note = baseline._note;
  writeFileSync(args.baseline, JSON.stringify(updates, null, 2) + "\n");
  console.log(`coverage-ratchet: baseline rewritten at ${args.baseline}`);
  for (const line of changes) console.log(line);
  const lowered = METRICS.filter(
    (m) => typeof baseline[m] === "number" && totals[m] < baseline[m] - EPSILON,
  );
  if (lowered.length > 0) {
    console.warn(
      `\nWARNING: the floor was LOWERED for: ${lowered.join(", ")}.\n` +
        `The ratchet only rises by default — prefer adding tests until the\n` +
        `totals go UP. A deliberate drop must be justified in the commit\n` +
        `message next to the scripts/coverage-baseline.json diff.`,
    );
  }
  process.exit(0);
}

const regressions = METRICS.filter(
  (metric) =>
    typeof baseline[metric] !== "number" ||
    totals[metric] < baseline[metric] - EPSILON,
);

const table = METRICS.map(
  (metric) =>
    `  ${metric.padEnd(11)} ${totals[metric].toFixed(2)}%  (floor ${
      typeof baseline[metric] === "number" ? baseline[metric].toFixed(2) : "?"
    }%)`,
).join("\n");

const fileRegressions = perFileRegressions(summary, baseline);
const fileFloorCount = perFileFloors(baseline).length;
if (regressions.length === 0 && fileRegressions.length === 0) {
  console.log(
    `coverage-ratchet: OK (rise-only floor held${
      fileFloorCount > 0 ? `; ${fileFloorCount} per-file floors` : ""
    })\n${table}`,
  );
  process.exit(0);
}

const failureReasons = [
  ...(regressions.length > 0
    ? [`aggregate metrics: ${regressions.join(", ")}`]
    : []),
  ...fileRegressions.map((failure) => `per-file ${failure}`),
];

fail(
  `coverage-ratchet: coverage DROPPED below the committed floor\n` +
    `${failureReasons.join("\n")}\n${table}\n\n` +
    `Coverage must never fall below scripts/coverage-baseline.json.\n` +
    `How to raise it (the usual fix — add tests for the new/changed code):\n` +
    `  1. npm run test:coverage\n` +
    `  2. node scripts/coverage-ratchet.mjs --update\n` +
    `  3. commit the raised scripts/coverage-baseline.json with your change\n\n` +
    `If a drop is genuinely intentional (covered code was deleted or moved\n` +
    `out of the measured scope), the same --update flow applies, but the\n` +
    `commit message must explain why the floor went down. Do not silence\n` +
    `this gate by editing the check itself.`,
);
