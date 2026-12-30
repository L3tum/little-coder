#!/usr/bin/env bash
# Pilot wrapper for benchmarks/gaia.py — runs a deliberately picked
# easy/hard task set against the validation split so we can iterate the
# browser tools and skill scaffolding before kicking off a full run.
#
# Usage:
#   benchmarks/gaia_pilot.sh                       # picks from gaia_inspect.py
#   benchmarks/gaia_pilot.sh <task_id> [<task_id>] # explicit set
#
# Env:
#   GAIA_MODEL    — model id (default: llamacpp/qwen3.6-35b-a3b)
#   GAIA_TIMEOUT  — per-task timeout seconds (default: 900)
set -euo pipefail

MODEL="${GAIA_MODEL:-llamacpp/qwen3.6-35b-a3b}"
TIMEOUT="${GAIA_TIMEOUT:-900}"
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

PICK_FILE="$REPO_ROOT/benchmarks/gaia_runs/_pilot_picks.json"
PYTHON="${GAIA_PYTHON:-$(command -v python3 || command -v python)}"

# Explicit task IDs win. Otherwise consume the JSON written by gaia_inspect.py;
# no task IDs are inferred from a hard-coded scaffold.
if [[ $# -gt 0 ]]; then
  TASKS=("$@")
elif [[ -f "$PICK_FILE" ]]; then
  if ! PICK_OUTPUT="$("$PYTHON" - "$PICK_FILE" <<'PY'
import json
import sys

with open(sys.argv[1], encoding="utf-8") as handle:
    picks = json.load(handle)
if not isinstance(picks, list):
    raise SystemExit("pilot picks must be a JSON array")
for pick in picks:
    if not isinstance(pick, dict):
        raise SystemExit("each pilot pick must be an object")
    task_id = pick.get("task_id")
    if not isinstance(task_id, str) or not task_id.strip():
        raise SystemExit("each pilot pick needs a non-empty task_id")
    print(task_id)
PY
)"; then
    echo "Could not read pilot picks from $PICK_FILE" >&2
    exit 1
  fi
  TASKS=()
  while IFS= read -r task_id; do
    if [[ -n "$task_id" ]]; then
      TASKS+=("$task_id")
    fi
  done <<< "$PICK_OUTPUT"
  if [[ ${#TASKS[@]} -eq 0 ]]; then
    echo "No task IDs in $PICK_FILE; run python benchmarks/gaia_inspect.py or pass task IDs." >&2
    exit 1
  fi
else
  echo "No pilot picks found. Pass task_ids on the CLI, or run:" >&2
  echo "  python benchmarks/gaia_inspect.py" >&2
  exit 1
fi

export LLAMACPP_API_KEY="${LLAMACPP_API_KEY:-noop}"
export OLLAMA_API_KEY="${OLLAMA_API_KEY:-noop}"

cd "$REPO_ROOT"
exec "$PYTHON" benchmarks/gaia.py \
  --split validation \
  --task-ids "${TASKS[@]}" \
  --timeout "$TIMEOUT" \
  --model "$MODEL" \
  --run-name "pilot-$(date +%Y-%m-%d__%H-%M-%S)"
