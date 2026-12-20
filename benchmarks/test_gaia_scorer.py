"""Tests for gaia_scorer — the GAIA-faithful scorer that gates every
benchmark number we publish (used by gaia.py and gaia_validate_submission.py).

Failure directions are NOT equally costly: a false FAIL hides capability,
but a false PASS silently INFLATES scores. Tests therefore lean on
no-inflation regression cases ("1,000" vs "1000", "50%" vs "50", substring
vs exact match, empty-after-normalization matches).

Reference for "faithful" is the official scorer the module docstring cites:
huggingface.co/spaces/gaia-benchmark/leaderboard (raw scorer.py):
  * number: strip $ % , then EXACT float compare (no tolerance);
  * list: split on , ; COMPARE POSITIONALLY (order matters) + length check;
  * string: lowercase + remove ALL whitespace + punctuation;
  * NO article removal, NO accent stripping.
Where this port deviates from the official rules, each test pins the current
behavior and marks it DEVIATION with its direction (lenient = could inflate;
strict = can only undercount) so nobody silently worsens the dangerous side.

BUG FOUND AND FIXED here: article+punctuation stripping normalized pure-
article answers to "", so score("The", "A") returned (True, "string-match")
and score("!", "  ") matched too — two distinct answers scored correct.
Fixed in gaia_scorer._match_key (raw-casefold fallback when normalization
empties); see test_empty_normalized_answers_never_cross_match.

BUGS REPORTED, NOT FIXED (design forks; tightening would silently move
historical comparability, so the owner must decide):
  * order-insensitive list compare (official is positional) — tests below;
  * empty list items dropped (official length-checks => False);
  * abs tol=1e-6 (official is exact float equality);
  * accent + article + in-word-whitespace lenience on strings.

Run: python3 -m pytest benchmarks/test_gaia_scorer.py -q
"""
from __future__ import annotations

import os
import sys

import pytest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from gaia_scorer import extract_final_answer, score  # noqa: E402


def correct(pred, gold):
    return score(pred, gold)[0]


# --------------------------------------------------------------- guards
def test_predicted_none_is_false():
    ok, reason = score(None, "42")
    assert (ok, reason) == (False, "predicted is None")


def test_gold_none_or_empty_is_false():
    assert score("42", None) == (False, "gold is empty")
    assert score("42", "") == (False, "gold is empty")
    # gold "" is guarded before the empty-predicted check, never True.
    assert score("", "") == (False, "gold is empty")


def test_whitespace_only_predicted_is_false():
    ok, reason = score("   ", "42")
    assert (ok, reason) == (False, "predicted is empty")


# --------------------------------------------------------------- numeric
@pytest.mark.parametrize(
    "pred,gold",
    [
        ("42", "42"),
        ("42.0", "42"),  # int-vs-float formatting must not fail
        ("  42  ", "42"),  # surrounding whitespace stripped
        ("-5", "-5"),
        ("+5", "5"),  # explicit sign equals plain
        ("1,000", "1000"),  # thousands separator equals plain number
        ("1,000,000", "1000000"),
        (42, "42"),  # non-str predicted tolerated (str() coercion)
        ("0.5", ".5"),
    ],
)
def test_numeric_matches(pred, gold):
    assert correct(pred, gold) is True


@pytest.mark.parametrize(
    "pred,gold",
    [
        ("51", "50"),
        ("5", "-5"),
        ("fifty", "50"),  # words never satisfy the numeric branch
        ("50", "fifty"),  # ... in either direction
        ("1e3", "1000"),  # scientific notation is NOT parsed as a number
        ("5,5", "5"),  # comma-laden pred against a plain numeric gold
        ("1 000", "1000"),  # space thousands separator is not stripped
        ("0x10", "16"),
        ("", "5"),  # empty pred guarded earlier
    ],
)
def test_numeric_mismatches(pred, gold):
    assert correct(pred, gold) is False


def test_percent_and_currency_never_inflate_a_plain_number():
    # DANGEROUS DIRECTION regression: "50%"/"$50" are NOT plain "50".
    # The port scores them False; the official scorer (strips $ and %)
    # would score True — kept strict: undercounting is the safe side, and
    # loosening would silently inflate past-score comparability.
    assert correct("50%", "50") is False
    assert correct("$50", "50") is False
    # Reverse: a unit-bearing GOLD falls to the string branch, where the
    # punctuation strip makes bare "50" match "50%" (official agrees).
    assert correct("50", "50%") is True


def test_numeric_tolerance_is_absolute_and_tiny():
    # Port choice (DEVIATION vs official exact float equality) pinned so a
    # future loosening of tol= is loud: 1e-7 passes, 1e-3 does not.
    assert correct("5.0000001", "5") is True
    assert correct("5.001", "5") is False


def test_comma_grouped_gold_is_treated_as_a_list_in_both_scorers():
    # gold "1,000" trips the list branch (official does the same: its
    # is_float("1,000") is False, and its zip compare length-mismatches).
    # No inflation: a plain-number answer must not match it...
    assert correct("1000", "1,000") is False
    # ...while an identically-comma'd answer does.
    assert correct("1,000", "1,000") is True
    # DEVIATION (strict): official compares list float elements by value,
    # so "01, 2" would match "1, 2" there; the sorted-string port says no.
    assert correct("01, 2", "1, 2") is False


def test_unicode_digit_numbers():
    # Arabic-indic five: float() parses it and \\d matches it, in this
    # port AND officially — faithful, however surprising.
    assert correct("٥", "5") is True


