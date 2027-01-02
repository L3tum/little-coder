import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    setupFiles: ["./scripts/test-setup.ts"],
    // Setup cleanup must run after suite afterEach/afterAll hooks. Vitest's
    // resolved default is already stack; make that ordering explicit so the
    // HOME and timer guarantees do not depend on a future default change.
    sequence: { hooks: "stack" },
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
        // Standalone E2E drivers and spawn-only launcher entry points run in
        // separate Node processes. Vitest's in-process summary cannot attribute
        // their child coverage, so keep their zero entries out of this summary.
        // `npm run test:coverage:e2e` instruments the same hermetic E2E matrix
        // with c8/NODE_V8_COVERAGE and writes coverage/e2e/coverage-summary.json;
        // scripts/coverage-ratchet.mjs gates that summary separately.
        "scripts/**/*-e2e.mjs",
        "scripts/webui-browser-smoke.mjs",
        "scripts/webui-failover.mjs",
        "scripts/_lib/webui-e2e.mjs",
        "scripts/coverage-ratchet.mjs",
        "bin/little-coder.mjs",
        "bin/little-coder-bolt.mjs",
        "bin/launcher-internal.mjs",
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
