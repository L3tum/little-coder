"""Regression tests for Harbor's tracked-working-directory shell proxy."""

from __future__ import annotations

import asyncio
import importlib.util
import logging
import shlex
import subprocess
import sys
import types
from pathlib import Path
from types import SimpleNamespace

import pytest

sys.path.insert(0, str(Path(__file__).parent))


def _install_harbor_stubs(monkeypatch: pytest.MonkeyPatch) -> None:
    """Provide the small Harbor surface needed to import the adapter."""
    harbor = types.ModuleType("harbor")
    harbor.__path__ = []
    agents = types.ModuleType("harbor.agents")
    agents.__path__ = []
    agents_base = types.ModuleType("harbor.agents.base")
    agents_base.BaseAgent = type("BaseAgent", (), {})
    environments = types.ModuleType("harbor.environments")
    environments.__path__ = []
    environments_base = types.ModuleType("harbor.environments.base")
    environments_base.BaseEnvironment = type("BaseEnvironment", (), {})
    models = types.ModuleType("harbor.models")
    models.__path__ = []
    agent_models = types.ModuleType("harbor.models.agent")
    agent_models.__path__ = []
    agent_context = types.ModuleType("harbor.models.agent.context")
    agent_context.AgentContext = type("AgentContext", (), {})
    modules = {
        "harbor": harbor,
        "harbor.agents": agents,
        "harbor.agents.base": agents_base,
        "harbor.environments": environments,
        "harbor.environments.base": environments_base,
        "harbor.models": models,
        "harbor.models.agent": agent_models,
        "harbor.models.agent.context": agent_context,
    }
    for name, module in modules.items():
        monkeypatch.setitem(sys.modules, name, module)


@pytest.fixture()
def harbor_module(monkeypatch: pytest.MonkeyPatch):
    _install_harbor_stubs(monkeypatch)
    adapter_path = Path(__file__).parent / "harbor_adapter" / "little_coder_agent.py"
    spec = importlib.util.spec_from_file_location("_harbor_adapter_under_test", adapter_path)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@pytest.fixture()
def harbor_proxy(harbor_module):
    return harbor_module._HarborShellProxy


class _Environment:
    def __init__(self, cwd: Path):
        self.cwd = cwd
        self.commands: list[str] = []

    async def exec(self, command: str, timeout_sec: int) -> SimpleNamespace:
        self.commands.append(command)
        completed = subprocess.run(
            command,
            shell=True,
            cwd=self.cwd,
            capture_output=True,
            text=True,
            timeout=timeout_sec,
        )
        return SimpleNamespace(
            stdout=completed.stdout,
            stderr=completed.stderr,
            return_code=completed.returncode,
        )


@pytest.mark.parametrize(
    "directory_name",
    [
        "space dir",
        "semi;colon",
        "hash#dir",
        "single'quote",
        'double"quote',
        "$(touch INJECTED)",
        "`touch INJECTED_BACKTICK`",
    ],
)
def test_tracked_cwd_is_quoted_and_cannot_inject_shell_syntax(
    tmp_path: Path, directory_name: str, harbor_proxy
):
    base = tmp_path / "base"
    base.mkdir()
    directory = base / directory_name
    directory.mkdir()
    environment = _Environment(base)
    proxy = harbor_proxy(environment, None, logging.getLogger(__name__))
    proxy.cwd = str(directory)

    output = asyncio.run(proxy._exec_async("printf 'ok'", 5))

    assert proxy.cwd == str(directory)
    assert "exit=0" in output
    assert shlex.quote(str(directory)) in environment.commands[0]
    assert not (base / "INJECTED").exists()
    assert not (base / "INJECTED_BACKTICK").exists()


def test_exec_parses_sentinel_and_tracks_new_cwd(harbor_module, harbor_proxy, monkeypatch):
    monkeypatch.setattr(
        harbor_module.uuid,
        "uuid4",
        lambda: SimpleNamespace(hex="abcdef12" + "0" * 24),
    )

    class Environment:
        async def exec(self, command, timeout_sec):
            assert "cd /old " in command
            return SimpleNamespace(
                stdout="before\n__LC_END_abcdef12__:7:\n/new cwd\n",
                stderr="warning",
                return_code=0,
            )

    proxy = harbor_proxy(Environment(), None, logging.getLogger(__name__))
    proxy.cwd = "/old"

    output = asyncio.run(proxy._exec_async("pwd", 5))

    assert proxy.cwd == "/new cwd", output
    assert "before" in output
    assert "exit=7" in output
    assert "cwd=/new cwd" in output
    assert "timed_out=false" in output


def test_exec_reports_timeout_and_environment_errors(harbor_proxy):
    class TimeoutEnvironment:
        async def exec(self, *_args, **_kwargs):
            raise asyncio.TimeoutError

    proxy = harbor_proxy(TimeoutEnvironment(), None, logging.getLogger(__name__))
    output = asyncio.run(proxy._exec_async("sleep 10", 1))
    assert "exit=-1" in output
    assert "timed_out=true" in output
    assert "command timed out" in output

    class ErrorEnvironment:
        async def exec(self, *_args, **_kwargs):
            raise RuntimeError("environment unavailable")

    proxy = harbor_proxy(ErrorEnvironment(), None, logging.getLogger(__name__))
    output = asyncio.run(proxy._exec_async("pwd", 1))
    assert "exit=-1" in output
    assert "timed_out=false" in output
    assert "env.exec error: environment unavailable" in output


