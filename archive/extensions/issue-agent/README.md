# issue-agent (archived 2026-09-27)

The issue-agent extension — an issue-backed autonomous coding workflow
orchestrator (Forgejo/GitHub issues → plan → execute → review → PR) — is
**archived, not deleted**. It is no longer loaded: pi's extension discovery
scans `.pi/extensions/*` for `index.ts`, and this directory lives outside it.
It is also excluded from the npm package (`files` ships `.pi/extensions/`),
the typecheck (`tsconfig.json` includes `.pi/extensions/**/*.ts`), and the
test run (`vitest.config.ts` include patterns) — move it back to
`.pi/extensions/issue-agent` to restore all three.

## Why it was archived

The 2026-09-27 themed project-wide review flagged it as the repo's highest
collateral-damage risk (Architecture #1):

- a **2,625-line god module** — a 35-entry `__issueAgentTest` barrel that is
  effectively the entire implementation;
- a **third copy of `pidAlive`** (the `_shared` layer already owns it);
- a **hand-rolled file lock with a TOCTOU race** where `proper-lockfile` is
  the established primitive in this repo.

It was deferred behind the smaller High-Priority review fixes (sed `e`-flag
guard, mode-commands/subagent import cycle, cost-history deletion). The
planned shape when it comes back: decompose into
`forgejo/ / worktree/ / states/ / queue/ / run-loop` and adopt the shared
lock.

## What is in here

- `index.ts` — the whole extension (tools `issueAgentAsk` / `issueAgentList`,
  the run state machine, Forgejo/GitHub HTTP, worktree management, PR
  creation).
- `index.test.ts` — its test suite (not run while archived; paths are
  relative, so it works again in place).

Note: `bin/launcher-helpers.test.mjs` only uses "issue-agent" as a fixture
directory name in a hermetic temp ext dir — it does not depend on this
directory.

## Restoring

```
mv archive/extensions/issue-agent .pi/extensions/issue-agent
```

remove `archive/**` from the `ignores` list in `eslint.config.mjs`, then
`npm run typecheck && npm run lint && npm test` (its ~40 `any` lint
warnings rejoin the ratchet count).
