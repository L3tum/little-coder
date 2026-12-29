# Workflows

Workflows run a **static DAG of nodes** — subagent calls, code steps, splits,
joins, and human gates — as a single command. A workflow is a JSON document
checked into the repo (or your home dir); the runner executes it
deterministically in topological order, fans out where you tell it to, and
surfaces one human gate request at a time through the normal UI paths.

```
/workflow <name> [json-args | raw-arg]     run a workflow (interactive + web-UI children)
/workflows                       list available workflows + node counts + bindings
/workflow-resume [runId]         resume a stopped/failed run (no args: list resumable runs)
/workflow-stop                   abort all in-flight runs for the session
/register-workflow-command <wf> <command>   bind a workflow to a slash command
/unregister-workflow-command <wf>          remove a command binding
/register-workflow-tool <wf> <tool> <description>
                                     bind a workflow as an LLM-callable tool
/unregister-workflow-tool <wf>             remove a tool binding
```

A run never blocks the calling session: the DAG executes as the command's
turn, the owner/child session stays responsive, and every transition is
recorded in a per-run sidecar (below) so the web dashboard can render live
progress.

**A workflow is a configurable pipeline: the same thing a TS pipeline is,
declared in JSON.** The node set covers the same ground — delegation
(`subagent`), computation (`code`), fan-out (`split` + map edges), collection
(`join`), conditional routing (`switch` / `if`), human review (`gate`) and side
effects (`action`) — and the runner reuses the same delegation, threading,
marker and plan-phase machinery the TS pipelines do. What a JSON workflow does
NOT get is the three capabilities that need code in the loop: **delivery
confirmation** of a handoff (an async extension-responder ack), **handoff
arming** (re-checking that a mode's tool is actually live before telling a
model to call it), and a **respawn policy** (re-issuing a handoff with a
different transport when it self-declines). Use a TS pipeline when a step
needs one of those; use a workflow for everything that is a graph of work.
Note also that sibling nodes run **sequentially** (the runner walks the
topological order with `await` per node), so a two-review fan-out is a queue,
not a race.

## Where workflows live

| Scope   | Path                                                    | Notes                                                          |
| ------- | ------------------------------------------------------- | -------------------------------------------------------------- |
| project | `<project>/.little-coder/workflows/<name>.json`         | loaded when running in that project                            |
| global  | `~/.little-coder/workflows/<name>.json`                 | user fallback when no project workflow of the same name exists |
| bundled | `.pi/workflows/<name>.json` in the little-coder package | shipped with the installation; read-only                       |

Resolution is **first-hit-wins, project → global → bundled**. The bundled
fallback is `.pi/workflows/` beside the installed package; set
`LITTLE_CODER_BUNDLED_WORKFLOWS_DIR` to use another bundled directory. Both
launchers set that variable from their package root. Set
`LITTLE_CODER_WORKFLOWS_DIR` to replace the whole lookup with one directory;
in override mode bundled workflows are intentionally not consulted.

Workflow names are sanitized to `[a-z0-9][a-z0-9-_]{0,63}` — the editor and
server enforce it, so a name that is not already valid simply does not
resolve. A malformed file (invalid JSON / not an object) does not shadow a
valid lower-priority file of the same name: resolution falls through project,
then global, then bundled. If no copy loads, the workflow does not resolve.

Bundled files are package data. Saving a global or bundled workflow creates a
**project override** instead of modifying the source; deleting a bundled
workflow is refused/not-found. The bundled `deep-plan` workflow is included in
the npm package, so it is available without copying JSON into your user
directory.

## The document format

