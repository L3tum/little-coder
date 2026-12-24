// Mechanically-enforced edge policy for .pi/extensions (the stand-in for
// the ESLint wiring in eslint-plugin-extension-imports.mjs' header — the
// flat-config file is currently user WIP, so this test is what makes the
// boundary real in CI):
//
//   1. No production file in one extension may import from another
//      extension's directory. Exceptions ONLY through documented service
//      barrels (the `ALLOWED_EDGES` list). Test files are exempt (they may
//      white-box / vi.mock neighbours).
//   2. New _shared/ → extension upward edges are forbidden: the set of
//      upward edges is snapshotted (KNOWN_UPWARD_EDGES) and must not grow.
//
// When an upward edge in the snapshot is removed, delete its line here too
// (the test asserts no NEW edges, so shrinking is always green).
import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, posix, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { RuleTester } from "eslint";
import extensionImportsPlugin from "./eslint-plugin-extension-imports.mjs";

const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
const extRoot = join(repoRoot, ".pi", "extensions");

/** import/export-from/dynamic-import/require specifiers in `src`. */
function specifiers(src: string): string[] {
  const out: string[] = [];
  const re = /(?:from\s*|import\s*\(\s*|require\s*\(\s*)["']([^"']+)["']/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src))) out.push(m[1]);
  return out;
}

function walk(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry.startsWith(".")) continue;
    const p = join(dir, entry);
    if (statSync(p).isDirectory()) files.push(...walk(p));
    else if (/\.(?:mts|ts|mjs)$/.test(entry)) files.push(p);
  }
  return files;
}

const isTestFile = (rel: string) =>
  /\.test\.[cm]?[jt]sx?$/.test(rel) || rel.includes("/__tests__/");

/** Extension owning a path relative to .pi/extensions (its dir name). */
function ownerOf(rel: string): string | null {
  const parts = rel.split("/");
  return parts.length > 1 ? parts[0] : null;
}

/** Extension directory a relative specifier targets from `rel`, or null. */
function targetOf(rel: string, spec: string): string | null {
  if (!spec.startsWith("./") && !spec.startsWith("../")) return null;
  const joined = posix.normalize(
    posix.dirname(rel.split("\\").join("/")) + "/" + spec,
  );
  // Escaping the extensions root entirely (../ out of .pi/extensions) is
  // not an inter-extension edge.
  if (joined.startsWith("..")) return null;
  const slash = joined.indexOf("/");
  return slash === -1 ? null : joined.slice(0, slash);
}

/**
 * Documented seams allowed to cross an extension boundary (production
 * code). Entries are "<importer-relative-path>|<specifier>" — exact
 * strings, so removing a seam's use also requires deleting its exception.
 */
const ALLOWED_EDGES: string[] = [
  // powerline-footer-unified/welcome.ts — the vendored footer fork's welcome
  // header, the single sanctioned cross-extension import from branding (the
  // npm pi-powerline-footer dependency was pruned in favor of the fork).
  "branding/index.ts|../powerline-footer-unified/welcome.ts",
  // subagent/api.ts — the documented service barrel of the subagent
  // extension (register/lookup for the subagent tool surface).
  "mode-commands/pipeline.ts|../subagent/api.js",
  "workflow-runner/runner.ts|../subagent/api.js",
  "workflow-runner/workflow-editor-render.ts|../subagent/api.js",
  "workflow-runner/workflow-editor-rows.ts|../subagent/api.js",
  "workflow-runner/workflow-editor.ts|../subagent/api.js",
  "webui/index.ts|../subagent/api.ts",
  "ralph-loop/run.ts|../subagent/api.js",
  // advisor/consult.ts — the one-shot advisor consultation runs through the
  // subagent runner (one-shot -p child pi + --model override + --tools
  // allowlist + slot/retry machinery) instead of hand-rolled provider calls.
  "advisor/consult.ts|../subagent/api.js",
];

/**
 * KNOWN _shared → extension upward edges (importer|specifier). Must not
 * GROW; shrink by deleting lines. These are the findings of the
 * architecture review — fixing them (moving the symbols into leaves) is
 * follow-up work, tracked in the boundary report.
 */
const KNOWN_UPWARD_EDGES: string[] = [
  "mode-prompts.ts|../plan-mode/planning-prompt.js",
  "skill-catalog.ts|../skill-inject/frontmatter.ts",
  "pipeline-progress.ts|../subagent/api.js",
];

