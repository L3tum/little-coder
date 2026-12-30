"""JSON-RPC client for little-coder.

Spawns `pi --mode rpc --no-session` as a subprocess and speaks JSONL.
Provides:
  - prompt_and_collect(): send a user prompt, drain events, return
    assistant text + tool-call summary
  - extension_ui hook: override __LC_TB_SHELL__ input requests to proxy
    shell commands back to a caller-supplied handler (used by the
    Terminal-Bench adapter to route commands through TmuxSession)

Usage:
    from benchmarks.rpc_client import PiRpc
    rpc = PiRpc(model="llamacpp/qwen3.6-35b-a3b", cwd="/tmp/exercise")
    result = rpc.prompt_and_collect("Implement solve() in solution.py")
    rpc.close()
"""

from __future__ import annotations

import json
import os
import subprocess
import tempfile
import threading
import time
import uuid
from collections import deque
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable, Optional

REPO_ROOT = Path(__file__).parent.parent
PI_BIN = REPO_ROOT / "node_modules" / ".bin" / "pi"
TB_SHELL_PREFIX = "__LC_TB_SHELL__:"


def atomic_write_text(path: Path, content: str) -> None:
    """Replace *path* atomically with UTF-8 text.

    Benchmark runners can be interrupted between tasks.  Writing a unique
    temporary file beside the destination and replacing it prevents a
    partially-written JSON/JSONL artifact from being observed after a crash.
    """
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=f".{path.name}.", suffix=".tmp", dir=path.parent)
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(content)
        tmp_path.replace(path)
    finally:
        try:
            tmp_path.unlink()
        except FileNotFoundError:
            pass


def atomic_write_json(path: Path, value: object) -> None:
    """Write JSON using the same indented representation as the runners."""
    atomic_write_text(path, json.dumps(value, indent=2))


def _extension_paths() -> list[str]:
    """Enumerate absolute paths to every extension in the repo.

    Pi's auto-discovery only scans `<cwd>/.pi/extensions/` — when pi's cwd
    is an exercise directory (not the repo), our extensions would be
    invisible. Passing each via `-e <absolute_path>` makes them portable
    across any cwd.
    """
    ext_dir = REPO_ROOT / ".pi" / "extensions"
    if not ext_dir.is_dir():
        return []
    paths = []
    for child in sorted(ext_dir.iterdir()):
        if child.is_dir() and (child / "index.ts").exists():
            paths.append(str(child / "index.ts"))
    return paths


@dataclass
class PromptResult:
    """Outcome of a single prompt_and_collect() call."""

    assistant_text: str = ""
    tool_calls: list[dict] = field(default_factory=list)  # [{name, args, result_text, is_error}]
    agent_ended: bool = False
    compaction_events: int = 0
    turn_count: int = 0
    # Set when the stream ends/times out before agent_end.  Partial output is
    # still returned so runners can persist it and mark the task as failed.
    error: str | None = None


