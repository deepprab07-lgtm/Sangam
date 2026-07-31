from __future__ import annotations

from sangam_ai.backends import Word
from sangam_ai.lines import assign_lines
from sangam_ai.times import from_seconds


def _words(timings: list[tuple[float, float]]) -> list[Word]:
    return [
        Word(text=f"w{i}", start=from_seconds(start), dur=from_seconds(dur))
        for i, (start, dur) in enumerate(timings)
    ]


def test_empty_stream() -> None:
    assert assign_lines([]) == []


def test_breaks_after_four_words() -> None:
    # Tightly packed (gaps 0.1 s, total span 1.9 s): only the word-count rule fires.
    words = _words([(0.0, 0.3), (0.4, 0.3), (0.8, 0.3), (1.2, 0.3), (1.6, 0.3), (2.0, 0.3)])
    assert assign_lines(words) == [0, 0, 0, 0, 1, 1]


def test_four_words_exactly_do_not_break() -> None:
    words = _words([(0.0, 0.3), (0.4, 0.3), (0.8, 0.3), (1.2, 0.3)])
    assert assign_lines(words) == [0, 0, 0, 0]


def test_breaks_when_span_would_exceed_3_5s() -> None:
    # Back-to-back 1 s words (no gaps, under the word cap per line): adding the
    # 4th word would make the line span 4.0 s > 3.5 s.
    words = _words([(0.0, 1.0), (1.0, 1.0), (2.0, 1.0), (3.0, 1.0), (4.0, 1.0)])
    assert assign_lines(words) == [0, 0, 0, 1, 1]


def test_span_of_exactly_3_5s_does_not_break() -> None:
    # Gaps of 0.1 s <= 0.8; last word ends exactly at 3.5 s.
    words = _words([(0.0, 0.8), (0.9, 0.8), (1.8, 0.8), (2.7, 0.8)])
    assert assign_lines(words) == [0, 0, 0, 0]


def test_breaks_on_gap_over_800ms() -> None:
    # Gap between word 1 end (0.8 s) and word 2 start (2.0 s) is 1.2 s > 0.8 s;
    # the whole span (2.3 s) stays under 3.5 s so only the gap rule fires.
    words = _words([(0.0, 0.3), (0.5, 0.3), (2.0, 0.3)])
    assert assign_lines(words) == [0, 0, 1]


def test_gap_of_exactly_800ms_does_not_break() -> None:
    words = _words([(0.0, 0.2), (1.0, 0.2)])
    assert assign_lines(words) == [0, 0]


def test_single_overlong_word_keeps_its_own_line() -> None:
    words = _words([(0.0, 5.0), (5.0, 1.0)])
    assert assign_lines(words) == [0, 1]


def test_line_indexes_increment_by_one() -> None:
    words = _words([(0.0, 0.3), (2.0, 0.3), (4.0, 0.3), (6.0, 0.3)])
    assert assign_lines(words) == [0, 1, 2, 3]
