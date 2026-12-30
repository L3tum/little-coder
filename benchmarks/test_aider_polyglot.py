"""Focused regressions for the Python-only polyglot scaffold."""

from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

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


class _RetryRpc:
    instances = []

    def __init__(self, **_kwargs):
        self.prompts = []
        self.instances.append(self)

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        pass

    def prompt_and_collect(self, prompt, timeout):
        assert timeout == 900
        self.prompts.append(prompt)
        return SimpleNamespace(turn_count=2 if len(self.prompts) == 1 else 3)


def _python_descriptor(source: Path, run_tests) -> dict:
    return {
        "practice_dir": source.parent,
        "prepare": aider_polyglot._prepare_python,
        "run_tests": run_tests,
        "syntax_hint": "Use Python.",
        "timeout_s": 7,
    }


def _make_exercise(tmp_path: Path) -> Path:
    source = tmp_path / "practice" / "hello"
    source.mkdir(parents=True)
    (source / "solution.py").write_text("def solve():\n    pass\n")
    (source / "hello_test.py").write_text("def test_solve():\n    assert solve() == 42\n")
    (source / ".meta").mkdir()
    (source / ".meta" / "solution.py").write_text("hidden solution")
    return source


def test_retry_reruns_tests_and_sums_turns(tmp_path, monkeypatch):
    source = _make_exercise(tmp_path)
    test_calls = []

    def run_tests(_work, timeout):
        test_calls.append(timeout)
        return (False, "first failure") if len(test_calls) == 1 else (True, "ok")

    _RetryRpc.instances = []
    monkeypatch.setitem(
        aider_polyglot.LANG_DESCRIPTORS,
        "python",
        _python_descriptor(source, run_tests),
    )
    monkeypatch.setattr(aider_polyglot, "PiRpc", _RetryRpc)
    monkeypatch.setattr(aider_polyglot, "LOG_ROOT", tmp_path / "logs")

    result = aider_polyglot._run_exercise(
        "python", "hello", "test-model", verbose=False, retry=True
    )

    assert result["status"] == "pass_2"
    assert result["turn_count"] == 5
    assert test_calls == [7, 7]
    rpc = _RetryRpc.instances[0]
    assert len(rpc.prompts) == 2
    assert "first failure" in rpc.prompts[1]
    assert (tmp_path / "logs" / "python" / "hello" / "final_output.txt").read_text() == "ok"


def test_no_retry_returns_fail_after_one_attempt(tmp_path, monkeypatch):
    source = _make_exercise(tmp_path)
    _RetryRpc.instances = []
    monkeypatch.setitem(
        aider_polyglot.LANG_DESCRIPTORS,
        "python",
        _python_descriptor(source, lambda _work, _timeout: (False, "nope")),
    )
    monkeypatch.setattr(aider_polyglot, "PiRpc", _RetryRpc)
    monkeypatch.setattr(aider_polyglot, "LOG_ROOT", tmp_path / "logs")

    result = aider_polyglot._run_exercise(
        "python", "hello", "test-model", verbose=False, retry=False
    )

    assert result["status"] == "fail"
    assert result["turn_count"] == 2
    assert len(_RetryRpc.instances[0].prompts) == 1


def test_rpc_exception_becomes_error_result_and_log(tmp_path, monkeypatch):
    source = _make_exercise(tmp_path)

    class FailingRpc(_RetryRpc):
        def prompt_and_collect(self, _prompt, timeout):
            raise RuntimeError("rpc unavailable")

    monkeypatch.setitem(
        aider_polyglot.LANG_DESCRIPTORS,
        "python",
        _python_descriptor(source, lambda _work, _timeout: (True, "ok")),
    )
    monkeypatch.setattr(aider_polyglot, "PiRpc", FailingRpc)
    monkeypatch.setattr(aider_polyglot, "LOG_ROOT", tmp_path / "logs")

    result = aider_polyglot._run_exercise(
        "python", "hello", "test-model", verbose=False, retry=True
    )

    assert result["status"] == "error"
    assert "RuntimeError: rpc unavailable" in result["reason"]
    assert (
        "RuntimeError: rpc unavailable"
        in (tmp_path / "logs" / "python" / "hello" / "final_output.txt").read_text()
    )


def test_rpc_timeout_is_an_error_and_skips_test_run(tmp_path, monkeypatch):
    source = _make_exercise(tmp_path)

    class TimeoutRpc(_RetryRpc):
        def prompt_and_collect(self, _prompt, timeout):
            return SimpleNamespace(
                turn_count=1,
                assistant_text="partial model response",
                error="agent_end timeout",
            )

    test_calls = []
    monkeypatch.setitem(
        aider_polyglot.LANG_DESCRIPTORS,
        "python",
        _python_descriptor(
            source,
            lambda *_args: test_calls.append("run") or (True, "ok"),
        ),
    )
    monkeypatch.setattr(aider_polyglot, "PiRpc", TimeoutRpc)
    monkeypatch.setattr(aider_polyglot, "LOG_ROOT", tmp_path / "logs")

    result = aider_polyglot._run_exercise(
        "python", "hello", "test-model", verbose=False, retry=True
    )

    assert result["status"] == "error"
    assert "agent_end timeout" in result["reason"]
    assert test_calls == []
    assert (
        "partial model response"
        in (tmp_path / "logs" / "python" / "hello" / "final_output.txt").read_text()
    )