# --------------------------------------------------------------- lists
@pytest.mark.parametrize(
    "pred,gold",
    [
        ("a, b", "a,b"),  # whitespace around items ignored
        ("A, B", "a, b"),  # case-insensitive items
        ("a; b", "a, b"),  # semicolon separator equals comma
        ("a,b", "a; b"),
        ("cat, dog", "dog, cat"),
        # DEVIATION (lenient vs official): lists are compared SORTED, so
        # order never matters; the official zip compare is positional and
        # would score this False. Left as-is: re-ordering this port would
        # silently invalidate historical scores in the other direction.
        ("b, a", "a, b"),
        ("U.S.A., UK", "usa, u.k."),  # punctuation stripped from items
        # DEVIATION (lenient): empty items are dropped, so a trailing
        # comma is forgiven; officially the length check fails.
        ("a, b,", "a, b"),
        ("a,,b", "a, b"),
    ],
)
def test_list_matches(pred, gold):
    assert correct(pred, gold) is True


@pytest.mark.parametrize(
    "pred,gold",
    [
        ("a, b, c", "a, b"),  # extra item never matches
        ("a", "a, b"),  # missing item never matches
        ("a, a", "a, b"),
        ("a, a", "a"),  # duplicates are not collapsed
        ("dog", "cat, dog"),  # substring-of-list is not a match
    ],
)
def test_list_mismatches(pred, gold):
    assert correct(pred, gold) is False


# --------------------------------------------------------------- strings
@pytest.mark.parametrize(
    "pred,gold",
    [
        ("PARIS", "paris"),
        ("Paris.", "paris"),  # trailing punctuation dropped
        ("New  York", "new york"),  # whitespace collapsed
        ("don't", "dont"),  # apostrophes are punctuation
        ("cafe", "café"),  # DEVIATION (lenient): accents stripped
        # DEVIATION (lenient): articles dropped from both sides.
        ("the answer", "answer"),
        ("answer", "The Answer"),
        # Uppercase single letter "A" is an article but a legit GAIA
        # answer too — exact equality must survive normalization:
        ("A", "A"),
        ("The", "the"),
    ],
)
def test_string_matches(pred, gold):
    assert correct(pred, gold) is True


@pytest.mark.parametrize(
    "pred,gold",
    [
        # DANGEROUS DIRECTION regressions: matching must stay EXACT —
        # substring answers must not pass.
        ("Paris, France", "Paris"),  # gold without comma: string compare
        ("the answer is 42", "42"),  # gold numeric: numeric branch
        ("42 apples", "42"),
        ("newyork", "new york"),
        # DEVIATION note (strict): officially ALL whitespace is removed,
        # so "newyork" == "new york" there; stricter here, safe side.
        ("New-York City", "new york"),
        ("cat", "cats"),
    ],
)
def test_string_mismatches_no_substring_inflation(pred, gold):
    assert correct(pred, gold) is False


def test_empty_normalized_answers_never_cross_match():
    # BUG (fixed): with article+punctuation stripping, "The", "A", "!" all
    # normalized to "", so DISTINCT answers scored as matches, e.g.
    #   score("The", "A") -> (True, "string-match")
    #   score("!", "  ")  -> (True, "string-match")
    # After the _match_key fix, raw-casefold fallback keeps identical
    # answers matching but distinct ones never match.
    assert correct("The", "A") is False
    assert correct("An", "the") is False
    assert correct("!", "  ") is False
    assert correct("the, cat", "a, cat") is False  # same via the list branch
    assert correct("A", "A") is True  # the legit case survives
    assert correct("the", "the") is True


# ------------------------------------------------- extract_final_answer
def test_extract_basic_and_case_insensitive_markers():
    assert extract_final_answer("Answer: Paris") == "Paris"
    assert extract_final_answer("FINAL ANSWER: Paris") == "Paris"
    assert extract_final_answer("Final answer: Paris") == "Paris"
    assert extract_final_answer("Answer - Paris") == "Paris"  # dash separator


def test_extract_last_marker_wins_and_skips_blank_tail():
    text = "Answer: wrong\nreasoning here\n\nAnswer: 42\n\n"
    assert extract_final_answer(text) == "42"


def test_extract_strips_quotes_and_spaces():
    assert extract_final_answer('Answer: "Paris"') == "Paris"
    assert extract_final_answer("Answer:   'Paris'  ") == "Paris"


def test_extract_falls_back_to_last_nonempty_line():
    assert extract_final_answer("blah blah\nParis\n\n") == "Paris"


def test_extract_edge_shapes_pinned():
    # "Answers:" is not a marker -> the line itself is the fallback answer.
    assert extract_final_answer("Answers: 5") == "Answers: 5"
    # A marker must start the line: mid-line prose is not a marker.
    assert extract_final_answer("The answer: 5") == "The answer: 5"
    # Bare "Answer:" (.+ required) falls back to the literal line —
    # harmless: it then can only match a gold that says "answer".
    assert extract_final_answer("Answer:") == "Answer:"
    assert extract_final_answer("") == ""
    assert extract_final_answer("   \n\n") == ""


def test_extract_end_to_end_flows_into_score():
    ok, _ = score(extract_final_answer("thinking...\nAnswer: 1,000"), "1,000")
    assert ok is True
    ok, _ = score(extract_final_answer("thinking...\nAnswer: 1000"), "1,000")
    assert ok is False  # the gold-with-comma list misread stays non-inflating
