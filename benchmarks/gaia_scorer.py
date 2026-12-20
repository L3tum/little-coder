"""GAIA official-style scorer.

Port of the normalization + match rules used by the GAIA scorer
(huggingface.co/gaia-benchmark). Keep semantics faithful to comparability;
do NOT add homegrown fuzzy matching. If the grader is wrong on a specific
task, record the raw answer and flag it for manual review rather than
loosening the scorer.
"""
from __future__ import annotations

import re
import string
import unicodedata

_ARTICLES = {"a", "an", "the"}
_NUMBER_RE = re.compile(r"[-+]?\d*\.?\d+")


def _strip_accents(s: str) -> str:
    return "".join(c for c in unicodedata.normalize("NFD", s) if unicodedata.category(c) != "Mn")


def _normalize_text(s: str) -> str:
    s = _strip_accents(str(s)).lower()
    # Drop punctuation
    s = s.translate(str.maketrans("", "", string.punctuation))
    # Drop articles
    words = [w for w in s.split() if w not in _ARTICLES]
    return " ".join(words).strip()


def _is_numeric(s: str) -> bool:
    return bool(_NUMBER_RE.fullmatch(str(s).strip().replace(",", "")))


def _match_key(s: str) -> str:
    """Comparison key for string/list items.

    _normalize_text drops articles and punctuation, so an answer made of
    only articles/punctuation ("A", "the", "!") normalizes to the empty
    string — matching those empties would score ANY two of them equal
    (predicted "The" vs gold "A" => correct): silent false-positive
    inflation the official gaia-benchmark scorer never exhibits (it does
    not strip articles at all). When normalization erases everything, fall
    back to the raw casefold: identical answers still match ("A" == "A"),
    distinct ones don't ("The" != "A"). Consequence: "the!" no longer
    matches "the" via the empty route — accepted: the inflation it removes
    is far more costly than this corner's lenience.
    """
    norm = _normalize_text(s)
    return norm if norm else str(s).casefold().strip()


def _to_number(s: str) -> float:
    return float(str(s).strip().replace(",", ""))


def _numeric_match(a: str, b: str, tol: float = 1e-6) -> bool:
    try:
        return abs(_to_number(a) - _to_number(b)) <= tol
    except Exception:
        return False


def _split_list(s: str) -> list[str]:
    # GAIA list answers are comma-separated; semicolons appear occasionally
    parts = re.split(r"[;,]\s*", str(s).strip())
    return [p.strip() for p in parts if p.strip()]


def score(predicted: str, gold: str) -> tuple[bool, str]:
    """Return (is_correct, reason). Reason helps debug false-fails."""
    if predicted is None:
        return False, "predicted is None"
    if gold is None or gold == "":
        return False, "gold is empty"

    p_raw, g_raw = str(predicted).strip(), str(gold).strip()
    if not p_raw:
        return False, "predicted is empty"

    # List answers
    if "," in g_raw or ";" in g_raw:
        p_list = sorted(_match_key(x) for x in _split_list(p_raw))
        g_list = sorted(_match_key(x) for x in _split_list(g_raw))
        if p_list == g_list:
            return True, "list-match"
        return False, f"list-mismatch pred={p_list} gold={g_list}"

    # Numeric answers
    if _is_numeric(g_raw):
        if _is_numeric(p_raw) and _numeric_match(p_raw, g_raw):
            return True, "numeric-match"
        return False, f"numeric-mismatch pred={p_raw} gold={g_raw}"

    # String normalized match
    p_key, g_key = _match_key(p_raw), _match_key(g_raw)
    if p_key == g_key:
        return True, "string-match"
    return False, f"string-mismatch norm_pred='{p_key}' norm_gold='{g_key}'"


def extract_final_answer(text: str) -> str:
    """Pull the final-answer span from the agent's raw text.

    Convention: the agent is instructed to end with 'Answer: <value>' on its
    own line. Fall back to the last non-empty line if that pattern isn't
    present.
    """
    if not text:
        return ""
    for line in reversed(text.splitlines()):
        s = line.strip()
        if not s:
            continue
        m = re.match(r"(?i)^(?:final\s+answer|answer)\s*[:\-]\s*(.+)$", s)
        if m:
            return m.group(1).strip().strip('"').strip("'")
    for line in reversed(text.splitlines()):
        s = line.strip()
        if s:
            return s
    return ""
