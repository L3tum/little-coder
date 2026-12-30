"""GAIA official-style scorer.

Port of the normalization + match rules used by the GAIA scorer
(huggingface.co/gaia-benchmark). Keep semantics faithful to comparability;
do NOT add homegrown fuzzy matching. If the grader is wrong on a specific
task, record the raw answer and flag it for manual review rather than
loosening the scorer.

The requested official branch semantics are implemented below.  The local API
retains strict guards for None/empty input, punctuation-only scalar strings,
and unit/scientific-notation numbers; those cases differ from the upstream
function, so local scores are explicitly marked non-comparable rather than
being presented as an exact leaderboard reproduction.
"""

from __future__ import annotations

import re
import string

# False because of the deliberate strict guards documented above.  Normal
# numeric/list/string inputs follow the official rules.
LOCAL_SCORER_COMPARABLE = False

_NUMBER_RE = re.compile(r"[-+]?\d*\.?\d+")


def _normalize_number_str(number_str: str) -> float:
    """Normalize the local strict numeric form (commas only)."""
    number_str = str(number_str).strip().replace(",", "")
    if not _NUMBER_RE.fullmatch(number_str):
        return float("inf")
    try:
        return float(number_str)
    except (TypeError, ValueError):
        return float("inf")


def _is_float(element: object) -> bool:
    # Keep the old strict unit/scientific-notation guards.  In particular,
    # commas are not removed here: a comma-bearing gold is a list, as upstream.
    text = str(element).strip()
    if not _NUMBER_RE.fullmatch(text):
        return False
    try:
        float(text)
        return True
    except (TypeError, ValueError):
        return False


def _normalize_str(input_str: object, remove_punct: bool = True) -> str:
    """Official string normalization: remove whitespace, lowercase, punctuation."""
    no_spaces = re.sub(r"\s", "", str(input_str))
    if remove_punct:
        return no_spaces.lower().translate(str.maketrans("", "", string.punctuation))
    return no_spaces.lower()


def _normalize_text(s: str) -> str:
    return _normalize_str(s)


def _match_key(s: str, *, remove_punct: bool = True) -> str:
    """Return the official comparison key, retaining a strict empty guard.

    The fallback prevents two distinct punctuation-only answers from both
    becoming the empty string in the scalar string branch.  List items use
    ``remove_punct=False``, exactly as the official scorer does.
    """
    norm = _normalize_str(s, remove_punct=remove_punct)
    if norm or not remove_punct:
        return norm
    return str(s).casefold().strip()


def _is_numeric(s: str) -> bool:
    # Kept as a compatibility alias for callers of the old private helper.
    return _is_float(s)


def _to_number(s: str) -> float:
    return _normalize_number_str(s)


def _numeric_match(a: str, b: str) -> bool:
    # GAIA uses exact float equality; there is deliberately no tolerance.
    return _to_number(a) == _to_number(b)


def _split_list(s: str) -> list[str]:
    # Preserve empty elements: the official length check makes them significant.
    return re.split(r"[,;]", str(s))


def score(predicted: str, gold: str) -> tuple[bool, str]:
    """Return (is_correct, reason) using the official GAIA match branches."""
    if predicted is None:
        return False, "predicted is None"
    if gold is None or gold == "":
        return False, "gold is empty"

    p_raw, g_raw = str(predicted).strip(), str(gold).strip()
    if not p_raw:
        return False, "predicted is empty"

    # The official scorer detects a numeric gold before checking for lists.
    if _is_float(g_raw):
        if _numeric_match(p_raw, g_raw):
            return True, "numeric-match"
        return False, f"numeric-mismatch pred={p_raw} gold={g_raw}"

    # Lists are positional, retain empty items, and compare each element as
    # either an exact float or a whitespace/case-normalized string.
    if "," in g_raw or ";" in g_raw:
        p_list = _split_list(p_raw)
        g_list = _split_list(g_raw)
        if len(p_list) != len(g_list):
            return False, f"list-length-mismatch pred={p_list} gold={g_list}"
        comparisons = []
        for p_elem, g_elem in zip(p_list, g_list):
            if _is_float(g_elem):
                comparisons.append(_numeric_match(p_elem, g_elem))
            else:
                comparisons.append(
                    _match_key(p_elem, remove_punct=False) == _match_key(g_elem, remove_punct=False)
                )
        if all(comparisons):
            return True, "list-match"
        return False, f"list-mismatch pred={p_list} gold={g_list}"

    # Scalar string normalization removes all whitespace and punctuation but
    # does not strip accents or articles.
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
