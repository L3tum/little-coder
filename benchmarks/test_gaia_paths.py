"""Containment regressions for GAIA metadata, staging, and output paths."""

from __future__ import annotations

import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).parent))
from gaia import _artifact, _load_transcript, _run_task, _stage_attachment
from gaia_paths import PathEscapeError, resolve_contained
from gaia_validate_submission import validate_submission_paths


def _make_roots(tmp_path: Path) -> tuple[Path, Path, Path]:
    dataset = tmp_path / "dataset"
    work = tmp_path / "work"
    output = tmp_path / "output"
    for root in (dataset, work, output):
        root.mkdir()
    (dataset / "input.txt").write_text("attachment")
    return dataset, work, output


def test_stage_attachment_copies_only_canonical_relative_paths(tmp_path: Path):
    dataset, work, _ = _make_roots(tmp_path)
    task = {"file_path": "input.txt", "file_name": "nested/input.txt"}

    assert _stage_attachment(task, dataset, work) == work
    assert (work / "nested" / "input.txt").read_text() == "attachment"


def test_stage_attachment_accepts_absolute_source_inside_dataset(tmp_path: Path):
    dataset, work, _ = _make_roots(tmp_path)
    source = dataset / "input.txt"

    _stage_attachment({"file_path": str(source), "file_name": "input.txt"}, dataset, work)

    assert (work / "input.txt").read_text() == "attachment"


@pytest.mark.parametrize(
    "value", ["../outside.txt", "nested/../../outside.txt", "/tmp/outside.txt"]
)
def test_dataset_file_path_rejects_absolute_and_traversal(tmp_path: Path, value: str):
    dataset, work, _ = _make_roots(tmp_path)
    with pytest.raises(PathEscapeError):
        _stage_attachment({"file_path": value, "file_name": "input.txt"}, dataset, work)


@pytest.mark.parametrize(
    "value", ["../outside.txt", "nested/../../outside.txt", "/tmp/outside.txt"]
)
def test_staged_file_name_rejects_absolute_and_traversal(tmp_path: Path, value: str):
    dataset, work, _ = _make_roots(tmp_path)
    with pytest.raises(PathEscapeError):
        _stage_attachment({"file_path": "input.txt", "file_name": value}, dataset, work)


def test_attachment_symlinks_cannot_escape_either_root(tmp_path: Path):
    dataset, work, _ = _make_roots(tmp_path)
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "secret.txt").write_text("secret")
    (dataset / "link").symlink_to(outside, target_is_directory=True)
    with pytest.raises(PathEscapeError):
        _stage_attachment({"file_path": "link/secret.txt", "file_name": "copy.txt"}, dataset, work)

    (dataset / "link").unlink()
    (work / "link").symlink_to(outside, target_is_directory=True)
    with pytest.raises(PathEscapeError):
        _stage_attachment({"file_path": "input.txt", "file_name": "link/copy.txt"}, dataset, work)
    assert not (outside / "copy.txt").exists()


@pytest.mark.parametrize("task_id", ["../escape", "nested/../../escape"])
def test_task_id_cannot_escape_output_root(tmp_path: Path, task_id: str):
    dataset, _, output = _make_roots(tmp_path)
    with pytest.raises(PathEscapeError):
        _run_task({"task_id": task_id}, "unused", output, dataset, 1, False)
    assert not (tmp_path / "escape").exists()


def test_absolute_task_id_is_rejected(tmp_path: Path):
    dataset, _, output = _make_roots(tmp_path)
    outside = tmp_path / "absolute-output"
    with pytest.raises(PathEscapeError):
        _run_task({"task_id": str(outside)}, "unused", output, dataset, 1, False)
    assert not outside.exists()


