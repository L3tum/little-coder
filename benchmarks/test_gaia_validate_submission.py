"""Hermetic CLI and JSONL validation regressions for GAIA submissions."""

from __future__ import annotations

import json
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).parent))
import gaia
import gaia_validate_submission as validator
from gaia_paths import PathEscapeError


def _write_rows(path: Path, rows: list[object]) -> None:
    path.write_text("".join(json.dumps(row) + "\n" for row in rows), encoding="utf-8")


def _gold() -> dict[str, dict]:
    return {
        "task-1": {"task_id": "task-1", "Level": 1, "Final answer": "42"},
        "task-2": {"task_id": "task-2", "Level": 2, "Final answer": "Paris"},
        "task-3": {"task_id": "task-3", "Level": 3, "Final answer": "a, b"},
    }


def _configure_main(
    monkeypatch: pytest.MonkeyPatch,
    submission: Path,
    gold: dict[str, dict],
    counts: dict[int, int],
    *extra_args: str,
) -> None:
    monkeypatch.setattr(validator, "_load_gold", lambda *_args: gold)
    monkeypatch.setattr(
        validator,
        "REQUIRED_LEVEL_COUNTS",
        {"validation": counts, "test": counts},
    )
    monkeypatch.setattr(
        sys,
        "argv",
        ["gaia_validate_submission.py", str(submission), *extra_args],
    )


def test_main_accepts_valid_submission_and_scores_validation(tmp_path, monkeypatch, capsys):
    submission = tmp_path / "submission.jsonl"
    _write_rows(
        submission,
        [
            {"task_id": "task-1", "model_answer": "42"},
            {"task_id": "task-2", "model_answer": "Paris"},
            {"task_id": "task-3", "model_answer": "a,b"},
        ],
    )
    _configure_main(
        monkeypatch,
        submission,
        _gold(),
        {1: 1, 2: 1, 3: 1},
        "--split",
        "validation",
        "--score",
    )

    validator.main()

    output = capsys.readouterr().out
    assert "loaded 3 rows" in output
    assert "local expected score: 3/3 = 100.00%" in output
    assert "VALID — submission.jsonl ready to upload." in output


def test_main_rejects_schema_duplicate_missing_and_unknown_ids(tmp_path, monkeypatch, capsys):
    submission = tmp_path / "submission.jsonl"
    _write_rows(
        submission,
        [
            ["not-an-object"],
            {"model_answer": "missing id"},
            {"task_id": "task-1"},
            {"task_id": "task-1", "model_answer": 7},
            {"task_id": "task-1", "model_answer": "42"},
            {"task_id": "unknown", "model_answer": "unknown"},
        ],
    )
    gold = _gold()
    _configure_main(
        monkeypatch,
        submission,
        gold,
        {1: 1, 2: 1, 3: 1},
        "--split",
        "validation",
    )

    with pytest.raises(SystemExit) as exc_info:
        validator.main()

    assert "REJECTED" in str(exc_info.value)
    output = capsys.readouterr().out
    assert "submission row must be a JSON object" in output
    assert "missing/empty task_id" in output
    assert "missing model_answer" in output
    assert "model_answer must be a string" in output
    assert "duplicate task_id task-1" in output
    assert "MISSING 2 task_ids" in output
    assert "UNKNOWN 1 task_ids" in output
    assert "LEVEL COUNTS WRONG" in output


def test_load_submission_skips_blank_lines_and_reports_line_number(tmp_path):
    submission = tmp_path / "submission.jsonl"
    submission.write_text(
        '\n{"task_id":"task-1","model_answer":"42"}\n\nnot-json\n',
        encoding="utf-8",
    )

    with pytest.raises(SystemExit, match="line 4: invalid JSON"):
        validator._load_submission(submission)

    submission.write_text(
        '\n{"task_id":"task-1","model_answer":"42"}\n\n',
        encoding="utf-8",
    )
    assert validator._load_submission(submission) == [{"task_id": "task-1", "model_answer": "42"}]


def test_load_submission_reports_decode_and_open_errors(tmp_path):
    invalid_utf8 = tmp_path / "invalid.jsonl"
    invalid_utf8.write_bytes(b"\xff\xfe")
    with pytest.raises(SystemExit, match="could not read"):
        validator._load_submission(invalid_utf8)

    with pytest.raises(SystemExit, match="could not read"):
        validator._load_submission(tmp_path)


def test_main_rejects_score_for_test_split(tmp_path, monkeypatch, capsys):
    submission = tmp_path / "submission.jsonl"
    submission.write_text("", encoding="utf-8")
    monkeypatch.setattr(
        sys,
        "argv",
        ["gaia_validate_submission.py", str(submission), "--split", "test", "--score"],
    )

    with pytest.raises(SystemExit) as exc_info:
        validator.main()

    assert exc_info.value.code == 2
    assert "--score requires --split validation" in capsys.readouterr().err


def test_load_gold_with_root_rejects_duplicate_task_ids(tmp_path, monkeypatch):
    records = [
        {"task_id": "duplicate", "Level": 1, "Final answer": "one"},
        {"task_id": "duplicate", "Level": 1, "Final answer": "two"},
    ]
    monkeypatch.setattr(gaia, "_load_split", lambda *_args: (records, tmp_path))

    with pytest.raises(PathEscapeError, match="duplicate gold task_id"):
        validator._load_gold_with_root("validation", task_root=tmp_path)


@pytest.mark.parametrize(
    ("record", "message"),
    [
        ("not-an-object", "gold record must be a JSON object"),
        ({"Level": 1}, "gold task_id must be a non-empty string"),
    ],
)
def test_load_gold_with_root_rejects_malformed_records(tmp_path, monkeypatch, record, message):
    monkeypatch.setattr(gaia, "_load_split", lambda *_args: ([record], tmp_path))

    with pytest.raises(PathEscapeError, match=message):
        validator._load_gold_with_root("validation", task_root=tmp_path)


def test_main_reports_gold_path_error(tmp_path, monkeypatch, capsys):
    submission = tmp_path / "submission.jsonl"
    submission.write_text("", encoding="utf-8")

    def bad_gold(*_args):
        raise PathEscapeError("bad gold path")

    monkeypatch.setattr(validator, "_load_gold", bad_gold)
    monkeypatch.setattr(sys, "argv", ["gaia_validate_submission.py", str(submission)])

    with pytest.raises(SystemExit, match="REJECTED"):
        validator.main()

    assert "gold path error: bad gold path" in capsys.readouterr().out


def test_main_reports_missing_submission(tmp_path, monkeypatch):
    missing = tmp_path / "missing.jsonl"
    monkeypatch.setattr(sys, "argv", ["gaia_validate_submission.py", str(missing)])

    with pytest.raises(SystemExit, match="missing"):
        validator.main()
