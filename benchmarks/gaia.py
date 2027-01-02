#!/usr/bin/env python3
"""GAIA runner for little-coder.

Drives `pi --mode rpc` per task via benchmarks/rpc_client.py::PiRpc, with
the GAIA-shaped tool allow-list (Browser*, Evidence*, WebFetch, WebSearch,
Read/Bash/Grep/Glob — no Write/Edit, GAIA tasks don't need code edits).

Output layout (per run):
    benchmarks/gaia_runs/<run_name>/
        manifest.json           ← run config
        results.json            ← full results, one entry per task_id
        submission.jsonl        ← leaderboard-shaped {task_id, model_answer, reasoning_trace}
        <task_id>/
            prompt.txt          ← exact prompt sent to pi
            transcript.txt      ← assistant text, end-of-prompt
            tool_calls.jsonl    ← one JSON per tool call
            notifications.txt   ← skill/knowledge/quality-monitor events
            stderr.log
            result.json         ← {model_answer, gold (val only), correct, elapsed_s}

Usage:
    # Pilot — pick by task_id (validation set, public answers)
    python benchmarks/gaia.py --split validation \\
        --task-ids c61d22de-5f6c-4958-a7f6-5e9707bd3466 \\
                   17b5a6a3-bc87-42e8-b0fb-6ab0781ef2cc

    # Full validation (165 tasks across L1/L2/L3)
    python benchmarks/gaia.py --split validation --all

    # Full test (no scoring — produces submission.jsonl for upload)
    python benchmarks/gaia.py --split test --all
"""

from __future__ import annotations

import argparse
import datetime
import json
import os
import shutil
import sys
import tempfile
import time
from pathlib import Path

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from gaia_paths import ensure_contained, resolve_contained
from gaia_scorer import LOCAL_SCORER_COMPARABLE, extract_final_answer, score
from rpc_client import PiRpc, atomic_write_json, atomic_write_text

REPO_ROOT = Path(__file__).resolve().parent.parent
RUNS_ROOT = Path(__file__).parent / "gaia_runs"
DEFAULT_MODEL = "llamacpp/qwen3.6-35b-a3b"

# GAIA-shaped tool allow-list. Mirrors the whitepaper / ALLOWED_TOOLS in
# the v0.0.x Python harness. Both lower- and Capitalized variants are
# included because pi's tool-gating extension matches by exact name and
# different extensions register slightly different casings.
ALLOWED_TOOLS = [
    # File reads (no Write/Edit — GAIA doesn't ask the agent to author code)
    "read",
    "Read",
    "glob",
    "Glob",
    "grep",
    "Grep",
    # Shell — used for processing attachments (PDF, audio, image -> python)
    "bash",
    "Bash",
    # Web research surface
    "webfetch",
    "WebFetch",
    "websearch",
    "WebSearch",
    # Browser surface (Playwright extension)
    "BrowserNavigate",
    "BrowserClick",
    "BrowserType",
    "BrowserScroll",
    "BrowserExtract",
    "BrowserBack",
    "BrowserHistory",
    # Evidence surface
    "EvidenceAdd",
    "EvidenceGet",
    "EvidenceList",
]


# ── Dataset loading ────────────────────────────────────────────────────────


def _hf_cached_path(repo_id: str = "gaia-benchmark/GAIA") -> Path:
    """Return the local snapshot path. Triggers download on first call."""
    from huggingface_hub import snapshot_download

    return Path(snapshot_download(repo_id=repo_id, repo_type="dataset"))


def _load_split(year: str, level_or_all: str | None, split: str) -> tuple[list[dict], Path]:
    """Load a GAIA split and return (records, dataset_root).

    Reads the parquet metadata files shipped alongside the gated repo.
    Layout: <root>/<year>/<split>/metadata{,.level1,.level2,.level3}.parquet
    """
    import pyarrow.parquet as pq

    root = _hf_cached_path().resolve()
    year_dir = resolve_contained(root, year, field="year")
    base = resolve_contained(year_dir, split, field="split")

    if level_or_all is None:
        metadata_name = "metadata.parquet"
    else:
        # "level1" -> "metadata.level1.parquet"
        metadata_name = f"metadata.{level_or_all}.parquet"
    candidate = resolve_contained(base, metadata_name, field="metadata")
    if not candidate.exists():
        raise FileNotFoundError(f"GAIA metadata not found at {candidate}")
    table = pq.read_table(candidate)
    records = table.to_pylist()
    # Test split has empty "Final answer" — that's expected; gold is hidden.
    return records, root


