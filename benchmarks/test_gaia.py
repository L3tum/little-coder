"""Regression tests for GAIA run aggregation and resume behavior."""

from __future__ import annotations

import json
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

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


def _result(task_id: str, **updates) -> dict:
    result = {
        "task_id": task_id,
        "level": 1,
        "elapsed_s": 0.1,
        "turn_count": 1,
        "n_tool_calls": 0,
        "n_notifications": 0,
        "compactions": 0,
        "agent_ended": True,
        "agent_error": "",
        "model_answer": "42",
    }
    result.update(updates)
    return result


def _configure_main(monkeypatch, tmp_path: Path, tasks: list[dict], run_task) -> Path:
    runs_root = tmp_path / "runs"
    monkeypatch.setattr(gaia, "RUNS_ROOT", runs_root)
    monkeypatch.setattr(gaia, "_load_split", lambda *_args: (tasks, tmp_path))
    monkeypatch.setattr(gaia, "_run_task", run_task)
    return runs_root


def test_resume_retries_failed_rpc_result_and_replaces_it(tmp_path, monkeypatch):
    task = {"task_id": "task-1", "Level": 1, "Question": "What is the answer?"}
    run_dir = tmp_path / "runs" / "resumed"
    task_dir = run_dir / task["task_id"]
    task_dir.mkdir(parents=True)
    (task_dir / "result.json").write_text(
        json.dumps(_result(task["task_id"], agent_error="TimeoutError: boom", agent_ended=False))
    )
    (task_dir / "transcript.txt").write_text("partial trace")
    fresh = _result(task["task_id"], model_answer="fresh")
    calls = []

    def run_task(task_arg, *_args):
        calls.append(task_arg["task_id"])
        return fresh

    _configure_main(monkeypatch, tmp_path, [task], run_task)
    monkeypatch.setattr(
        sys,
        "argv",
        ["gaia.py", "--split", "test", "--all", "--resume", "--run-name", "resumed"],
    )

    gaia.main()

    assert calls == [task["task_id"]]
    assert json.loads((run_dir / "results.json").read_text()) == [fresh]
    submission = [
        json.loads(line) for line in (run_dir / "submission.jsonl").read_text().splitlines()
    ]
    assert submission[0]["model_answer"] == "fresh"


def test_resume_tolerates_bad_manifest_result_and_transcript(tmp_path, monkeypatch):
    task = {"task_id": "task-1", "Level": 1, "Question": "Question"}
    run_dir = tmp_path / "runs" / "resumed"
    task_dir = run_dir / task["task_id"]
    task_dir.mkdir(parents=True)
    (run_dir / "manifest.json").write_text("[]")
    (task_dir / "result.json").write_text("{not-json")
    (task_dir / "transcript.txt").write_bytes(b"\xff\xfe")
    fresh = _result(task["task_id"])

    _configure_main(monkeypatch, tmp_path, [task], lambda *_args: fresh)
    monkeypatch.setattr(
        sys,
        "argv",
        ["gaia.py", "--split", "test", "--all", "--resume", "--run-name", "resumed"],
    )

    gaia.main()

    manifest = json.loads((run_dir / "manifest.json").read_text())
    assert manifest["task_ids"] == [task["task_id"]]
    assert len(manifest["restarts"]) == 1
    assert json.loads((run_dir / "results.json").read_text()) == [fresh]
    submission = json.loads((run_dir / "submission.jsonl").read_text())
    assert submission["reasoning_trace"] == ""


@pytest.mark.parametrize("agent_ended", [None, 0, "yes"])
def test_resume_retries_non_boolean_agent_ended(tmp_path, monkeypatch, agent_ended):
    task = {"task_id": "task-1", "Level": 1, "Question": "Question"}
    run_dir = tmp_path / "runs" / "resumed"
    task_dir = run_dir / task["task_id"]
    task_dir.mkdir(parents=True)
    (task_dir / "result.json").write_text(
        json.dumps(_result(task["task_id"], agent_ended=agent_ended))
    )
    fresh = _result(task["task_id"])
    calls = []

    def run_task(task_arg, *_args):
        calls.append(task_arg["task_id"])
        return fresh

    _configure_main(monkeypatch, tmp_path, [task], run_task)
    monkeypatch.setattr(
        sys,
        "argv",
        ["gaia.py", "--split", "test", "--all", "--resume", "--run-name", "resumed"],
    )

    gaia.main()

    assert calls == [task["task_id"]]


