# Architecture Guide

little-coder is a launcher and extension bundle for the `pi` coding-agent runtime. The historical pre-pi Python design is preserved in Git history and release tags; this document describes the current TypeScript/pi architecture.

## Runtime flow

1. `bin/little-coder.mjs` is the CLI entry point.
2. It validates Node.js `>=22.19.0`, resolves the bundled `@earendil-works/pi-coding-agent` CLI, and builds an explicit pi argv.
3. It disables pi's automatic cwd extension/context discovery with `--no-extensions` and `--no-context-files`.
4. It loads the bundled `AGENTS.md`, appends a cwd `AGENTS.md` when it is a different file, discovers bundled `.pi/extensions/*/index.ts`, and loads pi-extension packages declared in `package.json` under `littleCoder.packages`.
5. It writes best-effort global pi settings under `~/.pi/agent` or `PI_CODING_AGENT_DIR` to suppress upstream startup noise.
6. It spawns pi with `process.execPath` and argv arrays rather than shell strings.

Subagent runs are detected with `LITTLE_CODER_SUBAGENT` or `PI_SUBAGENT_DEPTH`. In subagent mode, branding is skipped and stdio is piped so callers can capture output.

## Launcher helpers

`bin/launcher-helpers.mjs` contains the testable launcher primitives:

- `applySubAgentEnv(env)` sets quiet/offline subagent environment variables.
- `discoverBundledExtensionArgs(extDir, options)` enumerates bundled extensions and skips branding in subagent mode.
- `shouldAppendSystemPrompt(base, append)` avoids loading the same prompt twice, including symlink-equivalent paths.

## Extension model

Extensions live under `.pi/extensions/<name>/index.ts` and export a pi setup function. Most extensions register event handlers on the `ExtensionAPI`, add slash commands, or provide tools.

Important extension groups:

- **Prompt/context shaping**: `skill-inject` (includes knowledge injection), `tool-gating`, `mm-placeholder-guard` (per-request rewrite of known VLM placeholder tokens in prompt text when the request carries images, so self-hosted VLM servers don't fail on literal `<image>` strings in history).
- **Safety and permissions**: `write-guard`, `read-guard`, `permission-gate`, `security`, `plan-delete-guard`, `filter-read`.
- **Developer tools**: `extra-tools`, `lsp`, `codebase-memory-direct`, `evidence`, `evidence-compact`, `browser`, `browser-extract-retention`, `edit-custom`, `bash-cwd`, `session-delete`.
- **Agent workflows**: `issue-agent`, `subagent`, `plan-mode`, `mode-commands`, `reflect-skills`, `breadcrumbs`, `clear-command`, `workflow-runner`.
- **UI/monitoring**: `powerline-footer-unified`, `usage-dashboard`, `quality-monitor`, `finalize-warn`, `inspect`, `branding`, `checkpoint`, `benchmark-profiles`, `llama-cpp-provider`.

Shared utilities that are used by multiple extensions belong under `.pi/extensions/_shared` or a focused extension-local module. Monitoring note: `_shared` now has bidirectional edges (documented, acyclic); watch for further upward coupling.

## Issue-agent and subagents

`issue-agent` coordinates GitHub/Forgejo issue work:

- discovers labeled issues and PRs,
- checks model availability before spawning work,
- checks out worktrees under the configured workdir,
- runs a subagent through `.pi/extensions/subagent/runner.ts`,
- posts plans, execution summaries, PR reviews, and state-label transitions.

The issue-agent uses labels as its durable state machine. Global in-process variables are used only for the currently running queue loop and active work item.

### Subagent system-prompt composition

Children are fresh pi processes, so the runner rebuilds each child's system
prompt from CLI args (pi never restores a parent's system prompt on session
resume). The composition mirrors the parent launcher (`bin/little-coder.mjs`):

- **base**: the parent's `--system-prompt` (bundled AGENTS.md) is proxied to
  every child verbatim.
- **project AGENTS.md** (`resolveChildAgentsMdPath`): the child keeps the
  PARENT's AGENTS.md while it works in the parent's cwd (same project — the
  same file, so a fork continues the parent's project context), and gets its
  OWN `<cwd>/AGENTS.md` in a different cwd. Both go through the launcher's
  `shouldAppendSystemPrompt` dedupe (file exists and resolves to a different
  file than the base; symlink-aware, so running from the package root does
  not load the bundled AGENTS.md twice).
- **per-agent prompt**: spawn children get it via
  `--append-system-prompt` (after the project AGENTS.md, the parent's order).
  Fork children use the "alternative" prompt mode: the system prompt is NOT
  rewritten — the agent prompt is folded into the task USER message
  (`foldAgentPromptIntoTask`), positioned between the forked parent context
  and the task text. The parent's own `--append-system-prompt` flags are
  intentionally neither proxied nor captured; the runner composes each child's
  appends itself.

## Benchmarks

Benchmark integration lives under `benchmarks/`.

- Python adapters spawn pi in RPC mode.
- `benchmarks/test_rpc_client.py` is an optional Python/pytest smoke suite for RPC startup and extension propagation.
- Benchmark-specific profile overrides are stored in `.pi/settings.json` and implemented by `benchmark-profiles`.

## Postinstall patches

`scripts/patch-node-modules.mjs` patches third-party packages under `node_modules` after install (plannotator shims, pi-vcc compaction guards, pi-ai error classification, and — inside the version-hashed `pi-coding-agent` bundle chunk — prompt preflight queueing/cancel and session-store payload pruning). This is intentionally covered by tests because upstream package updates can invalidate exact text replacements. Long-term plan: upstream the plannotator patch changes; until then the text-match patches are a maintenance hotspot — re-verify them on every dependency bump (postinstall now warns explicitly when a stub is applied or a patch's expected pattern is missing).

When dependencies are updated, run:

```sh
npm test
npm run typecheck
```

and inspect patch test failures before publishing.

## Validation checklist

Before release or broad refactors:

```sh
npm test
npm run typecheck
node bin/little-coder.mjs --help
```

The optional Python benchmark smoke tests require `pytest`:

```sh
python3 -m pytest benchmarks/test_rpc_client.py -q
```
