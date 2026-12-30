"""Hermetic malformed-row regressions for GAIA pilot inspection."""

from __future__ import annotations

import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import gaia_inspect


def test_inspector_skips_missing_and_non_string_task_ids(tmp_path, monkeypatch, capsys):
    records = [
        {"Level": 1, "Question": "Wikipedia missing id"},
        {"task_id": [], "Level": 1, "Question": "Wikipedia list id"},
        {
            "task_id": "easy-1",
            "Level": 1,
            "Question": "Wikipedia easy",
            "Final answer": "easy",
        },
        {
            "task_id": "easy-2",
            "Level": 1,
            "Question": "Arxiv easy",
            "Final answer": "easy",
        },
        {
            "task_id": "hard-1",
            "Level": 2,
            "Question": "According to the article, a multi-hop question",
            "Final answer": "hard",
        },
        {
            "task_id": "hard-2",
            "Level": 2,
            "Question": "Nobel author and website research",
            "Final answer": "hard",
        },
    ]
    monkeypatch.setattr(gaia_inspect, "_load_split", lambda *_args: (records, tmp_path))
    monkeypatch.setattr(gaia_inspect, "__file__", str(tmp_path / "gaia_inspect.py"))

    gaia_inspect.main()

    output = capsys.readouterr()
    assert output.err.count("skipping malformed task record") == 2
    picks = json.loads((tmp_path / "gaia_runs" / "_pilot_picks.json").read_text())
    assert picks
    assert all(isinstance(pick["task_id"], str) for pick in picks)
    assert "easy-1" in output.out or "easy-2" in output.out
    assert "run pilot:" in output.out
    assert "gaia_pilot.sh" in output.out
