#!/usr/bin/env node
// Rise-only coverage ratchet for the .pi/extensions tree.
//
// Reads the istanbul-style summary vitest's `json-summary` coverage reporter
// writes (coverage/coverage-summary.json — configured in vitest.config.ts)
// and compares the totals against the committed floor in
// scripts/coverage-baseline.json. CI fails ONLY when a metric DROPS below
// the floor; measuring and never enforcing let the number drift silently,
// while an aspirational target would just stay red and get ignored.
//
// SCOPE: the summary must come from the scoped run
//     npx vitest run .pi/extensions/ --coverage
// because this baseline was measured over that tree; a full-repo run reports
// different totals and would need re-measuring (see the --update note below on
// floors vs raw measurements). It is NOT a safety scope any more — the bolt and
// launcher suites used to rmSync the real ./pi-bolt-runtime/ and were excluded
// for that reason, but they now run against a copy of bin/ in a temp root.
//
// Usage:
//   node scripts/coverage-ratchet.mjs                 # gate: exit 1 on drops
//   node scripts/coverage-ratchet.mjs --update        # raise (or knowingly
//                                                     # lower) the baseline
//   node scripts/coverage-ratchet.mjs --summary P --baseline P   # alternate paths

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_SUMMARY = join(HERE, "..", "coverage", "coverage-summary.json");
const DEFAULT_BASELINE = join(HERE, "coverage-baseline.json");
const METRICS = ["lines", "statements", "branches", "functions"];
// Tolerance for float/rounding noise only — real movement is far larger.
const EPSILON = 0.01;

function parseArgs(argv) {
  const args = {
    update: false,
    summary: DEFAULT_SUMMARY,
    baseline: DEFAULT_BASELINE,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--update") args.update = true;
    else if (a === "--summary") args.summary = argv[++i];
    else if (a === "--baseline") args.baseline = argv[++i];
    else fail(`coverage-ratchet: unknown argument ${a}`);
  }
  return args;
}

function fail(message) {
  console.error(`\n${message}`);
  process.exit(1);
}

function readJson(path, label) {
  let raw;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    fail(
      `coverage-ratchet: cannot read ${label} at ${path}\n` +
        `  Run coverage first:\n` +
        `    npx vitest run .pi/extensions/ --coverage`,
    );
  }
  return JSON.parse(raw);
}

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

const args = parseArgs(process.argv.slice(2));
const totals = totalsFrom(
  readJson(args.summary, "coverage summary"),
  args.summary,
);
const baseline = readJson(args.baseline, "coverage baseline");

if (args.update) {
  const updates = {};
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
  updates._note = baseline._note ?? updates._note;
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

if (regressions.length === 0) {
  console.log(`coverage-ratchet: OK (rise-only floor held)\n${table}`);
  process.exit(0);
}

fail(
  `coverage-ratchet: coverage DROPPED below the committed floor for: ` +
    `${regressions.join(", ")}\n${table}\n\n` +
    `Coverage must never fall below scripts/coverage-baseline.json.\n` +
    `How to raise it (the usual fix — add tests for the new/changed code):\n` +
    `  1. npx vitest run .pi/extensions/ --coverage\n` +
    `  2. node scripts/coverage-ratchet.mjs --update\n` +
    `  3. commit the raised scripts/coverage-baseline.json with your change\n\n` +
    `If a drop is genuinely intentional (covered code was deleted or moved\n` +
    `out of the measured scope), the same --update flow applies, but the\n` +
    `commit message must explain why the floor went down. Do not silence\n` +
    `this gate by editing the check itself.`,
);
