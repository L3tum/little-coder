# Changelog

All notable changes to little-coder are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and little-coder's public interface (CLI, providers, tools, skills) follows semver starting at `v0.0.1` post-rename.

## [Unreleased]

### Added

- **`little_coder.loop_detection`: step-loop detection — a repeated think→tool-call rhythm is corrected once, then the run is aborted (in subagent runs the abort reason is delivered to the parent model).** One assistant message is exactly one step, and pi's `turn_end` event delivers the full step (thinking + text + tool calls), so each completed turn feeds one signature into a rolling window (last 4). A hit requires ≥2 full repetitions of a rhythm (period 1: the same step twice in a row; period 2: an A-B-A-B cycle); the thinking part is fuzzy (char-bigram Jaccard ≥ 0.85 — survives small-model paraphrasing) and the tool-call part is EXACT (name + stable-stringified arguments via the new shared `_shared/stable-stringify.ts`, so similar thinking alone can never fire). This covers what quality-monitor's `repeated_tool_call` misses by construction: loops of identical calls with paraphrased thinking, and loops of *successful* repeated calls (that guard requires the same call to have errored in both turns). Escalation: 1st confirmation → a mid-run steer correction (polled by the agent loop before the next response, so it lands without a new user turn); 2nd confirmation → `ctx.abort()`. In subagent children (the runner sets `LITTLE_CODER_SUBAGENT=1`) the child writes one `{"type":"loop_guard_abort","reason":...}` line to stdout BEFORE aborting, and the parent's existing lenient `--mode json` line parser (`runner-events.js`) picks it up and forces the abort outcome with the loop reason — so the parent model sees exactly why the child stopped (e.g. "loop detected: repeated the same step 2 times in a row (period-2 think→tool-call rhythm) despite a correction nudge — aborted to stop burning turns. Re-delegate with a different approach (different tools or arguments), not the same step."). The child line is best-effort: `normalizeCompletedResult` treats any self-exited child whose final turn ended "aborted" as the canonical abort outcome, so a lost reason line still reads as an error, never a masked success. Off switch (safety valve, not a tuning knob): `little_coder.loop_detection: false` in a settings file — strict boolean only, project scope trust-gated like `token_limit_auto_continue` (an untrusted repo cannot disable the safety net), and a settings-read failure fails OPEN to ON (loud once). Covered by unit suites: `_shared/loop-signature.test.ts` (pure detection/tier/reason-text helpers), `.pi/extensions/loop-guard/index.test.ts` (tier-1 steer, tier-2 abort with no re-fire, A-B-A-B, different-arguments never fire, nudge-obey reset, stop-reason turns clearing the window, all three reset points, stale-ctx steer failure, the off-switch matrix incl. non-boolean and fail-open, malformed-event and no-cwd defensive paths, and the child-only reason line), the new `_shared/stable-stringify.test.ts` (key-order determinism, nesting, arrays, the documented undefined quirk), and parent-side runner tests (the loop line forces the abort outcome carrying the loop reason, even over stale semantic-success text).
- **E2E pin for the session-delete blocked-write invariant (`npm run test:session-delete-blocked-write`).** The `delete` contract ("only successfully-written, session-tracked files are deletable") rests on pi's agent loop never emitting a trackable `tool_result` for gate-blocked or failed writes — an invariant unit tests can only pin shape-wise. `scripts/session-delete-blocked-write-e2e.mjs` spawns the real bundled pi CLI (RPC mode, hermetic agent dir) against a scripted in-process OpenAI-compatible mock model and asserts end-to-end on the persisted session JSONL + disk bytes: a gate-blocked `write .env` persists as an error toolResult with the gate's reason while `.env` stays byte-identical; a failed write (mkdir ENOTDIR) is never tracked — the subsequent unmasked deletes fail with the tracker's "Delete refused", not the armed-tracker "Already deleted" shape; and a positive control proves a successful scratch write IS deletable. Kept out of `test:all` for now (spawns a full child); promote to CI once stable.
- **`delete`: a first-class, session-scoped file-deletion tool — the agent can finally clean up scratch files it created without raw `rm` shell commands.** Before, the only way to remove a file the agent had just created with `write` was a raw `rm` bash command, which sits outside the session-scoped tool safety model (bash gating is command-string-based and cannot know which files the agent itself created this session). The new bundled extension (`.pi/extensions/session-delete/`, auto-discovered by the bundled-extension scan like the others — no launcher or patch changes) registers a `delete(path)` tool that deletes **only files written earlier in the CURRENT session with `write`**; any other target is refused with an `isError` result that names the file and restates the contract (plus a `harnessIntervention` notice line) so the model stops retrying. Tracking rides on the `tool_result` event — not `tool_call` — which is the precise non-success boundary: a call blocked by any `tool_call` gate (write-guard, permission-gate, security, plannotator) returns an immediate result and never emits a `tool_result` extension event, while an executed-but-failed write DOES emit one with `isError: true`; only fully-executed successful writes are ever tracked, and both non-success paths fail closed by construction. The event carries the executed input, so write-guard's in-place `path`/`file_path` rewrite is already reflected in the tracked path, and `foo.md` / `./foo.md` / `/foo.md` all key identically (canonical key = write-guard's `/bare` → cwd rewrite + relative resolution, then lexical `resolve` — no realpath: symlink/workspace-escape containment stays with permission-gate's realpath check, which `delete` is now wired into via a `getExternalWorkspaceAccess` case mirroring `write` — external paths honor the `externalFilePolicy` deny/ask/accept exactly like write, including the tmp/skills-root exceptions and the `/bare` → cwd rewrite). The security extension's protected-path `tool_call` block now covers `delete` alongside `write`/`edit` — `.env`/keys/`.git`/lockfiles stay un-removable in every mode, with verb-aware messages (`Blocked delete to …`, `Are you sure you want to delete …?`) and the same confirm-with-UI semantics for soft-protected paths (block without UI / on decline). Session identity follows the checkpoint extension's convention (the session file's basename, `default` without a file): `session_start` pins the current session with a FRESH EMPTY set for all five reasons (startup/reload/new/resume/fork), so a resumed or reloaded session deliberately starts with nothing deletable (fail-closed; re-writing the file in the live session re-arms it — JSONL backfill is a documented follow-up, not v1), and `session_shutdown` drops the shutting-down session's entry (pi emits on the outgoing runner, so the handler's ctx is still the outgoing session's), keeping per-process memory bounded. A small-model `file_path`/`path` alias shim rides on `prepareArguments` (findRead's precedent — prepareArguments runs before schema validation, so an aliased call validates and executes). Plan-mode parity: plannotator's planning gate now covers `delete` exactly like `write`/`edit` — the new `plan-delete-guard` extension queries plannotator's phase via the official side-effect-free `plan-mode` status request on the shared `plannotator:request` channel and, while the phase is planning, blocks any delete that fails plannotator's own `isPlanWritePathAllowed` (markdown files inside the working directory — exactly the files a planning agent can have created itself in this session); in the idle/executing phases and in the legacy prompt-only plan mode (which gates nothing machine-side, for `delete` as for `write`/`edit`) the tool passes untouched, and the guard fails open whenever plannotator is absent, inactive, or unresponsive — the session-delete tracker remains the file-safety backstop in every mode, and protected paths remain hard-blocked by the security gate in every mode (17 unit tests in `.pi/extensions/plan-delete-guard/plan-delete-guard.test.ts`: planning-phase allow/block matrix incl. traversal + absolute escape + `file_path` alias + pathless pass-through + the status-protocol shape, idle/executing pass-through, both fail-open paths, malformed-`respond` and non-string/absent-path edge inputs; plus 5 un-mocked tests in `.pi/extensions/plan-delete-guard/plan-delete-guard-real-predicate.test.ts` running the guard against plannotator's real `tool-scope` predicate). Covered by 25 unit tests in `.pi/extensions/session-delete/session-delete.test.ts` (tracking semantics: success/error/dual-key/non-write/case-insensitive, and no-input and gate-blocked-result shapes fail closed; canonical keying of the three spellings; the no-`tool_call`-handler structural guarantee; execute: deletion + set-entry consumption, refusal with file intact + intervention, ENOENT → "already deleted" with stale-entry drop, EISDIR → "is a directory", second-delete refusal, parallel duplicate delete (exactly one succeeds, the other classifies ENOENT), empty-path and generic-errno classification, the `file_path` alias; cwd-divergence keying, all-five-`session_start`-reason fresh-set coverage, and the no-built-in-`delete` shadow insurance) plus new `delete` cases in the permission-gate suite (external flagging, in-workspace null, tmp + skills-root exceptions, `/bare` rewrite, `file_path` alias, missing path; and handler-level `externalFilePolicy` ENFORCEMENT: deny blocks, ask approves/declines/blocks without UI, accept passes) and the security suite (hard blocks for `.env`/`node_modules`/SSH keys via `path` and `file_path`, no-UI block, pass-through, soft-protected confirm/approve/decline with the delete-specific prompt).

- **`invoiceninja`: InvoiceNinja v5 time tracking for AI work.** A bundled pi extension that bulk-starts the `AI` task of a mapped InvoiceNinja project on `agent_start` and stops it on `agent_settled`/`session_shutdown`, so AI-assisted work accrues to a dedicated billable task. Config lives in `little_coder.invoiceninja` (opt-in — the extension is entirely off until `enabled: true` is explicitly set; api_key, api_base, projects cwd-prefix→project-name map, task_prefix, display period), hot-reloaded from the shared `little_coder` resolver; the project name is matched case-insensitively against `GET /api/v1/projects` and the AI task found by description prefix — or auto-created once (one-time notice) when missing. Timer ops are serialized (never interleaved), a dangling open entry (crash / manual use) is closed before every start so the extension owns exactly one running entry, and `session_start` crash-heals a hard-kill leftover, warning with the close time plus an estimated actual end derived from the last pi session file's mtime when the gap exceeds 30 min; while the agent blocks on a user-wait tool (ask_user, plannotator_submit_plan, or `little_coder.concurrency_user_wait_tools` — the same list the concurrency extension uses) the timer pauses, so waiting for human feedback is not billed (it resumes as soon as the agent works again). `/invoiceninja status | add [project name] | on | off | token <IN v5 API token> | base <url> | test` — `add` API-validates the project (found / available-list feedback) and writes the cwd→project mapping through the shared locked settings writer — and when a mapped name matches no project it is also tried as a CLIENT (the "every project is called General" layout): a client with exactly one project resolves to it (stored as a client-qualified pin, one-time notice), a client with several projects is reported with the explicit form `add <path> <client> <project>` (multi-word client/project names OK — the longest existing client name wins the word boundary), and the qualified pin form lets you pin any project unambiguously, `on`/`off` write the `enabled` flag into the user (agent-dir) scope (`off` additionally stops the in-flight timer immediately, best-effort), `token` writes the API key into the user scope (usable while inactive, masked confirmation — last 4 chars — never the repo scope), `base <url>` writes the API base URL into the user scope (http(s)-validated, trailing slashes stripped, subpath kept — there is no built-in default for `api_base`, so without a base the extension stays off with an `ai: no base` footer), and `test` is a read-only live-API check (base + key presence, auth, statics, projects + clients endpoints, cwd→project mapping, AI task) that works even while the extension is disabled; the API checks always run to completion, even when no mapping exists for the cwd; disabling mid-run still best-effort-stops with the remembered task target. A footer under the `store-ai` key (rendered right after `store`) shows the period total (`ai 1h 24m (€89.00)`) from CLOSED time_log entries, with billed handling; while the task timer runs a spinner frame rotates in front of the label and the displayed time/cost ticks live (local extrapolation of the open run from the local start clock, clamped to the period — no extra API traffic; it snaps back to the server value at stop / next 30 s refresh) — no start/stop notifications — and the label is configurable via `display.label` (default `ai`). The amount's currency symbol comes from the client's currency (the client embedded in the task snapshot via `include=client`, else the client seen during resolution, else a one-time `GET /api/v1/clients/{id}` backfill) resolved through `GET /api/v1/statics`. Security: `api_key`/`api_base` resolve ONLY from `IN_AI_API_KEY`/`IN_API_BASE` + user (agent-dir) + pkg scope — never the per-repo scope, so a trusted repo can't redirect the token to a host of its choice; other keys resolve per-key (repo `projects` can't drop the user-scope key); project trust is fail-closed via the shared `isProjectTrustedFailClosed` matrix; responses are bounded (~1 MiB) with a 10 s timeout.

- **A prompt queued for a global concurrency slot now survives a crash of the queued process (durable pending-prompt outbox) — instead of being lost forever when the process dies mid-queue.** A queued prompt lives only in the process's memory until its run starts (the user message is persisted to the session JSONL only when the run begins, and a queued waiter holds no slot, so the concurrency state file doesn't even know the process is waiting) — a `kill -9` / OOM-kill / power loss while the pool is saturated lost the prompt with nothing durable to recover from. The concurrency extension now records the prompt text in a shared outbox (`~/.pi/agent/little-coder-pending-prompts.json`, same locked read-modify-write protocol and dead-pid reaping as the concurrency state file, via the new dependency-light `_shared/pending-prompt-outbox.mjs`) SYNCHRONOUSLY before the slot wait begins, and clears it on the run's `agent_settled` (settled ⇒ the user message is definitely persisted) or explicitly on a cancelled preflight (both "no settle follows" paths — the aborted-acquire and the micro-race abort — clear just like they push no slot marker). The recovery policy is **restore-to-editor, never auto-resubmit**: when a top-level pi process opens the SAME session file, its `session_start` handler picks up outbox entries whose owner pid is dead, silently drops any whose text is already a user message in the transcript (crash after persist — no duplicate), and restores the rest to the TUI editor (oldest first, one warning notice) for the user to resubmit deliberately — a crash may have been an intentional kill, and a silent resubmit would re-trigger a paid model run without a human. Non-TUI modes or a busy editor keep the entry (no nagging re-restore) and notify once. Dead entries older than 7 days are reaped so the file stays bounded; live-pid entries are never TTL-reaped (the owner clears them). The **webui fleet view** gains a compact "queued prompts lost to a crash" section (expandable full text) fed by `buildFleetSnapshot().lostPrompts`, the operator path when no TUI reopens the session. Every operation is fail-safe: recording never rejects (a failure only forfeits the recovery affordance — the run proceeds exactly as before) and recovery never blocks or breaks session start. No new pi chunk patches — everything runs on existing extension events (`before_agent_start` carries the prompt text; `session_start`/`agent_settled`; `ctx.sessionManager.getSessionFile()/getEntries()`; `ctx.ui.setEditorText()/getEditorText()`), so zero new `patch-node-modules.mjs` maintenance surface. 12 new outbox unit tests, 18 extension handler tests (record-before-wait ordering, both abort paths clear without desyncing the LIFO marker stack, settled-run clearing, recovery dedupe/restore/keep/skip rules), a fleet-view rendering test (escaping + 1 Hz no-op diff), and a hermetic E2E — `npm run test:concurrency-queued-crash-e2e` (real pi RPC child, real extension + slot manager + outbox, cap=1 pre-filled, file-backed session, dead model endpoint, no network): the prompt is on disk while queued and not yet persisted; the entry survives `kill -9`; and after the owner pid is dead both `lostPendingPrompts()` and the fleet snapshot report it with the full text intact. Design + evidence: `plans/pending-prompt-outbox.md`.

- **`mm-placeholder-guard`: self-hosted VLM requests no longer crash when the prompt text contains the model's image-token string verbatim.** When an agent reads an image AND the conversation text contains the server model's multimodal placeholder token literally (e.g. coding a project where `<image>` is a placeholder — the token then sits in chat text, tool args, and tool outputs next to the real image), servers that count placeholder occurrences in the rendered prompt against the media items fail the request — on SGLang this is the hard `RuntimeError: An exception occurred while loading multimodal data` (StopIteration in `legacy_load_mm_data`), and it repeats on every later request because the literal stays in history. The new bundled extension rewrites a conservative set of well-known VLM placeholder strings (`<image>`, `<video>`, `<audio>`, `<|image|>`, `<|image_patch|>` — LLaVA family, Qwen2(-2.5)-VL templates, Llama 4, Phi-3.5-Vision, …) to visually similar, tokenizer-distinct bracket glyphs (`⟨image⟩`, U+27E8/27E9) on a PER-REQUEST VIEW ONLY: the `before_agent_start` hook sanitizes the assembled system prompt, and the `context` hook sanitizes the per-LLM-call message list (string user content, text/thinking blocks, and tool-call arguments at any depth — image block payloads are never touched) ONLY when the request actually carries an image content block, so text-only requests pass through byte-identical and the stored session transcript keeps the original text in the UI and session files. The image-gating matters: the server only runs its multimodal loader when media is present, so a literal token without an image is inert and must not be rewritten. One-time stderr notice on first rewrite; 20 unit tests (exact/case-sensitive matching, idempotency, deep tool-arg walk, image-gating, hook wiring, custom message shapes); opt out with `LITTLE_CODER_NO_MM_PLACEHOLDER_GUARD=1`. Complements (does not replace) the server-side SGLang patch in the docker-image-collection build — the client guard makes any self-hosted VLM server safe for repo users, the server patch also fixes non-pi clients.

