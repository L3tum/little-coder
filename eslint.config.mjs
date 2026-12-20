// @ts-check

import ts from "@typescript-eslint/eslint-plugin";
import tseslint from "typescript-eslint";
// Core rule metadata, used below to derive the built-in eslint:recommended set
// (review M-2). ESLint's public spelling for that set is `js.configs.recommended`
// from "@eslint/js"; that package is not a dependency here (ESLint 10 no longer
// installs it transitively) and this repo does not add dependencies to turn a
// gate on, so the same set is derived from the installed core instead.
import { builtinRules } from "eslint/use-at-your-own-risk";
// Extension-import boundary rules (policy in the plugin header; the mirror
// mechanical gate is .pi/extensions/_shared/extension-imports.test.ts).
import extensionImports from "./.pi/extensions/_shared/eslint-plugin-extension-imports.mjs";

// ---------------------------------------------------------------------------
// Plain-JS recommended tier (review M-2): rule set + environment globals.
// Everything in this block is consumed only by the config objects at the bottom
// of this file; nothing above it changes.
// ---------------------------------------------------------------------------

// `js.configs.recommended` is exactly "every core rule whose
// meta.docs.recommended is true, at severity error" — derive that from the
// installed ESLint core so the rule set tracks ESLint itself, with no new
// dependency. If the owner ever adds `@eslint/js` as a devDependency, this
// whole derivation can be replaced by `...js.configs.recommended`.
const eslintRecommendedRules = Object.fromEntries(
  [...builtinRules]
    .filter(([, rule]) => rule.meta?.docs?.recommended === true)
    .map(([name]) => [name, "error"]),
);
// Fail loud rather than silently degrade: if a future ESLint stops exposing
// meta.docs.recommended, the tier must turn RED with a reason instead of quietly
// becoming a green gate that checks nothing.
if (Object.keys(eslintRecommendedRules).length < 40) {
  throw new Error(
    "eslint.config.mjs: derived an unexpectedly small eslint:recommended set (" +
      Object.keys(eslintRecommendedRules).length +
      " rules) from eslint builtinRules — the plain-JS tier would be silently " +
      'weak. Compare against "@eslint/js" configs.recommended.',
  );
}

// Two documented narrowings of the recommended set, both for repo-wide idioms
// that the rules misread (measured, not assumed: 13 + 14 findings, every one of
// them the idiom, in live code and in files this tier must not rewrite):
//  • no-useless-assignment — flags the defensive `let x = <fallback>;
//    try { x = risky(); } catch { x = <fallback>; }` shape used across the
//    web-UI/.mjs tier and bin/ (webui-dir-policy, webui-state, server.mjs,
//    little-coder.mjs, workflows-e2e, …). The initializer is unreachable but
//    intentional; deleting it is 13 behaviour-free edits across other people's
//    WIP, so the rule is off rather than the code churned.
//  • no-empty — kept ON for blocks (an empty if/loop is a bug), relaxed for
//    `catch {}`, the repo's "best-effort cleanup, ignore the error" idiom in
//    the scripts/*-e2e.mjs finally-blocks.
const jsRecommendedRules = {
  ...eslintRecommendedRules,
  "no-empty": ["error", { allowEmptyCatch: true }],
  "no-useless-assignment": "off",
};

// Environment globals are hand-listed for the same reason as the rule set (the
// `globals` package is not a dependency either). Keep each list scoped to what
// that tier actually references: an unbounded allowlist would defeat the
// no-undef findings that are the point of this tier.
const nodeGlobals = {
  AbortController: "readonly",
  AbortSignal: "readonly",
  Blob: "readonly",
  Buffer: "readonly",
  DOMException: "readonly", // native since Node 18 (see CHANGELOG node-domexception note)
  TextDecoder: "readonly",
  TextEncoder: "readonly",
  URL: "readonly",
  URLSearchParams: "readonly",
  __dirname: "readonly",
  __filename: "readonly",
  console: "readonly",
  crypto: "readonly",
  fetch: "readonly",
  global: "readonly", // legacy CJS alias; test doubles assign onto it (global.fetch)
  globalThis: "readonly",
  performance: "readonly",
  process: "readonly",
  queueMicrotask: "readonly",
  setInterval: "readonly",
  clearInterval: "readonly",
  setTimeout: "readonly",
  clearTimeout: "readonly",
  structuredClone: "readonly",
};

