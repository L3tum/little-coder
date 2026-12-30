"""Regression tests for the official-style GAIA local scorer.

The upstream leaderboard scorer (huggingface.co/spaces/gaia-benchmark/
leaderboard/raw/main/scorer.py) defines the comparability contract:
  * numbers: strip $ % , and compare floats exactly (no tolerance);
  * lists: split on , ;, check lengths, and compare positionally;
  * strings: lowercase, remove all whitespace, and remove punctuation;
  * list strings preserve punctuation; accents and articles are not removed.

The tests retain the local API's strict None/empty, unit/scientific-number,
and punctuation-only no-cross-match guards in addition to the official rules.
Run: python3 -m pytest benchmarks/test_gaia_scorer.py -q
"""

from __future__ import annotations

import os
import sys

import pytest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from gaia_scorer import extract_final_answer, score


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
        ("1e3", "1000"),  # strict local guard: scientific notation is not numeric
        ("5,5", "5"),  # comma-laden pred against a plain numeric gold
        ("1 000", "1000"),  # space thousands separator is not stripped
        ("0x10", "16"),
        ("", "5"),  # empty pred guarded earlier
    ],
)
def test_numeric_mismatches(pred, gold):
    assert correct(pred, gold) is False


def test_percent_and_currency_never_inflate_a_plain_number():
    # Retain the local strict unit guard.  Upstream would strip $ and %, but
    # local scores are explicitly non-comparable because of this guard.
    assert correct("50%", "50") is False
    assert correct("$50", "50") is False
    assert correct("50", "50%") is True


def test_numeric_tolerance_is_exact():
    # Official GAIA uses == after float normalization, not abs tol=1e-6.
    assert correct("5.0000001", "5") is False
    assert correct("5.001", "5") is False
    assert correct("5.0", "5") is True


def test_comma_grouped_gold_is_treated_as_a_list_in_both_scorers():
    # gold "1,000" trips the list branch (official does the same: its
    # is_float("1,000") is False, and its zip compare length-mismatches).
    # No inflation: a plain-number answer must not match it...
    assert correct("1000", "1,000") is False
    # ...while an identically-comma'd answer does.
    assert correct("1,000", "1,000") is True
    # List elements which are floats are compared by value as well.
    assert correct("01, 2", "1, 2") is True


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
        ("a,,b", "a,,b"),  # identical empty items remain significant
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
        ("cat, dog", "dog, cat"),  # order is significant
        ("b, a", "a, b"),
        ("U.S.A., UK", "usa, u.k."),  # list strings preserve punctuation
        ("a, b,", "a, b"),  # trailing empty item changes the length
        ("a,,b", "a, b"),  # an empty item is not discarded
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
        ("newyork", "new york"),  # all whitespace is removed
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
        ("cafe", "café"),  # accents are not stripped
        ("the answer", "answer"),  # articles are not removed
        ("answer", "The Answer"),
        ("New-York City", "new york"),
        ("cat", "cats"),
    ],
)
def test_string_mismatches_no_substring_inflation(pred, gold):
    assert correct(pred, gold) is False


def test_empty_normalized_answers_never_cross_match():
    # Keep the local no-inflation guard for punctuation-only scalar answers.
    # Articles are no longer stripped, so "The" and "A" remain distinct;
    # the raw-casefold fallback also keeps "!" from matching whitespace.
    assert correct("The", "A") is False
    assert correct("An", "the") is False
    assert correct("!", "  ") is False
    assert correct("the, cat", "a, cat") is False  # same via the list branch
    assert correct("A", "A") is True  # the legit case survives
    assert correct("the", "the") is True


# ------------------------------------------------ official semantics pins
def test_official_list_order_empty_items_and_numeric_elements():
    assert correct("b, a", "a, b") is False
    assert correct("a, b,", "a, b") is False
    assert correct("a,,b", "a,,b") is True
    assert correct("1.0, 2", "1, 2") is True
    assert correct("1.0000001, 2", "1, 2") is False


def test_official_accent_article_and_whitespace_normalization():
    assert correct("cafe", "café") is False
    assert correct("the answer", "answer") is False
    assert correct("answer", "The Answer") is False
    assert correct("newyork", "new york") is True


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
