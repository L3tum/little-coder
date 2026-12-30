"""Regression tests for GAIA run aggregation and resume behavior."""

from __future__ import annotations

import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import gaia


def test_all_resumed_run_rebuilds_results_and_submission(tmp_path, monkeypatch):
    """A resume with no work still replaces stale aggregate artifacts."""
    runs_root = tmp_path / "runs"
    run_dir = runs_root / "resumed"
    task_id = "task-1"
    task_dir = run_dir / task_id
    task_dir.mkdir(parents=True)
    prior = {
        "task_id": task_id,
        "level": 1,
        "model_answer": "42",
        "elapsed_s": 1.0,
        "turn_count": 1,
        "n_tool_calls": 0,
    }
    (task_dir / "result.json").write_text(json.dumps(prior))
    (task_dir / "transcript.txt").write_text("reasoning trace")
    (run_dir / "results.json").write_text(json.dumps([{"task_id": "stale"}]))
    (run_dir / "submission.jsonl").write_text('{"task_id": "stale"}\n')

    task = {"task_id": task_id, "Level": 1, "Question": "What is the answer?"}
    monkeypatch.setattr(gaia, "RUNS_ROOT", runs_root)
    monkeypatch.setattr(gaia, "_load_split", lambda *_args: ([task], tmp_path))
    monkeypatch.setattr(
        sys,
        "argv",
        [
            "gaia.py",
            "--split",
            "test",
            "--all",
            "--resume",
            "--run-name",
            "resumed",
        ],
    )

    gaia.main()

    assert json.loads((run_dir / "results.json").read_text()) == [prior]
    submission = [
        json.loads(line) for line in (run_dir / "submission.jsonl").read_text().splitlines()
    ]
    assert submission == [
        {
            "task_id": task_id,
            "model_answer": "42",
            "reasoning_trace": "reasoning trace",
        }
    ]
    assert not [path for path in run_dir.iterdir() if path.name.endswith(".tmp")]