def test_format_output_combines_streams_with_the_shared_formatter(harbor_module):
    output = harbor_module._format_output("out\nout", "err", 3, "/app", False)

    assert output == (
        "out\n"
        "  [... 1 duplicate line(s) collapsed ...]\n"
        "[stderr]\n"
        "err\n"
        "[exit=3 cwd=/app timed_out=false backend=harbor-env]"
    )
    assert output == harbor_module.shell_output.format_output(
        "out\nout\n[stderr]\nerr",
        3,
        "/app",
        False,
        "backend=harbor-env",
    )


def test_sync_run_marks_future_timeout_and_cancels(
    harbor_module, harbor_proxy, tmp_path, monkeypatch
):
    class Future:
        cancelled = False

        def result(self, timeout):
            raise TimeoutError("future timed out")

        def cancel(self):
            self.cancelled = True

    future = Future()

    def schedule(coroutine, _loop):
        coroutine.close()
        return future

    monkeypatch.setattr(harbor_module.asyncio, "run_coroutine_threadsafe", schedule)
    environment = _Environment(tmp_path)
    proxy = harbor_proxy(environment, None, logging.getLogger(__name__))

    output = proxy.run("pwd", 1)

    assert future.cancelled is True
    assert "shell proxy timed out" in output
    assert "timed_out=true" in output


def test_reset_restores_default_working_directory(harbor_proxy):
    proxy = harbor_proxy(_Environment(Path("/tmp")), None, logging.getLogger(__name__))
    proxy.cwd = "/tmp/elsewhere"

    assert proxy.reset() == "shell reset (cwd → /app)"
    assert proxy.cwd == "/app"


def test_agent_creates_log_directory_preserves_metadata_and_closes_rpc(
    harbor_module, tmp_path, monkeypatch
):
    class Rpc:
        instances = []

        def __init__(self, **kwargs):
            self.kwargs = kwargs
            self.closed = False
            self.instances.append(self)

        def prompt_and_collect(self, _prompt, timeout):
            assert timeout == 3600
            return SimpleNamespace(
                assistant_text="done",
                tool_calls=[{"name": "bash", "args": {"command": "pwd"}, "result_text": "ok"}],
                turn_count=4,
                compaction_events=1,
            )

        def notifications(self):
            return [{"notifyType": "info", "message": "note"}]

        def stderr(self):
            return "warning"

        def close(self, _timeout):
            self.closed = True

    monkeypatch.setattr(harbor_module, "PiRpc", Rpc)
    agent = harbor_module.LittleCoderAgent()
    agent.model_name = "test-model"
    agent.logger = logging.getLogger(__name__)
    agent.logs_dir = tmp_path / "nested" / "logs"
    context = SimpleNamespace(metadata={"existing": "keep"})

    asyncio.run(agent.run("solve the task", _Environment(tmp_path), context))

    rpc = Rpc.instances[0]
    assert rpc.closed is True
    assert rpc.kwargs["model"] == "test-model"
    assert context.metadata["existing"] == "keep"
    assert context.metadata["n_tool_calls"] == 1
    assert context.metadata["n_turns"] == 4
    assert context.metadata["n_compactions"] == 1
    assert context.metadata["n_notifications"] == 1
    log = (agent.logs_dir / "little_coder.log").read_text()
    assert "=== assistant text ===" in log
    assert "note" in log
    assert "warning" in log


def test_agent_marks_partial_rpc_result_as_error(harbor_module, tmp_path, monkeypatch):
    class TimeoutRpc:
        instance = None

        def __init__(self, **_kwargs):
            self.closed = False
            TimeoutRpc.instance = self

        def prompt_and_collect(self, _prompt, _timeout):
            return SimpleNamespace(
                assistant_text="partial answer",
                tool_calls=[],
                error="agent_end timeout",
            )

        def close(self, _timeout):
            self.closed = True

    monkeypatch.setattr(harbor_module, "PiRpc", TimeoutRpc)
    agent = harbor_module.LittleCoderAgent()
    agent.model_name = "test-model"
    agent.logger = logging.getLogger(__name__)
    agent.logs_dir = tmp_path / "logs"
    context = SimpleNamespace(metadata={})

    with pytest.raises(TimeoutError, match="agent_end timeout"):
        asyncio.run(agent.run("solve", _Environment(tmp_path), context))

    assert TimeoutRpc.instance.closed is True
    log = (agent.logs_dir / "little_coder.log").read_text()
    assert "partial answer" in log
    assert "AGENT ERROR: agent_end timeout" in log


def test_agent_logs_rpc_failure_and_still_closes(harbor_module, tmp_path, monkeypatch):
    class FailingRpc:
        instance = None

        def __init__(self, **_kwargs):
            self.closed = False
            FailingRpc.instance = self

        def prompt_and_collect(self, _prompt, _timeout):
            raise RuntimeError("rpc failed")

        def close(self, _timeout):
            self.closed = True

    monkeypatch.setattr(harbor_module, "PiRpc", FailingRpc)
    agent = harbor_module.LittleCoderAgent()
    agent.model_name = "test-model"
    agent.logger = logging.getLogger(__name__)
    agent.logs_dir = tmp_path / "logs"
    context = SimpleNamespace(metadata={})

    with pytest.raises(RuntimeError, match="rpc failed"):
        asyncio.run(agent.run("solve", _Environment(tmp_path), context))

    assert FailingRpc.instance.closed is True
    assert "AGENT ERROR: rpc failed" in (agent.logs_dir / "little_coder.log").read_text()
