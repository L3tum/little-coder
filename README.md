![little-coder — a coding agent for the laptop in front of you](assets/banner.svg)

# little-coder

**This is a fork of the original little-coder by itayinbarr introduced in [_Honey, I Shrunk the Coding Agent_](https://open.substack.com/pub/itayinbarr/p/honey-i-shrunk-the-coding-agent)**. If you want to read some background, start there.

## Highlights

- Optional compiled runtime -- `little-coder-bolt` boots the same extensions on [Pi-Bolt](https://github.com/opensec-git/Pi-Bolt), a build of pi compiled ahead of time: `scripts/fetch-pi-bolt.sh` gets the ~246 MB binary and `scripts/compile-pi-bolt.sh` bakes this repo's extensions into it (re-run it after editing one), so 52 of the 53 run as machine code -- opt-in, a second command, the Node launcher untouched, with the timings (including what Pi on Node really pays) and the known gaps written up in [docs/pi-bolt-experimental.md](./docs/pi-bolt-experimental.md)
- Built on [pi](https://pi.dev) as the minimal core -- supports any pi extensions for customization
- Efficient System Prompt -- the standard system prompt [AGENTS.md](./AGENTS.md) is only ~3000 characters including dynamic steering, so about ~750 tokens at ~4 characters per token
- Subagent support -- Select the model (`/subagent-model [subagent] [model]` or for all subagents `/subagent-model-all [model]`) and improve your context efficiency
- Dynamic Subagent Steering -- automatically injects a notice for subagent use depending on the selected level `/subagent-level (off|low|medium|high|xhigh)`
- Dynamic Skill Steering -- reads frontmatter entries from skill files, including tools like [bash](./skills/tools/bash.md), to remind the agent how to do things
- Extra-tooling support -- the `bash` tool takes an optional `cwd` parameter, so an agent that would otherwise open every command with `cd [cwd]` can run in a subdirectory directly.
- Dynamic tool loading -- skills load on demand instead of at startup, and `list_tools` / `list_skills` print what is live right now, so the 500 tools you installed "just in case" cost no context.
- LSP support -- building on top of [pi-hooks/lsp](https://github.com/prateekmedia/pi-hooks/tree/main/lsp) with some minor updates like C#/.NET support
- Breadcrumbs -- Search through old sessions
- Efficient browsing tools -- browser tools stay off by default (except `webfetch` / `websearch`) so they neither bloat context nor confuse the agent, and the agent enables them itself when a task needs them.
- Tuned for small models -- Failed tool call steering, Write Guards, CWD Guards, Looser Parameter Enforcement, Heuristical Improvements, etc.
- Efficient Planning & Reviewing -- Two commands, `/deep-plan` and `/review` start subagent-focused pipelines that avoid many pitfalls
- Generic todo tracking -- a session-persistent `todo` tool and `/todo` command for multi-step work, with model-aware activation and plannotator handoff ([docs/todo.md](./docs/todo.md))
- Workflows -- a static DAG of subagent calls, code steps, splits/joins, conditional `switch` and `if` branches, human gates and side-effect `action` steps (notify, write a file, enter/exit the plan phase) behind one command (`/workflow <name> [json-args]`, `/workflows`, `/workflow-resume`, `/workflow-stop`), with live per-node progress, a TUI graph mode, and a draggable visual JSON editor in the dashboard. Starter workflows ship in `.pi/workflows/` ([docs/workflows.md](./docs/workflows.md))
- Efficient Context Compression -- pi-vcc integration for cheaper compaction, shipped in the default extension set and on out of the box
- Full scrollback -- the chat keeps rendering your whole session branch, so scrolling up reaches the session start even after compaction and on resume (`little_coder.full_transcript: false` to opt out)
- Fleet Web UI -- a loopback-only dashboard (`/web-ui on`) to watch and drive every little-coder session on the machine from your browser: live transcripts, owner controls (model/thinking/tools/compact/stop), message + stop + compact attached TUIs, and spawn/resume headless web-UI children with full control.
- Bundled extensions -- [Ponytail](./skills/knowledge/ponytail.md), [powerline-footer-unified](./.pi/extensions/powerline-footer-unified) (vendored fork — the `pi-powerline-footer` npm package is no longer a dependency), [pi-insights](./.pi/extensions/pi-insights), [pi-inspect](https://www.npmjs.com/package/pi-inspect), [plannotator](./vendor/plannotator) (fully vendored — the `@plannotator/pi-extension` npm package is no longer a dependency; postinstall links `node_modules/@plannotator/pi-extension` to `vendor/plannotator`, see [VENDORING.md](./vendor/plannotator/VENDORING.md)), [pi-better-openai](https://www.npmjs.com/package/pi-better-openai), [pi-ask-user](https://www.npmjs.com/package/pi-ask-user), [pi-vcc](https://www.npmjs.com/package/@monotykamary/pi-vcc)
- Audio clues -- two tones tell you from across the room whether the agent needs you: an "attention" tone the moment a **user-wait tool call** starts, and a softer "done" tone once a run fully settles -- TUI only, on by default, managed with `/clue`, and [docs/audio-clues.md](./docs/audio-clues.md) covers the trigger list, settings keys, players and terminal-bell modes

Want to read more? The easiest way is to read the source code, but just open an issue with any questions you have. There's also still plenty of experimental features in this repo that aren't mentioned. Any suggestions are welcome :)

## Install

If you've never used pi, it's useful to skim [pi.dev](https://pi.dev) first.

One-line install (Node.js 22.19+ required):

```bash
curl -fsSL https://raw.githubusercontent.com/L3tum/little-coder/1.0.0/install.sh | bash
```

Or with npm directly from this fork:

```bash
npm install -g "github:L3tum/little-coder#1.0.0"
```

Or with [bun](https://bun.sh):

```bash
bun add -g "github:L3tum/little-coder#1.0.0"
```

The commands above are pinned to release tag `1.0.0` so a one-liner never pulls an unreviewed main-branch merge; to upgrade, bump the tag in the command (see the [tags page](https://github.com/L3tum/little-coder/tags)). Tags reach this repo by periodic sync rather than by direct push, so a tag published in the last few hours may 404 here before it appears.

That's the whole install. No clone, no `npm install` in a workspace, no PATH fiddling. `little-coder` is now on your PATH and works from any directory.

> **Note for `bun add -g` users.** The launcher (`bin/little-coder.mjs`) is a Node.js script with `#!/usr/bin/env node` at the top, so Node ≥ 22.19 still has to be on your PATH for the binary to start — bun is fine for installing/updating this fork, but the runtime is Node. If you want a fully node-less setup, replace the shebang in `$(bun pm bin -g)/little-coder` with `#!/usr/bin/env bun`.

## Run

```bash
cd ~/your-project
little-coder --model llamacpp/Qwen-3.8-27B          # the dense local model
little-coder --model llamacpp/Qwen-3.8-Flash-Next   # same server, faster turns
```

This is the canonical setup little-coder is tuned for: a local llama.cpp server hosting Qwen3.8-27B, or Qwen3.8-Flash-Next when latency matters more than depth.

**Nothing ships a model catalog, so local models are yours to declare.** A fresh install registers no local provider at all: the two commands above exit `Model "llamacpp/Qwen-3.8-27B" not found` until `~/.config/little-coder/models.json` declares that provider and id. [docs/models.md](./docs/models.md) has a paste-ready file for exactly these two models; **[Local model setup](#configuring-models)** covers running the server behind them. Cloud models need no such file.

Cloud models work the same way:

```bash
little-coder --model anthropic/claude-haiku-4-5
little-coder --model openai/gpt-4o-mini "What does this codebase do?"
little-coder --model ollama/qwen3.5             # local Ollama (declare the provider first)
little-coder --model lmstudio/local-model       # local LM Studio (same: whatever you have loaded)
little-coder --list-models                      # see everything pi knows about
```

The agent uses the directory you launched it from as its working directory — `read` / `write` / `edit` / `bash` operate on your project, not on little-coder's install path.

In the TUI you can use `/tools` to list loaded tools and `/skills` to list available skills. The agent can also call `list_tools`, `list_skills`, and `enableBrowserTools` directly.

Use `/plan` for browser-reviewed planning before implementation.
Use `/deep-plan` for a subagent planning pipeline -- RESEARCH, a draft COMPOSE, dual parallel review (REVIEW-PLAN fact-check + REVIEW-PLAN-PONYTAIL lazy-engineering), final COMPOSE -- after which a fresh EXECUTION subagent implements the approved plan instead of the main agent.
Use `/review` (changes only; optional focus the reviewers must weigh, e.g. `/review memory leaks`), `/review-project`, or the single-subagent `/review-quick [focus]` for a review pipeline: an explore pass over the relevant git history and paths, then 7 themed reviewers and a synthesis.
Once a report lands, `/fix-review` works it severity-first -- self-contained fixes delegated to subagents (e.g. EXECUTION, in parallel), verified with the repo's own checks, ending in a fixed/skipped/verified summary -- and it refuses when no review run actually completed, so a small model can't "fix" a review that never ran.
Use `/deslop` (changes only) or `/deslop-project` (whole codebase) to find AI-generated "slop" and apply a behavior-preserving cleanup only after you approve the plan in the browser.
Use `/readme` to send a read-only README-REVIEWER over `README.md` (verbose filler, "not X, it's Y" definitions, superlatives, restated facts, unverified flags) and then a README-WRITER that applies exactly those findings, or writes the file from scratch when it is missing; there is no approval gate, so its report arrives as a fenced data message. The `LLM-TXT-WRITER` catalog agent (run it directly: `/subagent LLM-TXT-WRITER <task>`) maintains the `llm.txt` docs index and is deliberately not wired into `/readme`.

### Ralph loop — `--fresh` multi-agent research & implementation runs

Use `/ralph-research <question>` or `/ralph-implement <task>` to run work as a harnessed loop: the model works round by round and an independent, read-only RALPH-EVALUATOR judges each round against your target -- the model never judges itself -- a fail re-enters the loop with the verdict and the progress-file tail, and a pass hands off to RALPH-SUMMARIZER for a final report the model relays but never executes.

```
/ralph-research "Which ORM should this codebase migrate to?" --target "a decision with 3+ named candidates, trade-offs per candidate, and a concrete recommendation with rationale"
/ralph-implement "Add pagination to the /issues endpoint" --verify "npm test" --target "endpoint returns page/total, tests pass" --max-rounds 15
/ralph-implement "big task" --fresh   # main agent stays idle; RESEARCH/EXECUTION child runs per round
/ralph-research "compare the options" --evaluator-model anthropic/claude-sonnet-4
/ralph-stop
```

Flags (`--target` / `--verify` / `--max-rounds` / `--model` / `--evaluator-model`), in-session versus `--fresh` mode, evaluator-model configuration through `/subagent-model`, and every stop condition: [docs/ralph-loop.md](./docs/ralph-loop.md). With no `--max-rounds`, a Ralph loop has no round cap; it continues until the target is met or a safeguard stops it.

### Delegation records, crash recovery & timeouts

Every subagent run and every `/deep-plan` / `/review*` phase is recorded as a session ledger entry that survives `/resume`, and every pipeline also stamps a durable per-run marker (`state.json` + completed-phase outputs) under `~/.little-coder/delegations/<session>/` -- so a run that crashed mid-flight is noticed on the next launch and can be continued with `/pipeline-resume <run-id>`, which re-runs only the phases that never finished. The marker is what makes resume survive the worst case: pi creates a session file lazily (on the first assistant message), so a session that crashed before its report landed has no ledger at all -- `/pipeline-resume` then falls back to the markers and lists every interrupted or failed run of the CURRENT project (matching `cwd`), reusing its preserved phase outputs from any fresh session (a run whose owner pid is still alive is never hijacked). Graceful exits finalize this process's markers as interrupted (not crash-scarred `running`), and that directory holds only your delegation artifacts, is never pruned automatically, and is safe to delete at any time.

Pipeline commands start their run and return: the session stays responsive (chat, other commands) while phases execute in the background, and one pipeline runs at a time -- a second start is refused with a pointer to `/pipeline-stop`. A running pipeline can be stopped at any time with `/pipeline-stop`: in-flight phases are killed, later phases are never scheduled, and the completed phases stay resumable with `/pipeline-resume`.

A **late-phase failure never discards the phases that finished**: if `/readme`'s writer, `/deslop`'s planner, or any `/deep-plan` phase after `RESEARCH` dies (a local-model request timeout on a large README is the classic case), the work already done is still delivered to the session as a fenced data message naming the failed phase -- the reviewer or slop report, or deep-plan's research findings, draft spec, or the finished spec that could not reach disk -- so finished work always arrives, and `/pipeline-resume <run-id>` re-runs only the failed phase with that same input.

A phase whose child process **dies transiently is re-spawned once** before the phase is declared failed. The subagent runner already respawns a child that hit a transient provider error (rate limit, 5xx, dropped connection, request timeout) up to 3 times across a ~1.5-minute backoff; when _that_ budget is exhausted what remains is a backend that needs minutes, not seconds -- a local model reloading, a gateway restarting, a slot freed by a crashed sibling -- so the pipeline waits 2 minutes (`LITTLE_CODER_PIPELINE_PHASE_RETRY_DELAY_MS`) and starts a genuinely fresh phase attempt: a new child session, the same task, a fresh concurrency-slot queue wait. It also picks up the deaths the runner deliberately never retries and where a fresh spawn IS the fix: a child that never launched, one killed by a signal (an OOM-kill reports no provider error at all), and a plain launch failure (`spawn ENOENT` / `EACCES` / `EMFILE`). `LITTLE_CODER_PIPELINE_PHASE_RESPAWNS` sets how many extra spawns a phase gets (default 1, max 2; `0` turns the layer off). Never re-spawned: a stopped run (`/pipeline-stop` mid-backoff included -- the wait is interrupted, not slept through), a phase your own `LITTLE_CODER_PIPELINE_PHASE_TIMEOUT_MS` watchdog cut off (re-spawning would silently double your budget), a child that self-aborted on a confirmed step loop or a hung tool call, a hard failure a fresh spawn cannot fix (explicit context overflow, quota exhaustion), and -- unless you opt in with `LITTLE_CODER_PIPELINE_PHASE_RETRY_MUTATING=1` -- a phase whose agent can edit files, because its partial edits may already be in your tree and a second pass risks applying them twice. That last rule touches exactly one shipped phase (`/readme`'s writer); every other pipeline phase is read-only. A phase that needed a re-spawn records `attempts` in its run-ledger entry, and `/pipeline-resume` keeps working unchanged.

A detection phase's **"nothing to fix" verdict is checked against the work it did**. `/deslop` and `/readme` end the whole run when the first phase reports `Findings: 0` -- no PLAN phase, no writer, nothing written -- and a phase that inspected nothing exits 0 with a well-formed report exactly like one that read the tree, so the panel said `REVIEW-SLOP ok`, planning was disabled, the run closed "ok", and a single toast was your only signal that anything had been supposed to look at your code. Now a zero has to show tool calls: below `LITTLE_CODER_PIPELINE_MIN_SCAN_TOOL_CALLS` (default 2, `0` disables the check) the phase is reported **failed** with its evidence ("reported \"Findings: 0\" after 0 tool calls -- below the 2 needed to show the scope was inspected"), the run ledger records the failure, and you get the run id for `/pipeline-resume`. A believed zero stays quiet but says its reason (tool-call count, the report's transcript path). A report _with_ findings is never gated, a report with no `Findings:` line still fails safe toward running the next phase, and a resumed phase -- whose child never re-ran, so there is nothing to count -- is believed rather than retroactively failed.

Pipeline phases carry **no time budget by default** -- a wedged phase (a local model that stops producing output) is stopped only by cancelling the run -- until you set `LITTLE_CODER_PIPELINE_PHASE_TIMEOUT_MS` to positive milliseconds, after which an over-budget phase aborts as a phase failure, and in a failure-tolerant fan-out only that phase is affected.

Aborted subagent runs report the reason -- `RESEARCH exceeded the 1800000 ms phase timeout`, or `Aborted while waiting for a global concurrency slot: user cancel` -- rather than a bare "Subagent was aborted."

### Session learning & usage

Session learning is reusable: `/reflect`, `/reflect-review`, `/breadcrumbs`, `/skills` and `/promote-user-skill` draft, review, search, load and promote guidance; accepted drafts land in `~/.pi/skills/<skill>/SKILL.md`, and `/promote-user-skill [skill]` copies stable ones into the repo's `skills/user/<skill>/` for packaging.

Use `/usage` for the inline usage dashboard and `/insights` for the vendored Pi Insights report.

### Advisor model

A small local working model can consult one stronger model the user configures: `/advisor-model <provider/model>` stores `little_coder.advisor_model` globally, and the `ask_advisor` tool (plus interactive `/advisor <question>`) runs a read-only one-shot consultation through the subagent runner. Without a configured model the tool says so and never guesses with the current model. See [docs/advisor-model.md](./docs/advisor-model.md).

### Away mode — `/away`

Stepping away from the machine? `/away` makes autonomous work stop blocking on a human answer until you're back. It covers `ask_user`, plan approval (`plannotator_submit_plan`), the `Command not on the allowlist — run it?` prompt in both the bash gate and `dangerous_tool`, the security extension's independent destructive/protected-path confirmations, external-workspace access, and project-agent trust confirmations in subagent/workflow runs. Explicit slash-command pickers remain user-driven. `/away [mode]`, session-scoped and never persisted:

- **`pass`** (default with a bare `/away`): dangerous execution is decided by policy only — a command runs iff the sandbox policy is `dangerous: allow` (the ordinary pre-approval path), and is rejected whenever it wants a confirmation (`ask`/`deny`), because the prompt cannot be answered. `ask_user` and plan approval answer instead with a note telling the agent to decide by itself with its own autonomy — and, when an advisor model is configured, pointing it at `ask_advisor`, which needs no human. Security asks never open a second confirmation; an `allow` policy can carry the command through, while hard protected paths remain blocked. Project-agent trust is never auto-granted.
- **`disable`**: these autonomous prompts are rejected outright with a short "user is away" note — even a `dangerous: allow` policy does not loosen the dangerous-tool path (ordinary pre-approved bash keeps flowing; that was never interactive).
- **`off`** (and `status`): back to interactive.

A command the user approved "For this Session" before leaving stays executable while away — an explicit pre-departure approval outranks the stance.

### Provider credentials

For local providers (llama.cpp, Ollama, LM Studio) pi expects _some_ value in the API-key env even though local servers ignore it:

```bash
export LLAMACPP_API_KEY=noop
export OLLAMA_API_KEY=noop
export LMSTUDIO_API_KEY=noop
```

`baseUrl` comes from your own model file ([Configuring models](#configuring-models)); the conventional ports are `http://127.0.0.1:8080/v1` for llama.cpp, `http://127.0.0.1:11434/v1` for Ollama and `http://127.0.0.1:1234/v1` for LM Studio. `LLAMACPP_BASE_URL`, `OLLAMA_BASE_URL` and `LMSTUDIO_BASE_URL` replace that `baseUrl` for a one-off run — for a provider your file already declares.

For cloud providers, set the standard env (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, etc.) and pi will discover it.

## Configuring models

little-coder ships **no model catalog** — yours is the only one there is. The `llama-cpp-provider` extension reads the first path below at startup and registers each provider through pi's `registerProvider()`:

1. `$LITTLE_CODER_MODELS_FILE` — explicit path, useful for ad-hoc tests.
2. `$XDG_CONFIG_HOME/little-coder/models.json` — used whenever `XDG_CONFIG_HOME` is set, even if that file does not exist.
3. `~/.config/little-coder/models.json`

**No file, no local providers.** pi registers its own cloud providers (Anthropic, OpenAI, Google, AWS Bedrock); `llamacpp/…`, `ollama/…` and `lmstudio/…` exist only because your file declares them. With nothing to read, the extension logs `[llama-cpp-provider] no providers loaded — checked: …` and starts with no local model at all. A minimal catalog is a dozen lines — [docs/models.md](./docs/models.md) has one to copy.

Your file is the whole catalog, so there is no package list to inherit from and none to fight with. `LLAMACPP_BASE_URL`, `OLLAMA_BASE_URL` and `LMSTUDIO_BASE_URL` replace the `baseUrl` of a provider your file already declares (they never create one), and `little-coder --list-models` shows what registered.

`.pi/settings.json` is a separate concern: it holds per-model **profiles** (`context_limit`, `temperature`, `max_tokens`, `benchmark_overrides`) that tune models which are already registered, resolved repo > user > package — and the shipped package layer is only a default profile, never anyone's tuning. The worked example, the merge rules, and what `max_tokens: 0` does on a local server versus a remote one: [docs/models.md](./docs/models.md).

---

## Max concurrency

little-coder caps how many `pi` agent instances (top-level session requests + delegated subagents) may run at the same time across the whole machine — each is a full process using a few hundred MB of RAM. The cap is `little_coder.max_concurrency` in the global `~/.pi/agent/settings.json` (default **8**); when the pool is full, a new request or subagent is queued with a one-line notice instead of starting.

Set and view it with `/max-concurrency [n]` (floor 2; above 100 sets but warns). Keep it >= 2: a session holds a slot of its own, so `max: 1` deadlocks any session that delegates to subagents, and >= 5 is comfortable for parallel fan-out.

Queueing is bounded -- default 10 minutes, set with `/max-concurrency-wait [minutes|ms]` (`little_coder.concurrency_queue_max_wait_ms`, finite and capped at 1 hour, there is no "wait forever") -- and what a queue timeout does depends on WHO waits: a top-level **session** request then runs **uncounted** against the cap rather than hanging, announcing that it does so (bounded: one extra process per session, marked in the shared state file), while a delegated **subagent** is **refused** with a retryable "queue wait expired" error and nothing is spawned -- if a far-over-cap fan-out all degraded at once it would be a simultaneous uncounted stampede of full processes, the very OOM the cap exists to prevent. Even a pathological nested-delegation deadlock therefore resolves itself: one degraded run or one refusal, never a stall. As a first line, one process runs at most `little_coder.max_queued_subagents` **active** (queued + running) subagent runs (default **64**, `0` = unlimited); past that, new subagent calls are refused before queueing.

Slot borrowing: a session that launches a subagent and waits on it lends that child its slot, so a waiting pair costs one slot, not two.

User-wait release: a session blocked on a **user-wait tool call** -- one that waits for human feedback, by default `ask_user`, `plannotator_submit_plan` and `dangerous_tool`, configurable through the global `little_coder.concurrency_user_wait_tools` (`[]` disables the release) -- holds **no** slot: it is released when the call starts, with a one-line notice, and re-acquired with the same bounded queue wait when the call returns. A slot on loan to a subagent is never released, and a re-acquire that times out degrades like any other (uncounted with a warning, never a hang).

Pipeline fan-out: the programmatic pipelines (`/review`, `/review-project`, `/review-quick`, `/deep-plan`) bound their own parallel phase groups separately from the machine-wide cap, at **4** by default -- set with `/max-pipeline-concurrency [n]` (`little_coder.max_pipeline_concurrency`), where `1` runs phases sequentially and anything above the largest current fan-out (7 themed reviews) sets but never binds. It is re-read at each fan-out, so an edit applies to the next one even inside a running pipeline, and the machine-wide cap still bounds total instances.

---

## HTTP idle timeout (slow local backends)

Every LLM request runs through an HTTP client with an **idle timeout**: how long it will wait for the response headers, and then how long it will wait between chunks of the streamed response. On a self-hosted server the headers wait is effectively **the time allowed before the model's first token**, which is where a big prompt on a big context fails -- a 500-line README passed to a writer phase at high thinking can easily spend minutes in prefill before it emits anything, and the request is then cut off and retried (`Request timed out. (after 3 attempts)`) while the same prompt in the TUI would still be thinking.

pi's own `httpIdleTimeoutMs` setting is only applied by its **interactive mode**: its other entry points (`--mode rpc`, `-p`/`--mode json`, the SDK) install the **5-minute** default and never read the setting -- and every little-coder subagent runs through one of those, so pipeline phases and delegated subagents were capped at 5 minutes to first token no matter what you configured. little-coder therefore aligns it for those processes (the `http-idle-timeout` extension), resolving in this order:

1. `LITTLE_CODER_HTTP_IDLE_TIMEOUT_MS` (env; children inherit it from the session that spawned them)
2. `little_coder.http_idle_timeout_ms` in your settings -- set and view with `/http-idle-timeout [n ms|n s|n min|disabled|off]`
3. your own pi `httpIdleTimeoutMs` -- honored here so that setting finally reaches the child processes pi ignores it in
4. otherwise: **15 minutes**, applied to **subagent children only** (an interactive session keeps pi's own behavior, which honors your setting natively)

`disabled` (or `0`) removes the timeout; `off` stops little-coder overriding and falls back to pi; `LITTLE_CODER_NO_HTTP_IDLE_TIMEOUT=1` opts out of the extension entirely. The value is rewritten inside pi's own connection pool (its proxy handling and error guards untouched) rather than by replacing it, so a change made with `/http-idle-timeout` also applies to connections that are already open, and a mid-session edit is picked up by the next turn and by every subagent spawned after it.

Trade-off worth knowing: the timeout is also what notices a genuinely wedged connection. With a long (or disabled) value, a stalled request hangs until you stop the run -- `/pipeline-stop`, `Ctrl+C`, or `LITTLE_CODER_PIPELINE_PHASE_TIMEOUT_MS` (off by default) remain the way to end a phase that is stuck rather than slow.

---

## Web UI (fleet dashboard)

little-coder ships a **loopback-only fleet dashboard** at **`http://127.0.0.1:15151`** — one page listing every little-coder process on the machine (cwd, mode, running/idle, live transcript tail) that lets you drive them from the browser: first-class controls for the owner session, send/stop/compact on your attached terminals, and headless `--mode rpc` children you spawn or resume there.

It is opt-in — nothing binds that port until you turn it on — and children can only spawn into directories you have allowlisted (`/web-ui-dirs add <dir>`; the list is empty by default).

Enable it from the TUI:

```bash
/web-ui on                  # start the dashboard (claims ownership if no live owner)
/web-ui status              # is it on? who owns it?
/web-ui off                 # stop serving
/web-ui force-release       # break a wedged owner election (reused dead-owner pid); self-healing
/web-ui-password <password> # protect the API with a shared-machine password
/web-ui-password clear      # remove the password
```

You can also set `little_coder.web_ui: true` in the global `~/.pi/agent/settings.json` to start it automatically -- but that path prints **no** "no password configured" warning, so check it before deploying on a shared machine.

Everything else — the full capability list, port-override precedence, ownership & failover, the security / trust model (when it leaves loopback, the password + session cookie, the CSRF guard, what a spawned child inherits) and the accepted v1 limitations — is in **[docs/web-ui.md](./docs/web-ui.md)**.

---

## Permissions

Every `Bash` call is gated before pi's own confirmation flow sees it, in two layers. A built-in safe-prefix whitelist (`ls`, `cat`, `head`, `tail`, read-only `git log`/`status`/`diff`, `find`, `grep`, `cp`, `mv`, `mkdir`, `touch`, …) pre-approves the boring commands — `rm` and `sudo` are deliberately **not** on it. Anything unmatched falls to the **sandbox policies**, whose three scopes (`python`, `typescript`, `dangerous`) all default to `ask`, which is the **"Command not on the allowlist — run it?"** prompt.

Two env vars control the gate:

| Env var                        | Values                                       | Effect                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ------------------------------ | -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `LITTLE_CODER_PERMISSION_MODE` | `auto` _(default)_ / `accept-all` / `manual` | `auto`: gate any bash command not on the whitelist per the sandbox policies (default: prompt). `accept-all`: skip the gate entirely, every bash call passes (the benchmark runner sets this) — it does **not** skip the security layer (destructive-pattern confirms + protected-path write blocks) or `dangerous_tool`’s own prompt, which are independent of the permission mode. `manual`: same as `auto` but nothing not pre-approved runs or prompts — it is blocked outright. |
| `LITTLE_CODER_BASH_ALLOW`      | comma-separated prefixes                     | Extra allow-prefixes merged with the built-in list. **Trailing whitespace is meaningful**: `"make "` allows `make test` but not `makefoo`; `"make"` allows both.                                                                                                                                                                                                                                                                                                                    |

Beyond those two vars, the same allowlist can live in settings files (`little_coder.security.prefixes`, honored for a repo only once the project is trusted), individual prefixes and paths carry `allow` / `deny` / `ask` policies, `/sandbox-session` and `/insecure-session` relax things for one session only, and a blocked command can still be run through `dangerous_tool`, which prompts for that exact command. The prompt also offers **For this Session** and **Permanently**: the latter opens an editable prefix modal with a current-project/global checkbox (Tab toggles it). Path checks safely resolve common environment/default variable forms and simple shell assignments; ambiguous expansions still prompt. Policies **only ever tighten**: a prefix `deny` beats both the allowlist and `dangerous_tool`, and an allow never weakens a protected-path block.

Commands to know: `/security` (full status, with the source of every entry), `/security-prefix`, `/security-path`, `/sandbox`, `/sandbox-session`, `/insecure-session`, and the deprecated `/allow` / `/deny` aliases. Write/Edit confirmations are pi's responsibility; little-coder doesn't intercept those.

Two trust caveats worth reading before anything else: trusting a **parent** directory auto-approves `security.prefixes` for **every** repo under it (the grant is stored per agent dir in `trust.json`, not per repo), and pi's "trust for this session only" is **not** honored by this gate — per-repo settings stay off until `/trust` persists the decision.

Whatever the outcome -- approved, auto-allowed, or denied -- every dangerous-scope bash call marks the session: a `⚠` segment appears in the footer with the running count, and the web UI badges the session likewise. Precedence per scope, the settings-file migration rules, protected write targets, and the full `dangerous_tool` contract: **[docs/security-permissions.md](./docs/security-permissions.md)**.

---

## Historical paper / benchmark results (source project)

Fork benchmark reruns under L3tum: **TBD**. Table below preserves source-project results for attribution and context.

| Release                                                                                                                   | Model                                                                                   | Benchmark                                      | Result                                                                                                                                                                                                           |
| ------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- | ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [**v0.0.2**](https://github.com/itayinbarr/little-coder/releases/tag/v0.0.2) (commit `1d62bde`) — the paper               | Qwen3.5-9B via Ollama                                                                   | Aider Polyglot (225 exercises)                 | **45.56 %** mean of two runs; matched-model vanilla Aider baseline 19.11 %. Paper: [_Honey, I Shrunk the Coding Agent_ on Substack](https://open.substack.com/pub/itayinbarr/p/honey-i-shrunk-the-coding-agent). |
| [**v0.0.5**](https://github.com/itayinbarr/little-coder/releases/tag/v0.0.5) — pre-pi Python                              | Qwen3.6-35B-A3B via llama.cpp                                                           | Aider Polyglot                                 | **78.67 %**. [Full narrative](docs/benchmark-qwen3.6-35b-a3b.md).                                                                                                                                                |
| [**v0.1.4**](https://github.com/itayinbarr/little-coder/releases/tag/v0.1.4) — on pi                                      | Qwen3.6-35B-A3B via llama.cpp                                                           | Terminal-Bench-Core v0.1.1 (80 tasks)          | **40.0 %** in 6 h 50 min. [Write-up](docs/benchmark-terminal-bench-v0.1.1.md).                                                                                                                                   |
| [**v0.1.13**](https://github.com/itayinbarr/little-coder/releases/tag/v0.1.13) — on pi, TB 2.0 leaderboard                | Qwen3.6-35B-A3B via llama.cpp                                                           | Terminal-Bench 2.0 (89 tasks × 5 trials = 445) | **24.6 % ± 3.2** — accepted to the [Terminal-Bench 2.0 leaderboard](https://www.tbench.ai/leaderboard/terminal-bench/2.0) (rank 120).                                                                            |
| [**v0.1.24**](https://github.com/itayinbarr/little-coder/releases/tag/v0.1.24) — on pi, TB 2.0 leaderboard, smaller model | Qwen3.5-9B (Q4_K_M) via llama.cpp (5.3 GB on GPU, 2× faster per-token than the 35B-A3B) | Terminal-Bench 2.0 (89 tasks × 5 trials = 445) | **9.2 % ± 2.4** — accepted to the [Terminal-Bench 2.0 leaderboard](https://www.tbench.ai/leaderboard/terminal-bench/2.0) (rank 142).                                                                             |
| [**v0.1.27**](https://github.com/itayinbarr/little-coder/releases/tag/v0.1.27) — on pi, GAIA validation                   | Qwen3.6-35B-A3B via llama.cpp                                                           | GAIA validation set (165 tasks)                | **40.00 %** (66 / 165). L1 60.4 % / L2 37.2 % / L3 7.7 %. Test-split run pending.                                                                                                                                |

All runs used a consumer laptop: i9-14900HX, 32 GB RAM, **8 GB VRAM** on RTX 5070 Laptop (Blackwell). No cloud inference at any point.

---

## Troubleshooting

**`little-coder: command not found`** — npm's global bin directory isn't on your PATH. Run `npm config get prefix` to see where it installed; add `<prefix>/bin` to your PATH. Or reinstall with `sudo` if your prefix needs root.

**`ECONNREFUSED 127.0.0.1:8888`** — llama.cpp isn't running. Start `llama-server` first, or switch `--model` to an Ollama/cloud ID.

**LAN client times out (no `RST`, just hangs)** — the inference box's firewall is dropping the SYN. The usual cause is `ufw` with a default-deny policy that allow-lists only SSH / a few dev ports. From the server: `sudo ufw status verbose` to confirm; `sudo ufw allow from <your-lan-subnet>/24 to any port 8888 proto tcp` to fix (scoped to the LAN so you're not exposing the box). Docker-published ports bypass `ufw` via `PREROUTING` NAT, which is why a Docker container can be reachable while a plain `llama-server` on the same host isn't.

**Image attachment is accepted but the request returns 4xx** — your llama-server is running without a vision projector. Re-launch it with `--mmproj ~/models/mmproj-F16.gguf` (or another mmproj variant from the same GGUF repo). The `--list-models` `images` column reflects what the client _will attempt to send_, not what the server can answer; the projector is what gives the model eyes.

**No API key env var warning** — pi expects _some_ key even for local providers. Export `LLAMACPP_API_KEY=noop` (or `OLLAMA_API_KEY=noop`) before launching.

**No pi "Update Available" banner** — that's intentional. little-coder defaults `PI_SKIP_VERSION_CHECK=1` so the bundled pi runtime doesn't nag about updating itself; little-coder pins pi to a known-good version per release. If you actually want the banner back, `export PI_SKIP_VERSION_CHECK=0` before launching.

**Extension load failures on startup** — run `little-coder --list-models --verbose`; extension errors surface there. If the install looks corrupt: `npm uninstall -g little-coder && npm install -g github:L3tum/little-coder`.

**Scroll-up stops partway back in a long session** — the transcript keeps the whole session branch (`full-transcript` extension): pre-compaction history stays rendered across compactions and resumes, in chronological order with the compaction summaries at their places (the entries were always in the session file; stock pi only ever renders the current context window). To restore pi's stock context-window-only transcript — e.g. to keep a huge session's startup render cheap — set `little_coder.full_transcript: false` (strict boolean; a per-repo value binds only in trusted projects, like the other per-repo switches).

**Launch feels slow / measure it** — `LITTLE_CODER_TIMING=1 little-coder` prints launcher phase timings, the child preload cost, and pi's own per-extension startup timings on stderr. The update check never blocks startup on the network anymore (cache-only + background refresh: the "update available" notice reflects the last successful online refresh — offline launches can see an arbitrarily stale `latest`); the llama.cpp context probe is disk-cached (refreshed by a background re-probe on each launch; a warm launch uses the cached value immediately) and defaults to a 500 ms timeout. See [docs/startup-performance.md](docs/startup-performance.md) for the full breakdown and profiling recipe.

**Output cut off repeatedly on a local server** — the token-limit auto-continue loop nudges the model to resume (up to 3 times, then a conciseness correction, then it backs off at 5; with compaction enabled (default) recovery is compaction, without it the turn aborts). Disable it with `little_coder.token_limit_auto_continue: false` in your settings file or `LITTLE_CODER_TOKEN_LIMIT_AUTO_CONTINUE=0` — the off-switch then intervenes (and aborts when compaction is disabled) on **every** token-limit turn. The per-repo `token_limit_auto_continue` is honored **only for trusted projects** (like `security.prefixes`); an untrusted repo cannot disable the safety net, so its per-user (global) value applies.

**A subagent run was aborted with “loop detected: …” (or the model keeps repeating the same action)** — the bundled loop-detection guard found a repeated think→tool-call rhythm (the same step twice in a row, or an A-B-A-B cycle; similar thinking with identical tool calls counts, differently-argued calls do not). After one mid-run nudge to change approach it stops the run — in subagent runs the reason is delivered to the parent model, which re-delegates with a different approach. If your workflow legitimately repeats identical steps (long mechanical refactors, repeated polling), disable it with `little_coder.loop_detection: false` in your settings file (strict boolean only). The per-repo value is honored **only for trusted projects** (like `security.prefixes`); an untrusted repo cannot disable the safety net, so its per-user (global) value applies.

**A phase or subagent fails with `Request timed out. (after 3 attempts)` while the same prompt works in the TUI** -- the HTTP idle timeout (see [HTTP idle timeout](#http-idle-timeout-slow-local-backends)). pi's `httpIdleTimeoutMs` setting only binds in interactive mode; the non-interactive processes that run every subagent and pipeline phase use pi's 5-minute default unless little-coder aligns it. Check what a session thinks is in force with `/http-idle-timeout`, raise it with `/http-idle-timeout 15m` (or `disabled`), and `LITTLE_CODER_HTTP_IDLE_TIMEOUT_DEBUG=1 little-coder` prints the decision per process.

**Node version too old** — little-coder needs Node ≥ 22.19.0 (matching the minimum of the bundled `@earendil-works/pi-coding-agent` v0.75+). Check with `node --version`. Easiest fix: `nvm install 22 && nvm use 22`.

---

## Developing little-coder locally

If you want to hack on the extensions or skills:

```bash
git clone https://github.com/L3tum/little-coder.git
cd little-coder
npm install
npm link            # makes the local checkout available as `little-coder`
little-coder --model llamacpp/Qwen-3.8-27B   # a dev checkout needs your own model file too
```

To unlink: `npm unlink -g little-coder`.

The benchmarks harness (`benchmarks/`) is dev-only and not shipped with the npm package. Run it from a clone with `python3 benchmarks/aider_polyglot.py …` etc.

**Testing.** `npm test` runs the Vitest suite. `npm run test:all` is the complete local push gate: Vitest, the Plannotator Bun suite, both typecheck tiers (`typecheck`, `typecheck:checkjs`), ESLint and Ruff, Prettier and Ruff format checks, Python tests, coverage plus the rise-only ratchet, and `npm run test:e2e` (web-UI child, workflows, concurrency, session-delete, tool-timeout, session-affinity, browser-smoke, and failover).

Coverage from `npm run test:coverage` follows `vitest.config.ts`: it measures `.pi/extensions`, `bin/`, and `scripts/`, excluding declaration-only files; it is not limited to `.pi/extensions`.

Workflows have their own E2E, `npm run workflows:e2e` → `scripts/workflows-e2e.mjs`, which drives a real `--mode rpc` child through a code → gate → code workflow (no LLM) and asserts the run marker reaches `ok`, `result.md` is persisted, and the gate surfaces through the `extension_ui_request` path. CI (`.github/workflows/test.yml`) runs that same complete gate, including every spawn-a-child E2E, the browser smoke (`npm run webui:browser`), and the owner-failover script (`npm run webui:failover`). Each spawn-a-child E2E has its own npm script so it can be run alone: `npm run webui:e2e` (`scripts/webui-child-e2e.mjs`) and `npm run workflows:e2e` (`scripts/workflows-e2e.mjs`) above; `npm run test:concurrency-race` (`scripts/concurrency-race-e2e.mjs`, the slot-race window); `npm run test:concurrency-cross-process` (`scripts/concurrency-cross-process-e2e.mjs`); `npm run test:concurrency-queued-crash` (`scripts/concurrency-queued-crash-e2e.mjs`); `npm run test:session-delete-blocked-write` (`scripts/session-delete-blocked-write-e2e.mjs`); and `npm run test:e2e:tool-timeout` (`scripts/tool-timeout-e2e.mjs`) — the only E2E exercising the _real_ abort chain (timer → `ctx.abort()` → `killProcessTree` → SIGKILL on the process group, grandchild included).

---

**Key invariant.** pi is a minimal base by design. Every little-coder mechanism ships as a pi extension that hooks pi's lifecycle events (`before_agent_start`, `context`, `before_provider_request`, `tool_call`, `tool_result`, `turn_end`, `session_compact`). Extensions are independent: the launcher discovers every `.pi/extensions/*/index.ts` and loads it explicitly with `--extension`, and pi runs with `--no-extensions`, so the bundled set is exactly what loads — no more, no less. If you don't want one, delete its directory; if you want to add another, drop it next to the existing ones (or pass `-e <path>` at launch).

---

## Attribution

This fork is maintained by **L3tum**.

Source project: [Itay Inbar's little-coder](https://github.com/itayinbarr/little-coder), Apache 2.0. Historical paper claims, benchmark figures, and release links in this README refer to that source project unless noted otherwise.

little-coder v0.0.x was a derivative work of [CheetahClaws / ClawSpring](https://github.com/SafeRL-Lab/clawspring) by SafeRL-Lab, Apache 2.0. That upstream provided the Python agent substrate, tool system, multi-provider support, and REPL.

little-coder v0.1.0+ replaces that substrate with **[pi](https://pi.dev)** by Mario Zechner — Apache 2.0 / MIT. The npm package was renamed from `@mariozechner/pi-coding-agent` to `@earendil-works/pi-coding-agent` in upstream's 0.74 release; little-coder v1.4.2+ ships with the new package. pi provides the agent loop, provider abstraction, TUI, and extension model. little-coder rebuilds its small-model adaptations on top of pi as extensions.

All little-coder-specific mechanisms — Write-vs-Edit invariant, skill / knowledge injection, output-parser, quality-monitor, per-model profiles, per-benchmark overrides, Browser / Evidence tool families, evidence-aware compaction — are preserved across versions.

---

## Dependency policy

little-coder's dependencies are hand-picked for the pi runtime: they must load
under pi's ESM extension system, stay out of the launch critical path, and
not bloat the `node_modules` that ships inside the npm package. **Do not add a
dependency without verifying it loads under pi's ESM extension system** and
measuring its startup cost — see [docs/startup-performance.md](docs/startup-performance.md)
for the budget and the profiling recipe.

Some third-party code is deliberately **vendored** instead: the planner lives
at [vendor/plannotator](./vendor/plannotator) with its local edits as ordinary
source changes, postinstall keeps `node_modules/@plannotator/pi-extension` as
a symlink to it, and its upstream runtime dependencies are promoted to direct
dependencies (upstream's exact ranges) so resolution does not change — see
[VENDORING.md](./vendor/plannotator/VENDORING.md) for the update recipe. The
install story is npm-specific: that symlink is materialized by the postinstall
script against npm's plain `node_modules` layout, so pnpm, yarn, bun, and PnP
are unsupported.

---

## License

Apache 2.0 — see [LICENSE](LICENSE) for details. NOTICE tracks upstream attribution.
