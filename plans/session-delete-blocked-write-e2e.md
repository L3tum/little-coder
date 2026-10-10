# E2E pin: gate-blocked writes are never deletable via `delete`

**Status:** DONE (2026-07, implemented and green — see "Outcome" at the
bottom for what the first real runs taught us).
**Triggered by:** themed review of the `delete` tool (2026-07), synthesis finding
"core fail-closed invariant rests on a pi agent-loop implementation detail".

## Why this pin matters

The `delete` tool's safety invariant — _only files successfully `write`-created in
the current session are deletable_ — has two halves:

1. **Extension side (pinned in-repo, green):** the extension registers no
   `tool_call` handler (structural), and its `tool_result` handler ignores
   `isError` results and blocked-result shapes (behavioral) —
   `session-delete/session-delete.test.ts`.
2. **pi agent-loop side (NOT pinned in-repo):** gate-blocked tool calls take the
   loop's _immediate-result_ path, which skips `afterToolCall`, so no
   `tool_result` extension event is ever emitted for them (verified read-only
   against pi's agent-loop source during the review). If a future pi upgrade
   changed that, a blocked write could in principle reach the tracker — and the
   extension-side pin would only save us if the block result also arrived with
   `isError: true`.

This plan covers half 2 with a real child process.

## Approach

New script `scripts/session-delete-blocked-write-e2e.mjs`, modeled on
`scripts/concurrency-queued-crash-e2e.mjs` (same spawn/RPC scaffolding:
`spawn(process.execPath, [PI_ENTRY, "--mode", "rpc", ...])` with a hermetic
`PI_CODING_AGENT_DIR`), but with a **live mock model** instead of a dead endpoint:

1. Start a small in-process OpenAI-compatible HTTP server (no new deps — plain
   `node:http` in the script, cf. the RPC client in `benchmarks/` for the request
   shape) that scripts exactly two model turns:
   - Turn 1: emit a `write` tool call for `.env` in a scratch project dir (the
     security gate hard-blocks it → immediate error result).
   - Turn 2 (after receiving the error result): emit a `delete` tool call for the
     same `.env` path.
2. Spawn the child against a scratch project containing a real pre-existing
   `.env` file, with the repo's `.pi/extensions` active.
3. Drive the turns over the RPC channel and collect the session JSONL.

### Acceptance criteria (script exits non-zero on any miss)

- **C1** the child runs and the session JSONL records a `write` toolResult for
  `.env` with an error containing `Protected path` (the gate fired).
- **C2** the session JSONL records a `delete` toolResult for `.env` with an
  error containing `Delete refused` — i.e. the blocked write was **never
  tracked** (the invariant, end to end).
- **C3** the on-disk `.env` is byte-identical to before.
- **C4 (positive control):** a second scratch project where turn 1 is an
  _allowed_ `write` (e.g. `scratch.md`) and turn 2 a `delete` of it must SUCCEED
  — proves the mock drives real execution, so C2 cannot be a false pass from a
  globally-broken tracker.

### Open unknowns (resolve during implementation)

- Exact provider config that points pi's LLM client at the local mock
  (check how `webui:e2e` / the RPC benchmark select model + base URL; likely a
  `llamacpp/`-style model name + `*_BASE_URL` env, or an OpenAI-compat model id).
- The precise tool-call JSON shape the loop expects from the mock (copy from a
  recorded RPC transcript if needed).

## Wiring

- `package.json`: `"test:session-delete-blocked-write": "node scripts/session-delete-blocked-write-e2e.mjs"`.
- Keep it OUT of `test:all` initially (it spawns a full child + mock server);
  promote to CI once stable.
- CHANGELOG (Unreleased → Added or Changed, terse): "E2E pin for the
  session-delete blocked-write invariant".

## Effort

~0.5 day. No production code changes expected; if the child shows the invariant
violated, that is a real pi-upgrade signal and this plan turns into a fix.

## Outcome (implemented 2026-07)

`scripts/session-delete-blocked-write-e2e.mjs` (~550 lines, zero new deps):

- **Mock model:** plain `node:http` SSE server speaking just enough of the
  OpenAI chat-completions streaming protocol for pi-ai's
  `openai-completions` path (model `llamacpp/Qwen` via the repo's
  `llama-cpp-provider` extension + `LLAMACPP_BASE_URL`). Content-addressed
  turn table (matches on the tool-call ids present in each request body) so
  client retries can't desync the script.
- **Child:** the real bundled pi CLI in `--mode rpc` (note: the RPC
  dispatcher switches on the request's `type` field, not `method`),
  hermetic `PI_CODING_AGENT_DIR` + scratch project cwd, extensions loaded
  via `-e` (llama-cpp-provider, session-delete, security, write-guard,
  permission-gate). Session file path comes from `get_state().data.sessionFile`.
- **Scenarios:** A (blocked `write .env` → blocked `delete .env`; C1–C3),
  A2 (failed write `notes.md/sub.md` via mkdir ENOTDIR → unmasked tracker
  refusals), B (positive control: successful scratch write IS deletable).

### What the first runs taught us (the C2 reality check)

1. **The plan's C2 prediction was wrong about WHICH gate answers.**
   `delete .env` is intercepted by the security gate at `tool_call` with
   "Protected path" — protected paths win in every mode, so the gate fires
   BEFORE the session-delete tracker ever runs. The plan's "Delete refused"
   would only be observable for never-written files that are NOT protected.
   The E2E asserts the gate-blocked reason for C2 and moved the
   tracker-level refusal into the unmasked Scenario A2 (workspace-internal,
   unprotected paths, where no gate shadows the tracker).
2. **Scenario A2 is the sharp pin.** It proves the tracker is never armed by
   a failed write: if a future pi upgrade emitted a trackable `tool_result`
   for a failed/blocked write, the A2 delete would pass the tracker and
   report "Already deleted" (unlink ENOENT) instead of "Delete refused" — a
   distinguishable regression signal. The `.env` case cannot prove this on
   its own (the security gate shadows the tracker for protected paths).
3. **`isError` persistence nuance (observed, documented in the script):** a
   tool that RETURNS `isError: true` without throwing is persisted with
   `isError: false` on the installed pi runtime (`executePreparedToolCall`
   hardcodes `false` unless execute throws). The model-visible contract for a
   refused delete is the CONTENT text ("Delete refused …"), which the E2E and
   unit tests pin. Gate-blocked calls (immediate path) DO persist with
   `isError: true` (C1b).

**Result:** 20/20 checks green (Scenario A: C1a–C2c + C3; Scenario A2: the unmasked tracker pin A2-1a–A2-3d; Scenario B positive control: C4a–C4e). `npm run test:session-delete-blocked-write`
runs it in ~25 s; kept out of `test:all` (spawns a full child) per the
Wiring section.
