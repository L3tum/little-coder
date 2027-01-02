#!/usr/bin/env python3
"""Validate a GAIA submission.jsonl before uploading to the leaderboard.

Mirrors the server-side checks in
huggingface.co/spaces/gaia-benchmark/leaderboard/blob/main/app.py:add_new_eval()
so we don't get rejected after a 15h test run:

  - file is JSONL, every line valid JSON
  - every line has 'task_id' (string) and 'model_answer' (string) keys
  - no duplicate task_ids
  - test split: exactly 93 L1 / 159 L2 / 49 L3 tasks (301 total)
  - validation split: exactly 53 L1 / 86 L2 / 26 L3 tasks (165 total)

When --gold is passed (validation only), also computes the local expected
score using the GAIA-faithful scorer.

Usage:
    python benchmarks/gaia_validate_submission.py path/to/submission.jsonl
    python benchmarks/gaia_validate_submission.py path/to/submission.jsonl \\
        --split validation --score
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from gaia_paths import (
    PathEscapeError,
    resolve_contained,
    validate_relative_path,
    validate_task_paths,
)
from gaia_scorer import LOCAL_SCORER_COMPARABLE, score

REQUIRED_LEVEL_COUNTS = {
    "test": {1: 93, 2: 159, 3: 49},
    "validation": {1: 53, 2: 86, 3: 26},
}


def _load_submission(path: Path) -> list[dict]:
    rows: list[dict] = []
    try:
        with path.open(encoding="utf-8") as f:
            for ln, line in enumerate(f, 1):
                line = line.strip()
                if not line:
                    continue
                try:
                    rows.append(json.loads(line))
                except json.JSONDecodeError as e:
                    sys.exit(f"line {ln}: invalid JSON — {e}")
    except (OSError, UnicodeError) as e:
        sys.exit(f"could not read {path}: {e}")
    return rows


def _load_gold_with_root(
    split: str,
    year: str = "2023",
    *,
    task_root: Path | None = None,
) -> tuple[dict[str, dict], Path]:
    """Load gold records and validate their dataset/task path metadata."""
    sys.path.insert(0, str(Path(__file__).parent))
    from gaia import _load_split

    records, dataset_root = _load_split(year, None, split)
    task_root = task_root or dataset_root
    gold: dict[str, dict] = {}
    for record in records:
        if not isinstance(record, dict):
            raise PathEscapeError("gold record must be a JSON object")
        validate_task_paths(record, dataset_root=dataset_root, task_root=task_root)
        task_id = record.get("task_id")
        if not isinstance(task_id, str) or not task_id:
            raise PathEscapeError("gold task_id must be a non-empty string")
        if task_id in gold:
            raise PathEscapeError(f"duplicate gold task_id {task_id}")
        gold[task_id] = record
    return gold, dataset_root


class _GoldRecords(dict[str, dict]):
    """Dict-compatible gold mapping which also carries its snapshot root."""

    def __init__(self, records: dict[str, dict], dataset_root: Path):
        super().__init__(records)
        self.dataset_root = dataset_root


def _load_gold(split: str, year: str = "2023") -> dict[str, dict]:
    """Return {task_id: {Level, Final answer}} for the requested split."""
    gold, dataset_root = _load_gold_with_root(split, year)
    return _GoldRecords(gold, dataset_root)


def validate_submission_paths(
    row: dict,
    *,
    dataset_root: Path | None = None,
    task_root: Path | None = None,
    output_root: Path | None = None,
) -> dict[str, Path]:
    """Canonicalize and containment-check all path fields in a submission row."""
    if row.get("file_path") not in (None, ""):
        # Submission metadata is relative-only; the runner's legacy absolute
        # dataset-path compatibility does not apply to uploaded JSONL rows.
        validate_relative_path(row["file_path"], field="file_path")
    return validate_task_paths(
        row,
        dataset_root=dataset_root,
        task_root=task_root,
        output_root=output_root,
    )


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("submission", type=Path)
    ap.add_argument("--split", choices=("validation", "test"), default="test")
    ap.add_argument("--year", default="2023")
    ap.add_argument(
        "--score", action="store_true", help="On validation, compute expected leaderboard score"
    )
    ap.add_argument(
        "--dataset-root",
        type=Path,
        help="Optional root for extra file_path fields in the submission",
    )
    ap.add_argument(
        "--task-root", type=Path, help="Optional root for extra file_name fields in the submission"
    )
    ap.add_argument(
        "--output-root",
        type=Path,
        help="Root for task_id output directories (default: submission parent)",
    )
    args = ap.parse_args()
    if args.score and args.split != "validation":
        ap.error("--score requires --split validation")

    submission = args.submission.resolve()
    if not submission.exists():
        sys.exit(f"missing: {args.submission}")
    rows = _load_submission(submission)
    print(f"loaded {len(rows)} rows from {submission}")

    fail = False

    # 1. schema
    seen_ids: set[str] = set()
    for i, r in enumerate(rows, 1):
        if not isinstance(r, dict):
            print(f"  row {i}: submission row must be a JSON object")
            fail = True
            continue
        tid = r.get("task_id")
        if not isinstance(tid, str) or not tid:
            print(f"  row {i}: missing/empty task_id")
            fail = True
        elif tid in seen_ids:
            print(f"  row {i}: duplicate task_id {tid}")
            fail = True
        else:
            seen_ids.add(tid)
        if "model_answer" not in r:
            print(f"  row {i}: missing model_answer")
            fail = True
        elif not isinstance(r["model_answer"], str):
            print(f"  row {i}: model_answer must be a string")
            fail = True

    # 2. coverage vs gold and canonical path validation
    try:
        if args.task_root is None:
            gold = _load_gold(args.split, args.year)
        else:
            gold_records, gold_dataset_root = _load_gold_with_root(
                args.split, args.year, task_root=args.task_root
            )
            gold = _GoldRecords(gold_records, gold_dataset_root)
    except PathEscapeError as e:
        print(f"  gold path error: {e}")
        sys.exit("REJECTED — fix the gold metadata paths before uploading.")
    loaded_dataset_root = getattr(gold, "dataset_root", None)
    if not isinstance(loaded_dataset_root, Path):
        # Preserve compatibility with callers/tests replacing _load_gold with
        # a plain dict; explicit roots remain available for those cases.
        loaded_dataset_root = submission.parent
    dataset_root = args.dataset_root or loaded_dataset_root
    output_root = (args.output_root or submission.parent).resolve()

    for task_id in gold:
        try:
            resolve_contained(output_root, task_id, field="task_id")
        except PathEscapeError as e:
            print(f"  gold task_id path error: {e}")
            fail = True

    for i, r in enumerate(rows, 1):
        if not isinstance(r, dict):
            continue
        task_root = args.task_root or output_root
        tid = r.get("task_id")
        if args.task_root is None and isinstance(tid, str):
            try:
                task_root = resolve_contained(output_root, tid, field="task_id")
            except PathEscapeError:
                # The row-level check below reports the invalid task_id.
                pass
        try:
            validate_submission_paths(
                r,
                dataset_root=dataset_root,
                task_root=task_root,
                output_root=output_root,
            )
        except (TypeError, ValueError) as e:
            print(f"  row {i}: invalid path: {e}")
            fail = True

    expected_ids = set(gold.keys())
    submitted_ids = {
        r.get("task_id") for r in rows if isinstance(r, dict) and isinstance(r.get("task_id"), str)
    }
    missing = expected_ids - submitted_ids
    extra = submitted_ids - expected_ids
    if missing:
        print(f"  MISSING {len(missing)} task_ids (e.g. {sorted(missing)[:3]})")
        fail = True
    if extra:
        print(
            f"  UNKNOWN {len(extra)} task_ids not in {args.split} gold (e.g. {sorted(extra)[:3]})"
        )
        fail = True

    # 3. level counts
    counts = {1: 0, 2: 0, 3: 0}
    for r in rows:
        if not isinstance(r, dict) or not isinstance(r.get("task_id"), str):
            continue
        g = gold.get(r["task_id"])
        if not g:
            continue
        try:
            lvl = int(g.get("Level") or 0)
        except (TypeError, ValueError):
            continue
        if lvl in counts:
            counts[lvl] += 1
    expected = REQUIRED_LEVEL_COUNTS[args.split]
    print(
        f"  level counts: L1={counts[1]} L2={counts[2]} L3={counts[3]}  "
        f"(expected: L1={expected[1]} L2={expected[2]} L3={expected[3]})"
    )
    if counts != expected:
        print("  LEVEL COUNTS WRONG — leaderboard will reject")
        fail = True

    # 4. empty answers (warning only — server does NOT reject these but they hurt the score)
    n_empty = sum(
        1
        for r in rows
        if not isinstance(r, dict)
        or not isinstance(r.get("model_answer"), str)
        or not r["model_answer"].strip()
    )
    if n_empty:
        print(f"  warning: {n_empty}/{len(rows)} rows have empty model_answer")

    # 5. local score (validation only)
    if args.score and args.split == "validation":
        if not LOCAL_SCORER_COMPARABLE:
            print("  local scores are NON-COMPARABLE with the official leaderboard")
            print("  (strict local empty, unit-number, and punctuation guards remain)")
        n_correct = 0
        per_level = {1: [0, 0], 2: [0, 0], 3: [0, 0]}
        for r in rows:
            if not isinstance(r, dict) or not isinstance(r.get("task_id"), str):
                continue
            g = gold.get(r["task_id"])
            if not g:
                continue
            try:
                lvl = int(g.get("Level") or 0)
            except (TypeError, ValueError):
                lvl = 0
            ok, _ = score(r.get("model_answer", ""), g.get("Final answer", ""))
            if lvl in per_level:
                per_level[lvl][1] += 1
                if ok:
                    per_level[lvl][0] += 1
            if ok:
                n_correct += 1
        pct = (n_correct / len(rows) * 100) if rows else 0.0
        print(f"\n  local expected score: {n_correct}/{len(rows)} = {pct:.2f}%")
        for lvl, (c, n) in per_level.items():
            if n:
                print(f"    L{lvl}: {c}/{n} = {(c / n * 100):.2f}%")

    print()
    if fail:
        sys.exit("REJECTED — fix the issues above before uploading.")
    print("VALID — submission.jsonl ready to upload.")


if __name__ == "__main__":
    main()
