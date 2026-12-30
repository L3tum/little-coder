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
def harbor_proxy(monkeypatch: pytest.MonkeyPatch):
    _install_harbor_stubs(monkeypatch)
    adapter_path = Path(__file__).parent / "harbor_adapter" / "little_coder_agent.py"
    spec = importlib.util.spec_from_file_location("_harbor_adapter_under_test", adapter_path)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module._HarborShellProxy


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
