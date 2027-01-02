// Standalone lint policy for the vendored package. It intentionally does not
// import the repository config: the package can be checked from its own directory
// (or an unpacked tarball) without relying on repository-relative files.
import ts from "@typescript-eslint/eslint-plugin";
import { builtinRules } from "eslint/use-at-your-own-risk";
import tseslint from "typescript-eslint";

const tsFiles = ["**/*.ts", "**/*.mts", "**/*.cts"];
const eslintRecommendedRules = Object.fromEntries(
  [...builtinRules]
    .filter(([, rule]) => rule.meta?.docs?.recommended === true)
    .map(([name]) => [name, "error"]),
);
if (Object.keys(eslintRecommendedRules).length < 40)
  throw new Error(
    "vendor plannotator: eslint:recommended derivation is incomplete",
  );

// Keep the environment list local so the vendored quality gate has no dependency
// on the root ESLint config. TypeScript disables no-undef through its compatibility
// preset; these names still make the plain-JS tier useful and editor-aware.
const nodeGlobals = {
  AbortController: "readonly",
  AbortSignal: "readonly",
  Blob: "readonly",
  Buffer: "readonly",
  DOMException: "readonly",
  TextDecoder: "readonly",
  TextEncoder: "readonly",
  URL: "readonly",
  URLSearchParams: "readonly",
  __dirname: "readonly",
  __filename: "readonly",
  console: "readonly",
  crypto: "readonly",
  fetch: "readonly",
  global: "readonly",
  globalThis: "readonly",
  performance: "readonly",
  process: "readonly",
  queueMicrotask: "readonly",
  setInterval: "readonly",
  clearInterval: "readonly",
  setTimeout: "readonly",
  clearTimeout: "readonly",
  setImmediate: "readonly",
  clearImmediate: "readonly",
  structuredClone: "readonly",
  ReadableStream: "readonly",
  WritableStream: "readonly",
  TransformStream: "readonly",
  BroadcastChannel: "readonly",
  MessageChannel: "readonly",
  MessagePort: "readonly",
  atob: "readonly",
  btoa: "readonly",
};
const commonJsGlobals = {
  ...nodeGlobals,
  exports: "writable",
  module: "writable",
  require: "readonly",
};

export default [
  {
    files: tsFiles,
    languageOptions: { globals: nodeGlobals },
    rules: eslintRecommendedRules,
  },
  ...tseslint.configs.recommended,
  {
    files: tsFiles,
    plugins: { "@typescript-eslint": ts },
    rules: {
      "no-undef": "off",
      "no-redeclare": "off",
      "no-unused-vars": "off",
      "no-useless-assignment": "off",
      "no-empty": ["error", { allowEmptyCatch: true }],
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
  {
    files: ["**/*.mjs", "**/*.js"],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: "module",
      globals: nodeGlobals,
    },
    rules: {
      ...eslintRecommendedRules,
      "no-unused-vars": "error",
      "no-useless-assignment": "off",
      "prefer-const": "error",
      eqeqeq: ["error", "always"],
    },
  },
  {
    files: ["**/*.cjs"],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: "commonjs",
      globals: commonJsGlobals,
    },
    rules: {
      ...eslintRecommendedRules,
      "no-unused-vars": "error",
      "no-useless-assignment": "off",
      "prefer-const": "error",
      eqeqeq: ["error", "always"],
    },
  },
  {
    files: ["**/*.test.ts", "**/*.test.mjs"],
    rules: {
      "@typescript-eslint/no-explicit-any": "off",
      "@typescript-eslint/no-unused-vars": "warn",
      "@typescript-eslint/no-require-imports": "off",
    },
  },
  {
    ignores: [
      "node_modules/**",
      "generated/call-flow-runtime/**",
      "plannotator.html",
      "review-editor.html",
      "**/*.json",
    ],
  },
  // The generated upstream file already carries a disable directive for a
  // rule that is not triggered by its current contents. Do not turn that
  // upstream artifact into a warning-only standalone gate failure.
  {
    files: ["generated/marker-review.ts"],
    linterOptions: { reportUnusedDisableDirectives: "off" },
  },

  // Upstream lint debt is grandfathered per file/rule. These entries are
  // deliberately narrow: new files and all other recommended rules remain
  // enforced, and each entry can be removed as the vendored code is cleaned.
  {
    files: [
      "generated/ai/providers/claude-agent-sdk.ts",
      "generated/ai/providers/opencode-sdk.ts",
      "generated/claude-review.ts",
      "generated/config.ts",
      "generated/html-to-markdown.ts",
      "generated/pr-github.ts",
      "generated/pr-gitlab.ts",
      "index.ts",
      "server/ai-runtime.ts",
    ],
    rules: { "@typescript-eslint/no-explicit-any": "off" },
  },
  {
    files: [
      "generated/guide-share.ts",
      "generated/pr-gitlab.ts",
      "index.ts",
      "plannotator-browser.ts",
      "server/reference.ts",
      "server/serverReview.ts",
    ],
    rules: { "@typescript-eslint/no-unused-vars": "off" },
  },
  {
    files: [
      "generated/ai/providers/codex-app-server.ts",
      "generated/ai/providers/pi-events.ts",
      "generated/code-file.ts",
      "generated/file-browser-watch-core.ts",
      "generated/html-assets-node.ts",
      "generated/pr-gitlab.ts",
      "generated/review-core.ts",
      "server/serverAnnotate.ts",
      "server/serverReview.ts",
    ],
    rules: { eqeqeq: "off" },
  },
  {
    files: [
      "index.ts",
      "server/agent-jobs.ts",
      "server/file-browser-watch.test.ts",
      "server/network.ts",
    ],
    rules: { "prefer-const": "off" },
  },
  {
    files: [
      "generated/call-flow-install-lock.ts",
      "generated/feedback-archive.ts",
      "generated/url-to-markdown.ts",
      "plannotator-browser.ts",
      "server/network.ts",
    ],
    rules: { "preserve-caught-error": "off" },
  },
  {
    files: [
      "generated/code-file.ts",
      "generated/guide-store.ts",
      "generated/integrations-common.ts",
    ],
    rules: { "no-useless-escape": "off" },
  },
  {
    files: [
      "generated/feedback-archive.ts",
      "generated/review-skill-loader.ts",
    ],
    rules: { "no-irregular-whitespace": "off" },
  },
  {
    files: [
      "generated/html-assets.ts",
      "generated/html-to-markdown.ts",
      "generated/pr-github.ts",
    ],
    rules: { "no-control-regex": "off" },
  },
];