```jsonc
{
  "name": "split-review", // convention: matches the file name
  "version": 1,
  "description": "Review a diff in parallel, then synthesize.",
  // Optional registration bindings (see _Workflow as command / tool_):
  // "command": "review",            // → /review runs this workflow
  // "tool": "split_review",         // → the LLM can call this workflow
  // "toolDescription": "Review a diff in parallel.", // required with "tool"
  "args": {
    // optional run arguments (name → { type: "string", required?, default?, description? })
    "focus": {
      "type": "string",
      "required": true,
      "description": "The focus of the review",
    },
    "style": { "type": "string", "default": "strict" },
  },
  "nodes": {
    // id → node definition
    "diff": {
      "type": "subagent",
      "agent": "RESEARCH",
      "task": "Collect the diff for {{args.focus}}.",
    },
    "items": {
      "type": "split",
      "input": "diff",
      "delimiter": "\n",
      "trim": true,
      "dropEmpty": true,
    },
    "rev": {
      "type": "subagent",
      "agent": "REVIEW-BUGS",
      "task": "Review this change:\n\n{{item}}",
    },
    "merged": { "type": "join", "input": "rev", "delimiter": "\n\n---\n\n" },
    "ok?": { "type": "gate", "prompt": "Apply these findings?\n{{merged}}" },
    "fix": {
      "type": "code",
      "code": "(ctx) => 'findings:' + ctx.inputs['ok?']",
    },
  },
  "edges": [
    { "from": "diff", "to": "items" },
    { "from": "items", "to": "rev", "kind": "map", "limit": 8 },
    { "from": "rev", "to": "merged" },
    { "from": "merged", "to": "ok?" },
    { "from": "ok?", "to": "fix" },
  ],
}
```

Hard caps (documented so the editor can warn early): at most
`MAX_WORKFLOW_NODES` = **100** nodes per workflow. The optional
`command` / `tool` binding names are filename-safe lowercase identifiers
(`[a-z0-9][a-z0-9_-]*`, no length cap); `tool` requires a non-empty
`toolDescription`. An optional per-arg `description` (string) labels the
argument in the web run dialog and in the tool's parameter schema.

### Node types

| type       | fields                                                                             | produces                                                                      |
| ---------- | ---------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `subagent` | `agent` (catalog name), `task` (template), optional `model`, `thinking`            | a single string — the agent's final output                                    |
| `code`     | `code` (function expression `(ctx) => ...` or module script)                       | a string **or string[]**                                                      |
| `split`    | `input` (node id whose output to split), `delimiter`, optional `trim`, `dropEmpty` | a `string[]`                                                                  |
| `join`     | `input` (node id whose `string[]` to join), `delimiter`                            | a single string                                                               |
| `gate`     | `prompt` (template shown to the human)                                             | its input, unchanged — the node is a checkpoint, not a transform              |
| `switch`   | `input` (template), `cases` (ordered `{label, <op>}` / `{label, default: true}`)   | the rendered `input` string, unchanged — routing is via the chosen case label |
| `if`       | `input` (template), optional predicate (`equals`/`notEquals`/`contains`/`matches`) | its input, unchanged — routing is via the `true`/`false` edge label           |
| `action`   | `action` (`notify`/`write_file`/`plan_phase`) + that variant's fields              | the variant's name (side effects happen **before** it is recorded)            |

`subagent.agent` must name an agent in the **catalog** — the built-in
little-coder agents plus any user/project agents discovered on disk (see
_Security model_ for what that widening means).

### Edges

`{ "from", "to", "kind?: "normal"|"map", "limit?" }`

- **normal** — the target receives the source's value as `ctx.inputs[from]`
  (subagent/join/gate targets get a single string).
- **map** — the source **must** produce a `string[]` (a `split` node, or a
  `code` node that returned an array). The target runs **once per item**,
  clamped to `limit` (or the `workflows.maxFanOut` setting), and its result
  is a `string[]` in item order. A node may have at most **one map input**.
- Node ids match `[A-Za-z0-9._-]+`; the graph must be acyclic.
- **A `gate` node must have exactly one outgoing edge** — Approve continues
  along it, Reject ends the run.
- **Labeled edges** — only a `switch`'s or an `if`'s outputs may carry a
  `label`. A switch's must be one of its case labels (each case label carried
  by exactly one outgoing edge); an `if`'s must be exactly `true` or `false`
  (both present, one edge each). The runner follows the one label that matched
  and prunes the rest — see _Switching_ and _Branching without a case list_
  below.

### Templates

`subagent.task`, `gate.prompt`, `switch.input`, `if.input`, `action.message`
and `action.content` are templates. An `action.path` is deliberately **not** —
see _Side effects: the `action` node_. Placeholders:

| placeholder               | meaning                                                                                                                              |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `{{nodeName}}`            | the output of wired upstream node `nodeName` — **fenced as untrusted data** (nonce-tagged block) and byte-truncated before threading |
| `{{args.name}}`           | the run argument `name` — substituted raw (trusted user input)                                                                       |
| `{{item}}`                | the current item, on a map-fanned node only — fenced                                                                                 |
| `{{index}}` / `{{count}}` | the current item's 0-based index / total, map mode only                                                                              |

