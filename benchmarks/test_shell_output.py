"""Golden compatibility tests for the shared benchmark shell formatter."""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))

from shell_output import MAX_LINES, format_output


def test_ansi_cr_and_consecutive_duplicate_cleanup_is_unchanged():
    raw = "\x1b[31malpha\x1b[0m\r\nalpha\nbeta\nbeta"

    assert format_output(raw, 7, "/tmp", True, "backend=tb") == (
        "alpha\n"
        "  [... 1 duplicate line(s) collapsed ...]\n"
        "beta\n"
        "  [... 1 duplicate line(s) collapsed ...]\n"
        "[exit=7 cwd=/tmp timed_out=true backend=tb]"
    )


def test_nonconsecutive_duplicates_and_empty_input_keep_their_shape():
    assert format_output("a\nb\na", 0, "/app", False).splitlines()[:3] == [
        "a",
        "b",
        "a",
    ]
    assert format_output(None, 0, "/app", False) == ("[exit=0 cwd=/app timed_out=false]")


def test_truncation_boundary_and_marker_are_unchanged():
    at_limit = "\n".join(f"line-{i}" for i in range(MAX_LINES))
    over_limit = "\n".join(f"line-{i}" for i in range(MAX_LINES + 1))

    assert "output_truncated=true" not in format_output(at_limit, 0, "/app", False)
    truncated = format_output(over_limit, 0, "/app", False, "backend=tb")
    lines = truncated.splitlines()
    assert len(lines) == 152
    assert "  [... 51 lines truncated ...]" in lines
    assert lines[-1] == ("[exit=0 cwd=/app timed_out=false output_truncated=true backend=tb]")
