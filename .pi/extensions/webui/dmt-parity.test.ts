/**
 * Declaration-parity guard for the hand-written `.d.mts` files in this
 * directory.
 *
 * CONTRACT (value exports only — "nothing else"):
 *   A. every runtime value export of the `.mjs` is declared in the
 *      sibling `.d.mts` (as a value declaration or, for the
 *      runtime→declaration direction, a type-only declaration counts as
 *      "declared" too);
 *   B. every value declaration in the `.d.mts` exists at runtime in the
 *      `.mjs`.
 *
 * Type-only declarations (`export interface`, `export type X =`,
 * `export type { ... }`) have no runtime counterpart and are therefore
 * exempt from assertion B — they never fail for being "missing at
 * runtime". They are still counted as declared for assertion A, since a
 * type export is a legitimate way to keep a name from being flagged
 * undeclared when a future `.mjs` change turns it into a value (rare,
 * but cheap to allow).
 *
 * Comment handling: `//` and `/* ... *\/` comments are STRIPPED from the
 * declaration text before any regex runs (chosen over anchoring, because
 * the docs in these files freely mention export syntax and names in
 * prose). These `.d.mts` files contain no string literals, so naive
 * `//`-to-EOL stripping cannot corrupt string contents.
 *
 * Patterns recognized as VALUE declarations: `export function|const|
 * class|let|var NAME`, `export declare function|const|class NAME`
 * (the `declare` modifier is accepted even though the current files use
 * bare `export const`/`export function`), and brace lists
 * `export { a, b as c }` where `b as c` maps to runtime name `c` and
 * entries prefixed `type` (e.g. `export { type Foo, bar }`) are skipped.
 * No `export default` occurs in these files; if one is ever added the
 * regex set below needs a `export\s+default` case (name: "default").
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import * as serverMod from "./server.mjs";
import * as serverAuthMod from "./server-auth.mjs";
import * as serverFleetMod from "./server-fleet.mjs";
import * as serverSseMod from "./server-sse.mjs";
import * as serverOpsMod from "./server-ops.mjs";
import * as serverStaticMod from "./server-static.mjs";
import * as serverTailMod from "./server-tail.mjs";
import * as fleetMod from "./fleet-bridge.mjs";
import * as stateMod from "../_shared/webui-state.mjs";
import * as workflowDefMod from "../_shared/workflow-def.mjs";
import * as workflowCoreMod from "../_shared/workflow-core.mjs";
import * as workflowValidationMod from "../_shared/workflow-validation.mjs";
import * as workflowStorageMod from "../_shared/workflow-storage.mjs";
import * as workflowStartersMod from "../_shared/workflow-starters.mjs";

const NAME = String.raw`[A-Za-z_$][A-Za-z0-9_$]*`;

/** Strip line and block comments. See the header for the string-safety caveat. */
function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
}

function splitBraceList(list: string): string[] {
  return list
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/**
 * Extract the value-declaration names and the type-only names from a
 * `.d.mts` source string.
 */
function declaredNames(declSrc: string): {
  values: Set<string>;
  types: Set<string>;
} {
  const src = stripComments(declSrc);
  const values = new Set<string>();
  const types = new Set<string>();

  for (const m of src.matchAll(
    new RegExp(
      `export\\s+(?:declare\\s+)?(?:function|const|class|let|var)\\s+(${NAME})`,
      "g",
    ),
  )) {
    values.add(m[1]);
  }
  for (const m of src.matchAll(
    new RegExp(`export\\s+interface\\s+(${NAME})`, "g"),
  )) {
    types.add(m[1]);
  }
  for (const m of src.matchAll(
    new RegExp(`export\\s+type\\s+(${NAME})\\s*=`, "g"),
  )) {
    types.add(m[1]);
  }
  for (const m of src.matchAll(/export\s+(type\s+)?\{([^}]*)\}/g)) {
    const isTypeOnly = Boolean(m[1]);
    const target = isTypeOnly ? types : values;
    for (const entry of splitBraceList(m[2])) {
      if (entry.startsWith("type ")) continue; // `export { type Foo, bar }`
      const asMatch = entry.match(new RegExp(`^(\\S+)\\s+as\\s+(${NAME})$`));
      target.add(asMatch ? asMatch[2] : entry);
    }
  }
  return { values, types };
}

/**
 * Run the parity contract against an already-loaded declaration text and a
 * set of runtime export names. Throws (via vitest `expect`) on either
 * direction of drift, with the offending names in the message.
 * Exported so drift detection can be proven with corrupted inputs.
 */
