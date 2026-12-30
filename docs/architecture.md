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

- `composeLauncherArgv(...)` builds the shared Node/Pi-Bolt argv and strips the launcher-only `--no-update-check` flag.
- `wireLauncherChild(...)` forwards parent SIGINT/SIGTERM/SIGHUP and mirrors child close status/signal.
- `discoverBundledExtensionArgs(extDir, options)` enumerates bundled extensions and skips branding in subagent mode.
- `shouldAppendAgentsMd(base, append)` avoids loading the same prompt twice, including symlink-equivalent paths.

## Extension model

Extensions live under `.pi/extensions/<name>/index.ts` and export a pi setup function. Most extensions register event handlers on the `ExtensionAPI`, add slash commands, or provide tools.

Important extension groups:

- **Prompt/context shaping**: `skill-inject` (includes knowledge injection), `tool-gating`, `mm-placeholder-guard` (per-request rewrite of known VLM placeholder tokens in prompt text when the request carries images, so self-hosted VLM servers don't fail on literal `<image>` strings in history).
- **Safety and permissions**: `write-guard`, `read-guard`, `permission-gate`, `security`, `plan-delete-guard`, `filter-read`.
- **Developer tools**: `extra-tools`, `lsp`, `codebase-memory-direct`, `evidence`, `evidence-compact`, `browser`, `browser-extract-retention`, `edit-custom`, `bash-cwd`, `session-delete`.
- **Agent workflows**: `issue-agent`, `subagent`, `plan-mode`, `mode-commands`, `fix-review`, `reflect-skills`, `breadcrumbs`, `clear-command`, `workflow-runner`.
- **UI/monitoring**: `powerline-footer-unified`, `usage-dashboard`, `quality-monitor`, `finalize-warn`, `inspect`, `branding`, `checkpoint`, `benchmark-profiles`, `llama-cpp-provider`.

Shared utilities that are used by multiple extensions belong under `.pi/extensions/_shared` or a focused extension-local module. Monitoring note: `_shared` now has bidirectional edges (documented, acyclic); watch for further upward coupling.

## Issue-agent and subagents

`issue-agent` coordinates GitHub/Forgejo issue work:

- discovers labeled issues and PRs,
- checks model availability before spawning work,
- checks out worktrees under the configured workdir,
- runs a subagent through `.pi/extensions/_shared/delegation/runner.ts`,
- posts plans, execution summaries, PR reviews, and state-label transitions.

The `.pi/extensions/subagent/runner.ts` path remains only as a compatibility
re-export wrapper for existing consumers.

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
  `shouldAppendAgentsMd` dedupe (file exists and resolves to a different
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

## Cross-extension channels

Most extension-to-extension coordination is shared code under `_shared/`
(imported, not evented). One exception is the **delegation-timing** event
channel — the only cross-extension event wire in the bundle:

- **Channel**: `little-coder:delegation-timing` (`DELEGATION_TIMING_CHANNEL`,
  `_shared/delegation-timing.ts`). The host's EventBus is synchronous (a
  plain EventEmitter wrapper), so a listener sees `start`/`wait`/`end`
  strictly in the order the run produced them.
- **Wire format**: `{ kind: "start" | "end" | "wait", runId: string,
source: "pipeline" | "workflow" }`. `start` may carry display-only
  `command` / `label` (each truncated to 200 chars); `wait` carries
  `on: boolean` (true = the run now blocks on human input, false = it works
  again). The subscriber treats the payload as untrusted input:
  `parseDelegationTimingEvent` validates it and returns `null` for anything
  malformed, so a bad payload can never crash the listener or desync its
  per-run depth counters.
- **Why it exists**: the /review-*, /deep-plan, /deslop, and /workflow
  commands do their work in isolated pi subagent processes while the parent
  sits in its command handler — no `agent_start` / `agent_settled` fires in
  the parent during the run, so a "AI working" time tracker sees nothing
  without this channel.
- **Emitters**: `mode-commands/pipeline.ts` emits `start` once all preflight
  gates pass and `end` when the run reaches its terminal state
  (ok/failed/rejected); `workflow-runner/runner.ts` emits the same pair plus
  `wait` around human gate prompts.
- **Subscriber**: the `invoiceninja` time-tracking extension keeps its task
  timer running for the subagent wall time (as it does for an agent run),
  pausing it — like a user-wait — while every active run waits on the human.
- **Fail-safe semantics**: emission is fire-and-forget and never throws (a
  timing listener must never break a run); a host without an event bus
  degrades to a no-op; a run with no subscriber (or with unparseable events)
  behaves exactly as it did before the channel existed.

## Memory & concurrency

The launcher (`bin/little-coder.mjs`) is the process root of every tree:
parent pi, subagent children, and the pi-inspect server all descend from it.
Memory and long-lived processes are governed there:

- **Per-process heap cap**: the launcher prepends
  `--max-old-space-size=<N>` to the child pi argv, and the subagent runner
  does the same for every delegated child (`.pi/extensions/_shared/delegation/runner.ts`).
  Both resolve through the SAME shared policy module
  (`.pi/extensions/_shared/process-policy.mjs`, re-exported by
  `bin/launcher-helpers.mjs`), so no extension layer imports from `bin/`.
  `LITTLE_CODER_MAX_OLD_SPACE_MB`: unset/empty/invalid/negative → the
  machine-derived default `min(4096, max(512, ⌊totalRAM/4⌋))` MB (a quarter
  of system RAM: four concurrently capped children fit in RAM; the floor keeps
  small machines usable, the ceiling keeps any single process ≤ 4 GB),
  `0` → disabled (fail-safe: capped). The launcher exports the RESOLVED value
  to the child environment, so the whole tree — including nested subagent
  depths and the pi-inspect server, which inherits the launcher env — resolves
  one consistent cap. This is a per-process V8 old-space limit, NOT a
  tree-wide cgroup budget: total memory still scales with concurrency
  (`little_coder.max_concurrency`, default 8, lowered by
  `effectiveMaxConcurrency` when free RAM is low) × per-process working set —
  `/memory` surfaces the implied worst case (heap limit × max_concurrency)
  so the operator can see the number before the tree OOMs.
- **Fan-out cannot outrun the concurrency cap.** Two gates sit in front of
  the machine-wide slot pool. (1) _In-process backpressure_: the subagent
  runner counts ACTIVE (queued + running) `runAgent` calls in its own
  process; past `little_coder.max_queued_subagents` (default 64, `0` =
  unlimited) a call is REFUSED before queueing with a retryable error — a
  runaway model fan-out (hundreds of tasks) never becomes hundreds of
  shared-queue waiters. (2) _No-degrade rule for delegation_: a subagent's
  queue wait uses `acquireSlot({ onTimeout: "fail" })` — passing the queue
  deadline REFUSES the run (nothing held, no degraded marker, nothing
  spawned) instead of degrading to an uncounted run. The degrade path stays
  only for interactive session waits (bounded: one extra process per
  session, marked in the state file). Degrading for fan-out would release
  every N » cap waiter at the same deadline as a simultaneous UNCOUNTED
  stampede of full pi processes — the exact OOM the cap exists to prevent
  (a refusal breaks the nested-delegation deadlock just as cleanly as a
  degrade did, without the memory).
- **Browser session idle release**: the browser extension keeps one chromium
  session per pi session (`LITTLE_CODER_SESSION_ID`, else a single
  process-global key). When the LAST in-flight browser tool operation of a
  session finishes, its per-key `.unref()` idle timer is (re)armed for
  `LITTLE_CODER_BROWSER_IDLE_MINUTES` (default 5, `0` disables, invalid → 5)
  — any new operation disarms it, so a long or concurrent operation can
  never be torn down mid-flight, and the timer only resets the session
  object it was armed for (identity-checked), never a fresh session that
  replaced a detached one. When it fires, that session's browser is torn
  down (page/context/browser close) and a later browser call relaunches it
  lazily via `ensureSession`.
- **pi-inspect auto-stop on session end**: the inspect extension records the
  pid of a server it actually spawned on a free port. On `session_shutdown` it
  kills ONLY that recorded pid — SIGINT, a 500 ms grace, then SIGKILL if the
  pid is still alive — with NO port scan. A server that was already running on
  `:5462` (started externally) is never touched at shutdown; the manual
  `/inspect stop` keeps its port-scan backstop.
- **pi-inspect capture gating (default OFF)**: per-event capture
  (`session_start` / `before_agent_start` / `before_provider_request`)
  does nothing until something CONSUMES the data: any use of the `/inspect`
  command in the process arms it, or force it from the start with
  `LITTLE_CODER_INSPECT_CAPTURE=1` (disable: unset/`0`/`false`/`off`).
  Unarmed, the per-LLM-request cost is a boolean check — no serialization,
  no fs, no package discovery (the pre-fix path re-serialized the FULL
  session store + provider payload with pretty `JSON.stringify` and
  `writeFileSync` on EVERY request: O(store) per call → O(n²) per session,
  multi-hundred-ms event-loop stalls on long sessions). Armed, the hook
  stores REFERENCES and a debounced (~250 ms) ASYNC flush coalesces an
  N-request burst into ONE atomic (tmp+rename) snapshot write; durability
  traded: a hard crash loses the last <250 ms of captures (explicit
  `/inspect` actions await their write; `session_shutdown` flushes first).
  The expensive package scan (`DefaultPackageManager.resolve`) runs at
  most ONCE per process per cwd and is invalidated by a settings toggle.
  Bounded growth: `MAX_SNAPSHOTS` = 20 index records on disk (oldest
  snapshot files unlinked on eviction) and `MAX_TRACKED_SESSIONS` = 16
  in-memory capture states (payload references, oldest dropped). All of
  this state lives on `globalThis.__littleCoderInspectState` (the required
  jiti side-table pattern); the store root moves with
  `LITTLE_CODER_INSPECT_DIR` (default `~/.pi/agent/inspect`), and
  `INSPECT_SNAPSHOT_DIR` moves just the snapshots dir — the pi-inspect
  server reads the SAME variable, so set both together if you move it.
- **Session-outline cache dedup**: pi's per-extension jiti loader gives each
  importing extension its own module instance of `_shared/session-history.ts`
  (breadcrumbs, reflect-skills, costs via cost-history). The outline cache
  therefore lives on `globalThis.__littleCoderSessionOutlineCache` so all
  instances share ONE store of full turn text instead of N copies.
- **Subprocess registry dedup**: the same jiti split (plus the `--import`
  preload, which loads its own native-ESM instance) meant the child-process
  registry in `_shared/subprocess.ts` existed ×2, each instance blind to the
  other's children. It now lives on
  `globalThis.__littleCoderSubprocessRegistry` (`{processes: Map, nextId,
childIds: WeakMap}`), so the preload, every extension, and `/memory` see ONE
  registry; entries still self-remove on exit/error, so the shared map stays
  bounded by the live child count.
- **`/memory` command**: the session-store-meter extension (home of `/store`)
  also registers `/memory` — one line each for `process.memoryUsage()` (rss,
  heapUsed/heapTotal, external, arrayBuffers), the v8 `heap_size_limit` (shows
  the effective `--max-old-space-size` cap), the same session-store estimate
  `/store` shows, and the count + name/pid/elapsed of live tracked children
  from the shared registry (no output contents). No new env vars; `/store`
  remains the store-specific view.
- **Compaction reservation**: we deliberately do _not_ set
  `compaction.reserveTokens`. The shipped `.pi/settings.json` carries no
  `compaction` block at all (a pin there would be inert — pi reads
  `<agentDir>/settings.json` and the _project's_ file, never our npm-installed
  copy), so pi-core's default **16384** is the effective value, which is exactly
  what the old explicit pin resolved to all along (the earlier
  `compactPercent: 85` was a dead key pi-core never reads). A larger fixed
  override (e.g. 20480) was
  considered and rejected: pi-core compacts at
  `contextWindow - reserveTokens`, so 20480 forces compaction at ~12.3k
  tokens on a 32k-window local model (~37% of the
  window), while the protected summary write is capped at
  `min(0.8 × reserve, model.maxTokens)` (≤ 8192 for every model here) —
  the extra reserve buys nothing. 16384 keeps compaction headroom for
  the summary write without starving the small local models. Follow-up:
  a window-proportional reservation before targeting profiles below ~32k
  context.

## Benchmarks

Benchmark integration lives under `benchmarks/`.

- Python adapters spawn pi in RPC mode.
- The Python/pytest benchmark suite covers RPC startup, extension propagation,
  and GAIA scorer behavior; `npm run test:py` runs the full `benchmarks/` suite.
- Benchmark-specific profile overrides are stored in `.pi/settings.json` and implemented by `benchmark-profiles`.

## Postinstall patches

`scripts/patch-node-modules.mjs` patches third-party packages under `node_modules` after install (pi-vcc compaction guards, pi-ai error classification, and — inside the version-hashed `pi-coding-agent` bundle chunk — prompt preflight queueing/cancel and session-store payload pruning). This is intentionally covered by tests because upstream package updates can invalidate exact text replacements. Plannotator is deliberately NOT part of this anymore: it is fully **vendored** at `vendor/plannotator/` — the former "plannotator …" patch series and its three tsc stubs became baked-in source edits, `UPSTREAM-SHA256SUMS` records the pristine upstream hashes, and `node scripts/vendor-plannotator.mjs --check|--to <version>` pulls upstream updates without clobbering local edits (full story: `vendor/plannotator/VENDORING.md`). Postinstall's only plannotator job is `ensurePlannotatorLink`: it keeps `node_modules/@plannotator/pi-extension` as a relative symlink to the vendor copy so bare-specifier imports, the launcher's `littleCoder.packages` resolution, and the compile-pi-bolt farm keep working — a stale REAL directory at that path is warned about loudly and never auto-deleted.

When dependencies are updated, run:

```sh
npm test
npm run typecheck
```

and inspect patch test failures before publishing.

## Known limitations

- **Browser SSRF guard, request level** (`.pi/extensions/browser/index.ts`,
  Security M3): the navigate-time guard is fail-closed and re-checks every
  answer the OS resolver returns, but the request-level interceptor only
  matches literal IP addresses — Chromium performs its own DNS lookup, so
  the check-then-fetch TOCTOU is real, and a public page's subresource or
  redirect to a hostname that resolves locally (e.g. `127.0.0.1.nip.io`)
  gets no DNS re-check. Accepted residual: Playwright exposes no socket
  pinning to close it, and the agent browser is a single-user
  research/automation browser, not an adversarial input channel. The full
  guard semantics and the TOCTOU note live in the header comments of
  `isRestrictedLocalAddress` / `resolvedRestrictedIp` in that file.

## Validation checklist

Before release or broad refactors:

```sh
npm test
npm run typecheck
node bin/little-coder.mjs --help
```

The Python benchmark tests require `pytest` and run as the full benchmarks suite:

```sh
npm run test:py
```
