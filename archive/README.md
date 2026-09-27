# archive/

Code that is deliberately **not** active in this build — kept in-repo so it
can be restored without archaeology. Nothing in this tree is loaded by the
pi extension discovery (`.pi/extensions/*`), shipped in the npm package
(`files`), typechecked (`tsconfig.json`), or tested (`vitest.config.ts`).

- `extensions/issue-agent/` — archived 2026-09-27 pending decomposition
  (see its README for the reasons and the restore command).

Restoring a package: move it back to its original location AND remove the
`archive/**` entry from `eslint.config.mjs` ignores, otherwise it will be
silently out of the lint gate.
