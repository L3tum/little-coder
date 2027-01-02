# Vendored: @plannotator/pi-extension

`vendor/plannotator/` **is** the planner extension — this repo runs these
files, not an npm-installed copy. It used to be `node_modules/@plannotator/pi-extension`
with ~15 postinstall text patches applied to it on every `npm install`
(`scripts/patch-node-modules.mjs`). That patch series kept growing against
"don't edit node_modules" convention — a hard border between our code and a
dependency. Plannotator is a heavy product fork we drive daily, so the border
was removed: the package is fully vendored, its local edits are ordinary
reviewable source changes, and pulling upstream updates is a scripted,
mechanical process (this file + `scripts/vendor-plannotator.mjs`).

## Provenance

| | |
|---|---|
| upstream | `@plannotator/pi-extension` (repo: `github.com/backnotprop/plannotator`) |
| version vendored | **0.27.14** (imported 2026-12-24 from the npm registry tarball) |
| tarball sha256 | `f13189037b9ab9ea6e77789a126b3aaf6eb74c8732f6edf61c9a163361a9ff9e` |
| basis | unpacked tarball `package/` tree, unmodified, then the local-edit table below applied |
| per-file baseline | `UPSTREAM-SHA256SUMS` — SHA-256 of every pristine upstream file (written by the update tool; do not hand-edit) |
| license | `MIT OR Apache-2.0` (per upstream package.json; texts in the upstream repo) |

## Resolution: how the vendored copy stays wired in

`node_modules/@plannotator/pi-extension` is a **symlink → `../../vendor/plannotator`**,
(re)created by `ensurePlannotatorLink` in the postinstall script
(`scripts/patch-node-modules.mjs`). Everything keeps resolving through it:

- bare imports from our extensions/tests: `@plannotator/pi-extension/plannotator-events`,
  `/tool-scope`, and `require.resolve("@plannotator/pi-extension/generated/prompts.ts")`;
- pi launcher `--extension` args (`bin/launcher-internal.mjs` `bundledPackageArgs`
  reads `<pkgRoot>/node_modules/@plannotator/pi-extension/package.json` — the
  `littleCoder.packages` entry stays);
- the `scripts/compile-pi-bolt.sh` farm, which symlinks the same node_modules path.

The `@plannotator/pi-extension` npm dependency is **removed** from package.json
— npm never installs a real copy again. If a stale real directory sits at the
link path (old install), postinstall warns loudly and leaves it; delete it and
re-run `node scripts/patch-node-modules.mjs`.

## Upstream runtime dependencies (why package.json gained direct deps)

The vendored server code imports a few bare specifiers
(`@plannotator/webtui`, `@pierre/diffs`, `chokidar`, `diff`, `parse5`). Those
were transitive deps of the removed npm dependency; to keep them installed and
hoisted at the root (where Node/tsc/vitest resolve them through the vendor
tree), all five are promoted to **direct dependencies with upstream's exact
ranges**: `@pierre/diffs@1.3.6`, `@plannotator/webtui@0.1.0` (→ `node-pty`,
`@xterm/*`, `ws`, `lucide-react` stay its transitives — npm rebuilds `node-pty`
per platform, which vendoring it would NOT do), `chokidar@^5.0.0`,
`diff@^8.0.4`, `parse5@^7.3.0`. `turndown` + `@joplin/turndown-plugin-gfm`
were dropped: their upstream importer is replaced by the bounded parse5
fallback below.

parse5 resolves from the REPO-ROOT `node_modules` (the promoted
`parse5@^7.3.0` dependency): on every `npm install` npm hoists/dedupes any
nested copy upstream shipped out of the linked package (verified here — the
nested `vendor/plannotator/node_modules/` ends up empty after install), so a
nested copy is neither committed nor load-bearing, in this repo or after
publish (`npm pack` does not ship nested `node_modules/` anyway). The root
dependency satisfies both consumers: the vendored `generated/html-assets.ts`
and everything else.

## Local edits baked into this copy

The old postinstall patch series was converted into direct vendor edits. Two
optional-provider SDKs remain compile-time stubs; the HTML converter uses the
bounded parse5 fallback described below. The `DEEP_PLAN_APPROVAL_TRIGGERS`
contract test (`.pi/extensions/mode-commands/index.test.ts`) reads
`generated/prompts.ts` through the link, so upstream prompt rewording trips
our tests instead of silently breaking the plan→approve handoff.

