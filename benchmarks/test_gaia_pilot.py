"""Regression tests for the GAIA inspector -> pilot pick-file handoff."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

import gaia_inspect

PILOT_SCRIPT = Path(__file__).with_name("gaia_pilot.sh")


def _repo_layout(tmp_path: Path) -> Path:
    repo = tmp_path / "repo"
    (repo / "benchmarks" / "gaia_runs").mkdir(parents=True)
    shutil.copy2(PILOT_SCRIPT, repo / "benchmarks" / "gaia_pilot.sh")
    return repo


def _fake_python(tmp_path: Path) -> tuple[Path, Path]:
    """Use real Python for pick-file reads and capture the GAIA invocation."""
    log = tmp_path / "gaia-args.json"
    wrapper = tmp_path / "fake-python"
    wrapper.write_text(
        f"""#!{sys.executable}
import json
import os
import sys

if len(sys.argv) > 1 and sys.argv[1] == "-":
    os.execv({sys.executable!r}, [{sys.executable!r}, *sys.argv[1:]])
with open({str(log)!r}, "w", encoding="utf-8") as handle:
    json.dump(sys.argv[1:], handle)
""",
        encoding="utf-8",
    )
    wrapper.chmod(0o755)
    return wrapper, log


def _run_pilot(repo: Path, wrapper: Path, *task_ids: str) -> subprocess.CompletedProcess[str]:
    env = os.environ.copy()
    env["GAIA_PYTHON"] = str(wrapper)
    env["GAIA_MODEL"] = "test-model"
    env["GAIA_TIMEOUT"] = "1"
    return subprocess.run(
        ["bash", str(repo / "benchmarks" / "gaia_pilot.sh"), *task_ids],
        cwd=repo,
        env=env,
        text=True,
        capture_output=True,
        check=False,
    )


def test_inspect_writes_picks_for_pilot(tmp_path, monkeypatch):
    records = [
        {
            "task_id": f"easy-{index}",
            "Level": 1,
            "Question": f"Which Wikipedia article mentions {index}?",
            "Final answer": str(index),
        }
        for index in range(2)
    ] + [
        {
            "task_id": f"hard-{index}",
            "Level": 2,
            "Question": f"Which arxiv paper published {index} describes a multi-hop answer?",
            "Final answer": str(index),
        }
        for index in range(2)
    ]
    monkeypatch.setattr(gaia_inspect, "__file__", str(tmp_path / "gaia_inspect.py"))
    monkeypatch.setattr(gaia_inspect, "_load_split", lambda *_args: (records, tmp_path))

    gaia_inspect.main()

    pick_path = tmp_path / "gaia_runs" / "_pilot_picks.json"
    picks = json.loads(pick_path.read_text(encoding="utf-8"))
    assert len(picks) == 4
    assert {pick["task_id"] for pick in picks} == {
        "easy-0",
        "easy-1",
        "hard-0",
        "hard-1",
    }
    assert all("question" in pick and "gold" in pick for pick in picks)


def test_pilot_reads_pick_file_when_no_ids_are_passed(tmp_path):
    repo = _repo_layout(tmp_path)
    wrapper, log = _fake_python(tmp_path)
    picks = [{"task_id": "easy-pick"}, {"task_id": "hard-pick"}]
    (repo / "benchmarks" / "gaia_runs" / "_pilot_picks.json").write_text(
        json.dumps(picks), encoding="utf-8"
    )

    result = _run_pilot(repo, wrapper)

    assert result.returncode == 0, result.stderr
    args = json.loads(log.read_text(encoding="utf-8"))
    task_ids = args[args.index("--task-ids") + 1 : args.index("--timeout")]
    assert task_ids == ["easy-pick", "hard-pick"]


def test_pilot_explicit_ids_override_pick_file(tmp_path):
    repo = _repo_layout(tmp_path)
    wrapper, log = _fake_python(tmp_path)
    (repo / "benchmarks" / "gaia_runs" / "_pilot_picks.json").write_text(
        json.dumps([{"task_id": "from-file"}]), encoding="utf-8"
    )

    result = _run_pilot(repo, wrapper, "explicit-id")

    assert result.returncode == 0, result.stderr
    args = json.loads(log.read_text(encoding="utf-8"))
    task_ids = args[args.index("--task-ids") + 1 : args.index("--timeout")]
    assert task_ids == ["explicit-id"]


def test_pilot_without_pick_file_explains_how_to_create_one(tmp_path):
    repo = _repo_layout(tmp_path)
    wrapper, log = _fake_python(tmp_path)

    result = _run_pilot(repo, wrapper)

    assert result.returncode != 0
    assert "gaia_inspect.py" in result.stderr
    assert not log.exists()
