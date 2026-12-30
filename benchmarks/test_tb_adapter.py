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


class _PaneTmux(_Tmux):
    def __init__(self, pane: str):
        super().__init__()
        self.pane = pane

    def capture_pane(self, **_kwargs) -> str:
        return self.pane


def test_run_reports_missing_sentinel_as_timeout(tb_module):
    tmux = _PaneTmux("old output\n")
    proxy = tb_module._TmuxShellProxy(tmux, "session")
    proxy._initialized = True

    output = proxy.run("printf ok", 1)

    assert "old output" in output
    assert "exit=-1" in output
    assert "timed_out=true" in output


def test_run_reports_send_and_capture_errors(tb_module):
    class SendFailureTmux(_Tmux):
        def send_keys(self, *_args, **_kwargs):
            raise RuntimeError("send failed")

    proxy = tb_module._TmuxShellProxy(SendFailureTmux(), "session")
    proxy._initialized = True
    output = proxy.run("printf ok", 1)
    assert "could not send command to tmux: send failed" in output
    assert "timed_out=true" in output

    class CaptureFailureTmux(_Tmux):
        def capture_pane(self, **_kwargs):
            raise RuntimeError("capture failed")

    proxy = tb_module._TmuxShellProxy(CaptureFailureTmux(), "session")
    proxy._initialized = True
    output = proxy.run("printf ok", 1)
    assert "could not capture tmux pane: capture failed" in output
    assert "timed_out=true" in output


def test_run_parses_sentinel_and_advances_cursor(tb_module, monkeypatch):
    monkeypatch.setattr(
        tb_module.uuid,
        "uuid4",
        lambda: SimpleNamespace(hex="abcdef12" + "0" * 24),
    )
    tmux = _PaneTmux("command output\n__LC_END_abcdef12__:0:\n/new cwd\nnext\n")
    proxy = tb_module._TmuxShellProxy(tmux, "session")
    proxy._initialized = True

    output = proxy.run("printf ok", 1)

    assert "command output" in output
    assert "exit=0" in output
    assert "cwd=/new cwd" in output
    assert "timed_out=false" in output
    assert proxy._cursor > 0


def test_stage_failure_is_reported_without_sending_to_tmux(tb_module):
    class FailingContainer:
        def exec_run(self, _command):
            raise RuntimeError("exec failed")

    tmux = _Tmux()
    tmux.container = FailingContainer()
    proxy = tb_module._TmuxShellProxy(tmux, "session")
    proxy._initialized = True

    output = proxy.run("printf ok", 1)

    assert "could not stage command" in output
    assert "exit=-1" in output
    assert tmux.sent == []


def test_format_output_accepts_missing_output(tb_module):
    output = tb_module._format_output(None, 0, "/app", False, "backend=tmux-proxy")
    assert output == "[exit=0 cwd=/app timed_out=false backend=tmux-proxy]"
    assert output == tb_module.shell_output.format_output(
        None, 0, "/app", False, "backend=tmux-proxy"
    )


def test_agent_preserves_explicit_empty_tool_list_and_writes_log(tb_module, tmp_path, monkeypatch):
    class Rpc:
        kwargs = None

        def __init__(self, **kwargs):
            Rpc.kwargs = kwargs

        def __enter__(self):
            return self

        def __exit__(self, *_args):
            pass

        def prompt_and_collect(self, _prompt, timeout):
            assert timeout == 3600
            return SimpleNamespace(assistant_text="done", tool_calls=[])

    monkeypatch.setattr(tb_module, "PiRpc", Rpc)
    monkeypatch.setattr(tb_module, "AgentResult", lambda **kwargs: SimpleNamespace(**kwargs))
    agent = tb_module.LittleCoderAgent(allowed_tools=[])

    result = agent.perform_task("solve", _Tmux(), logging_dir=tmp_path / "logs")

    assert Rpc.kwargs["allowed_tools"] == []
    assert result.failure_mode == "none", (tmp_path / "logs" / "little_coder.log").read_text()
    assert "=== assistant text ===" in (tmp_path / "logs" / "little_coder.log").read_text()


def test_agent_marks_partial_rpc_result_as_error(tb_module, tmp_path, monkeypatch):
    class Rpc:
        def __init__(self, **_kwargs):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *_args):
            pass

        def prompt_and_collect(self, _prompt, timeout):
            return SimpleNamespace(
                assistant_text="partial answer",
                tool_calls=[],
                error="agent_end timeout",
            )

    monkeypatch.setattr(tb_module, "PiRpc", Rpc)
    monkeypatch.setattr(tb_module, "AgentResult", lambda **kwargs: SimpleNamespace(**kwargs))
    agent = tb_module.LittleCoderAgent()

    result = agent.perform_task("solve", _Tmux(), logging_dir=tmp_path / "logs")

    assert result.failure_mode == "error"
    log = (tmp_path / "logs" / "little_coder.log").read_text()
    assert "partial answer" in log
    assert "AGENT ERROR: agent_end timeout" in log


def test_agent_returns_unknown_agent_error_and_logs_exception(tb_module, tmp_path, monkeypatch):
    class FailingRpc:
        def __init__(self, **_kwargs):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *_args):
            pass

        def prompt_and_collect(self, _prompt, timeout):
            raise RuntimeError("rpc failed")

    monkeypatch.setattr(tb_module, "PiRpc", FailingRpc)
    monkeypatch.setattr(tb_module, "AgentResult", lambda **kwargs: SimpleNamespace(**kwargs))
    agent = tb_module.LittleCoderAgent()

    result = agent.perform_task("solve", _Tmux(), logging_dir=tmp_path / "logs")

    assert result.failure_mode == "error"
    assert "AGENT ERROR: rpc failed" in (tmp_path / "logs" / "little_coder.log").read_text()