def test_resume_ignores_mismatched_prior_task_id(tmp_path, monkeypatch):
    task = {"task_id": "task-1", "Level": 1, "Question": "Question"}
    run_dir = tmp_path / "runs" / "resumed"
    task_dir = run_dir / task["task_id"]
    task_dir.mkdir(parents=True)
    (task_dir / "result.json").write_text(json.dumps(_result("other-task")))
    fresh = _result(task["task_id"])
    calls = []

    def run_task(task_arg, *_args):
        calls.append(task_arg["task_id"])
        return fresh

    _configure_main(monkeypatch, tmp_path, [task], run_task)
    monkeypatch.setattr(
        sys,
        "argv",
        ["gaia.py", "--split", "test", "--all", "--resume", "--run-name", "resumed"],
    )

    gaia.main()

    assert calls == [task["task_id"]]
    assert [row["task_id"] for row in json.loads((run_dir / "results.json").read_text())] == [
        task["task_id"]
    ]


def test_run_task_persists_rpc_exception(tmp_path, monkeypatch):
    class FailingRpc:
        def __init__(self, **_kwargs):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *_args):
            pass

        def prompt_and_collect(self, _prompt, timeout):
            raise RuntimeError("rpc unavailable")

    monkeypatch.setattr(gaia, "PiRpc", FailingRpc)
    output = tmp_path / "output"
    dataset = tmp_path / "dataset"
    output.mkdir()
    dataset.mkdir()

    result = gaia._run_task(
        {"task_id": "task-1", "Question": "Question"},
        "model",
        output,
        dataset,
        1,
        False,
    )

    assert result["agent_error"] == "RuntimeError: rpc unavailable"
    assert result["agent_ended"] is False
    assert json.loads((output / "task-1" / "result.json").read_text()) == result
    assert (output / "task-1" / "transcript.txt").read_text() == ""


def test_run_task_persists_partial_output_on_rpc_timeout(tmp_path, monkeypatch):
    class TimeoutRpc:
        def __init__(self, **_kwargs):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *_args):
            pass

        def prompt_and_collect(self, _prompt, timeout):
            return SimpleNamespace(
                assistant_text="Answer: partial",
                tool_calls=[{"name": "bash", "result_text": "partial tool output"}],
                turn_count=2,
                compaction_events=1,
                agent_ended=False,
                error="pi did not emit agent_end within 1s",
            )

        def notifications(self):
            return []

        def stderr(self):
            return ""

    monkeypatch.setattr(gaia, "PiRpc", TimeoutRpc)
    output = tmp_path / "output"
    dataset = tmp_path / "dataset"
    output.mkdir()
    dataset.mkdir()

    result = gaia._run_task(
        {"task_id": "task-1", "Question": "Question"},
        "model",
        output,
        dataset,
        1,
        False,
    )

    assert result["agent_error"] == "pi did not emit agent_end within 1s"
    assert result["model_answer"] == "partial"
    assert result["turn_count"] == 2
    assert (output / "task-1" / "transcript.txt").read_text() == "Answer: partial"
    assert "partial tool output" in (output / "task-1" / "tool_calls.jsonl").read_text()


def test_run_task_persists_attachment_error(tmp_path):
    output = tmp_path / "output"
    dataset = tmp_path / "dataset"
    output.mkdir()
    dataset.mkdir()

    result = gaia._run_task(
        {
            "task_id": "task-1",
            "Question": "Question",
            "file_path": "../outside.txt",
            "file_name": "input.txt",
        },
        "model",
        output,
        dataset,
        1,
        False,
    )

    assert "PathEscapeError" in result["agent_error"]
    assert (output / "task-1" / "result.json").exists()


def test_main_rejects_unknown_task_ids_and_negative_limit(tmp_path, monkeypatch):
    task = {"task_id": "task-1", "Level": 1, "Question": "Question"}
    _configure_main(monkeypatch, tmp_path, [task], lambda *_args: _result(task["task_id"]))
    monkeypatch.setattr(
        sys,
        "argv",
        [
            "gaia.py",
            "--split",
            "test",
            "--task-ids",
            "missing",
            "--run-name",
            "unknown",
        ],
    )
    with pytest.raises(SystemExit, match="unknown task_id"):
        gaia.main()

    monkeypatch.setattr(
        sys,
        "argv",
        ["gaia.py", "--split", "test", "--all", "--limit", "-1"],
    )
    with pytest.raises(SystemExit, match="non-negative"):
        gaia.main()