# ── Per-task execution ─────────────────────────────────────────────────────


def _artifact(root: Path, name: str) -> Path:
    """Return a fixed artifact path without following a root escape."""
    return ensure_contained(root, root / name, field=name)


def _record_task_id(record: object) -> str | None:
    """Return a usable task ID without assuming dataset rows are well formed."""
    if not isinstance(record, dict):
        return None
    task_id = record.get("task_id")
    return task_id if isinstance(task_id, str) and task_id else None


def _build_prompt(task: dict, attachment_dir: Path | None) -> str:
    question = task.get("Question") or task.get("question") or ""
    file_name = task.get("file_name") or ""
    parts = [
        "You are solving a GAIA research question. Find the answer using your tools.",
        "",
        f"Question:\n{question}",
    ]
    if file_name and attachment_dir is not None:
        attach = resolve_contained(attachment_dir, file_name, field="file_name")
        if attach.exists():
            parts.append("")
            parts.append(f"Attachment available at: {attach}")
            parts.append(
                "Use Bash + standard libs (pandas, openpyxl, pypdf, ffmpeg, etc.) to read it."
            )
    parts += [
        "",
        "Process:",
        "1. Decompose the question into 1–2 unknowns.",
        "2. Use BrowserNavigate + BrowserExtract (or WebSearch for first hops) to gather facts.",
        "3. Save each citable fact via EvidenceAdd before relying on it.",
        "4. Before answering: call EvidenceList; every claim in your answer must trace to an id.",
        "",
        "Output rule: end your final reply with a single line:",
        "  Answer: <value>",
        (
            "Do NOT append further prose after that line. Numbers should be plain digits "
            "without units unless the"
        ),
        "question explicitly asks for them. Lists are comma-separated.",
    ]
    return "\n".join(parts)


def _stage_attachment(task: dict, dataset_root: Path, work: Path) -> Path | None:
    """If task has a file, copy it into `work` so the agent can read it."""
    file_path = task.get("file_path") or ""
    file_name = task.get("file_name") or ""
    if not file_path or not file_name:
        return None
    # Absolute dataset paths are accepted only when they remain inside the
    # canonical dataset snapshot; relative paths may never traverse out.
    src = resolve_contained(dataset_root, file_path, field="file_path", allow_absolute=True)
    dst = resolve_contained(work, file_name, field="file_name")
    if not src.exists():
        # Some metadata uses a basename after an absolute dataset path.  Keep
        # that compatibility fallback, but resolve it through the same guard.
        alt = resolve_contained(dataset_root, Path(file_path).name, field="file_path")
        if alt.exists():
            src = alt
        else:
            return None
    dst.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(src, dst)
    return work