// CommonJS = the Node environment plus the module-system names. Node globals
// are spread rather than repeated; the CJS-only names are deliberately NOT in
// nodeGlobals, because a bare `require` in an ESM file is a ReferenceError under
// plain `node`, which is exactly the defect class no-undef is here to catch.
const commonJsGlobals = {
  ...nodeGlobals,
  exports: "writable",
  module: "writable",
  require: "readonly",
};

const browserGlobals = {
  AbortController: "readonly",
  Blob: "readonly",
  CSS: "readonly",
  CustomEvent: "readonly",
  DOMParser: "readonly",
  Element: "readonly",
  Event: "readonly",
  EventSource: "readonly",
  FormData: "readonly",
  HTMLInputElement: "readonly",
  HTMLSelectElement: "readonly",
  HTMLTextAreaElement: "readonly",
  Headers: "readonly",
  HTMLElement: "readonly",
  Image: "readonly",
  IntersectionObserver: "readonly",
  Intl: "readonly",
  KeyboardEvent: "readonly",
  MutationObserver: "readonly",
  Node: "readonly",
  Request: "readonly",
  Response: "readonly",
  ResizeObserver: "readonly",
  TextDecoder: "readonly",
  TextEncoder: "readonly",
  URL: "readonly",
  URLSearchParams: "readonly",
  WebSocket: "readonly",
  alert: "readonly",
  cancelAnimationFrame: "readonly",
  confirm: "readonly",
  console: "readonly",
  crypto: "readonly",
  customElements: "readonly",
  document: "readonly",
  fetch: "readonly",
  getComputedStyle: "readonly",
  globalThis: "readonly",
  history: "readonly",
  localStorage: "readonly",
  location: "readonly",
  matchMedia: "readonly",
  navigator: "readonly",
  performance: "readonly",
  prompt: "readonly",
  queueMicrotask: "readonly",
  requestAnimationFrame: "readonly",
  sessionStorage: "readonly",
  setTimeout: "readonly",
  clearTimeout: "readonly",
  setInterval: "readonly",
  clearInterval: "readonly",
  structuredClone: "readonly",
  window: "readonly",
};