def test_main_persists_unexpected_task_error_and_continues(tmp_path, monkeypatch):
    tasks = [
        {"task_id": "bad", "Level": 1, "Question": "Bad"},
        {"task_id": "good", "Level": 1, "Question": "Good"},
    ]

    def run_task(task, *_args):
        if task["task_id"] == "bad":
            raise RuntimeError("runner exploded")
        return _result(task["task_id"])

    _configure_main(monkeypatch, tmp_path, tasks, run_task)
    monkeypatch.setattr(
        sys,
        "argv",
        ["gaia.py", "--split", "test", "--all", "--run-name", "errors"],
    )

    gaia.main()

    run_dir = tmp_path / "runs" / "errors"
    results = json.loads((run_dir / "results.json").read_text())
    assert [row["task_id"] for row in results] == ["bad", "good"]
    assert results[0]["agent_error"] == "RuntimeError: runner exploded"
    assert results[0]["agent_ended"] is False
    assert json.loads((run_dir / "bad" / "result.json").read_text()) == results[0]
    submission = [
        json.loads(line) for line in (run_dir / "submission.jsonl").read_text().splitlines()
    ]
    assert [row["task_id"] for row in submission] == ["bad", "good"]


def test_main_continues_after_invalid_task_id(tmp_path, monkeypatch):
    tasks = [
        {"task_id": "../escape", "Level": 1, "Question": "Bad"},
        {"task_id": "good", "Level": 1, "Question": "Good"},
    ]
    real_run_task = gaia._run_task

    def run_task(task, *args):
        if task["task_id"] == "../escape":
            return real_run_task(task, *args)
        return _result(task["task_id"])

    _configure_main(monkeypatch, tmp_path, tasks, run_task)
    monkeypatch.setattr(
        sys,
        "argv",
        ["gaia.py", "--split", "test", "--all", "--run-name", "invalid-id"],
    )

    gaia.main()

    run_dir = tmp_path / "runs" / "invalid-id"
    results = json.loads((run_dir / "results.json").read_text())
    assert [row["task_id"] for row in results] == ["../escape", "good"]
    assert "PathEscapeError" in results[0]["agent_error"]
    submission = [
        json.loads(line) for line in (run_dir / "submission.jsonl").read_text().splitlines()
    ]
    assert [row["task_id"] for row in submission] == ["good"]
    assert not (tmp_path / "escape").exists()


def test_main_continues_after_missing_and_non_string_task_ids(tmp_path, monkeypatch):
    tasks = [
        {"Level": 1, "Question": "Missing"},
        {"task_id": [], "Level": 1, "Question": "List"},
        {"task_id": "good", "Level": 1, "Question": "Good"},
    ]
    real_run_task = gaia._run_task

    def run_task(task, *args):
        if task.get("task_id") == "good":
            return _result("good")
        return real_run_task(task, *args)

    _configure_main(monkeypatch, tmp_path, tasks, run_task)
    monkeypatch.setattr(
        sys,
        "argv",
        ["gaia.py", "--split", "test", "--all", "--run-name", "bad-ids"],
    )

    gaia.main()

    run_dir = tmp_path / "runs" / "bad-ids"
    results = json.loads((run_dir / "results.json").read_text())
    assert len(results) == 3
    assert results[-1]["task_id"] == "good"
    assert all("agent_error" in row for row in results[:2])
    submission = [
        json.loads(line) for line in (run_dir / "submission.jsonl").read_text().splitlines()
    ]
    assert [row["task_id"] for row in submission] == ["good"]


def test_validation_resume_prints_score_summary(tmp_path, monkeypatch, capsys):
    task = {
        "task_id": "task-1",
        "Level": 1,
        "Question": "Question",
        "Final answer": "42",
    }
    run_dir = tmp_path / "runs" / "validation"
    task_dir = run_dir / task["task_id"]
    task_dir.mkdir(parents=True)
    prior = _result(task["task_id"], correct=True)
    (task_dir / "result.json").write_text(json.dumps(prior))
    (task_dir / "transcript.txt").write_text("trace")
    _configure_main(monkeypatch, tmp_path, [task], lambda *_args: prior)
    monkeypatch.setattr(
        sys,
        "argv",
        [
            "gaia.py",
            "--split",
            "validation",
            "--all",
            "--resume",
            "--run-name",
            "validation",
        ],
    )

    gaia.main()

    output = capsys.readouterr().out
    assert "local scores are NON-COMPARABLE" in output
    assert "=== 1/1 = 100.00% ===" in output
    assert "L1: 1/1" in output