def _run_task(
    task: dict,
    model: str,
    out_dir: Path,
    dataset_root: Path,
    timeout: int,
    score_against_gold: bool,
) -> dict:
    task_id = task["task_id"]
    task_dir = resolve_contained(out_dir, task_id, field="task_id")
    task_dir.mkdir(parents=True, exist_ok=True)

    with tempfile.TemporaryDirectory(prefix=f"gaia-{task_id[:8]}-") as tmp:
        work = Path(tmp)
        text_out = ""
        tool_calls: list[dict] = []
        notifications: list[dict] = []
        turn_count = 0
        compactions = 0
        agent_ended = False
        stderr = ""
        agent_error = ""
        t0 = time.time()

        try:
            # Staging and prompt construction are part of the task boundary too:
            # a bad attachment must produce a resumable error result rather than
            # aborting the entire benchmark run.
            _stage_attachment(task, dataset_root, work)
            prompt = _build_prompt(task, work)
            atomic_write_text(_artifact(task_dir, "prompt.txt"), prompt)
            with PiRpc(
                model=model,
                cwd=str(work),
                benchmark="gaia",
                allowed_tools=ALLOWED_TOOLS,
                session_id=f"gaia-{task_id[:10]}",
                env={"LITTLE_CODER_PERMISSION_MODE": "accept-all"},
            ) as rpc:
                result = rpc.prompt_and_collect(prompt, timeout=timeout)
                text_out = result.assistant_text
                tool_calls = result.tool_calls
                turn_count = result.turn_count
                compactions = result.compaction_events
                agent_ended = result.agent_ended
                notifications = rpc.notifications() if hasattr(rpc, "notifications") else []
                stderr = rpc.stderr() if hasattr(rpc, "stderr") else ""
                rpc_error = getattr(result, "error", None)
                if rpc_error:
                    agent_error = str(rpc_error)
        except Exception as e:
            agent_error = f"{type(e).__name__}: {e}"

        elapsed = time.time() - t0
        model_answer = extract_final_answer(text_out)

        # Persist trajectory artifacts
        atomic_write_text(_artifact(task_dir, "transcript.txt"), text_out)
        tool_call_lines = []
        for tc in tool_calls:
            # Truncate result_text so we don't get megabytes of HTML
            row = dict(tc)
            rt = row.get("result_text") or ""
            row["result_text_len"] = len(rt)
            row["result_text"] = rt[:2000]
            tool_call_lines.append(json.dumps(row) + "\n")
        atomic_write_text(_artifact(task_dir, "tool_calls.jsonl"), "".join(tool_call_lines))
        notification_lines = [
            f"[{n.get('notifyType', 'info')}] {n.get('message', '')}\n" for n in notifications
        ]
        atomic_write_text(_artifact(task_dir, "notifications.txt"), "".join(notification_lines))
        if stderr:
            atomic_write_text(_artifact(task_dir, "stderr.log"), stderr)

        result = {
            "task_id": task_id,
            "level": task.get("Level") or task.get("level"),
            "elapsed_s": round(elapsed, 2),
            "turn_count": turn_count,
            "n_tool_calls": len(tool_calls),
            "n_notifications": len(notifications),
            "compactions": compactions,
            "agent_ended": agent_ended,
            "agent_error": agent_error,
            "model_answer": model_answer,
        }
        if score_against_gold:
            gold = task.get("Final answer") or task.get("final_answer") or ""
            ok, reason = score(model_answer, gold)
            result["gold"] = gold
            result["correct"] = ok
            result["score_reason"] = reason
        atomic_write_json(_artifact(task_dir, "result.json"), result)
        return result


def _load_transcript(out_dir: Path, task_id: str) -> str | None:
    """Read a task's saved assistant transcript if present (for reasoning_trace)."""
    task_dir = resolve_contained(out_dir, task_id, field="task_id")
    transcript = ensure_contained(task_dir, task_dir / "transcript.txt", field="transcript")
    try:
        return transcript.read_text(encoding="utf-8") if transcript.exists() else None
    except (OSError, UnicodeError):
        # A damaged transcript must not prevent the canonical submission from
        # being rebuilt with an empty reasoning trace.
        return None


