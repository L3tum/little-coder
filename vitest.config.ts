import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: [
      ".pi/extensions/**/*.test.ts",
      ".pi/extensions/**/*.test.mjs",
      "bin/**/*.test.mjs",
      "scripts/**/*.test.mjs",
      "scripts/**/*.test.ts",
    ],
    coverage: {
      provider: "v8",
      // text-summary prints the line/branch/function/statement totals per
      // run; json-summary writes coverage/coverage-summary.json, which the
      // rise-only ratchet gate consumes (scripts/coverage-ratchet.mjs, wired
      // into CI as "Run coverage ratchet").
      reporter: ["text-summary", "json-summary"],
      // The v8 provider's default exclude contains **/[.]**, which
      // structurally hides the .pi tree — the project's main source — from
      // coverage. Include it explicitly so `npm run test:coverage` measures
      // .pi/extensions, bin/, and scripts/. The full Vitest run exercises all
      // three trees; declaration-only files are excluded below.
      include: [
        ".pi/extensions/**/*.{ts,mts,js,mjs}",
        "bin/**/*.{js,mjs,cjs,ts,mts,cts}",
        "scripts/**/*.{js,mjs,cjs,ts,mts,cts}",
      ],
      // Setting exclude REPLACES the default list — so re-list the defaults
      // minus **/[.]** (the pattern that would exclude .pi back out again).
      // Everything else is kept verbatim from vitest's defaultCoverageExcludes.
      exclude: [
        "coverage/**",
        "dist/**",
        "**/node_modules/**",
        "packages/*/test?(s)/**",
        "**/*.d.ts",
        "**/*.d.mts",
        "**/*.d.cts",
        // Bun-only preload for the vendored Plannotator tests; it is not
        // part of the Vitest coverage run.
        "scripts/coverage-plannotator-preload.mjs",
        "**/virtual:*",
        "**/__x00__*",
        "**/\0*",
        "cypress/**",
        "test?(s)/**",
        "test?(-*).?(c|m)[jt]s?(x)",
        "**/*{.,-}{test,spec,bench,benchmark}?(-d).?(c|m)[jt]s?(x)",
        "**/__tests__/**",
        "**/{karma,rollup,webpack,vite,vitest,jest,ava,babel,nyc,cypress,tsup,build,eslint,prettier}.config.*",
        "**/vitest.{workspace,projects}.[jt]s?(on)",
        "**/.{eslint,mocha,prettier}rc.{?(c|m)js,yml}",
      ],
    },
  },
});
