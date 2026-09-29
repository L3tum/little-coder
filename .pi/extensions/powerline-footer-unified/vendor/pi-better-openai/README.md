# Vendored: pi-better-openai (usage + auth chain)

Copied from `node_modules/pi-better-openai/src/` on **2026-09-27** so the
powerline footer stops importing `node_modules` source internals directly
(review Arch #4 — a package update would silently shift these files under
the extension's feet):

| File            | Upstream source     |
| --------------- | ------------------- |
| `paths.ts`      | `src/paths.ts`      |
| `codex-auth.ts` | `src/codex-auth.ts` |
| `usage.ts`      | `src/usage.ts`      |

Only `parseUsageSnapshot`, `requestCodexUsage`, and `UsageSnapshot` are
consumed (by `index.ts`); the rest of the chain (`getCodexCredentials`,
`piAgentDir`) exists because `requestCodexUsage` needs it.

**Re-syncing:** when pi-better-openai updates, diff these copies against
`node_modules/pi-better-openai/src/`, apply the upstream changes here, and
keep `usage.test.ts` green (it pins the parse behavior the footer relies
on). The header comment in each file records the sync date.

**Re-sync obligation:** when the bundled `pi-better-openai` dependency is
bumped, this vendored copy MUST be re-synced (or the divergence explicitly
documented here) — the `package.json` version and this copy must not drift
silently apart.
