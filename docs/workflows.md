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

## Where workflows live

| Scope   | Path                                            | Notes                                                     |
| ------- | ----------------------------------------------- | --------------------------------------------------------- |
| project | `<project>/.little-coder/workflows/<name>.json` | loaded when running in that project                       |
| global  | `~/.little-coder/workflows/<name>.json`         | fallback when no project workflow of the same name exists |

Resolution is **first-hit-wins, project → global**. Workflow names are
sanitized to `[a-z0-9][a-z0-9-_]{0,63}` — the editor and server enforce it,
so a name that is not already valid simply does not resolve. A malformed
project file (invalid JSON / not an object) does not shadow — a valid
global of the same name loads instead; a malformed project file with no
valid global simply does not resolve.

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
- **Labeled edges** — only a `switch`'s outputs may carry a `label`, and it
  must be one of that switch's case labels (each case label carried by
  exactly one outgoing edge). The runner follows the one label that matched
  and prunes the rest — see _Switching_ below.

### Templates

`subagent.task`, `gate.prompt`, and `switch.input` are templates. Placeholders:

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
  workflow was found in (project or global, in place). `/workflows` shows
  each workflow's bindings.
- **Live registration** — registering takes effect immediately in the
  current session (the command / tool is usable right away). At every
  extension load, persisted bindings are re-registered, so they survive
  restarts without any re-registration step.
- **First hit wins** — when several workflows declare the same binding
  name, the one resolved first (project scope before global, then
  list order) keeps it; later duplicates are skipped with a notice. A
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
  hint in their completion message.
- **Trust** — project-scope workflows (`<repo>/.little-coder/workflows/`)
  only load, bind, and run when the project is trusted — pi's
  project-trust flow, the same gate that gates a repo's
  `.pi/settings.json` entries: an untrusted project's project-scope
  workflows are hidden from `/workflows` and `/workflow` refuses to run
  them (with a notice). Global-scope workflows
  (`~/.little-coder/workflows/`) are a user file and are always available;
  trusting the project (`/trust`) enables its project-scope workflows.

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
```

Plus `workflow:run-state` entries appended to the session ledger
(start + end, with status/error).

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
first (an invalid document never touches disk). Running a workflow from the
dashboard spawns a normal web-UI child — the existing spawn dir allowlist
and owner gate apply unchanged.

## Testing

- Unit: `workflow-def` (schema/validator, cycle detection), `code-sandbox`
  (context shape, timeout, output coercion), `workflow-runner` (topological
  execution, fan-out clamping, gate approve/reject, marker/result writes
  with faked agents), the delegation-log sidecar scans, and the web server
  ops (`workflow.*` cases in `server.test.ts`, `resolveWorkflowRunState` in
  `index.test.ts`).
- Editor: `www/workflow.test.ts` (layout determinism, document round-trip,
  click-to-wire state machine — jsdom, same harness as `app.test.ts`).
- E2E: `scripts/workflows-e2e.mjs` (`npm run workflows:e2e`, also in CI) — a
  real `--mode rpc` child driven through the rpc-children manager with a
  code→gate→code workflow (no LLM): the run marker reaches `ok`, `result.md`
  is persisted, and the gate surfaces as a pending `select` through the
  `extension_ui_request` path.