# ── Entry point ────────────────────────────────────────────────────────────


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--model", default=DEFAULT_MODEL)
    ap.add_argument("--split", choices=("validation", "test"), default="validation")
    ap.add_argument("--year", default="2023")
    ap.add_argument("--level", choices=("level1", "level2", "level3"), default=None)
    ap.add_argument(
        "--task-ids", nargs="*", default=None, help="Run only these task_ids (pilot mode)"
    )
    ap.add_argument(
        "--all", action="store_true", help="Run the full split (ignored if --task-ids set)"
    )
    ap.add_argument("--timeout", type=int, default=900, help="Per-task timeout in seconds")
    ap.add_argument(
        "--run-name", default=None, help="Output dir name (default: <split>-<timestamp>)"
    )
    ap.add_argument("--limit", type=int, default=0, help="Cap on number of tasks (0 = no cap)")
    ap.add_argument(
        "--resume",
        action="store_true",
        help="Skip task_ids that already have result.json under --run-name",
    )
    args = ap.parse_args()
    if args.limit < 0:
        sys.exit("error: --limit must be non-negative")

    print(
        f"loading dataset (split={args.split}, level={args.level or 'all'}, year={args.year})…",
        flush=True,
    )
    records, dataset_root = _load_split(args.year, args.level, args.split)
    print(f"loaded {len(records)} tasks from {dataset_root}", flush=True)

    if args.task_ids:
        wanted = set(args.task_ids)
        available = {_record_task_id(r) for r in records}
        unknown = wanted - available
        if unknown:
            sys.exit(f"error: unknown task_id(s): {', '.join(sorted(unknown))}")
        records = [r for r in records if _record_task_id(r) in wanted]
        print(f"filtered to {len(records)} tasks by --task-ids", flush=True)
    elif not args.all:
        sys.exit("error: pass either --task-ids OR --all")

    if args.limit:
        records = records[: args.limit]

    run_name = (
        args.run_name or f"{args.split}-{datetime.datetime.now().strftime('%Y-%m-%d__%H-%M-%S')}"
    )
    out_dir = resolve_contained(RUNS_ROOT, run_name, field="run_name")
    out_dir.mkdir(parents=True, exist_ok=True)

    manifest = {
        "model": args.model,
        "split": args.split,
        "year": args.year,
        "level": args.level,
        "n_tasks": len(records),
        "started_at": datetime.datetime.now().isoformat(),
        "task_ids": [_record_task_id(r) for r in records],
        "allowed_tools": ALLOWED_TOOLS,
    }
    # Don't overwrite a manifest from an earlier resume run — append a
    # restart entry instead so we have full provenance.
    manifest_path = _artifact(out_dir, "manifest.json")
    if manifest_path.exists():
        try:
            existing = json.loads(manifest_path.read_text(encoding="utf-8"))
        except (OSError, UnicodeError, json.JSONDecodeError):
            existing = {}
        if not isinstance(existing, dict):
            existing = {}
        # Retain the original manifest when it is valid, while ensuring a
        # damaged/non-object manifest cannot abort a resume.
        existing = {**manifest, **existing}
        restarts = existing.get("restarts", [])
        if not isinstance(restarts, list):
            restarts = []
        restarts.append({"at": manifest["started_at"], "n_tasks": manifest["n_tasks"]})
        existing["restarts"] = restarts
        atomic_write_json(manifest_path, existing)
    else:
        atomic_write_json(manifest_path, manifest)

    score_against_gold = args.split == "validation"
    results: list[dict] = []

    # Resume: load any prior per-task result.json files and seed the in-memory
    # results list so the final summary covers them too.
    already_done: set[str] = set()
    if args.resume:
        selected_ids = {record_id for r in records if (record_id := _record_task_id(r)) is not None}
        for tdir in out_dir.iterdir():
            if not tdir.is_dir():
                continue
            try:
                tdir = ensure_contained(out_dir, tdir, field="task_id")
                rfile = ensure_contained(tdir, tdir / "result.json", field="result")
                if not rfile.exists():
                    continue
                prior = json.loads(rfile.read_text(encoding="utf-8"))
                if not isinstance(prior, dict):
                    continue
                prior_id = prior.get("task_id")
                # A result file is complete only when it belongs to this
                # directory and the current selection.  Failed/partial RPC
                # results are deliberately retried on the next resume.
                if (
                    not isinstance(prior_id, str)
                    or prior_id != tdir.name
                    or prior_id not in selected_ids
                    or prior.get("agent_error")
                    or ("agent_ended" in prior and prior.get("agent_ended") is not True)
                ):
                    continue
                already_done.add(prior_id)
                results.append(prior)
            except (OSError, UnicodeError, ValueError, TypeError, json.JSONDecodeError):
                # Ignore malformed or escaping artifacts; the task will be
                # rerun and its canonical result will replace the bad row.
                continue
        if already_done:
            print(f"resume: {len(already_done)} task(s) already complete, will skip", flush=True)

    # Both aggregate files are rebuilt before the task loop.  In particular,
    # an all-resumed run must still refresh results.json from the per-task
    # artifacts instead of leaving a stale or missing aggregate behind.
    def _rewrite_results():
        atomic_write_json(_artifact(out_dir, "results.json"), results)

    # submission.jsonl is rebuilt from per-task result.json each pass so resume
    # always converges on the canonical answer set.
    def _rewrite_submission():
        lines = []
        for r in results:
            task_id = r.get("task_id") if isinstance(r, dict) else None
            if not isinstance(task_id, str):
                continue
            try:
                trace = (_load_transcript(out_dir, task_id) or "")[-2000:]
            except (OSError, TypeError, ValueError):
                # Invalid task IDs cannot have a contained transcript.  Keep
                # the error in results.json but omit it from the upload JSONL.
                continue
            lines.append(
                json.dumps(
                    {
                        "task_id": task_id,
                        "model_answer": r.get("model_answer", ""),
                        "reasoning_trace": trace,
                    }
                )
                + "\n"
            )
        atomic_write_text(_artifact(out_dir, "submission.jsonl"), "".join(lines))

    _rewrite_results()
    _rewrite_submission()

    for i, task in enumerate(records, 1):
        tid = _record_task_id(task)
        if tid is not None and tid in already_done:
            continue
        level = task.get("Level", "?") if isinstance(task, dict) else "?"
        print(f"\n[{i}/{len(records)}] {tid}  L{level} — running…", flush=True)
        try:
            r = _run_task(task, args.model, out_dir, dataset_root, args.timeout, score_against_gold)
        except Exception as e:
            # Preserve a per-task error artifact even when an unexpected
            # runner failure escapes _run_task, then continue with the rest of
            # the split.  The error is not considered complete on resume.
            r = {
                "task_id": tid,
                "level": (
                    (task.get("Level") or task.get("level")) if isinstance(task, dict) else None
                ),
                "elapsed_s": 0.0,
                "turn_count": 0,
                "n_tool_calls": 0,
                "n_notifications": 0,
                "compactions": 0,
                "agent_ended": False,
                "agent_error": f"{type(e).__name__}: {e}",
                "model_answer": "",
            }
            if score_against_gold:
                r["correct"] = False
            try:
                task_dir = resolve_contained(out_dir, tid, field="task_id")
                task_dir.mkdir(parents=True, exist_ok=True)
                atomic_write_json(_artifact(task_dir, "result.json"), r)
            except (OSError, TypeError, ValueError):
                # The invalid ID is still represented in the aggregate error
                # result, but cannot have a per-task artifact.
                pass
        results.append(r)
        # Persist results.json + submission.jsonl incrementally so a Ctrl-C
        # at any point leaves a usable, leaderboard-shaped artifact.
        _rewrite_results()
        _rewrite_submission()
        marker = "PASS" if r.get("correct") else ("FAIL" if score_against_gold else "DONE")
        print(
            f"    {marker}  ans={r['model_answer']!r}  in {r['elapsed_s']}s  "
            f"({r['turn_count']} turns, {r['n_tool_calls']} tool calls)"
        )

    # Summary
    if score_against_gold:
        if not LOCAL_SCORER_COMPARABLE:
            print("local scores are NON-COMPARABLE with the official leaderboard")
        n_correct = sum(1 for r in results if r.get("correct"))
        n_total = len(results)
        pct = (n_correct / n_total * 100) if n_total else 0.0
        by_level: dict[str, list[bool]] = {}
        for r in results:
            by_level.setdefault(str(r.get("level")), []).append(bool(r.get("correct")))
        print(f"\n=== {n_correct}/{n_total} = {pct:.2f}% ===")
        for lvl, xs in sorted(by_level.items()):
            print(f"  L{lvl}: {sum(xs)}/{len(xs)}")
    print(f"\nrun: {out_dir}")


if __name__ == "__main__":
    main()
