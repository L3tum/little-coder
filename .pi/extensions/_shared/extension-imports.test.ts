// Mechanically-enforced edge policy for .pi/extensions. The ESLint config
// and this scan import SOURCE_EXTENSIONS and ALLOWED_EDGES from the plugin,
// so file coverage and exceptions cannot drift between the two gates:
//
//   1. No production file in one extension may import from another
//      extension's directory. Only exact ALLOWED_EDGES pairs are exempt.
//      Test files are exempt (they may white-box / vi.mock neighbours).
//   2. _shared/ → extension upward edges are errors, with no snapshot or
//      grandfather list. Pure implementations belong in _shared leaves.
import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, posix, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { RuleTester } from "eslint";
// @ts-expect-error -- untyped JavaScript policy fixture
import extensionImportsPlugin from "./eslint-plugin-extension-imports.mjs";
import {
  ALLOWED_EDGES,
  SOURCE_EXTENSIONS,
  // @ts-expect-error -- untyped JavaScript policy fixture
} from "./eslint-plugin-extension-imports.mjs";

const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
const extRoot = join(repoRoot, ".pi", "extensions");
const sourceExtensionPattern = new RegExp(
  `\\.(?:${SOURCE_EXTENSIONS.join("|")})$`,
);

/** import/export-from/dynamic-import/require specifiers in `src`. */
export function specifiers(src: string): string[] {
  const out: string[] = [];
  const re =
    /\b(?:from\s*|import\s*\(\s*|require\s*\(\s*|import\s+)["']([^"']+)["']/g;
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
    else if (sourceExtensionPattern.test(entry)) files.push(p);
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

describe("extension import boundary (edge policy)", () => {
  const files = walk(extRoot).map((p) =>
    relative(extRoot, p).split("\\").join("/"),
  );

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

  it("no _shared -> extension upward edges", () => {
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
    expect(upward).toEqual([]);
  });

  it("scans side-effect imports and every linted source extension", () => {
    expect(
      specifiers(`
        import "../beta/side-effect.js";
        import { named } from "../beta/named.ts";
        export * from "../beta/reexport.mjs";
        const dynamic = await import("../beta/dynamic.cjs");
        const required = require("../beta/required.cts");
      `),
    ).toEqual([
      "../beta/side-effect.js",
      "../beta/named.ts",
      "../beta/reexport.mjs",
      "../beta/dynamic.cjs",
      "../beta/required.cts",
    ]);
    for (const extension of ["js", "cjs", "cts", ...SOURCE_EXTENSIONS]) {
      expect(sourceExtensionPattern.test(`index.${extension}`)).toBe(true);
    }
  });

  it("the moved symbols' leaves import nothing from extensions (pure by construction)", () => {
    // Keep the extracted leaves extension-free in both directions of the
    // regex scan above; this is a cheap belt-and-braces restatement.
    for (const leaf of [
      "_shared/parse-boolean.ts",
      "_shared/token-limit-error.ts",
      "_shared/bash-segments.ts",
      "_shared/bash-output.ts",
      "_shared/audio-cues.ts",
      "_shared/planning-prompt.ts",
      "_shared/skill-frontmatter.ts",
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
          // The canonical exception is exact and also works for a
          // side-effect-only import.
          code: 'import "../powerline-footer-unified/welcome.ts";',
          filename: "/repo/.pi/extensions/branding/index.ts",
          options: [{ allow: ALLOWED_EDGES }],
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
        {
          // An exception for branding/index.ts does not allow another
          // importer to reach the same target.
          code: 'import "../powerline-footer-unified/welcome.ts";',
          filename: "/repo/.pi/extensions/other/index.ts",
          errors: [{ messageId: "cross" }],
        },
        {
          // The retired subagent/api exception is not silently revived.
          code: 'import "../subagent/api.js";',
          filename: "/repo/.pi/extensions/alpha/index.ts",
          errors: [{ messageId: "cross" }],
        },
        {
          code: 'import "../beta/index.js";',
          filename: "/repo/.pi/extensions/alpha/index.js",
          errors: [{ messageId: "cross" }],
        },
        {
          code: 'const beta = require("../beta/index.js");',
          filename: "/repo/.pi/extensions/alpha/index.cjs",
          errors: [{ messageId: "cross" }],
        },
        {
          code: 'import "../beta/index.js";',
          filename: "/repo/.pi/extensions/alpha/index.cts",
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
