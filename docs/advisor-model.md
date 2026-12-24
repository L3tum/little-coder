# Advisor model

A small local working model can consult one stronger "advisor" model — a
stronger cloud model the user configures explicitly — when it is stuck, faces
a risky design call, or wants a second opinion. The consultation is a one-shot
isolated `pi` child run through the subagent runner: the advisor gets a
read-only toolset (read/grep/glob/lsp + websearch/webfetch, no bash or file
edits), answers, and is gone. The advisor's answer comes back as text; nothing
in the working session changes.

## Configure: `/advisor-model [provider/model]`

The advisor model is stored as `little_coder.advisor_model` (`provider/model`,
pi's `--model` spelling) in the global settings file
(`$PI_CODING_AGENT_DIR/settings.json`), persisted through the same locked
writer as `/subagent-model`.

```
/advisor-model                       # show the current value (or the unset hint)
/advisor-model anthropic/claude-sonnet-4   # set it (validated against the /model catalogue when reachable)
/advisor-model clear                 # remove it (also: none / unset)
```

Values are checked against the session's model catalogue (`provider` is the
first `/`-segment, the model id is the rest — ids containing `/` are handled).
When the catalogue API is unreachable the value is still stored and the notice
says it was **not validated**; a catalogue miss is rejected with a warning.
There is exactly one global advisor model — no per-agent scoping, no
`/advisor-models`.

## The tool: `ask_advisor`

`ask_advisor({ question, context? })` is the agent-facing path (works in
subagent mode too — it is a tool). Behavior:

- No advisor model configured → a failed tool result telling the agent to ask
  the user to run `/advisor-model <provider/model>` — it NEVER silently falls
  back to the current model.
- Consultation failure (unknown model id, provider down, child crash) → the
  child's error text as a failed tool result; the tool never throws.
- Success → the advisor's final answer as plain text.

The child run is a one-shot `pi -p --mode json --no-session` spawn with
`--model <advisor>` and the read-only `--tools` allowlist, spawned via the
subagent extension's public API (`subagent/api.ts`) — so it inherits the
machine-wide concurrency slot, transient-error retry, and temp-file handling
of every other child run.

## The command: `/advisor <question>`

The human-facing shortcut for the same consultation; the answer is shown via
a UI notification. Interactive-only: like `/readme`, it reports a friendly
warning and does nothing inside subagent mode (agents there use the tool).

## Why

The whole little-coder thesis is a small local model doing the working loop.
Its weak spot is exactly what a frontier model is cheap to delegate: a single
hard question — architecture judgment, an unfamiliar API, a subtle bug you
cannot localize. Routing that through one explicitly configured stronger model
keeps the default path local and offline-capable while giving the worker an
escalation valve, without the user having to context-switch.

Implementation: `.pi/extensions/advisor/` (`index.ts` — commands + tool,
`settings.ts` — the `little_coder.advisor_model` store on the shared locked
writer, `consult.ts` — the consultation with an injectable child-runner seam
so tests never touch providers or processes; see `advisor.test.ts`).