Unknown refs are a **validation error** (the run is refused before anything
executes), not a silent empty string.

Code nodes instead receive a context object:

```js
(ctx) => {
  // ctx.inputs: { [sourceNodeId]: string | string[] } — wired upstream outputs
  // ctx.args:   { [argName]: string } — resolved run arguments
  // ctx.item / ctx.index / ctx.count — map mode only
  return "string"; /* or string[] */
};
```

### Switching (conditional branches)

A `switch` node is a non-interactive branch: it renders its `input`
template (like a gate's prompt), walks `cases` IN ORDER, and takes the
first case whose operator test passes.

```json
{
  "type": "switch",
  "input": "{{read}}",
  "cases": [
    { "label": "bug", "equals": "bug" },
    { "label": "feature", "contains": "feature" },
    { "label": "looks", "matches": "^look[^a-z]" },
    { "label": "other", "default": true }
  ]
}
```

- Operators: `equals`, `notEquals`, `contains`, `matches` (regex source) —
  **exactly one** per case. A case with `"default": true` matches anything,
  takes no operator, and there is at most one (keep it last).
- Case `label`s must be non-empty and unique; every **non-default** label
  must be carried by exactly one outgoing edge (a default label may go
  unwired). A switch has **at least two** outgoing edges, all `normal`,
  all labeled with a case label of its own.
- A `switch` never takes a `map` input; its value is the rendered `input`
  string, visible to downstream nodes under the switch's id.
- The chosen case's label selects the outgoing edge; **unchosen branches
  are pruned** — their nodes (and everything reachable only through them)
  never run: no subagent spawn, no gate prompt. If no case matches, the
  run fails naming the case labels.

### Branching without a case list: `if`

An `if` is the two-label branch you actually reach for: one input, an
optional predicate, and exactly two outgoing edges labelled `true` and
`false`.

```json
{ "type": "if", "input": "{{triage}}", "contains": "critical" }
```

- With **no** predicate the test is non-empty-ness, which composes with the
  empty-ref rule below: an upstream `code` node returns `''` to mean "nothing
  to do", and the `false` arm runs. That is how a workflow expresses an early
  exit or an optional step without a case list.
- The four predicates are the switch's (`equals`, `notEquals`, `contains`,
  `matches`) and take the same value semantics — **at most one** may be
  present.
- Both arms must be wired. Unchosen arms are pruned exactly like a switch's,
  so a node that only one branch reaches may still be referenced downstream:
  it renders as an empty string (see _Templates_).
- The `if` node itself desugars to a `switch` with two cases in the validator,
  so the runner's branch pruning, seed re-derivation and marker bookkeeping
  are the same code paths. The saved document keeps `"type": "if"` — the
  sugar round-trips unchanged.

### Side effects: the `action` node

A workflow is otherwise a pure dataflow: its only effect on the world is what
its subagents do. An `action` node is the one place a graph states an
effect directly. It runs its effect FIRST, then records a value (the variant
name), so a downstream reference never sees a half-done effect.

| `action`     | fields                                 | effect                                                                                                                                                                         |
| ------------ | -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `notify`     | `message` (template)                   | `ctx.ui.notify(...)` — falls back to the `notify` event channel when the run has no UI (headless / tool). **Best effort**: an undeliverable notify still leaves the node `ok`. |
| `write_file` | `path` (literal), `content` (template) | write `content` to `path` on disk.                                                                                                                                             |
| `plan_phase` | `op` (`enter`/`exit`)                  | enter/leave plannotator's planning phase — the same handshake `/deep-plan` uses.                                                                                               |

- **`path` is a literal, never a template.** Values produced by an LLM are
  data, not instructions, and a path that changes per run makes a saved
  workflow unreadable. Resolve it against the run's `cwd` (or `~/`); `..`
  traversal, the cwd itself, absolute paths outside it, and symlinks that
  resolve outside those bounds all FAIL the node rather than writing.
  A `path` that is empty at authoring time is legal — templates are wired
  after nodes are placed — but an empty path fails at run time with a clear
  message.
- An abort takes effect before an `action`'s effect: a stopped run does not
  finish firing notifies or writing files mid-flight.
- `plan_phase` is per run: a run that entered the phase **always** leaves it
  when it ends (success, failure or abort), so a graph that enters and then
  fails cannot leave the session stuck in planning mode. A document may still
  pair `enter` with an explicit `exit` node for the precise ordering.
