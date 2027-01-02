"""Harbor (Terminal-Bench 2.0) adapter for little-coder.

Subclasses harbor.agents.base.BaseAgent (the TB 2.0 counterpart of TB 1.0's
terminal_bench.agents.base_agent.BaseAgent). The heavy lifting — pi RPC
subprocess and extension stack — is shared with the TB 1.0 adapter via
benchmarks/rpc_client.py::PiRpc.

The one moving part that differs from TB 1.0:

  TB 1.0:  agent gets a TmuxSession.send_keys(...) interface — sync.
  TB 2.0:  agent gets environment.exec(command, ...) — *async*.

My PiRpc reader thread invokes the shell-proxy callback synchronously when
an extension_ui_request with the __LC_TB_SHELL__ prefix arrives. To call
harbor's async env.exec from that sync context, we stash the event loop
in run() and use asyncio.run_coroutine_threadsafe().

Launch:

    harbor run \
      --dataset terminal-bench@2.0 \
      --agent-import-path benchmarks.harbor_adapter.little_coder_agent:LittleCoderAgent \
      --model llamacpp/qwen3.6-35b-a3b \
      --n-concurrent 1
"""

from __future__ import annotations

import asyncio
import json
import logging
import shlex
import sys
import uuid
from pathlib import Path


def _read_version_from_package_json() -> str:
    """Read agent version from the repo's package.json at import time.

    Avoids hardcoded version drift between the adapter's version() return
    and the actual released tag. Falls back to "unknown" if the file is
    missing or malformed.
    """
    try:
        pkg = Path(__file__).resolve().parents[2] / "package.json"
        with pkg.open(encoding="utf-8") as handle:
            return json.load(handle).get("version", "unknown")
    except Exception:
        return "unknown"


_AGENT_VERSION = _read_version_from_package_json()


from harbor.agents.base import BaseAgent  # noqa: E402
from harbor.environments.base import BaseEnvironment  # noqa: E402
from harbor.models.agent.context import AgentContext  # noqa: E402

# benchmarks/ isn't a package — let the importer resolve by sys.path
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import shell_output  # noqa: E402
from rpc_client import PiRpc  # noqa: E402

DEFAULT_ALLOWED_TOOLS = ["bash"]
DEFAULT_MODEL = "llamacpp/qwen3.6-35b-a3b"

# Compatibility aliases; the implementation is shared with the TB adapter.
ANSI_RE = shell_output.ANSI_RE
MAX_LINES = shell_output.MAX_LINES
_strip_ansi = shell_output.strip_ansi


def _format_output(stdout: str, stderr: str, code: int, cwd: str, timed_out: bool) -> str:
    raw = (stdout or "") + (("\n[stderr]\n" + stderr) if stderr else "")
    return shell_output.format_output(raw, code, cwd, timed_out, "backend=harbor-env")


class _HarborShellProxy:
    """Stateful shell proxy over harbor's BaseEnvironment.exec().

    harbor's env.exec() is stateless — each call is a fresh shell. To preserve
    benchmark command continuity, we track cwd in the proxy and prepend `cd <cwd>`
    to each command. `pwd` is echoed after the user command so we can
    capture the possibly-updated cwd for the next call.
    """

    def __init__(
        self, environment: BaseEnvironment, loop: asyncio.AbstractEventLoop, logger: logging.Logger
    ):
        self.env = environment
        self.loop = loop
        self.logger = logger
        self.cwd = "/app"  # TB 2.0 convention — overridden by first `pwd`

    async def _exec_async(self, command: str, timeout: int) -> str:
        sentinel = f"__LC_END_{uuid.uuid4().hex[:8]}__"
        quoted_cwd = shlex.quote(str(self.cwd))
        wrapped = (
            f"cd {quoted_cwd} 2>/dev/null; {{ {command} ; }} ; __rc=$? ; "
            f"printf '\\n{sentinel}:%d:' $__rc ; pwd"
        )
        try:
            result = await self.env.exec(command=wrapped, timeout_sec=timeout)
        except (asyncio.TimeoutError, TimeoutError):
            return _format_output("", "command timed out", -1, self.cwd, True)
        except Exception as e:
            return _format_output("", f"env.exec error: {e}", -1, self.cwd, False)

        out = result.stdout or ""
        err = result.stderr or ""
        # Peel sentinel to recover exit code + new cwd
        marker = out.rfind(sentinel + ":")
        code = result.return_code if result.return_code is not None else 0
        if marker >= 0:
            tail = out[marker + len(sentinel) + 1 :]
            parts = tail.split(":", 1)
            try:
                code = int(parts[0])
            except (ValueError, IndexError):
                pass
            if len(parts) > 1:
                cwd_line = parts[1].lstrip("\r\n").split("\n")
                if cwd_line and cwd_line[0].strip():
                    self.cwd = cwd_line[0].strip()
            out = out[:marker].rstrip()
        return _format_output(out, err, code, self.cwd, False)

    def run(self, command: str, timeout: int) -> str:
        """Sync entry point called by PiRpc's reader thread."""
        fut = None
        try:
            fut = asyncio.run_coroutine_threadsafe(self._exec_async(command, timeout), self.loop)
            return fut.result(timeout=timeout + 30)
        except (asyncio.TimeoutError, TimeoutError):
            if fut is not None:
                fut.cancel()
            return _format_output("", "shell proxy timed out", -1, self.cwd, True)
        except Exception as e:
            return _format_output("", f"shell proxy error: {e}", -1, self.cwd, False)

    def reset(self) -> str:
        self.cwd = "/app"
        return "shell reset (cwd → /app)"