export function checkParityText(
  runtimeNames: Iterable<string>,
  declText: string,
  declFile: string,
): void {
  const runtime = new Set(runtimeNames);
  const { values, types } = declaredNames(declText);
  const declared = new Set([...values, ...types]);

  const undeclared = [...runtime].filter((n) => !declared.has(n));
  expect(
    undeclared,
    `runtime value exports of the .mjs missing a declaration in ${declFile}: ` +
      `${undeclared.join(", ") || "(none)"}`,
  ).toEqual([]);

  const missingAtRuntime = [...values].filter((n) => !runtime.has(n));
  expect(
    missingAtRuntime,
    `value declarations in ${declFile} with no runtime export in the .mjs: ` +
      `${missingAtRuntime.join(", ") || "(none)"}`,
  ).toEqual([]);
}

/**
 * Run the parity contract for one (`.mjs`, `.d.mts`) pair.
 * `mod` must be the live module namespace of the `.mjs` (imported at the
 * top of this file; a throwing import fails the suite loudly, by design).
 */
function expectParity(mod: Record<string, unknown>, declFile: string): void {
  const text = readFileSync(
    fileURLToPath(new URL(declFile, import.meta.url)),
    "utf8",
  );
  checkParityText(Object.keys(mod), text, declFile);
}

describe("d.mts declaration parity", () => {
  it("server.mjs value exports match server.d.mts value declarations", () => {
    expectParity(serverMod as Record<string, unknown>, "./server.d.mts");
  });

  it("server auth/SSE/fleet leaves match their declarations", () => {
    expectParity(
      serverAuthMod as Record<string, unknown>,
      "./server-auth.d.mts",
    );
    expectParity(serverSseMod as Record<string, unknown>, "./server-sse.d.mts");
    expectParity(
      serverFleetMod as Record<string, unknown>,
      "./server-fleet.d.mts",
    );
  });

  it("server RPC/static/tail leaves match their declarations", () => {
    expectParity(serverOpsMod as Record<string, unknown>, "./server-ops.d.mts");
    expectParity(
      serverStaticMod as Record<string, unknown>,
      "./server-static.d.mts",
    );
    expectParity(
      serverTailMod as Record<string, unknown>,
      "./server-tail.d.mts",
    );
  });

  it("fleet-bridge.mjs value exports match fleet-bridge.d.mts value declarations", () => {
    expectParity(fleetMod as Record<string, unknown>, "./fleet-bridge.d.mts");
  });

  it("webui-state.mjs value exports match webui-state.d.mts value declarations", () => {
    expectParity(
      stateMod as Record<string, unknown>,
      "../_shared/webui-state.d.mts",
    );
  });

  it("workflow-def barrel and leaves match their declarations", () => {
    expectParity(
      workflowDefMod as Record<string, unknown>,
      "../_shared/workflow-def.d.mts",
    );
    expectParity(
      workflowCoreMod as Record<string, unknown>,
      "../_shared/workflow-core.d.mts",
    );
    expectParity(
      workflowValidationMod as Record<string, unknown>,
      "../_shared/workflow-validation.d.mts",
    );
    expectParity(
      workflowStorageMod as Record<string, unknown>,
      "../_shared/workflow-storage.d.mts",
    );
    expectParity(
      workflowStartersMod as Record<string, unknown>,
      "../_shared/workflow-starters.d.mts",
    );
  });

  it("helper detects drift in both directions (self-test on corrupted copies)", () => {
    const serverDecls = readFileSync(
      fileURLToPath(new URL("./server.d.mts", import.meta.url)),
      "utf8",
    );
    const runtime = Object.keys(serverMod);
    // Direction A: drop createSseRegistry from the declaration text → the
    // live runtime export is now undeclared and the check must fail.
    const undeclared = serverDecls.replace(
      /export \{ createSseRegistry \} from "\.\/server-sse\.mjs";/,
      "",
    );
    expect(() =>
      checkParityText(runtime, undeclared, "server.d.mts (corrupted)"),
    ).toThrow(/createSseRegistry/);
    // Direction B: declare a value that does not exist at runtime.
    const phantom = serverDecls + "\nexport const GHOST_EXPORT: number;\n";
    expect(() =>
      checkParityText(runtime, phantom, "server.d.mts (corrupted)"),
    ).toThrow(/GHOST_EXPORT/);
    // Sanity: the untouched declarations pass.
    checkParityText(runtime, serverDecls, "server.d.mts");
  });

  it("helper parses brace lists, `as` aliases, and inline `type` entries", () => {
    const fake = [
      "// export const commented_out: number; ← must be ignored",
      "export { a, b as c, type TOnly }", // `type TOnly` is skipped entirely
      "export type { DOnly, e as f }",
      "export interface I1 {}",
      "export type A1 = number;",
      "export declare const D1: number;",
    ].join("\n");
    const { values, types } = declaredNames(fake);
    expect([...values].sort()).toEqual(["D1", "a", "c"]);
    expect([...types].sort()).toEqual(["A1", "DOnly", "I1", "f"]);
  });
});