- The plan phase is the shared leaf in `_shared/pipeline-actions.ts`, the
  same handshake `/deep-plan` and `/deslop` drive — there is one
  implementation, not a workflow-shaped copy of it.

## Workflow as command / tool

A workflow can be registered as (a) a **slash command** and/or (b) an
**LLM-callable tool**:

```
/register-workflow-command <workflow> <command>
/unregister-workflow-command <workflow>
/register-workflow-tool <workflow> <tool> <description>
/unregister-workflow-tool <workflow>
```

- **Persistence** — the binding lives in the workflow def itself (the
  `command` / `tool` / `toolDescription` fields), written in the scope the
  workflow was found in (project or global, in place). A bundled binding is
  saved as a project override, leaving the package file untouched. `/workflows`
  shows each workflow's bindings.
- **Live registration** — registering takes effect immediately in the
  current session (the command / tool is usable right away). At every
  extension load, persisted bindings are re-registered, so they survive
  restarts without any re-registration step.
- **First hit wins** — when several workflows declare the same binding
  name, the one resolved first (project scope before global before bundled,
  then list order) keeps it; later duplicates are skipped with a notice. A
  name already taken by ANY other source (built-in command, prompt
  command, skill, another extension's tool) is refused at register time
  and skipped at load time — a binding never shadows an existing
  command or tool.
- **No unregister API** — pi has no way to remove a registered command
  or tool from the running session. Unregistration therefore removes the
  persisted field (so the binding is gone from the NEXT session onward)
  and tells you that the current session keeps it until restart.
- **The command binding** runs the exact same path as `/workflow <name>`
  — including the single-arg shorthand — with the name fixed. It is
  interactive-only: subagent processes are refused, just like `/workflow`.
- **The tool binding** exposes the workflow's declared `args` as its
  TypeBox parameters (each arg → `Type.String()`, `Type.Optional` unless
  `required`; the per-arg `description` is the parameter description).
  Its `execute` runs the workflow in-process and returns the terminal
  node output (the `result.md` body) as the result text; a failed or
  rejected run (including a gate with no UI to answer it) is an error
  tool result. Tool registration is NOT interactive-only — a subagent
  CAN register (it is an API-level binding), but invoking the tool from
  a subagent process is rejected cleanly, matching `/workflow`.
- **Trust** — a binding only widens WHO can start the workflow, never
  WHAT it runs: the same def, the same trust-gated caps, the same
  injection fences apply.

## Editor (Web dashboard)

The workflow editor is a snapshot-based surface:

- Every committed change (add/remove node, wire/unwire, case/arg edits,
  text fields on blur/Enter) pushes a document snapshot (deep clone) onto
  a history stack capped at 100.
- `Ctrl/Cmd+Z` undoes; `Ctrl/Cmd+Shift+Z` or `Ctrl/Cmd+Y` redoes. The
  toolbar Undo/Redo buttons mirror the stacks (disabled when empty).
- Loading a starter template or opening an existing workflow resets the
  history.
- The four starters are `split-review`, `triage`, `plan-dual-review-final`
  and `deep-plan-lite` (an `if` + `action` graph that writes a plan file and
  reports it — see _Branching without a case list_ and _Side effects_).
- Both editors (here and the TUI) offer `if` and `action` in the add-node
  palette, and both derive their node-type lists from the shared
  `NODE_TYPES` / `ACTION_KINDS` constants, so a type added in one surface
  appears in the other.

## Editor (TUI)

`/workflow-edit [name]` opens the full-screen TUI editor (no name → pick
from the workflow list or start a new one from `empty` / the starter
templates). It offers the same master-detail list/inspector editing as before,
plus a **graph view** for the DAG. The web dashboard provides the draggable,
pannable, zoomable spatial canvas; the TUI graph is a compact terminal canvas
with deterministic layout. Both surfaces retain the inspector and the same
node/edge/argument mutations, live validation, and key help.

Keymap (shown in the help line): `q`/`escape` quit (confirm when
unsaved), `↑`/`↓` move the list selection, `tab`/`shift-tab` cycle
focus through the visible field rows (list → fields → list), `enter`
open the focused picker/toggle (or commit the focused text field),
`n` add node, `w` wire an edge from the selected node, `x` delete the
selection (node/edge, or the focused case/arg row), `a` append an arg
(workflow row selected) or a case (switch node selected), `u`/`i` move
the focused switch case up/down, `c` change the focused case's operator,
`d` duplicate-as a new name, `s` save, `r` run, `ctrl+z` undo,
`ctrl+shift+z`/`ctrl+y` redo. Press `g` to toggle graph/list view; in graph
view `←`/`→` also move the selection. Free-text fields (task, code, prompt,
switch input) are real editable fields — type into them directly. Graph
positions are view-only and are never written into workflow JSON.

Editor-specific notes:

- **`ctrl+z` with a field focused** — undo/redo operate on the workflow
  DOC, and only while no text field is focused. With a field focused,
  every key but `tab`/`shift-tab`/`escape`/`enter` is handed to the field
  (native editing), so `ctrl+z` is consumed at the field layer and does
  not undo the doc (a no-op under the default keymap — pi-tui's own
  in-field text undo is bound to `ctrl+-`). To undo a doc edit made
  earlier, blur the field first (`escape`, `tab`, or `enter`) and press
  `ctrl+z` again.
- **Save is always project scope** — exactly like the web editor. Opening a
  GLOBAL workflow and saving it writes a project-scope override
  (`<project>/.little-coder/workflows/<name>.json`); the header flags this
  ("global — save creates a project override"). The same rule applies to a
  BUNDLED workflow: the package file remains read-only and the override is
  written under the project.
- **Bindings take effect at the next session load.** Saving with changed
  `command`/`tool`/`toolDescription` fields notifies that the binding
  change applies on the next load (use `/register-workflow-command` /
  `/register-workflow-tool` to apply immediately). pi has no unregister
  API, so a REMOVED binding stays live until then.
- **Run requires a saved, valid def** — `r` refuses an unsaved or invalid
  doc ("save first") because the runner executes the SAVED def. Plain runs
  only: for run arguments quit and use `/workflow <name> <json-args>`.
  A workflow containing a `gate` node cannot be run from the editor (the
  gate's interactive approve/reject prompt needs the main session — it
  would swap the editor surface out mid-run), and neither can one
  containing an `action` node (its side effect — a notice you should
  actually see, a plan-phase handoff — belongs to the session): quit and
  run it with `/workflow <name>` instead.
- **`if` and `action` editing** — an `if` node shows its input, a predicate
  menu (`(truthiness: non-empty)`, `equals`, `notEquals`, `contains`,
  `matches` — picking one MOVES the current value, like a switch case), and
  the predicate's value; wiring an edge out of it labels the first `true` and
  the second `false` automatically. An `action` node shows its variant picker
  (`notify` / `write_file` / `plan_phase`) and only the fields that variant
  uses. `path` is a plain literal field, never a template.
- **Switch case editing** — `a` (a switch node selected in the list)
  appends a new `caseN` case with an empty `equals` value. `u`/`i` and
  `c` act on the FOCUSED case row (tab to it): `u`/`i` move that case
  up/down in the switch's case order (cases are tested in that order),
  and `c` opens its operator menu — `equals`, `notEquals`, `contains`,
  `matches`, or `default` (the previous value survives an operator
  change). `x` on a focused case row (label/op/value) removes that case
  — when a case's label/value text field is focused but still UNEDITED,
  `x` deletes the case instead of typing; once you've typed into the
  field, `x` just types.
- **Duplicate (`d`)** — duplicates the SAVED def under a new name: with
  unsaved changes `d` asks you to save first (the saved def is what gets
  duplicated). It then opens a name prompt ("Duplicate as (name):") —
  type the new name and press Enter (Esc cancels). The name is sanitized
  (`[a-z0-9_-]`, must start with `[a-z0-9]`, at most 64 chars), must
  differ from the current name, and must not already exist; the project
  must be trusted. Only then is the copy validated and saved (project
  scope), with a notification of the new name and path.
- **Active run in flight** — the header notes it; mid-run editing is safe
  because each run re-loads and re-validates the def fresh, so your save
  applies to the next run.
- **Trust** — in an untrusted project, project-scope workflows are hidden
  from the picker and refused at open/save (fail-closed, same gate as
  `/workflow`); global and bundled workflows remain openable. A brand-new empty
  workflow opens RED ("at least one node") until you add a first node —
  same as the web editor.

**Project-agent trust at run time.** Pressing `r` pre-flights the doc's
`subagent` nodes against the agent catalog. If any names a
**project-sourced** agent whose source dir is not covered by the saved
trust choice (the same state the subagent tool's trust flow saves, in
`little_coder.trusted_project_agent_dirs`), the editor refuses with a
status line naming the agent(s) — "cannot run — project agent(s) … not
trusted; trust them via the subagent prompt flow (choice is saved), then
re-run" — instead of opening the host's trust confirm inside the editor
(the confirm would swap the editor container out from under the
surface). Trust the agent(s) through the subagent flow (the choice is
saved) and re-run; if the trust state itself cannot be verified, the run
is refused fail-closed.

## Running a workflow

- **Terminal / TUI**: `/workflow <name> [json-args | raw-arg]` (e.g.
  `/workflow split-review {"focus":"auth"}`). When the workflow declares
  exactly one argument, a bare value is a shorthand for it (e.g. with a
  single declared arg `msg`, `/workflow wf hello - world` sets
  `msg="hello - world"` — the raw string is NOT JSON-parsed). With zero
  or multiple declared args a bare value is a clear error naming the
  expected JSON form. A value starting with `{` is always JSON. An explicit
  empty string for a run argument is treated as ABSENT — the arg's
  `default` applies if declared, and a `required` arg with no default is a
  run error (`missing required argument: <name>`). Runs are
  **interactive-only**: in subagent processes the command is refused
  (`isSubagentProcess`). Registered command bindings inherit all of this
  with the name fixed.
- **Web dashboard**: each child row can run a workflow (`workflow.run` spawns
  a new web-UI child with `/workflow <name>` as its initial prompt — the run
  is a visible, stoppable child row), and the child pane shows a live
  **workflow run strip**: one row per node (`running` / `ok` / `failed` /
  `rejected`), refreshed from the run-state marker about once per second
  (`workflow.status` resolves the child's newest marker via its session id).
  Subagent node rows are clickable: they open the persisted child transcript
  in a second overlay (including every item of a map-fanned node), while the
  workflow child keeps polling underneath. Pipeline/workflow ledger entries
  with a sidecar have the same transcript link.
- **Gates** are surfaced through the normal `ui.select` path — in a web-UI
  child that is the `extension_ui_request` → `child_ext_pending` →
  `child_ext_response` chain (Approve / Reject). If no one answers, the
  request's existing auto-cancel timeout applies and the gate is treated as
  declined.
- **Stopping**: `/workflow-stop` (or stopping the child) aborts **ALL
  in-flight runs** for the session (concurrent runs each get their own
  marker and are each stoppable; the message reports how many were stopped)
  — all spawned subagents are cancelled through each run's controller.
- **Resuming**: `/workflow-resume <runId>` re-runs a **failed or stopped**
  run of the
  same workflow file: every node whose output was persisted on disk
  (`<runId>/phases/<node>.txt`) is reused as-is — gates included, an approved gate
  is never re-prompted — and the rest re-runs. The resumed run gets a FRESH
  runId and records `resumedFrom` in its marker. Failed runs surface the
  hint in their completion message. **Stale-output caveat**: seeds are keyed
  by node id, so editing the workflow file between stop and resume does
  **not** re-run the already-completed nodes — their persisted outputs are
  reused verbatim even if their task text or code changed. The one
  asymmetry: a seeded `switch` node re-derives its branch from its
  persisted value against the _current_ file's edges, so on a resumed run
  the `switch`'s downstream path follows the edited document while its
  upstream seeds still follow the old outputs.
- **Long tool-bound runs**: a workflow bound as an LLM-callable tool
  (`/register-workflow-tool`) executes as an ordinary tool call, so
  little-coder's general tool-call timeout (default 30 minutes —
  `LITTLE_CODER_TOOL_TIMEOUT_MINUTES`) bounds the WHOLE run. Add the
  tool's name to `LITTLE_CODER_TOOL_TIMEOUT_EXCLUDE` to exempt a known
  long workflow tool; if a run is aborted by the timeout anyway,
  `/workflow-resume <runId>` continues it from the completed nodes.
- **Trust** — project-scope workflows (`<repo>/.little-coder/workflows/`)
  only load, bind, and run when the project is trusted — pi's
  project-trust flow, the same gate that gates a repo's
  `.pi/settings.json` entries: an untrusted project's project-scope
  workflows are hidden from `/workflows` and `/workflow` refuses to run
  them (with a notice). Global-scope workflows
  (`~/.little-coder/workflows/`) and package-bundled workflows are always
  available; trusting the project (`/trust`) enables its project-scope
  workflows.

### On-disk run sidecars

Every run writes, under the session's delegation sidecar
(`~/.little-coder/delegations/<session>/`, or `$LITTLE_CODER_DELEGATIONS_DIR`
when set):

```
<runId>/state.json         — the run-state marker: status (running|ok|failed|
                         rejected), per-node progress map, timestamps.
                         The dashboard polls this; it is also the
                         crash-recovery marker (start/terminal file).
<runId>/result.md          — on success: one section per terminal (sink) node
                         with its rendered output.
<runId>/phases/<node>.txt — per completed node: its output (JSON-encoded
                         string or string[]). The /workflow-resume seed source.
<runId>-<node>[-<execution>].jsonl — one persisted child session per
                         subagent execution (the execution suffix distinguishes
                         map items; transient retries get distinct paths). The
                         run marker and workflow ledger entries point at these
                         files; the dashboard and TUI use bounded tail reads
                         when a transcript is opened.
```

Plus `workflow:run-state` entries appended to the session ledger
(start + end, with status/error). Validation, delegation, agent, argument,
trust, and cycle failures are also recorded before any node executes, so the
web dashboard can show those failed runs.

## Settings

`little_coder.workflows.*` in `settings.json` (package defaults in
`.pi/settings.json`):

| key                  | default | meaning                           |
| -------------------- | ------- | --------------------------------- |
| `maxFanOut`          | 64      | clamp for a map edge's `limit`    |
| `maxSubagentsPerRun` | 100     | total subagent EXECUTIONS per run |
| `codeNodeTimeoutMs`  | 5000    | per code-node EXECUTION timeout   |

`codeNodeTimeoutMs` bounds ONE code-node EXECUTION — an infinite loop is
interrupted, not left to run. A map-fanned code node executes up to
`maxFanOut` times, so worst-case blocking of the run's process is timeout
× fan-out (default 5 s × 64 ≈ 5 min).

These caps are **trust-gated** (same precedence rule as the rest of
`little_coder` settings): for a trusted project, a project-scope value
wins if present and may LOWER or RAISE the cap; for an untrusted
project, the project-scope `workflows.*` keys are ignored entirely
(neither raise nor lower) — only global/user-level settings apply.

## Security model

Workflows are **user-authored, user-initiated automation** — the trust
assumptions are the same as the subagent tool, with two documented
widening points:

1. **Agent catalog widening.** The subagent _tool_ only ever spawns the
   built-in little-coder agents (project/user agent definitions normally go
   through the subagent tool's own trust flow). A workflow's `subagent` node
   may name **any discovered agent** — built-in, user, or project — because
   the workflow document itself is the author's declaration of intent. The
   catalog is exposed to the runner through the curated
   `subagent/api.ts` barrel (`discoverAgentCatalog`); that barrel export is
   the single deliberate widening and is annotated there.
   **Run-time project-agent trust gate.** A run that references any
   PROJECT-scope agent (an agent discovered from the current repo's agents
   dir) checks the SAME project-agent trust the subagent tool uses: the
   project agents dir must be in `little_coder.trusted_project_agent_dirs`
   (resolved from the repo's project agents dir — the subagent tool's trust
   state, same prompt/flow, choice saved). In an interactive session a
   single "Trust project-local agents?" prompt is offered once per run;
   while untrusted the run fails BEFORE any node executes with a clear
   error naming the agent(s) and the source dir, and headless (no UI)
   fails closed.
   **Tool-binding nuance.** A workflow bound as an LLM-callable tool lets
   the model choose WHEN the workflow runs, and the model-chosen arg values
   are substituted RAW into subagent task templates — per-invocation human
   consent is therefore NOT re-requested for the workflow itself (the def
   is the author's standing intent). That is why the project-agent trust
   check is enforced at run time rather than asked of the user each time —
   it is the per-project control.
2. **Code nodes are user code, executed in-process.** A `code` node body
   (a `(ctx) => ...` expression or a `module.exports` script) runs in a Node
   `vm` sandbox with **no `fs` / `net` / `process` / `require` / `Buffer`**
   in the context, and a per-body **execution timeout** (`codeNodeTimeoutMs`
   — an infinite loop is interrupted mid-loop). Be clear about what this is:
   `vm` is a _hygiene_ boundary (containment of sloppy or
   accidentally-escaping user code), **not** an escape-proof security
   boundary against a determined local attacker — the workflow author is
   trusted to begin with, exactly as with any script you check into a repo.
3. **`action` nodes write to disk.** The `write_file` variant is the only
   place a workflow performs a filesystem write, and it is bounded: the path
   is an author-written **literal** (never a template, so no upstream node
   output — let alone model output — can choose it), resolved against the
   run's `cwd` (or `~/`), and it FAILS rather than writes on `..` traversal,
   on the cwd itself, on an absolute path outside those bounds, and on a
   symlink that resolves outside them (an existing file keeps its mode; a new
   file gets the default). `notify` only surfaces a UI notice (or the
   `notify` event channel headless), and `plan_phase` only drives plannotator's
   existing enter/exit handshake — which a run that entered always undoes when
   it ends, so a failed graph cannot leave the session in planning mode.

**Threading is injection-fenced.** Upstream node outputs and map items are
wrapped in nonce-tagged untrusted-data fences (and byte-truncated) before
they are substituted into a subagent task or a gate prompt — so an upstream
node's output cannot inject instructions into a downstream agent. Only
`{{args.*}}` is substituted raw, and args are the operator's own input.
`switch` `matches` regexes and `split` `delimiter` values are
author-written regexes applied synchronously to node output — a
pathological pattern can block the run (self-DoS only; the workflow author
is trusted, so keep patterns simple).

**Writes stay in the allowlist.** The dashboard's `workflow.save` /
`workflow.delete` write only under an already-allowed directory's
`.little-coder/workflows/`, with the sanitized name; the save validates
first (an invalid document never touches disk). Bundled source files are
never written or deleted; saving one creates a project override. Running a
workflow from the dashboard spawns a normal web-UI child — the existing spawn
dir allowlist and owner gate apply unchanged.

**Global-scope deletion is intentionally not trust-gated.** An untrusted
project CAN delete a user-GLOBAL workflow from the TUI editor — only
project-scope deletions are fail-closed. This is deliberate and NOT gated
by project trust: the deletion requires two explicit keystrokes (select the
workflow, then confirm the deletion prompt), it is confirmed interactively,
and it only ever removes the user's own global-scope file
(`~/.little-coder/workflows/`) — never a file of the current project or a
read-only bundled file.

## Testing

The `if` / `action` additions are pinned at every layer they touch: the
validator rules and the `if` desugar (`_shared/workflow-def.test.mjs`), the
runner's routing, pruning and each action variant including the path boundary
and the always-exit guarantee (`workflow-runner/runner.test.ts`), the shared
handshake itself (`_shared/pipeline-actions.test.ts`), the editor models'
defaults and predicate moves (`workflow-editor-model.test.ts`), and TUI↔web
model parity for both new node kinds (`webui/www/workflow-parity.test.ts`).

- Unit: `workflow-def` (schema/validator, cycle detection), `code-sandbox`
  (context shape, timeout, output coercion), `workflow-runner` (topological
  execution, fan-out clamping, gate approve/reject, marker/result writes
  with faked agents), the delegation-log sidecar scans, and the web server
  ops (`workflow.*` cases in `server.test.ts`, `resolveWorkflowRunState` in
  `index.test.ts`).
- Editor: `www/workflow.test.ts` (layout determinism, document round-trip,
  click-to-wire state machine — jsdom, same harness as `app.test.ts`).
- Editor (TUI): `workflow-runner/workflow-editor.test.ts` (the
  pick/edit/save/duplicate/delete/run flows driven through the real
  component's key input, incl. the fail-closed trust gates).
- Editor (model): `workflow-runner/workflow-editor-model.test.ts` (doc
  mutations + undo/redo history).
- Editor (parity): `webui/www/workflow-parity.test.ts` (the same mutation
  sequence through both editors, asserting JSON-identical docs after every
  step).
- Trust policy: `workflow-runner/workflow-gates.test.ts` (fail-closed
  fallbacks + the refusal matrix).
- Editor (render): `workflow-runner/workflow-editor-render.test.ts`
  (terminal-control stripping for rendered cell text).
- E2E: `scripts/workflows-e2e.mjs` (`npm run workflows:e2e`, also in CI) — a
  real `--mode rpc` child driven through the rpc-children manager with a
  code→gate→code workflow (no LLM): the run marker reaches `ok`, `result.md`
  is persisted, and the gate surfaces as a pending `select` through the
  `extension_ui_request` path.