class LittleCoderAgent(BaseAgent):
    """Harbor (TB 2.0) adapter for little-coder (v0.1.0+ pi port)."""

    SUPPORTS_ATIF = False

    @staticmethod
    def name() -> str:
        return "little-coder"

    def version(self) -> str | None:
        return _AGENT_VERSION

    async def setup(self, environment: BaseEnvironment) -> None:
        # little-coder runs pi on the host; no in-container setup needed.
        # The environment is used only for command proxying during run().
        pass

    async def run(
        self,
        instruction: str,
        environment: BaseEnvironment,
        context: AgentContext,
    ) -> None:
        model = self.model_name or DEFAULT_MODEL
        session_id = f"hb-{uuid.uuid4().hex[:10]}"

        loop = asyncio.get_running_loop()
        proxy = _HarborShellProxy(environment, loop, self.logger)

        def tb_shell_handler(payload: dict) -> str:
            op = payload.get("op")
            if op == "run":
                return proxy.run(payload.get("command", ""), int(payload.get("timeout", 30)))
            if op == "reset":
                return proxy.reset()
            return f"Error: unknown benchmark shell op '{op}'"

        prompt = (
            "You are solving a Terminal-Bench 2.0 task inside a Linux container.\n"
            "Use the bash tool to interact with the task environment. "
            "Default working directory is /app.\n"
            "File tools like Read/Write/Edit may not be available — use shell commands "
            "(cat, sed -i, heredoc 'cat > file <<EOF') through bash instead.\n\n"
            f"TASK:\n{instruction}\n\n"
            "When the task is complete, stop calling tools and say 'done'."
        )

        if self.logs_dir:
            self.logs_dir.mkdir(parents=True, exist_ok=True)
        log_path = self.logs_dir / "little_coder.log" if self.logs_dir else None
        log_fh = log_path.open("w", encoding="utf-8") if log_path is not None else None

        try:
            # PiRpc spawns pi --mode rpc and wires the shell proxy. The reader
            # thread invokes tb_shell_handler synchronously; the handler
            # bridges to this event loop via run_coroutine_threadsafe.
            rpc = await asyncio.to_thread(
                PiRpc,
                model=model,
                cwd=str(Path.cwd()),
                benchmark="terminal_bench",
                allowed_tools=DEFAULT_ALLOWED_TOOLS,
                session_id=session_id,
                tb_mode=True,
                max_turns=40,
                tb_shell_handler=tb_shell_handler,
            )
            try:
                result = await asyncio.to_thread(rpc.prompt_and_collect, prompt, 3600)
                if log_fh:
                    log_fh.write(f"=== assistant text ===\n{result.assistant_text}\n\n")
                    for tc in result.tool_calls:
                        log_fh.write(f">> {tc['name']}({tc.get('args', {})})\n")
                        preview = (tc.get("result_text", "") or "")[:400]
                        log_fh.write(f"<< {preview}\n")
                    notes = rpc.notifications() if hasattr(rpc, "notifications") else []
                    if notes:
                        log_fh.write(f"\n=== pi notifications ({len(notes)}) ===\n")
                        for n in notes:
                            log_fh.write(
                                f"[{n.get('notifyType', 'info')}] {n.get('message', '')}\n"
                            )
                    stderr = rpc.stderr() if hasattr(rpc, "stderr") else ""
                    if stderr:
                        log_fh.write(f"\n=== pi stderr ===\n{stderr}\n")
                rpc_error = getattr(result, "error", None)
                if rpc_error:
                    raise TimeoutError(rpc_error)
                # Harbor's AgentContext: populate what we can. Token usage
                # isn't currently plumbed through pi-ai; leave None.
                metadata = dict(context.metadata or {})
                metadata.update(
                    {
                        "n_tool_calls": len(result.tool_calls),
                        "n_turns": result.turn_count,
                        "n_compactions": result.compaction_events,
                        "n_notifications": len(rpc.notifications())
                        if hasattr(rpc, "notifications")
                        else 0,
                        "little_coder_version": self.version(),
                        "benchmark": "terminal_bench_2.0",
                    }
                )
                context.metadata = metadata
            finally:
                try:
                    await asyncio.to_thread(rpc.close, 3)
                except Exception as close_error:
                    self.logger.error(f"LittleCoderAgent RPC close failed: {close_error}")
                    if log_fh:
                        log_fh.write(f"\nRPC CLOSE ERROR: {close_error}\n")
        except Exception as e:
            self.logger.error(f"LittleCoderAgent run failed: {e}")
            if log_fh:
                log_fh.write(f"\nAGENT ERROR: {e}\n")
            raise
        finally:
            if log_fh:
                log_fh.flush()
                log_fh.close()