/** @type {import("eslint").Linter.Config[]} */
export default tseslint.config(
  // Ignore generated, third-party, and non-code files
  {
    ignores: [
      "node_modules/**",
      // Archived code (see archive/README.md) — inactive, not linted,
      // not typechecked, not tested. Remove the ignore when restoring a
      // package from the archive.
      "archive/**",
      ".pi/extensions/powerline-footer-unified/package.json",
      "site/**",
      // Vendored third-party code. No vendor/ tree exists in the tree today
      // (the historical vendor/node-domexception/ override stub was removed with
      // the dependency cleanup — see CHANGELOG), but this stays as a DEFENSIVE
      // ignore: anything dropped here is third-party by definition (often
      // CommonJS), so it must never be linted as repo source. Review M-4 asked
      // whether this ignore is stale — it hides no live code, and a stale ignore
      // on non-source is the correct state, so it stays.
      "vendor/**",
      // Vendored Pi-Bolt release payload (third-party minified JS, installed
      // by scripts/fetch-pi-bolt.sh); gitignored, but ESLint does not honor
      // .gitignore, so it must be ignored here explicitly.
      "pi-bolt-runtime/**",
      // AOT-compile symlink farm created transiently by
      // scripts/compile-pi-bolt.sh; defensively ignored.
      ".pi-bolt-compile-scratch/**",
      ".pytest_cache/**",
      "plans/**",
      // Generated review-note drops (never hand-written source). Redundant with
      // the `*.md` entry below but kept so the intent survives a future
      // markdown-lint addition.
      "review-findings.md",
      "*.md",
      // NOTE (review M-4): the JS-only extension modules that used to be listed
      // here (.pi/extensions/subagent/runner-cli.js, runner-events.js) are LIVE
      // code — imported by subagent/runner.ts, types.ts, index.ts and
      // render.ts, and covered by the CI coverage run — so they are linted now
      // (see the plain-JS tier at the bottom of this file) instead of ignored.
    ],
  },

  // TypeScript files
  ...tseslint.configs.recommended,
  {
    files: ["**/*.ts", "**/*.mts", "**/*.cts"],
    plugins: { "@typescript-eslint": ts },
    languageOptions: {
      parserOptions: {
        projectService: false,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      // Allow console (used in extensions for logging)
      "no-console": "off",
      // TypeScript-specific overrides
      // no-explicit-any and ban-ts-comment are error: the historical 203-
      // warning budget (201 pre-existing anys + 2 unused vars) is fully
      // burned down, so new violations are build-breaking from here on.
      // Keep the ratchet: no budget creep, no rule downgrades.
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
      ],
      "@typescript-eslint/no-explicit-any": "error",
      "@typescript-eslint/no-require-imports": "error",
      "@typescript-eslint/ban-ts-comment": "error",
      "@typescript-eslint/no-restricted-types": "off",
      "@typescript-eslint/no-unsafe-function-type": "error",
      "prefer-const": "error",
      eqeqeq: ["error", "always"],
    },
  },

  // JavaScript files
  {
    files: ["**/*.mjs", "**/*.cjs", "**/*.js"],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: "module",
    },
    rules: {
      "no-unused-vars": "error",
      "no-console": "off",
      "prefer-const": "error",
      eqeqeq: ["error", "always"],
    },
  },

  // CommonJS scripts (node --require preloads, diagnostics) legitimately
  // use require() — the rule targets TS/ESM module style, and .cjs files
  // are CommonJS by definition.
  {
    files: ["**/*.cjs"],
    rules: {
      "@typescript-eslint/no-require-imports": "off",
    },
  },

  // Relax rules for test files
  {
    files: ["**/*.test.ts", "**/*.test.mjs"],
    rules: {
      "@typescript-eslint/no-explicit-any": "off",
      "@typescript-eslint/no-unused-vars": "warn",
      "@typescript-eslint/no-require-imports": "off",
    },
  },

  // ── Plain-JS recommended tier (review M-2) ─────────────────────────────────
  // Until this block existed, the .mjs/.cjs/.js tier above enabled four
  // hand-picked rules and nothing else, so ~60 plain-JS files (the bin/
  // launchers, scripts/, the runtime-loaded .pi/extensions/**/*.mjs modules,
  // webui/server.mjs, the web-UI client) passed the gate with no correctness
  // rules: a typo'd/undefined global, a bare `require` in an ESM file, a
  // duplicate object key, or an accidental redeclaration were all invisible.
  //
  // Scope is plain JS ONLY. The TS tier is covered by tseslint.configs
  // .recommended above, which layers eslint:recommended and then disables the
  // core rules TypeScript must handle itself — so nothing here touches
  // *.ts/*.mts/*.cts.
  {
    // Node-flavoured plain JS: launchers, scripts, the runtime-loaded
    // extension modules, and the two Node-side .js bridges under
    // .pi/extensions/subagent/ (runner-cli.js / runner-events.js — live code
    // that used to be ignored outright; see the NOTE in the ignores block).
    //
    // These files are loaded by pi at RUNTIME (the launcher and the web-UI
    // server never go through tsc), so this tier is the only thing standing
    // between a typo and a crash on the user's machine.
    //
    // The `ignores` below are load-bearing, not tidiness: flat config MERGES
    // `globals` from every config object a file matches, so if the browser tier
    // also matched this object it would inherit process/Buffer/require and stop
    // noticing a Node-only name used in client code (and vice versa for .cjs).
    files: ["**/*.mjs", "**/*.js"],
    ignores: ["**/*.cjs", ".pi/extensions/webui/www/**/*.js"],
    languageOptions: { globals: nodeGlobals },
    rules: jsRecommendedRules,
  },
  {
    // CommonJS (node --require preloads, crash capture): same rules, plus the
    // CJS-only names. Keeping require/module/exports HERE and not in
    // nodeGlobals is deliberate — it is what keeps `no-undef` able to catch a
    // bare require() written in an ESM file.
    files: ["**/*.cjs"],
    languageOptions: { globals: commonJsGlobals },
    rules: jsRecommendedRules,
  },
  {
    // Web-UI client: browser environment instead of Node (window/document/
    // customElements; unit-tested under jsdom). Cross-file script-tag globals
    // (esc, WfHistory) are declared with /* global */ comments in those files
    // rather than allow-listed here, so the bare names stay caught everywhere
    // else.
    files: [".pi/extensions/webui/www/**/*.js"],
    languageOptions: { globals: browserGlobals },
    rules: jsRecommendedRules,
  },
  {
    // KNOWN BUG, handed to the owner (review M-2) — bin/ is another lane's file
    // this session, so it is not edited here. bin/update-check.test.mjs:160
    // calls bare `require("node:fs")` from an ESM module: that only works
    // because vitest's vite-node injects a `require` shim into transformed
    // modules (node_modules/vite-node/dist/client.mjs:371
    // `require: createRequire(href)`); under plain `node` it is a
    // ReferenceError. One-line fix: import writeFileSync from "node:fs" at the
    // top of that file (it already imports readFileSync) and delete this block.
    files: ["bin/update-check.test.mjs"],
    languageOptions: { globals: { require: "readonly" } },
  },

  // ── Extension-import boundary (one-time wiring from the plugin header) ──
  // Same edge policy as _shared/extension-imports.test.ts, now also enforced
  // at lint time: a production file in one extension must not import another
  // extension's directory; shared code belongs in _shared/ leaves, services
  // in documented barrels. Test files (*.test.*, __tests__/) match the
  // `files` scope but are exempted INSIDE both rules, so tests may still
  // white-box / vi.mock neighbouring extensions.
  //
  // `allow` mirrors the ALLOWED_EDGES seam list in that test:
  //  - "subagent/api": the subagent service barrel;
  //  - "powerline-footer-unified/welcome": branding/index.ts's vendored
  //    footer-fork welcome header (the single sanctioned branding edge).
  {
    files: [
      ".pi/extensions/**/*.ts",
      ".pi/extensions/**/*.mts",
      ".pi/extensions/**/*.mjs",
    ],
    plugins: { "extension-imports": extensionImports },
    rules: {
      "extension-imports/no-cross-extension-import": [
        "error",
        { allow: ["subagent/api", "powerline-footer-unified/welcome"] },
      ],
      // Per the plugin header: "warn" until the known upward edges are gone,
      // then "error". `npm run lint` runs --max-warnings=0, so a NEW upward
      // edge still fails the gate; the three known ones are grandfathered by
      // the block below. Shrink that block in lockstep with
      // KNOWN_UPWARD_EDGES in _shared/extension-imports.test.ts, then flip
      // this to "error".
      "extension-imports/shared-no-extension-import": "warn",
    },
  },
  {
    // Grandfathered _shared -> extension upward edges (tracked for removal;
    // do NOT add files here — fixing an edge means deleting its line).
    files: [
      ".pi/extensions/_shared/mode-prompts.ts",
      ".pi/extensions/_shared/skill-catalog.ts",
      ".pi/extensions/_shared/pipeline-progress.ts",
    ],
    rules: {
      "extension-imports/shared-no-extension-import": "off",
    },
  },
);
