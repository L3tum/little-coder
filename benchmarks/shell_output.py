"""Shared shell-output cleanup and footer formatting for benchmark adapters."""

from __future__ import annotations

import re

ANSI_RE = re.compile(r"\x1b\[[0-?]*[ -/]*[@-~]")
MAX_LINES = 200


def strip_ansi(s: str) -> str:
    return ANSI_RE.sub("", s or "")


def format_output(
    raw: str,
    code: int,
    cwd: str,
    timed_out: bool,
    backend_note: str = "",
) -> str:
    """Deduplicate, truncate, and footer-format one adapter output body."""
    cleaned = strip_ansi(raw).replace("\r", "")
    lines = cleaned.split("\n")

    # Collapse only consecutive duplicate lines, including a final run.
    deduped = []
    last, dup = None, 0
    for ln in lines:
        if ln == last:
            dup += 1
            continue
        if dup > 0:
            deduped.append(f"  [... {dup} duplicate line(s) collapsed ...]")
        dup = 0
        deduped.append(ln)
        last = ln
    if dup > 0:
        deduped.append(f"  [... {dup} duplicate line(s) collapsed ...]")

    truncated = False
    if len(deduped) > MAX_LINES:
        head = MAX_LINES // 2
        tail = MAX_LINES // 4
        skipped = len(deduped) - head - tail
        deduped = deduped[:head] + [f"  [... {skipped} lines truncated ...]"] + deduped[-tail:]
        truncated = True

    body = "\n".join(deduped)
    bits = [
        f"exit={code}",
        f"cwd={cwd}",
        f"timed_out={'true' if timed_out else 'false'}",
    ]
    if truncated:
        bits.append("output_truncated=true")
    if backend_note:
        bits.append(backend_note)
    footer = "[" + " ".join(bits) + "]"
    return f"{body}\n{footer}" if body else footer
