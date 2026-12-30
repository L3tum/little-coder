"""Shell-quoting regressions for the Terminal-Bench tmux adapter."""

from __future__ import annotations

import base64
import importlib.util
import shlex
import sys
import types
from pathlib import Path
from types import SimpleNamespace

import pytest

sys.path.insert(0, str(Path(__file__).parent))


def _install_terminal_bench_stubs(monkeypatch: pytest.MonkeyPatch) -> None:
    terminal_bench = types.ModuleType("terminal_bench")
    terminal_bench.__path__ = []
    agents = types.ModuleType("terminal_bench.agents")
    agents.__path__ = []
    base_agent = types.ModuleType("terminal_bench.agents.base_agent")
    base_agent.AgentResult = type("AgentResult", (), {})
    base_agent.BaseAgent = type("BaseAgent", (), {})
    failure_mode = types.ModuleType("terminal_bench.agents.failure_mode")
    failure_mode.FailureMode = SimpleNamespace(NONE="none", UNKNOWN_AGENT_ERROR="error")
    terminal = types.ModuleType("terminal_bench.terminal")
    terminal.__path__ = []
    tmux_session = types.ModuleType("terminal_bench.terminal.tmux_session")
    tmux_session.TmuxSession = type("TmuxSession", (), {})
    modules = {
        "terminal_bench": terminal_bench,
        "terminal_bench.agents": agents,
        "terminal_bench.agents.base_agent": base_agent,
        "terminal_bench.agents.failure_mode": failure_mode,
        "terminal_bench.terminal": terminal,
        "terminal_bench.terminal.tmux_session": tmux_session,
    }
    for name, module in modules.items():
        monkeypatch.setitem(sys.modules, name, module)


@pytest.fixture()
def tb_module(monkeypatch: pytest.MonkeyPatch):
    _install_terminal_bench_stubs(monkeypatch)
    adapter_path = Path(__file__).parent / "tb_adapter" / "little_coder_agent.py"
    spec = importlib.util.spec_from_file_location("_tb_adapter_under_test", adapter_path)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class _Container:
    def __init__(self):
        self.commands: list[list[str]] = []

    def exec_run(self, command: list[str]) -> SimpleNamespace:
        self.commands.append(command)
        return SimpleNamespace(exit_code=0)


class _Tmux:
    def __init__(self):
        self.container = _Container()
        self.sent: list[list[str]] = []

    def send_keys(self, keys: list[str], **kwargs) -> None:
        self.sent.append(keys)

    def capture_pane(self, **kwargs) -> str:
        return ""


@pytest.mark.parametrize(
    "script_path",
    [
        "/tmp/lc space;#.sh",
        "/tmp/lc'quote.sh",
        '/tmp/lc"quote.sh',
        "/tmp/lc$(touch INJECTED).sh",
    ],
)
def test_stage_quotes_script_path(script_path: str, tb_module):
    tmux = _Tmux()
    proxy = tb_module._TmuxShellProxy(tmux, "session")

    assert proxy._stage("printf ok", script_path, "sentinel") is True

    command = tmux.container.commands[0]
    assert shlex.quote(script_path) in command[2]
    encoded = command[2].split("'%s' '", 1)[1].split("'", 1)[0]
    staged = base64.b64decode(encoded).decode()
    assert f"rm -f {shlex.quote(script_path)}" in staged


def test_source_command_quotes_script_path(monkeypatch, tb_module):
    # UUID hex is normally safe; forcing metacharacters exercises the same
    # quoting path without relying on a real tmux process.
    monkeypatch.setattr(tb_module.uuid, "uuid4", lambda: SimpleNamespace(hex="a$(x)b"))
    tmux = _Tmux()
    proxy = tb_module._TmuxShellProxy(tmux, "session")
    proxy._initialized = True

    proxy.run("printf ok", 1)

    sentinel = "__LC_END_a$(x)b__"
    script_path = f"/tmp/lc_{sentinel}.sh"
    assert tmux.sent == [[f"source {shlex.quote(script_path)}", "Enter"]]


def test_verbose_flag_emits_agent_status(tb_module, monkeypatch, capsys):
    class _Rpc:
        def __init__(self, **_kwargs):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *_args):
            pass

        def prompt_and_collect(self, _prompt, timeout):
            assert timeout == 3600
            return SimpleNamespace(assistant_text="done", tool_calls=[])

    monkeypatch.setattr(tb_module, "PiRpc", _Rpc)
    monkeypatch.setattr(tb_module, "AgentResult", lambda **kwargs: SimpleNamespace(**kwargs))
    agent = tb_module.LittleCoderAgent(verbose=True)

    agent.perform_task("solve the task", _Tmux())

    captured = capsys.readouterr()
    assert "[little-coder] tb-" in captured.err
    assert "failure_mode=none" in captured.err
