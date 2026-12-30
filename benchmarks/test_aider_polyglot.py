"""Focused regressions for the Python-only polyglot scaffold."""

from __future__ import annotations

import json
import sys
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).parent))
import aider_polyglot


class _PassingRpc:
    def __init__(self, **_kwargs):
        pass

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        pass

    def prompt_and_collect(self, _prompt, timeout):
        assert timeout == 900
        return SimpleNamespace(turn_count=2)


def test_first_pass_does_not_read_an_unused_retry(tmp_path, monkeypatch):
    source = tmp_path / "practice" / "hello"
    source.mkdir(parents=True)

    def prepare(_src, work):
        work.mkdir(parents=True)
        return [], []

    descriptor = {
        "practice_dir": source.parent,
        "prepare": prepare,
        "run_tests": lambda _work, _timeout: (True, "ok"),
        "syntax_hint": "Use Python.",
        "timeout_s": 1,
    }
    monkeypatch.setitem(aider_polyglot.LANG_DESCRIPTORS, "python", descriptor)
    monkeypatch.setattr(aider_polyglot, "PiRpc", _PassingRpc)
    monkeypatch.setattr(aider_polyglot, "LOG_ROOT", tmp_path / "logs")

    result = aider_polyglot._run_exercise(
        "python", "hello", "test-model", verbose=False, retry=True
    )

    assert result["status"] == "pass_1"
    assert result["turn_count"] == 2
    assert (tmp_path / "logs" / "python" / "hello" / "final_output.txt").read_text() == "ok"


def test_save_results_uses_atomic_json_output(tmp_path, monkeypatch):
    output = tmp_path / "results.json"
    monkeypatch.setattr(aider_polyglot, "RESULTS_FILE", output)
    payload = {"exercises": {"python/hello": {"status": "pass_1"}}, "meta": {}}

    aider_polyglot._save_results(payload)

    assert json.loads(output.read_text()) == payload
    assert not [path for path in tmp_path.iterdir() if path.name.endswith(".tmp")]