describe("extension import boundary (edge policy)", () => {
  const files = walk(extRoot).map((p) => relative(extRoot, p));

  it("no production cross-extension imports beyond the documented seams", () => {
    const violations: string[] = [];
    for (const rel of files) {
      const owner = ownerOf(rel);
      if (owner === null || owner === "_shared") continue;
      if (isTestFile(rel)) continue;
      const src = readFileSync(join(extRoot, rel), "utf8");
      for (const spec of specifiers(src)) {
        const target = targetOf(rel, spec);
        if (target === null || target === owner || target === "_shared")
          continue;
        const edge = `${rel}|${spec}`;
        if (!ALLOWED_EDGES.includes(edge))
          violations.push(`${rel} -> ${spec} (into ${target}/)`);
      }
    }
    expect(violations).toEqual([]);
  });

  it("no NEW _shared -> extension upward edges", () => {
    const upward: string[] = [];
    for (const rel of files) {
      if (!rel.startsWith("_shared/")) continue;
      const bare = rel.slice("_shared/".length);
      if (isTestFile(bare)) continue;
      const src = readFileSync(join(extRoot, rel), "utf8");
      for (const spec of specifiers(src)) {
        const target = targetOf(rel, spec);
        if (target !== null && target !== "_shared")
          upward.push(`${bare}|${spec}`);
      }
    }
    const newEdges = upward.filter((e) => !KNOWN_UPWARD_EDGES.includes(e));
    expect(newEdges).toEqual([]);
  });

  it("the moved symbols' leaves import nothing from extensions (pure by construction)", () => {
    // The five leaves created by the boundary refactor must stay
    // extension-free in BOTH directions of the regex scan above; this is a
    // cheap belt-and-braces restatement with explicit names.
    for (const leaf of [
      "_shared/parse-boolean.ts",
      "_shared/token-limit-error.ts",
      "_shared/bash-segments.ts",
      "_shared/bash-output.ts",
      "_shared/audio-cues.ts",
    ]) {
      const src = readFileSync(join(extRoot, leaf), "utf8");
      const upward = specifiers(src).filter(
        (s) => targetOf(leaf, s) !== null && targetOf(leaf, s) !== "_shared",
      );
      expect(upward, `${leaf} must not import from extensions`).toEqual([]);
    }
  });
});

// RuleTester unit coverage for the ESLint plugin itself, so the rule logic
// (allow entries, test-file exemption, both directions) is verified
// independently of the repo scan above.
describe("eslint-plugin-extension-imports rules", () => {
  const ruleTester = new RuleTester({
    languageOptions: { ecmaVersion: 2022, sourceType: "module" },
  });

  it("no-cross-extension-import flags and allows correctly", () => {
    const rule = extensionImportsPlugin.rules[
      "no-cross-extension-import"
    ] as never;
    ruleTester.run("no-cross-extension-import", rule, {
      valid: [
        {
          // into _shared — the required direction for shared code.
          code: 'import { x } from "../_shared/leaf.ts";',
          filename: "/repo/.pi/extensions/alpha/index.ts",
        },
        {
          // same-extension import.
          code: 'import { y } from "./helper.js";',
          filename: "/repo/.pi/extensions/alpha/index.ts",
        },
        {
          code: 'import { z } from "../beta/api.js";',
          filename: "/repo/.pi/extensions/alpha/index.ts",
          options: [{ allow: ["beta/api"] }],
        },
        {
          // test files may cross.
          code: 'import { w } from "../beta/index.ts";',
          filename: "/repo/.pi/extensions/alpha/index.test.ts",
        },
        {
          code: 'import { pi } from "@earendil-works/pi-coding-agent";',
          filename: "/repo/.pi/extensions/alpha/index.ts",
        },
      ],
      invalid: [
        {
          code: 'import { x } from "../beta/index.ts";',
          filename: "/repo/.pi/extensions/alpha/index.ts",
          errors: [{ messageId: "cross" }],
        },
        {
          code: 'export { s } from "../beta/seg.ts";',
          filename: "/repo/.pi/extensions/alpha/index.ts",
          errors: [{ messageId: "cross" }],
        },
        {
          code: 'const m = await import("../beta/tool.js");',
          filename: "/repo/.pi/extensions/alpha/index.ts",
          errors: [{ messageId: "cross" }],
        },
      ],
    });
  });

  it("shared-no-extension-import flags upward edges only from _shared", () => {
    const rule = extensionImportsPlugin.rules[
      "shared-no-extension-import"
    ] as never;
    ruleTester.run("shared-no-extension-import", rule, {
      valid: [
        {
          code: 'import { a } from "./other-leaf.ts";',
          filename: "/repo/.pi/extensions/_shared/leaf.ts",
        },
        {
          code: 'import { b } from "../alpha/index.ts";',
          filename: "/repo/.pi/extensions/beta/index.ts",
        },
      ],
      invalid: [
        {
          code: 'import { c } from "../plan-mode/prompt.js";',
          filename: "/repo/.pi/extensions/_shared/prompts.ts",
          errors: [{ messageId: "upward" }],
        },
      ],
    });
  });
});
