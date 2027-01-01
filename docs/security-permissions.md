# Permissions & security gates

The shell gate end to end: the safe-prefix allowlist and where it may live, per-prefix and per-path `allow|deny|ask` policies, the three sandbox scopes and their precedence, session-scoped overrides, protected write targets, the `dangerous_tool` execution channel, and the dangerous-call flagging it leaves visible in the TUI and the fleet web UI.

Overview and quick start: [README — Permissions](../README.md#permissions).

little-coder gates `Bash` tool calls against a built-in safe-prefix whitelist (`ls`, `cat`, `head`, `tail`, `git log/status/diff`, `find`, `grep`, `cp`, `mv`, `mkdir`, `touch`, etc.) before pi's own confirmation flow ever sees them. Commands the whitelist does not pre-approve (including `rm` and `sudo`, which are intentionally not on the list) are held by the **sandbox policies**: by default every one of them prompts the user with “Command not on the allowlist — run it?” — see [Sandbox policies](#sandbox-policies-sandbox-and-the-ask-prompt).

Path inspection dereferences environment variables, simple `${NAME:-word}` defaults, nested parameter references, standalone shell assignments, and quoted or unquoted `cd` targets without running shell code. Command substitution, arithmetic, arrays, and ambiguous values that could split into multiple arguments still prompt fail-closed; the literal and expanded path interpretations are both checked when quote removal makes them differ.

Two env vars control the gate:

| Env var                        | Values                                       | Effect                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ------------------------------ | -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `LITTLE_CODER_PERMISSION_MODE` | `auto` _(default)_ / `accept-all` / `manual` | `auto`: gate any bash command not on the whitelist per the sandbox policies (default: prompt). `accept-all`: skip the gate entirely, every bash call passes (the benchmark runner sets this) — it does **not** skip the security layer (destructive-pattern confirms + protected-path write blocks) or `dangerous_tool`’s own prompt, which are independent of the permission mode. `manual`: same as `auto` but nothing not pre-approved runs or prompts — it is blocked outright. |
| `LITTLE_CODER_BASH_ALLOW`      | comma-separated prefixes                     | Extra allow-prefixes merged with the built-in list. **Trailing whitespace is meaningful**: `"make "` allows `make test` but not `makefoo`; `"make"` allows both.                                                                                                                                                                                                                                                                                                                    |

Examples:

```bash
# Add 'make' (with word-boundary) and 'docker compose ps' on top of the defaults
export LITTLE_CODER_BASH_ALLOW="make ,docker compose ps"

# Skip the gate entirely (use this only inside controlled environments)
export LITTLE_CODER_PERMISSION_MODE=accept-all
```

Write/Edit confirmations are pi's responsibility; little-coder doesn't intercept those.

### Settings-file allowlist

The same allowlist can live in the existing pi settings files, which is usually
better than an env var: it's per-user or per-repo instead of per-shell.

| File                                                                  | Scope    | When it's honored                                                                                                                   |
| --------------------------------------------------------------------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `~/.pi/agent/settings.json` (or `$PI_CODING_AGENT_DIR/settings.json`) | per-user | always                                                                                                                              |
| `<repo>/.pi/settings.json`                                            | per-repo | **only after the project is trusted** (pi's project-trust flow) — an untrusted repo's settings file can't widen the shell allowlist |

```json
{
  "little_coder": {
    "security": { "prefixes": ["make ", "docker compose ps "] }
  }
}
```

- Same word-boundary convention as the env var: entries are **prefix-matched**,
  and the **trailing space is the word boundary** (`"make "` allows `make test`
  but not `makefoo`; `"docker compose ps"` without the trailing space would
  also match `docker compose psfoo` — add the space).
  **Project-scope** entries (the repo's `.pi/settings.json`) are
  auto-normalized to word-boundary form — `"make"` is stored as `"make "`
  (allows `make …`, not `makefoo`); global-file and env entries keep their
  exact form (your own values, your caveat).
- An entry can carry a **per-prefix policy** instead of bare allow:
  `"make ": "ask"` confirms each `make …` call; `"rm ": "deny"` hard-blocks
  it (even via `dangerous_tool`). The bare array form above is all-allow.
  Manage policies with `/security-prefix` (see below).
- Merged additively with the built-in list and `LITTLE_CODER_BASH_ALLOW`
  (pure union — settings can only add, never remove built-ins).
- In a repo's `.pi/settings.json`, `security.prefixes` accepts the **array
  form only** (per-repo maps and per-prefix policy objects are a user-file
  concept; anything else there is silently ignored).
- **Migration:** the retired `little_coder.bash_allow` key is moved
  verbatim to `security.prefixes` **once at startup** (arrays stay arrays,
  the `"global"`/per-repo object structure is unchanged — a migrated file
  behaves exactly as before). Your global file is always migrated; a repo's
  own `.pi/settings.json` only when the project is trusted (an untrusted
  file stays byte-identical). If the migration write fails, the session
  keeps reading the legacy key (your allows are never dropped) and says so.
- Project trust for this gate follows pi's `trust.json`: a **parent
  directory** marked trusted also trusts every repo under it — so a repo
  that lives under a trusted parent inherits that trust, and its own
  `.pi/settings.json` `security.prefixes` is honored. **Warning:** trusting a
  parent directory auto-approves shell commands (`security.prefixes`) for
  **every** repo under it — the trust decision is stored per agent dir in
  `trust.json`, not per repo.
- **Session-only trust is not honored by this gate.** pi's interactive
  trust prompt offers "trust for this session only"; that session-level
  grant is **not** persisted to `trust.json`, so little-coder's trust gate
  does not see it — per-repo settings (`security.prefixes`, model profiles, the
  `token_limit_auto_continue` opt-out) stay off until the project is
  persistedly trusted (`/trust`) or a new session starts.
- **A workflow's `action` `write_file` node bypasses the tool-level write
  guard.** It is the runner writing the file inside the owner process, not a
  tool call, so the tool-level write permission check never sees it. The
  boundary is enforced at run time instead: the path is an author-written
  literal (never a template), resolved against the run's `cwd` (or `~/`), and
  refused if `..` traversal, an absolute path outside those bounds, or a
  symlink resolving outside them. Same trusted-author stance as a `code`
  node's `vm` boundary — hygiene against a sloppy path, not a sandbox against
  a chosen one.
- **Project-scope workflows are gated by the same project trust.** A repo's
  `.little-coder/workflows/*.json` executes code in the owner process (code
  nodes) and registers command/tool bindings at load, so an untrusted
  project's project-scope workflows are not listed, bound, or executed
  (`/workflow` refuses with a notice); global-scope workflows
  (`~/.little-coder/workflows/`) are a user file and are always honored.
  Trusting a project (`/trust`) enables them.
- The settings-file allowlist is **cached for the session** (keyed on the
  canonical repo path); a mid-session edit to a settings file applies after
  the next `/security-prefix`/`/allow`/`/deny`/`--reload` or the next session,
  not the next
  turn. (This is
  deliberate — it keeps the one-time notices stable — while other
  `little_coder.*` settings are re-read on every use.) Trust revocation is
  **one-way** mid-session: un-trusting a project immediately drops its
  project-scoped prefixes (re-checked per call), but re-trusting does **not
  restore** them until the next `session_start`/`/security-prefix`/`/allow`/
  `/deny`/`--reload`.
- When a per-repo file contributes prefixes, the session shows a one-time
  notification (`bash allowlist: N project-scoped prefix(es) active from
.pi/settings.json: "make ", "docker compose ps ", …`) naming the active
  prefixes (first six, then a count) so the repo's auto-approval is
  visible, not silent. Same for the `/allow`-based repo-scoped notice.
- Malformed entries (non-strings, empty) are ignored without failing startup.

### Per-prefix policies: `/security-prefix` (and the legacy `/allow` / `/deny`)

`/security-prefix <prefix> <allow|deny|ask|default> [--global]` is the
unified home for the shell allowlist: it manages **per-command-prefix
policies** for the current repo by default (stored in your user settings
file — never into the repo's own `.pi/settings.json`, so a repo can't
auto-approve its own shell commands and nothing gets committed into your
working tree), or everywhere with `--global`:

- `allow` — the prefix is pre-approved (the old allowlist behavior);
- `deny` — matching commands hard-block, **even via `dangerous_tool`**;
- `ask` — matching commands get exactly one confirm; `allow` additionally
  suppresses the security layer's destructive-pattern double-prompt (one
  approval, one intent);
- `default` — removes the entry.

Bare `/security-prefix` shows the effective per-prefix policy for the
current command context; bare `/security` shows the full security status
(sandbox scopes + prefixes + paths, each entry labeled with its source;
the built-in stock path layers are always listed — `deny (built-in): …` /
`ask (built-in): …` — so the defaults stay visible even with zero user
entries).

`/allow <command> [--global]` and `/deny <command> [--global]` remain as
**deprecated thin aliases**: `/allow` stores `allow`, `/deny` removes the
entry — same repo-scoping, same normalization, same storage key. (`/allow
--reload` / `/deny --reload` still discard the session-cached allowlist
without writing anything.)

`security.prefixes` in the user file accepts two equivalent shapes (the
array form is all-allow; the object form holds per-prefix policies, and a
mixed object may map some prefixes to `"allow"`/`"deny"`/`"ask"` and list
others as bare allows under `"global"`/repo keys):

```json
{
  "little_coder": {
    "security": {
      "prefixes": {
        // per-repo map (what /security-prefix writes)
        "global": ["make "], // reserved key = applies everywhere
        "/path/to/little-coder": ["docker compose ps "]
      }
    }
  }
}
```

The plain-array form above stays fully supported (purely global). When the
writer runs against an array-form file, it converts it to the map form,
preserving existing entries under the reserved `"global"` key. Once a repo's
list is emptied again the value collapses back to an array.

- Repo key = the directory you launch little-coder from (canonicalized with
  `realpath`, the same convention as `trust.json`). Because the key is the
  canonical launch path, **moving a repo (or adding a new symlink alias)
  orphans its policy entry** in your global settings — re-run
  `/security-prefix` from the new path.
- Input is normalized to a word-boundary prefix: `/security-prefix make test allow`
  stores `"make test "` (allows `make test …`, not `make build`); a single pair
  of surrounding quotes is stripped (`/security-prefix "make test" allow` stores
  `"make test "`).
- Changes apply **immediately** in the running session and persist across
  launches; a one-time notice names the active repo-scoped prefixes (first
  six, then a count).
- `/deny` (and `/security-prefix <prefix> default`) only removes settings-file
  entries. If the command is still allowed via the built-in safe prefixes,
  `LITTLE_CODER_BASH_ALLOW`, or your global list, the reply says exactly which
  source keeps it allowed — built-ins can never be removed (use a different
  `LITTLE_CODER_PERMISSION_MODE` or remove the global entry instead).
- The writer is fail-safe: a malformed `settings.json` is never clobbered;
  the command reports the error and leaves the file untouched.

### Sandbox policies: `/sandbox` and the `ask` prompt

The allowlist decides _what_ is pre-approved; sandbox policies decide _what
happens to the rest_ — and can tighten even the pre-approved language
families:

| Scope        | Covers                                                                                                             | Default |
| ------------ | ------------------------------------------------------------------------------------------------------------------ | ------- |
| `python`     | the `python` / `python3` / `pytest` family (allowlist entries that run Python code)                                | `ask`   |
| `typescript` | `tsc`, `jest`, and the TS diagnostics (`npm [run] typecheck`, `npm test`, `npx tsc …`, `npx vitest run`, …)        | `ask`   |
| `dangerous`  | everything else that matches no valid allowlist prefix (the old “not in SAFE_PREFIXES” catch-all, incl. operators) | `ask`   |

Out of the box, **all three scopes default to `ask`**: anything the allowlist
does not pre-approve — including the python/TS families, which used to run
silently — is user-confirmed before it executes.

**Why is there no `node` scope?** `node`/`npm`/`npx` (except the TS
diagnostics, which fall under `typescript`) are pre-approved by the
SAFE_PREFIXES allowlist and are never re-gated by policy: the scopes exist
only for the two interpreter families that execute code (`python`,
`typescript`). Everything that matches no allowlist prefix at all lands in
`dangerous`.

Policy values:

- `allow` — pre-approved, runs as usual.
- `deny` — blocked; the block message tells the agent to call
  `dangerous_tool` (see below).
- `ask` — the call is held and the user gets the **“Dangerous Command,
  Execute?”** prompt with the same bell/attention cue as `ask_user`. An
  approved call runs through the normal bash path; a denied call is blocked
  with a `user denied execution` reason. With no UI available (headless),
  `ask` fails closed. While the prompt is open the session is in the same
  _user-wait_ state as `ask_user`: the tool call’s timeout re-arms and the
  session’s concurrency slot is released until the prompt resolves.

Precedence (highest wins, resolved **per scope** — so `python`, `typescript`
and `dangerous` can each come from a different level):
session override → env var → trusted repo settings → user settings → default.

1. `/sandbox-session` override (this session only, per-session store — see below)
2. `LITTLE_CODER_SANDBOX_PYTHON` / `LITTLE_CODER_SANDBOX_TYPESCRIPT` /
   `LITTLE_CODER_SANDBOX_DANGEROUS` (`allow` | `deny` | `ask`)
3. `<repo>/.pi/settings.json` → `little_coder.sandbox` — **only when the
   project is trusted** (fail-closed, same trust gate as `security.prefixes`)
4. `~/.pi/agent/settings.json` → `little_coder.sandbox`
5. the defaults above

```json
{
  "little_coder": {
    "sandbox": { "python": "ask", "typescript": "deny", "dangerous": "ask" }
  }
}
```

Or interactively: `/sandbox python ask` — persisted to the user settings
file and effective on the very next command (no reload). Bare `/sandbox`
prints the effective policies and where each one comes from (a
session-scoped override is labeled `[session]`); a bad arg gets a usage
error. `/security-python` and `/security-ts` are exact aliases of
`/sandbox python` / `/sandbox typescript` (global settings only, with the
same bare-invocation status line).

#### Session-scoped overrides: `/sandbox-session`

`/sandbox-session` does the same thing as `/sandbox` **without touching any
settings file** — the override lives in a per-session store
(`~/.pi/agent/security-session/<session-id>.json`) for the current session
only and is the highest-precedence level (it beats env vars and settings
for this session):

- `/sandbox-session python ask` — override `python` for this session
  (effective on the very next command)
- `/sandbox-session python default` — remove that one override (falls back
  to env/settings/default)
- `/sandbox-session reset` — clear all session overrides
- bare `/sandbox-session` — show the active session overrides and the
  resulting effective policies

A forked or new session has a different session id, so it inherits none of
them; the store is also cleared when the session shuts down (and swept for
stale entries on startup). Use it to relax or
tighten a scope for the duration of a task (e.g. `/sandbox-session python
allow` while driving an interactive interpreter) without rewriting your
settings. `manual` mode still blocks anything not pre-approved outright.

**Policies only tighten, never loosen.** A `deny`/`ask` family policy
overrides even explicit allowlist entries for that family —
`/security-prefix "python3 " allow` cannot resurrect python execution that
the policy denies. The per-prefix policy is the first checkpoint of the
decision: `deny` beats the allowlist and the `dangerous_tool` escape hatch;
`ask` downgrades any allow (scope or allowlist) to a single prompt; `allow`
keeps the scope/allowlist decision but suppresses the security layer's
destructive-pattern confirm (one approval, one intent — H1 protected-path
blocks still apply). `manual` permission mode still blocks anything not
pre-approved outright (policies never loosen the gate, so no prompt is shown
there).

### Protected write targets: `/security-path` and `/insecure-session`

Independent of the gate, the security extension watches for **writes to
protected paths** (`.env`, key/credential files, `.pem`/`.key`, `.git`, …)
in bash commands — redirects (`>`, `>>`, `tee`), `cp`/`mv` destinations, and
`cat > file`. The target's **per-path policy** is consulted first:

- `allow` — the previously unconditional block lifts (one info notice names
  the path, then the command proceeds);
- `ask` — a single confirm for the write;
- `deny` — blocked;
- none (or the target can't be extracted) — the unconditional block stays.

Resolution for a path key (first hit wins): **session per-path entry**
(exact path, `/insecure-session path …`) → **session blanket** → trusted
project file → global file. The `[session]` entries show up in
`/security` status and die with the session.

This applies to `bash` **and** `dangerous_tool`, and to every prefix-policy
case — an allowlisted prefix never weakens it. Manage path policies with
`/security-path <path> <allow|deny|ask|default> [--global]` (repo-scoped by
default, stored in `little_coder.security.paths`); bare `/security-path` and
bare `/security` show status.

`/insecure-session` is the session-only override (this session, never
persisted, cleared on session end). **Blanket per category**: `/insecure-
session all <policy>` sets path, prefix, python and typescript policies at
once; the four-positional form `/insecure-session <path> <prefix>
<python> <ts>` sets them individually — a blanket applies to EVERY check
in its category. **Per-entry**: `/insecure-session path <path>
<allow|deny|ask|default>` sets a policy for exactly that path, and
`/insecure-session prefix <prefix> <allow|deny|ask|default>` for exactly
that command prefix (longest match within the session set); a per-entry
value beats the blanket for its own path/prefix, and `default` removes
the single entry. It is the quick “be permissive while I work in this
session” lever; `/sandbox-session` manages the sandbox scopes separately.
Use it deliberately — it relaxes the security layer, not just the gate.

### `dangerous_tool` — the execution channel for denied commands

When the gate blocks a bash call, the block message now directs the agent: _to
have the user execute this command, call the tool `dangerous_tool` with the
same command — it prompts 'Command not on the allowlist — run it?' and, if approved,
executes the command and returns its output._ (The old wording told agents to
`ask_user`; that only asks, it never executes.)

- `dangerous_tool { command, timeout? }` — prompts with the same **“Command
  not on the allowlist — run it?”** title and rings the same attention bell as
  `ask_user`. Its choices are **Yes** (run once), **For this Session** (remember
  the exact command), **Permanently** (edit and save an allowlist prefix for
  this project or globally), and **No**. The permanent modal toggles scope with
  Tab; non-TUI dialogs use equivalent input and scope prompts. On approval it
  runs the command via pi's standard local shell operations
  (identical shell/env semantics to the bash tool) and returns the output,
  tail-truncated exactly like the bash tool (the full output is saved to a
  file in `/tmp` and the truncation footer names it). Execution is capped at
  30 minutes unless a shorter `timeout` (seconds) is given. Non-zero exits,
  denials, and execution failures come back as tool errors so the agent
  adapts instead of retrying.
- The command is re-checked by the security extension: a per-prefix policy
  `deny` still hard-blocks, and writes to protected paths (`.env`, keys,
  `.git`, …) are still blocked — the tool's own approval does not weaken
  them. Unlike `bash`, there is **no destructive-pattern confirm** on this
  channel: the tool's own “Command not on the allowlist — run it?” prompt is the single
  human checkpoint for that exact command (a prefix `ask` on the same
  command is satisfied by that same prompt, not a second confirm).
- Headless (no UI): the tool fails with an explicit error and does NOT
  execute — approval is the point.
- **Subagents have no UI either**, so `dangerous_tool` fails closed in child
  runs (and an `ask` policy on a bash call does the same): a delegated run
  cannot surface a prompt, and its model must route around the blocked
  command. For delegation-heavy workflows (subagent pipelines, CI, e2e),
  pre-approve the families the children actually need —
  `little_coder.sandbox.python` / `typescript` set to `allow` in the global
  settings, or `LITTLE_CODER_SANDBOX_PYTHON=allow` /
  `LITTLE_CODER_SANDBOX_TYPESCRIPT=allow` in the environment — instead of
  letting children dead-end on `ask`.
- While the prompt is open the session is in the same _user-wait_ state as
  `ask_user`: the concurrency extension releases the session slot while the
  prompt is up (the wait lands mid-call — it is marker-driven, re-acquiring
  the slot when the prompt resolves; if the prompt never appears the slot is
  simply kept) and the tool is on the tool-timeout's human-wait exclusion
  list (waiting on a human is not waiting on CPU).

### Dangerous-call flagging

Every **dangerous-scope** bash invocation marks its session — whatever the
outcome: prompt-approved, auto-allowed (a `For this Session` recall or a
`dangerous: allow` policy), or denied/blocked. The flag is a visibility
affordance, never a gate: the mark is written fire-and-forget to a
per-session record in `$PI_CODING_AGENT_DIR/little-coder-dangerous-calls.json`
(count, last command truncated to 240 chars, last decision, timestamps) and
can never block or fail a command.

Where the flag shows up:

- **TUI footer** — a `dangerous` segment (same extension as the subagent
  activity segment): a ⚠ badge with the count, amber while every flag so
  far ended in a denial, red once a dangerous command actually executed.
  Hidden while the session has no flags.
- **Fleet web UI** — a red `⚠N` badge on the member's card and detail pane
  (hover shows the last dangerous command and its outcome); see
  [web-ui.md](web-ui.md).

Records age out on their own: an entry is reaped when its owning process
is gone for over an hour (dead or recycled pid, the same probe discipline
as the pending-prompt outbox) or unconditionally after a 7-day TTL. One
note on scope: `LITTLE_CODER_PERMISSION_MODE=accept-all` skips the gate
entirely, so nothing is classified and nothing is flagged — flagging
follows the gate.