def test_output_task_symlink_is_rejected(tmp_path: Path):
    dataset, _, output = _make_roots(tmp_path)
    outside = tmp_path / "outside-output"
    outside.mkdir()
    (output / "task").symlink_to(outside, target_is_directory=True)

    with pytest.raises(PathEscapeError):
        _run_task({"task_id": "task"}, "unused", output, dataset, 1, False)
    assert not (outside / "result.json").exists()


def test_transcript_read_is_contained(tmp_path: Path):
    _, _, output = _make_roots(tmp_path)
    task = output / "task"
    task.mkdir()
    (task / "transcript.txt").write_text("safe")
    assert _load_transcript(output, "task") == "safe"

    with pytest.raises(PathEscapeError):
        _load_transcript(output, "../outside")

    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "transcript.txt").write_text("secret")
    (output / "link").symlink_to(outside, target_is_directory=True)
    with pytest.raises(PathEscapeError):
        _load_transcript(output, "link")


def test_validator_canonicalizes_all_three_path_roots(tmp_path: Path):
    dataset, work, output = _make_roots(tmp_path)
    row = {
        "task_id": "task",
        "file_path": "input.txt",
        "file_name": "nested/input.txt",
        "model_answer": "answer",
    }

    resolved = validate_submission_paths(
        row, dataset_root=dataset, task_root=work, output_root=output
    )

    assert resolved["file_path"] == (dataset / "input.txt").resolve()
    assert resolved["file_name"] == (work / "nested" / "input.txt").resolve()
    assert resolved["task_id"] == (output / "task").resolve()


@pytest.mark.parametrize("field", ["file_path", "file_name", "task_id"])
@pytest.mark.parametrize(
    "value",
    ["../escape", "nested/../../escape", "/tmp/escape", r"\tmp\escape", r"C:\tmp\escape"],
)
def test_validator_rejects_absolute_and_traversing_fields(tmp_path: Path, field: str, value: str):
    dataset, work, output = _make_roots(tmp_path)
    row = {
        "task_id": "task",
        "file_path": "input.txt",
        "file_name": "input.txt",
        "model_answer": "answer",
        field: value,
    }
    with pytest.raises(PathEscapeError):
        validate_submission_paths(row, dataset_root=dataset, task_root=work, output_root=output)


def test_validator_rejects_absolute_dataset_path_even_when_contained(tmp_path: Path):
    dataset, work, output = _make_roots(tmp_path)
    row = {
        "task_id": "task",
        "file_path": str(dataset / "input.txt"),
        "file_name": "input.txt",
        "model_answer": "answer",
    }
    with pytest.raises(PathEscapeError):
        validate_submission_paths(row, dataset_root=dataset, task_root=work, output_root=output)


def test_validator_rejects_symlink_escape(tmp_path: Path):
    dataset, work, output = _make_roots(tmp_path)
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "secret.txt").write_text("secret")
    (dataset / "link").symlink_to(outside, target_is_directory=True)
    row = {
        "task_id": "task",
        "file_path": "link/secret.txt",
        "file_name": "input.txt",
        "model_answer": "answer",
    }
    with pytest.raises(PathEscapeError):
        validate_submission_paths(row, dataset_root=dataset, task_root=work, output_root=output)


def test_artifact_symlink_cannot_redirect_a_write(tmp_path: Path):
    _, _, output = _make_roots(tmp_path)
    task = output / "task"
    task.mkdir()
    outside = tmp_path / "outside-result.json"
    (task / "result.json").symlink_to(outside)

    with pytest.raises(PathEscapeError):
        _artifact(task, "result.json")
    assert not outside.exists()


def test_canonical_symlink_inside_root_is_allowed(tmp_path: Path):
    dataset, _, _ = _make_roots(tmp_path)
    (dataset / "real").mkdir()
    (dataset / "real" / "input.txt").write_text("ok")
    (dataset / "alias").symlink_to(dataset / "real", target_is_directory=True)

    resolved = resolve_contained(dataset, "alias/input.txt")

    assert resolved == (dataset / "real" / "input.txt").resolve()
