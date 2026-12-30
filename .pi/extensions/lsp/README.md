# lsp — vendored extension (origin: prateekmedia/pi-hooks)

This extension is **vendored** from the `lsp` package of
[prateekmedia/pi-hooks](https://github.com/prateekmedia/pi-hooks/tree/main/lsp)
(MIT). It provides the `lsp` tool (definitions, references, hover, signatures,
symbols, rename, code actions, diagnostics) backed by real language servers.

## Provenance

- **Upstream source:** `https://github.com/prateekmedia/pi-hooks/tree/main/lsp`
- **Vendored:** 2026-05-24 (commit `f92ebb5`, "feat: Vendor-in various small
  extensions like secret-erasure and write-blocks; Add lsp and add c# support;
  …")
- **Core files:** `lsp-core.ts` (server lifecycle + JSON-RPC),
  `lsp-authorization.ts` (execution/file authorization), `lsp-tool.ts`
  (tool registration), `index.ts` (extension wiring + diagnostics).

## Upstream status (checked 2026-09-27)

The upstream `lsp/` directory has had **no code changes since 2026-05-16**,
i.e. nothing after this repo vendored it:

| Upstream commit                                                                       | Date       | Change in `lsp/`                                                                         |
| ------------------------------------------------------------------------------------- | ---------- | ---------------------------------------------------------------------------------------- |
| `5590a3b` "bump version to 1.0.5"                                                     | 2026-05-16 | `lsp/package.json` version 1.0.4 → 1.0.5 only                                            |
| `f740585` "fix: bump packages"                                                        | 2026-05-16 | `@mariozechner/*` → `@earendil-works/*` import rename (`lsp-tool.ts`, `lsp.ts`)          |
| `58430fc` "fix(lsp): use selectionRange instead of range for symbol position display" | 2026-03-18 | `collectSymbols()` moved into `lsp-core.ts` with `selectionRange`-first symbol positions |

Our snapshot (taken 2026-05-24) **already includes both** the
`@earendil-works` rename and the `selectionRange` fix, so the vendored copy
is current as of this check. If re-syncing in the future, compare
`https://github.com/prateekmedia/pi-hooks/commits?path=lsp` against this table
and cherry-pick by hand — see "Local divergence" below for why a blind
overwrite is wrong.

## Local divergence (do NOT re-copy from upstream)

Since vendoring, this copy has been heavily adapted for little-coder
(~1,500 inserted lines across the extension; `git log -- .pi/extensions/lsp/`
for the full list):

- `de09c6e` (2026-08-02) — large integration pass: formatting, subagent/planning
  integration, tests, C# support.
- `f0f56de` / `6405ddd` (2026-09-*) — performance: bounded long-session memory
  growth, capped peak RAM/heap in the LSP manager.
- `1c284b2` — review-round hardening (shutdown reasons, v2 guard, server
  hardening).

Upstream's own test suite (`tests/lsp.test.ts`) is intentionally **not**
vendored; local behavior is covered by `lsp-core.test.ts`, `index.test.ts`,
and `lsp-review.test.ts` in this directory.

## Execution authorization and workspace boundaries

- LSP calls use the shared `little_coder.security.prefixes` policy with the
  `lsp` command segment (and action-specific forms such as `lsp symbols`).
  The default is `ask`; a missing UI, a denied prompt,
  manual mode without an allow, or away mode without a pre-approval blocks
  execution. An allow policy or an explicit confirmation authorizes the
  affected project root for the session.
- Startup warmup does not run for untrusted projects. The preferred
  `node_modules/.bin/typescript-language-server` executable additionally
  requires project trust or explicit LSP approval. Other project-local
  executables are held to the same boundary when their canonical path is
  inside the project.
- Source files, discovered roots, project markers, and path-bearing server
  executables are canonicalized before use. Files and roots outside the
  workspace are rejected, including symlink escapes.
- Workspace diagnostics use a bounded worker pool (four files at most) and
  one request-level deadline covering queue wait, initialization, push waits,
  and pull fallback.

## Re-sync procedure

1. Check `https://github.com/prateekmedia/pi-hooks/commits?path=lsp` for
   commits newer than the ones listed above.
2. `git diff` each candidate commit's `lsp-core.ts` / `lsp-tool.ts` changes
   against this tree (expect context drift — apply by hand).
3. Run `npx vitest run .pi/extensions/lsp/` and the typecheck/lint gates.
4. Update the "Upstream status" table in this file.
