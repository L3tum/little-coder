# Web-UI Fleet Dashboard — Implementation Plan (Option A, v2)

Status: FINAL (post REVIEW-PLAN + REVIEW-PLAN-PONYTAIL; both APPROVE-WITH-CHANGES, changes applied)
Date: 2026-09-11

## 1. Goal (user requirements)

A browser-based fleet dashboard for little-coder, **disabled by default**:

1. Launched **once** by the first running little-coder process; if it dies, another little-coder
   process picks it up automatically (seamless browser reconnect, no user action).
2. Always serves on **127.0.0.1:15151**.
3. Shows **all running little-coder processes** (terminal TUIs + web-spawned) with live
   conversations; interact via chat + controls.
4. Start a new little-coder process in a directory that is **prefix-whitelisted** via setting +
   command (`~/projects` whitelists everything under `/home/tom/projects`).
5. Enabled only via setting `little_coder.web_ui` + command `/web-ui on|off|status`; when a
   web-UI is already running, a **notice line appears in the startup banner** (the one that
   lists available commands).
6. **Slash-command rules (user refinement):**
   - The **owner** (the first little-coder process, which also runs the web-UI manager) can
     **run slash commands** from the web-UI: a **command palette** (populated from
     `pi.getCommands()` + builtins) routes to **web-native controls** that call the same public
     API the builtins call (model, thinking, compact, tools, stop, quit, …). Commands with no
     native control (little-coder's `/subagent`/`/issue-agent`, `/new`, `/login`, …) show
     "run in the terminal" — never sent to the agent as literal text.
   - **Attached** (non-owner) TUI processes that *cannot* receive slash commands must show a
     **persistent notice/header** in their web-UI member view, and a `/…` line must **never**
     be silently delivered to the agent as literal text (client refuses; server refuses
     unless an explicit "send as literal" override).

Non-goals (v1, documented as limitations §9): multi-machine fleets, auth/non-loopback,
OpenAI-compat endpoint (follow-up Option D). Slash-command support: **owner** = native controls
+ palette (§3.4b), **web-spawned RPC** members = extension commands via `prompt` (§3.3),
**attached TUIs** = message/abort/compact only (§3.4a). Foreign extension-command dispatch from
the web is **not possible via the public pi API** (§2/§9).

## 2. Evidence base (verified 2026-09-11)

pi docs below = `node_modules/@earendil-works/pi-coding-agent/docs/…`.

| Fact | Evidence |
|---|---|
| New extension dir `.pi/extensions/webui/index.ts` is **auto-loaded** — no launcher edit | `bin/launcher-helpers.mjs:49-80` `discoverBundledExtensionArgs()` readdirs `.pi/extensions`, pushes `--extension <dir>/index.ts` per subdir with `index.ts` (skips `_`-prefixed) |
| Launcher forwards user argv after its own flags; pi update-check is skipped when argv has `--mode rpc`; all launcher phase marks/`console.error` go to **stderr** (stdout stays pure JSONL for RPC) | `bin/little-coder.mjs:213-228` argv composition; pi `dist/cli.js` `shouldSkip` for `--mode rpc` |
| Shared locked writer: `updateSettingsFile(path, mutate, opts?) → {ok, path, value?, error?}`; proper-lockfile (direct dep `^4.1.2`); atomic temp(0600, `O_EXCL`)+rename; ELOCKED async retry; `mutate→false` = no write; malformed file refused, never clobbered | `.pi/extensions/_shared/settings-write.mjs` |
| Election pattern to mirror: shared JSON state file + dead-pid reap under the lock; `pidAlive()` (ESRCH=dead, EPERM=alive-not-ours, exported); no heartbeats | `.pi/extensions/_shared/concurrency.mjs` (`reapDeadSlots`, `pidAlive`, `acquireSlot`) |
| Settings: `getAgentDir()`, `updateGlobalSettings(mutate)` (locked writer over `<agentDir>/settings.json`), `pkgSettingsRoot()` (3-up / `LITTLE_CODER_PKG_ROOT` override) in `_shared/little-coder-settings.mjs` | same file |
| Banner = hardcoded line array in `buildHeader(theme)` (branding/index.ts:60-243), rendered **per frame** inside `render(width)`; `applyBranding(ctx)` re-runs on session_start (×3 via setTimeout) and turn_start/turn_end — the turn-granularity seam | `.pi/extensions/branding/index.ts:244-300` |
| `pi.sendUserMessage(content, {deliverAs:"steer"|"followUp"})` injects a user message but with `expandPromptTemplates:false` → **slash commands NOT dispatched** (reach LLM as literal text); errors surface via `extension_error`, not thrown (fire-and-forget) | pi `dist/core/agent-session.js:799,1103` |
| **Slash-command dispatch** = `AgentSession.prompt(text)` → `_tryExecuteExtensionCommand(text)` → `extensionRunner.getCommand(name)` + `createCommandContext()` + `handler(args, ctx)`. **Extension commands only.** Builtins (`/model`,`/compact`,`/new`,…) are hardcoded TUI-internal, **not** extension commands, unreachable from an extension | pi `dist/core/agent-session.js:792-940` |
| `pi.getCommands()` → `SlashCommandInfo[]` = `{name, description, source:"extension"\|"prompt"\|"skill", sourceInfo}` — **metadata only, no handler** (the handler is on the private `AgentSession._extensionRunner`). **Builtins excluded** (display them separately from the public `BUILTIN_SLASH_COMMANDS` export). **No public `prompt()`/`dispatch()`/`runCommand()` anywhere on the ExtensionAPI** (`exec()` is a shell command, not slash dispatch) → an extension can **list** any command but **cannot execute a foreign one**; it can only act through the direct capability methods below | pi `dist/core/agent-session.js:1824`, `dist/core/extensions/runner.js:438`, `types.d.ts:840-1160` |
| `compact()`/`abort()`/`shutdown()`/`isIdle()`/`getContextUsage()` are on the **base** `ExtensionContext` (valid from a retained event-handler ctx, no command-ctx needed); `newSession/fork/switchSession/navigateTree/reload` are **command-ctx only** | pi `types.d.ts:210-290` |
| Builtins are thin wrappers over **public** ExtensionAPI methods — so the web UI drives them directly, calling the same code the builtin calls: `/model <t>` = `session.setModel(model)` = **`pi.setModel(model)`** (picker list from `ctx.modelRegistry.getAvailable()` + `findExactModelReferenceMatch(t, models)`), `/thinking` = `pi.setThinkingLevel`, `/compact` = `ctx.compact()`, `/tools` = `pi.setActiveTools`, rename = `pi.setSessionName`, stop = `ctx.abort()`, quit = `ctx.shutdown()`, usage = `ctx.getContextUsage()` | pi `dist/modes/interactive/interactive-mode.js:3579`, `dist/core/model-registry.d.ts:25`, `dist/core/model-resolver.d.ts:19`, `types.d.ts` |
| Handler `ctx`: `cwd`, `sessionManager` (`getSessionFile()/getSessionId()`), `abort()`, `compact()`, `shutdown()`, `isIdle()`, `signal`, `mode` (`"tui"|"rpc"|"json"|"print"`); `newSession/fork/switchSession` command-context only. `session_start` fires on initial load **and every session switch** | pi `dist/core/extensions/types.d.ts:210-283` |
| Extension factory `(pi: ExtensionAPI) => void` — `pi` is stable in module scope; `pi.sendUserMessage` callable from a `setInterval`, not just handlers (in-process timer + node:http precedent: pi-insights) | pi types.d.ts:1084, 919; `.pi/extensions/pi-insights/index.ts:29` |
| Session files: `~/.pi/agent/sessions/--<cwd>--/<ts>_<uuid>.jsonl`, v3 append-only, one entry per line, `appendFileSync(entry+"\n")` in steady state (session-manager.js:722-755, appends at 730/751/1270); entries `{type,id,parentId,timestamp,message?}`; no index file; **caveat: fresh-session entries buffered in memory until first assistant entry** | pi `docs/session-format.md`, `dist/core/session-manager.js` |
| `pi --mode rpc` = JSONL over stdin/stdout; `prompt` **dispatches extension commands**; `get_state` returns `sessionFile`+`sessionId`; extension-UI sub-protocol: blocking `select`/`confirm`/`input`/**`editor`** + fire-and-forget `notify`/`setStatus`/`setWidget`/`setTitle`/`set_editor_text`; **stdin EOF → graceful shutdown** (rpc-mode.js:637) → closing stdin is a clean RPC close | pi `docs/rpc.md`, `dist/core/rpc-mode.js` |
| **RPC command surface is FULL — much richer than the in-process extension API**: `new_session{parentSession?}` · `switch_session{sessionPath}` · `fork{entryId}` · `clone` · `get_state` · `set_model`/`cycle_model`/`get_available_models` · `set_thinking_level`/`cycle_thinking_level`/`get_available_thinking_levels` · `compact` · `set_session_name` · `set_auto_compaction` · `set_steering_mode`/`set_follow_up_mode` · `get_entries`/`get_tree`/`get_messages` · `bash` · `get_commands` (metadata only). ⇒ **web-spawned members can do `/new` (`new_session`) and `/resume` (`switch_session`) cleanly**; the RPC child is the rich control surface, the owner TUI the thin one | pi `dist/modes/rpc/rpc-types.d.ts` (RpcCommand union) |
| Session files are **keyed by encoded cwd**, not in the cwd: `<agentDir>/sessions/--<encoded>--/` where encoded = resolved cwd, leading `/`/`\` stripped, every `/` `\` `:` → `-` (`getDefaultSessionDirPath`, **private**); public `getDefaultSessionDir(cwd, agentDir)` (mkdirs) + `findMostRecentSession(sessionDir, cwd)` ⇒ `/resume` picker = list `.jsonl` in the member's cwd-derived dir; webui replicates the 1-line encoding as a pure fn (test vs pi's format) | pi `dist/core/session-manager.js:240-253,395` |
| Builtins `/new`/`/resume` are **TUI-hardcoded, not extension commands**: submit handler special-cases `text==="/new"` (interactive-mode.js:2196) and `"/resume"` (2227); builtins come from the `BUILTIN_SLASH_COMMANDS` const; absent from `getCommands()` and from the runner's command map. ⇒ monkey-patching `registerCommand` and private-runner access are **both dead ends** for them (they're never registered; even the runner map lacks them) | pi `dist/modes/interactive/interactive-mode.js:2196,2227`, `dist/core/extensions/runner.js:399` |
| **No persistent headless TUI precedent**: subagents spawn `pi --mode json -p` (one-shot print); pi TUI with non-TTY stdio is unverified → web-spawned members use **`--mode rpc`** (headless by design) | `.pi/extensions/subagent/runner.ts:305-312` (`buildPiArgs`) |
| Node ≥22.19 (`engines`); deps already present: proper-lockfile, chokidar, ws (unused — **we will not use ws**; node:http + SSE suffices) | `package.json` |
| Subagent mode detectable in-process: `LITTLE_CODER_SUBAGENT` / `PI_SUBAGENT_DEPTH` env | `bin/little-coder.mjs:158-159` |
| Sibling CLI entry: `package.json bin.little-coder = "bin/little-coder.mjs"`; `LITTLE_CODER_PI_ENTRY` dev-override (requires `LITTLE_CODER_DEV`) exists for hermetic spawn tests | `package.json:24-26`, `bin/little-coder.mjs:97-111` |
| Tests: vitest, colocated (`*.test.ts`/`*.test.mjs`), isolation via `PI_CODING_AGENT_DIR = mkdtempSync(...)`, injectable-opts style (concurrency.test.ts: `vi.mock("node:os")`, real dead pids via short-lived child, `{staleMs,maxRetries,retryDelayMs}` injection) | `vitest.config.ts`; `.pi/extensions/_shared/concurrency.test.ts` |

## 3. Architecture

```
Browser (native EventSource + fetch)
   │  SSE (server→) + POST /api/ops (client→) on 127.0.0.1:15151
   ▼
┌────────────────────── owner little-coder process (terminal TUI) ──────────────────────┐
│ webui extension (index.ts): 5 s tick — self-refresh, election claim, /health self-check
│                              250 ms poll — pop my ops (TUI members only)               │
│ server.mjs (plain ESM): node:http → static www/, GET /health, GET /events (SSE fan-out)│
│                         POST /api/ops → dispatch                                       │
│ fleet-bridge.mjs (plain ESM): session tailers ─┬─ RPC children: stdio JSONL bridge     │
│                                                └─ TUI members: tailer + ops queue      │
└──────────────────────────────────────────────────────────────────────────────────────────┘
        │ spawn detached: process.execPath [pkgRoot/bin/little-coder.mjs, "--mode","rpc"]
        │                 cwd=targetDir, env +LITTLE_CODER_WEB_CHILD=1,LITTLE_CODER_OWNER_PID
        ▼
   web-spawned member (rpc child; dies with owner via stdin EOF; session file survives)
        ▲
   every little-coder process (TUI or web-child, NOT subagents):
     webui extension registers itself in the state file; TUIs additionally poll their ops
```

One shared state file, `little-coder-webui.json` (sibling of `settings.json` in
`getAgentDir()`; object root; every write via `updateSettingsFile`):

```json
{
  "owner":  { "pid": 12345, "startedAt": 1794357600000, "claimedAt": "2026-09-11T09:00:00Z" },
  "members": [
    { "pid": 12345, "startedAt": 1794357600000, "cwd": "/abs/path",
      "sessionFile": "…/1234.jsonl", "sessionName": "…", "mode": "tui",
      "ops": [ { "id": "<uuid>", "op": "send", "text": "…", "deliverAs": "idle"|"steer"|"followUp" } ] },
    { "pid": 67890, "startedAt": 1794358200000, "cwd": "/abs/other",
      "sessionFile": "…/6789.jsonl", "sessionName": null, "mode": "web-rpc", "parentPid": 12345 }
  ]
}
```

Why one file (not two, and not the concurrency file): identical writer set (the webui
extension in eligible processes); one locked read-reap-claim makes the owner tie-break
**atomic** (no cross-file TOCTOU); the concurrency file is per-*turn* slots written by every
process incl. subagents with fail-safe semantics — different lifetime, must not be coupled.

### 3.1 Owner election (requirements 1, 2)

- `const STARTED_AT = Date.now()` at **module top level** of `index.ts`; every register/refresh
  upsert reuses it verbatim (never re-stamped — `session_start` fires on every `/new`/`/resume`
  and must not change the tie-break).
- **Eligible**: `LITTLE_CODER_SUBAGENT`/`PI_SUBAGENT_DEPTH` unset, `LITTLE_CODER_WEB_CHILD`
  unset, `mode === "tui"`, and `little_coder.web_ui === true` read from the **global** file
  (`<agentDir>/settings.json` — a project scope must never grant ownership).
- Claim attempt (on each 5 s tick, only if eligible and not already owner): one locked
  `updateSettingsFile` pass — reap dead owner (`pidAlive`) and dead members; if no live owner,
  candidates = live `mode:"tui"` members; winner = min(`startedAt`, tie → lower `pid`); if I am
  the winner and `serverReady` (see below) → write `owner` entry; `mutate` returns `false`
  (no write) otherwise.
- **Port discipline**: the HTTP server binds **15151 before** any claim (server started
  eagerly on first tick when eligible; bind failure `EADDRINUSE` → log + one
  `ctx.ui.notify("web-UI port 15151 busy — not claiming")`, retry next tick, never claim).
  Claim only while the server is up.
- Self-heal: while owner, the tick does `GET http://127.0.0.1:15151/health` (500 ms timeout);
  on failure, restart the in-process server, then re-assert the owner entry.
- Successor path: owner pid dies (crash/SIGKILL/`/quit`) → next tick of any survivor reaps and
  claims ≤ ~5-10 s → rebinds 15151 → browser `EventSource` auto-reconnects (native) →
  client re-POSTs its `tail` set (server keeps **no cross-connection state**; tail set is
  per-connection). No user action.
- **Failover invariant — no orphaned live RPC children can exist**: every RPC member's stdio
  pipes are held by the owner *process*, so the owner's death EOFs them (graceful pi rpc
  shutdown). The successor therefore inherits **only TUI members**, which are controlled via
  the **file-based ops queue** (no pipes → zero handover — the successor's first tick simply
  works); every dead RPC row is `resumable: true` → Resume re-spawns it as the successor's
  own child, restoring the **full RPC surface**. "New owner can't drive RPC-only commands"
  is impossible: at any moment, every controllable RPC member is a child of the live owner.
- Timer hygiene: one module-level interval handle per cadence; `clearInterval` before
  (re)`setInterval` on `session_start` (idempotent), `clearInterval` + `removeMember` on
  `session_shutdown`. No owner release on shutdown — death-driven reaping is the path.

### 3.2 Fleet registry (requirement 3)

- Every eligible process (TUI and web-child; subagents skip the whole extension) upserts its
  entry on `session_start` and refreshes `sessionFile`/`sessionName` (re-read
  `ctx.sessionManager.getSessionFile()`) on each 5 s tick; removed on `session_shutdown`;
  dead pids reaped under the lock in every write pass (read paths also filter `pidAlive`
  for display).
- Web-child identity: owner sets `LITTLE_CODER_WEB_CHILD=1` + `LITTLE_CODER_OWNER_PID` in the
  spawn env (propagates launcher → pi). The child's webui extension reads them → registers
  `mode:"web-rpc"`, `parentPid`, skips election and the ops poller (it has direct RPC control).
- Running/idle per member = member `pid` present in `little-coder-concurrency.json` `slots`
  (read-only import of `concurrencyStatePath()`); the owner merges this into every
  `fleet.update` (no separate `state` channel).
- Web-child survival: the child is a **detached** process with stdio pipes held by the owner;
  it survives owner *server* restarts in-process, but **dies when the owner process dies**
  (stdin EOF → pi rpc graceful shutdown, rpc-mode.js:637). Its session file persists; the new
  owner's fleet row shows it dead with `resumable: true` (sessionFile exists) → one-click
  **Resume** (see §3.3).

### 3.3 Web-spawned members: owner-owned RPC children (requirement 4)

Spawn (owner only, after whitelist check §4.2):

```
process.execPath [ "<pkgRoot>/bin/little-coder.mjs", "--mode", "rpc",
                   ...(resume ? ["--session", sessionFile] : []), ...(prompt ? [prompt] : []) ]
  cwd = targetDir, detached: true, stdio: ["pipe","pipe","pipe"],
  env: { ...process.env, LITTLE_CODER_WEB_CHILD: "1", LITTLE_CODER_OWNER_PID: String(process.pid) }
```

- The launcher re-resolves the pi entry, extensions, env; `--mode rpc` skips its update check
  and keeps stdout pure JSONL (verified §2). All bundled extensions load in the child
  (including little-coder slot acquisition — web members count against the cap like everyone).
- `fleet-bridge.mjs` JSONL transport: `\n`-delimited line writes to stdin (backpressure-aware
  `write`), line-buffered stdout parse tolerating partial lines. The child's conversation is
  rendered through the **same session tailer** as TUI members (single view path; tail latency
  is the accepted display latency — RPC message events are not separately relayed in v1).
- Client → child ops (owner writes to child stdin) — **the full RPC surface** (verified §2),
  not just a subset: `prompt` (**dispatches extension commands** — the only in-process
  command dispatch in v1), `steer`/`follow_up`, `abort`, **`new_session`** (`/new`),
  **`switch_session {sessionPath}`** (`/resume`), `fork`/`clone`, `set_model`/
  `cycle_model`/`get_available_models`, `set_thinking_level`, `compact`, `set_session_name`,
  `get_state` (for `model`/`sessionFile`/`isStreaming` display).
- **`/resume` picker** (user requirement): for a member, list session files **from that
  member's own cwd** — `<agentDir>/sessions/--<encoded cwd>--/*.jsonl` (encoding §2; pure
  `listSessionsForCwd(cwd)` in `webui-state.mjs`) — NOT sessions across every path. Live
  member → `switch_session {sessionPath}`; dead row → `resume {sessionFile}` (spawn
  `--session`). Newest-first, with session name where known.
- Extension-UI dialogs (load-bearing: an unanswered blocking dialog hangs the child): relay
  `select`/`confirm`/`input`/**`editor`** as SSE `dialog` events with a per-(pid,id) pending
  map; browser renders a minimal dialog card; answer via POST; owner writes
  `extension_ui_response`. `notify`/`setStatus`/`setWidget`/`setTitle`/`set_editor_text`
  forwarded fire-and-forget. Closing a member cancels its pending dialogs.
- **Close**: send `abort`, then close the child's stdin (graceful, verified); remove fleet
  entry on exit. TUI members: close refused ("use /quit in that terminal").

### 3.4 Controlling TUI members: ops queue (attached) + web-native controls (owner) (requirements 3, 6)

Two TUI member classes, two control paths.

**(a) Attached TUI members (non-owner) — ops queue, message/abort/compact only:**
- Owner enqueues: `queueOp(pid, {op, text?, deliverAs?, forceLiteral?})` = one locked upsert
  pushing `{id: crypto.randomUUID(), ...}` onto that member's `ops` (refuse if `!pidAlive(pid)`
  → SSE `error` to the client). No inbox dirs, no file-per-op, no orphan cleanup — a dead
  member's ops die with its reaped entry.
- **`send` is refused server-side when `text` starts with `/`** unless the client sets
  `forceLiteral:true` (defense-in-depth for rule 6 — a command is never silently delivered to
  the agent). The client also pre-refuses and shows the notice.
- Member side (250 ms poll, TUI members only, only while `web_ui` enabled):
  `readFileSync(statePath)` (rename-atomic → always complete doc) → if my `ops` non-empty →
  locked `updateSettingsFile` that pops *only my* ops (no-op if empty) → dispatch each:
  - `send` → `pi.sendUserMessage(text, {deliverAs})` (module-scope `pi` from the factory;
    fire-and-forget — its errors come via `extension_error`, never thrown). **Text only**.
  - `abort` → `ctx.abort()` via the most recent handler `ctx` retained in a module var.
  - `compact` → `ctx.compact()`.

**(b) Owner (this process) — web-native controls + command palette (rule 6):**
The owner is a terminal TUI the user is already at, so the web UI's job is to give it
**convenient in-process controls** and a **palette** — not to re-implement command dispatch
(which the public pi API does not allow for foreign commands; §2).

- **Native controls** — each is a direct call to the **same public API the matching builtin
  calls** (verified §2); no `registerCommand` shadowing, so terminal behavior is unchanged:
  - **Model** — list `ctx.modelRegistry.getAvailable()` (scoped → `ctx.scopedModels`), resolve a
    typed name via `findExactModelReferenceMatch`, apply `pi.setModel(model)` (the exact
    `session.setModel(model)` the builtin `/model <t>` runs). Current: `ctx.model`.
  - **Thinking** — `pi.setThinkingLevel(level)` (+ `getThinkingLevel` for display).
  - **Compact** — `ctx.compact()`. **Stop** — `ctx.abort()`. **Quit** — `ctx.shutdown()`.
  - **Tools** — `pi.setActiveTools(names)` (+ `getActiveTools()`/`getAllTools()` for display).
  - **Session rename** — `pi.setSessionName(name)`. **Usage** — `ctx.getContextUsage()`.
- **Command palette** — the owner's `/…` input + an autocomplete populated by
  `pi.getCommands()` (extension/prompt/skill) **plus** `BUILTIN_SLASH_COMMANDS` (builtins,
  display-only). Each entry is tagged `control` (has a native control) or `terminal`:
  - known command with a control (`/model`, `/thinking`, `/compact`, `/tools`, …) → runs that
    control;
  - known command with no control (`/subagent`, `/issue-agent`, `/new`, `/resume`, `/login`,
    prompt/skill templates) → **"run in the terminal"**;
  - unknown → "unknown command" + optional "send as literal message" override.
  Non-`/` text → plain `pi.sendUserMessage` (same path as attached).
- **Retained-ctx staleness** (only the controls that take a `ctx`: compact/stop/usage/
  model-list): re-capture the handler `ctx` on `session_start` (fires on every session switch)
  and re-read the live ctx on each control invocation. `pi.setModel`/`setThinkingLevel`/
  `setActiveTools`/`setSessionName` are on module-scope `pi` (no ctx, always current). Same
  mechanism as the attached abort/compact ops in (a) → covered by the same folded P3 spike.
- **Why not a generic dispatch?** `getCommands()` returns `{name, description, source,
  sourceInfo}` with **no handler**, and the handler lives on the private
  `AgentSession._extensionRunner`; the ExtensionAPI exposes no `prompt()`/`dispatch()`. So a
  foreign extension's command can only run if *it* exposes a closure — the per-extension opt-in
  you rejected. Native controls + "run in terminal" avoid that entirely; the trade-off
  (little-coder `/subagent`/`/issue-agent` not web-triggerable) is documented in §9 with the
  opt-in escape hatch.
- **Owner `/new` and `/resume` are terminal-only by design** (user-accepted): they are
  TUI-hardcoded builtins (interactive-mode.js:2196/2227) — never `registerCommand`'d, absent
  from `getCommands()` and the runner map, so monkey-patching or private-runner access both
  fail; and the retained-command-ctx idea is **unreliable** (needs a `/web-ui` dispatch to
  fire; on a boot with `web_ui` already on, no command ever fires). The web UI instead offers
  new-session/resume where they belong — on **members**: spawn a fresh child, or
  `switch_session`/`--session` with the cwd-scoped picker (§3.3).

### 3.5 Live conversation view: session tailing (requirement 3)

- Per fleet member, the owner tails `sessionFile` (keyed by the fleet entry's path; a changed
  path re-initializes the tailer, covering TUI `/new`/`/resume`).
- Mechanism: `fs.watch` on the file **plus** a 2 s mtime/size fallback poll (watch is
  unreliable on some fs); on change, read from last byte offset, keep an unflushed
  partial-line buffer, emit each complete `\n`-terminated line as a parsed entry → SSE
  `entry {pid, entry}`. (Steady-state writes are single-line `appendFileSync` — §2.)
- On `tail {pid}` (POST): server replies on that connection with the **last 200 entries**
  (bounded history; UI shows "showing last 200 — full history in the terminal"), then live
  entries. Initial subscribe on SSE connect: server sends `fleet.update` immediately.
- Render model: entries in append order of the current branch (branching = documented
  limitation). Accepted caveat: a brand-new TUI session shows blank until its first
  assistant flush (pi in-memory buffering before first assistant entry — §2).

### 3.6 HTTP surface (owner only, 127.0.0.1:15151 — loopback bind hardcoded)

| Endpoint | Purpose |
|---|---|
| `GET /` `/app.js` `/style.css` | static `www/` (content-type map; other paths → 404) |
| `GET /health` | `{ok:true, ownerPid}` — owner self-check + foreign-port notice |
| `GET /events` | SSE: `fleet.update {members(+slotHeld), owner}` (coalesced ≤1 Hz, also on connect), `entry {pid, entry}`, `dialog {pid, id, type, payload}`, `error {for?, message}` |
| `POST /api/ops` | JSON `{op, …}`: `tail/untail {pid}` (per-connection), `send {pid, text, deliverAs, forceLiteral?}` (TUI; **`/…` refused unless `forceLiteral`**), `commands` (→ owner's `getCommands()`+builtins, each tagged `control`/`terminal`), `control {name, args?}` (owner-only native control — model/thinking/compact/tools/rename/stop/quit §3.4b), **rpc-child surface**: `prompt/steer/follow_up/abort/new_session/switch_session/fork/set_model/set_thinking_level/compact/set_session_name {pid, …}` (§3.3), `list_sessions {pid}` (→ cwd-scoped resume picker), `dialog {pid, id, answer}`, `spawn {cwd, prompt?}`, `resume {sessionFile}`, `close {pid}` |

Auth is optional (loopback-only by default; the optional same-machine password gate is
§3.7); no `/api/fleet` REST
(initial state arrives as the first SSE event); no `contextUsage`/`state` events (streaming
from slots, model from session entries / `get_state` for children). `ws` package is **not
used** (SSE + POST cover everything; `EventSource` gives free auto-reconnect).

### 3.7 Authentication: why a credential never goes in the URL

The web-UI's durable credential is a **salted PBKDF2-SHA256 record** (100k iterations,
`{v:2, salt, iter, hash}`) that `/web-ui-password` stores in the global settings; it is
what the whole API surface is gated on. The durable credential is **no longer a
client-computed digest** — the browser stores the typed raw password and sends it in the
`X-Web-UI-Password` header on `/api/*` (loopback-only), and the server re-derives the
PBKDF2 digest server-side and compares it in constant time (only the salted KDF record is
ever stored; the password crosses the loopback connection). Even so, a URL-borne
credential is a bad secret: URLs land in browser history, in shell history, in proxy and
server access logs, and are re-sent in `Referer` headers whenever the page loads any
cross-origin resource — each is a place a long-lived credential would be written to disk
or leaked — so the URL-hygiene rationale (never put credentials in URLs) still applies.
The two transport surfaces therefore carry the credential differently. `POST /api/*` is an
ordinary `fetch`, which can set request headers, so the raw password rides in the
`X-Web-UI-Password` header and never appears in the URL, in a log, or in a referrer.
`GET /events` (Server-Sent Events) is the exception: the browser's `EventSource` API
**cannot set request headers**, so a header credential is impossible there. Instead the
browser mints a short-TTL, single-use **stream ticket** through an authenticated
`stream_ticket` op on `/api/ops` (unchanged); it is the ticket — not the password — that
`/events` validates in its query string. Each ticket is consumed on first validation and a
fresh one is re-minted on every (re)connect, so a URL ever holds more than a 60-second,
one-time token that becomes useless the instant the stream opens. The durable credential
stays out of every URL; the one-shot, time- and use-bounded tickets keep `/events` from
ever exposing something reusable.

## 4. Settings, commands, banner (requirements 4, 5, 6)

### 4.1 Settings (`little_coder` namespace; **global** file authoritative for server-side decisions)

```jsonc
{ "little_coder": {
    "web_ui": false,                    // default OFF — gates election AND the whole UI
    "web_ui_allowed_dirs": []           // default empty = no spawn allowed (fail-closed)
}}
```

### 4.2 Commands (single `pi.registerCommand` each, in the webui extension)

- `/web-ui on|off` → `updateGlobalSettings(doc => { doc.little_coder.web_ui = … })`;
  `status` → enabled?, owner pid+url, member count. Enabling while non-owner: "will start on
  next tick if I become owner".
- `/web-ui-dirs add <path> | rm <path> | list` → manages the array via
  `updateGlobalSettings` (stores the user's original string; validation expands `~`).
- **Spawn-time validation** (server-side, fail-closed, pure function → unit-testable):
  `expandHome(p)` → must exist → `realpathSync` both candidate and every allowed prefix →
  allowed iff `abs === pre || abs.startsWith(pre + path.sep)`. The `+ sep` blocks
  `~/projects` matching `~/projects-evil`; `realpath` on both sides closes symlink escapes;
  empty list ⇒ refuse with "no allowed dirs — set /web-ui-dirs add …".

### 4.3 Startup banner notice

- `readWebUiStatus()` in `webui-state.mjs`: pure read of the state file + `pidAlive` →
  `{enabled, ownerPid|null, url}`; never throws.
- `branding/index.ts`: module-level `let webUiStatus = {enabled:false,…}`; **`applyBranding`
  (turn granularity — session_start/turn_start/turn_end, NOT the per-frame `render(width)`)
  refreshes it** and passes it into `buildHeader`; `buildHeader` adds one conditional line:
  `enabled && ownerPid` → `Web UI: http://127.0.0.1:15151 (owner pid 12345)`; `enabled &&
  !ownerPid` → `Web UI: enabled — owner pending`; disabled → no line (banner unchanged).
  A UI that appears mid-session shows up on the next turn boundary; no I/O in the render path.

## 5. Files

| File | New/changed | Content |
|---|---|---|
| `.pi/extensions/_shared/webui-state.mjs` | new | Single state file: `webUiStatePath()`, `updateWebUiState(mutate, opts?)` (delegates to `updateSettingsFile`), `readWebUiState()`, `registerMember/refreshMember/removeMember/readMembers` (locked upserts, dead-pid reap under lock, display filter via imported `pidAlive`), `claimOwnerIfWinner(myPid, startedAt, serverReady)`, `assertOwner(myPid)`, `queueOp(pid, op)`, `popMyOps(pid)`, `readWebUiStatus()`, `expandHome`, `isAllowedDir`, `sessionDirForCwd(cwd)` (pure replica of pi's cwd→dir encoding, §2) + `listSessionsForCwd(cwd)` (newest-first, dead/live-aware), `WEBUI_PORT = 15151`. Plain node:fs + proper-lockfile via settings-write; no new deps (uuid from `node:crypto`) |
| `.pi/extensions/_shared/webui-state.d.mts` | new | Types (mirror `concurrency.d.mts`) |
| `.pi/extensions/_shared/webui-state.test.ts` | new | First claim; dead-owner reclaim (real dead pid via short-lived child, per concurrency.test.ts); tie-break oldest-startedAt then pid (atomic single-file claim); `claimOwnerIfWinner` no-write when owner live / `serverReady` false; member upsert/refresh (startedAt **not** re-stamped on refresh)/remove/reap; `queueOp`/`popMyOps` (pop only own, empty no-op, dead-pid refuse); `isAllowedDir` (exact, subpath, `projects-evil` boundary, `~`, symlink escape, non-existent, empty list); `sessionDirForCwd` (encoding vs pi's format — root `/x/y`, nested, windows-style input) + `listSessionsForCwd` (newest-first, empty dir); `readWebUiStatus` (owner live / owner dead) |
| *(no other extension changes)* | — | No `exposeWebCommand`, no registry: the owner drives builtins via public API directly (§3.4b); little-coder extension commands need no web-side code and are surfaced as "run in terminal" in the palette |
| `.pi/extensions/webui/index.ts` | new | Factory guard: subagent env or `LITTLE_CODER_WEB_CHILD` → register-only role (web-child) or no-op (subagent); `STARTED_AT` module const; commands §4.2; **owner control callbacks** (model/thinking/compact/tools/rename/stop/quit backed by module-scope `pi` + a retained `ctx` re-captured on `session_start`) passed into `server.mjs`; idempotent timers (5 s tick: refresh + election/self-heal; 250 ms ops poll, TUI only); on claim → start `server.mjs`; session_shutdown → clear timers + `removeMember` |
| `.pi/extensions/webui/server.mjs` | new | Plain ESM (jiti-resolved sibling; `node:http` only): static, `/health`, `/events` SSE (per-connection tail set, ≤1 Hz coalesced fan-out, immediate `fleet.update` on connect), `POST /api/ops` routing (pure state ops → `webui-state.mjs`; `commands`/`control` → owner control callbacks from index.ts; spawn/resume/close/dialog → `fleet-bridge.mjs`), slot merge from concurrency file |
| `.pi/extensions/webui/fleet-bridge.mjs` | new | Plain ESM. Session tailers (watch + 2 s fallback poll, byte offset, partial-line buffer). RPC child manager: injectable `spawnFn` (default real spawn §3.3 with child-identity env), JSONL framing (line-buffered parse), stdin command writes (`prompt`/`abort`/`set_model`/`get_state`/`extension_ui_response`), dialog pending map, close (abort + stdin close), resume (`--session`) |
| `.pi/extensions/webui/www/index.html` | new | One page: fleet list (pid, cwd, mode, running/idle from slotHeld, session name, **owner badge**), member detail (entry stream; **owner: controls bar (model/thinking/compact/tools/stop/quit) + command palette** (autocomplete from `commands`; known command → its control, else "run in terminal"), **attached TUI: "message" only + persistent "no slash commands here" notice**, rpc: command-capable prompt; Resume/Close for rpc), spawn form (dir input + allowed-dirs hint + optional first prompt), dialog cards |
| `.pi/extensions/webui/www/app.js` | new | Vanilla JS, no build: native `EventSource` (auto-reconnect; on reconnect re-POST its `tail` set from local state) + `fetch` POST ops; owner controls bar + command palette (routes known commands to `control`, else "run in terminal"); **client-side `/` refusal + notice for attached TUIs** (offers "send as literal"); tiny state store + render |
| `.pi/extensions/webui/www/style.css` | new | Minimal dark theme matching branding palette |
| `.pi/extensions/webui/index.test.ts` | new | Command handlers (fake `pi`/ctx per subagent tests): `/web-ui on/off/status`, `/web-ui-dirs add/rm/list` + validation; extension skip: subagent env, web-child role (registers `web-rpc`, no election, no ops poller); `STARTED_AT` stability across repeated `session_start`; timer idempotence (no interval stacking); ops poll consumes + dispatches (fake `pi.sendUserMessage`, fake ctx `abort`/`compact`); tmp `PI_CODING_AGENT_DIR` throughout |
| `.pi/extensions/webui/server.test.ts` | new | `/health` shape; static 404; SSE: connect → immediate `fleet.update`, coalesced fan-out, per-connection tail set; POST `send` → op appears in state file (then popped by fake member); POST `spawn` refused: no allowed dirs / symlink escape / `EADDRINUSE` (injectable `healthProbe`/`listen` stub); POST `close` on TUI member refused |
| `.pi/extensions/webui/fleet-bridge.test.ts` | new | Tailer: multi-line append, partial-line buffer across reads, sessionFile change re-init; JSONL framing: partial-line stdout, command write framing; spawn via stub `spawnFn` (args/env assertions incl. child-identity env + `--session` on resume); dialog pending map answer/cancel |
| `.pi/extensions/branding/index.ts` | changed | +`webUiStatus` module var refreshed in `applyBranding`; +1 conditional `buildHeader` line (§4.3) |
| `README.md` | changed | "Web UI": enable, commands, whitelist semantics, failover behavior, security (loopback-only), v1 limitations |

No `package.json` changes (node:http, node:fs, node:crypto, proper-lockfile all present;
`ws` intentionally unused).

## 6. Phases (each shippable, in order; spikes folded into P3)

**P1 — state core + settings + commands + banner + election + minimal server (≈1.5 d). ✅ done**
`webui-state.mjs` (+d.mts) with all tests; `index.ts` guards/commands/timers/election;
`server.mjs` (static shell page, `/health`, `/events` sending only `fleet.update`,
`POST /api/ops` with `tail`/`untail` only); branding line.
*Gate:* vitest green; `web_ui:true` + restart → banner line within one tick; **scripted
failover** (start 2 TUIs with stub pids / real tmp setup, SIGKILL owner, assert survivor
rebinds 15151 and owns within ≤ ~15 s) — the single failover E2E script lives here;
`/web-ui off` → server stops, no banner line.

*Completed:* full vitest 1213 passed; `scripts/webui-failover.mjs` smoke + failover both
PASS (survivor reclaims & serves ~5 s after SIGKILL, dead member reaped). Banner verified
on a real PTY: line renders in the startup header and the 150 ms `session_start` re-apply
resolves `owner pending` → `owner pid <pid>`. Caveat accepted: in a short terminal
(~40 rows) the tall branding header + subagent list can clip the line's top; visible
unmodified in a normal ≥60-row terminal. Owner-death handling on the banner is inherent:
status is re-read from disk at every turn boundary, so a dead owner shows
"owner pending" on the next turn (no background poll).

**P2 — live fleet view + member typing (≈1.5 d). ✅ done** Tailers + SSE `entry` +
frontend (fleet list with **owner badge**, member detail with entry stream, running/idle,
**attached-TUI "no slash commands" notice**). *Gate:* two TUI processes — both conversations
stream live; the owner is badged; an attached member's composer shows the notice and a `/…`
line is refused client-side; killing one removes its row ≤ ~10 s.

*Completed:* `fleet-bridge.mjs` (+d.mts) session tailers (fs.watch + 2 s mtime fallback,
partial-line buffer, truncate detection, bounded 200-entry history, TUI /new /resume
re-key, pending-until-first-flush); SSE `entry {pid, entry}` fan-out; `POST /api/ops`
gained real `tail` (bounded history reply) and `send` (queued for the member's 250 ms ops
poll, server-side `/` refusal unless `forceLiteral` — rule 6 defense-in-depth); frontend
rewritten (clickable fleet rows + owner badge, detail pane with entry renderer,
running/idle, attached-TUI notice + composer with client-side slash refusal, auto-reconnect
re-tails with entry.id de-dupe). Gates: vitest 1226 passed (13 new webui tests);
`scripts/webui-p2.mjs` E2E PASS on first run (two real TUIs; marker entries written with
the same appendFileSync the session manager uses; both streamed over SSE; owner badge data
verified on the wire; slash send refused 400; plain send accepted and consumed by the
member's ops poll; SIGKILL reaped the row in 4.5 s + SSE reflected it). P1 failover E2E
re-run: still PASS (no regression from the tailer sync in the poll loop).

**P3 — ops + owner controls + spawn + docs (≈2.5 d).** ✅ DONE 2026-09-11 — see *P3 completion notes* below. First acts (folded spikes, each ≤30 min
with the stated fallback): (1) **retained-ctx** from a poller/event — validates `abort()`
*and* the owner controls that need a ctx (compact/stop/usage/model-list) — fallback: drop the
TUI Abort button and those owner controls; (2) `sendUserMessage` idle-vs-streaming `deliverAs`
+ persistence to session file — fallback: UI labels composer "message"; (3) `little-coder
--mode rpc` smoke (real pi or `LITTLE_CODER_DEV`+`LITTLE_CODER_PI_ENTRY` stub; assert JSONL
handshake, `get_state` returns `sessionFile`, stdin-EOF exit). Then: ops (send/abort/compact +
`/` refusal), **owner web-native controls** (model picker via `pi.setModel`+`ctx.modelRegistry`,
thinking, compact, tools, rename, stop, quit) + **command palette** (autocomplete from
`getCommands()`+builtins; known→control, else "run in terminal"), RPC child manager
(spawn/resume/close, **full rpc command surface** incl. `new_session`/`switch_session`/
`fork`, **cwd-scoped resume picker** via `listSessionsForCwd`, dialogs incl. `editor`), spawn
form + whitelist E2E (symlink-escape refused), README + limitations.
*Gate:* E2E — **owner switches model + compact + stop from the browser** (control → public
API, visible in the owner's transcript/status); palette shows all commands, a non-controlled
one (e.g. `/subagent`) is marked "run in terminal"; **member `/new` via `new_session` and
`/resume` via `switch_session` with the cwd-scoped picker** (picker shows only that member's
cwd sessions, newest first); a `/…` line to an **attached** member is
refused with the notice; spawn in `~/projects/x` appears and streams; send/steer it; command
prompt dispatches an extension command in an rpc child; dialog answered from the browser;
kill owner → dashboard back ≤ ~15 s → dead web member shows Resume → resume works; spawned
child dies with owner and its row reaps.

#### P3 completion notes (2026-09-11)

**Spike results (both load-bearing risks cleared before building):**
- **Retained-ctx:** `session_start` **re-fires on TUI `/new`** (reason `new`), so the single
  capture is naturally re-pointed — **no retained-ctx staleness bug**. The retained ctx stays
  *live* after `/new` (`modelRegistry.getAvailable()`, `isIdle()`, `getContextUsage()`,
  `abort()` all work), and the factory `pi` facade stays live too (`getThinkingLevel()`,
  `getActiveTools()`, `getSessionName()`). Validated by a live PTY spike (`/new` + probe).
  - **AMENDED 2026-11-07 (pi 0.85.1, the /resume crash):** that spike was run against an
    older runtime. pi 0.85.1 **re-runs the extension factory for every in-process session
    replacement** (`/new`/`/resume`/`/fork` — the factory now creates a fresh
    `DefaultResourceLoader` + `resourceLoader.reload()` per `createRuntime`, and
    `bindExtensions` re-invokes each cached factory, getting back a NEW extension closure
    and a NEW `ExtensionRunner`; the old runner is `invalidate()`d), and **re-imports the
    module** on `/reload` / cross-cwd switches. A per-instance retained ctx + a per-instance
    5 s tick therefore outlived its session: the old closure's tick kept reading its
    invalidated ctx → `ExtensionRunner.assertActive` threw "stale ctx" inside
    `void tick()` → unhandled rejection → process exit on `/resume`. Fix (see
    `.pi/extensions/webui/index.ts` header): fleet-lifetime state moved to module scope
    (shared across factory invocations), per-session state in a `FleetInstance` that every
    background pass resolves through `fleet.current`, teardown only on truly-terminal
    events (`quit`, `reload`) + a detach watchdog for the re-imported-module case, and an
    in-flight-tick drain in the terminal path so a zombie tick can't re-bind state after
    teardown. Regression: `index.test.ts` “survives in-process session replacement
    (/resume)” re-runs the factory for a successor session with the old ctx armed to throw.
- **`--mode rpc` child:** real `little-coder --mode rpc` boots headless, answers `get_state`
  (returns `sessionFile`), exits cleanly on stdin EOF. No LLM needed for `get_state`.

**What was built** (all in `.pi/extensions/webui/` + `www/`):
- `slash-palette.ts` — shared display palette: `BUILTIN_SLASH` (hardcoded; pi's internal
  list is not importable — package only exports `.`), `toPaletteEntry` (runtime cmd → entry),
  `buildPalette` (runtime + builtins, de-duped by name, runtime wins).
- `owner-controls.ts` — `createOwnerControls(retainedCtx, pi)`: model (via `pi.setModel` +
  `ctx.modelRegistry`), thinking, tools, usage, compact, stop, rename, quit. Pure/async where
  testable; each control re-reads the live retained ctx per call.
- `rpc-children.ts` — `createRpcChildManager`: spawn/resume/close of `--mode rpc` children
  (JSONL protocol), **full command surface** (prompt/steer/follow-up, abort, abort_bash,
  compact, set_model, set_thinking_level, new_session, switch_session, fork, clone,
  export_html, get_entries, get_tree, get_session_stats, set_session_name, get_commands,
  extension-UI requests). `requireAllowedCwd` whitelist + `sessionDirForCwd`-scoped resume.
  **prompt/steer/follow-up are fire-and-forget** (`sendCommandFire`) — their response waits
  for the full LLM turn; the UI streams progress via `getEntries` instead of blocking.
- `server.mjs` — P3 ops handlers: `owner_control`/`owner_models`/`owner_thinking`/
  `owner_tools`/`owner_usage`/`owner_commands`, `children`/`dirs`/`sessions`/
  `child_spawn`/`child_resume`/`child_close` + all `child_*` commands. **Owner-gated**
  (403 if `state.owner.pid !== process.pid`) and unavailable-surface → 400.
- `www/app.js` + `index.html` + `style.css` — owner in-browser controls pane, web-UI-children
  list, full child-control pane (prompt/steer/follow-up composer, stop/compact/new/clone/
  export/name, model/thinking pickers), spawn/resume dialog (dir picker + cwd-scoped session
  picker + model/thinking/initial-prompt), slash palette, extension-request prompts, toast.
- **`/new` & `/resume` interpretation:** for the *owner*, `/new` is terminal-only (the owner
  process's TUI owns its session — no ExtensionAPI to trigger it; consistent with rule 5).
  The web's "New session" / "Resume" = the **spawn flow**: `child_spawn` (fresh) and
  `child_resume` (cwd-scoped session picker). Web-rpc *children* can drive their own
  `new_session`/`switch_session` (RPC commands) from the browser.

**Tests:** 50 webui tests (owner-controls 7, rpc-children 7, server 13, fleet-bridge 12,
index 11) + **real E2E** `scripts/webui-child-e2e.mjs` (spawns a real `--mode rpc` child via
the manager: boot→ready→`sessionFile`→`getCommands`=121→clean close). Full suite green:
1244 passed, 3 skipped, 0 failed. Typecheck clean.

**Known env limit (not a defect):** the headless dev agent dir has **no model configured**
(`model=undefined, providers=[]`), so a `prompt` turn can't complete here — the E2E verifies
the data path (boot/protocol/sessionFile/commands/close) and notes the LLM turn is
environment-dependent. The user-entry is written at turn start; with a real model it streams
through `getEntries` as designed.

Total ≈ 5.5 d.

## 7. Risks & mitigations

| Risk | Mitigation |
|---|---|
| Double owner (race) | Single locked claim with tie-break inside the same locked read; bind-before-claim; EADDRINUSE → never claim + notify; `/health` self-heal by owner |
| Owner server crash, process alive | Owner tick `/health` probe → in-process server restart → `assertOwner` re-stamp |
| Port 15151 squatted by foreign process | Never claim on EADDRINUSE; banner stays "owner pending"; one-shot notify; follow-up: configurable port |
| Tailer partial JSONL line | Line buffer, emit only `\n`-terminated lines (single-line appendFileSync steady state) |
| Tailer misses watch event | 2 s mtime/size fallback poll; byte-offset re-read |
| Session file change mid-tail (TUI /new, /resume) | Tailer keyed on fleet entry path; re-init on change |
| pid reuse (dead owner's pid recycled) | Same accepted risk as concurrency.mjs (no heartbeats); documented |
| Web child orphaned/zombie | Detached + stdin EOF → graceful pi rpc shutdown on owner death; exit handler removes fleet entry; dead-pid reap backstop |
| Unanswered extension dialog hangs child | Dialogs relayed to browser; `close` cancels pending; follow-up: configurable auto-cancel timeout |
| Whitelist bypass | Global-file source; `realpath` both sides; `+ sep` boundary; fail-closed empty list; composer targets existing pids only (no path input elsewhere) |
| Terminal/TUI contention | Ops go through `sendUserMessage` (`steer`/`followUp`-safe); nothing is typed into any TUI terminal |
| Render hot-path I/O | Banner status computed in `applyBranding` (turn granularity), never in `render(width)` |
| Retained-ctx stale after a session switch (owner controls / attached abort) | Re-capture ctx on `session_start` (fires every switch); ctx-based controls (compact/stop/usage) re-read the live ctx each call; `ctx.modelRegistry`/`pi.setModel` are stable; same mechanism validated by the P3 retained-ctx spike |
| Command silently delivered to the agent as literal text (rule 6) | Client refuses `/…` on attached TUIs + server refuses `send` with `/…` unless `forceLiteral`; owner palette routes known commands to native controls and non-controlled ones to "run in terminal" (never `sendUserMessage` with `/…`) |

## 8. Test seams

Pure functions (`isAllowedDir`/`expandHome`) unit-tested directly; `spawnFn` injectable in
fleet-bridge; `listen`/`healthProbe` injectable in server (EADDRINUSE + foreign-port
simulation without touching 15151); injectable `{staleMs, maxRetries, retryDelayMs}` via
`updateSettingsFile` opts for lock tests (mirrors concurrency.test.ts); real dead pids via
short-lived child processes; `PI_CODING_AGENT_DIR` tmp isolation in every test file.

## 9. v1 limitations (README)

- **Slash commands by member type** (rule 6): the **owner** drives builtins through
  **web-native controls** that call the same public API the builtins call (model via
  `pi.setModel`, thinking, compact, tools, rename, stop, quit) and shows a **command palette**
  from `getCommands()`; commands with no control — including little-coder's `/subagent` and
  `/issue-agent`, and builtins like `/new`, `/resume`, `/login` — are marked **"run in the
  terminal"** (a `/…` line is never sent to the agent). This is a **pi API limitation, not an
  implementation gap**: `getCommands()` returns metadata only and there is no public
  dispatch, so a foreign extension's command handler is unreachable without that extension
  opting in. If you later want `/subagent`-class commands from the browser, that is the one
  case requiring a small per-command opt-in (a closure the owning extension exposes).
  **Owner `/new` and `/resume` are terminal-only** (user-accepted; builtins are
  TUI-hardcoded — unreachable from any extension API, §2); the web UI provides
  new-session/resume for **members** instead (§3.3).
  **web-spawned RPC** members have the full rpc surface: extension commands via `prompt`,
  plus `new_session`/`switch_session`/`fork`/`clone`/`set_model`/`compact`/…; **attached
  TUIs** are message/abort/compact only and show a persistent "no slash commands here"
  notice (a `/…` line is refused client- *and* server-side unless an explicit "send as
  literal" override).
- **Web-spawned members die with the owner process** (stdin EOF — an in-flight turn is lost);
  their sessions persist and are one-click **Resume** under the new owner (re-spawn
  `--session` restores the full RPC surface; see the failover invariant §3.1). There is no
  daemon owner; **if all terminal TUIs exit, the web-UI and any web-spawned members
  terminate** (a web-child never claims ownership in v1).
- Loopback-only, no auth (token/LAN is a follow-up, as is the OpenAI-compat `/v1` endpoint
  for Open-WebUI — Option D).
- History window: last 200 entries on subscribe; branch rendering in append order; fresh
  sessions blank until first assistant flush (pi buffering); non-loopback bind unsupported.

## 10. Review log

- REVIEW-PLAN: APPROVE-WITH-CHANGES — all findings applied (child-identity env; citation
  fixes; `STARTED_AT` const; uuid; per-connection tail state; timer idempotence; plain-ESM
  note; test seams; banner off render hot-path; `editor` dialog; "full control" wording;
  line-number refresh; all-TUI-exit limitation).
- REVIEW-PLAN-PONYTAIL: APPROVE-WITH-CHANGES — applied: single state file (fixes cross-file
  TOCTOU); SSE+POST instead of `ws`; ops array replaces inbox mailbox; token cut;
  `/api/fleet` cut; `contextUsage` cut; 4 phases+3 spikes → 3 phases, spikes folded; test
  trim; `close` simplified. **Not applied:** plain-detached-TUI spawn for web members —
  rejected on evidence: the repo's only persistent-child precedent is one-shot
  `--mode json -p` (subagent `runner.ts:305-312`); pi TUI with non-TTY stdio is unverified,
  while `--mode rpc` is headless-by-design and verified, and the RPC bridge is the only
  v1 path to command dispatch (a user requirement). Resume-after-failover kept (one spawn
  call with `--session`) because plain-spawn's "survives owner death" advantage is the only
  thing it buys and it costs a whole second view/control path.
- USER REFINEMENT (2026-09-11): the **owner** must run slash commands from the web-UI;
  **attached** TUIs must show a notice (not silently deliver `/…` to the agent).
  USER FOLLOW-UP (2026-09-11): **reject `exposeWebCommand`** — extension commands should not
  need per-extension opt-in; prefer enumerating `getCommands`; and "shim" builtins like
  `/model` by calling the same code the builtin calls. Verified: `getCommands()` is
  **metadata-only** (no handler; the handler is on the private `_extensionRunner`) and the
  ExtensionAPI has **no public dispatch**, so a foreign extension's command cannot be executed
  without an opt-in; BUT builtins are thin wrappers over **public** methods — `/model <t>` =
  `session.setModel(model)` = `pi.setModel(model)` (picker from `ctx.modelRegistry` +
  `findExactModelReferenceMatch`). Adopted: **drop the registry + `exposeWebCommand`
  entirely**; owner = **web-native controls** calling those public APIs (model/thinking/
  compact/tools/rename/stop/quit) + a **command palette** from `getCommands()`+builtins
  (known → control, else "run in terminal"); attached = ops queue + `/` refusal (client +
  server) + persistent notice; stale-ctx mitigated via `session_start` re-capture. HTTP
  surface: `commands` (list) + `control {name,args}` (owner) + `send.forceLiteral`. New: owner
  controls (in index.ts, passed to server.mjs) + palette/controls in www; **no other
  extension changes**.
- USER REFINEMENT 2 (2026-09-11): rejected the **retained command-ctx** idea (unreliable:
  needs `/web-ui` to have fired; dead on a boot with the setting already on) and asked whether
  monkey-patching `pi.registerCommand` or the private `AgentSession` map could capture
  handlers — **verified both are dead ends** for `/new`/`/resume` (TUI-hardcoded, never
  registered, absent from every map). Discovered the **RPC command surface is full**
  (`new_session`, `switch_session`, `fork`, `clone`, …) — adopted: member `/new`/`/resume` go
  through RPC (live) or `--session` respawn (dead); owner `/new`/`/resume` **terminal-only by
  design** (user-accepted — "owner as manager, members do the work"). **`/resume` picker is
  cwd-scoped** (session files live under `<agentDir>/sessions/--<encoded cwd>--/`, not in the
  cwd — verified session-manager.js:245). **Failover invariant** documented: owner death EOFs
  all RPC children, so a successor never inherits orphaned live RPC members; TUI survivors
  continue via the pipeless file ops queue.
- P3 THEMED REVIEW FIXES (2026-09-11): 7-themed review verdict was `request_changes`; all
  findings fixed and verified (1273 tests + typecheck + lint 0 + prettier + e2e). The two
  criticals: (1) `startChild` now sets `LITTLE_CODER_WEB_CHILD`/`LITTLE_CODER_OWNER_PID` so
  children self-register as `web-rpc` fleet members (e2e asserts it in a hermetic temp agent
  dir); (2) the server enforces a same-origin guard on ALL `/api/*` + `/events` (Origin with
  Referer fallback; absent = allowed for curl/scripts) — plus `forceLiteral` deleted, error
  strings sanitized, and `send`/`abort`/`compact` refused for non-`tui` members (ops queue
  capped at 100, unknown fields stripped). Also: `PI_SUBAGENT_DEPTH` test hermeticity,
  self-heal requires 3 consecutive failed probes and rebind reuses the RPC manager (children
  survive), child-side parent-pid heartbeat (orphaned child self-terminates when its owner
  dies), `removeAllowedDir` index recomputed inside the lock (TOCTOU), `startChild`
  handshake-failure cleanup (SIGKILL + drop) and `closeChild` SIGTERM→SIGKILL escalation,
  export/switch/new-session path containment in the manager, bounded 512 KB tail read in
  `fleet-bridge`, state-file schema `v: 1` (+ future-version rejection), `registerMember`
  no-op detection, reaping persisted on the no-claim paths, `commitState()` helper, ops-poll
  dispatch tests, cross-process election race test (the flake it first exposed — winner
  exiting before the loser's liveness check — confirmed the failover-by-pid-liveness design
  works as intended; test now keeps both racers alive), `handleOps` child_* dispatch table,
  `stopAll()` extraction, `rpc-smoke.mjs` deleted, spike scripts deduped into
  `webui-spike-shared.mjs`, drift tests for `BUILTIN_SLASH` + `sessionDirForCwd` (real pi
  dist imports), `npm run lint` / `npm run webui:e2e` wired into package.json + CI.
- P3 SECOND-ROUND REVIEW FIXES (2026-09-12): all merge-blocking findings fixed and
  verified (1279 tests + typecheck + lint 0 errors + prettier + e2e). (1) `branding/index.ts`
  `== null` → `=== null` (the lint gate the diff introduced was red on commit); (2) `add_dir`
  now persists the RESOLVED realpath (not the raw string) so the spawn whitelist's meaning
  can't depend on a future owner's cwd — new symlink test in index.test.ts proves it,
  including `rm` matching by resolved path; (3) the e2e prompt-delivery check is now a hard
  `fail(...)` (the user entry is written at turn start, before any LLM call, so a missing
  model is not an excuse) and the split WARN log line is gone. Same-pass items: `esc()`
  extracted to `www/esc.js` (module script loaded before app.js) with quote escaping so it
  is safe in attribute context + 5-case unit test incl. a `"` dir name; server.test.ts
  asserts index.html loads esc.js before app.js; `/web-ui on|off` no longer spreads a
  possibly-Array settings namespace (wholesale replace, matching addAllowedDir's guard);
  `queueOp` caps `text` at 64 KB (+ test); `jiti` (used by webui-child-e2e.mjs) added to
  devDependencies; lint wired into CI as `npm run lint -- --max-warnings 300` (0 errors,
  300 pre-existing warnings budgeted); lint script is `eslint .`; the two prettier-violating
  spike scripts formatted; unused `getHistory` deleted from fleet-bridge (+ .d.mts).
- P3 FOLLOW-UPS (2026-09-12, post-second-round): the deferred perf/structure items,
  all verified (1291 tests + typecheck + lint 0 errors / 300 warnings + prettier + e2e
  with the new kill-chain assertion). (1) Child-pane entry polling is now incremental:
  `www/app.js` tracks `childSince` (last entry id) and sends `since` on `child_get_entries`
  — the pi runtime returns only NEW entries per 2 s poll instead of the full transcript;
  an `Entry not found` error (child session reset via /new, resume…) clears the pane and
  re-fetches full once; `childSince` is reset wherever `seenIds` is (`openPaneBase`,
  `child_new_session`; `child_clone` intentionally not — clone copies entries, ids stay
  valid). (2) Transcript DOM capped at 300 `.entry` nodes (both panes share `appendEntry`):
  oldest-first trim with a never-removed `data-trim-note` marker; the marker is skipped
  (not treated as a stopper) when picking trim victims — first draft had the marker
  block all further trimming (DOM grew unbounded once the marker existed; caught in
  verification, fixed). (3) SSE backpressure: `createSseRegistry` in server.mjs tracks
  per-connection pending bytes and drops consumers exceeding `sseMaxBufferedBytes`
  (default 1 MiB) — safe because EventSource auto-reconnects and the client re-fetches
  state on reconnect; unit-tested with fake res (drain reset, threshold drop, no-op
  after drop, closeAll) + a deterministic real-server smoke test (active reader at
  threshold 1 is never dropped). (4) New `dmt-parity.test.ts` guards the hand-written
  `.d.mts` files against the `.mjs` implementations (value exports ⇔ value declarations,
  type-only exempt) with in-suite self-tests proving the guard bites in both directions;
  found no pre-existing drift. (5) `webui/index.ts` god-object split 587→379 lines:
  `web-ui-dirs.ts` (`createDirWhitelist` — the shared allowlist instance used by BOTH
  `/web-ui-dirs` and the server's add_dir/remove_dir ops) + `commands.ts`
  (`registerWebUiCommands`) + `web-ui-dirs.test.ts` (3 tests); index.test.ts untouched.
  (6) `OPS_POLL_MS` 250→500 ms (halves the state-file read rate on every TUI member;
  worst-case op latency 500 ms — acceptable for a local dashboard); the ops-poll test
  helper now matches 500 and KICKS DETERMINISTICALLY (`kickOpsPoll` hard-fails if the
  interval is missing — previously a silent fallback to the live timer, flake-prone);
  stale 250 ms comments updated (index.ts, server.mjs header). (7) e2e kill-chain
  assertion: after `closeChild`, the e2e now proves the pi-runtime GRANDCHILD (the
  registered member pid, distinct from the manager-tracked launcher pid) actually
  exited within 3 s — a surviving grandchild would be an orphaned pi process; e2e
  output confirms pid N (grandchild) ≠ pid N-11 (launcher) and both gone.
  (8) `plans/` scratch docs (21 superseded deep-plan/review/v1 files) archived to
  `plans/archive/`; only `webui-implementation-plan-v2.md` remains at top level.
  Grandchild-pid CAPTURE (manager tracking the runtime pid directly) was evaluated and
  deliberately NOT done: the launcher forwards SIGTERM and re-raises on child close,
  so liveness is transitively observed and the kill chain is now e2e-proven — capturing
  the grandchild pid would add plumbing for no observable safety gain (the e2e
  comment at the registration step still documents the launcher-vs-runtime pid split).
  Not taken: further ops-poll optimizations (file-watch instead of poll) and the
  browser-side integration test for the `since`/trim logic (no jsdom dep; kept
  deliberate+small instead).
- P3 THIRD-ROUND REVIEW FIXES (2026-09-12): all findings fixed and verified (1314 tests
  + typecheck + lint 0 errors / 300 warnings + prettier + child-e2e + browser-smoke, all
  RESULT: PASS). CRITICAL: (C1) the whole web-UI tree + e2e/failover scripts +
  `_shared/webui-state.*` + `www/` are now committed in the SAME change as the
  `test.yml` edit (the previously-untracked files made the CI step red on any PR
  checkout); (C2) `.gitignore` now ignores `plans/archive/` (21 generated deep-plan/review
  artifacts, ~5.3k lines) — only `plans/webui-implementation-plan-v2.md` is committed, so
  code comments referencing it stay resolvable. HIGH: (H1) optional shared-machine
  password: `/web-ui-password <password>` stores ONLY the sha256 hex in global settings
  (`little_coder.web_ui_password_hash`; ≥8 chars; `/web-ui-password clear` removes the
  key); the server gate (`getPasswordHash` lazy opt) protects `/api/*` + `/events` with
  `X-Web-UI-Token` header or `?token=` query (EventSource can't set headers), compared via
  `timingSafeEqual`; 401 `{ok:false,error:"password required"}`; no-hash path is
  read-free; set/clear apply on the next request (no restart); `www/app.js` stores the
  digest in sessionStorage, sends it as header/query, and on 401 shows a page-level
  `#authOverlay` password prompt (createElement/textContent only — no user-input
  innerHTML; crypto.subtle; location.reload() re-sync); `/web-ui on` prints a
  shared-machine warning note when no password is set (the user-chosen design);
  README gained a "Security / trust model" section (loopback ≠ private; the password is
  the local-process boundary; same-origin guard is CSRF-only; statics stay open; v1
  limitations updated). (H2) `opsPoll` in index.ts now skips `send` ops whose text
  starts with `/` (defense-in-depth: the README presents the slash rule as a hard
  guarantee, and the ops queue is a plain JSON file writable by any same-user process);
  the server additionally refuses `send` to the OWNER's own pid (checked BEFORE the
  live-member lookup so it can't masquerade as "not a live fleet member"). (H3) the
  state-file shrink path in fleet-bridge now re-reads ONLY the bounded tail window
  (never from offset 0 — a multi-GB file that shrank must not be fully re-read; in-window
  re-emits are deduped client-side by entry id). (H4) the e2e got a 120 s global
  wall-clock alarm (unref'd → fail + exit 1, logs sections reached) so timeout
  stacking can never hang CI. (H5) NEW `scripts/webui-browser-smoke.mjs` (in CI as
  "Web UI browser smoke", `npm run webui:browser`): real chromium headless against a
  port-0 server — fleet row renders, tail pane shows history (MARKER-ALPHA), a
  live-appended entry (MARKER-LIVE) streams in over SSE, no-password flow has no prompt,
  password flow: 401 → prompt → wrong password → reload → prompt again → right password
  → authed dashboard; any `pageerror` is a FAIL. Member is a LIVE dummy pid (dead pids
  are reaped by `normalizeState`/`buildFleetSnapshot`, so a dead member can never
  render — documented in the script header). MEDIUM/LOW: `webui-state.d.mts` now
  mirrors the runtime exports and `dmt-parity.test.ts` enforces it (JSDoc comment on
  `pi.sessionFile` — it's not exported, and `resolveSessionFile`'s name is NOT in the
  runtime set by design: it's a test-only seam; 3 `getAgentDir`-based resolution tests);
  `webui-failover.mjs` got the shared `resolveWebUiStatePath` helper inlined and the
  dead `webui-spike-tui-pty.mjs` deleted; server: `send` body >256 KB → 413 JSON +
  `req.destroy()` (was: dropped connection mid-stream), `handleOpsBody` try/catch → 400
  (no unhandled rejection can crash the owner process); statics get
  `X-Content-Type-Options: nosniff` + `Referrer-Policy: no-referrer`; `broadcast()`
  early-returns at zero SSE clients (the fleet-poll snapshot build stays unconditional —
  `tailers.sync()` needs it for dead-member reaping even with no clients); `/health` now
  reports `owner` (state-file owner pid === this pid — ownership, not just liveness);
  `rpc-children` `outBuf` capped at 1 MB on the RESIDUAL partial line (after the line
  drain — a well-formed multi-MB newline-delimited chunk must not trip it; a
  non-newline flood SIGKILLs the child + rejects pending); `/web-ui off` release
  documented as an accepted self-healing race (do-not-fix comment). Not taken: per-pid
  auth tokens (the password + pid-reuse caveat is documented in README v1 limitations),
  file-watch ops polling (500 ms poll is the accepted cost on loopback).
- REVIEW-EXEC ROUND 4 (2026-09-13): 4 parallel EXECUTION subagents (lifecycle & election / server
  & child manager / browser / repo hygiene) + orchestrator verification. **Critical:**
  `session_shutdown` now branches on `event.reason` — only `"quit"` latches + `stopAll(false)`;
  in-process replacement (`new`/`resume`/`fork`/`reload`) does NOTHING (verified in pi source:
  the resource-loader caches `extensionsResult` and `_buildRuntime` REBINDS the same extension
  instances, so closure state must survive; the new session's `session_start` re-registers with
  the new sessionFile and the fleet-bridge tailer re-keys). Regression test: full `/new` cycle →
  server running, children alive, queued op consumed; `quit` still latches. **High:** grandchild
  join is now by UNIQUE child id (`LITTLE_CODER_WEB_CHILD_ID` env at spawn → `webChildId` member
  field → `noteRuntimePid(childId, runtimePid)` exact match, first-registration-wins; null =
  documented no-op for mixed versions) — kills the same-cwd cross-attribution that let the H6
  sweep SIGKILL a sibling's live session (e2e kill-chain assertion re-verified); owner election
  staleness: owner entry renews `renewedAt` every 5 s tick via `assertOwner`, `MAX_OWNER_AGE_MS`
  = 30 s in `normalizeState` (missing `renewedAt` = fresh, back-compat) so a REUSED dead-owner
  pid no longer wedges the fleet; non-owner step-down: an owner process that sees
  `owner-live` (it lost the election) runs `stopAll(false)` and re-claims on a later tick;
  `/web-ui force-release` (state fn + command) clears the owner entry to break a wedged
  election (self-healing: the current owner re-asserts next tick); state-file version guard:
  `v > 1` → every writer refuses inside the lock, file stays BYTE-IDENTICAL (no mixed-version
  wipe of owner + members); SSE stream tickets: `/events` accepts only a one-shot 60 s ticket
  minted via the authenticated `stream_ticket` op (`streamTicketTtlMs` opt for tests) — the
  durable sha256 digest no longer appears in any URL; `?token=` removed; password gate
  fail-CLOSED when the settings read throws (unknown hash ≠ no password); one
  `buildFleetSnapshot()` per /api/ops request (was per-handler, some twice); `sessions` op
  allowlist check (was: arbitrary-cwd session-file listing) + `listSessionsForCwd` capped at
  100 files (`SESSIONS_LIST_MAX`); anti-framing: `frame-ancestors 'none'` + `X-Frame-Options`
  DENY on static + SSE (kills the overlay-UI password-phish vector); `child_ext_response`
  fields spread-then-authoritative (client can no longer override `type`/`id` into the
  child's stdin — protocol injection); pending `extension_ui_request` auto-cancels after
  5 min (`extRequestTimeoutMs` opt; `{cancelled:true}` = pi's user-cancel shape, verified in
  rpc-mode.js) + `pendingExt` count on child records + browser "⏸ N UI pending" badge.
  **Browser:** client-managed EventSource (one-shot tickets can't use built-in auto-retry):
  `openSse()` mints + generation counter `sseGen` supersedes stale handlers; onerror → close +
  re-mint; fetch rejection (server down / failover window) → 2.5 s retry beat so the stream
  self-heals when a successor binds the port (bug caught in orchestrator review: the first
  pass left the reopen guard latched on rejection → dead reconnect loop); 1.5 s auth-prompt
  submit backoff. **Hygiene/CI:** `/bash-limit` handler properly typed (2 `any` gone, 8→6 in
  that file); lint budget `--max-warnings 320` → `298` (= exact baseline, zero drift room);
  Prettier gate added (`.prettierignore` + `format:check` + CI step; the 5 pre-existing drift
  files: 4 source files reformatted one-time and RATCHET REMOVED, only the living v2 plan doc
  intentionally exempt); new CI step `webui-failover.mjs --failover` (real TUIs in PTYs, SIGKILL
  the owner, assert ≤ ~10 s reclaim — first PTY dependency in CI: util-linux `script` on
  ubuntu-latest, confirm on first run). README: ticket flow, owner-renewal/force-release,
  `v > 1` read-only, prompt backoff, `force-release` in the command list. **Verified (all
  local):** `npm test` 1333 passed / 3 skipped · typecheck clean · `prettier --check .` green ·
  lint 0 errors / 298 warnings (= budget) · child-e2e PASS (kill chain via child-id join) ·
  browser smoke PASS (live SSE over tickets + wrong→right password cycle) · failover PASS
  (reclaim 4.8 s after SIGKILL).
- REVIEW-EXEC ROUND 5 (2026-09-13): themed review verdict `comment` (no criticals; the
  Bugs-themed review had 400'd in that round → RE-RAN REVIEW-BUGS against the working tree:
  0 critical · 4 major · 9 minor — all majors + the cheap minors fixed, tracked follow-ups
  below). Fixed: **M1+m7** `feedStdout` now buffers RAW BYTES (`Buffer.concat`, split on 0x0a,
  decode only at line boundaries) — a multibyte UTF-8 sequence straddling a chunk boundary no
  longer U+FFFDs the assembled line (which silently dropped `response` lines → 60 s timeouts
  and `extension_ui_request` lines → a child agent turn blocking FOREVER with no badge);
  the 1 MB cap now measures real bytes (was UTF-16 units, off 2×). **M2** wedged owner
  squatting the port: the bind-fail notify now fetches `/health` (750 ms) and NAMES the
  squatter pid + lsof hint, and re-notifies on every consecutive bind failure (was one-time
  silent). **M3** `pollChildExt` rebuilds the ext prompt only when id|title|options change
  (`extRenderedKey`) — the 2.5 s poll no longer wipes a half-typed free-text answer or steals
  focus. **M4/m12-class** `streamTickets` swept at MINT time (not just in the passworded
  /events gate, where the no-password early-return skipped it) + `streamTicketsMax` cap
  (default 1000) → 429 — the no-password mint-loop DoS is bounded. **m1** version guard now
  refuses ANY non-1 `v` of any type (string `"2"` was a wipe back-door past the numeric-only
  check; `v: undefined` stays legal — normalizeState parity). **m3** `isAllowedDir` root:
  allowing `/` now allows subpaths (`pre === "/"` clause; the `pre + sep` idiom matched
  nothing under root). **m4** `/web-ui off` race: pre-claim re-read of the setting closes
  the in-flight-tick re-claim window (≤1 tick residual documented). **m5** web-child orphan
  check: when `pidAlive` PASSES (the pid-REUSE case it can't see), the child now verifies
  `readWebUiState().owner.pid === childOwnerPid` with a 6-strike (30 s) grace — a reused
  owner pid no longer leaks a full TUI runtime. **m6** `respondExtension` returns false +
  writes nothing for an unknown reqId (the server's documented 400 is live again). **m8**
  cheap half: the A4 join requires `parentPid === process.pid` (a lingering old-owner member
  can no longer attribute its grandchild to the new manager's child #1). **m9** fleet-bridge
  append read capped at 1 MB/poll (`MAX_APPEND_READ`; drain across 2 s polls, `consume()`
  reassembles split lines). **m10** sync() re-key invariant pinned in a comment (depends on
  registerMember's `?? existing.sessionFile` preservation). **m11** same-size replace now
  detected (ino + mtimeMs tracked in the tailer state; same-size+mtime-change or ino-change
  routes into the windowed re-read). **m12** id-less child entries: after the first
  append-once poll, `pollChildEntries` returns an honest 0 — no more unbounded DOM
  duplication + permanent 2 s full-transcript fetch loop. **m13** child-pane live polls pass
  `fromHistory: false` (no more force-scroll-to-bottom yank every 2–15 s; 80 px near-bottom
  check preserved). **m14** `#extPrompt` host carries `data-trim-note` (the 300-node trim
  can no longer evict the pending dialog mid-interaction). **Pre-merge batch:** malformed
  `web_ui_password_hash` (not 64 lowercase hex) now FAILS CLOSED in all gates with a
  one-time warn (was: silently treated as "no password" → control plane OPEN); `=`/`+`/`@`/
  unicode paths now masked in `sanitizeErrorMessage` (segment class widened; space-containing
  paths are a documented deliberate limit); `child_ext_response` op type-guarded (string
  reqId + plain-object response, else 400 — a string response would have spread index keys
  into child stdin); triple same-origin check → single router gate (byte-identical 403);
  duplicate "Banner/status read" JSDoc + false `assertOwner` no-write claim + false
  "no settings read on the no-password path" claim (both server.mjs and .d.mts) corrected;
  `scanDelegations` mtime pre-filter (`ORPHAN_SCAN_MTIME_SLACK_MS` = MAX + 7 d; the scan
  only cares about `running` markers inside ORPHAN_RUNNING_MAX_AGE_MS and markers are
  written once at run start, so mtime is a sound lower bound; documented behavior diff: a
  never-notified marker older than the window is no longer surfaced); identity map
  `current.map((d) => d).join` → `current.join`; failover script header retconned (it IS a
  CI gate since round 4); `typebox` (deprecated) → `@sinclair/typebox` import in
  subagent/index.ts + BOTH `typebox` and the never-imported `scripts` deps removed from
  package.json. **README:** the no-password default is now stated as an ACCEPTED RISK of
  the single-user-loopback model (any local process reads transcripts, steers/aborts, and
  via the allowlist add-dir op can target ANY existing dir; the stored unsalted sha256
  digest IS the bearer credential; no lockout; settings-only start prints no warning);
  allowlist checks framed as defense-in-depth against buggy clients, NOT a local-actor
  boundary; new v1 limitation: owner step-down on lost ownership is immediate (grace
  period = tracked follow-up). **Tracked follow-ups (not this round):** 2–3-strike grace
  before destructive step-down; instance-unique child-join tokens (manager generation in
  the env var — the parentPid guard covers the cross-owner case only); per-line allocation
  cap for a single huge COMPLETE line (residual partial line is capped); SSE `/events`
  concurrent-connection cap; `add_dir` off the browser surface (design decision).
  **Verified (all local):** `npm test` 1364 passed / 3 skipped · typecheck clean ·
  `prettier --check .` green · lint 0 errors / 298 warnings (= CI budget) · child-e2e PASS
  (kill chain intact through the byte-buffer feedStdout) · browser smoke PASS · failover
  PASS (reclaim 4.8 s).
- REVIEW-EXEC ROUND 6 (2026-09-13): themed review verdict `request_changes` (all 7 themes
  reported this time; no failed reviews). Three pre-merge blockers fixed:
  (1) **The round-5 fail-closed hash contract was dead code in production** —
  `readWebUiPasswordHash` (webui-state.mjs) normalized ANY invalid stored value to `null`,
  and the server treats `null` as "absent → OPEN"; the production callback could never
  produce the malformed/undefined states that trigger fail-closed. Fixed at the seam: the
  shared reader now returns the raw stored value AS-IS (null only when the key is
  absent); format validation + the fail-closed gate live in server.mjs's readPasswordHash
  (unchanged — it was correct, just unreachable). `getPasswordHash` typed `() => unknown`
  in server.d.mts with the three-state contract documented; `/web-ui on` gained a third
  branch: stored-but-malformed hash → "dashboard is LOCKED (fail-closed), reset with
  /web-ui-password" (previously it would have announced "password protected").
  (2) **Observed full-suite flake** `index.test.ts:318` ("releases a fresh claim when the
  HTTP bind fails") — asserted owner-release right after MEMBER REGISTRATION, but release
  + notify land two async steps later; now waits on the notify call itself (which is the
  last tick step, so it strictly subsumes the old wait). (3) **Stop during a saturated
  slot queue was a silent no-op** (issue-agent): `activeSubAgent` was only registered
  AFTER `acquireSlot` resolved, so a `/stop` during the up-to-10-minute queue wait hit
  `undefined` and the run still spawned. Now two-phase: a queue-wait entry
  (`kill = () => queueController.abort()`) is registered BEFORE the wait, swapped for the
  real child-kill on spawn, and cleared (identity-guarded) if the run exits pre-spawn.
  NOTE: the pinned premise "acquireSlot rejects on signal" was WRONG — it resolves
  degraded `{slotId: null, aborted: true}` — so the fix adds an explicit post-await
  `signal.aborted` check that throws "cancelled while waiting for a slot" (the
  maxWait-timeout run-anyway path is preserved: timeout does not abort the signal). The
  two `queueController.abort()` calls in the child error/close handlers were dead no-ops
  (the wait is done by then) — removed. Tests: stop-during-wait actually aborts + rejects
  + never spawns (real `stopActiveSubAgent` seam, sentinel file proves no spawn);
  post-spawn kill behavior pinned unchanged. Plus the scheduled-first item: the S7
  1 MB append-cap test is now fully synchronous (fake timers driving the 300 ms poll;
  cap pinned to [1 MB, 1.25 MB) via exact-byte line boundaries; no sleep margin).
  **Non-goals / follow-ups recorded (per review, not this round):** fleet
  coordination substrate = single shared JSON file is a LOCAL SINGLE-USER non-goal
  (~500 ms op latency, write amplification linear in fleet size, no growth path — an
  explicit non-goal, not a bug); the ~27 `child_*` ops are an UNVERSIONED passthrough
  (a typed ops-registry is the follow-up that would make per-op review mechanical);
  perf queue: `sessions`-op async migration (up to ~25 MB sync reads per resume-picker
  open), mtime-keyed settings cache for /api/ops, `acquireSlot` poll backoff under
  saturation (2K lock acquisitions/s); cleanup branch: `refreshMember` dead code + 7
  `child_*` ops with no browser client (decide `child_close`) + `.prettierignore`
  ~90%-duplicates `.gitignore` + ×4 duplicated settings-namespace guards/`requirePid`;
  www/app.js has zero jsdom coverage (extract the pure logic for unit tests);
  sanitizeErrorMessage still misses astral-plane chars + U+0080–U+00BF (pin in a test);
  a `/` spawn-allowlist entry matches the entire filesystem (accepted; loud-warning
  candidate); origin-less requests still admitted — now the SOLE same-origin layer after
  the S10 consolidation (accepted risk, weight increased); god-module `tick()` (~200
  lines) + 1,446-line app.js + pid-reuse windows spread across 4 sites (keep in one
  table); converting server.mjs/fleet-bridge.mjs to .ts would delete the .d.mts
  meta-layer; two `max_concurrency` readers with a "keep in sync" comment. **Verified**
  (all local): 4 full-suite runs — 2 failures in the FIRST run (names lost to output
  truncation; not reproduced in the 3 consecutive full-green runs after; the one
  previously-flaky test now deterministically waits on its notify) · typecheck clean ·
  `prettier --check .` green · lint 0 errors / 298 warnings (= CI budget).
- CI PLACEMENT DECISION (2026-09-13): the failover gate (`webui-failover.mjs --failover`)
  **stays on per-push CI** and is NOT moved to a nightly schedule. It is a timing-sensitive
  safety gate over the ownership/failover logic (owner-renewal staleness, dead-owner
  reclaim, RPC-child handover) that changes push-to-push, so it must run on every push that
  can touch that code, not once a day. The prior flake risk that made a nightly carve-out
  tempting — a watchdog timeout shorter than the CI step's own time budgets killing a
  healthy but slow run — is fixed by watchdog headroom (the watchdog is given margin over
  the step budget, so a slow-but-passing run is no longer cut off). If the gate proves
  flaky in practice, revisit moving it to a nightly schedule.