| file | local edit |
|---|---|
| `index.ts` | `/plan` canonical command (registers `plannotator-plan-mode` with `/plan`; `/plannotator` kept as compat alias) |
| `plannotator.json` | planning prompt/workflow guidance: lsp/grep/findRead-first research, ask_user guidance, literal `plannotator_submit_plan` tool name, tool order, drop the nonexistent `code_search` tool |
| `plannotator-browser.ts` | print the review URL to the terminal so browser-open failures are visible to the user |
| `index.ts` | preserve the user's model after plan approval (plannotator restored a stale saved model) |
| `index.ts` | skip stale model restore on phase exit (stage 1) |
| `index.ts` | skip stale thinking-level restore on phase exit (stage 2) |
| `index.ts` | remove the bottom task-list widget |
| `index.ts` | re-enter planning from `executing` when a new pipeline requests plan mode |
| `generated/ai/providers/claude-agent-sdk.ts` | stub — upstream ships source importing `@anthropic-ai/claude-agent-sdk`, which we don't install; stub keeps `npm run typecheck` green (provider unused) |
| `generated/ai/providers/opencode-sdk.ts` | stub — same reason (`@opencode-ai/sdk`) |
| `generated/html-to-markdown.ts` | bounded parse5 fallback replacing the Turndown importer; returns the original HTML verbatim when conversion exceeds its safety budget so content is not lost |
| `generated/html-to-markdown.test.ts` | local-only Bun regression tests for conversion, malformed/deep input, size bounds, and the URL caller |
| `package.json` | standalone `test`, `typecheck`, `lint`, and formatting quality-gate scripts plus their development toolchain |
| `package-lock.json` | local-only pinned dependency graph for reproducible standalone quality gates (`npm ci`); not part of the pristine upstream manifest |
| `quality/` | local-only Bun preload and focused test TypeScript configuration; shared by the root Plannotator gate |
| `server/jj-runtime.test.ts` | hermetic fake-`jj` stdout-ceiling regression test (no installed `jj` required) |
| `server/vcs.ts` | expose the existing `maxOutputBytes` option in the Node jj runtime's options type |

Anything NOT in this table is byte-identical to the upstream tarball —
`UPSTREAM-SHA256SUMS` is the mechanical record of that claim. The manifest
records pristine upstream files only; it is deliberately not rewritten for
these local edits. The new test file is local-only and therefore has no
upstream checksum entry.

## Updating to a new upstream version

```bash
node scripts/vendor-plannotator.mjs --check        # vendored vs registry latest
node scripts/vendor-plannotator.mjs --to <version> # three-way manifest refresh
```

The tool fetches the registry tarball (sha512 integrity-verified) and
refreshes every file whose current content matches the manifest (pristine).
A file we edited locally **blocks the update** instead of being clobbered: the
run stops before writing and lists the conflicts. Resolve with the
adopt-upstream flow:

1. Read the conflict list (typically `index.ts` / `plannotator.json` — the
   baked-in edits above).
2. Re-run with `--force`: upstream wins everywhere, and the tool rewrites
   `UPSTREAM-SHA256SUMS` from the NEW upstream tree (the manifest always
   describes upstream content, never our edits).
3. Re-apply our local edits (the table above says what each one is for) onto
   the new files — they will correctly count as local edits for the NEXT
   update.
3. Upstream **dependency changes** are printed by the tool: reconcile the
   promoted direct deps in the root package.json and, if the tarball shipped
   nested `node_modules` changes, refresh `vendor/plannotator/node_modules`
   deliberately (it is not touched automatically).
4. `npm install && npx vitest run && npm run typecheck &&
   npx eslint . --max-warnings=0` — the prompts contract test and the
   plannotator-linked tests catch behavioral drift.
5. Bump the version/provenance table above.

The tool never touches locally-added paths (`VENDORING.md`,
`node_modules/`, the manifest itself), and `--dry-run` runs the whole refresh
against a throwaway copy first.

## Testing notes

- `scripts/vendor-plannotator.test.mjs` covers the plan/apply/force/conflict
  logic hermetically (fixture trees + a real tar unpack).
- The root ESLint and Prettier gates still ignore the upstream `vendor/` payload;
  the package has standalone quality gates instead. Run them from the repository
  root with `npm run test:plannotator:quality`, or directly with
  `npm --prefix vendor/plannotator run typecheck`, `lint`, and `format:check`.
  For an isolated checkout, run `npm ci` in `vendor/plannotator` first (and allow
  dependency install scripts so native `node-pty` is rebuilt).
  The vendor ESLint config is self-contained (it does not import the root config)
  and applies core + TypeScript recommended rules with the known upstream
  diagnostics grandfathered per file/rule. Formatting covers the local quality
  configuration and the jj regression test, not upstream's payload formatting.
- `npm run test:plannotator` runs the complete Bun suite and those standalone
  quality gates. The vendor TypeScript project checks production sources and the
  focused jj runtime test; the remaining Bun tests execute under `bun test`.