class PiRpc:
    """One pi subprocess, reused across prompts within a session.

    The RPC client is single-threaded on the caller side: call
    prompt_and_collect() sequentially. A background reader thread
    demultiplexes events / responses / extension_ui_request messages.
    """

    def __init__(
        self,
        model: str,
        cwd: Optional[str] = None,
        benchmark: Optional[str] = None,
        allowed_tools: Optional[list[str]] = None,
        session_id: Optional[str] = None,
        tb_mode: bool = False,
        env: Optional[dict] = None,
        max_turns: Optional[int] = None,
        tb_shell_handler: Optional[Callable[[dict], str]] = None,
    ):
        if not PI_BIN.exists():
            raise FileNotFoundError(
                f"pi CLI not found at {PI_BIN}. Run `npm install` in {REPO_ROOT}."
            )

        self._tb_shell_handler = tb_shell_handler

        full_env = dict(os.environ)
        if env:
            full_env.update(env)
        # Required api-key envs (pi requires SOMETHING even for local providers)
        full_env.setdefault("LLAMACPP_API_KEY", "noop")
        full_env.setdefault("OLLAMA_API_KEY", "noop")
        if benchmark:
            # Selects `benchmark_overrides` inside the resolved model profile
            # (.pi/extensions/benchmark-profiles). The harness used to get its
            # per-benchmark tuning (terminal_bench: temperature 0.2 / max_turns
            # 40; gaia: temperature 0.4 / max_turns 40 / context_limit 65536)
            # from profiles in the shipped .pi/settings.json. Those keys named
            # model ids that no longer exist, so every run silently resolved to
            # default_model_profile and the overrides never fired.
            #
            # The package layer no longer carries profiles. To tune a
            # benchmarked model, write a profile for its EXACT runtime id into
            # the project's .pi/settings.json (project scope requires the
            # project to be trusted) or the agent dir's global settings.json;
            # max_turns also has a direct env path (LITTLE_CODER_MAX_TURNS
            # below). Key case matters — see docs/models.md.
            full_env["LITTLE_CODER_BENCHMARK"] = benchmark
        if allowed_tools is not None:
            full_env["LITTLE_CODER_ALLOWED_TOOLS"] = ",".join(allowed_tools)
        if session_id:
            full_env["LITTLE_CODER_SESSION_ID"] = session_id
        if tb_mode:
            full_env["LITTLE_CODER_TB_MODE"] = "1"
        if max_turns is not None:
            full_env["LITTLE_CODER_MAX_TURNS"] = str(max_turns)

        cmd = [str(PI_BIN), "--mode", "rpc", "--no-session", "--model", model]
        for ext in _extension_paths():
            cmd.extend(["-e", ext])
        # Pi's --tools flag filters the tool SCHEMAS presented to the model
        # (not just execution). This is the schema-level equivalent of
        # agent.py's _filtered_schemas(); tool-gating extension still
        # handles execution-level blocking for defense in depth.
        if allowed_tools is not None:
            cmd.extend(["--tools", ",".join(allowed_tools)])
        # Use AGENTS.md as THE system prompt, not as appended Project Context.
        # Pi's --system-prompt resolves an existing path to file content
        # (resource-loader.js::resolvePromptInput). --no-context-files prevents
        # AGENTS.md from also being auto-discovered and double-appended under
        # `# Project Context`. Effect: pi's hardcoded "You are an expert coding
        # assistant operating inside pi…" identity and the "Pi documentation"
        # block both go away; AGENTS.md alone defines the agent.
        agents_md = REPO_ROOT / "AGENTS.md"
        if agents_md.exists():
            cmd.extend(["--no-context-files", "--system-prompt", str(agents_md)])
        self._proc = subprocess.Popen(
            cmd,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            cwd=cwd or str(REPO_ROOT),
            env=full_env,
            text=True,
            bufsize=1,  # line-buffered
        )

        # Demultiplexer state
        self._responses: dict[str, dict] = {}
        self._event_q: deque[dict] = deque()
        self._lock = threading.Lock()
        self._cv = threading.Condition(self._lock)
        self._closed = False
        self._stderr_buf: list[str] = []
        # ctx.ui.notify messages from extensions — used by the benchmark
        # harnesses to count skill injections, thinking-budget fires,
        # quality-monitor corrections etc. Each entry: {"message", "notifyType"}.
        self._notifications: list[dict] = []

        self._reader = threading.Thread(target=self._read_loop, daemon=True)
        self._reader.start()
        self._stderr_reader = threading.Thread(target=self._read_stderr, daemon=True)
        self._stderr_reader.start()

    # ── Reader threads ───────────────────────────────────────────────────
    def _read_loop(self):
        # Use explicit readline() — `for line in stdout` buffers opaquely
        # and can delay event delivery well past newlines in pi's stream.
        assert self._proc.stdout is not None
        while True:
            line = self._proc.stdout.readline()
            if not line:
                break  # EOF
            line = line.rstrip("\r\n")
            if not line:
                continue
            try:
                msg = json.loads(line)
            except json.JSONDecodeError:
                continue
            # JSONL peers can emit valid JSON values which are not RPC
            # objects (for example `null` or `[]`).  Ignore those rather than
            # killing the only reader thread with an AttributeError.
            if not isinstance(msg, dict):
                continue
            if msg.get("type") == "extension_ui_request":
                # Handle inline — don't block the reader
                self._handle_ui_request(msg)
                continue
            with self._cv:
                if msg.get("type") == "response" and msg.get("id") is not None:
                    self._responses[msg["id"]] = msg
                else:
                    self._event_q.append(msg)
                self._cv.notify_all()

    def _read_stderr(self):
        assert self._proc.stderr is not None
        while True:
            line = self._proc.stderr.readline()
            if not line:
                break
            self._stderr_buf.append(line.rstrip())

    # ── extension_ui_request handling ────────────────────────────────────
    def _handle_ui_request(self, req: dict):
        method = req.get("method")
        rid = req.get("id")
        if method == "input":
            title = req.get("title", "") or ""
            if title.startswith(TB_SHELL_PREFIX) and self._tb_shell_handler is not None:
                try:
                    payload = json.loads(title[len(TB_SHELL_PREFIX) :])
                    result = self._tb_shell_handler(payload)
                except Exception as e:
                    result = f"Error in TB shell handler: {e}"
                self._send({"type": "extension_ui_response", "id": rid, "value": result})
                return
            # Unhandled input request — respond with empty string so pi unblocks
            self._send({"type": "extension_ui_response", "id": rid, "value": ""})
        elif method == "confirm":
            # Auto-accept (we're headless)
            self._send({"type": "extension_ui_response", "id": rid, "confirmed": True})
        elif method == "select":
            # Take the first option
            opts = req.get("options", [])
            self._send(
                {
                    "type": "extension_ui_response",
                    "id": rid,
                    "value": opts[0] if opts else "",
                }
            )
        elif method == "editor":
            prefill = req.get("prefill", "") or ""
            self._send({"type": "extension_ui_response", "id": rid, "value": prefill})
        elif method == "notify":
            # Accumulate for the harness to persist (skill injections,
            # thinking-budget fires, quality-monitor corrections, etc.).
            with self._lock:
                self._notifications.append(
                    {
                        "message": req.get("message", ""),
                        "notifyType": req.get("notifyType", "info"),
                    }
                )
        # setStatus / setWidget / setTitle / set_editor_text are fire-and-forget

    # ── Send / recv ──────────────────────────────────────────────────────
    def _send(self, obj: dict):
        if self._proc.stdin is None or self._proc.stdin.closed:
            return
        try:
            self._proc.stdin.write(json.dumps(obj) + "\n")
            self._proc.stdin.flush()
        except (BrokenPipeError, ValueError):
            pass

    def _await_response(self, rid: str, timeout: float = 600) -> dict:
        start = time.time()
        with self._cv:
            while rid not in self._responses:
                remaining = timeout - (time.time() - start)
                if remaining <= 0:
                    raise TimeoutError(f"pi did not respond to request {rid} within {timeout}s")
                self._cv.wait(timeout=remaining)
            return self._responses.pop(rid)

    def _drain_events_until(self, predicate, timeout: float) -> list[dict]:
        """Drain events until `predicate(event)` returns True or timeout."""
        start = time.time()
        collected: list[dict] = []
        with self._cv:
            while True:
                while self._event_q:
                    # Real clients use a deque; retain compatibility with
                    # list-based fixtures used by older unit tests.
                    if isinstance(self._event_q, deque):
                        ev = self._event_q.popleft()
                    else:
                        ev = self._event_q.pop(0)
                    collected.append(ev)
                    if predicate(ev):
                        return collected
                remaining = timeout - (time.time() - start)
                if remaining <= 0:
                    return collected
                self._cv.wait(timeout=remaining)

    # ── Public API ───────────────────────────────────────────────────────
    def prompt_and_collect(self, message: str, timeout: float = 900) -> PromptResult:
        """Send a prompt, drain events until agent_end, return summary."""
        rid = str(uuid.uuid4())
        started = time.monotonic()
        self._send({"id": rid, "type": "prompt", "message": message})
        # The acknowledgement is normally immediate, but a short caller
        # timeout must also bound this wait.  Keep the historical 30-second
        # cap for long-running prompts.
        resp = None
        ack_error = None
        try:
            resp = self._await_response(rid, timeout=min(30, timeout))
        except TimeoutError as e:
            # Preserve the partial-event contract even when the acknowledgement
            # itself times out.  The queued events are drained below.
            ack_error = e
        if ack_error is None and not resp.get("success"):
            raise RuntimeError(f"pi rejected prompt: {resp.get('error')}")

        # The acknowledgement and event drain share one deadline; otherwise a
        # slow acknowledgement can make the total call last 2 × timeout.
        remaining = max(0, timeout - (time.monotonic() - started))
        if ack_error is None:
            events = self._drain_events_until(
                lambda ev: ev.get("type") == "agent_end",
                timeout=remaining,
            )
        else:
            # Drain queued and late events for only the remaining deadline, so
            # stale partial output cannot leak into the next prompt.
            events = self._drain_events_until(lambda _ev: False, timeout=remaining)

        result = PromptResult()
        pending: dict[str, dict] = {}
        for ev in events:
            t = ev.get("type")
            if t == "message_update":
                delta = ev.get("assistantMessageEvent", {})
                if delta.get("type") == "text_delta":
                    result.assistant_text += delta.get("delta", "")
            elif t == "tool_execution_start":
                pending[ev.get("toolCallId", "")] = {
                    "name": ev.get("toolName", ""),
                    "args": ev.get("args", {}),
                }
            elif t == "tool_execution_end":
                tcid = ev.get("toolCallId", "")
                entry = pending.pop(tcid, {"name": ev.get("toolName", ""), "args": {}})
                res = ev.get("result", {})
                content = res.get("content", [])
                entry["result_text"] = "\n".join(
                    c.get("text", "") for c in content if c.get("type") == "text"
                )
                entry["is_error"] = bool(ev.get("isError"))
                result.tool_calls.append(entry)
            elif t == "turn_end":
                result.turn_count += 1
            elif t == "compaction_end":
                result.compaction_events += 1
            elif t == "agent_end":
                result.agent_ended = True
        if ack_error is not None:
            result.error = str(ack_error) or "pi acknowledgement timed out"
        elif not result.agent_ended:
            result.error = f"pi did not emit agent_end within {timeout}s"
        return result

    def new_session(self):
        rid = str(uuid.uuid4())
        self._send({"id": rid, "type": "new_session"})
        resp = self._await_response(rid)
        if not resp.get("success"):
            raise RuntimeError(f"pi rejected new_session: {resp.get('error')}")

    def stderr(self) -> str:
        return "\n".join(self._stderr_buf)

    def notifications(self) -> list[dict]:
        """Return accumulated ctx.ui.notify events (shallow-copied).

        Each entry: {"message": str, "notifyType": "info"|"warning"|"error"}.
        Used by the benchmark harness to persist per-task extension activity
        (skill / knowledge injections, thinking-budget fires, quality-monitor
        corrections, turn-cap aborts, evidence-compact bridges).
        """
        with self._lock:
            return list(self._notifications)

    def close(self, timeout: float = 5):
        if self._closed:
            return
        self._closed = True
        try:
            if self._proc.stdin and not self._proc.stdin.closed:
                self._proc.stdin.close()
        except Exception:
            pass
        try:
            self._proc.wait(timeout=timeout)
        except subprocess.TimeoutExpired:
            self._proc.kill()
            self._proc.wait()

    def __enter__(self):
        return self

    def __exit__(self, *a):
        self.close()
