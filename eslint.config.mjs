// @ts-check

import ts from "@typescript-eslint/eslint-plugin";
import tseslint from "typescript-eslint";
// Core rule metadata, used below to derive the built-in eslint:recommended set
// (review M-2). ESLint's public spelling for that set is `js.configs.recommended`
// from "@eslint/js"; that package is not a dependency here (ESLint 10 no longer
// installs it transitively) and this repo does not add dependencies to turn a
// gate on, so the same set is derived from the installed core instead.
import { builtinRules } from "eslint/use-at-your-own-risk";
// Extension-import boundary rules and canonical policy metadata. The mirror
// mechanical gate imports the same constants from this plugin.
import extensionImports, {
  ALLOWED_EDGES,
  SOURCE_EXTENSIONS,
} from "./.pi/extensions/_shared/eslint-plugin-extension-imports.mjs";

const extensionImportFiles = SOURCE_EXTENSIONS.map(
  (extension) => `.pi/extensions/**/*.${extension}`,
);
const tsFiles = ["**/*.ts", "**/*.mts", "**/*.cts"];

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
/** @type {NonNullable<import("typescript-eslint").FlatConfig.Config["rules"]>} */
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

// Redundant fallback initializers are treated as cleanup debt rather than
// masked. Defensive try/catch fallbacks should be restructured so every
// assignment has a subsequent use. Only the script E2E and patch-recovery
// files get the scoped allowEmptyCatch exception below.
/** @type {NonNullable<import("typescript-eslint").FlatConfig.Config["rules"]>} */
const jsRecommendedRules = {
  ...eslintRecommendedRules,
  "no-empty": "error",
  "no-useless-assignment": "error",
};

// Environment globals are hand-listed for the same reason as the rule set (the
// `globals` package is not a dependency either). Keep each list scoped to what
// that tier actually references: an unbounded allowlist would defeat the
// no-undef findings that are the point of this tier.
/** @type {import("typescript-eslint").FlatConfig.GlobalsConfig} */
const nodeGlobals = {
  AbortController: "readonly",
  AbortSignal: "readonly",
  Blob: "readonly",
  Buffer: "readonly",
  DOMException: "readonly", // native since Node 18 (see CHANGELOG node-domexception note)
  Event: "readonly",
  EventTarget: "readonly",
  File: "readonly",
  Headers: "readonly",
  TextDecoder: "readonly",
  TextDecoderStream: "readonly",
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
  WebAssembly: "readonly",
  setInterval: "readonly",
  clearInterval: "readonly",
  setTimeout: "readonly",
  clearTimeout: "readonly",
  structuredClone: "readonly",
  setImmediate: "readonly",
  clearImmediate: "readonly",
  ReadableStream: "readonly",
  WritableStream: "readonly",
  TransformStream: "readonly",
  BroadcastChannel: "readonly",
  MessageChannel: "readonly",
  MessagePort: "readonly",
  atob: "readonly",
  btoa: "readonly",
};

// CommonJS = the Node environment plus the module-system names. Node globals
// are spread rather than repeated; the CJS-only names are deliberately NOT in
// nodeGlobals, because a bare `require` in an ESM file is a ReferenceError under
// plain `node`, which is exactly the defect class no-undef is here to catch.
/** @type {import("typescript-eslint").FlatConfig.GlobalsConfig} */
const commonJsGlobals = {
  ...nodeGlobals,
  exports: "writable",
  module: "writable",
  require: "readonly",
};

/** @type {import("typescript-eslint").FlatConfig.GlobalsConfig} */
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

