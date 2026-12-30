"""Canonical, containment-checked paths for GAIA metadata and artifacts.

GAIA task metadata is data, not a trusted path specification.  Every path
joined to a dataset, staging, or output root goes through this module so an
absolute path, a ``..`` traversal, or a symlink cannot silently move the
operation outside its intended root.
"""

from __future__ import annotations

import os
from pathlib import Path, PureWindowsPath


class PathEscapeError(ValueError):
    """Raised when a metadata path is absolute or escapes its root."""


def _check_syntax(value: object, field: str) -> Path:
    if not isinstance(value, (str, os.PathLike)):
        raise PathEscapeError(f"{field} must be a path string, got {type(value).__name__}")
    raw = os.fspath(value)
    if not raw:
        raise PathEscapeError(f"{field} must not be empty")

    path = Path(raw)
    windows_path = PureWindowsPath(raw)
    if not path.parts or path == Path("."):
        raise PathEscapeError(f"{field} must name a path below its root")
    # Check both path flavours: benchmark metadata may arrive from a Windows
    # producer even when the runner itself is Linux.
    if ".." in path.parts or ".." in windows_path.parts:
        raise PathEscapeError(f"{field} contains a '..' traversal: {raw!r}")
    if (
        windows_path.drive
        or windows_path.is_absolute()
        or (windows_path.root and not path.is_absolute())
    ):
        raise PathEscapeError(f"{field} must be relative: {raw!r}")
    return path


def _contained(root: Path, candidate: Path, field: str, raw: object) -> Path:
    try:
        candidate.relative_to(root)
    except ValueError as exc:
        raise PathEscapeError(f"{field} escapes root {str(root)!r}: {os.fspath(raw)!r}") from exc
    return candidate


def validate_relative_path(value: object, *, field: str = "path") -> Path:
    """Validate a metadata path without joining it to a root.

    This is useful for validators which only need to reject absolute and
    traversing values.  Filesystem containment is checked by
    :func:`resolve_contained` when a root is available.
    """
    path = _check_syntax(value, field)
    if path.is_absolute():
        raise PathEscapeError(f"{field} must be relative: {os.fspath(value)!r}")
    return path


def resolve_contained(
    root: os.PathLike[str] | str,
    value: object,
    *,
    field: str = "path",
    allow_absolute: bool = False,
) -> Path:
    """Resolve ``value`` below ``root`` and reject every root escape.

    ``root`` and the candidate are canonicalized with ``Path.resolve()``;
    consequently an existing symlink (including a symlink in a not-yet-created
    destination's parent) cannot point outside the root.  By default absolute
    input is rejected.  ``allow_absolute=True`` is reserved for dataset metadata
    which historically contained absolute paths *inside* the dataset snapshot;
    those paths are still canonicalized and containment-checked.
    """
    root_path = Path(root).resolve()
    path = _check_syntax(value, field)
    raw = os.fspath(value)

    if path.is_absolute():
        if not allow_absolute:
            raise PathEscapeError(f"{field} must be relative: {raw!r}")
        candidate = path.resolve()
    else:
        candidate = (root_path / path).resolve()
    return _contained(root_path, candidate, field, raw)


def ensure_contained(
    root: os.PathLike[str] | str,
    candidate: os.PathLike[str] | str,
    *,
    field: str = "path",
) -> Path:
    """Canonicalize an already-joined candidate and enforce containment."""
    root_path = Path(root).resolve()
    candidate_path = Path(candidate).resolve()
    return _contained(root_path, candidate_path, field, candidate)


def validate_task_paths(
    task: dict,
    *,
    dataset_root: os.PathLike[str] | str | None = None,
    task_root: os.PathLike[str] | str | None = None,
    output_root: os.PathLike[str] | str | None = None,
) -> dict[str, Path]:
    """Validate the path-bearing fields in one GAIA task or submission row.

    The returned mapping contains canonical paths for fields that were
    present.  Missing optional attachment fields are ignored; ``task_id`` is
    still validated whenever it is present.
    """
    resolved: dict[str, Path] = {}
    if task.get("file_path") not in (None, ""):
        if dataset_root is None:
            validate_relative_path(task["file_path"], field="file_path")
        else:
            resolved["file_path"] = resolve_contained(
                dataset_root, task["file_path"], field="file_path", allow_absolute=True
            )
    if task.get("file_name") not in (None, ""):
        if task_root is None:
            validate_relative_path(task["file_name"], field="file_name")
        else:
            resolved["file_name"] = resolve_contained(
                task_root, task["file_name"], field="file_name"
            )
    if "task_id" in task:
        if output_root is None:
            validate_relative_path(task["task_id"], field="task_id")
        else:
            resolved["task_id"] = resolve_contained(output_root, task["task_id"], field="task_id")
    return resolved
