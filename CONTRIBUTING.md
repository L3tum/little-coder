# Contributing

Everything CI runs for a push/PR, in the order the gates fail fastest. One
command per gate, runnable from a clean checkout of the branch:

| Gate                         | Local command                                                           | CI step (`test.yml`)                     |
| ---------------------------- | ----------------------------------------------------------------------- | ---------------------------------------- |
| Lint (JS/TS)                 | `npm run lint`                                                          | Lint                                     |
| Lint (Python)                | `ruff check .`                                                          | Install ruff + Lint Python               |
| Format                       | `npm run format:check` (fix: `npm run format`)                          | Prettier (format check)                  |
| Types (TS)                   | `npm run typecheck`                                                     | Run typecheck                            |
| Types (JSDoc-checked `.mjs`) | `npm run typecheck:checkjs`                                             | Run checkJs typecheck                    |
| Tests                        | `npm test`                                                              | Run Vitest suite                         |
| Coverage ratchet             | `npx vitest run .pi/extensions/ --coverage`                             | Run coverage (.pi/extensions only)       |
| Python tests                 | `npm run test:py`, `python -m pytest benchmarks/test_gaia_scorer.py -q` | Run Python tests / Run GAIA scorer tests |

`npm run test:all` chains test + both typechecks + the web-UI E2E. The E2E and
concurrency scripts (`npm run webui:e2e`, `webui:failover`, `webui:browser`,
`workflows:e2e`, `test:concurrency-*`) are separate commands because they spawn
real children and take minutes.

## Lint

`npm run lint` is `eslint . --max-warnings=0`: a warning fails the gate, so
`"warn"` is not a way to park a finding.

Three tiers matter when you add a rule exception, because they cover different
environments (see the comments in `eslint.config.mjs`):

- **TypeScript** (`*.ts`/`*.mts`/`*.cts`) — `typescript-eslint`'s recommended
  set, which is where type-unaware core rules are turned off on purpose.
- **Plain JS** (`**/*.mjs`, `**/*.js`, `**/*.cjs`) — the built-in
  `eslint:recommended` set plus scoped environment globals (Node for launchers,
  scripts and the runtime-loaded `.pi/extensions/**/*.mjs` modules; browser for
  `.pi/extensions/webui/www/**`). This tier is the only thing checking code that
  never passes through `tsc`, so keep it strict.
- **Tests** — a few `@typescript-eslint/*` relaxations for `*.test.ts`.

Two things this repo deliberately does **not** depend on: `@eslint/js` and
`globals`. The recommended rule set is derived from the installed ESLint core
(`builtinRules` → `meta.docs.recommended`) and the global lists are hand-written
in `eslint.config.mjs`. Consequences:

- Adding a real global (a script-tag global, a test double) means a
  `/* global name */` comment in the file that uses it — that is the narrowest
  possible exception and it stays visible at the call site.
- A genuinely Node- or browser-wide global belongs in `nodeGlobals` /
  `browserGlobals` / `commonJsGlobals` in `eslint.config.mjs`, not in a file
  comment.
- If you do add `@eslint/js` as a devDependency, replace the derivation with
  `...js.configs.recommended` and delete the hand-rolled copy.

Two recommended rules are switched off repo-wide, each with the reason written
next to it in `eslint.config.mjs`: `no-useless-assignment` (the defensive
`let x = fallback; try { x = risky(); } catch { x = fallback; }` idiom) and
`no-empty`'s empty-`catch` case (best-effort cleanup). Do not re-enable either
without removing the idiom it flags.

`npm run lint:python` is currently `npx ruff@latest check .`, which cannot work:
npm's `ruff` package is an unrelated 2017 library with no executable. Until
`package.json` is fixed, run the pinned ruff directly — `pip install
ruff==0.16.1 && ruff check .` — matching `required-version` in `ruff.toml`, which
makes a version mismatch fail loudly instead of letting findings drift.

## Tests

Targeted runs are the norm; pass an explicit path:

```bash
npx vitest run .pi/extensions/webui/          # one area
npx vitest run .pi/extensions/subagent/runner-events.test.ts
```

> **Whole-repo `npx vitest run` is safe.** It used to be the opposite: the bolt
> suite renamed the real `./pi-bolt-runtime/` (~540 MB) aside for the duration of
> the run and back afterwards, so a Ctrl-C, an OOM kill or a crashed worker in
> that window left the checkout unable to boot bolt until
> `scripts/fetch-pi-bolt.sh` re-downloaded ~240 MB. It now runs a **copy** of
> `bin/` inside a throwaway package root, so every vendored path resolves under
> the temp dir and the checkout is only ever read; `afterAll` compares the real
> runtime's listing + sizes against what it saw at start and fails the file if
> they differ. The single intentional write is recovery — a stray
> `pi-bolt-runtime.test-aside-*` left by an older run gets adopted back, and only
> when `pi-bolt-runtime/` is genuinely missing.
>
> Coverage stays scoped to `.pi/extensions` in CI, but for a quieter reason: that
> is the tree `scripts/coverage-baseline.json` was measured against, and widening
> the scope moves every total and would need a re-baselined floor. It is not
> there for protection.

## Line endings (read this before chasing a red `format:check`)

The repository is canonical **LF** and `.gitattributes` enforces it
(`* text=auto eol=lf`). If your machine has `core.autocrlf=true` (the default
Windows installer, and common in long-lived macOS/Linux clones made before the
policy existed), git smudges CRLF into every working file at checkout. Prettier's
default is `endOfLine: "lf"`, so `npm run format:check` then reports hundreds of
files you never touched, and `npm run format` would rewrite the entire tree.

Check first:

```bash
git config --get core.autocrlf
```

- `true` on a fresh clone: set it per-repo (`git config core.autocrlf input` on
  macOS/Linux, `false` on Windows), delete and re-clone, or renormalize.
- `format:check` red on untouched files: this is the checkout, not your patch.
  The owner fixes it once, on a **clean** tree, with the renormalization commit
  described at the top of `.gitattributes` (`git add --renormalize .`). Do not
  run that command while other work is uncommitted, and do not "fix" the problem
  by running `prettier --write .` in a CRLF checkout.
- Per-user alternative: `git config --global core.eol lf` plus
  `git config --global core.autocrlf false`, or `core.renormalize=true` on
  2.19+.

`.mjs`/`.ts` source is unaffected either way — Node and `tsc` accept CRLF — which
is exactly why the silent breakage showed up in a frontmatter parser first, not
in the format gate. See the header of `.gitattributes`.

## Notes for the reviewer-facing gates

- `eslint.config.mjs` comments carry the _why_ for every exception; a new
  exception needs a one-line reason there, not just a rule toggle.
- `scripts/coverage-baseline.json` is a rise-only ratchet: coverage may dip
  nothing, and the gate never fails for "not high enough yet".
- Archived code under `archive/` is outside every gate (eslint, prettier,
  tsc, vitest). Restoring a package means removing its entry from
  `eslint.config.mjs` **and** `.prettierignore` — see `archive/README.md`.