def test_copy_excludes_meta_and_prepare_separates_stubs_and_tests(tmp_path):
    source = _make_exercise(tmp_path)
    work = tmp_path / "work"

    stubs, tests = aider_polyglot._prepare_python(source, work)

    assert [path.name for path in stubs] == ["solution.py"]
    assert [path.name for path in tests] == ["hello_test.py"]
    assert (work / "solution.py").exists()
    assert not (work / ".meta").exists()


def test_run_python_reports_timeout_and_os_errors(monkeypatch):
    def timeout(*_args, **_kwargs):
        raise subprocess.TimeoutExpired(cmd="pytest", timeout=7)

    monkeypatch.setattr(aider_polyglot.subprocess, "run", timeout)
    passed, output = aider_polyglot._run_python(Path("/unused"), 7)
    assert passed is False
    assert "timed out after 7s" in output

    def missing(*_args, **_kwargs):
        raise OSError("python3 missing")

    monkeypatch.setattr(aider_polyglot.subprocess, "run", missing)
    passed, output = aider_polyglot._run_python(Path("/unused"), 7)
    assert passed is False
    assert "could not run pytest" in output


@pytest.mark.parametrize("returncode", [0, 1])
def test_run_python_returns_pytest_status_and_output(monkeypatch, returncode):
    monkeypatch.setattr(
        aider_polyglot.subprocess,
        "run",
        lambda *_args, **_kwargs: SimpleNamespace(
            returncode=returncode, stdout="pytest output", stderr="pytest error"
        ),
    )

    passed, output = aider_polyglot._run_python(Path("/unused"), 7)

    assert passed is (returncode == 0)
    assert output == "pytest outputpytest error"


def test_load_results_recovers_from_corrupt_and_wrong_shapes(tmp_path, monkeypatch):
    output = tmp_path / "results.json"
    monkeypatch.setattr(aider_polyglot, "RESULTS_FILE", output)
    output.write_text("not-json")
    assert aider_polyglot._load_results() == {"exercises": {}, "meta": {}}

    output.write_text(json.dumps({"exercises": [], "meta": []}))
    loaded = aider_polyglot._load_results()
    assert loaded["exercises"] == {}
    assert loaded["meta"] == {}


def test_main_resume_skips_passes_and_continues_after_error(tmp_path, monkeypatch, capsys):
    practice = tmp_path / "practice"
    for name in ("a-error", "b-fail", "c-pass"):
        (practice / name).mkdir(parents=True)
    descriptor = {
        "practice_dir": practice,
        "prepare": lambda *_args: ([], []),
        "run_tests": lambda *_args: (True, "ok"),
        "syntax_hint": "Use Python.",
        "timeout_s": 1,
    }
    monkeypatch.setitem(aider_polyglot.LANG_DESCRIPTORS, "python", descriptor)
    results_file = tmp_path / "results.json"
    results_file.write_text(
        json.dumps(
            {
                "exercises": {
                    "python/a-error": {"status": "error"},
                    "python/b-fail": {"status": "fail"},
                    "python/c-pass": {"status": "pass_1"},
                },
                "meta": {},
            }
        )
    )
    monkeypatch.setattr(aider_polyglot, "RESULTS_FILE", results_file)
    calls = []

    def run_exercise(_lang, name, *_args, **_kwargs):
        calls.append(name)
        if name == "a-error":
            raise RuntimeError("broken exercise")
        return {"status": "pass_2"}

    monkeypatch.setattr(aider_polyglot, "_run_exercise", run_exercise)
    monkeypatch.setattr(
        sys,
        "argv",
        ["aider_polyglot.py", "--language", "python", "--resume"],
    )

    aider_polyglot.main()

    assert calls == ["a-error", "b-fail"]
    saved = json.loads(results_file.read_text())
    assert saved["exercises"]["python/a-error"]["status"] == "error"
    assert saved["exercises"]["python/b-fail"]["status"] == "pass_2"
    assert "python/c-pass" in capsys.readouterr().out


def test_exercise_name_cannot_escape_practice_root(tmp_path, monkeypatch):
    source = _make_exercise(tmp_path)
    monkeypatch.setitem(
        aider_polyglot.LANG_DESCRIPTORS,
        "python",
        _python_descriptor(source, lambda *_args: (True, "ok")),
    )
    monkeypatch.setattr(aider_polyglot, "LOG_ROOT", tmp_path / "logs")

    result = aider_polyglot._run_exercise(
        "python", "../outside", "test-model", verbose=False, retry=True
    )

    assert result["status"] == "error"
    assert "invalid exercise path" in result["reason"]


def test_main_rejects_negative_exercise_limit(monkeypatch):
    monkeypatch.setattr(
        sys,
        "argv",
        ["aider_polyglot.py", "--exercises", "-1"],
    )
    with pytest.raises(SystemExit, match="non-negative"):
        aider_polyglot.main()