/** @type {import("typescript-eslint").ConfigArray} */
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
      // Vendored third-party code. vendor/plannotator/ is the fully vendored
      // @plannotator/pi-extension (see vendor/plannotator/VENDORING.md): by
      // definition third-party source with baked-in local edits, formatted and
      // versioned the way upstream ships it, linted only as much as node_modules
      // ever was (which is not at all). Anything under vendor/ must never be
      // linted as repo source, except the authoritative Pi runtime chunk below.
      // Use /**/* rather than /** so the vendor directory itself remains
      // traversable. Unignore directories, then re-include only the reviewable
      // Pi runtime chunk; all other vendored files stay ignored.
      "vendor/**/*",
      "!vendor/pi-coding-agent/",
      "!vendor/pi-coding-agent/dist/",
      "!vendor/pi-coding-agent/dist/bundle/",
      "!vendor/pi-coding-agent/dist/bundle/chunks/",
      "!vendor/pi-coding-agent/dist/bundle/chunks/chunk-JVUZSMYM.js",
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
  // typescript-eslint's recommended preset contains its parser and the
  // TypeScript compatibility overrides, but not eslint:recommended itself.
  // Install the core set first so the TypeScript compatibility rules below
  // can disable rules that TypeScript handles (notably no-undef/no-redeclare)
  // without losing the other core correctness checks.
  {
    files: tsFiles,
    languageOptions: {
      globals: { ...nodeGlobals, ...browserGlobals },
    },
    rules: eslintRecommendedRules,
  },
  ...tseslint.configs.recommended,
  {
    files: tsFiles,
    plugins: { "@typescript-eslint": ts },
    languageOptions: {
      parserOptions: {
        projectService: false,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      // Keep warning/error diagnostics; extension logging gets a scoped debug
      // allowance below, while log/info calls remain deliberate.
      "no-console": ["error", { allow: ["warn", "error"] }],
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
      // TypeScript owns no-unused-vars/no-undef/no-redeclare through the
      // compatibility preset above. Keep the core no-unused-vars rule off so
      // the TypeScript-aware rule remains the single source of diagnostics.
      "no-unused-vars": "off",
      "no-useless-assignment": "error",
      // Best-effort cleanup throughout the extension tree intentionally uses
      // empty catch blocks. Keep empty non-catch blocks visible.
      "no-empty": ["error", { allowEmptyCatch: true }],
      "prefer-const": "error",
      eqeqeq: ["error", "always"],
    },
  },

  // Legacy TypeScript core-rule debt. These are narrow, file-scoped
  // grandfather entries rather than a second weak lint tier: remove a file
  // from the relevant list as its diagnostics are fixed. New files still get
  // every core recommended rule. Empty catches are handled uniformly above.
  {
    files: [
      ".pi/extensions/_shared/terminal.ts",
      ".pi/extensions/browser/index.ts",
      ".pi/extensions/invoiceninja/index.test.ts",
      ".pi/extensions/powerline-footer-unified/**/*.ts",
      ".pi/extensions/workflow-runner/workflow-editor-render.ts",
      ".pi/extensions/workflow-runner/workflow-graph.ts",
    ],
    rules: { "no-control-regex": "off" },
  },
  {
    files: [
      ".pi/extensions/_shared/session-history.test.ts",
      ".pi/extensions/breadcrumbs/index.test.ts",
      ".pi/extensions/permission-gate/factory.test.ts",
      ".pi/extensions/permission-gate/permission.test.ts",
      ".pi/extensions/permission-gate/policy.ts",
      ".pi/extensions/permission-gate/workspace.ts",
      ".pi/extensions/security/index.ts",
      ".pi/extensions/subagent/index.ts",
      ".pi/extensions/webui/server.test.ts",
      ".pi/extensions/webui/www/workflow.test.ts",
    ],
    rules: { "no-useless-escape": "off" },
  },
  {
    files: [
      ".pi/extensions/bash-cwd/index.ts",
      ".pi/extensions/checkpoint/index.ts",
      ".pi/extensions/webui/rpc-children.ts",
    ],
    rules: { "preserve-caught-error": "off" },
  },
  {
    files: [
      ".pi/extensions/mode-commands/index.ts",
      ".pi/extensions/permission-gate/path-expansion.ts",
    ],
    rules: { "no-case-declarations": "off" },
  },
  {
    files: [".pi/extensions/audio-clues/index.test.ts"],
    rules: { "no-regex-spaces": "off" },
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
      "no-console": ["error", { allow: ["warn", "error"] }],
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

  // Extensions use console.debug for optional diagnostics. Allow that method
  // only in extension sources; the test exception below still wins for tests.
  {
    files: extensionImportFiles,
    rules: {
      "no-console": ["error", { allow: ["warn", "error", "debug"] }],
    },
  },
  // Console output is intentional in launchers, scripts, and tests. Scope
  // those exceptions instead of disabling no-console for every source file.
  {
    files: ["bin/**", "scripts/**", "**/*.test.*", "**/__tests__/**"],
    rules: { "no-console": "off" },
  },
  {
    // away/index.ts intentionally writes user-facing output with console.log.
    files: [".pi/extensions/away/index.ts"],
    rules: {
      "no-console": ["error", { allow: ["warn", "error", "debug", "log"] }],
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
  // Scope is plain JS ONLY. The TS tier installs the core recommended rules
  // explicitly above, then applies tseslint.configs.recommended to disable the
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
    // The scripts' best-effort cleanup idiom intentionally uses empty catches
    // in E2E finally-blocks and patch recovery. Keep that relaxation scoped to
    // those scripts; extension and launcher JavaScript must not silently drop it.
    files: ["scripts/**/*-e2e.mjs", "scripts/patch-node-modules.mjs"],
    rules: { "no-empty": ["error", { allowEmptyCatch: true }] },
  },
  // ── Extension-import boundary ─────────────────────────────────────────────
  // Same edge policy as _shared/extension-imports.test.ts. SOURCE_EXTENSIONS
  // drives both the file globs and the scanner, including plain JS, CommonJS,
  // and CommonJS TypeScript sources. Test files (*.test.*, __tests__/) match
  // the scope but are exempted INSIDE both rules.
  //
  // ALLOWED_EDGES is the single exact exception list shared with the test;
  // there is no separate service-barrel or upward-edge grandfather list.
  {
    files: extensionImportFiles,
    plugins: { "extension-imports": extensionImports },
    rules: {
      "extension-imports/no-cross-extension-import": [
        "error",
        { allow: ALLOWED_EDGES },
      ],
      "extension-imports/shared-no-extension-import": "error",
    },
  },

  // The authoritative Pi chunk is an upstream-generated bundle. Safe ESLint
  // fixes have been applied to it; these scoped settings accommodate its
  // generated expression, declaration, and empty-catch idioms without
  // weakening the rules for repository source.
  {
    files: ["vendor/pi-coding-agent/dist/bundle/chunks/chunk-JVUZSMYM.js"],
    rules: {
      "@typescript-eslint/no-unused-expressions": [
        "error",
        { allowShortCircuit: true, allowTernary: true },
      ],
      "no-unused-vars": ["error", { args: "none", varsIgnorePattern: "^_" }],
      "@typescript-eslint/no-unused-vars": [
        "error",
        { args: "none", varsIgnorePattern: "^_" },
      ],
      // The remaining prefer-const findings are multi-declarator generated
      // code; splitting those declarations would make the vendor diff noisy.
      "prefer-const": "off",
      // Loose null checks intentionally accept both null and undefined.
      eqeqeq: ["error", "always", { null: "ignore" }],
      "no-empty": ["error", { allowEmptyCatch: true }],
      // These rules describe intentional idioms in the generated upstream
      // bundle. Keep them scoped to this one authoritative artifact.
      "no-useless-assignment": "off",
      "no-console": ["error", { allow: ["warn", "error", "log", "dir"] }],
      "no-control-regex": "off",
      "@typescript-eslint/no-this-alias": [
        "error",
        {
          allowedNames: [
            "self",
            "that",
            "node",
            "currentParser",
            "stream2",
            "runner",
            "handler",
            "store",
            "me2",
          ],
        },
      ],
      "no-fallthrough": "off",
      "no-constant-condition": "off",
      "no-prototype-builtins": "off",
      "no-func-assign": "off",
      "no-unused-private-class-members": "off",
      "no-cond-assign": "off",
      "preserve-caught-error": "off",
    },
  },
);