- **Preflight-queued prompts (hit the global concurrency cap while no run is active) are now visible and cancelable — instead of vanishing into an invisible, unabortable wait.** Before, a prompt held in `before_agent_start` while queueing for a slot was invisible in the TUI (not in the session JSONL — it is only persisted when the run actually starts — `pendingMessageCount` 0, no working indicator), and nothing could cancel it: `Esc` / `session.abort()` were no-ops before a run started, the extension's `ctx.signal` was `undefined` while the preflight ran, and a second submission started a SECOND invisible preflight whose `agent.prompt()` would throw "Agent is already processing" (message lost or duplicated). The fix is a postinstall patch to the pi bundle chunk (14 targeted patches, resolved dynamically by a stable `AgentSession` code anchor — the chunk filename is hashed per upstream version; `dist/core/*.js` + `dist/modes/interactive/*.js` are not the TUI runtime and stay unpatched): `AgentSession.prompt()` now installs a `_pendingPrompt = { controller, text }` marker for the whole preflight (validation, compaction check, `before_agent_start` — where the slot wait lives) and captures the controller in a call-local (`pendingPrompt`) so the handoff still honors a cancel that lands while extension handlers are mid-wait (the field itself is cleared by the cancel, so it cannot be re-read). Submissions while a prompt is pending join the steering queue (default `steer`; the streaming "streamingBehavior required" error is unchanged) instead of racing a second preflight. New `isPromptPending` getter, `cancelPendingPrompt()` (clears the marker, aborts the controller, returns the text for editor restore), `pendingMessageCount` includes the pending prompt, `abort()` / `dispose()` cancel it first, and the extension `ctx.getSignal` falls back to the pending controller's signal when no run is active — which also makes the mid-run user-wait re-acquire queue wait abortable. In the TUI: `Esc` while a prompt is pending restores its text (plus anything queued behind it) to the editor with a transient "Cancelled queued message" status; submitting while pending queues via steer (visible); the extension `abortHandler` and shortcut-ctx `abort` cancel the pending prompt first; and `setWorkingMessage` shows the working indicator LIVE while a preflight is pending, so the concurrency notice is visible during the pre-stream queue wait (previously it only rendered once streaming started) — now reading `Max concurrency (N) reached — queued, waiting for a free slot (c/max running) — Esc to cancel` (matching pi's own "Retrying … (esc to cancel)" wording). The concurrency extension's abort invariant: an `aborted` acquire pushes NO `heldSlots` marker — the cancelled preflight never runs, so no `agent_settled` follows it, and a pushed marker would desync the LIFO marker stack (a later settle would pop the phantom and leak the real slot until process death or the 10-minute self-heal); the degraded (timeout) path still pushes its marker because that run does start. A cancelled preflight leaves nothing behind: no JSONL entry, no `agent_start`/`agent_settled`, no slot acquired. One micro-race is closed on the extension side too: after a SUCCESSFUL acquire it re-checks `ctx.signal?.aborted` (the same pending-prompt controller signal the handoff checks, and `aborted` is monotonic) — if the cancel landed in the gap between the slot win and the handoff, the just-won slot is released immediately and no marker is pushed, instead of leaking a real slot until process death or the 10-minute self-heal. E2E-verified hermetically (real pi RPC process + real extension + real state file, cap=1 pre-filled, dead model endpoint, no network) by `npm run test:concurrency-preflight-cancel` (assertions: queued prompt visible via `get_state`; RPC `abort` cancels it with nothing persisted; a second prompt queues visibly behind the held one; zero leftover slots after the held run settles).

- **`/max-pipeline-concurrency [n]`: the programmatic pipelines' fan-out cap is now user-configurable (`little_coder.max_pipeline_concurrency`, default 4).** `/review`-style themed reviews fanned their 7 reviewers out at a fixed 4 (the subagent tool's `DEFAULT_SUBAGENT_CONCURRENCY` — a number that reads aggressive on small machines); the cap is now a setting read at the start of EVERY parallel phase group (each fan-out — the same live-edit convention as the other `little_coder.*` readers: a mid-run edit applies to the next fan-out, which may belong to a pipeline already running). The `/review*` themed fan-out and the `/deep-plan` dual plan review both honor it (the dual review clamps to its 2-item count; a value of `1` degrades any fan-out to sequential phases). The command registers at every subagent level next to `/max-concurrency` (bare invocation reports the current cap; the floor is `1` — unlike the machine-wide pool cap there is no self-deadlock at 1, since each phase still acquires its own slot from the global pool; values above the largest current fan-out of 7 warn but still set). The subagent tool's own parallel tasks and the machine-wide slot pool (`max_concurrency`) are untouched — the new knob only limits how many of ONE pipeline's own phases start at once.
- **`/deslop` (current uncommitted changes) and `/deslop-project` (entire codebase): an approval-gated pipeline that finds AI-generated “slop” and plans its cleanup.** New catalog agents: a read-only **`REVIEW-SLOP`** detector (the six AI-artifact tells a human coder would never write — narrative decision comments, inconsistent idioms, irrelevant dates, restating comments, leftover AI sign-offs/apologies, and no-owner `TODO`/`NOTE` markers — reported as a severity-sorted `file:line` + artifact + concrete-fix list ending in a machine-readable `Findings: <count>` line) and a behavior-preserving **`DESLOPPIFY`** fixer (comment/style edits only, never logic, with explicit preserve-rules for relevant dates, real decision notes, and non-obvious “why” comments). Both commands run the same programmatic pipeline (mirroring `/deep-plan`): `REVIEW-SLOP` scans the scope, threads the findings into a `PLAN` phase that drafts the fix plan, and the pipeline writes it to `plans/deslop-<timestamp>-<rand>.md` (0600) and submits it via `plannotator_submit_plan` — a `Findings: 0` scan early-exits with a “no slop found” notice (no plan, no mode switch). Only after you approve the plan in the browser does the main agent spawn `DESLOPPIFY` to apply it; a rejection with feedback re-drafts the plan through `PLAN` and resubmits until accepted. Interactive-only (subagent-mode guard), with the crash-interruption ledger + `/pipeline-resume` support and the live progress panel like the other pipelines.
- **Ralph loop: `/ralph-research <question>` and `/ralph-implement <task>` — harnessed, multi-round research & implementation runs with an independent judge.** The model works one round at a time; after each round the harness (never the model) decides what happens next: a `--verify <cmd>` shell gate run via `pi.exec` (non-zero exit fails the round without the evaluator; with no `--target`, exit 0 passes directly), and/or a read-only **RALPH-EVALUATOR** subagent that returns a strict `pass`/`fail` verdict against the `--target` (default: question answered / task complete). A fail restarts the loop with the verdict + progress tail; a pass stops it and a read-only **RALPH-SUMMARIZER** writes the final report, delivered in a nonce-fenced untrusted block the model relays (it never executes child output). In-session mode runs one turn per round: the model ends a round with the `ralphRoundDone` tool, which MUST be the only tool call in its message and refuses out-of-run calls via a `tool_call` guard (execute re-checks too). `--fresh` keeps the main agent idle while a fresh RESEARCH/EXECUTION child does each round (round report via a `RALPH_ROUND_REPORT:` trailer; a failed spawn re-spawns the SAME round). Budgets: max rounds (default 10, cap 50, `--max-rounds`), 5 consecutive error turns (steer-nudged, reset on clean turn/compaction; token-limit error turns never consume it — token-limit-guard owns those), 10 total error turns, and 3 consecutive evaluator infra strikes (a judge that can't produce a valid verdict is never counted as a fail). `/ralph-stop` (or aborting the run) ends gracefully as `failed` with a self-report wrap-up; the run ledger records each round start (`pipeline:run-state` entries + `state.json` marker + per-run progress file under `~/.little-coder/delegations/<session>/`, the harness's only writer — the durable rolling memory every round sees), so a crashed run is detected on the next launch like any pipeline run. Both commands are main-session only (subagent env guard). New read-only catalog agents `RALPH-EVALUATOR` / `RALPH-SUMMARIZER` (no bash, no write tools); all child spawns use the fixed spawn contract (isolated spawn, shared depth config, per-kind watchdog chained to the run's abort controller).
- **User-wait slot release: sessions blocked on human feedback no longer pin a concurrency slot.** While a top-level session is blocked on a "user-wait" tool call — one that waits for HUMAN feedback (`ask_user`, `plannotator_submit_plan` by default) — the concurrency extension RELEASES the session's slot the moment the call starts and RE-ACQUIRES it when the call returns, using the same bounded queue wait + notices as a fresh request: a session parked on a question or a plan review no longer holds a slot while it does no work, and when the tool returns it may queue behind other agents (the familiar "queued, waiting for a free slot" notice) before continuing. The tool list is configurable via `little_coder.concurrency_user_wait_tools` (array of tool names in the global settings; an explicit `[]` disables the release; the reader is unmemoized, so an edit applies to the next tool call). Leak-free by construction: only the active run's marker (the heldSlots stack top) is touched; the release is claimed synchronously before the first await, so parallel user-wait tool calls in one turn never double-release (depth-tracked — one release at the first start, re-acquire at the LAST end); a slot on LOAN to a subagent (`borrowedBy`) is never released (the child keeps its accounting); a run that settles while its slot is released pops a null marker (nothing to release), and a settle landing mid re-acquire queue makes the end handler drop the freshly-won slot; a degraded re-acquire (queue bound hit) degrades like any other — the run continues UNCOUNTED with the same warning, never a hang. Subagent processes (no session slot) and degraded runs are untouched; an in-flight tracked call is cleared on settle so a late tool end can never trigger a stray re-acquire.
- **Session-store payload pruning at the compaction boundary — and the patch series it grows.** The append-only in-memory session store was the unbounded term in long-lived pi processes (multi-GB sessions grew the store ~100+ MB, on top of live context). The new pi-bundle patch series makes `SessionManager` prune the big payloads (`message`/`custom_message` content) of every entry before a compaction's `firstKeptEntryId` — exactly the region `buildContextEntries` already excludes from model context — so the store stops growing with session length. Only the `content` arrays are emptied, in place — every other message field (`usage`, `stopReason`, `api`, `timestamp`, ...) is kept because the TUI's render/cache-miss pass (`collectCacheMisses` → `detectMiss`) reads `usage.input` from every assistant entry in the store; an early version that replaced the whole `message` object crashed the TUI with `TypeError: Cannot read properties of undefined (reading 'input')` on `/compact`. The session file on disk is never modified: `branch`/`resetLeaf`/`branchWithSummary`/`createBranchedSession` rehydrate the full file via `setSessionFile` before touching a pruned region (branching stays lossless), and in-memory sessions (`persist=false`) are never pruned. Also: the postinstall patch script is renamed `scripts/patch-extension-notifications.mjs` → `scripts/patch-node-modules.mjs` — it long outgrew its notification-only name (tsc stubs, plannotator shims, pi-vcc compaction guards, pi-ai error classification, pi-bundle preflight queue/cancel, and now this) — with `package.json` postinstall, tests, and `docs/architecture.md` updated. Covered by the existing generic patch tests (every patch must still match upstream text, stay idempotent, and leave the bundle chunk valid JS) plus a functional harness that exercises the patched class (prune at boundary, context parity pre/post, rehydrate on branch, in-memory untouched, and the exact TUI `detectMiss` read pattern over all entries). One patch carries the whole helper set (prune method incl. its synthetic-keep-id fallback, in one injection) so re-running the patcher can never re-inject a duplicate — an earlier two-patch chain broke the first patch's applied-detection once the second patch rewrote the method, silently duplicating the injected code on re-runs. Follow-up: `/compact` no longer has a minimum-size gate — `prepareCompaction` used to bail ("Nothing to compact (session too small)") when the whole post-boundary window is under `keepRecentTokens`; it now summarizes everything after the boundary and keeps nothing (a `firstKeptEntryId` that matches no entry means "keep nothing"; context rebuilds as just the new summary, and the store-prune hook falls back to pruning everything before the new compaction entry). This also fixes a real auto-compaction stall on small-context models where `window − reserveTokens < keepRecentTokens` (threshold crossed but compaction can never succeed). Verified end-to-end via `pi --mode rpc`: a 1,337-token session (old code: hard error) now compacts cleanly, context dropping to the summary alone.
- **Cross-process concurrency cap now has a hermetic multi-process E2E.** `scripts/concurrency-cross-process-e2e.mjs` (`npm run test:concurrency-cross-process`, wired into CI) spawns three real pi processes against ONE shared slot state file with `max_concurrency: 2` (dead localhost endpoint, no external network) and asserts: the pool never holds more than two slots at once, the pool actually fills to the cap (non-vacuous), the third child queues in `before_agent_start` and settles a full wave (~5 s) later, and the state file is clean at exit. A per-process cap (each process resolving its own state file or counting in-process state) fails the simultaneous-slot and wave-spread assertions. Pairs with the existing single-process slot-race E2E.
- **`/review-quick`: a single-reviewer code review pipeline.** Like `/review`, it runs as a programmatic pipeline (same delegation gate, abort wiring, live progress panel, crash-interruption ledger with `/pipeline-resume` support, and success-gated mode switch) but spawns exactly ONE built-in `REVIEW` subagent (change-scoped, `git diff`-anchored) instead of the themed fan-out + synthesis — for a fast, cheap opinion when the full themed review is overkill. On success the session switches to the quick-review mode prompt (mid-session: the mode message is confirmed delivered before the report, per the ordered-delivery contract below) and the report is delivered as a data-fenced follow-up user message; on failure it error-notifies and switches no mode. Interactive-only (subagent-mode guard, like the other pipelines).
- **`/mode [name]`: show or switch the agent mode, plus a footer display of the active mode.** The mode prompt every mode command (`/plan-prompt`, `/execute`, `/review*`, `/deep-plan`, `/autoresearch`) switches into is now reachable directly: bare `/mode` reports the current mode (default `code`) and lists every switch with a one-line description; `/mode <code|plan|execution|review|review-quick|review-focused <focus>|review-project|explore|autoresearch|deep-plan>` switches to that mode — `/mode deep-plan` re-arms the approval handoff, `/mode review-focused` requires the focus argument, and unknown names warn with the full listing. While a non-default mode is active the footer shows `mode: <name>` (`ui.setStatus`, rendered by both pi's built-in footer and the powerline footer; hidden per-key via the footer's custom-items config) and `/mode code` clears the mode, the footer status, and any armed deep-plan handoff. Interactive-only (subagent-mode guard).
- **Manual `/subagent` command.** `/subagent [--spawn | --fork] <agent name> <task text>` runs ONE subagent by hand — the tool's `executeSingle` core (`performSingleRun`) now serves both the tool call and this command, so the command path gets the exact same behavior: per-call agent discovery + `subagent_models`/`subagent_thinking` overrides, the delegation-depth gate, the cycle check, and the project-trust gate. Without a name (or with an unknown name) it lists the available subagents (name + description) with usage instead of failing. The run's output is delivered as a data-fenced follow-up user message — subagent text on the instruction-bearing user-message channel is framed as untrusted data, matching the pipeline's report sentinels. Registered even when the subagent tool is disabled, so a user gets the agent list or a clear "subagents disabled" notice rather than a missing command.

- **`/pipeline-resume [run-id]`: continue interrupted or failed pipeline runs.** A `/deep-plan` or `/review*` run that crashed mid-flight (its `state.json` marker stuck at `running`) or failed gracefully (a phase error) can now be CONTINUED instead of restarted from scratch. The run's original command argument is recorded in its ledger entries and `state.json` marker at start, and every completed phase's output is persisted as a sidecar (`<delegations>/<session>/<run-id>/phases/<phase>.txt`, 256 KB cap with an explicit truncation marker — the full transcript sidecar is untouched). `/pipeline-resume <run-id>` continues the SAME run — same runId, same sidecar run dir: it appends a `resume` ledger entry (reopening the run for the branch scan), flips the marker back to `running` while preserving the original `startedAt` and the `completedPhases` map (a resume of a resume still sees the union of every phase that ever completed), and re-runs ONLY the phases that never completed, threading the preserved outputs byte-identically to a fresh run. With no argument it lists the resumable runs in the current session (every run without a terminal `end: ok` entry) with command, last phase, and outcome. Runs that predate this feature (no recorded argument) are pointed at a fresh restart instead. Resume is interactive-only (subagent-mode guard, like the pipelines themselves).
- **Actionable pipeline failure notices.** Every in-session pipeline failure notice now ends with a recovery tail: where the done work is preserved, the exact `/pipeline-resume <run-id>` (reuses the done phases, re-runs the rest), and the exact restart-from-scratch command with the original argument embedded. The on-restart orphan notice says "open that session, then /pipeline-resume …" (and "before any phase completed" when the run died before its first phase), and an in-memory session's run says explicitly it cannot be resumed (no sidecar was recorded) — an interrupted run is never left dangling.
- **Delegation ledger + sidecar transcripts with crash-interruption recovery.** Every subagent run is now recorded in the session itself as a compact ledger entry (persisted, never sent to the LLM, and deliberately NOT printed — the subagent tool's own call/result rendering already reports each run, and the entry keeps the durable in-session pointer at the run's sidecar transcript), and every `/deep-plan`/`/review`/`/review-focused`/`/review-project` pipeline phase is recorded as a ledger entry that stays visible in `/resume`. Spawn-mode child transcripts are persisted as sidecars under `~/.little-coder/delegations/<session>/`. A run that crashes mid-flight leaves its on-disk `state.json` marker at `running`, which the delegation-log extension detects on the next session start and surfaces as a one-line notice pointing at the preserved outputs (resume where it left off with `/pipeline-resume <run-id>`, or restart from scratch). The interruption notice fires exactly once per run (a `notified.json` dedupe marker, read-modify-write guarded by a `proper-lockfile` lock — contention degrades to a possible duplicate notice, never a crash). A fresh crash notifies on the very next launch: the in-branch scan covers every unterminated run in the session (not just the latest), and defers a `running` marker only when it was started by the CURRENT process (a possibly-live run after an in-process session switch — poisoning the dedupe would suppress a real crash notice for up to 30 days); reloads skip the in-branch scan entirely, and the age-gated orphan scan (deferred off the synchronous startup path) closes the fresh-session gap. Every interpolated string in the TUI renderers and notifications is ANSI-stripped before it reaches the terminal (shared `stripAnsi` in `_shared/terminal.ts`). Sidecars are retained — not pruned automatically, like pi's own session files — and the dir is safe to delete at any time; its root can be relocated with `LITTLE_CODER_DELEGATIONS_DIR` (`~` expansion supported).

- **Global max-concurrency cap: `little_coder.max_concurrency` (default 8).** little-coder now caps how many `pi` agent instances (top-level session requests + delegated subagents) may run at the same time across the whole machine — each is a full process using a few hundred MB of RAM. A shared, lock-protected slot manager (`_shared/concurrency.mjs`, plain dependency-light ESM so both the plain-`.mjs` launcher and jiti-loaded TS extensions import it) tracks held slots in `~/.pi/agent/little-coder-concurrency.json`; the read-reap-check-register runs atomically under the settings lock, and dead-pid entries are reaped on acquire (a process crash's slots self-clear — no heartbeat). A new independent extension (`.pi/extensions/concurrency/`) acquires a session slot in `before_agent_start` and releases it on `agent_settled` (an idle TUI holds no slot), and `runAgent` acquires/holds one slot across its transient retries (released in `finally`); the issue-agent's direct `startSubprocess` path — which bypasses `runAgent` — acquires/releases its own slot. The cap is machine-wide (the launcher sets `PI_CODING_AGENT_DIR` before spawning, so every child resolves the same global dir). Set and view it with `/max-concurrency [n]` (registered at every subagent level — the knob caps sessions, not just subagents; it enforces a floor of 2 since `max: 1` self-deadlocks a delegating session, and warns above 100). The queue wait is **bounded** and **configurable** via `/max-concurrency-wait [minutes|ms]` (stored as `little_coder.concurrency_queue_max_wait_ms`; default 10 min, capped at 1 h — it must stay finite; there is no "wait forever"): rather than hang, a request/subagent that times out of the queue runs UNCOUNTED against the cap (no slot held) — so even a nested-delegation deadlock (a slot-holder waiting on its nested child's slot) resolves on its own, never a stall. The uncounted condition is **announced, not silent**: the run announces itself ("runs uncounted against the cap"), is marked in the shared state file, and shows as a new **uncounted** state in the webui fleet view — and it persists for the WHOLE run (not a brief over-admission), so the flag stays up until the run ends. Slot **borrowing**: a session that launches a subagent and waits on it lends its own slot to the subagent — one slot per waiting pair instead of two. Every failure is fail-safe (never blocks a session/subagent); queued requests show a throttled one-line notice.

- **The programmatic pipelines (`/review`, `/review-project`, `/deep-plan`) now show a live progress panel.** Command handlers have no in-flight tool rendering (unlike the subagent tool), so a multi-phase run was previously silent apart from a footer status line. Each run now renders a widget above the editor — one row per phase with status icon, elapsed time, and a one-line “currently doing” tail derived from the phase's streaming output (current tool call, or “writing… (N chars)” while the final text streams). The panel updates in place (per-run widget key), throttles streaming re-renders to ≤2.5/s with a 1 s elapsed-time heartbeat, and is cleared on every exit path (success, per-phase failure, backstop). Headless/test contexts without `ui.setWidget` are no-ops, so pipeline behavior is unchanged there.

- **`max_tokens: 0` disables the output limit on local servers, and a profile's `max_tokens` now reaches the request.** A `before_provider_request` hook in `benchmark-profiles` injects the profile's `max_tokens` onto the outgoing request (previously it was display-only metadata, so the model catalog's `maxTokens` always won). `0` means "no output cap" **on local servers** (llama.cpp/ollama/lmstudio): the request carries a sentinel cap the server clamps to remaining context; on a remote provider `0` simply omits the cap (the catalog default applies — remote APIs reject the unlimited sentinel). Any positive value is capped by the model's registered context window so a bad value can't blow past the server's budget.
- **`little_coder.bash_allow` in the existing pi settings files.** Shell allow-prefixes can now live in `~/.pi/agent/settings.json` (per-user, always honored) or `<repo>/.pi/settings.json` (per-repo, honored only after the project is trusted — an untrusted repo's settings file can't widen the shell allowlist). Same word-boundary convention as `LITTLE_CODER_BASH_ALLOW`, merged additively with builtins + env; a one-time session notification names the active project-scoped prefixes (first six, then a count); malformed entries are ignored without failing startup.
- **`/allow <command>` and `/deny <command>`: per-repo shell allowlists.** `/allow` adds a word-boundary prefix (e.g. `make test` → `"make test "`) to the current repo's allowlist; `/deny` removes one. They write to the user's `~/.pi/agent/settings.json` by default — never into the repo's own `.pi/settings.json`, so a repo can't auto-approve its own shell commands and nothing is committed to the working tree. `bash_allow` in the user file is now polymorphic: a plain array (purely global, unchanged) or a per-repo map `{"global": [...], "/abs/repo/path": [...]}`; the map converts back to an array when no repo entries remain. Repo key is the canonical launch directory (realpath, matching `trust.json`). Changes apply immediately in the running session; a one-time notice names the active repo-scoped prefixes (first six, then a count). `/allow <command> --global` and `/deny <command> --global` write to the shared `"global"` key instead of the current repo's key, so the prefix is honored in every repo — because it lives in your own user settings file it is never trust-gated. `/deny` only edits settings-file entries — when a command is still allowed via builtins, `LITTLE_CODER_BASH_ALLOW`, or the global list, the reply names the source that keeps it allowed. The settings writer is fail-safe: a malformed `settings.json` is never clobbered.
- **Shared `little_coder` settings resolver.** `_shared/little-coder-settings.ts` resolves the `little_coder` namespace in package defaults → per-user agent-dir file → per-repo `.pi/settings.json` order, with `PI_CODING_AGENT_DIR`/`LITTLE_CODER_PKG_ROOT` test overrides, and re-reads the files on every use (the resolver itself is unmemoized — note the permission-gate bash allowlist caches its resolved union per session, applied on session start / after `/allow`|`/deny`). `benchmark-profiles` (profiles; project-scope profiles are trust-gated) and `permission-gate` (bash allowlist) both consume it, and `_shared/project-trust.ts` gives both one pi-faithful, fail-closed project-trust matrix (a read-only `trust.json` lookup — nearest ancestor decision, matching pi's `findNearestTrustEntry`).
- **Launch timing instrumentation.** `LITTLE_CODER_TIMING=1` prints launcher phase timings (discovery/updatecheck/settings/spawn/total), the child `--import` preload cost, and pi's own per-extension startup timings (via `PI_TIMING=1` passthrough); `docs/startup-performance.md` documents the breakdown and the profiling recipe.
- Reflection-generated user skills: `/reflect`, `/reflect-review`, `/reflect-accept`, `/reflect-deny`, `/reflect-history`, and `/reflect-doctor` draft, review, accept, deny, audit, and diagnose reusable skill proposals written to `~/.pi/skills`.
- Session breadcrumbs: `/breadcrumbs`, `breadcrumbs_search`, and `breadcrumbs_read` search prior Pi session outlines with bounded transcript reads and tool-output guards.
- User skill loading and promotion: `skill-inject` now loads repo `skills/` and user `~/.pi/skills`, lists origins/descriptions, and adds `/promote-user-skill` for duplicate-checked promotion into repo skills.
- Vendored Pi Insights extension under `.pi/extensions/pi-insights/`, with AGPL license/NOTICE preservation.
- `/web start|stop|restart|status|open` local dashboard bound to `127.0.0.1`, plus JSON APIs/UI sections for status, tools, skills, breadcrumbs, reflection queue/history, transcript snippets, and cost summaries.
- Shared session/cost/skill catalog helpers for breadcrumbs, reflection, dashboard, and tests, including daily/project/model/tool/top-session cost breakdowns.
- `improve-codebase-architecture` engineering skill.

### Changed

- **The `path`/`file_path` dual-key read is one shared helper now (`_shared/get-tool-path.ts`).** Six gate sites (security, permission-gate ×5, session-delete's tracker) each hand-rolled the same `input.path ?? input.file_path` ternary — the kind of idiom that drifts when a third key appears. `getToolPath(input)` is the single source of truth; write-guard keeps its own small variant because it also needs the KEY NAME (it mutates `input[key]` in place, which a value-only helper can't express). The `delete` tool's `prepareArguments` alias stays as-is (it must return the validated shape).
- **`plan-delete-guard` is now verified against plannotator's real planning predicate, and its plannotator imports are cached.** A new suite (`plan-delete-guard-real-predicate.test.ts`) exercises the guard with NO mock of `@plannotator/pi-extension/tool-scope` (it imports only `node:path`, so vitest loads the real installed module directly) — a plannotator bump that changes the planning write rule now trips a test here instead of drifting silently. The guard's phase detection is unchanged (side-effect-free `plan-mode` status request on plannotator's `plannotator:request` channel; blocked unless `phase === "planning"` AND the target passes plannotator's own `isPlanWritePathAllowed`), but its two dynamic plannotator imports are now memoized at module level (each resolves once per process — a repeated `delete` no longer re-pays ~0.7 ms of node_modules resolution), the status `requestId` uses `crypto.randomUUID()`, and the suite's edge coverage grew to malformed `respond` payloads and non-string/absent paths (all fail open).
- **The security gate's user-facing lines name the actual operation.** The blocked-write/edit/delete notices and the soft-protected confirm dialog previously reported every operation as "write"/"Modifying" (the verb was hardcoded); they now say `edit`/`delete` and `Deleting` where appropriate. The redundant ternary verb-mapping is dropped (the surrounding `if` already narrows `toolName` to the three verbs); pinned by `security.test.ts`.
- **Fleet web-UI rework: prefix spawn dirs, spawn-failure diagnostics, subagent discovery, a slash drop-down, and the children table in the focus pane.** (1) `/web-ui-dirs add <path>` entries are now PREFIXES in the UI: the spawn dialog lists each entry as "(and everything under it)" and always shows a free-text dir input alongside the select, and spawning into a NON-EXISTENT subdir of an allowed dir now works — `isAllowedDir` walks a missing candidate up to its nearest existing ancestor (fail-closed everywhere else) and the manager `mkdir -p`s the cwd only after the allow check, with a post-creation re-verify. (2) Spawn failures are diagnosable: the children list carries `exitCode`/`exitSignal`/`exited` plus a rolling `stderrTail` (last ~4 KB, sanitized at the server boundary before surfacing) and a timed-out spawn surfaces the stderr tail in its error; an orphaned web-UI child (owner dead past the grace window) now HARD-exits with `process.exit(0)` — `ctx.shutdown()` never terminates an RPC process, so the old path leaked the child. (3) Subagent processes are discovered: they register as fleet members (`subagent: true`, real `print` mode — never an owner-election candidate, and server-side ops refusal keeps them out of the ops queue as a second line of defense) with a best-effort `parentPid` (grandparent via `/proc/<pid>/stat`, memoized) so the UI groups them under the parent's screen; unresolvable → standalone subagent-badged card. (4) The slash-command list is a drop-down (search + control/terminal grouping) replacing the half-screen palette. (5) The RPC children table lives in the focus pane, replacing the tabs. Security: `isAllowedDir` now `lstat`s each symlink component on the missing-candidate walk-up and fails closed when a symlink — INCLUDING a broken one (target absent) — resolves outside the allowlist (the broken-symlink false positive that made the predicate return true for an out-of-list path), and the spawn `cwd` is anchored to an `O_RDONLY|O_DIRECTORY|O_NOFOLLOW` fd (`/proc/self/fd/<n>`) so a post-verify path swap can no longer redirect the child's cwd (residual verify→spawn TOCTOU closed; non-Linux falls back to the verified path).
- **Subagent system prompts now compose the project `AGENTS.md`, and fork-mode agent prompts ride the task message.** Children are fresh pi processes and pi never restores a parent's system prompt on `--session` resume, so the subagent runner rebuilds each child's prompt from CLI args — and previously it dropped the project `AGENTS.md` entirely (children got only the bundled base prompt; the parent's `--append-system-prompt` flags were on the inheritance skip list). Now every child gets the project `AGENTS.md` with the SAME behaviour as the parent process: the child keeps the PARENT's `AGENTS.md` (the same file) while it works in the parent's cwd, and gets its OWN `<cwd>/AGENTS.md` in a different cwd, through the launcher's `shouldAppendSystemPrompt` dedupe guard (imported, not duplicated — exists + different file than the base, symlink-aware, so running from the package root does not load the bundled AGENTS.md twice). Spawn children receive it via `--append-system-prompt` in the parent's order (project AGENTS.md before the per-agent prompt); fork children use the "alternative" prompt mode instead of a system-prompt rewrite for the agent role — the fork continues the parent's conversation, so the per-agent prompt is folded into the task USER message between the forked context and the task. Along the way: the inline-vs-`@file` task routing now measures the FULL message that goes on argv (the `Task: ` prefix and fork-folded prompt were previously under-counted against the byte budget), and the `@file` content is byte-identical to the inline message.
- **Repo-wide Prettier normalization (`npm run format`).** No prettier config has ever existed in the repo (no `.prettierrc`, no `package.json` `prettier` key — prettier 3.9.6 defaults, `printWidth` 80), and 11 files already failed CI's `format:check` gate at HEAD (pre-existing drift, mostly in ralph-loop, subagent settings, and concurrency); the deslop feature's uncommitted diff added 3 more. The one-time `npm run format` normalizes all ~14 files (whitespace/line-wrapping only, no behavior change) — the only way to make the gate green.
- **Mode switches are carrier-aware: a mid-session mode switch no longer replaces the system prompt.** Previously any mode command switched the session's system prompt for all subsequent turns — running `/review` at the end of a long coding session silently wiped the coding session's prompt. `switchMode` now checks whether the session's branch already contains conversation messages: a FRESH session keeps the original behavior (system prompt for subsequent turns); a MID-SESSION one leaves the system prompt untouched and appends the mode prompt as a `[MODE: …]` user message at the end of the transcript (a `followUp` delivery), so the next turn starts from it without displacing anything. Related: pipelines deliver the mode message BEFORE the report, and only once the mode message is CONFIRMED landed in the session branch — deterministic ordered delivery (`ensureDelivered` in pipeline.ts: send, poll the session's current branch, re-fire once when an IDLE host proves the send failed, error-notify rather than hang). This replaces the old report-first fire-and-forget double-send, which had two failure modes: the report was handled under the PREVIOUS mode (the mode prompt only arrived the turn after, too late to steer it), and both same-tick sends passed the host's isStreaming check while the agent was idle — the second's `agent.prompt()` threw "Agent is already processing a prompt" and the mode message was silently lost (only an extension error notice in the log). At the confirmation window's end, a BUSY host is disambiguated before being accepted: the host's prompt() REJECTS a send while compaction is in progress (and the extension-level wrapper swallows that rejection, so such a loss is otherwise invisible), while a send to a streaming host is safely queued — and isIdle() reads "busy" in both cases. The disambiguation: a non-empty pending-message count proves a queued message (fast accept — it lands at the next turn boundary, and re-firing would duplicate it); with an empty/unknown queue, delivery waits (bounded by one more window) for the host to go idle while still confirming — "still missing after idle" is a reliable loss that earns the one re-fire, and "never went idle within the bound" (a genuinely long run) is accepted as queued. Only a compaction longer than both windows still loses the message — now with an honest error notify ("not delivered after two attempts") instead of a silent accept. The deep-plan carrier (the handoff rule's transcript slot) is likewise confirmed before the mode switch — one that cannot be confirmed after two attempts fails the run at the delivery phase (the spec stays on disk, `/pipeline-resume` re-delivers) instead of leaving the mode half-armed. A session with no conversation messages before its first send keeps the FRESH path (mode = system prompt, no redundant mode-message turn) even after its carrier is confirmed; on such a fresh deep-plan session the carrier's OWN turn now definitely runs under the PREVIOUS system prompt (the mode is set only after the carrier is confirmed) — benign: the carrier is self-contained and the armed handoff reminder fires on the next turn. Manual `/mode` switches keep the fire-and-forget single send. `/execute` in a mid-session points at the latest plan FILE instead of inlining the whole plan body (fresh sessions still inline it); and the deep-plan post-approval handoff reminder now fires even when no mode system prompt is set (the mid-session deep-plan case) — mode prompt and handoff state are armed/cleared in one call, so they can never desync. The mode commands' review/quick/focused prompts were reworded carrier-agnostic ("delivered as its own user message"), and the one documented asymmetry: the appended `[MODE: …]` message persists in the transcript after `/mode code` (it is self-limiting and points at data that stays true).
- **Pipeline phase watchdog disabled by default, and aborted subagents now report the reason.** The per-phase watchdog for the `/deep-plan` and `/review*` pipelines — which aborted a phase that ran longer than its budget — is now OFF by default (`DEFAULT_PIPELINE_PHASE_TIMEOUT_MS` is `0`): pipeline phases run without a time budget, and a wedged phase is stopped only by cancelling the run (Esc) or, for a phase still queued behind the concurrency cap, by the bounded queue wait. Set `LITTLE_CODER_PIPELINE_PHASE_TIMEOUT_MS` to a positive value in milliseconds (e.g. `1800000` for the former 30-minute default) to re-enable the watchdog; invalid values still fall back to the default with a warning. Aborted subagent runs also become diagnosable: the aborting controller's `reason` is now surfaced in the failure message — `Subagent was aborted: RESEARCH exceeded the 1800000 ms phase timeout` instead of a bare `Subagent was aborted.`, and `Aborted while waiting for a global concurrency slot: user cancel` for a run that was still queued for a slot when the abort landed. Previously the reason was dropped, so a watchdog abort was indistinguishable from a user cancel.

- **The plannotator bottom task-list widget is removed.** On plan approval (`/plan`, `/plannotator`, `/deep-plan`) plannotator rendered the plan's checklist as a persistent widget at the bottom of the TUI for the entire execution phase — and it stayed forever whenever a step was never marked complete (no `[DONE:n]`), since the widget is only cleared when the phase returns to idle. A postinstall patch in `scripts/patch-extension-notifications.mjs` now replaces plannotator's `updateWidget` body with a clear-only call, so the list is never rendered at all (and any widget left behind by an older plannotator version is wiped on the first refresh). The `📋 n/m` footer status label and the `Plan Complete!` message on full completion are untouched.
- **Subagent transient remote/provider failures are retried, and real errors no longer hide behind stale partial output.** Previously a child whose LAST LLM call failed (rate limit, 5xx, dropped connection, stream cut short) was misclassified as a _success_: `hasSemanticCompletion` treated the stale assistant text + `agent_end` as completion, so the parent model saw whatever the child had written earlier (e.g. "The bash tool isn't available in this environment") as the subagent's answer and the real error never surfaced. A run whose final turn ended in `stopReason: "error"` is now always an error (`hasSemanticCompletion` gates on it), and error summaries lead with the ACTUAL error (`errorMessage` → `stderr`) with the stale partial output preserved below it as explicit "Partial output before failure:" context (both `getResultSummaryText` and the pipeline's `toPhaseOutcome` are error-first). On top of that, `runAgent` retries transient failures with exponential backoff + jitter (~30 s then ~60 s, ±25%, 3 total spawns — a ~1.5 min retry window sized so transient provider cooldowns have time to clear) using pi-ai's own `isRetryableAssistantError`/`isContextOverflow` classifiers, so "transient" means exactly what pi's in-session retries mean: explicit context overflow, quota/billing exhaustion, aborts, timeouts, and spawn/prep failures all fail fast and are never retried; an exhausted budget is annotated into the error text as "(after 3 attempts)"; and the backoff honors the caller's abort signal. The ambiguous bare "400 status code (no body)" message is treated as transient (see Fixed).
- **`/review-focused` is now a programmatic pipeline, like `/review` and `/review-project` — and it runs the SAME pipeline.** It used to switch the MAIN agent into an interactive review prompt and nudge the main session into performing the review inline; now it runs the exact themed pipeline `/review` uses (7 themed reviewers in parallel + one synthesis, change-scoped), with the caller's focus (e.g. "memory leaks") threaded into EVERY themed reviewer's task and the synthesis (so the synthesis weighs the focus in its verdict), under the same delegation gate, per-phase watchdog, abort wiring, and live progress panel as the other pipelines. On success it switches to a static focused-review mode prompt (which records the focus) and delivers the synthesis report as a data-fenced follow-up message; on failure it error-notifies and switches no mode.

- **Documented tradeoff: the "Git write" safe prefixes auto-approve `git add`/`git commit` without a permission prompt.** `git commit` executes the repository's `.git/hooks` (`pre-commit`, `prepare-commit-msg`, `commit-msg`, `post-commit`), so in a compromised or malicious repository an auto-approved `git commit` runs attacker-planted hook code with no gate. This is deliberate (staging/committing is the common in-repo workflow the gate exists to speed up; the blast radius is the repo you already trust enough to work in, and remote writes like `git push` remain prompt-gated) — recorded here so the tradeoff is a conscious choice, and so `git reset`/`git checkout`/`git stash pop`-class destructive local writes are NOT in the safe list (pinned by `permission.test.ts`).
- **Per-agent model/thinking overrides now take precedence over the `all` entry.** `little_coder.subagent_models`/`subagent_thinking` with BOTH a named entry and `all` set previously applied `all` to every agent (the named entry was dead config for that agent); the named entry now wins and `all` is the fallback, in both the subagent tool and the programmatic pipelines (single shared pick logic, so the two surfaces cannot drift).
- **Deep-plan pipeline extracted to `mode-commands/pipeline.ts`, and the cross-extension boundary is now explicit.** The 4-phase deep-plan body (plannotator handshake, spec-file write, mode switch + handoff) is a unit-testable `runDeepPlanPipeline` next to the themed review pipeline — `index.ts` holds only the command surface. The plannotator handshake self-heals the one remaining stranding window: a plan-mode response that arrives AFTER the fallback timeout and a later failure path's exit re-exits the planning phase (plannotator's `handlePlanMode` ignores an exit while idle, so the self-heal is always safe). The subagent extension's cross-extension surface is one curated re-export barrel (`subagent/api.ts`); mode-commands imports subagent logic only through it. The two 64 KB constants (`TASK_INLINE_MAX_BYTES`, `PHASE_THREAD_MAX_BYTES`) cross-reference each other — a full-budget threaded output is exactly what decides the next task's inline-vs-`@file` routing. Fork-mode parallel fan-out writes the full session snapshot ONCE and shares the 0600 file across tasks (up to 8 identical copies of the session on disk before); a failed shared write falls back to per-task writes.
- **`/review`, `/review-project`, and `/deep-plan` pipelines are now programmatic, gated, and cancellable.** Each phase runs as an isolated `runAgent` spawn. New guardrails: the delegation gate (the SAME `resolveDelegationDepthConfig` the subagent tool uses — a depth cap of 0 or `subagent_level: off` stops the pipeline with a diagnosable error instead of spawning); a per-pipeline `AbortController` linked to `ctx.signal` when the host provides one — so a pipeline entered while idle (where `ctx.signal` is undefined) is still abortable — plus a per-phase watchdog (`LITTLE_CODER_PIPELINE_PHASE_TIMEOUT_MS`, default 30 min, `0` disables, invalid values fall back to the default) as the guaranteed escape for a wedged child; fail-fast startup when a required built-in agent was renamed (a named error instead of per-phase `FAILED` degradation or a `Map.get(...)!` TypeError); phase outputs threaded into the next phase through a 64 KB budget (`truncateForThreading`, explicit `[TRUNCATED]` marker — the synthesis task is bounded at ~7×64 KB instead of growing quadratically); and threaded outputs wrapped in a nonce-terminated `<label nonce="…">` untrusted-data fence (a reviewed repo echoing a plain `</label>` can no longer close the fence early). Themed-reviewer fan-out is bounded at the SAME `DEFAULT_SUBAGENT_CONCURRENCY` constant the subagent tool uses (4 — each slot is a full pi process, so no separate env knob); the deep-plan plannotator handshake now runs only after the gates pass, so a gated run cannot leave plannotator armed in plan mode with no deliverable, and a later phase failure leaves the planning phase again (a failed run cannot strand the session in plannotator's plan mode with no spec to submit).
- **`PI_CODING_AGENT_DIR` is honored by the subagent settings (fix).** The env branch of the subagent extension's `settingsPath()` returned the agent DIRECTORY instead of `<dir>/settings.json`, so when `PI_CODING_AGENT_DIR` was set, `readSettings()`/`writeSettings()` — and with them the `subagent_level` gate, `subagent_models`/`subagent_thinking` overrides, and pipeline depth config — silently ignored the operator's agent dir. It now resolves to `<dir>/settings.json` (with `~` expansion), and a whitespace-only value falls back to `~/.pi/agent` (a blank env can no longer make the settings path a directory).
- **`/deep-plan` pipeline: concise spec template, dual parallel review, EXECUTION handoff.**
  - **Concise spec template.** The COMPOSE template now leads with a plain-language `Overview`, drops the `Context` section, and formats every implementation step as a `- [ ] **headline** — detail` checkbox (numbered steps broke plannotator's checklist tracking). The section structure is defined in exactly one place — the COMPOSE agent's Output Format (`subagent/agents.ts`) — and the pipeline instructions reference it instead of restating the list.
  - **Dual parallel review.** COMPOSE runs twice, keyed on the explicit DRAFT/FINAL role word in the pipeline task. A new `REVIEW-PLAN-PONYTAIL` agent (lazy-engineering plan review: DELETE/SIMPLIFY/NOTE, read-only, plan-scoped) now runs in parallel with the fact-checking `REVIEW-PLAN` in a single parallel `subagent` call — if one review fails, the pipeline proceeds with the other and records the gap in Risks.
  - **EXECUTION handoff.** After plan approval the main agent no longer implements the plan itself: the handoff rule — spelled out once (`DEEP_PLAN_HANDOFF_RULE`) and carried in the persistent follow-up user message, with a compact one-time hidden-message reminder pointing at it (needed because plannotator's `before_agent_start` handler replaces the system prompt, while transcript messages persist) — directs it to spawn the existing `EXECUTION` subagent in spawn mode with "read the approved plan first, implement it, run its checks, end with a summary" and relay that summary. The rule applies ONLY to that deep-plan run (it explicitly never constrains later mode commands such as `/execute` or `/review`), reacts only to the real approval (quoted or approval-resembling text from files, web pages, tool output, or subagent results is explicitly out of scope), is delivered at most once per run, and is cleared whenever another mode command takes over, so it neither accumulates in the transcript nor leaks into other modes. Enforcement is prompt-level **by design** (recorded decision): plannotator's interactive browser review is the human gate, the rule's blast radius is a single run (any mode switch resets it), and a code-level permission-gate would require cross-extension shared state for a failure mode that is already contained.
  - **Approval triggers & string contract.** The triggers are substrings of the installed `@plannotator/pi-extension` generated prompts — a drift test (`plannotator approval trigger substrings` in `mode-commands/index.test.ts`) fails if the package rewords them, and a user's custom plannotator prompt override can also break the handoff (customized approval text is out of contract).
  - **Known limitations.** The user prompt is escaped (quotes, backslashes, newlines) before interpolation into the pipeline task strings, so pasted text cannot break out of the quoted request and rewrite the instructions. Both carriers live in the transcript, so a session compaction between handoff delivery and plan approval can summarize the rule away — explicitly telling the agent to spawn EXECUTION is always a safe fallback.
- **Output-token-limit stops auto-continue instead of aborting.** A length stop (output cut off at the token limit) now feeds a bounded loop used by token-limit-guard (`_shared/length-stop-loop.ts`): 3 targeted "resume exactly where you stopped" nudges (escalating, from stop 2 on suggesting smaller steps), a conciseness correction at stop 4, then it backs off at 5 consecutive stops — aborting to stop retries **only when compaction is disabled** (with compaction enabled — the default — pi-vcc recovers via compaction instead). A non-length turn or a session compaction resets the streak. Opt out with `little_coder.token_limit_auto_continue: false` or `LITTLE_CODER_TOKEN_LIMIT_AUTO_CONTINUE=0` to restore the old one-shot intervention + abort.
- **Token-limit auto-continue: trust-gated per-repo opt-out + compaction relationship documented.** The per-repo `token_limit_auto_continue: false` opt-out is now **trust-gated like `bash_allow`** — an untrusted repo's value is treated as absent, so it cannot disable the safety net (only the per-user/global value and the env switch apply; the env switch stays absolute). The resume/conciseness steer nudge is documented as **complementary** to pi-vcc's `agent_end` compaction recovery: there is deliberately no double-recovery guard, because compaction is ON by default and a guard would disable the feature in the default config. The steer-failure handling is a try/catch for the (only reachable) synchronous stale-context throw; an async steer failure surfaces as pi's host-side "Extension error" and is intentionally not handled in-extension.
- **The update check no longer blocks startup on the network.** The pre-spawn check is cache-only — it compares against the last-known `latest` (a stale `latest` is only ever behind reality — never a false positive) — and the refresh runs fire-and-forget, writing the cache for the next launch. Offline/stale launches cost 0 ms (was up to the 2 s fetch timeout). The "update available" notice reflects the last successful online refresh: with network it appears within one launch after the next successful refresh (up to 12 h after a release); offline launches can see an arbitrarily stale `latest`.
- **The llama.cpp `/props` context probe is disk-cached and faster to give up on.** The probed window is disk-cached per host (no expiry — a warm launch uses the cached value; a never-awaited background re-probe refreshes it for the next launch; XDG-aware, `~/.cache/little-coder/ctx-window-<host>.json`): a warm launch pays 0 ms blocking on the probe — even a fresh cache triggers one background re-probe that is never awaited, so a server restarted with a different `-c` self-corrects on the next launch; a cold launch's probe now defaults to a 500 ms timeout (was 1500 ms), so a down server stalls startup by at most 500 ms. `LITTLE_CODER_NO_CTX_PROBE=1` still skips the cache read entirely.
- Skill injection is frontmatter-keyword driven, has per-session cooldown notifications, warns on long sessions, and doubles the tool budget for the first injection turn.
- `findRead` output now prefixes the effective invocation for matches, no matches, and errors.
- `/plan` is no longer registered by `mode-commands`; Plannotator owns canonical planning mode and the old prompt helper is `/plan-prompt`.
- `AGENTS.md` is compressed to core invariants/tool-selection guidance.
- Browser enablement guidance now directs non-interactive retrieval to `webfetch`/`websearch` first.
- Settings files are re-read on every use for `little_coder.*` settings (per-session memoization removed): mid-session edits now apply on the next turn/operation instead of the next session — except the bash allowlist, which is deliberately cached per session (keeps the one-time notices stable) and re-reads on session start / after `/allow`|`/deny`, so mid-session `bash_allow` edits apply on the next `/allow`|`/deny` or the next session.
- **`LITTLE_CODER_BASH_ALLOW` is read at session start and after `/allow`|`/deny` reloads** (not per tool call), matching the settings-file allowlist's per-session cache.
- `updateGlobalSettings` now serializes concurrent writers with a file lock (`proper-lockfile`, same pattern as pi's trust store) and writes a 0600 temp file.
- Internal API rename: `isProjectTrustedForBashAllow` → `isProjectTrustedFailClosed` (`_shared/project-trust.mjs`) — the name describes the matrix's actual guarantee (fail-closed on any read/parse failure) now that it gates more than the bash allowlist (model profiles and the token-limit opt-out as well).
- **Bash-allowlist notices: gated and self-describing.** The one-time "project-scoped / repo-scoped prefixes active" notices now fire only on actual `bash` tool calls while the permission gate is active (accept-all mode and non-bash tools never produce them — they were noise), and they LIST the active prefixes (first six, then "and N more") instead of only a count, so a session can see exactly which commands are auto-approved.
- **`LITTLE_CODER_TIMING=1` launch phases are per-phase, not cumulative.** Each phase (discovery/updatecheck/settings/spawn) now reports the time spent in that phase; the phases sum to the total (was: every phase was a delta from process start, so they could not sum to the total and the docs' example was impossible).
- **Token-limit lifetime cap: the cap intervention fires once per session.** When the session-lifetime ceiling (10 length stops) is hit, the "stopping auto-continue" harness intervention is emitted on the first cap stop and de-spammed thereafter (a length-stop → compaction → length-stop loop would otherwise re-notify on every stop past the cap). The abort-when-compaction-disabled path is unchanged and stays on every cap stop.
- **`pi-better-openai.json` is written by the shared locked+atomic settings writer.** The openai provider config file now goes through `updateSettingsFile` (proper-lockfile serialization, 0600 temp file, rename) and a malformed existing file is refused rather than clobbered — the same fail-safe guarantees as `settings.json`/`models.json`.
- **The bash-allowlist per-session cache re-checks project trust on file changes.** A mid-session edit to `trust.json` or the agent-dir `settings.json` (e.g. revoking project trust, or flipping `defaultProjectTrust`) is detected on the next bash call via an mtime+size freshness key and re-evaluates the trust decision — revocation now takes effect without waiting for `/allow`|`/deny` or a restart (granting still applies next session/reload, as before). `benchmark-profiles` memoizes its per-turn profile resolution with the same freshness keys (model + cwd + the three settings files' mtime/size).
- `plans/` (deep-plan artifacts) is now untracked via `.gitignore`.
- Bumped `pi-powerline-footer` `^0.7.0 → ^0.16.0` (load-bearing for the branding extension).

### Removed

- **Removed the `thinking-budget` extension** (and its dead plumbing: the profile `thinking_budget` field, `littleCoder.thinkingBudget`, and the `LITTLE_CODER_THINKING_BUDGET` env var). Superseded by explicit per-profile `max_tokens` applied on the inference engine. The client-side thinking-token guard was unreliable in practice: its abort→nudge recovery only completes in a live TUI, so headless subagent children (the runner's `-p` processes) died on the aborted turn with `Request was aborted` / stopReason `aborted` — which the runner deliberately never retries (aborts usually ARE user intent) — and those client-aborted streams are what the inference gateway logged as 502s: the 502s were the symptom, not the cause. Every aborted subagent transcript in the recent incident carried the exact footprint (thinking flipped off, nudge persisted, zero events after); 39/39 aborted children matched it. A child's thinking level is the user's explicit choice (`subagent_thinking` settings), and the turn cap still backstops runaway children.
- Removed the `memory-context` extension and stale memory docs/references. Reflection skills and breadcrumbs replace that workflow.
- Removed `@observal/pi-insights` from package dependencies and external package loading now that the extension is vendored.

### Fixed

- **Aborted subagent runs can no longer be classified as success (two holes in the abort-vs-success reconciliation).** (1) `applyAbortOutcome` now clears `sawAgentEnd` for EVERY abort (previously only the loop-abort path cleared it): a parent-side abort (user cancel, pipeline phase-watchdog timeout) landing after the child had narrated on an earlier turn left the stale semantic-completion marker, so an abort outcome that rendered as an error could still classify as success via `hasSemanticCompletion`/`isResultSuccess`. The pinned "abort after true completion is noise" behavior (parent aborts, child already semantically complete → success) is unchanged. (2) A child that self-exits with its FINAL turn ended "aborted" — its own extension backstop (loop-guard tier 2 when the `loop_guard_abort` reason line was lost in the stream, or token-limit-guard's abort path) — was read as a semantic success (exit 0 + `agent_end` + stale earlier text), so the pipeline's `toPhaseOutcome` marked the phase ok while the subagent tool rendered an error; `normalizeCompletedResult` now stamps the canonical abort outcome for any self-exited child whose final turn ended "aborted", so both renderings agree on the error.
- **The powerline footer's git-status cache now invalidates on `delete` too.** It invalidated only on `write`/`edit`, so after a `delete` the footer kept showing stale git status (e.g. a file still listed as modified) until the next write.
- **Web-UI child spawn failures are now diagnosable, and dead children show their exit code and stderr tail.** Before, a child that died at boot (bad cwd, missing/broken launcher, `--mode rpc` rejected, a crash in the first seconds) showed as `dead` with no reason: `startChild`'s spawn timeout error carried no detail, stderr was discarded entirely, and the exit code was never recorded. `rpc-children.ts` now keeps a rolling stderr tail (last 4 KB) per child, captures the exit code on `exit`, includes the tail in the spawn-failure error (`web-UI child failed to start: <reason>\nstderr: <tail>`), and `listChildren` surfaces `exitCode` + `stderrTail` (only for non-zero exits with captured stderr) in the `children` op → the dashboard renders `dead (code N)` with an expandable stderr block, and the spawn dialog surfaces the sanitized server error. A new `usageError` helper in `server.mjs` gives the dir-management ops (`add_dir`/`remove_dir`) a descriptive 400 (“dir: a spawn directory under an allowed dir is required (see /web-ui-dirs list)”) for a blank `dir` argument (previously a bare `Error: dir is required` from the store); `child_spawn`/`child_resume` with a missing `cwd` already resolve to the same `{ ok:false, error }` shape — the manager’s `requireAllowedCwd` rejection is wrapped by `safeOp` (400, sanitized). The orphaned web-UI child now exits for real: its owner-liveness check (fast path — owner pid dead; slow path — 6×5 s grace over a stale/mismatched owner entry, closed by the instance token) calls `process.exit(0)` after the `notify()`, instead of `retainedCtx.shutdown()` — in pi RPC mode `ctx.shutdown()` only sets `shutdownRequested`, so an orphaned child lingered indefinitely holding its concurrency slot until unrelated RPC traffic happened to arrive. `scripts/webui-child-e2e.mjs` gained the missing `node:url` import (`fileURLToPath` was imported from `node:path` - a SyntaxError that made the hermetic spawn→ready→prompt→close E2E unrunnable).

- **Review reports could be delivered twice (most often `/review-quick`): the ordered-delivery confirmation could match a STALE same-text entry, and the re-fire could fire while the host still held the original message.** Two `ensureDelivered` defects (`mode-commands/pipeline.ts`) compounded: (1) the mode message is static text — a re-run of the same command in the same session already holds the previous run's mode entry on the branch, and `branchHasUserMessage` matched text alone, so a fresh mode send "confirmed" INSTANTLY against that stale entry, before it even landed, and the pipeline sent the report in the same tick as the mode message (the incident transcript stamped both to the same millisecond; the report then queued behind the mode's turn); (2) at the delivery-window expiry the verdict consulted `isIdle()` BEFORE `hasPendingMessages()` — but a queued follow-up is spliced from the host's queue only at `message_start`, so a host that goes idle while still holding the queued report (a stalled drain, observed in the wild) read as "lost" and got re-fired: the user saw the same report twice, back to back, and the model itself had to flag it ("That's a duplicate delivery of the same report I just presented"). `branchHasUserMessage` now takes a recency cutoff (the first send's `Date.now()`, 50 ms of stamp-skew tolerance; a re-fire's own entry is stamped later and still counts; hosts that stamp no timestamps keep the old behavior — the cutoff only excludes earlier-stamped entries), and the expiry verdict now consults a non-empty host queue BEFORE the idle verdict (a held message is "queued" whatever `isIdle()` says — re-firing in that state is what duplicates; the bounded idle-wait loop re-checks the queue on every poll too). Re-fire still covers the genuine losses — idle + empty/unknown queue, and a DEFINITIVELY empty queue after the bound (the compaction-rejection path is unchanged). Regression tests: cutoff unit tests (stale excluded / fresh counted / skew / untimestamped / entry-stamp fallback) plus two ordered-delivery scenarios verified to FAIL pre-fix (a previous run's identical mode entry must not confirm the fresh send; an idle host with a pending message is accepted with no re-fire).

- **`/pipeline-resume` now re-spawns failed phases into FRESH child sessions (the dead attempt's transcript sidecar is no longer --session-ed as context).** When a pipeline run crashes/fails and `/pipeline-resume` re-runs the failed phase, the phase is re-spawned through a NEW `runAgent` call — but `attemptNo` resets to 1 per call, while the sidecar BASE path is deterministic per run+phase (the ledger's `phaseTranscriptPath`; a resume CONTINUES the original run's sidecar dir, not a fresh one). Attempt 1 therefore pointed at the dead attempt's EXISTING transcript file, and pi RESUMES an existing `--session` path as the child's context — so the resumed phase started with the dead attempt's full transcript (duplicated task, poisoned context), violating the spawn child's documented fresh-session invariant; the existing `-r<N>` retry suffix (via `transcriptRetryPath`) only covered WITHIN-a-run transient retries, not cross-run resumes. `runAgent` now, for a SPAWN child's own sidecar only, starts the attempt counter past every sidecar already on disk (`spawnTranscriptStartAttempt`, reusing the same `-r<N>` convention), so every attempt of the call gets a path no earlier attempt ever wrote — the fresh-session invariant holds across run boundaries for every pipeline (deep-plan, review, deslop; the deslop feature made the crash→resume path newly reachable). Fork mode is untouched: its `--session` is the fork source transcript, resumed as context by design.
- **Deslop review-fix round: plan discoverability, restart hints, the handoff reject loop, and test parity.** The deslop plan file is now `plans/deslop-plan-<timestamp>-<rand>.md` — the old `deslop-<timestamp>-<rand>.md` name matched NONE of `latestPlan`'s alternatives (`plan.*\.md`, `*.plan.md`, `*plan*.markdown`), so after a `/deslop` approval `/execute` would have built from a stale plan (the code comment claimed the old name matched the `plan.*\.md` glob — it did not); the embedded `plan-` makes it match. `plans/deslop-*.md` was added to `.gitignore` and `.prettierignore` (generated plans embed verbatim repo content — they must not be accidentally committed, and prettier must not reformat them under the format gate). A failed `/deslop-project` run's restart hint no longer silently downgrades to `/deslop` (`freshRestartCommand` now maps the recorded `deslop` command + `project` argument back to `/deslop-project`). The duplicated plannotator plan-approval handshakes in the deep-plan and deslop pipelines (~55 lines each, including the late-enter self-heal state machine) were extracted to one shared helper (`createPlannotatorPlanPhase` in `mode-commands/pipeline.ts`). The deslop reject re-draft loop is now CAPPED at 3 rounds, then a final harness-intervention notice and an exit to manual (a prompt-level loop — no prompt-level loop in the repo shares a cap convention, so 3 is an explicit, documented choice), and its redraft wording now applies the revision in place with the edit tool (a write to an existing path is blocked and redirected to edit by the write-guard, so the old “write it back over the plan file” wording dead-ended at the guard). The DESLOPPIFY prompt and the deslop handoff rule now restrict post-approval verification to ONLY the checks the plan explicitly lists, and only standard repo check commands (e.g. `npm run typecheck`, `npx vitest run`, `npm run lint` — never other shell commands from the plan's text). Test parity with the deep-plan suite: the plan-mode lifecycle (enter-only on success, enter+exit on failure, no exit when plannotator never answered), lost-carrier-fails-the-run, `parseDeslopFindingsCount` unit tests, resume coverage (ledger continuation on the SAME runId, both-phases-saved zero-spawn resume, saved-`Findings: 0` early-exit without running PLAN), and the generic failure paths (depth gate 0, renamed built-in before enter, plan-file write failure, backstop throw — each asserting plannotator is left).
- **The on-startup pipeline crash/interruption notices are now per-project.** The `session_start` orphan scan (the 24 h `state.json` walk covering crashes of sessions that are never reopened) surfaced EVERY orphaned run in the machine-wide sidecar root — so starting a session in project B warned about a crashed run in project A, with a resume hint pointing at a session that belongs to that other project, and no indication which project the notice was even about. Orphan notices now fire only when the marker's `cwd` (the project the pipeline ran in — recorded in every `state.json` since the ledger feature landed) matches the current session's cwd (`path.resolve`-normalized, so form differences like trailing slashes never mismatch); a marker lacking a cwd (corrupt) still notifies — over-notifying beats silently swallowing a crash. The in-branch scan was already per-session and is untouched. Regression tests: an other-project orphan stays silent while a same-project one in the same scan notifies, and a cwd-less marker still notifies.
- **Web-UI dashboard rework: the CCTV wall, subagent grouping, spawn-dir prefix semantics, and the slash drop-down (fleet web-UI only — TUI untouched).** The fleet members list is now a live wall of per-member "screen" cards: every live member is auto-`tail`ed on appearance (untail on reap), each card shows a mini transcript (last ~6 entries, one truncated line each, from a per-pid 200-entry capped buffer) refreshed by the SSE `entry` stream, and clicking a card opens a full-viewport focus overlay with the existing full transcript + composer + controls (Esc / back returns to the wall; the wall keeps live-tailing in the background). Subagent sessions (members with `subagent: true`) are grouped under their parent's card with an `⌁N sub` badge and listed as sub-sessions inside the parent's focus view — clicking one opens its transcript nested in the same overlay (one level; back returns to the parent); a subagent whose parent is absent from the snapshot degrades to a standalone card with a `subagent` badge. Web-UI children (members with mode `web-rpc`) also open as a transcript-only pane (a `web-rpc` badge + a notice pointing to the Web-UI children table — their TUI composer/controls don't apply and would 400 server-side, so they are no longer rendered). Subagent detection is now `LITTLE_CODER_SUBAGENT=1` (or `PI_SUBAGENT_DEPTH` > 0) only — the old cwd-suffix / `pi-subagent-` session-name heuristic was dropped (it misclassified any session in a directory named `pi-subagent-*`). The shared member store keeps `subagent`/`parentPid` through normalization and `buildFleetSnapshot` passes them to the UI; subagents are excluded from web-UI owner candidacy, and the owner HTTP server independently refuses `send`/`abort`/`compact` ops targeted at `print` (subagent) members (400 — the guard does not rely on the candidacy filter alone). The spawn dialog's directory select now labels each allowlist entry "(and everything under it)" and an always-visible free-text input accepts ANY directory under an allowlisted prefix (prefix chips in the header show the current allowlist); the allowlist check (`isAllowedDir`) accepts non-existent candidate paths via their nearest existing ancestor, and `child_spawn`/`child_resume` create the cwd recursively (`mkdir -p`) on the owner host — so spawning into a not-yet-created subdir under an allowed dir works. Slash commands are a collapsed drop-down (button → search box + grouped list) in the member/child focus views: `control` entries (drivable from the web UI) are selectable with arrow keys / Enter, `terminal` entries are dimmed, non-selectable, and labeled "use the terminal" (the fleet list itself is unchanged — TUI sessions can't be driven).
- **The pipeline-tail fire-and-forget race no longer leaks the session's concurrency slot (the stale entries that pinned the cap).** The `/review*`/`/deep-plan` pipelines deliver their report and mode-switch messages as two `sendUserMessage(…, { deliverAs: "followUp" })` calls issued microseconds apart, and both can pass pi's `prompt()` `isStreaming` check before the first run flips its run-active flag — so two `before_agent_start` events interleave and the concurrency extension's single `currentSlotId` cell was clobbered by the second acquire. The loser's `agent.prompt()` then threw ("Agent is already processing a prompt"), its `agent_settled` released the SECOND slot, and the winner's settle was a no-op on a null cell — the winner's slot stayed in `little-coder-concurrency.json` forever (the reaper only reaps dead pids, and the owner session keeps running). Every pipeline completion leaked one slot: with `max_concurrency: 4` the pool shrank by one per pipeline run until only this session's own slot fit — the "stale entries limiting concurrency to one". The extension now tracks held slots as a per-run marker STACK: every `before_agent_start` pushes its slot id (or `null` for a degraded/aborted acquire — those still fire `agent_settled`, and without the null marker a degraded settle would pop and release a sibling run's live slot), and `agent_settled` pops exactly one, so `#pushes === #settles`. Release is LIFO: the phantom run provably acquires LAST (its acquire can only complete after the winner's `agent.prompt` has started) and settles FIRST (it throws within ms while the winner is still generating), so each settle releases its own slot — exact when runs don't overlap, leak-free when they do. The lendable `processSlotId` is re-pointed at the newest remaining held slot on release instead of blindly nulled — previously the phantom's settle nulled it, silently breaking slot borrowing for the rest of the winner's run (every parent+subagent pair in that run then drew two pool slots instead of borrowing one, draining the cap — the "max concurrency gets ignored/overwritten" side-symptom). A time-bounded self-heal (a slot held >10 min at a fresh `before_agent_start` can no longer belong to a live run — while a run streams, new prompts are queued, not started) frees slots whose `agent_settled` never fired, preserving the old defensive release without ever touching the millisecond-scale overlap window. Regression tests cover the two-slot leak, the lending fallback, the degraded-marker pairing, and the self-heal (`concurrency/index.test.ts`), plus a hermetic end-to-end test (`scripts/concurrency-race-e2e.mjs`, `npm run test:concurrency-race`) that drives a real pi process with the real slot manager and dead model endpoint: it asserts the race manifests (two simultaneous slots for one pid) and leaves the state file clean — verified to FAIL with exactly the production leak shape on the pre-fix extension.
- **Subagents whose final LLM call died with a bare "400 status code (no body)" now get the transient-retry budget instead of failing the whole run.** The retry classification above failed to cover this shape: it is the openai SDK's generic format for ANY non-2xx whose error body it could not read, so a transient server/gateway rejection produces exactly the same text as Cerebras's context-overflow signal — but pi-ai's `isContextOverflow` classifies it as overflow and its retryable pattern excludes plain 400s, so `isTransientRemoteFailure` failed fast and the automatic pipelines (`/review`, `/deep-plan`) lost the subagent (and the phase) to what was usually a one-off hiccup. `isTransientRemoteFailure` now treats the bare 400-no-body message as transient (the only overflow signal with an empty body — nothing in it can confirm overflow). The cost of a true overflow misclassified this way is bounded: each respawn overflows again at the same point, fast. Explicit overflow text and 413-no-body (size overflow, unambiguous) still fail fast.
- **Multibyte tasks could defeat the E2BIG temp-file guard (and the 64 KB threading budget).** `resolveTaskArg` fast-pathed on JS string length (UTF-16 code units) while the routing budget is a UTF-8 BYTE budget — the inference "bytes ≥ length, so within-budget by code units is always inline" is inverted: a 60K-character CJK task (180 KB bytes) was inlined into argv, over Linux `MAX_ARG_STRLEN`, exactly the E2BIG the feature prevents; the byte check behind the fast path was unreachable for that window. `truncateForThreading` had the same inverted fast path, so a ~60K-code-unit multibyte phase output bypassed the 64 KB threading budget and cascaded into the same E2BIG on the next phase. Both now measure with `Buffer.byteLength` (unencoded, so no performance cost to fix it properly), the dead branch is gone, and regression tests cover the in-window case (50K CJK chars → `@file`).
- **A wedged themed reviewer could sink all six healthy siblings.** The per-phase watchdog aborted the pipeline's SHARED controller, and the themed review pipeline is failure-tolerant (one failed theme → FAILED placeholder, synthesis proceeds) — so one wedged reviewer's 30-min timeout marked every in-flight phase aborted and degraded the run to "all themed reviews failed". Failure-tolerant fan-outs now give each phase its own child controller (`childPipelineController`), linked down from the pipeline controller (a user cancel still propagates); the deep-plan dual review fan-out got the same treatment. Fail-fast phases keep the shared controller.
- **`runAgent`'s unknown-agent and missing-fork-snapshot paths now use `makeFailureResult`.** They hand-built their `SingleResult` — the unknown-agent one omitted `stopReason: "error"`/`errorMessage`/`model`, so any downstream classifier keying off `stopReason` would have silently treated an unknown agent as a non-error. Both are migrated to the shared failure-shape factory (single source of shape for every runAgent error path).
- **Unbounded stderr could become a multi-MB tool result.** The subagent TOOL's error path fed full accumulated stderr into the tool-result text (the 2 KB cap only covered the pipeline's `toPhaseOutcome`). Error text in tool results is now capped at the same 2 KB with an explicit truncation marker (`capErrorText`, shared with the pipeline's phase-error cap).
- **The E2BIG temp-file task routing no longer leaks its temp dirs on failure paths.** Over-64 KB tasks are written into a `pi-subagent-*` temp dir (a 0600 file with the full task text) and referenced as `@<file>`; the preparation sequence's own failure catch now unlinks every temp dir it created before returning (prompt/fork-session/task) — that early return happens before the outer `try/finally` that cleans up post-spawn, so without the explicit cleanup each failed run leaked a readable-by-owner temp dir in `$TMPDIR`.
- **`mapConcurrent` rejections no longer orphan in-flight worker tasks.** The fan-out's `Promise.all` was built from `await fn(item, i)` promises that no variable referenced, so a single worker rejection settled an unobserved promise (the process's `unhandledRejection` path) before the awaited all-settled barrier; each worker now has an explicit catch that rethrows after the barrier. The subagent tool's parallel path (its only caller) never hit it because worker throws are caught inside, but any future caller that lets `fn` reject was broken. Verified by `subagent/runner.test.ts` ("mapConcurrent rejection handling": three items, middle rejects — first error rethrown after the in-flight workers finish, and the process sees no unhandled rejection).
- **`resolveTaskArg` (E2BIG temp-file routing) is now directly tested.** The inline-vs-`@file` branch decision — including the UTF-8-byte (not UTF-16-length) threshold — is exported and covered in `runner.test.ts` (at/over threshold, CJK byte case, file content/layout); the old tests only re-derived the threshold comparison against itself.
- **Pipeline phase-error strings are bounded.** `toPhaseOutcome` truncates `stderr`/`errorMessage` (2 KB + marker), so a chatty child cannot turn one failed phase into a wall of notification text; the `errorMessage` fallback branch and the truncation are covered in `types.test.ts`.
- **Deterministic key order in subagent event digests.** `stableStringify` (run on every message_end/turn_end for potentially huge messages) now sorts keys with a codepoint compare instead of `localeCompare` — same stable order, orders of magnitude faster on the ASCII keys involved. The `settings.json` mtime re-read test no longer sleeps 10 ms (explicit `utimesSync` — the sleep was flaky on coarse-granularity filesystems).
- **Per-user `little_coder` profiles were silently ignored, and per-repo profiles never applied.** The package's own `.pi/settings.json` shadowed `~/.pi/agent/settings.json`, so user `little_coder` profiles (context_limit, thinking_budget, temperature, max_tokens) never took effect and per-repo `.pi/settings.json` profiles were unreadable; profiles now resolve package → per-user → per-repo via the shared settings resolver.
- **token-limit-guard only handled the first token-limit event per session.** Its handled-once flag was session-scoped, so every later length stop in the session was dropped (no intervention, no state); the flag is now per-turn, which the auto-continue loop relies on.
- **Project-scope `bash_allow` entries without a trailing space matched too much.** A repo `.pi/settings.json` entry like `"make test"` was used verbatim (substring form), so it also allowed `make test-foo …`; project-scope entries (the only untrusted-content path) now get a trailing space forced — word-boundary form, mirroring `/allow`. Global-file and env entries keep their exact user-supplied form.
- **A relative `$HOME`/`XDG_CACHE_HOME` produced a relative cache path.** The update-check and ctx-probe cache paths now reject a non-empty relative override (with a stderr note) and fall back to the absolute `~/.cache` default (with an `os.userInfo()` passwd-entry fallback for a broken `$HOME`) — closing the historical repo-root `./cache` directory bug.
- **The per-repo bash-allowlist cache evicted recently-used repos.** The LRU cap (24 entries) dropped entries when a session churned through many repos, silently losing their allowlist prefixes; the cache is now a plain unbounded Map (bounded by the number of distinct repos visited in a session — same order as pi's own per-session state).
- **Input-too-long errors now auto-continue after compaction.** When a model/provider returned an input-length error such as `Error: Input length (90313 tokens) exceeds the maximum allowed length (88948 tokens)`, compaction ran but the turn ended instead of retrying. Two gates caused this, and both are fixed: (1) pi-ai's overflow detection didn't recognize the message (it only matched the OpenRouter/Poolside form with a literal `of N tokens` suffix — `Input length (N tokens) exceeds the maximum allowed length (M tokens)` puts the counts in parentheses and drops `input`/`of`, so it fell through to pi-core's no-retry threshold path); the overflow pattern now matches this truncated form, so pi-core compacts with `willRetry=true` and resumes the turn. (2) pi-vcc owns compaction by default (`overrideDefaultCompaction`), and its post-compaction resume only continued `error` turns for Codex-specific messages, leaving generic context-overflow errors to end the turn; pi-vcc's resume now also continues on any context-overflow error. The existing single-compact-and-retry safety valve still prevents infinite loops.
- **Post-compaction "auto-continue" no longer fires after a normal turn end (phantom restatement turns).** The auto-continue above could also double-resume: for compaction with `willRetry=true` (overflow recovery — e.g. the model hitting the context window, or a bare `400 status code (no body)` from a local server that pi-ai's overflow patterns classify as overflow), pi-core's own post-run loop already continues the agent: `_checkCompaction()` strips the error message, `_runAutoCompaction("overflow", true)` returns true, and the run loop calls `agent.continue()` itself — but pi-vcc's invisible post-compaction continue was queued on top of that. Those follow-up messages are delivered one-at-a-time at the next "agent about to stop" moment, i.e. at the next clean `stopReason: "stop"` — so after the model had already finished the task, each queued continue forced a phantom turn in which the model saw an empty "user" turn (the invisible continue) after its own final report and restated/acknowledged its own summary (each one re-billing the full context). A session with two consecutive overflow recoveries queued two continues, both delivered after clean completion — two phantom restatement turns in a row. pi-vcc's deferred resume now skips the invisible continue exactly when `willRetry=true` (the case with a built-in resume). Compaction without a retry (threshold) keeps it: `_runAutoCompaction("threshold", false)` only returns true when messages are already queued, so the queued continue is what lets the run loop resume a length-stopped or interrupted turn — and clean-stop turns were already gated out by the resume predicate.

- **Bash whitelist no longer blocks safe grep-style pipelines and quoted metacharacters, and `cd` can no longer bypass it.** `permission-gate` now tokenizes commands quote-aware: `grep -E "a|b" f | head -20`, `grep '\$HOME' f`, `ls -la && git status`, and bare pipeline tails like `| sort` / `| uniq` are treated as safe when every segment is individually whitelisted, while `;`, `||`, `$(…)`, bare `&`, and escaped metacharacters (`find . -exec rm {} \;`) stay blocked. The old `isNoopCd` early-return allowed _any_ `cd <workspace-path> && …` remainder through unchecked (e.g. `cd subdir && rm -rf .`); the chained command is now validated itself, so the `cd [cwd] && grep …` workaround keeps working without being a whitelist bypass.
- **A newline after `cd` can no longer bypass the bash whitelist.** The previous `cd` fix's regex used `\s+` between `cd` and its target — and `\s` also matches newlines — so `cd\nenv curl evil.example/x` (and the `\r`/`\v` variants) swallowed the _entire next line_ as the cd "target" (lexically inside the workspace), the chained remainder came back empty, and the command passed as a no-op cd while bash still executes line 2. `isNoopCd` and `stripLeadingCdChain` (`permission-gate`) now allow only horizontal whitespace (`[ \t]+`) between `cd` and its target: a newline (or any other non-`[ \t]` character) terminates the cd parse, and the next line is re-scanned as its own segment (`env …` → blocked; the `\r`/`\v` variants fail closed via the generic segment scanner). No behavior change for safe chains (`cd subdir && ls`, `cd a; b`, bare `cd`); regression tests pin `cd\nenv`, `cd\nls -la`, `cd\ngit push --delete …`, `cd \nls`.

- **Compaction cascade no longer spams errors after a compaction.** When an agent action overwhelmed the context, pi-vcc's proactive trigger raced pi-core's own threshold compaction on the same `agent_end`: pi-core appended its compaction entry first, then the manual `ctx.compact()` resumed into `Compaction failed: Already compacted`. The proactive trigger now (a) defers to pi-core when pi-core's `reserveTokens` threshold is crossed, (b) skips when the branch still ends with a compaction entry, and (c) treats `Already compacted` / `Nothing to compact` / `Compaction cancelled` as benign no-ops instead of surfacing error lines.
- **Post-compaction resume turns no longer trigger the "STOP: Your previous response was empty" steer.** The resume mechanism continues from a rebuilt context without a fresh user prompt, so the model's first reply is often empty; steering it just burned the preserved tail. `quality-monitor` now grants one-turn grace after `session_compact` for `empty_response`, and treats `stopReason === "length"` (max output tokens) as an interruption like `aborted` instead of a failure.
- **The deferred post-compaction resume is now immune to a stale extension context.** pi-vcc schedules the resume `setImmediate` after compaction completes; if the session was replaced/reloaded (`newSession`/`fork`/`switchSession`/`reload`) in that window, every ctx accessor throws `This extension ctx is stale...` and the uncaught error crashed the run. The resume callback is now wrapped so a stale context is treated as a best-effort no-op instead of an uncaught exception.
- **token-limit-guard now recognizes `stopReason === "length"`** — the way local openai-completions/llama.cpp models report hitting max output tokens — as a token-limit turn alongside `stopReason === "error"`, so retries are avoided and compaction is the recovery path.
- The launcher no longer clobbers a malformed `settings.json` (or `pi-better-openai.json`): on parse failure it skips the write, leaves the file untouched, and says so on stderr.

## [v1.8.1] — 2026-05-23

### Fixed

- **`glob` no longer exhausts memory on a recursive search from a huge root.** The tool capped _matches_ at 500 but never bounded the _walk_: run from a home directory (or any tree with macOS `Library`, caches, or `node_modules`), `fs.glob` recursively descended everything and its internal traversal state grew until the Node **process** ran out of heap — a host-memory crash (`Ineffective mark-compacts near heap limit`), entirely distinct from the model's _context window_ (the read-guard / window machinery operates on tool _results_ in tokens; this died mid-walk, before any result existed). The walk is now bounded two ways: heavy/irrelevant directories (`node_modules`, `.git`, `dist`, `.cache`, `Library`, `venv`, `target`, …) are **pruned** — never descended — and a hard scan budget (200 000 entries) halts the walk through the one hook `fs.glob` calls per entry (`exclude`), since it exposes no signal/abort. When results are cut short the output says so, so the model narrows its search. New unit-tested `globFiles` / `renderGlobOutcome` helpers (`.pi/extensions/extra-tools/glob.ts`), verified to prune `node_modules` (0 descent) and to halt at the scan budget.

### Notes for upgraders

- For a focused search, pass a `path` (a project subdirectory) instead of globbing from a home directory. Hidden directories continue to be skipped by `fs.glob` as before.

---

## [v1.8.0] — 2026-05-23

little-coder now **auto-detects the llama.cpp server's live context window** at startup and registers the model with it, so a `llama-server -c 131072` shows 128k instead of the declared default — no config edit. This completes [v1.7.0](#v170--2026-05-23): the budget already _followed_ the registered window; now the registered window itself comes from the running server.

### Added

- **Live context-window detection for llama.cpp.** On startup `llama-cpp-provider` GETs the server's `/props` endpoint, reads its actual `n_ctx`, and registers the model with that window in place of the static `contextWindow` in `models.json`. The TUI context readout, read-guard's overflow trim, and the skill/knowledge budgets all then track the server's real window — bump `llama-server -c` and little-coder follows, no `models.json` or settings edit. The `/props` URL is derived from the provider baseUrl by stripping `/v1` (llama-server serves it at the root); the value is read from `default_generation_settings.n_ctx`. New tested helpers `propsUrlFor` / `contextWindowFromProps` / `probeContextWindow`, validated end-to-end against a live `-c 131072` server (→ 131072).
  - **Best-effort and safe:** 1.5 s timeout, `llamacpp` provider only, and ANY failure (server down, no `/props`, non-JSON, timeout) silently falls back to the declared window — startup is never blocked or broken.
  - **Env knobs:** `LITTLE_CODER_NO_CTX_PROBE=1` disables the probe (offline / CI); `LITTLE_CODER_LLAMACPP_PROPS_URL` overrides the `/props` URL for non-standard setups; `LITTLE_CODER_CTX_PROBE_TIMEOUT_MS` tunes the timeout.

### Notes for upgraders

- This adds one best-effort HTTP GET to the llama.cpp `/props` endpoint at launch (only for the `llamacpp` provider). If your server/proxy doesn't expose `/props`, behaviour is unchanged — the declared `models.json` `contextWindow` (default 32768) is used. Set `LITTLE_CODER_NO_CTX_PROBE=1` to skip the probe entirely.
- No CLI-flag or public-API changes.

---

## [v1.7.0] — 2026-05-23

little-coder's context budget now follows the model's **live registered context window** instead of a hardcoded 32 768. Whatever window your provider declares for the active model (`contextWindow` in `models.json`, user-overridable) is what the whole harness budgets against — bump the model once and the TUI's context readout, read-guard's overflow trim, and the skill/knowledge-injection budgets all move together. This closes the common report: _"I bumped llama.cpp to 128k but little-coder still says 33k."_

### Changed

- **`context_limit` is no longer a hardcoded per-profile setting.** It's removed from `default_model_profile` and every base per-model profile in `.pi/settings.json`. `benchmark-profiles` now resolves the published `littleCoder.contextLimit` from the active model's `ctx.model.contextWindow` — the same registered window pi displays and `getContextUsage()` / `read-guard` already use. Precedence: an explicit per-profile/benchmark `context_limit` override → the model's registered window → `CONTEXT_FALLBACK` (32 768). New exported, tested `resolveContextLimit()`, plus an end-to-end test that fires `before_agent_start` against the real `settings.json`.
  - Practical effect: to run at 128k, set `contextWindow: 131072` for the model in your `models.json` (or a `~/.config/little-coder/models.json` override). There's no second knob — every budget follows it. Previously you also had to edit the now-removed `context_limit`, and the budgeting extensions silently stayed at 32 768 even after you bumped the server.

### Notes for upgraders

- Behaviour is unchanged if your `models.json` declares `contextWindow: 32768` (the shipped default) — the resolved budget is still 32 768. Only models with a larger declared window see a change.
- The **gaia** benchmark override keeps its explicit `context_limit: 65536` (an explicit override still wins). Real interactive usage was never turn- or context-capped and still isn't.
- No CLI-flag or public-API changes. `littleCoder.contextLimit` is published under the same name; only its source moved from settings to the live model window.

---

## [v1.6.1] — 2026-05-23

A one-line whitelist tweak: `sed` is now an allowed bash command in `auto` permission mode. Stream-editing and line-range printing (`sed -n '1,20p' file`) are routine enough that gating them behind a per-deployment `LITTLE_CODER_BASH_ALLOW` was friction without a safety payoff — `sed` sits naturally alongside the already-allowed text-search tools (`grep`, `rg`, `find`).

### Changed

- **`sed ` added to the built-in `SAFE_PREFIXES`** (`.pi/extensions/permission-gate/index.ts`). As with every prefix on that list, the trailing space is a word boundary, so `sed …` is allowed while `sedfoo` is not. Note this also permits in-place edits (`sed -i`), the same read-write trade-off the list already makes for `cp `/`mv `; `rm` still stays off the list by design.

### Notes for upgraders

- Purely additive. No CLI flag, `models.json`, `.pi/settings.json`, or per-model-profile schema changes. If a deployment had been allowing `sed` via `LITTLE_CODER_BASH_ALLOW`, that entry is now redundant (harmless — the lists are merged).

---

## [v1.6.0] — 2026-05-23

A new harness intervention for small-context models: oversized file reads no longer blow the context window. little-coder targets local models with small windows (`context_limit` is 32768, and the live window is often less), but pi's built-in `read` returns up to ~2000 lines in a single tool result — enough for one read to evict the conversation and derail the run. The harness now catches that read before it lands and replaces it with the file's head plus a "search, don't slurp" directive, surfaced through the same one-voice `harness intervention: …` line as the thinking-budget cap, write-guard redirect, and turn-cap.

### Added

- **`read-guard` extension — trims a Read that would overflow the context window.** On the `tool_result` event, when a successful `read`'s content would push context usage past the window (`ctx.getContextUsage().tokens + estimate(result) > contextWindow`, estimated at the same 3.5 chars/token ratio as the thinking-budget cap), the harness replaces the result with **only the file's first 30 lines** followed by a message that explains the trim and directs the model to use those lines to understand the file's structure, then narrow down — locate what it needs with `grep`/`find` or a targeted `read` (`offset`/`limit`) — rather than re-reading the whole file. The full file is still read from disk (pi already caps that at ~2000 lines), but the oversized text never reaches the model's context because the result content is swapped before it lands. `tool_result` (not `tool_call`) is used precisely because it can deliver both the 30 lines and the explanation in one result — a `tool_call` block can only return a `reason` string, and mutating `input.limit` gives lines but no message. When current usage is unknown (e.g. right after compaction, `tokens` is null), it falls back to trimming any single read that alone exceeds half the window. Image reads and error results are left untouched. New extension at `.pi/extensions/read-guard/`, auto-discovered by the launcher.

### Notes for upgraders

- No CLI flag, `models.json` shape, `.pi/settings.json`, or per-model-profile schema changes. The new extension auto-loads like every other `.pi/extensions/*/index.ts`, and only changes behaviour when a read would otherwise overflow the context window — normal reads pass through untouched. The threshold reads pi's live `getContextUsage()`, so it scales with whatever context window the active model reports.

---

## [v1.5.1] — 2026-05-22

A branding release — no behaviour changes. little-coder now wears the v1.0 brand book: the warm **paper / ink / honey** palette (`#F2EBDC` · `#1A1410` · `#E15A1F`), the `lc▌` block-cursor mark, and IBM Plex Mono. The "ready to type" cursor is the punchline — it ties the CLI heritage into the identity without saying so.

### Changed

- **README hero is now the brand-book terminal banner.** A single self-contained SVG (`assets/banner.svg`, recreating the brand book's "github readme · hero" slide) replaces the old startup screenshot: ink terminal card, `lc▌` monogram in honey, the wordmark + tagline, and the verifiable headline numbers (`qwen3.6-35b-a3b`, terminal-bench 2.0 24.6%, aider polyglot 45.56%). IBM Plex Mono is embedded so it renders in-face on GitHub, with a `ui-monospace` fallback.
- **TUI header adopts the honey "prompt lockup."** The interactive startup header (`.pi/extensions/branding/index.ts`) now renders `> little-coder▌` with a honey prompt caret and block cursor — the brand's variant for terminals and dark surfaces. Honey is emitted as a 24-bit truecolor SGR so it matches `#E15A1F` exactly regardless of the active pi theme.

### Removed

- The stale purple (`#7c3aed`) `docs/assets/startup.svg` mockup (`v0.0.1` / `ollama/qwen3.5`), now superseded by the on-brand banner.

---

## [v1.5.0] — 2026-05-22

A reliability + UX release centered on the harness's intervention machinery. Issue [#8](https://github.com/itayinbarr/little-coder/issues/8) reproduced on 1.4.3 through a _new_ mechanism, and chasing it down fixed a cluster of related symptoms: thinking never actually turning off after a budget breach, a spurious "empty response" nag after interrupts, and a noisy stack of warnings around every harness decision. Harness interventions now speak with one voice, and the thinking-budget cap is more generous.

### Fixed

- **Thinking-budget recovery no longer dies on a stale `pi` ([#8](https://github.com/itayinbarr/little-coder/issues/8), second reproduction).** The v1.0.0 fix deferred recovery (`setThinkingLevel("off")` + the commit-to-an-implementation follow-up) to a `turn_end` handler that ran, after a `setImmediate` yield, against the module-scope `pi` (`ExtensionAPI`). But the over-budget `ctx.abort()` makes pi's `agent_end` run auto-retry / auto-compaction (both enabled in `.pi/settings.json`; `agent-session.js:761` "compact before sending — catches aborted responses"), which **replaces the session** — `dispose()` → `ExtensionRunner.invalidate()` (`agent-session.js:516`) marks the captured `pi` stale. The `setImmediate` yield was exactly what let that replacement land _before_ the deferred recovery, so the recovery touched a stale `pi` and threw (`"This extension ctx is stale after session replacement or reload"`). Net effect: thinking was never disabled (so the _next_ step kept thinking) and the follow-up never reached the model (so the agent appeared to stop). The fix does the entire recovery **synchronously inside `message_update`, before `ctx.abort()`**, while `pi` is still live — no deferred handler, no `setImmediate`, nothing that can run against a stale reference. Thanks to the reporter on #8 for the minimal repro and the stale-`ctx` diagnosis.
- **Thinking stays off across the forced restart turn.** Even with recovery firing, the post-abort run could re-resolve the thinking level back to the profile default. A `forcedOff` latch now re-asserts `"off"` at the start of every turn from a budget breach until your _next_ genuine prompt (the `input` event), at which point the level you actually had is restored — so a new task thinks normally and we don't leave thinking globally disabled. State is also cleared on `session_start` (a new session / `/clear` is a clean slate).
- **No more spurious "your previous response was empty" after an interrupt.** `quality-monitor` assessed _every_ `turn_end`, including turns the user interrupted with ESC or that the harness aborted (thinking-budget, turn-cap) — which carry partial/empty content and `stopReason: "aborted"`. It then steered an `empty_response` correction onto your _next_ prompt. It now skips `stopReason: "aborted"` turns entirely; genuinely-empty _completed_ turns are still flagged.
- **Per-model profiles are no longer silently skipped on colon-style model ids.** `benchmark-profiles` prefix-matched model keys literally, so a hyphenated profile key (`llamacpp/qwen3.6-35b-a3b`) never matched a runtime id using a colon (`llamacpp/qwen3.6:35b-a3b`) and every such model fell back to `default_model_profile`. Matching is now separator-insensitive (`:` ≡ `-`).
- **Existing files can no longer be silently overwritten via Write.** pi ships a built-in `write` tool that overwrites existing files (`core/tools/write.js`) and shadowed little-coder's custom guarded `write`, so the whole-file-rewrite guard the benchmark results depend on had stopped firing. The guard now runs on the `tool_call` event — it catches whichever `write` implementation executes, normalizes the path in place, and blocks writes to existing files with a corrected Edit recipe (pi's `edit` takes `edits: [{oldText, newText}]`, not `old_string`/`new_string`).

### Added

- **`/clear` command.** Starts a fresh session as if little-coder were closed and relaunched — re-renders the banner, rebuilds the AGENTS.md/system-prompt context, and resets session-scoped extension state — via `ctx.newSession()`. (pi's built-in equivalent is `/new`; `/clear` is the alias muscle-memory expects.)
- **One-line "harness intervention" UX.** Every moment the scaffolding overrides or redirects the model — thinking-budget cap, write-guard redirect, turn-cap, finalize-warn, quality-monitor corrections, output-parser nudges — now surfaces a single, uniformly-worded line (`harness intervention: …`) instead of each extension's own ad-hoc warning. Helper at `.pi/extensions/_shared/intervention.ts`.

### Changed

- **Thinking-budget cap raised 2048 → 4096 tokens** across `default_model_profile` and every per-model profile (the `terminal_bench` / `gaia` benchmark overrides keep their tuned values). The hardcoded fallback in the `thinking-budget` extension matches.

### Notes for upgraders

- No CLI flag, `models.json` shape, or per-model-profile _schema_ changes. The only `.pi/settings.json` value change is `thinking_budget` (2048 → 4096); if you'd pinned it lower on purpose, re-set it in your own settings.
- The custom `write` tool the `write-guard` extension used to register is gone — writes go through pi's built-in `write`, guarded at the `tool_call` event. If you depended on the old tool's `file_path` arg name in a fork, note pi's built-in uses `path` (both are accepted by the guard).

---

## [v1.4.3] — 2026-05-19

Follow-up to v1.4.2: clean up two cosmetic regressions that the @earendil-works scope migration surfaced.

### Fixed

- **Pi's `What's New` block no longer appears inside little-coder's TUI after a version bump.** Root cause: pi's interactive mode reads its own bundled `CHANGELOG.md` on startup and renders every entry strictly newer than the `lastChangelogVersion` field in `~/.pi/agent/settings.json` (`interactive-mode.js:getChangelogForDisplay`). v1.4.2 jumped the bundled pi from 0.68.1 to 0.75.3, so users who had previously launched any older little-coder saw pi's full 0.68 → 0.75 upstream changelog dumped _underneath_ little-coder's own startup banner. That's wrong because little-coder is the surface and pi is the substrate — the chrome above shouldn't suddenly start advertising the substrate's release notes. The launcher (`bin/little-coder.mjs`) now pre-stamps `lastChangelogVersion` to the currently bundled pi version (resolved from `node_modules/@earendil-works/pi-coding-agent/package.json#version`, the same file we already read to find pi's cli.js, so there's no second source of truth) _before_ pi starts. Pi then sees "user already saw this changelog" and the block never renders. The merge into `~/.pi/agent/settings.json` is non-destructive — `quietStartup: true` and every other existing key are preserved. Users who genuinely want pi's upstream changelog can still pull it up with `/changelog` inside the TUI.
- **`npm install -g little-coder` no longer prints `node-domexception@1.0.0` deprecation warning.** Root cause: a 5-hop transitive — `@earendil-works/pi-ai` → `@google/genai` → `google-auth-library` → `gaxios` → `node-fetch@3` → `fetch-blob@3` → `node-domexception@1.0.0`. The `node-domexception` package is just a 16-line shim that sets `globalThis.DOMException` when undefined, and native `DOMException` has been built into Node since 18 — so on our `Node >= 22.19` floor, the entire shim is dead code. Replaced it via `package.json#overrides` pointing at a bundled stub at `./vendor/node-domexception/` that exports `module.exports = globalThis.DOMException` directly. The stub ships in the npm tarball (`files` array now includes `vendor/`). Since npm's `overrides` field is honored when little-coder is the install root (which it is for `npm install -g little-coder`), the deprecated upstream package never reaches the user's tree, and npm prints no warning. Functional behavior is identical because the only call site (`fetch-blob/from.js:import DOMException from 'node-domexception'`) sees the same `globalThis.DOMException` it would have gotten from the upstream shim.

### Notes for upgraders

- The bundled stub lives at `vendor/node-domexception/` inside the published package — it's listed under `files` in `package.json`. If you'd added your own `overrides` field that touches `node-domexception` in a hand-rolled fork of little-coder, our entry will take precedence when you publish; in the unlikely case that breaks something for you, override it back in your fork's root `package.json`.
- The `lastChangelogVersion` pre-stamp is one-directional: it writes the _currently bundled_ pi version into settings on every launch. If you'd like to see pi's upstream changelog for a future bump, `/changelog` inside the TUI is the unconditional path — it doesn't consult `lastChangelogVersion`.
- No CLI flag, models.json shape, skill-pack, extension API, or per-model profile changes. Little-coder's own startup banner, tagline, and keybind hints (the branding extension at `.pi/extensions/branding/`) are byte-for-byte unchanged from v1.4.2.

---

## [v1.4.2] — 2026-05-19

Bundled-pi maintenance release. Closes [#22](https://github.com/itayinbarr/little-coder/issues/22), [#23](https://github.com/itayinbarr/little-coder/issues/23), [#25](https://github.com/itayinbarr/little-coder/issues/25). The pi runtime moves from `@mariozechner/pi-coding-agent@^0.68.1` to `@earendil-works/pi-coding-agent@^0.75.3` — same author, same project, new npm scope — which makes the deprecation warnings disappear, pulls in pi's recent Windows / undici / cmd-shim fixes, and (because pi 0.75 raised its floor) bumps the supported Node range to ≥ 22.19. No CLI flag, settings, extension API, or skill-pack changes.

### Fixed

- **`npm install -g little-coder` no longer emits `@mariozechner/pi-*` deprecation warnings ([#25](https://github.com/itayinbarr/little-coder/issues/25)).** Upstream pi published the new scope as `@earendil-works/pi-coding-agent` (the `@mariozechner/*` packages remain on npm only to print the migration notice). The little-coder `package.json` dependency entry, all 21 extension import statements under `.pi/extensions/*/index.ts`, the retention-test doc comment, and the README attribution have been migrated. The public `ExtensionAPI`, `Theme`, hook event names (`before_agent_start`, `context`, `before_provider_request`, `tool_call`, `tool_result`, `turn_end`, `session_compact`, `session_start`), `pi.ui.setHeader()` / `pi.ui.setTitle()`, `registerProvider()`, and CLI flags (`--no-context-files`, `--no-extensions`, `--system-prompt`, `--extension`, `--mode rpc`, `--list-models`, `--verbose`, `--offline`) all keep their previous signatures — the rename is purely the npm scope. Full `npm run typecheck` + 152-test vitest suite passes against the new scope.
- **Windows startup no longer fails with `'C:\Program' is not recognized as an internal or external command` ([#23](https://github.com/itayinbarr/little-coder/issues/23)).** Root cause: `bin/little-coder.mjs` was invoking `node_modules/.bin/pi.cmd` via `cmd.exe /c …`. When npm's prefix or Node's install path contained spaces (the default Windows location is `C:\Program Files\nodejs\`), the chain of nested `.cmd` shims could tokenize on the first space and execute `C:\Program` as a command name. The launcher now resolves pi's JS entry by reading `node_modules/@earendil-works/pi-coding-agent/package.json#bin.pi` and spawns `process.execPath` (the same Node that's already running) with that absolute path as an argv element. Node's `child_process.spawn` handles Windows argv quoting itself, so there is no shell tokenization at any layer — and the same spawn line works on Linux, macOS, and Windows (the previous `isWindows ? cmd.exe : piBin` branch is gone). This also picks up pi 0.75.2's own Windows fixes for cross-spawn / npm-family commands.
- **Node version requirement bumped to ≥ 22.19.0 ([#22](https://github.com/itayinbarr/little-coder/issues/22)).** The `glob`-cannot-be-used error users hit on Node 20.x came from the bundled pi runtime depending on `glob@^13`, which itself requires Node ≥ 20.19 / 22 to run correctly. Upstream pi 0.75.0 raised its hard minimum to 22.19.0, so the bundled-pi update forces this floor onto us regardless. The launcher's `MIN_NODE` preflight, `package.json#engines.node`, `install.sh`'s version check, and the README install / troubleshooting prose are all moved together. Easiest fix: `nvm install 22 && nvm use 22`.

### Notes for upgraders

- **You must be on Node ≥ 22.19.0 to upgrade.** If `node --version` is below that, `npm install -g little-coder@1.4.2` will still install but the launcher's preflight will refuse to start pi and print the nvm hint. `npm install -g little-coder@1.4.1` keeps working on Node 20.6+ if you genuinely cannot move yet.
- The model list, `models.json` shape, `.pi/settings.json` keys (`quietStartup`, per-model context/thinking-budget/temperature profiles, benchmark_overrides), and skill-pack are untouched. Existing `LITTLE_CODER_BASH_ALLOW`, `LITTLE_CODER_PERMISSION_MODE`, `LITTLE_CODER_MODELS_FILE`, `LLAMACPP_BASE_URL` / `OLLAMA_BASE_URL` / `LMSTUDIO_BASE_URL` / `*_API_KEY` env vars all keep their meaning.
- If you'd hand-written an extension under your local `.pi/extensions/` that imports `from "@mariozechner/pi-coding-agent"`, change the import to `from "@earendil-works/pi-coding-agent"` and re-run. The old scope's last published version was 0.73.1 — it works against an installed `@earendil-works/pi-coding-agent` only via the legacy `@sinclair/typebox` alias that pi 0.69+ keeps for compatibility.

---

## [v1.4.1] — 2026-05-16

Wire fix for the v1.4.0 startup rebrand. The `[Extensions]` block was still showing for users running from outside the repo root.

### Fixed

- **`quietStartup` is now actually applied for end users.** v1.4.0 set `"quietStartup": true` in our shipped `.pi/settings.json`, but pi reads global settings from `~/.pi/agent/settings.json` (or the dir pointed to by `PI_CODING_AGENT_DIR`) — not from the npm package's internal `.pi/`. So users running little-coder from anywhere outside the repo root still saw pi's full extension/skill/prompt inventory on startup. The launcher (`bin/little-coder.mjs`) now non-destructively merges `quietStartup: true` into the user's actual global pi settings on every launch, preserving any other keys. To see the inventory anyway: `little-coder --verbose`.
- **Terminal title now reasserts on `turn_start` / `turn_end`.** Pi's `updateTerminalTitle()` fires multiple times during a session (init, provider count update, session-name change) and was clobbering our `setTitle("little-coder - <cwd>")` back to `π - <cwd>`. The branding extension now re-applies the title on every turn boundary, so after the first prompt the title stays correct.

### Notes for upgraders

- Existing keys in your `~/.pi/agent/settings.json` are preserved. The launcher only writes `quietStartup` if it isn't already `true`. If you'd previously set `"quietStartup": false` deliberately, you'll see the launcher overwrite it back to `true` — set `--verbose` per-invocation to see the inventory without disabling the global default.
- No CLI flag, skill-pack, or API changes.

---

## [v1.4.0] — 2026-05-16

Startup UI rebrand. The TUI's opening frame now reads as **little-coder**, not as pi. Pi remains the substrate; the chrome above it just stops pretending it's the product.

### Added

- **New `.pi/extensions/branding/` extension.** Calls `pi.ui.setHeader()` and `pi.ui.setTitle()` on every `session_start` event to install a little-coder banner: `little-coder vX.Y.Z` (logo) + `A coding agent tuned for small local models` (tagline, verbatim from the README opening line) + a compact keybinding-hint row. The terminal title goes from `π - <cwd>` to `little-coder - <cwd>`. Implementation pattern follows pi's bundled `examples/extensions/custom-header.ts` — the factory returns a duck-typed Component (`render(width): string[]`), so no deep imports of pi-tui internals are required.
- **Startup screenshot in README.** A real `docs/assets/startup.svg` captured from a live `little-coder` startup, rendered via [charm.sh `freeze`](https://github.com/charmbracelet/freeze). Embedded near the top of the README so the first thing a visitor sees is the actual product, not a description of it.

### Changed

- **`.pi/settings.json` now ships `"quietStartup": true`.** This is what suppresses pi's built-in loaded-resources block — the long list of extension paths, skills, prompts, themes that previously flooded the screen on every launch. Power users who want the inventory back can pass `little-coder --verbose`, which sets pi's `verbose: true` and overrides `quietStartup`.
- **Pi's "Pi can explain its own features..." onboarding string is gone.** The branding extension's `setHeader` replaces pi's built-in header entirely, so the line never renders.

### Notes for upgraders

- No API, settings, or skill-pack breaks. CLI flags unchanged.
- If you'd customized pi's startup output via your own `models.json` / `.pi/settings.json` override, your changes still apply — the only new top-level key in shipped `.pi/settings.json` is `quietStartup`, and pi's override semantics preserve per-key user values.
- To restore the original pi-style startup (the `pi vX.Y.Z` logo and the loaded-resources list), run `little-coder --verbose`. There's no way to disable the branding extension from the user side short of editing the installed package, but the rebrand is purely the startup frame — no functional difference.

---

## [v1.3.0] — 2026-05-16

First functional release of Phase 2 (iterative improvement on real-world coding tasks). Three concrete sharp edges that surfaced while actually using the Mac → Linux LAN setup, plus a quality-of-life cleanup on the pi update banner. Minor version bump because three of the four changes are new behavior, all backwards-compatible.

### Added

- **`cp`, `mv`, `mkdir`, `touch` are now on the built-in bash whitelist.** The permission-gate's `BUILTIN_SAFE_PREFIXES` previously covered only read-only inspection (`ls`, `cat`, `git log`, `find`, `grep`, …), so the model couldn't move or copy a file it just created without flipping `LITTLE_CODER_PERMISSION_MODE=accept-all`. These four were the most common false-positive blocks on day-to-day editing work. Trailing-whitespace word-boundary convention preserved — `cp ` allows `cp a b` but not `cpufetch`. `rm` and `sudo` stay off the list by design; per-deployment escape hatch is still `LITTLE_CODER_BASH_ALLOW`. New positive + negative-boundary assertions in `.pi/extensions/permission-gate/permission.test.ts`.
- **Image input on `llamacpp/qwen3.6-35b-a3b`.** `models.json` now declares `input: ["text", "image"]` for this entry, so pi's TUI no longer rejects clipboard / drag-and-drop screenshots. Pi already ships the full image-conversion / resize / OpenAI-format encoding stack (`@mariozechner/pi-coding-agent/dist/utils/{clipboard-image,image-resize,image-convert,mime}.js`); the gate was purely the capability flag on the model. README's _Option A — llama.cpp_ now folds the vision projector into the canonical setup: an extra `hf download unsloth/Qwen3.6-35B-A3B-GGUF mmproj-F16.gguf` line and `--mmproj ~/models/mmproj-F16.gguf` on the `llama-server` command. Skip both lines if you want a text-only deployment.

### Fixed

- **Write tool no longer writes to filesystem root when the model emits `/<filename>`.** Previously the tool's schema described `file_path` as _"Absolute file path"_, so models that had no obvious working-directory context dutifully wrote `/person.md` — landing the file at the filesystem root instead of under cwd. `.pi/extensions/write-guard/index.ts` now runs a deterministic `normalizeWritePath()` before any filesystem call: a path matching `/^\/[^/]+$/` (root + single segment, no intermediate dirs) is rewritten to `<cwd>/<segment>` and the success message says so explicitly; bare filenames / relative paths are resolved against cwd up-front so the returned path is absolute; genuine system writes (`/etc/X`, `/tmp/Y/Z`) are passed through untouched. Tool description updated to give the model the right mental model. New unit-test module `.pi/extensions/write-guard/write-guard.test.ts` covers the five distinct path shapes.

### Changed

- **Pi's "Update Available" banner is suppressed by default.** `bin/little-coder.mjs` now defaults `PI_SKIP_VERSION_CHECK=1` unless you've explicitly set it. little-coder bundles `@mariozechner/pi-coding-agent` as an internal dependency pinned per release, so the in-session nag about updating pi was telling users to do something they shouldn't (and couldn't usefully) do — `npm install -g @mariozechner/pi-coding-agent@latest` doesn't affect the bundled copy. Opt back in with `PI_SKIP_VERSION_CHECK=0` if you want the banner. (The broader `PI_OFFLINE=1` is still your hammer for killing pi's other startup network calls — package-update check, tool auto-fetch, install telemetry.)

### Notes for upgraders

- No CLI flag, settings.json, or skill-pack breaks. Existing `LITTLE_CODER_BASH_ALLOW` overrides continue to compose on top of the (now-wider) built-in list. Existing `models.json` user-override files for the llamacpp provider continue to work unchanged; if you'd hand-rolled an override entry for `qwen3.6-35b-a3b` you'll keep its old `input` value until you redeclare it. Tool descriptions changed on Write, which the model sees as a system-prompt diff — no API surface change for you.

---

## [v1.2.1] — 2026-05-16

Docs-only release marking two milestones: **Terminal-Bench 2.0 leaderboard acceptance** and the **end of the Phase 1 benchmark baseline**. No CLI, settings, or skill-pack changes — the env-var path for remote inference (`LLAMACPP_BASE_URL` / `OLLAMA_BASE_URL` / `LMSTUDIO_BASE_URL` pointing at a non-loopback host) has worked since v1.1.0 / v1.2.0, but it was undocumented for the LAN-server case until now.

### Added

- **README "Serving from another machine on your LAN" section** under _Local model setup → Option C_. Covers all three local providers (llama.cpp `--host 0.0.0.0`, LM Studio's _Serve on local network_, `OLLAMA_HOST=0.0.0.0:11434 ollama serve`), the corresponding `*_BASE_URL` env on the client, a `curl /v1/models` reachability check, and a note on opening port 1234 / 8888 / 11434 in `ufw`. Validated against this repo's own benchmark hardware: `LLAMACPP_BASE_URL=http://<lan-ip>:8888/v1` against `llama-server --host 0.0.0.0` serves Qwen3.6-35B-A3B to a different machine over WiFi at the same per-token throughput as loopback.

### Changed

- **Benchmark table — Terminal-Bench 2.0 rows.** Replaced the _"awaiting maintainer merge"_ status (HuggingFace PRs [#158](https://huggingface.co/datasets/harborframework/terminal-bench-2-leaderboard/discussions/158) and [#163](https://huggingface.co/datasets/harborframework/terminal-bench-2-leaderboard/discussions/163)) with the accepted leaderboard placements published at [tbench.ai/leaderboard/terminal-bench/2.0](https://www.tbench.ai/leaderboard/terminal-bench/2.0): **Qwen3.6-35B-A3B at 24.6 % ± 3.2 (rank 120)** and **Qwen3.5-9B at 9.2 % ± 2.4 (rank 142)**. The mean shifted slightly from the originally-submitted point estimates (23.82 % → 24.6 %, 9.21 % → 9.2 %) once the leaderboard recomputed across all five trials with a confidence interval; the underlying runs are unchanged.
- **Roadmap reframed.** Phase 1 (build a wide benchmark baseline across short coding exercises, interactive shell tasks, and tool-using research) is now marked **complete**: Aider Polyglot ✓, Terminal-Bench-Core v0.1.1 ✓, Terminal-Bench 2.0 ✓, GAIA validation ✓. Phase 2 opens now: **iterative improvement driven by real-world coding tasks**, not by the benchmark suite. New benchmarks (ProgramBench, SWE-bench Verified, GAIA test-split) are deferred until Phase 2 produces enough scaffolding signal to be worth re-measuring — re-benchmarking before the next round of changes lands would mostly re-measure the same baseline.

### Notes for upgraders

- No CLI flag, settings, or skill-pack breaks. Existing `LMSTUDIO_BASE_URL` / `LLAMACPP_BASE_URL` / `OLLAMA_BASE_URL` users on either loopback or remote hosts keep working with no changes; the only thing that changed is that the remote-host case is now documented.
- No `models.json` or `.pi/settings.json` shape change. Per-model profiles (context limit, thinking budget, temperature) continue to apply regardless of where the inference server lives — they're keyed by `<provider>/<model-id>`, not by host.

---

## [v1.2.0] — 2026-05-10

Issue-cleanup release that also ships built-in LM Studio support. Closes [#17](https://github.com/itayinbarr/little-coder/issues/17) (Windows), [#19](https://github.com/itayinbarr/little-coder/issues/19) (phantom Agent tool), [#21](https://github.com/itayinbarr/little-coder/issues/21) (skill param mismatch).

### Added

- **Built-in `lmstudio/local-model` provider.** [LM Studio](https://lmstudio.ai/) exposes an OpenAI-compatible server on `http://127.0.0.1:1234/v1` by default, and previously the only way to use it was to overload `LLAMACPP_BASE_URL`. Now you can run `little-coder --model lmstudio/local-model` and it routes to whatever model LM Studio currently has loaded — no extra config for the single-model case. New env knobs `LMSTUDIO_BASE_URL` (overrides baseUrl, parity with `LLAMACPP_BASE_URL`/`OLLAMA_BASE_URL`) and `LMSTUDIO_API_KEY` (any value; LM Studio ignores it locally but pi requires the env var to exist). README has a new **Option C — LM Studio** under _Local model setup_. `.pi/settings.json` ships a `lmstudio/local-model` profile so the same context/thinking-budget tuning as the llamacpp profiles applies.

### Fixed

- **Windows launch ([#17](https://github.com/itayinbarr/little-coder/issues/17), thanks @Grogger for [PR #18](https://github.com/itayinbarr/little-coder/pull/18)).** On Windows, `node_modules/.bin/pi` is a `.cmd` shim that Node 20's `spawn()` can't execute directly without `shell: true`, and `shell: true` reintroduces the CVE-2024-27980 / DEP0190 shell-injection class. The launcher now resolves `pi.cmd` on Windows and invokes `cmd.exe /c pi.cmd ...` with args as an array — works on Windows 11, no Linux/macOS regression.
- **Edit skill documentation ([#21](https://github.com/itayinbarr/little-coder/issues/21)).** `skills/tools/edit.md` advertised `old_string` / `new_string`, but pi's Edit tool only accepts `oldText` / `newText` (single-edit form) or `edits: [{oldText, newText}]` (array form). Rewritten to show the canonical array form _and_ the single-edit back-compat form. While in there, also corrected `skills/tools/read.md` and `skills/tools/write.md` (`file_path` → `path` — pi aliases both, but the canonical name is now in the docs) and `skills/tools/grep.md` (`include` → `glob`, `max_results` → `limit`; pi does not alias these, so the old skill could genuinely produce tool-call errors on the grep path the same way Edit did).

### Changed

- **Removed phantom `Agent` skill ([#19](https://github.com/itayinbarr/little-coder/issues/19)).** `skills/tools/agent.md` documented an `Agent` tool that little-coder never actually registered — pi ships `examples/extensions/subagent/` as a reference impl, but it was not wired up by default. Deleted the skill card and the `agent` / `delegate` / `spawn` keys from `.pi/extensions/skill-inject/index.ts`'s `INTENT_MAP` so the model is no longer told it has a delegation tool. The `skills/protocols/task_decomposition.md` cheatsheet is untouched — decomposition guidance does not depend on a delegation tool.

### Notes for upgraders

- No CLI flag, settings, or skill-pack breaks. `--model lmstudio/local-model` works out of the box if LM Studio is serving on its default port 1234 with a model loaded.
- If you'd been overloading `LLAMACPP_BASE_URL=http://127.0.0.1:1234/v1` to point at LM Studio, that keeps working — but the cleaner path is now `--model lmstudio/local-model` with no env tweaking.

---

## [v1.1.0] — 2026-05-03

Issue-cleanup release. Three small features and one bug fix, driven by GitHub issues #12 / #13 / #15 / #16.

### Added

- **`models.json` is now the canonical provider registration.** ([#13](https://github.com/itayinbarr/little-coder/issues/13))
  Previously `.pi/extensions/llama-cpp-provider/index.ts` hardcoded the model list and `models.json` was decorative; editing it had no effect. Now the extension loads providers and models from `models.json` at startup and registers them dynamically. **User override file** (first match wins): `$LITTLE_CODER_MODELS_FILE` → `$XDG_CONFIG_HOME/little-coder/models.json` → `~/.config/little-coder/models.json`. Per-provider replace semantics — your override fully replaces a same-keyed provider in the shipped file. Diagnostics for missing/invalid sources surface via `console.error`. The legacy `LLAMACPP_BASE_URL` / `OLLAMA_BASE_URL` env vars still beat both files for those two providers. New unit-test module `.pi/extensions/llama-cpp-provider/config.test.ts` covers merge, env override, and resolution-order semantics. README has a new **Configuring models** section.
- **`LITTLE_CODER_BASH_ALLOW` env var** ([#15](https://github.com/itayinbarr/little-coder/issues/15)) — comma-separated extra prefixes merged with the built-in `permission-gate` whitelist, so deployments can allow extra bash commands without forking. Trailing whitespace is meaningful (acts as a word boundary, matching the built-in convention). README has a new **Permissions** section that also documents the existing `LITTLE_CODER_PERMISSION_MODE=accept-all` escape hatch (which was undocumented before).
- **`bun add -g little-coder` install path documented** ([#12](https://github.com/itayinbarr/little-coder/issues/12)). Node ≥ 20.6 is still required at runtime because of the launcher shebang; users who want a fully node-less setup get a one-line shebang-swap recipe.
- `qwen3.6-27b` re-added to `models.json` so the data-driven extension preserves the four-model lineup (`llamacpp/qwen3.6-27b`, `llamacpp/qwen3.6-35b-a3b`, `llamacpp/qwen3.5-9b`, `ollama/qwen3.5`) that `.pi/settings.json` profiles already reference.

### Fixed

- **Empty-response correction is no longer parked until the next user input.** ([#16](https://github.com/itayinbarr/little-coder/issues/16))
  `quality-monitor` was sending its correction message via `pi.sendUserMessage(..., { deliverAs: "followUp" })`, which queued the message until the user typed something — by which point "your previous response was empty" had nothing to steer. Switched to `deliverAs: "steer"` so the correction injects into the in-flight loop. Same fix applies to the other quality-monitor reasons (`unknown_tool`, `repeated_tool_call`, `malformed_args`, `empty_tool_name`); they all benefit from prompt delivery for the same reason. The `thinking-budget` extension's deliberate use of `followUp` (post-abort retry; see commit `50becc3`) is unchanged.

### Changed

- README architecture diagram: `llama-cpp-provider/` is now described as "data-driven provider registration from models.json (+ user override file)"; `models.json` is now described as "canonical provider registration", reflecting the actual load path.

### Notes for upgraders

- No CLI flag, settings.json, or skill-pack breaks. Existing `.pi/settings.json` `model_profiles` keys (`llamacpp/qwen3.6-27b`, `llamacpp/qwen3.6-35b-a3b`, `llamacpp/qwen3.5-9b`, `ollama/qwen3.5`) all still match.
- If you'd been editing the installed package's `models.json` manually, those edits will keep working — but they're erased on the next `npm install -g little-coder@latest`. Move them to `~/.config/little-coder/models.json` to make them survive upgrades.

---

## [v1.0.3] — 2026-04-28

### Changed

- README and `install.sh` now lead with `little-coder --model llamacpp/qwen3.6-35b-a3b` as the canonical example. That's the configuration little-coder is tuned for: small local model + custom scaffolding. Cloud models (Anthropic, OpenAI) move into the secondary list.

---

## [v1.0.2] — 2026-04-28

### Changed

- README order: **Install**, **Run**, and **Local model setup** now lead the doc (right after "How it relates to pi"), with **Paper / benchmark results** and **Roadmap** moved below. New users hit the install command first instead of scrolling past benchmark tables.

---

## [v1.0.1] — 2026-04-28

### Added

- **Update check on startup.** When a newer `little-coder` is on npm, the launcher tells you and (in interactive mode) offers to update on the spot.
  - **Interactive TTY:** prompt `Update now? [Y/n]` — Enter or `y` runs `npm install -g little-coder@latest` and asks you to re-run; `n` skips for this session.
  - **Non-TTY (CI, scripts, pipes, `--print` pipelines):** prints a one-line stderr notice with the install command, never prompts.
  - **Skipped automatically** for `--help`, `--version`, `--list-models`, `--export`, `--mode rpc`, `--mode json`, when `CI=true`, and for the new `--no-update-check` flag / `LITTLE_CODER_NO_UPDATE_CHECK=1` env opt-out.
  - **Cached** at `${XDG_CACHE_HOME:-~/.cache}/little-coder/version-check.json` with a 12 h TTL — at most one network call per day.
  - **Best-effort:** 2 s fetch timeout, all errors swallowed silently. Update check never blocks the agent if the registry is slow or unreachable.

---

## [v1.0.0] — 2026-04-28

Distribution + stability release. Hi everywhere, bye `./node_modules/.bin/pi`.

### Added

- **One-line install.** `curl -fsSL https://raw.githubusercontent.com/itayinbarr/little-coder/main/install.sh | bash` (or `npm install -g little-coder`). The agent now lives on your PATH; no more cloning the repo just to run it.
- **`bin/little-coder.mjs`** — global launcher that runs from any working directory, loads our `AGENTS.md` via `--system-prompt` and every bundled `.pi/extensions/<name>/index.ts` via `-e`, and forwards user argv to pi unchanged. Spawns pi with `cwd = process.cwd()` so file tools operate on the user's project, not the install path. Forwards SIGINT / SIGTERM / SIGHUP and propagates pi's exit code.
- **`install.sh`** — preflight (Node ≥ 20.6.0 + npm) then `npm install -g little-coder` with friendly EACCES guidance.
- **Idempotency tests** for the thinking-budget extension covering double-burst budget breach, replayed `turn_end`, cross-conversation state reset, and post-abort tick yield.

### Fixed

- **Issue #8 (thinking budget silent stop).** The `thinking-budget` extension's module-scoped state could leak across conversations and re-emitted `turn_end` events, leading to double-aborts; the recovery sequence (`ctx.abort()` → `setThinkingLevel("off")` → `sendUserMessage` follow-up) raced pi's async abort barrier and the follow-up was dropped silently on fast-streaming local backends like Qwen3.6-35B-A3B-UD-Q4_K_M. The patched extension resets state on `agent_start`, gates re-entry with a `recoveryPending` flag, and yields one tick (`setImmediate`) before queuing the follow-up. Configured budget values in `.pi/settings.json` are unchanged.
- **Issue #9 (working in folders other than the cloned repo).** With the global install, `cd` to whichever project you want to operate on in your own shell, then run `little-coder` — the agent's cwd is your shell's cwd. The earlier "`cd` is banned in the bash whitelist" friction is gone because nobody needs to `cd` from inside the agent anymore.

### Changed

- Package is no longer `private` and ships an explicit `files` whitelist: `bin/`, `AGENTS.md`, `skills/`, `.pi/extensions/`, `.pi/settings.json`, `models.json`, `LICENSE`, `NOTICE`, `README.md`, `CHANGELOG.md`. Excluded from the published tarball: `benchmarks/`, `docs/`, `.claude/`, tests, `tsconfig.json`, `vitest.config.ts`.
- `package.json` declares `engines.node >= 20.6.0` and `bin.little-coder`.
- README install section rewritten around the curl one-liner; troubleshooting updated for global install; new "Developing little-coder locally" section for contributors.

### Migration

Existing clones still work — `npm link` from the checkout keeps the legacy flow alive for anyone hacking on extensions. Benchmarks (`benchmarks/`) continue to expect the local checkout layout; they're dev-only and not affected by global install.

---

## [v0.1.27] — 2026-04-28

### GAIA validation-set result — **40.00 %** (66 / 165) on Qwen3.6-35B-A3B

First end-to-end run on GAIA, the agent-research benchmark from Mialon et al. (2023). 165-task validation set, scored locally with the GAIA-faithful scorer in `benchmarks/gaia_scorer.py`.

| Level     | Pass   | Count   | Rate        |
| --------- | ------ | ------- | ----------- |
| L1        | 32     | 53      | 60.4 %      |
| L2        | 32     | 86      | 37.2 %      |
| L3        | 2      | 26      | 7.7 %       |
| **Total** | **66** | **165** | **40.00 %** |

Same hardware as the prior runs: Qwen3.6-35B-A3B (UD-Q4_K_M, ~22 GB MoE) via `llama-server`, single RTX 5070 Laptop with 8 GB VRAM, expert weights kept in CPU RAM via `--n-cpu-moe 999`. Fully local, no cloud inference. The leaderboard submission (test split, 301 tasks) will follow as a separate release.

### Added — `benchmarks/gaia.py` (per-task GAIA runner)

Drives `pi --mode rpc` per task via the existing `PiRpc`. Loads the gated `gaia-benchmark/GAIA` parquet directly, stages any per-task attachment file into pi's cwd, and writes a leaderboard-shaped `submission.jsonl` plus per-task `transcript.txt` / `tool_calls.jsonl` / `notifications.txt` / `result.json` for post-hoc analysis. Resumable via `--resume` — long runs that get interrupted pick up from the most recent per-task `result.json`.

GAIA-shaped tool allow-list (`Read`, `Bash`, `Grep`, `Glob`, `WebFetch`, `WebSearch`, the full `Browser*` family, the `Evidence*` family — no `Write` / `Edit`, GAIA tasks aren't authoring code) is wired through `LITTLE_CODER_ALLOWED_TOOLS` and pi's `--tools` filter.

### Added — `benchmarks/gaia_validate_submission.py` (pre-upload validator)

Mirrors the server-side checks in `gaia-benchmark/leaderboard/app.py::add_new_eval`: per-line JSON, `task_id` / `model_answer` keys, no duplicates, exact level counts (93 L1 / 159 L2 / 49 L3 for test, 53 / 86 / 26 for validation). On `--split validation --score`, also runs `gaia_scorer.score()` to compute the local expected number — produces the 66 / 165 figure above.

### Added — `benchmarks/gaia_status.sh` (live run readout)

GAIA-shaped counterpart to `tb_status.sh`. Reads each `<run>/<task_id>/result.json` + per-task `notifications.txt` + `tool_calls.jsonl`. Reports overall and per-level accuracy, per-task rate, ETA, tool-call breakdown, and aggregate extension activity (skill-inject, research-directive, finalize-warn, quality-monitor, turn-cap, etc.).

### Added — `.pi/extensions/finalize-warn`

New extension. Fires once per agent run at turn `(max_turns - 5 + 1)`, sending the model a follow-up user message reminding it to emit `Answer: <value>` before the cap aborts. Pi's `sendUserMessage(..., {deliverAs:"followUp"})` queues for the next user turn, so firing 5 turns before the cap (rather than 1 or 2) leaves the model real headroom after the message lands. Independent extension by design — the abort policy in `turn-cap` and the warn policy stay decoupled.

### Added — research-first directive in `skill-inject`

When the user prompt contains research-shaped keywords (`browse`, `online`, `research(ing)`, `look up`, `wikipedia`, `cite`, `citation`, `fact-check`, `google`, `webpage`, `website`, `search the / search for`, `web search`), `skill-inject` appends a `## Research-first directive` block at the end of the system prompt. The directive tells the agent to gather evidence via Browser + EvidenceAdd before producing a final answer, and to never go straight to Edit/Write or guess from memory. Placed last in the system prompt by design — small models show strong recency bias, and the per-task instruction is what we want freshest in their attention. Detected via a `looksLikeResearchTask()` regex set; benchmark-agnostic.

`skill-inject`'s INTENT_MAP also gained entries for research / browser / evidence keywords (`research`, `wikipedia`, `article`, `citation`, `cite`, `source`, `fact`, `factcheck`, `navigate`, `browse`, `page`, `click`) → BrowserNavigate / BrowserExtract / EvidenceAdd skill cards. Without these entries, on the opening turn of a research task the wrong skill cards (code-edit) could win the skill-token budget by intent-matching against incidental words.

### Added — `requiredTools` per benchmark in `benchmark-profiles`

`.pi/extensions/benchmark-profiles/index.ts` now publishes `requiredTools` on `systemPromptOptions.littleCoder` when `LITTLE_CODER_BENCHMARK` is set. For GAIA: `["BrowserNavigate", "BrowserExtract", "EvidenceAdd"]`. `skill-inject` reads this list and pre-seeds those tool names into its recency window, ensuring those skill cards are eligible for injection on turn 1 even before the agent has used them.

### Fixed — `skill-inject` allow-list filter race

Pi runs `before_agent_start` handlers in extension load order (alphabetical). `skill-inject` fires before `tool-gating`, so `lc.allowedTools` was undefined on the first turn, and skill cards for tools not in the benchmark's allow-list could win the skill-token budget. `skill-inject` now also reads `LITTLE_CODER_ALLOWED_TOOLS` directly as a fallback, so the filter is in effect from turn 1.

### Settings — GAIA `max_turns` 30 → 40

`.pi/settings.json` `little_coder.model_profiles.<model>.benchmark_overrides.gaia.max_turns` raised to 40 (both registered Qwen profiles). Matches the headroom needed for L2/L3 multi-hop research tasks.

### `.gitignore`

`benchmarks/gaia_runs/` added to the ignore list — per-run artifacts (transcripts, tool-call JSONLs, submission files) stay local and never enter git.

### Roadmap

Roadmap item 4 advances from _next_ to **validation done — 40.00 %**. Test-split run + leaderboard submission to follow as a separate release.

No changes to existing extensions outside the additions above. Tests: 14 → 14 (no test deltas in the existing suite). All run on a consumer laptop, no cloud inference.

## [v0.1.26] — 2026-04-27

### Submitted — Terminal-Bench 2.0 leaderboard, PR #163 (Qwen3.5-9B at 9.21 %)

The full k=5 run from `tb2-leaderboard-k5-v0.1.24-9b-2026-04-26__20-32-42` has been submitted to the Terminal-Bench 2.0 leaderboard as PR #163 on the official `harborframework/terminal-bench-2-leaderboard` HF dataset.

- **Result**: **9.21 %** (41 / 445) — Qwen3.5-9B (Q4_K_M) via llama.cpp, fully on GPU on a single RTX 5070 Laptop with 8 GB VRAM. No cloud inference. `timeout_multiplier=1.0`, no overrides.
- **PR**: https://huggingface.co/datasets/harborframework/terminal-bench-2-leaderboard/discussions/163
- **Status**: bot-validation passed; awaiting maintainer review/merge → auto-import to https://www.tbench.ai/leaderboard/terminal-bench/2.0.
- **Trials**: 89 tasks × 5 trials = 445 total; per-task uniformity verified, single `task_checksum` per task confirmed.
- **Errored trials**: 8 / 445 with `exception_info` populated (Docker compose timeouts, agent timeouts). All have valid `result.json`; counted as failed per the leaderboard's bot rules.
- **Prompt**: v0.1.24 (the prompt-repetition fix that validated 4 / 4 on the `prove-plus-comm` pilot) — same prompt as the upcoming 35B-A3B re-run would use.
- **Companion to** [PR #158](https://huggingface.co/datasets/harborframework/terminal-bench-2-leaderboard/discussions/158) (Qwen3.6-35B-A3B at 23.82 %, also still awaiting maintainer merge).

The capability gap on TB 2.0 between Qwen3.5-9B (Q4_K_M, ~5 GB) and Qwen3.6-35B-A3B (Q4_K_M, ~22 GB MoE) is **~14.6 pp** — much narrower than the Aider Polyglot baseline gap of ~33 pp. The 9B's per-token speed advantage on this hardware (~2× faster, fully on GPU vs the A3B's CPU-RAM-bound experts) doesn't translate to faster benchmark wall-clock — Docker setup + verifier overhead per trial dominates.

### README updates

- **Benchmark table**: the previously _in progress_ v0.1.24 / Qwen3.5-9B row is now finalised — 9.21 % final, linked to PR #163.
- **Roadmap item 3** (Terminal-Bench 2.0): now reflects both submissions (35B-A3B PR #158 and 9B PR #163), both awaiting maintainer merge.

No code change in this release. Tests unchanged.

## [v0.1.25] — 2026-04-27

### Updated — README to reflect v0.1.24 prompt validation + 9B leaderboard run in progress

**v0.1.24's prompt-repetition hypothesis was validated.** The targeted `prove-plus-comm` k = 5 pilot finished **4 / 4** (manually stopped after 4 trials confirmed the signal) — vs the **0 / 1** death-spiral fail on v0.1.22 that triggered the whole investigation. Same task, same model (Qwen3.6-35B-A3B), same harness — only the system prompt's `# Available Tools / ## File & Shell` block + `Be concise. Lead with the answer.` guideline restored. The runaway-Python-loop pattern (~75 duplicate `Search (Nat.add_S_n).` lines) did not reappear in any of the 4 trials.

**Currently running**: a full TB 2.0 leaderboard run on **Qwen3.5-9B** (`tb2-leaderboard-k5-v0.1.24-9b-2026-04-26__20-32-42`) — the smaller dense model, fully on GPU at ~5.3 GB, ~2 × faster per-token than the 35B-A3B's CPU-RAM-bound MoE. Result so far: **~15.5 % at 251 / 445 trials**, ~8 pp behind the 35B-A3B's 23.82 % global. The capability gap is real but smaller than the Polyglot baseline gap (33 pp) suggested. The 9B run will be submitted to the [Terminal-Bench 2.0 leaderboard](https://huggingface.co/datasets/harborframework/terminal-bench-2-leaderboard) on completion as a separate entry from [PR #158](https://huggingface.co/datasets/harborframework/terminal-bench-2-leaderboard/discussions/158) (the 35B-A3B submission).

### README updates

- **Benchmark table**: added a new row for v0.1.24 / Qwen3.5-9B / TB 2.0 — _in progress_, ~15.5 % at 251 / 445.
- **Roadmap item 3** (Terminal-Bench 2.0): now reflects both the 35B-A3B submission status and the in-progress 9B run.
- Roadmap item 4 (GAIA) is next per plan once the 9B run completes.

No code change in this release. Tests unchanged.

## [v0.1.24] — 2026-04-26

### Experimental — re-add `# Available Tools / ## File & Shell` block to AGENTS.md (hypothesis test)

The v0.1.22 leaderboard run was paused at 49 / 445 trials after `prove-plus-comm` (a Coq commutativity-proof task) flipped from a deterministic 5 / 5 in v0.1.18 to a deterministic 0 / 1 in v0.1.22. Inspecting the failed trial showed the agent went into a runaway-Python-script loop (~75 duplicate `Search (Nat.add_S_n).` lines in a single shell-arg, repeated bash heredoc EOF errors, `quality-monitor: empty_response` correction fired, hit `max_turns`).

My hypothesis: the v0.1.13-restored AGENTS.md included a `# Available Tools / ## File & Shell` section that was _intentionally_ duplicative with pi's auto-generated `Available tools:` snippets — the same tool descriptions twice, in different framings. The v0.1.20 dedup removed that section as redundant; the v0.1.22 prompt-architecture removed pi's half too. By v0.1.22, **neither** copy of the tool-description block was present. Hypothesis: for small local models, this duplication was load-bearing for tool-use stability — and its absence is what enabled the runaway loop on `prove-plus-comm`.

This is consistent with Leviathan, Kalman, Matias (2025), [_Prompt Repetition Improves Non-Reasoning LLMs_](https://arxiv.org/abs/2512.14982): "_When not using reasoning, repeating the input prompt improves performance for popular models (Gemini, GPT, Claude, and Deepseek) without increasing the number of generated tokens or latency._" The Qwen3.6-35B-A3B trials run with `thinking_budget: 3000` per `terminal_bench` profile, but the bulk of each turn is the model's non-reasoning tool-call selection — exactly the regime the paper is describing. The v0.1.13–v0.1.18 prompt's tool-description duplication appears to have been an accidental application of the same effect; deduplicating it stripped a reliability mechanism the leaderboard run was depending on.

This release re-adds the exact `# Available Tools / ## File & Shell` block from the v0.1.13 restore. Pi's base remains disabled (per v0.1.22's `--system-prompt @AGENTS.md --no-context-files` plumbing), so the section now appears once — but as the _full descriptive block_, not the one-liners pi's snippets used to provide.

### Added — concision guideline

One new bullet at the top of `# Guidelines`:

- `Be concise. Lead with the answer.` — restored from the pre-dedup AGENTS.md (was dropped in v0.1.20 as "duplicative with pi's `Be concise in your responses`"; pi's base is now gone, so this rule no longer exists anywhere in the prompt).

### Action: targeted pilot — `prove-plus-comm` only, k = 5

Instead of relaunching the full 445-trial leaderboard run, this version is being validated with a single-task k = 5 pilot on `prove-plus-comm`. Three outcomes possible:

- **5 / 5**: hypothesis strongly supported; promote v0.1.24 prompt to a full leaderboard re-run.
- **2–4 / 5**: hypothesis weakly supported; full run worth doing but with caveats.
- **0–1 / 5**: hypothesis falsified; revert and try something else.

No code change. Tests unchanged.

## [v0.1.23] — 2026-04-26

### Fixed — CHANGELOG inaccuracy in v0.1.22's scope claim

v0.1.22's entry stated the new `--system-prompt` / `--no-context-files` plumbing affects "every benchmark that uses `PiRpc` (Aider Polyglot, TB 1.0, TB 2.0, GAIA)". That overclaimed the reach: the published Aider Polyglot results (45.56 % at v0.0.2, 78.67 % at v0.0.5) were generated on the **pre-pi Python codebase**, before `PiRpc` existed at all. They predate this change and are not retroactively affected. The actual real-world scope is the Terminal-Bench harnesses (TB 1.0 + TB 2.0). Corrected the v0.1.22 entry's wording in the same commit; no behavioral or code change.

## [v0.1.22] — 2026-04-26

### Changed — `AGENTS.md` is now THE system prompt (not appended `# Project Context`)

Until now, every benchmark trial saw pi's hardcoded base prompt — `You are an expert coding assistant operating inside pi…` — followed by a long `Pi documentation (read only when the user asks about pi itself…)` block, _then_ AGENTS.md appended underneath as `# Project Context / ## AGENTS.md`. Two identity lines back-to-back ("expert coding assistant" + "you are little-coder") and a docs block irrelevant to TB / Polyglot / GAIA tasks.

`benchmarks/rpc_client.py` (`PiRpc.__init__`) now spawns pi with **`--no-context-files --system-prompt <repo>/AGENTS.md`**, leveraging two pi mechanisms:

- **`--system-prompt <path>`** — pi's `resource-loader.js::resolvePromptInput` resolves an existing path to its file contents and uses that as `customPrompt`, which `system-prompt.js::buildSystemPrompt` then uses _instead of_ the built-in base prompt.
- **`--no-context-files`** — disables auto-discovery of AGENTS.md / CLAUDE.md as project-context files, which would otherwise re-append AGENTS.md under the `# Project Context` wrapper a second time.

Result: pi's `You are an expert coding assistant…` opener is gone. The Pi documentation block is gone. AGENTS.md is the single, primary system prompt. The skill-inject `## Tool Usage Guidance` and knowledge-inject `## Algorithm Reference` extension blocks still append per agent-start, and pi's `Current date:` / `Current working directory:` tail still appends — those are useful and benign.

This affects the Terminal-Bench harnesses that use `PiRpc` (TB 1.0 via `benchmarks/tb_adapter`, TB 2.0 via `benchmarks/harbor_adapter`). The published Aider Polyglot results (45.56 % at v0.0.2, 78.67 % at v0.0.5) were on the pre-pi Python codebase and predate `PiRpc` entirely — not affected by this change. GAIA hasn't been run yet. For interactive `pi` use outside the benchmark harness, pi's default behavior is unchanged unless the user passes `--system-prompt AGENTS.md --no-context-files` themselves.

### Action: stopped v0.1.21 run, restarted as v0.1.22

The `tb2-leaderboard-k5-v0.1.21-2026-04-26__15-00-24` run was killed mid-flight (early progress, prompt-architecture change made the run no longer comparable). Archived to `archived-partial-runs/`. A fresh `tb2-leaderboard-k5-v0.1.22-*` run starts immediately on the new prompt-architecture.

No AGENTS.md content change in this release — only the spawn flags change in `rpc_client.py`. Tests unchanged.

## [v0.1.21] — 2026-04-26

### Restored — three operational rules dropped by the v0.1.20 dedup

The v0.1.20 dedup audit classified three items in the v0.1.13-restored AGENTS.md as "covered by pi's base prompt" and dropped them. Closer inspection of pi's _actual_ per-tool `promptSnippet` strings (`node_modules/@mariozechner/pi-coding-agent/dist/core/tools/*.js`) showed that classification was wrong — these three rules are **not in pi's base** and were uniquely contributing to the v0.1.18 prompt that produced **23.82 %** on the TB 2.0 leaderboard. Observation: present in the higher-baseline prompt; absent from pi. Restoring them is expected to recover the operational signal lost in the dedup.

Restored:

1. **Edit's `replace_all` fallback.** Pi's edit snippet stops at "exact text replacement" with no failure-mode handling. The Write/Edit Runtime invariant now spells out: "If `old_string` appears multiple times in the file, pass `replace_all: true` or add more surrounding context to make the match unique."
2. **Read with line numbers before editing.** Pi's read snippet is just `Read file contents` — no instruction to _use_ line numbers, even though pi's Read tool returns them. The link "line-number-precise reads → exact-match Edit" is little-coder-specific and was load-bearing for the v0.1.18 baseline.
3. **Absolute paths for file operations.** Pi says nothing about path style; "Show file paths clearly" is about _output formatting_, not operational use of absolute paths. Restoring the explicit rule.

Pi's actual tool snippets, for the record:

| tool    | pi's `promptSnippet`                                                                                                                                         |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `read`  | `Read file contents`                                                                                                                                         |
| `write` | `Create or overwrite files` (note: **conflicts** with our refuse-on-exist invariant — flagged for a future fix in the provider extension, out of scope here) |
| `edit`  | `Make precise file edits with exact text replacement, including multiple disjoint edits in one call`                                                         |
| `bash`  | `Execute bash commands (ls, grep, find, etc.)`                                                                                                               |
| `grep`  | `Search file contents for patterns (respects .gitignore)`                                                                                                    |
| `find`  | `Find files by glob pattern (respects .gitignore)`                                                                                                           |

Net length: ~38 lines (v0.1.20 dedup) → **~40 lines** (this restore). The dedup wins from v0.1.20 are kept (no re-introduction of the duplicative `# Available Tools` section, the duplicated "Be concise" / "Show file paths clearly" guidelines, or the conflicting "ask for clarification" line); only the three pi-doesn't-cover rules come back.

### Action: stopped the v0.1.20 run and relaunched as v0.1.21

The `tb2-leaderboard-k5-v0.1.20-2026-04-26__11-57-55` run was killed at trial 21 / 445 (~4.7 % done, accuracy tracking the v0.1.18 baseline at 5/21 = 23.8 %). Per the same rule that v0.1.13 invoked when the prompt changed mid-run — _the leaderboard requires a consistent prompt across all 5 × 89 = 445 trials_ — partial-with-old-prompt-plus-new-trials-with-new-prompt would not be submittable. The v0.1.20 partial run is moved to `archived-partial-runs/`. A fresh run starts immediately as `tb2-leaderboard-k5-v0.1.21-*`.

No code, extension, or harness change in this release — only `AGENTS.md`. Tests unchanged.

## [v0.1.20] — 2026-04-26

### Changed — `AGENTS.md` deduplicated against pi's built-in system prompt

Inspecting `node_modules/@mariozechner/pi-coding-agent/dist/core/system-prompt.js:83-99` revealed that pi's built-in system prompt is always present at runtime, with `AGENTS.md` appended underneath as `# Project Context / ## AGENTS.md`. The two stack — they are not alternatives.

The v0.1.13-restored AGENTS.md (the full v0.0.5 SYSTEM_PROMPT_TEMPLATE revival) duplicated several things pi's base already covers, in different wording:

| pi's base says                                                    | v0.1.13 AGENTS.md _also_ said                                                                                                 |
| ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `Available tools: read / bash / edit / write` + benchmark schemas | A full "Available Tools" section listing Read / Write / Edit / Bash / Glob / Grep / WebFetch / WebSearch + Browser / Evidence |
| `Be concise in your responses`                                    | "Be concise and direct. Lead with the answer."                                                                                |
| `Show file paths clearly when working with files`                 | "Always use absolute paths for file operations."                                                                              |

For small local models, redundant phrasings of the same rule act like distinct constraints — the model can over-fit to one wording or thrash between two. Empirically, the partial archived runs that used the _pre_-v0.1.13 simplified AGENTS.md trended higher on TB 2.0 (k=1: 36.84 % on 19/89 trials; k=5: 28.57 % on 104/445 trials) than the full-restore k=5 leaderboard run (23.82 % on 445/445). Sample sizes for the partial runs are noisy, but the direction is consistent enough to test on a like-for-like full 445-trial run.

This release rewrites `AGENTS.md` as a **delta over pi's base** rather than a re-implementation of it. Kept (little-coder-specific):

- Identity line (`You are little-coder, a coding agent specialized for small local language models.`)
- `# Capabilities & Autonomy` (autonomous-agent framing pi doesn't include)
- `# Runtime invariants` — Write-vs-Edit refusal invariant + Bash timeout guidance + benchmark-tool note (replaces the duplicative "Available Tools" section; keeps only the operational facts pi can't infer)
- `# Approaching complex tasks` and `# Handling ambiguity` (the deliberate-not-deliberation framing)
- `# Workspace discovery` (the spec-file/docs surface-once rule)
- `# Per-turn context augmentation` (load-bearing — explains the `## Tool Usage Guidance` and `## Algorithm Reference` injected blocks; pi cannot describe extensions it doesn't know about)
- `# Guidelines` — only items pi's base doesn't cover: prefer editing existing files, no unnecessary comments / docstrings / error handling, systematic multi-step work, conviction-not-deliberation + thinking-budget cap

Dropped (already covered by pi's base):

- The full Available Tools tool catalog (pi enumerates the available-tools section automatically with one-line snippets per tool)
- "Be concise and direct. Lead with the answer." (pi: `Be concise in your responses`)
- "Always use absolute paths for file operations." (pi: `Show file paths clearly`)
- "When reading files before editing, use line numbers to be precise." (pi: `Show file paths clearly` + the Read tool already returns line-numbered output)
- "If a task is unclear, ask for clarification before proceeding." (covered by the new `# Handling ambiguity` section)

Net length: ~50 lines (full v0.1.13 restore) → **~38 lines** (this dedup) → vs ~11 lines (pre-v0.1.13 simplified). The dedup keeps every behavioral nudge unique to little-coder while cutting redundant framing.

### Action: launching a full k=5 TB 2.0 run on the dedup'd prompt

A fresh `tb2-leaderboard-k5-*` run is launched against `terminal-bench@2.0` immediately after this commit. Result is the like-for-like comparator to the v0.1.18 submission (23.82 %, full v0.0.5 restore prompt) on the _same_ dataset / model / scaffold / k. If the dedup wins, it becomes the going-forward default and the leaderboard submission is updated. If the v0.1.18 prompt wins on the full 445, the v0.0.5 restore is vindicated and stays.

No code, extension, or harness change in this release — only `AGENTS.md`. Tests unchanged.

## [v0.1.19] — 2026-04-26

### Updated — README to reflect the TB 2.0 leaderboard result

v0.1.18 recorded the submission in the changelog but left the README's benchmark table and Roadmap section still showing "in progress". This release fills both in:

- Benchmark table row (was `v0.1.9+ — in progress … Result —`) → now points to v0.1.13 (the prompt-fidelity release whose state actually produced the run, per `agent_info.version` in the trial `result.json` files), shows the **23.82 %** headline, and links to PR #158.
- Roadmap section item 3 (was "Terminal-Bench 2.0 — _in progress_") → now `done. 23.82 % … awaiting maintainer merge.`

No behavioral or code change. Tests unchanged.

## [v0.1.18] — 2026-04-26

### Submitted — Terminal-Bench 2.0 leaderboard, PR #158

The full k=5 run from `tb2-leaderboard-k5-2026-04-24__00-34-46` has been submitted to the Terminal-Bench 2.0 leaderboard as PR #158 on the official `harborframework/terminal-bench-2-leaderboard` HF dataset.

- **Result**: **23.82 %** (106 / 445) — Qwen3.6-35B-A3B via llama.cpp on a single RTX 5070 Laptop with 8 GB VRAM. No cloud inference. `timeout_multiplier=1.0`, no overrides.
- **PR**: https://huggingface.co/datasets/harborframework/terminal-bench-2-leaderboard/discussions/158
- **Status**: bot-validation passed; awaiting maintainer review/merge → auto-import to leaderboard at https://www.tbench.ai/leaderboard/terminal-bench/2.0.
- **Trials**: 89 tasks × 5 trials = 445 total; per-task uniformity verified, single `task_checksum` per task confirmed.
- **Errored trials**: 15 / 445 with `exception_info` populated (Docker compose image-pull timeouts, `AgentTimeoutError` at 1200/1800 s, `VerifierTimeoutError` at 900 s). All have valid `result.json`; counted as failed per the leaderboard's bot rules.
- **Submission package**: top-level `metadata.yaml` (`agent_url`, `agent_display_name="little-coder"`, `agent_org_display_name="Itay Inbar"`, model entry for `Qwen/Qwen3.6-35B-A3B` / provider `llamacpp`) + the run dir as the job-folder. The dataset's own `.gitignore` (`*.log`) auto-stripped per-trial agent/trial logs from the upload — `result.json` and `config.json` for every trial uploaded cleanly.
- **Agent version captured in trials**: `agent_info.version = "0.1.13"` — the version that was live when the run started (per the v0.1.13 prompt-fidelity restart noted earlier). The submission represents the v0.1.13 state, not later patch versions.

No code change in this release — only the changelog entry, recording the milestone.

## [v0.1.17] — 2026-04-25

### Removed — README pitch paragraph and outdated local whitepaper copy

- README's second paragraph (the "Frontier-coding-agent ergonomics for 5–25 GB models…" pitch) — redundant with the Substack link in the next paragraph and with the more detailed coverage further down (benchmark table, Roadmap, Architecture).
- `docs/whitepaper.md` — outdated local copy, prior version to the published Substack article. The Substack post (linked from the README and from `docs/architecture.md`) is the canonical version.
- Corresponding `whitepaper.md` entry in the README's Architecture file-tree.

No code change. Tests unchanged.

## [v0.1.16] — 2026-04-24

### Added — `browser-extract-retention` extension

New extension at `.pi/extensions/browser-extract-retention/` prunes raw `BrowserExtract` tool-results from conversation history on every turn. Keeps the **2 most-recent** extractions raw (the model may still be deciding what to `EvidenceAdd`), replaces older ones with a compact placeholder:

```
[BrowserExtract tool-result pruned — N chars originally extracted]
URL: https://…
Evidence saved from this extraction: e1 (note1); e2 (note2). Use EvidenceGet <id> to recall any snippet.
```

The placeholder walks message history backward to find the originating `BrowserNavigate` call (so the URL is cited accurately) and cross-references the session's Evidence store to list any saved snippets from that URL. Hooks the `context` event — non-destructive, fires before each LLM call.

**Why this matters.** On a GAIA trial reading several pages, the agent accumulates 20–40 KB of raw chunk text in context while separately distilling the relevant bits via `EvidenceAdd`. The raw text is redundant post-distillation and contaminates reasoning. The extension lets `BrowserExtract` behave like a working buffer that drains as evidence crystallizes — without dropping anything the model can still retrieve via `EvidenceGet`.

Measured on real Wikipedia content (`en.wikipedia.org/wiki/GAIA`, 3 extracts): **28.4 % context reduction (2253 chars saved)** from pruning 1 of 3 extracts at retention = 2. Savings compound linearly with extract count.

### Fixed — latent `page.evaluate` bug in `browser` extension

`.pi/extensions/browser/index.ts` was passing the Readability extraction script to Playwright as a _string_ containing `() => { ... }`. Playwright evaluates strings as JavaScript expressions; a function literal evaluates to a function _value_, not an invocation, and serializes to `undefined` across the page/Node boundary. Both the primary and fallback paths had this bug, which meant `BrowserExtract` was silently returning empty text against some pages (and partial text on others, depending on Playwright version / page structure).

Replaced both `page.evaluate("() => {...}")` calls with real function references (`page.evaluate(readablePageText)`, `page.evaluate(fallbackPageText)`) so Playwright auto-invokes and the return value serializes correctly. Verified against real Wikipedia pages (Apollo_11, GAIA, Terminal_Bench) — all three now return > 2 KB of readable text.

### Tests

- `retention.test.ts` — 11 unit tests for `pruneMessages` + `buildPlaceholder` (URL walk-back, rank-from-end, already-pruned idempotency, evidence source matching, retain = 0 edge case, only-touches-BrowserExtract invariant).
- `live-integration.test.ts` — 3 tests running Playwright against live Wikipedia: baseline chunking, 3-extract GAIA-style trial with evidence, context-size measurement.
- Suite now **95 / 95 passing** (was 92 / 92); typecheck clean.

### Not touched

The in-flight TB 2.0 `k = 5` run (`tb2-leaderboard-k5-2026-04-24__00-34-46`, ~163 / 445 trials) continues on v0.1.15 — retention + browser fix apply only to future GAIA work, not to TB trials.

## [v0.1.15] — 2026-04-24

### Added — `llamacpp/qwen3.6-27b` registered for experimentation

Alibaba released Qwen3.6-27B (dense, 27 B params, 262 K ctx) on 2026-04-22 with claims of outperforming its own 397 B MoE flagship on agentic coding benchmarks. Added the model to the provider extension and settings.json so it's a one-flag switch for future experiments:

- `.pi/extensions/llama-cpp-provider/index.ts` — registers `llamacpp/qwen3.6-27b` alongside the existing A3B and 9B entries.
- `.pi/settings.json` — adds a `llamacpp/qwen3.6-27b` profile with the same `benchmark_overrides.terminal_bench` / `benchmark_overrides.gaia` shape as the A3B profile.

**35 B-A3B remains the benchmarking target.** Empirical sweep on 8 GB VRAM: the 27 B dense topped out at **5 tok/s** (Q3_K_XL, `-ngl 26`) — only ~28 % faster than the 4 tok/s Q4 baseline, and ~7 × slower than the 35 B-A3B's 38 tok/s. The MoE architecture of the A3B (35 B total / 3 B active, experts in RAM via `--n-cpu-moe 999`) is what makes a 35 B model viable on a laptop 8 GB GPU; a dense 27 B can't match it without ≥ 24 GB VRAM. The 27 B entry stays registered for users on larger hardware (or for future quant experiments), but all in-flight and upcoming benchmark runs use `llamacpp/qwen3.6-35b-a3b`.

### Operational note (not in git)

The paused TB 2.0 `k=5` run (`tb2-leaderboard-k5-2026-04-24__00-34-46`) was resumed via `harbor job resume` against the A3B server after the model sweep concluded. 158 / 445 trials were already done; resumption picks up at trial 159. No trial data was discarded.

No code change beyond the two file edits above. Tests unchanged.

## [v0.1.14] — 2026-04-24

### Added — Roadmap section in README

Adds a `## Roadmap` section to the README, positioned right after the benchmark-results table, explaining that the near-term focus is **benchmarking to map the impact radius** of the whitepaper's scaffolding — not new features. Sequenced as:

1. Aider Polyglot — done (45.56 % → 78.67 %)
2. Terminal-Bench-Core v0.1.1 — done (40.0 %)
3. Terminal-Bench 2.0 — in progress
4. GAIA — next (stresses the evidence-before-answer protocol on a non-coding benchmark)
5. SWE-bench Verified — after GAIA (longest-horizon multi-file patch test)

**Improvement experiments come after that baseline is in place**, targeting specific failure patterns the data will expose (thinking-budget behavior on long-horizon tasks, `deliberate.py`-style parallel branches on failure, interactive-process shell recovery).

No code or benchmark-harness changes. `benchmarks/tb_runs/` and `benchmarks/harbor_runs/` remain gitignored — the in-flight TB 2.0 run is unaffected.

## [v0.1.13] — 2026-04-24

### Fixed — system prompt fidelity

- **Restored the full v0.0.5 `SYSTEM_PROMPT_TEMPLATE` into `AGENTS.md`.** The port's original AGENTS.md was a ~12-line summary that omitted three load-bearing sections from the Python version: **Capabilities & Autonomy**, **Approaching complex tasks**, and **Handling ambiguity**. Pi's built-in system prompt covers generic coding-agent framing, but the little-coder-specific behavioral nudges — the ones whose wording was validated by the 78.67 % Polyglot run — were not carrying through.
- Sections not carried forward: the Python prompt's Multi-Agent, Memory, MCP, Skill (tool), Task-Management, and Plugin descriptions (those tools aren't shipped in the pi port). The Environment block (`date`, `cwd`, `platform`, `git_info`, `claude_md`) is also dropped because pi populates those in its own built-in prompt.
- Added v0.1.0-era additions the Python prompt didn't have: the Write-vs-Edit runtime invariant note, the per-turn context-augmentation explainer (so the model knows what the `## Tool Usage Guidance` and `## Algorithm Reference` blocks are), and the thinking-budget commit-to-implementation rule.

### Action: restarting the TB 2.0 leaderboard run

The `tb2-leaderboard-k5-*` run kicked off on 2026-04-23 was using the simplified AGENTS.md. Killing and relaunching so every trial uses the restored full prompt. ~12 h of compute is discarded; the submission requires a consistent prompt across all 5 × 89 = 445 trials, so partial-run-with-old-prompt-plus-new-trials-with-new-prompt wouldn't be submittable.

Same class of miss as v0.1.10's `benchmark-profiles` temperature bug: a whitepaper-era mechanism silently diverging from the published numbers. No code, extension, or benchmark-harness changes in this release — the only file that changes runtime behavior is `AGENTS.md`.

## [v0.1.12] — 2026-04-24

### Changed

- README opening now restores a direct pointer to the Substack whitepaper — _[Honey, I Shrunk the Coding Agent](https://open.substack.com/pub/itayinbarr/p/honey-i-shrunk-the-coding-agent)_ — in the first two paragraphs, framed as "start there for the _why_; stay here for the _how_". v0.1.11's rewrite had relegated the paper link to the results table only; restoring it above the fold is more appropriate for a repo whose headline result comes from that paper.

No code or behavior change.

## [v0.1.11] — 2026-04-24

### Changed — README rewritten for the post-pi-migration audience

Community feedback after the pi port: new users weren't sure how to set little-coder up now that it's pi-based. This release rewrites the README around that concern, modeled after [pi.dev](https://pi.dev)'s terse, conversational style.

- **New lead**: one-sentence what-it-is + a "How it relates to pi" section that explains little-coder is `pi + 16 extensions + 30 skill markdown files + a Python benchmark harness` — not a fork, not a wrapper, just extensions on a plain `package.json` dependency.
- **Setup section reorganized** into clear steps: what-you'll-need → clone+install → serve a model (llama.cpp / Ollama / cloud) → run → (optional) benchmark. Each step does one thing.
- **New Troubleshooting section** for the failure modes new users actually hit: `pi: command not found`, `ECONNREFUSED 127.0.0.1:8888`, missing API-key env warning, extension load failures, benchmark harness not finding pi.
- **Results table** instead of loose paragraphs — each published benchmark number with its exact tag, model, dataset, and link to the per-benchmark write-up. Paper result (v0.0.2), Polyglot 78.67 % (v0.0.5), Terminal-Bench 1.0 40 % (v0.1.4), Terminal-Bench 2.0 (in progress).
- **Architecture diagram updated** to show both `tb_adapter/` and `harbor_adapter/` (TB 1.0 + 2.0), both pilot + status scripts, and the extension count bumped to 16 (evidence-compact now included).
- Citation / Attribution / License sections unchanged.

No code or behavior change. `benchmarks/tb_runs/` and `benchmarks/harbor_runs/` remain gitignored; in-flight run artifacts from the current TB 2.0 run are not included in this commit.

## [v0.1.10] — 2026-04-23

### Fixed — critical status-script reward-field bug

- **`benchmarks/harbor_status.sh` added** with the _correct_ field path for harbor's reward schema.
- Harbor stores the verifier reward at **`verifier_result.rewards.reward`** in each trial's `result.json`. My initial inline status queries were looking at top-level `reward` and `parser_results[0].reward` — both of which are `None` in every harbor run. The result was **every in-flight status check reported 0 % accuracy**, regardless of actual passes.
- Concrete consequence during the 89-task TB 2.0 run: I reported "0 / 11 = 0.0 %" and later "0 / 19 = 0.0 %" when actual numbers were **7 / 19 = 36.8 %**. Passes including `prove-plus-comm`, `pytorch-model-cli` (which failed on TB 1.0 — an outright port win), `merge-diff-arc-agi-task`, and four others were silently labeled failures.
- The running TB 2.0 run itself is unaffected — only my reading of it was wrong. `reward.txt` in each trial dir has always had the correct 0/1 value.

`benchmarks/tb_status.sh` (TB 1.0) is unchanged — TB 1.0's `is_resolved` field lives at the top level and that schema was being read correctly.

## [v0.1.9] — 2026-04-23

### Fixed — version string drift

- `package.json` has been stuck at `"version": "0.1.0"` since the pi-port cut, despite tags advancing through v0.1.8. Bumped to **0.1.9** and will sync on future tags.
- `benchmarks/harbor_adapter/little_coder_agent.py::LittleCoderAgent.version()` hardcoded `"0.1.6"` — meant run metadata would misreport the agent version for any future TB 2.0 submission. Now reads dynamically from `package.json` at import time, so it auto-tracks the bumped package version. Falls back to `"unknown"` if the file can't be read.

No runtime behavior change; corrects the metadata that ends up in `result.json` / leaderboard submissions.

## [v0.1.8] — 2026-04-23

### Fixed

- **`benchmarks/harbor_runs/` is now gitignored.** v0.1.7's commit accidentally included ~50 KB of fix-git pilot output (configs, verifier outputs, reward files). Removed from tracking, added to `.gitignore` alongside the existing `benchmarks/tb_runs/` entry. No user-visible runtime behavior change.

## [v0.1.7] — 2026-04-23

### Fixed

- **`benchmarks/harbor_pilot.sh` flag name.** Used `--task-ids` (TB 1.0 convention) where harbor expects `--include-task-name` for per-task filtering from a registry dataset. v0.1.6 shipped with the wrong flag; this release fixes it.
- **Reproducibility note: v0.1.4 did not actually commit `.pi/settings.json`.** My v0.1.4 commit message claimed `max_turns` bumped from 25 to 40, but I forgot to stage the settings file — only the test that asserts `max_turns == 40` and the Python default (`LittleCoderAgent(max_turns=40)`) went in. The **TB leaderboard 40 % run did in fact use max_turns=40** (my local working file had the change and the running `pi` subprocess read it on launch), so the published result stands — but anyone cloning v0.1.4 and running `vitest` would have hit a test failure on a vanilla checkout. The settings.json change landed correctly in v0.1.6; from v0.1.6 onward the setting is committed-and-reproducible.

### Added — empirical verification of the TB 2.0 adapter

- Ran `benchmarks/harbor_pilot.sh fix-git` against `terminal-bench@2.0` (difficulty=easy, expert time 5 min): **reward 1.0, 1 m 50 s**. First real-task confirmation that:
  - harbor's agent discovery via `--agent-import-path benchmarks.harbor_adapter.little_coder_agent:LittleCoderAgent` works.
  - The async `environment.exec()` ↔ sync PiRpc reader-thread bridge via `asyncio.run_coroutine_threadsafe()` is functional.
  - Cwd tracking through the sentinel `pwd` append preserves stateful-shell semantics across tool calls.
  - pi extensions load cleanly in harbor's container environment.

## [v0.1.6] — 2026-04-23

### Added — Terminal-Bench 2.0 (harbor) adapter

little-coder can now run on the new **`terminal-bench@2.0`** dataset (89 tasks) via [harbor](https://github.com/laude-institute/harbor), the framework that replaced the `tb` CLI for TB 2.0. The TB 1.0 adapter (under `benchmarks/tb_adapter/`) is unchanged — it continues to target `terminal-bench-core@0.1.1` and remains the canonical path for the current leaderboard submission.

- **`benchmarks/harbor_adapter/little_coder_agent.py`** — subclasses `harbor.agents.base.BaseAgent`. Implements `name()`, `version()`, `setup()`, and async `run(instruction, environment, context)`. Reuses `benchmarks/rpc_client.py::PiRpc` verbatim — the only novelty is the benchmark shell proxy:
  - TB 1.0 proxied shell calls to `TmuxSession.send_keys(...)` (sync, pane-parsing).
  - TB 2.0 proxies to harbor's `BaseEnvironment.exec(...)` (async, stdout/stderr/return_code).
  - A new `_HarborShellProxy` class bridges PiRpc's sync reader-thread callback to the async `env.exec` via `asyncio.run_coroutine_threadsafe()` against the loop stashed in `run()`.
  - Stateful-cwd semantics matched by appending `pwd` to each invocation and tracking the result for the next call's `cd <cwd>` prefix.
- **`benchmarks/harbor_pilot.sh`** — pilot launcher (one or more task ids). Mirrors the shape of `tb_pilot.sh` but calls `harbor run --dataset terminal-bench@2.0 --agent-import-path ... --model ...`.
- README headline lists the TB 2.0 readiness alongside TB 1.0's 40 % result.

### Dataset & install notes (not committed, local-only)

- Install harbor: `uv tool install harbor` (binary ends up at `~/.local/bin/harbor`; version tested: 0.4.0).
- Download TB 2.0 tasks locally for inspection: `harbor dataset download terminal-bench@2.0` — 89 tasks, different layout from TB 1.0 (`task.toml` + `instruction.md` + `environment/` + `tests/` per task; no `.docs/instructions.md`). The download landed at `/home/itay-inbar/Documents/terminal-bench-2.0-tasks/` in my local setup.
- Task set is substantively different from v0.1.1 — no `hello-world`, new families (DNA assembly, compiler verification, kernel debugging, cobol-modernization, feal-cryptanalysis). Pilot-suitable easy candidates will emerge from the first runs.

### Pending before a submission run

- Empirical pilot on 3–5 TB 2.0 tasks to validate the async-exec proxy + cwd tracking under real tasks.
- Leaderboard submission URL / process for TB 2.0 (harbor docs don't yet specify — may differ from the TB 1.0 email-based path).

## [v0.1.5] — 2026-04-23

### Added — Terminal-Bench-Core v0.1.1 result documentation

- **little-coder on Terminal-Bench scored 32 / 80 = 40.0 %** on the full leaderboard-valid `terminal-bench-core@0.1.1` set. Single attempt per task, 6 h 50 min wall clock on an 8 GB RTX 5070 Laptop GPU.
- Run ID `leaderboard-2026-04-23__00-14-03`, executed with [`v0.1.4`](https://github.com/itayinbarr/little-coder/releases/tag/v0.1.4) commit `f4c1b4e`.
- Full write-up with passed/failed task breakdown, turn-cap analysis, extension-activity telemetry, thinking-budget correlation, and v0.2 levers: [`docs/benchmark-terminal-bench-v0.1.1.md`](docs/benchmark-terminal-bench-v0.1.1.md).
- README headline section now lists the TB result alongside the Polyglot headlines.

### Key empirical findings from the run

- The v0.1.4 `max_turns` bump (25 → 40) was empirically correct: cap-hits dropped from ~20 / 80 (projected at 25) to **8 / 80** at 40, and the 72 non-cap tasks passed at **43 %**.
- `skill-inject` fires on 71 / 80 tasks (first runtime-verified evidence that the error-recovery / recency / intent selection is actively engaging per turn — previously silent pre-v0.1.4).
- `thinking-budget` caps fired on 11 tasks — **all 11 failed**. Either selection bias (hard tasks think more, also fail more) or the 3000-token cap is cutting productive reasoning. The v0.2 experiment is to bump TB `thinking_budget` to 5000 and re-run.
- Quality-monitor corrections fired 57 times across 28 tasks, but none of the top-10-most-corrected tasks passed. On TB's long-horizon container debugging, mid-trajectory recovery is harder than on Polyglot.

### Known diagnostic gaps (for v0.2)

- `AgentResult.total_input_tokens` / `total_output_tokens` come through as `0` — the TB adapter doesn't forward pi-ai's usage reports. Cosmetic for leaderboard display but worth fixing.
- 12 failures were `agent_timeout` (harness wall clock), not `unset` (wrong answer) — these are tasks where turn count is fine but each turn is slow.
- `blind-maze-explorer-algorithm.*` (all three variants) failed despite passing the simpler `blind-maze-explorer-5x5` — candidate for a maze-search knowledge entry.

## [v0.1.4] — 2026-04-23

### Added — extension-activity observability

Extensions that were previously silent now emit `ctx.ui.notify` events per decision. The RPC client captures them, the TB adapter persists them per-task, and `tb_status.sh` aggregates them. This closes the diagnostic gap surfaced while the first leaderboard run was in flight — specifically, there was no way to confirm that `skill-inject`'s error-recovery priority was actually firing on failed tool calls.

- `skill-inject` — emits `skill-inject: +N [tool,tool,…]` whenever it injects; captures error-recovery vs recency vs intent selection for later analysis.
- `knowledge-inject` — emits `knowledge-inject: +N [topic,topic,…]` when a knowledge entry scores ≥ threshold and fits the budget.
- Existing `thinking-budget`, `quality-monitor`, `turn-cap`, `evidence-compact`, `output-parser` notify events were already there, now surfaced in the metrics.
- `benchmarks/rpc_client.py::PiRpc.notifications()` — new public method returning accumulated notify events.
- `benchmarks/tb_adapter/little_coder_agent.py` — writes a `=== pi notifications (N) ===` block to each task's `little_coder.log`.
- `benchmarks/tb_status.sh` — new `── metrics ──` section: tool calls per task (avg/median/min/max), turn-cap hits, tool breakdown, per-extension fire counts. Gracefully prints `N/A` for runs launched against pre-0.1.4 code.

### Changed — Terminal-Bench turn-cap: 25 → 40

`benchmark_overrides.terminal_bench.max_turns` raised from **25 to 40** in `.pi/settings.json`, and the default `LittleCoderAgent(max_turns=)` kwarg bumped to match.

Empirical basis: the first 10 tasks of the v0.1.1 leaderboard-valid run hit 25 calls in **5/10 cases** — all five were on failed tasks, strongly suggesting the cap (not the model) was the binding constraint. The 2 passes used 15 and 23 turns, both under 25 and well under 40. The new headroom costs nothing on passes and gives failing trajectories room to recover.

### Does not change

- `gaia` max_turns remains at 30 (different workload, different budget — revisit if GAIA fails similarly).
- Polyglot has no `max_turns` override (Python runs use pi's default, typically ~50).
- Tool schemas, protocol, environment-variable names, other benchmark_overrides fields.

## [v0.1.3] — 2026-04-22

### Added

- `benchmarks/tb_status.sh` — one-shot status dump for an in-flight Terminal-Bench run. Prints process health, elapsed/ETA, completed/remaining counts, current accuracy, per-task pass/fail list, and the currently in-flight container. Auto-detects the newest `leaderboard-*` or `full-*` run dir; accepts an explicit run-id as an argument or `RUN_ID` env var.

## [v0.1.2] — 2026-04-22

### Changed

- **Whitepaper link consolidated to Substack.** Every pointer that used to reference `docs/whitepaper.md` now points at the canonical published version: _[Honey, I Shrunk the Coding Agent](https://open.substack.com/pub/itayinbarr/p/honey-i-shrunk-the-coding-agent)_. The local `docs/whitepaper.md` stays in the repo as a historical artifact (git-based reproduction still works), but README, CHANGELOG `[v0.0.2]`, `docs/architecture.md`, `docs/benchmark-reproduction.md`, and the BibTeX `howpublished` field all direct readers to Substack.

### Community issues from the v0.0.x era — resolved by v0.1.0

The pi port addressed several open issues from the pre-0.1.0 Python codebase:

- [#2](https://github.com/itayinbarr/little-coder/issues/2) _"Unhandled errors when Ollama is not running + crash on accidental shell commands"_ (advaitian). Both failure modes are gone in v0.1.0:
  - Provider connection errors (Ollama / llama.cpp unreachable) surface through pi-ai's typed error path and pi's TUI error rendering — no crash, clear message.
  - Accidental shell-command-as-prompt (`ls -alrt`) is sent to the model as ordinary input; pi treats it as a user message rather than executing. The explicit `!command` editor prefix is the opt-in shell channel.
- [#3](https://github.com/itayinbarr/little-coder/issues/3) _"Context handling with llama-server"_ (cmhamiche). v0.0.x hardcoded context limits in `local/config.py`; v0.1.0 reads them from `.pi/settings.json`'s `little_coder.model_profiles.<provider>/<model>.context_limit`, which users can freely override (32 K default, 262 K is one settings edit away). Matches whatever `llama-server -c <N>` is serving.
- [#4](https://github.com/itayinbarr/little-coder/issues/4) _"multiple custom providers?"_ (mpetruc). `pi.registerProvider()` composes — see `.pi/extensions/llama-cpp-provider/index.ts` in the repo, which registers both `llamacpp/*` and `ollama/*` in one file. Additional providers are added by extra `pi.registerProvider()` calls (or by dropping a `~/.pi/agent/models.json` entry, per pi's docs).

## [v0.1.1] — 2026-04-22

### Changed

- **Strip leftover `little-coder-pi` references.** The 0.1.0 cut had the working-name `little-coder-pi` leaking into a handful of cosmetic places. Everything now reads `little-coder`:
  - `AGENTS.md` H1.
  - `.pi/extensions/checkpoint/`: snapshot directory is now `~/.little-coder/checkpoints/<session>/` (was `~/.little-coder-pi/...`).
  - `.pi/extensions/extra-tools/`: `webfetch` User-Agent is now `little-coder/0.1`.
  - `.pi/extensions/browser/`: Playwright launcher User-Agent reads `Mozilla/5.0 (little-coder research agent)`.
  - `.pi/extensions/hello/`: startup notify message.
  - `benchmarks/tb_adapter/`: module docstring + per-task log filename (`little_coder.log`).
  - `benchmarks/rpc_client.py`, `benchmarks/aider_polyglot.py`: module docstrings.
  - `package-lock.json`: `name` field (package.json was already `little-coder`).
- **Terminal-Bench adapter display name.** `LittleCoderAgent.name()` already returned `little-coder` in 0.1.0 (the leaderboard (agent × model) pair is unaffected), but the adapter class docstring and log filename now match.

### Does not change

- Behavior. 81 TypeScript tests + 4 Python tests still pass, `tsc --noEmit` clean.
- Tool schemas, JSON protocol names, environment-variable names (`LITTLE_CODER_*`), or the whitepaper's mechanism contracts.
- Any in-flight long-running job: the leaderboard TB run launched under 0.1.0 loaded its extension code at startup and continues writing to the old checkpoint path for its lifetime — cosmetic only, checkpoints are best-effort and independent of task results.

## [v0.1.0] — 2026-04-22

### Changed — architecture port to pi

v0.1.0 is a ground-up port of the agent from a hand-rolled Python substrate (CheetahClaws/ClawSpring-derived) onto **pi** ([`@mariozechner/pi-coding-agent`](https://github.com/badlogic/pi-mono) v0.68.1). pi provides the agent loop, multi-provider abstraction, TUI, compaction, session tree, and extension model; little-coder rebuilds every small-model mechanism on top of it as first-class pi extensions. The whitepaper's claim about scaffold-model fit is preserved — nothing that the paper or the v0.0.5 78.67 % run depended on is dropped.

**For reproducing the original paper result, check out tag [`v0.0.2`](https://github.com/itayinbarr/little-coder/releases/tag/v0.0.2) (commit `1d62bde`)** — the Python codebase that produced the 45.56 % mean is preserved at that tag. The 78.67 % headline is preserved at [`v0.0.5`](https://github.com/itayinbarr/little-coder/releases/tag/v0.0.5).

### Added — fifteen pi extensions under `.pi/extensions/`

- `llama-cpp-provider` — registers `llamacpp/*` and `ollama/*` as OpenAI-compat providers via `pi.registerProvider()`. `LLAMACPP_BASE_URL` / `OLLAMA_BASE_URL` env overrides.
- `write-guard` — overrides pi's built-in `write` tool with the exact Python `_write` refusal string, directing the model to `edit` on existing files.
- `extra-tools` — registers `glob`, `webfetch`, `websearch` (pi already ships `grep` and `find`).
- `skill-inject` — hooks `before_agent_start`, runs the 3-priority selector (error recovery > recency > intent, `_INTENT_MAP` exact port) and appends a `## Tool Usage Guidance` block within the configured token budget.
- `knowledge-inject` — scores algorithm cheat sheets against the user prompt (word=1.0, bigram=2.0, threshold=2.0); publishes `requires_tools` back onto `systemPromptOptions.littleCoder` so skill-inject can cross-reference.
- `output-parser` — exposes `repairJson` + `parseTextToolCalls` (fenced ` `tool ``/`json` `` blocks, `<tool_call>` tags, bare JSON, trailing-comma/single-quote/missing-brace repair, JSON string newline re-escape). Hooks `turn_end` to detect text-embedded tool calls and nudge the model back onto native calling.
- `quality-monitor` — ports `assess_response` + `build_correction_message`. Detects empty responses, hallucinated tool names, repeated-call loops, and malformed-args sentinels; queues a correction via `pi.sendUserMessage({deliverAs: "followUp"})`, capped at 2 consecutive corrections.
- `thinking-budget` — counts `thinking_delta` chars per turn; at `ceil(chars/3.5) > budget` aborts the turn, flips `thinkingLevel` to `"off"`, and queues a "commit to an implementation" follow-up.
- `permission-gate` — ports `_SAFE_PREFIXES` bash whitelist (ls/cat/git log/status/diff, find, grep, rg, python, etc.). Blocks non-whitelisted bash in `auto`/`manual` mode; `accept-all` passes everything.
- `checkpoint` — first-write-wins file snapshots to `~/.little-coder/checkpoints/<session>/` before Write/Edit.
- `tool-gating` — execution-level enforcement of `LITTLE_CODER_ALLOWED_TOOLS` + publishes the list on `systemPromptOptions.littleCoder.allowedTools` so skill-inject filters its budget to the allowed subset.
- `turn-cap` — hard `max_turns` early-break via `turn_start` counter + `ctx.abort()`.
- `benchmark-profiles` — reads `.pi/settings.json`'s `little_coder.model_profiles` + `benchmark_overrides.{terminal_bench,gaia}` and publishes resolved values on `systemPromptOptions.littleCoder`; also sets `temperature` on the outgoing provider payload via `before_provider_request` (pi-ai defaults otherwise).
- `browser` — Playwright-powered `BrowserNavigate`/`Click`/`Type`/`Scroll`/`Extract`/`Back`/`History` with per-session lazy `Page`, inlined Readability JS, 2 KB chunked extract with `{cursor, next, has_more}` footer, graceful degradation when Playwright isn't installed.
- `evidence` — `EvidenceAdd`/`Get`/`List` with per-session in-memory store, 1 KB snippet cap, UUID entry IDs.
- `evidence-compact` — on `session_compact` emits the `[Preserved evidence from earlier in the conversation follows.]` bridge follow-up with entry count. The Python version's `_PRESERVE_TOOL_NAMES` set is architecturally unnecessary in the TS port (evidence lives in extension state, not message history).

### Added — Python RPC harnesses (`benchmarks/`)

- `rpc_client.py::PiRpc` — spawns `pi --mode rpc --no-session` with explicit `-e <abs_path>` for every extension (pi's auto-discovery scans only `cwd/.pi/extensions/`, which fails when pi's cwd is an exercise directory). Demuxes events vs responses vs `extension_ui_request` on a reader thread; handles the TB shell-proxy sidecar. Passes pi's `--tools` flag when `allowed_tools` is set so tool _schemas_ (not just execution) match the Python `_filtered_schemas()` behavior.
- `aider_polyglot.py` — Polyglot driver with per-language descriptors (Python wired, others copy verbatim from the v0.0.5 tag). Retry enabled by default. Results flushed atomically.
- `tb_adapter/little_coder_agent.py` — Terminal-Bench `BaseAgent` subclass, still Python, spawns `PiRpc(tb_mode=True, tb_shell_handler=...)` and proxies `__LC_TB_SHELL__` requests through a `_TmuxShellProxy` that ports the Python `_exec_tmux` staged-script sentinel-wrapper strategy verbatim.
- `gaia_scorer.py` — unchanged Python scorer.
- `smoke.py` + `test_rpc_client.py` — end-to-end smoke tester and pytest suite for the RPC client.

### Added — documentation

- `AGENTS.md` — pi's project system prompt (replaces Python `context.py`'s SYSTEM_PROMPT_TEMPLATE).
- `models.json` — reference/documentation copy of the provider registration; `.pi/extensions/llama-cpp-provider/` is the canonical source.
- `.pi/settings.json` — per-model profiles including `benchmark_overrides.terminal_bench` (`thinking_budget: 3000, max_turns: 25, temperature: 0.2`) and `benchmark_overrides.gaia` (`thinking_budget: 2000, max_turns: 30, temperature: 0.4, context_limit: 65536`).

### Removed

- The entire Python implementation: top-level `agent.py`, `tools.py`, `context.py`, `compaction.py`, `config.py`, `providers.py`, `theme.py`, `workspace.py`, `cloudsave.py`, `little_coder.py`, `demo.py`, `memory.py`, `skills.py`, `status_line.py`, `subagent.py`, `tool_registry.py`.
- Python subsystems: `local/`, `memory/`, `multi_agent/`, `skill/` (replaced by `skills/`), `mcp/`, `plugin/`, `modular/`, `task/`, `checkpoint/`, `voice/`, `video/`, `demos/`.
- Python tests under `tests/`, build files `pyproject.toml`, `requirements.txt`.
- Deliberately not ported (out of scope for 0.1.0): sub-agent spawn/manage (`multi_agent/`), MCP client (`mcp/`), persistent memory (`memory/`), task tracker (`task/`), plugin system (`plugin/`), voice input, cloud session sync. These were already peripheral to the whitepaper's result path; users who need them can check out `v0.0.5`.
- Deferred (not strictly a removal — a scope-cut for 0.1.0): `deliberate.py`-style parallel reasoning branches on failure. The pi port relies on `quality-monitor`'s correction follow-up path for between-turn recovery.

### Validation

- **TypeScript:** 81 unit tests across 11 files, `tsc --noEmit` clean.
- **Python:** 4 pytest tests covering PiRpc startup, extension enumeration, env propagation.
- **End-to-end on `llamacpp/qwen3.6-35b-a3b`** (same config as v0.0.5):

| Exercise                 | Difficulty          | Port result        | Python run1 baseline         |
| ------------------------ | ------------------- | ------------------ | ---------------------------- |
| affine-cipher            | easy                | pass_1 / 42.5 s    | pass_1 / 120.6 s (−65 %)     |
| bottle-song              | moderate            | pass_1 / 79.6 s    | pass_1 / 127.2 s (−37 %)     |
| book-store               | hard-but-35B-passed | pass_1 / 73.9 s    | fail / 734 s                 |
| pov                      | hard                | fail / 131 s       | pass_1 / 401 s               |
| variable-length-quantity | hard                | pass_1 / 109 s     | pass_2 / 432 s (−4× attempt) |
| connect                  | hard                | fail / 326 s       | fail / 739 s                 |
| zipper                   | hard                | **pass_1 / 130 s** | fail / 670 s                 |
| wordy                    | hard                | pass_1 / 113 s     | fail / 370 s                 |

Net **6 / 8 = 75 %** on a deliberately-hard subset vs Python run1's 4 / 8 = 50 %. Two exercises Python run1 failed (`zipper`, `wordy`) now pass; one (`pov`) remains a regression within stochastic-variance territory on a tree-rerooting edge case.

### Fixed — two regressions caught during validation

- **Temperature was not reaching the model.** `benchmark-profiles` resolved `profile.temperature = 0.3` but nothing set it on the pi-ai payload. Fixed by having `before_provider_request` **return** a new payload with temperature injected (mutating in place is discarded — pi only adopts returned values). The fix turned `zipper` from fail to pass_1.
- **Tool schemas weren't filtered by `_allowed_tools`.** `tool-gating` blocked execution but pi still presented all registered schemas to the model. Fixed by having `PiRpc` pass pi's `--tools` CLI flag when `allowed_tools` is set; execution-level blocking in the extension stays for defense in depth.

## [v0.0.5] — 2026-04-22

### Added

- **Full Aider Polyglot benchmark run on Qwen3.6-35B-A3B.** 225-exercise end-to-end run scoring **177 / 225 = 78.67 %** with `llamacpp/qwen3.6-35b-a3b` (Qwen3.6-35B-A3B UD-Q4_K_M, 22 GB) via llama.cpp on an 8 GB laptop GPU, no network calls. That's **+33.1 pp over the Qwen3.5 9B two-run mean** (45.56 %) and places little-coder well inside the public leaderboard's top-10 band.
- Per-language results: JavaScript 89.8 %, Python 88.2 %, C++ 84.6 %, Java 76.6 %, Go 74.4 %, Rust 53.3 %. Every language improved by at least +23 pp vs the Qwen3.5 9B baseline.
- 63 exercises flipped `fail → pass` vs both historical Qwen3.5 9B runs; only 4 regressed in the same sense (16 : 1 progression-to-regression ratio) — the improvement is systematic, not stochastic.
- Full write-up with per-language tables, retry-recovery analysis, exercise-level stability, persistent cross-language failures, tool-use metrics, and reproduction instructions: [`docs/benchmark-qwen3.6-35b-a3b.md`](docs/benchmark-qwen3.6-35b-a3b.md).
- Raw per-exercise results: [`benchmarks/results_full_polyglot_run3.json`](benchmarks/results_full_polyglot_run3.json).

### Setup notes for reproducing

- Model: `unsloth/Qwen3.6-35B-A3B-GGUF` `UD-Q4_K_M`
- Serving: llama.cpp built from source, CUDA 13.1, `-DCMAKE_CUDA_ARCHITECTURES=120` (Blackwell)
- Launch: `-ngl 99 --n-cpu-moe 999 --flash-attn on --jinja -c 32768 -t 16` — the `--n-cpu-moe 999` flag is the key VRAM trick (keeps expert weights in RAM; only attention + shared-expert occupy VRAM → fits the whole 35B in 8 GB GPU headroom).
- Agent config: default v0.0.4 little-coder profile for `qwen3.6-35b-a3b` in `local/config.py`, small-model optimizations ON, 32 K context, thinking budget 2048 tokens.
- Runtime: ~27 h cumulative wall-clock across the 225 exercises; sustained ~38 tokens/s during generation.

## [v0.0.4] — 2026-04-21

### Fixed

- `/config` REPL command crashed with `TypeError: Object of type function is not JSON serializable` when the in-memory config held any callable value. The display dict now skips callables and keys that start with `_` alongside the existing `api_key` filter. Reported and authored by [@advaitian](https://github.com/advaitian) in [#1](https://github.com/itayinbarr/little-coder/issues/1); applied in [e9d0bf8](https://github.com/itayinbarr/little-coder/commit/e9d0bf8).

## [v0.0.3] — 2026-04-20

### Added

- **llama.cpp provider** (`llamacpp/...`). `llama-server`'s `/v1/chat/completions` endpoint is a drop-in backend alongside Ollama — no new streaming code, it reuses the OpenAI-compatible path. Point at any loaded GGUF via the `llamacpp/<name>` model prefix. Default endpoint `http://localhost:8888/v1`, overridable with `LLAMACPP_BASE_URL` or `config["llamacpp_base_url"]`.
- **Qwen3.6-35B-A3B model profile** in `local/config.py`. The April 2026 Qwen sparse-MoE (35B total / 3B active, 256 experts, native 262K context) is now a first-class supported model.

### Benchmark result for v0.0.3

- On a consumer laptop (RTX 5070 Laptop 8 GB VRAM Blackwell, i9-14900HX, 32 GB RAM) with llama.cpp + `--n-cpu-moe 999`, `Qwen3.6-35B-A3B UD-Q4_K_M` runs at **38.55 tok/s** generation, **77.94 tok/s** prompt processing. This is comparable to dense-9B speeds despite 4× the parameter count, because MoE keeps compute proportional to the 3B active params while experts stream from RAM.
- The `python/book-store` exercise — which failed Qwen3.5 9B in both full polyglot runs reported in v0.0.2 — **passes on the first attempt** in 86.1 s with `llamacpp/qwen3.6-35b-a3b`. The model correctly identifies the non-obvious `(5, 3) → (4, 4)` grouping optimization (two groups of 4 at 20% off beat a group of 5 at 25% off plus a group of 3 at 10% off) that the greedy solution gets wrong.

### Changed

- `providers.py` header comment and provider list updated to include `llamacpp`.
- Built-in prefix auto-detection still recognises `qwen...` as the Alibaba DashScope cloud provider; use the explicit `llamacpp/` prefix to route a local Qwen GGUF to llama.cpp.

### Preserved

- **Ollama remains the default local backend**. No changes to `stream_ollama()`, its thinking-budget-cap mechanism, the Ollama provider entry, the auto-detect prefixes for `llama/mistral/phi/gemma`, the `/api/chat` streaming path, or `OLLAMA_BASE_URL` env handling. Existing `ollama/...` model IDs continue to work unchanged.
- All tool contracts (Read / Write / Edit / Bash / Glob / Grep / Skill / SubAgent) and the Write-vs-Edit invariant are unchanged.

### Setup pointers

- Build llama.cpp from source with CUDA support (on Blackwell set `-DCMAKE_CUDA_ARCHITECTURES=120`). Prebuilt releases may not yet include the Gated DeltaNet operators required by Qwen3.6.
- Launch `llama-server` with `-ngl 99 --n-cpu-moe 999 --flash-attn on --jinja` for the A3B model. The `--n-cpu-moe` flag keeps expert weights in RAM and puts only attention + shared expert on GPU — the trick that lets 35B total params run on 8 GB VRAM.
- See the provider docstring at the top of [`providers.py`](providers.py) for the full model-string grammar.

## [v0.0.2] — 2026-04-19

### Headline result

- `ollama/qwen3.5` (9.7B, 6.6 GB) + little-coder scored **45.56% mean (±0.94pp)** across two complete 225-exercise Aider Polyglot runs on a consumer laptop with no network calls. On the public leaderboard this sits above `gpt-4.5-preview` (44.9%) and `gpt-oss-120b high` (41.8%). A matched-model vanilla Aider baseline reached 19.11%.

### Initial public release

- Skill-augmented agent loop for small local models (gemma3, gemma4, qwen3, qwen3.5, qwen2.5, llama3.2, phi4-mini).
- Ollama provider with thinking-budget cap (stream-level token counting → abort at budget → retry with `think:false`) to prevent reasoning models from hanging on hard problems while preserving their partial reasoning.
- Multi-provider support (anthropic / openai / gemini / kimi / qwen / zhipu / deepseek / minimax / ollama / lmstudio / custom).
- 8 core tools + Write-vs-Edit tool invariant.
- Aider Polyglot benchmark harness (`benchmarks/aider_polyglot.py`) with per-language transforms, atomic resumable results, and per-run status dashboard.
- Full paper: [_Honey, I Shrunk the Coding Agent_ on Substack](https://open.substack.com/pub/itayinbarr/p/honey-i-shrunk-the-coding-agent); two-run reproduction report at [`docs/benchmark-reproduction.md`](docs/benchmark-reproduction.md).
