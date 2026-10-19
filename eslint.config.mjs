// @ts-check

import ts from "@typescript-eslint/eslint-plugin";
import tseslint from "typescript-eslint";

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
      "vendor/**",
      ".pytest_cache/**",
      "plans/**",
      "review-findings.md",
      "*.md",
      // JS-only extension files (not TypeScript)
      ".pi/extensions/subagent/runner-cli.js",
      ".pi/extensions/subagent/runner-events.js",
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
);
