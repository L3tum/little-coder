# Generic todo tracking

little-coder includes a generic `todo` tool and `/todo` command for multi-step
work. The core is implemented locally in `.pi/extensions/todo/`; it does not
require the `pi-nemochonk-todo` package.

## Tool contract

- `todo({ action: "read" })` returns the current list.
- `todo({ action: "write", todos: [...] })` replaces the complete list.
- Every item needs a unique string `id` and string `content`.
- `status` defaults to `pending`; `priority` defaults to `medium`.
- Statuses are `pending`, `in_progress`, `completed`, and `cancelled`.
  Priorities are `high`, `medium`, and `low`.
- At most 100 items and one `in_progress` item are allowed.

The list is stored in the session's todo tool-result details and is rebuilt
from the active branch on resume and branch switches. Each subagent session has
its own list.

## Activation and configuration

By default the tool is active in `auto` mode for model/provider IDs containing
`nemochonk`, `mistral-5-nano`, or `m5n`. Other models leave it registered but
inactive. You can enable it for every model or disable it in settings:

```json
{
  "little_coder": {
    "todo": {
      "enabled": "auto",
      "models": ["nemochonk", "mistral-5-nano", "m5n"]
    }
  }
}
```

`enabled` also accepts `"on"`, `"off"`, and booleans. `models` is a list of
case-insensitive substring patterns; `"*"` matches every model. Project settings
follow the harness's normal project-trust rules.

Environment overrides:

- `LITTLE_CODER_TODO=auto|on|off` overrides the activation mode.
- `LITTLE_CODER_TODO_MODELS=pattern,other-pattern` overrides model patterns.
- `PI_NEMOCHONK_TOOLS=0` is the upstream-compatible unconditional off switch.

Explicit Pi tool allowlists remain authoritative. If you pass `--tools`, include
`todo` in that list (for example, `--tools read,bash,todo`); `--no-tools` still
disables it. Subagent children inherit the same policy.

During plannotator's planning phase, `plannotator_submit_plan` takes precedence
and `todo` is removed from the active set. It returns during execution. Todo
state is not shared with plannotator's separate pi-todos file provider.

See `THIRD_PARTY_NOTICES.md` in the extension directory for the MIT and
Apache-2.0 attribution for the copied core logic.
